//! `vudo serve` - local browser player for a world Spirit (RFC 0004 D1c)
//!
//! Serves, on `127.0.0.1` only, a player page that loads the project's
//! wasm into the browser `vudo_world_v1` host: WebGPU renderer with a WebGL2
//! fallback, keyboard/pointer input, a HUD with the tick and the live
//! committed state hash, replay of the `vudo.toml` `[run]` and
//! `[[test.golden]]` sessions (checked against their goldens), and the
//! inspector and timeline when the guest exports them.
//!
//! The page and the host are not copies: they are `demos/player/` and
//! `demos/_shared/`, embedded with `include_bytes!`, so the binary serves
//! exactly the files the demos CI gate tests in a browser.
//!
//! Routes (everything else is 404; only GET and HEAD):
//!
//! | path | content |
//! |------|---------|
//! | `/`, `/index.html` | `demos/player/index.html` |
//! | `/player.js`, `/session.js` | `demos/player/*.js` |
//! | `/_shared/<file>` | the embedded `demos/_shared` files ([`ASSETS`]) |
//! | `/project.json` | `vudo-player-project/1`: name, wasm SHA-256, capabilities, sessions |
//! | `/spirit.wasm` | the build output, read from disk on every request |
//! | `/sessions/<n>` | the n-th distinct session file (script JSON or VCIL log) |
//!
//! Requests whose `Host` is not `127.0.0.1:<port>` or `localhost:<port>` get
//! 403, so a page on another origin cannot read the project through DNS
//! rebinding.

use anyhow::{bail, Context, Result};
use clap::Args;
use colored::*;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{Read, Write};
use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use crate::commands::build::{self, BuildArgs};
use crate::commands::run::requested_capabilities;
use crate::config::VudoConfig;
use crate::project::{Project, Session, Track};
use vudo_vm::world::driver::{import_family, vcil_last_tick, WorldModuleInfo, WorldScript};
use vudo_vm::world::Family;
use vudo_vm::CapabilityType;

#[derive(Args, Debug)]
pub struct ServeArgs {
    /// Path to the Spirit project (defaults to current directory)
    #[arg(short, long)]
    pub path: Option<PathBuf>,

    /// Port on 127.0.0.1 (0 picks a free one)
    #[arg(long, default_value_t = 8686)]
    pub port: u16,

    /// Open the player in the default browser
    #[arg(long)]
    pub open: bool,

    /// Serve this world wasm instead of the project's build output (no build)
    #[arg(long)]
    pub wasm: Option<PathBuf>,
}

/// Format tag of `/project.json`.
pub const PROJECT_FORMAT: &str = "vudo-player-project/1";

macro_rules! asset {
    ($rel:literal) => {
        (
            $rel,
            include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../demos/", $rel)) as &[u8],
        )
    };
}

/// The embedded player files, keyed by their path under `demos/`. The
/// `_shared` entries are the page's whole import graph (checked by
/// `tests::embedded_import_graph_is_closed`); Node-only helpers are left out.
pub const ASSETS: &[(&str, &[u8])] = &[
    asset!("player/index.html"),
    asset!("player/player.js"),
    asset!("player/session.js"),
    asset!("_shared/soul.css"),
    asset!("_shared/soul.js"),
    asset!("_shared/vudo-host.js"),
    asset!("_shared/sha256.js"),
    asset!("_shared/spirit-run.js"),
    asset!("_shared/browser-io.js"),
    asset!("_shared/gpu-common.js"),
    asset!("_shared/gpu-shaders.js"),
    asset!("_shared/gpu-webgpu.js"),
    asset!("_shared/gpu-webgl2.js"),
    asset!("_shared/inspector.js"),
    asset!("_shared/timeline.js"),
    asset!("_shared/sound.js"),
];

/// The embedded file a URL path maps to, as (`demos/` path, bytes).
fn asset_for(path: &str) -> Option<(&'static str, &'static [u8])> {
    let rel = match path {
        "/" | "/index.html" => "player/index.html".to_string(),
        "/player.js" | "/session.js" => format!("player{path}"),
        p if p.starts_with("/_shared/") => p[1..].to_string(),
        _ => return None,
    };
    ASSETS.iter().find(|(k, _)| *k == rel).copied()
}

fn content_type(name: &str) -> &'static str {
    match name.rsplit('.').next() {
        Some("html") => "text/html; charset=utf-8",
        Some("js") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json") => "application/json",
        Some("wasm") => "application/wasm",
        _ => "application/octet-stream",
    }
}

