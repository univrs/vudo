//! RFC 0004 D1c through the `vudo` binary: `vudo serve`, the local world
//! player. Each test starts the server on an ephemeral port (`--port 0`),
//! reads the URL it prints, and talks raw HTTP/1.1 to it.
//!
//! The player page and the shared browser host are embedded from
//! `demos/player/` and `demos/_shared/`, so the served bytes must equal those
//! files. The project is the world template with the vendored cube.wasm as
//! its build output (newer than every source, so serve does not rebuild).

use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::Duration;
use tempfile::TempDir;

const CUBE_GOLDEN: &str = "b4bffdcbd52d42c174c256d2b644a8ed297a8936099a0171998914e9cb66383d";

fn repo() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn demos(rel: &str) -> Vec<u8> {
    fs::read(repo().join("demos").join(rel)).unwrap()
}

fn vudo(dir: &Path, home: &Path) -> Command {
    let mut c = Command::new(env!("CARGO_BIN_EXE_vudo"));
    c.current_dir(dir)
        .env("HOME", home)
        .env_remove("RUSTUP_TOOLCHAIN");
    c
}

/// `vudo new my-world --template world` + the vendored cube as the build output.
fn world_project(tmp: &Path) -> PathBuf {
    let o = vudo(tmp, tmp)
        .args(["new", "my-world", "--template", "world"])
        .output()
        .unwrap();
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    let p = tmp.join("my-world");
    fs::copy(
        repo().join("demos/cube/vendor/cube.wasm"),
        p.join("my-world.wasm"),
    )
    .unwrap();
    p
}