/// One distinct session file the page can fetch.
struct SessionFile {
    path: PathBuf,
    vcil: bool,
}

/// Everything the server answers from.
struct Player {
    name: String,
    version: Option<String>,
    wasm: PathBuf,
    wasm_label: String,
    fixed_hz: u32,
    capabilities: Vec<&'static str>,
    sessions: Vec<Value>,
    files: Vec<SessionFile>,
    hosts: [String; 2],
}

pub async fn execute(args: ServeArgs, config: &VudoConfig) -> Result<()> {
    let dir = args.path.clone().unwrap_or_else(|| PathBuf::from("."));
    let manifest = read_manifest(&dir)?;
    let project = Project::find(&dir)?;

    let wasm_path = match &args.wasm {
        Some(p) => p.clone(),
        None => {
            let out = match (&manifest, &project) {
                (Some(m), Some(p)) => p.output(&m.name),
                (Some(m), None) => dir.join(format!("{}.spirit", m.name)),
                (None, Some(p)) => match &p.file.build.output {
                    Some(o) => p.dir.join(o),
                    None => bail!("vudo.toml: set [build] output or add manifest.toml"),
                },
                (None, None) => {
                    bail!("no manifest.toml or vudo.toml in {dir:?}; use --wasm <file> to serve a bare world wasm")
                }
            };
            if manifest.is_some() && needs_build(&dir, &out, project.as_ref()) {
                println!(
                    "{} {:?} is missing or older than its sources",
                    "Rebuilding:".yellow().bold(),
                    out
                );
                build::execute(
                    BuildArgs {
                        path: Some(dir.clone()),
                        emit: None,
                        target: "wasm32".into(),
                        release: false,
                        features: None,
                        output: None,
                    },
                    config,
                )
                .await?;
            }
            out
        }
    };

    let wasm = fs::read(&wasm_path).with_context(|| {
        format!("Failed to read {wasm_path:?}. Run 'vudo build' first, or pass --wasm")
    })?;
    let info = WorldModuleInfo::inspect(&wasm)?;
    if !info.is_world_spirit() {
        bail!(
            "{wasm_path:?} is not a vudo_world_v1 world Spirit (it must export memory, init, \
             frame and state_hash_ptr); vudo serve plays world Spirits only"
        );
    }

    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, args.port))
        .with_context(|| format!("binding 127.0.0.1:{}", args.port))?;
    let port = listener.local_addr()?.port();
    let player = Arc::new(Player::new(
        &dir,
        manifest.as_ref(),
        project.as_ref(),
        wasm_path,
        &info,
        port,
    )?);

    let url = format!("http://127.0.0.1:{port}/");
    println!(
        "{} {} ({}, {} bytes)",
        "Player:".cyan().bold(),
        player.name,
        player.wasm_label,
        wasm.len()
    );
    for s in &player.sessions {
        println!(
            "  {} {} ({}){}",
            "session".cyan(),
            s["name"].as_str().unwrap_or("?"),
            s["kind"].as_str().unwrap_or("?"),
            match s["golden"]["state_hash"].as_str() {
                Some(h) => format!(" golden {}…", &h[..h.len().min(16)]),
                None => String::new(),
            }
        );
    }
    println!(
        "{} {url}  (127.0.0.1 only; Ctrl-C to stop)",
        "Serving".green().bold()
    );
    if args.open {
        open_browser(&url);
    }

    for stream in listener.incoming() {
        let Ok(stream) = stream else { continue };
        let player = Arc::clone(&player);
        std::thread::spawn(move || {
            let _ = handle(stream, &player);
        });
    }
    Ok(())
}

fn read_manifest(dir: &Path) -> Result<Option<spirit_runtime::Manifest>> {
    let p = dir.join("manifest.toml");
    if !p.is_file() {
        return Ok(None);
    }
    let text = fs::read_to_string(&p).context("Failed to read manifest.toml")?;
    Ok(Some(
        toml::from_str(&text).context("Failed to parse manifest.toml")?,
    ))
}

/// True if `output` is missing, or any build input is newer than it: `src/`,
/// and for the Rust track `Cargo.toml`, `build.rs` and the top-level `.dol`
/// files (`build.rs` reads `world.dol`).
fn needs_build(dir: &Path, output: &Path, project: Option<&Project>) -> bool {
    let Ok(built) = fs::metadata(output).and_then(|m| m.modified()) else {
        return true;
    };
    let mut inputs = Vec::new();
    collect_files(&dir.join("src"), &mut inputs);
    if project.is_some_and(|p| p.file.build.track == Track::Rust) {
        inputs.push(dir.join("Cargo.toml"));
        inputs.push(dir.join("build.rs"));
        if let Ok(rd) = fs::read_dir(dir) {
            for e in rd.flatten() {
                if e.path().extension().is_some_and(|x| x == "dol") {
                    inputs.push(e.path());
                }
            }
        }
    }
    inputs.iter().any(|p| {
        fs::metadata(p)
            .and_then(|m| m.modified())
            .is_ok_and(|t: SystemTime| t > built)
    })
}

fn collect_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let p = e.path();
        if p.is_dir() {
            collect_files(&p, out);
        } else {
            out.push(p);
        }
    }
}

/// Manifest name of a world capability.
fn world_cap_name(c: CapabilityType) -> Option<&'static str> {
    Some(match c {
        CapabilityType::WorldTime => "world_time",
        CapabilityType::WorldInput => "world_input",
        CapabilityType::WorldRender => "world_render",
        CapabilityType::WorldPhysics => "world_physics",
        CapabilityType::WorldAsset => "world_asset",
        CapabilityType::WorldStorage => "world_storage",
        CapabilityType::WorldIdentity => "world_identity",
        CapabilityType::WorldNetwork => "world_network",
        CapabilityType::WorldSound => "world_sound",
        _ => return None,
    })
}

impl Player {
    fn new(
        dir: &Path,
        manifest: Option<&spirit_runtime::Manifest>,
        project: Option<&Project>,
        wasm: PathBuf,
        info: &WorldModuleInfo,
        port: u16,
    ) -> Result<Self> {
        let run_caps = project
            .map(|p| p.file.run.capabilities.clone())
            .unwrap_or_default();
        // The browser grants what `vudo run` grants: the manifest's
        // capabilities plus [run] capabilities. With no manifest (a bare
        // --wasm), the families the wasm imports: it is the developer's own.
        let mut caps: Vec<CapabilityType> = if manifest.is_some() || !run_caps.is_empty() {
            requested_capabilities(manifest, &run_caps)?
        } else {
            Family::ALL
                .into_iter()
                .filter(|f| {
                    info.world_imports
                        .iter()
                        .any(|i| import_family(i) == Some(*f))
                })
                .filter_map(Family::capability_type)
                .collect()
        };
        caps.sort_by_key(|c| *c as u8);
        caps.dedup();
        let capabilities = caps.into_iter().filter_map(world_cap_name).collect();

        let mut player = Player {
            name: manifest.map(|m| m.name.clone()).unwrap_or_else(|| {
                wasm.file_stem()
                    .map(|s| s.to_string_lossy().into_owned())
                    .unwrap_or_else(|| "spirit".into())
            }),
            version: manifest.map(|m| m.version.to_string()),
            wasm_label: wasm
                .strip_prefix(dir)
                .unwrap_or(&wasm)
                .display()
                .to_string(),
            wasm,
            fixed_hz: manifest
                .and_then(|m| m.world.as_ref())
                .map(|w| w.fixed_hz)
                .unwrap_or(60),
            capabilities,
            sessions: Vec::new(),
            files: Vec::new(),
            hosts: [format!("127.0.0.1:{port}"), format!("localhost:{port}")],
        };
        if let Some(p) = project {
            let goldens: Vec<(String, Option<Session>, &crate::project::GoldenCase)> = p
                .file
                .test
                .golden
                .iter()
                .enumerate()
                .map(|(i, g)| {
                    let name = g.name.clone().unwrap_or_else(|| format!("golden[{i}]"));
                    let s = g
                        .session
                        .resolve(&p.dir)
                        .with_context(|| format!("[[test.golden]] {name}"))?;
                    Ok((name, s, g))
                })
                .collect::<Result<_>>()?;
            if let Some(run) = p.file.run.session.resolve(&p.dir).context("[run]")? {
                let golden = goldens
                    .iter()
                    .find(|(_, s, _)| s.as_ref() == Some(&run))
                    .map(|(_, _, g)| *g);
                player.add_session(p, "run", "[run]", &run, golden)?;
            }
            for (name, s, g) in &goldens {
                let s = s.as_ref().ok_or_else(|| {
                    anyhow::anyhow!(
                        "[[test.golden]] {name}: set one of ticks, frames, script, replay"
                    )
                })?;
                player.add_session(p, name, "[[test.golden]]", s, Some(g))?;
            }
        }
        Ok(player)
    }