/// A running `vudo serve`, killed on drop.
struct Server {
    child: Child,
    url: String,
    port: u16,
    log: String,
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn serve(dir: &Path, home: &Path, extra: &[&str]) -> Server {
    // Owned by a Server from the start, so any panic below still kills it.
    let mut srv = Server {
        child: vudo(dir, home)
            .args(["serve", "--port", "0"])
            .args(extra)
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .expect("spawn vudo serve"),
        url: String::new(),
        port: 0,
        log: String::new(),
    };
    let mut out = BufReader::new(srv.child.stdout.take().unwrap());
    loop {
        let mut line = String::new();
        if out.read_line(&mut line).unwrap() == 0 {
            panic!("vudo serve exited before printing its URL:\n{}", srv.log);
        }
        srv.log.push_str(&line);
        if let Some(at) = line.find("http://") {
            srv.url = line[at..].split_whitespace().next().unwrap().to_string();
            // Keep draining stdout so the server never blocks on a full pipe.
            std::thread::spawn(move || {
                let mut sink = String::new();
                let _ = out.read_to_string(&mut sink);
            });
            srv.port = srv
                .url
                .trim_start_matches("http://127.0.0.1:")
                .trim_end_matches('/')
                .parse()
                .unwrap_or_else(|_| panic!("not a 127.0.0.1 URL: {}", srv.url));
            return srv;
        }
    }
}

struct Response {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl Response {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
}

fn request(port: u16, method: &str, path: &str, host: &str) -> Response {
    let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
    s.set_read_timeout(Some(Duration::from_secs(20))).unwrap();
    write!(
        s,
        "{method} {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n"
    )
    .unwrap();
    let mut raw = Vec::new();
    s.read_to_end(&mut raw).unwrap();
    let split = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .expect("header terminator");
    let head = String::from_utf8(raw[..split].to_vec()).unwrap();
    let mut lines = head.split("\r\n");
    let status = lines
        .next()
        .unwrap()
        .split(' ')
        .nth(1)
        .unwrap()
        .parse()
        .unwrap();
    let headers = lines
        .filter_map(|l| l.split_once(':'))
        .map(|(k, v)| (k.trim().to_string(), v.trim().to_string()))
        .collect();
    Response {
        status,
        headers,
        body: raw[split + 4..].to_vec(),
    }
}

fn get(srv: &Server, path: &str) -> Response {
    request(srv.port, "GET", path, &format!("127.0.0.1:{}", srv.port))
}

#[test]
fn serves_the_player_host_and_project_wasm_on_loopback() {
    let tmp = TempDir::new().unwrap();
    let p = world_project(tmp.path());
    let srv = serve(&p, tmp.path(), &[]);
    assert!(srv.url.starts_with("http://127.0.0.1:"), "{}", srv.log);
    assert!(
        !srv.log.contains("Compiling"),
        "must not rebuild:\n{}",
        srv.log
    );

    // The page: the embedded demos/player/index.html, byte for byte.
    let r = get(&srv, "/");
    assert_eq!(r.status, 200);
    assert_eq!(r.header("content-type"), Some("text/html; charset=utf-8"));
    assert_eq!(r.body, demos("player/index.html"));
    assert_eq!(get(&srv, "/index.html").body, r.body);

    // The page modules and the shared host, renderers, input, soul.
    for (path, file, ctype) in [
        (
            "/player.js",
            "player/player.js",
            "text/javascript; charset=utf-8",
        ),
        (
            "/session.js",
            "player/session.js",
            "text/javascript; charset=utf-8",
        ),
        (
            "/_shared/vudo-host.js",
            "_shared/vudo-host.js",
            "text/javascript; charset=utf-8",
        ),
        (
            "/_shared/gpu-webgpu.js",
            "_shared/gpu-webgpu.js",
            "text/javascript; charset=utf-8",
        ),
        (
            "/_shared/gpu-webgl2.js",
            "_shared/gpu-webgl2.js",
            "text/javascript; charset=utf-8",
        ),
        (
            "/_shared/browser-io.js",
            "_shared/browser-io.js",
            "text/javascript; charset=utf-8",
        ),
        (
            "/_shared/soul.css",
            "_shared/soul.css",
            "text/css; charset=utf-8",
        ),
    ] {
        let r = get(&srv, path);
        assert_eq!(r.status, 200, "{path}");
        assert_eq!(r.header("content-type"), Some(ctype), "{path}");
        assert!(r.body == demos(file), "{path} differs from demos/{file}");
    }

    // The project's wasm, read from the build output.
    let r = get(&srv, "/spirit.wasm");
    assert_eq!(r.status, 200);
    assert_eq!(r.header("content-type"), Some("application/wasm"));
    assert!(r.body == fs::read(p.join("my-world.wasm")).unwrap());
    assert_eq!(r.header("cache-control"), Some("no-store"));

    // The project description the page loads.
    let r = get(&srv, "/project.json");
    assert_eq!(r.status, 200);
    assert_eq!(r.header("content-type"), Some("application/json"));
    let j: serde_json::Value = serde_json::from_slice(&r.body).unwrap();
    assert_eq!(j["format"], "vudo-player-project/1");
    assert_eq!(j["name"], "my-world");
    assert_eq!(j["wasm"]["url"], "spirit.wasm");
    assert_eq!(
        j["wasm"]["sha256"],
        "4756eb70bff874b5fddb3a47ceaca33016c3f0562e68b956cc1f421aa05564e1"
    );
    assert_eq!(j["fixed_hz"], 60);
    assert_eq!(
        j["capabilities"],
        serde_json::json!(["world_time", "world_input", "world_render"])
    );
    let sessions = j["sessions"].as_array().unwrap();
    let names: Vec<_> = sessions
        .iter()
        .map(|s| s["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, ["run", "scripted-session", "idle-600-ticks"]);
    // [run] is the same script as the golden case, so it carries its golden.
    assert_eq!(sessions[0]["golden"]["state_hash"], CUBE_GOLDEN);
    assert_eq!(sessions[0]["golden"]["tick"], 634);
    assert_eq!(sessions[2]["kind"], "ticks");
    assert_eq!(sessions[2]["count"], 600);

    // Script sessions are served from the project, byte for byte.
    let url = sessions[1]["url"].as_str().unwrap();
    assert_eq!(sessions[0]["url"], url, "one URL per distinct script file");
    let r = get(&srv, &format!("/{url}"));
    assert_eq!(r.status, 200);
    assert_eq!(r.header("content-type"), Some("application/json"));
    assert!(r.body == fs::read(p.join("tests/session.script.json")).unwrap());
}

#[test]
fn unknown_paths_methods_and_foreign_hosts_are_refused() {
    let tmp = TempDir::new().unwrap();
    let p = world_project(tmp.path());
    let srv = serve(&p, tmp.path(), &[]);
    let host = format!("127.0.0.1:{}", srv.port);
    for path in [
        "/nope",
        "/vudo.toml",
        "/manifest.toml",
        "/my-world.wasm",
        "/../vudo.toml",
        "/_shared/../../vudo.toml",
        "/_shared/vendor-check.mjs",
        "/sessions/9",
        "/sessions/../vudo.toml",
    ] {
        assert_eq!(request(srv.port, "GET", path, &host).status, 404, "{path}");
    }
    assert_eq!(request(srv.port, "POST", "/", &host).status, 405);
    assert_eq!(request(srv.port, "HEAD", "/spirit.wasm", &host).status, 200);
    assert!(request(srv.port, "HEAD", "/spirit.wasm", &host)
        .body
        .is_empty());
    // DNS rebinding: a page on another origin that resolves to 127.0.0.1
    // must not read the project.
    assert_eq!(
        request(srv.port, "GET", "/project.json", "evil.example:80").status,
        403
    );
    let local = format!("localhost:{}", srv.port);
    assert_eq!(request(srv.port, "GET", "/", &local).status, 200);
}

#[test]
fn the_static_demo_project_matches_what_serve_generates() {
    // demos/player/project.json is what the browser smoke plays in CI
    // without a vudo binary: it must describe the same sessions and goldens
    // serve generates for the world template.
    let tmp = TempDir::new().unwrap();
    let p = world_project(tmp.path());
    let srv = serve(&p, tmp.path(), &[]);
    let served: serde_json::Value =
        serde_json::from_slice(&get(&srv, "/project.json").body).unwrap();
    let demo: serde_json::Value = serde_json::from_slice(&demos("player/project.json")).unwrap();
    let strip = |v: &serde_json::Value| {
        let mut v = v.clone();
        for s in v["sessions"].as_array_mut().unwrap() {
            let o = s.as_object_mut().unwrap();
            o.remove("url");
            o.remove("file");
        }
        v
    };
    for k in ["format", "fixed_hz", "capabilities"] {
        assert_eq!(served[k], demo[k], "{k}");
    }
    assert_eq!(strip(&served)["sessions"], strip(&demo)["sessions"]);
    assert_eq!(served["wasm"]["sha256"], demo["wasm"]["sha256"]);
}

#[test]
fn wasm_flag_serves_a_bare_world_wasm_without_a_project() {
    let tmp = TempDir::new().unwrap();
    let wasm = repo().join("demos/cube/vendor/cube.wasm");
    let srv = serve(tmp.path(), tmp.path(), &["--wasm", wasm.to_str().unwrap()]);
    let r = get(&srv, "/spirit.wasm");
    assert_eq!(r.status, 200);
    assert!(r.body == fs::read(&wasm).unwrap());
    let j: serde_json::Value = serde_json::from_slice(&get(&srv, "/project.json").body).unwrap();
    assert_eq!(j["name"], "cube");
    assert_eq!(j["sessions"], serde_json::json!([]));
    // No manifest: the families the wasm imports are granted (local play).
    assert_eq!(
        j["capabilities"],
        serde_json::json!(["world_time", "world_input", "world_render"])
    );
}

#[test]
fn refuses_a_wasm_that_is_not_a_world_spirit() {
    let tmp = TempDir::new().unwrap();
    let legacy = tmp.path().join("legacy.wasm");
    fs::write(
        &legacy,
        wat::parse_str(r#"(module (func (export "main") (result i64) i64.const 0))"#).unwrap(),
    )
    .unwrap();
    let o = vudo(tmp.path(), tmp.path())
        .args(["serve", "--port", "0", "--wasm", legacy.to_str().unwrap()])
        .output()
        .unwrap();
    let t = format!(
        "{}{}",
        String::from_utf8_lossy(&o.stdout),
        String::from_utf8_lossy(&o.stderr)
    );
    assert!(!o.status.success(), "must fail:\n{t}");
    assert!(t.contains("not a vudo_world_v1 world Spirit"), "{t}");
    assert!(!t.contains("http://"), "must not start serving:\n{t}");
}

#[test]
fn a_missing_build_output_without_sources_is_an_error_not_a_hang() {
    let tmp = TempDir::new().unwrap();
    let p = world_project(tmp.path());
    fs::remove_file(p.join("my-world.wasm")).unwrap();
    fs::remove_dir_all(p.join("src")).unwrap();
    fs::remove_file(p.join("Cargo.toml")).unwrap();
    let o = vudo(&p, tmp.path())
        .args(["serve", "--port", "0"])
        .output()
        .unwrap();
    assert!(!o.status.success());
}