    fn add_session(
        &mut self,
        project: &Project,
        name: &str,
        from: &str,
        session: &Session,
        golden: Option<&crate::project::GoldenCase>,
    ) -> Result<()> {
        let mut v = json!({ "name": name, "from": from });
        match session {
            Session::Ticks(n) => {
                v["kind"] = json!("ticks");
                v["count"] = json!(n);
            }
            Session::Frames(n) => {
                v["kind"] = json!("frames");
                v["count"] = json!(n);
            }
            Session::Script(path) | Session::Replay(path) => {
                let vcil = matches!(session, Session::Replay(_));
                let bytes = fs::read(path).with_context(|| format!("session {name}: {path:?}"))?;
                if vcil {
                    v["kind"] = json!("replay");
                    v["last_tick"] = json!(vcil_last_tick(&bytes)
                        .with_context(|| format!("session {name}: {path:?}"))?);
                } else {
                    v["kind"] = json!("script");
                    WorldScript::from_json(&String::from_utf8_lossy(&bytes))
                        .with_context(|| format!("session {name}: {path:?}"))?;
                }
                let n = match self.files.iter().position(|f| &f.path == path) {
                    Some(n) => n,
                    None => {
                        self.files.push(SessionFile {
                            path: path.clone(),
                            vcil,
                        });
                        self.files.len() - 1
                    }
                };
                v["url"] = json!(format!("sessions/{n}"));
                v["file"] = json!(path
                    .strip_prefix(&project.dir)
                    .unwrap_or(path)
                    .display()
                    .to_string());
            }
        }
        if let Some(g) = golden {
            v["golden"] = json!({ "tick": g.tick, "state_hash": g.state_hash });
        }
        self.sessions.push(v);
        Ok(())
    }

    /// `/project.json`, with the wasm hashed as it is on disk now (a
    /// `vudo build` in another terminal shows up on reload).
    fn project_json(&self) -> Result<Vec<u8>> {
        let wasm = fs::read(&self.wasm)?;
        let v = json!({
            "format": PROJECT_FORMAT,
            "name": self.name,
            "version": self.version,
            "wasm": {
                "url": "spirit.wasm",
                "file": self.wasm_label,
                "sha256": hex::encode(Sha256::digest(&wasm)),
                "bytes": wasm.len(),
            },
            "fixed_hz": self.fixed_hz,
            "capabilities": self.capabilities,
            "sessions": self.sessions,
        });
        Ok(serde_json::to_vec_pretty(&v)?)
    }

    /// Body and content type for a GET of `path`; `Ok(None)` is 404.
    fn route(&self, path: &str) -> Result<Option<(&'static str, Vec<u8>)>> {
        if let Some((name, bytes)) = asset_for(path) {
            return Ok(Some((content_type(name), bytes.to_vec())));
        }
        Ok(match path {
            "/project.json" => Some(("application/json", self.project_json()?)),
            "/spirit.wasm" => Some(("application/wasm", fs::read(&self.wasm)?)),
            p => match p
                .strip_prefix("/sessions/")
                .and_then(|n| n.parse::<usize>().ok())
                .and_then(|n| self.files.get(n))
            {
                Some(f) => Some((
                    if f.vcil {
                        "application/octet-stream"
                    } else {
                        "application/json"
                    },
                    fs::read(&f.path)?,
                )),
                None => None,
            },
        })
    }
}

/// Reads one request head (at most 16 KiB).
fn read_head(s: &mut TcpStream) -> std::io::Result<Option<String>> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 2048];
    while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
        if buf.len() > 16 * 1024 {
            return Ok(None);
        }
        let n = s.read(&mut chunk)?;
        if n == 0 {
            return Ok(None);
        }
        buf.extend_from_slice(&chunk[..n]);
    }
    Ok(Some(String::from_utf8_lossy(&buf).into_owned()))
}

fn handle(mut s: TcpStream, p: &Player) -> std::io::Result<()> {
    s.set_read_timeout(Some(Duration::from_secs(10)))?;
    let Some(head) = read_head(&mut s)? else {
        return respond(&mut s, 400, "text/plain", b"bad request", false);
    };
    let mut lines = head.split("\r\n");
    let mut req = lines.next().unwrap_or("").split(' ');
    let (method, target) = (req.next().unwrap_or(""), req.next().unwrap_or(""));
    let host = lines
        .filter_map(|l| l.split_once(':'))
        .find(|(k, _)| k.trim().eq_ignore_ascii_case("host"))
        .map(|(_, v)| v.trim().to_ascii_lowercase());
    if !host.is_some_and(|h| p.hosts.contains(&h)) {
        return respond(&mut s, 403, "text/plain", b"forbidden host", false);
    }
    let head_only = method == "HEAD";
    if method != "GET" && !head_only {
        return respond(&mut s, 405, "text/plain", b"method not allowed", false);
    }
    let path = target.split(['?', '#']).next().unwrap_or("");
    match p.route(path) {
        Ok(Some((ctype, body))) => respond(&mut s, 200, ctype, &body, head_only),
        Ok(None) => respond(&mut s, 404, "text/plain", b"not found", head_only),
        Err(e) => {
            let msg = format!("{e:#}");
            respond(&mut s, 500, "text/plain", msg.as_bytes(), head_only)
        }
    }
}

fn respond(
    s: &mut TcpStream,
    status: u16,
    ctype: &str,
    body: &[u8],
    head_only: bool,
) -> std::io::Result<()> {
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        _ => "Internal Server Error",
    };
    let allow = if status == 405 {
        "Allow: GET, HEAD\r\n"
    } else {
        ""
    };
    write!(
        s,
        "HTTP/1.1 {status} {reason}\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\n\
         Cache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\n{allow}Connection: close\r\n\r\n",
        body.len()
    )?;
    if !head_only {
        s.write_all(body)?;
    }
    s.flush()
}

fn open_browser(url: &str) {
    let r = if cfg!(target_os = "macos") {
        std::process::Command::new("open").arg(url).spawn()
    } else if cfg!(windows) {
        std::process::Command::new("cmd")
            .args(["/C", "start", "", url])
            .spawn()
    } else {
        std::process::Command::new("xdg-open").arg(url).spawn()
    };
    if let Err(e) = r {
        eprintln!(
            "{} could not open a browser: {e}",
            "Warning:".yellow().bold()
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// URL path an embedded file is served at.
    fn served_at(rel: &str) -> String {
        match rel {
            "player/index.html" => "/".into(),
            r if r.starts_with("player/") => format!("/{}", &r["player/".len()..]),
            r => format!("/{r}"),
        }
    }

    /// Resolves a relative reference against a URL path (`..` stops at `/`).
    fn resolve(base: &str, rel: &str) -> String {
        let mut parts: Vec<&str> = base.split('/').collect();
        parts.pop();
        for seg in rel.split('/') {
            match seg {
                "." => {}
                ".." => {
                    if parts.len() > 1 {
                        parts.pop();
                    }
                }
                s => parts.push(s),
            }
        }
        parts.join("/")
    }

    /// Relative references in a file: ES module specifiers, dynamic
    /// imports, and `href`/`src` attributes.
    fn references(text: &str) -> Vec<String> {
        let mut out = Vec::new();
        for pat in [
            "from '",
            "from \"",
            "import('",
            "import(\"",
            "href=\"",
            "src=\"",
        ] {
            for (at, _) in text.match_indices(pat) {
                let rest = &text[at + pat.len()..];
                let end = rest.find(['\'', '"']).unwrap_or(0);
                let r = &rest[..end];
                if r.starts_with("./") || r.starts_with("../") {
                    out.push(r.to_string());
                }
            }
        }
        out
    }

    #[test]
    fn embedded_import_graph_is_closed() {
        // Every module, stylesheet and script the embedded page reaches,
        // statically or through a lazy import(), is embedded and routed.
        let mut checked = 0;
        for (rel, bytes) in ASSETS {
            let text = std::str::from_utf8(bytes).unwrap();
            let base = served_at(rel);
            assert_eq!(
                asset_for(&base).map(|a| a.0),
                Some(*rel),
                "{rel} not routed"
            );
            for r in references(text) {
                let url = resolve(&base, &r);
                assert!(
                    asset_for(&url).is_some(),
                    "{rel} references {r} ({url}), which vudo serve does not embed"
                );
                checked += 1;
            }
        }
        assert!(checked >= 15, "only {checked} references found");
    }

    #[test]
    fn routes_are_an_allowlist() {
        for p in [
            "/_shared/../vudo.toml",
            "/_shared/vendor-check.mjs",
            "/_shared/",
            "/player/index.html",
            "/../player/player.js",
        ] {
            assert!(asset_for(p).is_none(), "{p}");
        }
        assert_eq!(resolve("/", "../_shared/soul.css"), "/_shared/soul.css");
        assert_eq!(resolve("/_shared/a.js", "./b.js"), "/_shared/b.js");
    }

    #[test]
    fn content_types() {
        assert_eq!(content_type("a.wasm"), "application/wasm");
        assert_eq!(content_type("a.js"), "text/javascript; charset=utf-8");
        assert_eq!(content_type("x"), "application/octet-stream");
    }
}
