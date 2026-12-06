//! RFC 0004 D4c through the `vudo` binary against a local mock node: no
//! test here touches the network beyond 127.0.0.1 or needs a secret.
//!
//! Oracles: `vudo publish` sends Basic auth from the env var `[publish] auth`
//! names and a SignedPackage that verifies; a missing env var fails before
//! any request; 401/403/429/422 become clear messages; `vudo fetch` verifies
//! and rejects tampered packages; the C1 v2 manifest fields survive the round
//! trip; `--dry-run` output verifies with spirit_runtime.

use base64::Engine as _;
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::sync::{Arc, Mutex};
use tempfile::TempDir;
use vudo_cli::node::SignedPackage;
use vudo_cli::spirit_runtime::{Manifest, Signature, SigningKey, VerifyingKey};

// ── mock node ─────────────────────────────────────────────────────────────

#[derive(Debug, Clone)]
struct Req {
    method: String,
    /// Path and query.
    path: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl Req {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
}

type Reply = (u16, Vec<u8>);

struct MockNode {
    url: String,
    requests: Arc<Mutex<Vec<Req>>>,
}

impl MockNode {
    fn start(reply: impl Fn(&Req) -> Reply + Send + Sync + 'static) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let requests = Arc::new(Mutex::new(Vec::new()));
        let log = requests.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { continue };
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap_or(0) == 0 {
                    continue;
                }
                let mut parts = line.split_whitespace();
                let method = parts.next().unwrap_or_default().to_string();
                let path = parts.next().unwrap_or_default().to_string();
                let mut headers = Vec::new();
                loop {
                    let mut h = String::new();
                    reader.read_line(&mut h).unwrap();
                    let h = h.trim_end();
                    if h.is_empty() {
                        break;
                    }
                    if let Some((k, v)) = h.split_once(':') {
                        headers.push((k.trim().to_string(), v.trim().to_string()));
                    }
                }
                let len = headers
                    .iter()
                    .find(|(k, _)| k.eq_ignore_ascii_case("content-length"))
                    .and_then(|(_, v)| v.parse().ok())
                    .unwrap_or(0);
                let mut body = vec![0; len];
                reader.read_exact(&mut body).unwrap();
                let req = Req {
                    method,
                    path,
                    headers,
                    body,
                };
                let (status, payload) = reply(&req);
                log.lock().unwrap().push(req);
                let head = format!(
                    "HTTP/1.1 {status} X\r\nContent-Length: {}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n",
                    payload.len()
                );
                let _ = stream.write_all(head.as_bytes());
                let _ = stream.write_all(&payload);
            }
        });
        Self { url, requests }
    }

    fn requests(&self) -> Vec<Req> {
        self.requests.lock().unwrap().clone()
    }
}

fn json(status: u16, v: serde_json::Value) -> Reply {
    (status, v.to_string().into_bytes())
}

fn sha(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

/// The node's answer to a publish: `PackageInfo` for the bytes received.
fn published(req: &Req) -> Reply {
    let pkg: serde_json::Value = serde_json::from_slice(&req.body).unwrap();
    let m = &pkg["manifest"];
    let v = &m["version"];
    json(
        201,
        serde_json::json!({
            "hash": sha(&req.body),
            "name": m["name"],
            "version": format!("{}.{}.{}", v["major"], v["minor"], v["patch"]),
            "author": m["author"],
            "size": req.body.len(),
        }),
    )
}

// ── project fixtures ──────────────────────────────────────────────────────

fn repo() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn cube_wasm() -> Vec<u8> {
    fs::read(repo().join("demos/cube/vendor/cube.wasm")).unwrap()
}

fn vudo(args: &[&str], dir: &Path, home: &Path, env: &[(&str, &str)]) -> Output {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_vudo"));
    cmd.args(args)
        .current_dir(dir)
        .env("HOME", home)
        .env_remove("NEXUS_AUTH");
    for (k, v) in env {
        cmd.env(k, v);
    }
    cmd.output().expect("run vudo")
}

fn text(o: &Output) -> String {
    format!(
        "{}{}",
        String::from_utf8_lossy(&o.stdout),
        String::from_utf8_lossy(&o.stderr)
    )
}

fn ok(o: &Output, what: &str) -> String {
    let t = text(o);
    assert!(o.status.success(), "{what} failed:\n{t}");
    t
}

fn failed(o: &Output, what: &str) -> String {
    let t = text(o);
    assert!(!o.status.success(), "{what} unexpectedly succeeded:\n{t}");
    t
}

/// A world project as `vudo new --template world` makes it, with a prebuilt
/// wasm (the vendored cube) so nothing is compiled. Returns (home, project,
/// author).
fn world_project(node: &str, publish_extra: &str) -> (TempDir, PathBuf, String) {
    let home = TempDir::new().unwrap();
    let project = home.path().join("my-world");
    fs::create_dir_all(&project).unwrap();
    let out = ok(
        &vudo(&["keygen"], home.path(), home.path(), &[]),
        "vudo keygen",
    );
    let author = out
        .lines()
        .find_map(|l| l.split("Public key:").nth(1))
        .map(|s| s.trim().to_string())
        .expect("keygen prints the public key");
    let manifest = include_str!("../templates/world/manifest.toml.tmpl")
        .replace("{{name}}", "my-world")
        .replace("{{author}}", &author);
    fs::write(project.join("manifest.toml"), manifest).unwrap();
    fs::write(
        project.join("vudo.toml"),
        format!(
            "[build]\ntrack = \"rust\"\noutput = \"my-world.wasm\"\n\n[publish]\nnode = \"{node}\"\nauth = {{ env = \"NEXUS_AUTH\" }}\n{publish_extra}"
        ),
    )
    .unwrap();
    // Written last: the build output is newer than every source.
    fs::write(project.join("my-world.wasm"), cube_wasm()).unwrap();
    (home, project, author)
}

/// The checks a node makes (`spirit_host::verify`), with spirit_runtime only.
fn assert_node_accepts(bytes: &[u8]) -> serde_json::Value {
    let v: serde_json::Value = serde_json::from_slice(bytes).unwrap();
    let manifest: Manifest = serde_json::from_value(v["manifest"].clone()).unwrap();
    manifest.verify().expect("manifest signature verifies");
    let wasm = base64::engine::general_purpose::STANDARD
        .decode(v["wasm"].as_str().unwrap())
        .unwrap();
    assert_eq!(wasm, cube_wasm());
    VerifyingKey::from_hex(&manifest.author)
        .unwrap()
        .verify_prehashed(
            &wasm,
            &Signature::from_hex(v["wasm_signature"].as_str().unwrap()).unwrap(),
        )
        .expect("wasm signature verifies");
    v
}

// ── publish ───────────────────────────────────────────────────────────────

#[test]
fn dry_run_writes_a_package_that_verifies_and_sends_nothing() {
    let node = MockNode::start(|_| json(500, serde_json::json!({})));
    let (home, project, author) = world_project(
        &node.url,
        "[publish.pricing]\nbase_cost = 7\nper_fuel_cost = 3\n",
    );

    let out = ok(
        &vudo(&["publish", "--dry-run"], &project, home.path(), &[]),
        "vudo publish --dry-run",
    );
    assert!(
        node.requests().is_empty(),
        "dry run must not touch the node"
    );

    let bytes = fs::read(project.join("my-world.signed.spirit")).unwrap();
    let hash = sha(&bytes);
    let name = format!("{author}/my-world@0.1.0");
    assert!(out.contains(&format!("Content hash: {hash}")), "{out}");
    assert!(out.contains(&format!("/dolos/spirit-name/{name}")), "{out}");
    assert!(
        out.contains(&format!("https://vudo.univrs.io/play/{name}")),
        "{out}"
    );
    assert!(
        out.contains(&format!("https://vudo.univrs.io/play/{hash}")),
        "{out}"
    );

    // C1 v2 fields and [publish.pricing] are in the signed manifest.
    let v = assert_node_accepts(&bytes);
    let m = &v["manifest"];
    assert_eq!(m["abi"], "vudo_world_v1");
    assert_eq!(m["world"]["fixed_hz"], 60);
    assert_eq!(m["presentation"]["tags"][0], "world");
    assert_eq!(m["pricing"]["base_cost"], 7);
    assert_eq!(m["pricing"]["per_fuel_cost"], 3);
    let manifest: Manifest = serde_json::from_value(m.clone()).unwrap();
    let mut unpriced = manifest.clone();
    unpriced.pricing = None;
    assert_ne!(
        manifest.content_hash(),
        unpriced.content_hash(),
        "pricing is covered by the signature"
    );

    // The key lives outside the project, owner-only.
    let key = home.path().join(".config/vudo/keys/default.key");
    assert!(key.is_file());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(&key).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    assert!(fs::read_dir(&project).unwrap().all(|e| !e
        .unwrap()
        .file_name()
        .to_string_lossy()
        .ends_with(".key")));

    // `vudo sign --verify` accepts the dry-run output.
    ok(
        &vudo(
            &["sign", "--verify", "my-world.signed.spirit"],
            &project,
            home.path(),
            &[],
        ),
        "vudo sign --verify",
    );
}

#[test]
fn publish_sends_basic_auth_from_env_and_a_verifying_package() {
    let node = MockNode::start(published);
    let (home, project, author) = world_project(&node.url, "");

    let out = ok(
        &vudo(
            &["publish"],
            &project,
            home.path(),
            &[("NEXUS_AUTH", "alice:s3cret")],
        ),
        "vudo publish",
    );
    let reqs = node.requests();
    assert_eq!(reqs.len(), 1, "{reqs:?}");
    let r = &reqs[0];
    assert_eq!(
        (r.method.as_str(), r.path.as_str()),
        ("POST", "/api/packages")
    );
    assert_eq!(
        r.header("authorization"),
        Some(
            format!(
                "Basic {}",
                base64::engine::general_purpose::STANDARD.encode("alice:s3cret")
            )
            .as_str()
        )
    );
    assert_node_accepts(&r.body);
    // The bytes sent are the bytes written locally.
    assert_eq!(
        r.body,
        fs::read(project.join("my-world.signed.spirit")).unwrap()
    );
    let name = format!("{author}/my-world@0.1.0");
    assert!(out.contains(&format!("{name} published")), "{out}");
    assert!(out.contains(&sha(&r.body)), "{out}");
    assert!(
        out.contains(&format!("https://vudo.univrs.io/play/{name}")),
        "{out}"
    );
    assert!(
        !out.contains("s3cret"),
        "the secret is never printed: {out}"
    );
}

#[test]
fn missing_auth_env_var_is_a_clear_error_and_no_request() {
    let node = MockNode::start(published);
    let (home, project, _) = world_project(&node.url, "");

    let out = failed(
        &vudo(&["publish"], &project, home.path(), &[]),
        "vudo publish without NEXUS_AUTH",
    );
    assert!(out.contains("NEXUS_AUTH is not set"), "{out}");
    assert!(node.requests().is_empty(), "no request without credentials");

    let out = failed(
        &vudo(
            &["publish"],
            &project,
            home.path(),
            &[("NEXUS_AUTH", "no-colon")],
        ),
        "vudo publish with malformed NEXUS_AUTH",
    );
    assert!(out.contains("user:password"), "{out}");
    assert!(
        !out.contains("no-colon"),
        "the value is never echoed: {out}"
    );
    assert!(node.requests().is_empty());
}

#[test]
fn inline_secret_in_vudo_toml_is_refused() {
    let node = MockNode::start(published);
    let (home, project, _) = world_project(&node.url, "");
    let toml = fs::read_to_string(project.join("vudo.toml"))
        .unwrap()
        .replace(
            "auth = { env = \"NEXUS_AUTH\" }",
            "auth = \"alice:hunter2\"",
        );
    fs::write(project.join("vudo.toml"), toml).unwrap();
    let out = failed(
        &vudo(&["publish"], &project, home.path(), &[]),
        "vudo publish with inline auth",
    );
    assert!(out.contains("vudo.toml"), "{out}");
    assert!(out.contains("must be a reference"), "{out}");
    assert!(!out.contains("hunter2"), "{out}");
    assert!(node.requests().is_empty());
}

#[test]
fn node_errors_become_clear_messages() {
    let cases: [(u16, &str, &str); 5] = [
        (
            401,
            "<html>401 Authorization Required</html>",
            "rejected the credentials",
        ),
        (
            403,
            "<html>403 Forbidden</html>",
            "read-only user cannot publish",
        ),
        (
            403,
            r#"{"error":"wasm is not signed by the manifest author"}"#,
            "refused the package signature",
        ),
        (429, "<html>429 Too Many Requests</html>", "rate limited"),
        (
            422,
            r#"{"error":"unsupported_abi","abi":"vudo_v9"}"#,
            "host ABI `vudo_v9`",
        ),
    ];
    for (status, body, expect) in cases {
        let node = MockNode::start(move |_| (status, body.as_bytes().to_vec()));
        let (home, project, _) = world_project(&node.url, "");
        let out = failed(
            &vudo(
                &["publish"],
                &project,
                home.path(),
                &[("NEXUS_AUTH", "u:p")],
            ),
            &format!("vudo publish ({status})"),
        );
        assert!(out.contains(expect), "{status}: {out}");
        assert!(!out.contains("published on"), "{out}");
    }

    // 401 without any credentials configured says how to configure them.
    let node = MockNode::start(|_| (401, b"<html>401</html>".to_vec()));
    let (home, project, _) = world_project(&node.url, "");
    fs::write(
        project.join("vudo.toml"),
        format!(
            "[build]\ntrack = \"rust\"\noutput = \"my-world.wasm\"\n[publish]\nnode = \"{}\"\n",
            node.url
        ),
    )
    .unwrap();
    fs::write(project.join("my-world.wasm"), cube_wasm()).unwrap();
    let out = failed(
        &vudo(&["publish"], &project, home.path(), &[]),
        "vudo publish (401, no auth)",
    );
    assert!(out.contains("requires authentication"), "{out}");
    assert!(out.contains("NEXUS_AUTH"), "{out}");
}

// ── fetch ─────────────────────────────────────────────────────────────────

/// A signed world package as `vudo publish` makes it.
fn world_package() -> (Vec<u8>, String) {
    let key = SigningKey::generate();
    let author = key.verifying_key().to_hex();
    let manifest: Manifest = toml::from_str(
        &include_str!("../templates/world/manifest.toml.tmpl")
            .replace("{{name}}", "orb")
            .replace("{{author}}", &author),
    )
    .unwrap();
    let pkg = SignedPackage::sign(manifest, &cube_wasm(), &key).unwrap();
    let name = pkg.name();
    (pkg.to_bytes().unwrap(), name)
}

/// A node serving `served` for `hash` and resolving `name` to `hash`.
fn serving(name: String, hash: String, served: Vec<u8>) -> MockNode {
    MockNode::start(move |r| {
        if r.path.starts_with("/api/packages/resolve?") {
            let q = r.path.split_once("name=").unwrap().1;
            let q = q.replace("%2F", "/").replace("%40", "@");
            if q == name {
                return json(
                    200,
                    serde_json::json!({"name": name, "hash": hash, "providers": []}),
                );
            }
            return json(404, serde_json::json!({"error": "unknown name"}));
        }
        if r.path == format!("/api/packages/{hash}") {
            return (200, served.clone());
        }
        if r.method == "POST" && r.path == "/api/spirits" {
            return json(500, serde_json::json!({"error": "must not be called"}));
        }
        json(404, serde_json::json!({"error": "not found"}))
    })
}

#[test]
fn fetch_by_name_and_hash_verifies_and_keeps_v2_fields() {
    let (bytes, name) = world_package();
    let hash = sha(&bytes);
    let node = serving(name.clone(), hash.clone(), bytes.clone());
    let tmp = TempDir::new().unwrap();

    for (target, file) in [(name.as_str(), "a.spirit"), (hash.as_str(), "b.spirit")] {
        let out = ok(
            &vudo(
                &["fetch", target, "--node", &node.url, "-o", file],
                tmp.path(),
                tmp.path(),
                &[],
            ),
            "vudo fetch",
        );
        assert!(out.contains("Signatures verified"), "{out}");
        assert!(out.contains("ABI: vudo_world_v1"), "{out}");
        assert!(out.contains("60 Hz"), "{out}");
        assert_eq!(fs::read(tmp.path().join(file)).unwrap(), bytes);
    }
    let v = assert_node_accepts(&bytes);
    assert_eq!(v["manifest"]["world"]["exports"][0], "init");
    // No auth was configured, so no request carried credentials.
    assert!(node
        .requests()
        .iter()
        .all(|r| r.header("authorization").is_none() && r.method == "GET"));
}

#[test]
fn fetch_rejects_tampered_packages_and_writes_nothing() {
    let (bytes, name) = world_package();
    let tmp = TempDir::new().unwrap();

    // Manifest edited after signing, served under the edited bytes' hash.
    let mut v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    v["manifest"]["world"]["fixed_hz"] = 30.into();
    let tampered = serde_json::to_vec_pretty(&v).unwrap();
    let node = serving(name.clone(), sha(&tampered), tampered.clone());
    let out = failed(
        &vudo(
            &["fetch", &sha(&tampered), "--node", &node.url, "-o", "x"],
            tmp.path(),
            tmp.path(),
            &[],
        ),
        "vudo fetch (tampered manifest)",
    );
    assert!(out.contains("tampered package"), "{out}");

    // Bytes that do not hash to the address asked for.
    let node = serving(name.clone(), sha(&bytes), tampered);
    for target in [sha(&bytes), name.clone()] {
        let out = failed(
            &vudo(
                &["fetch", &target, "--node", &node.url, "-o", "x"],
                tmp.path(),
                tmp.path(),
                &[],
            ),
            "vudo fetch (hash mismatch)",
        );
        assert!(out.contains("tampered package"), "{out}");
    }

    // A name record pointing at another Spirit's (valid) package.
    let (other, _) = world_package();
    let node = serving(name.clone(), sha(&other), other);
    let out = failed(
        &vudo(
            &["fetch", &name, "--node", &node.url, "-o", "x"],
            tmp.path(),
            tmp.path(),
            &[],
        ),
        "vudo fetch (wrong name record)",
    );
    assert!(out.contains("tampered name record"), "{out}");
    assert!(!tmp.path().join("x").exists(), "nothing is written");
}

// ── summon ────────────────────────────────────────────────────────────────

#[test]
fn summon_of_a_world_spirit_is_refused_before_invoking() {
    // A pre-N2 node would run it one-shot: vudo reads the package first.
    let (bytes, name) = world_package();
    let node = serving(name.clone(), sha(&bytes), bytes);
    let tmp = TempDir::new().unwrap();
    let out = failed(
        &vudo(
            &["summon", &name, "--node", &node.url],
            tmp.path(),
            tmp.path(),
            &[],
        ),
        "vudo summon (world)",
    );
    assert!(out.contains("world Spirit"), "{out}");
    assert!(out.contains("vudo serve"), "{out}");
    assert!(
        out.contains(&format!("https://vudo.univrs.io/play/{name}")),
        "{out}"
    );
    assert!(node.requests().iter().all(|r| r.path != "/api/spirits"));
}

#[test]
fn summon_maps_the_n2_422_answers() {
    let name = format!("{}/orb@0.1.0", "ab".repeat(32));
    for (body, expect) in [
        (
            r#"{"error":"world_spirit_client_run","abi":"vudo_world_v1"}"#,
            "vudo serve",
        ),
        (
            r#"{"error":"unsupported_abi","abi":"vudo_v9"}"#,
            "`vudo_v9`",
        ),
    ] {
        // The package is not readable here (404), so the node decides.
        let node = MockNode::start(move |r| {
            if r.path == "/api/spirits" {
                (422, body.as_bytes().to_vec())
            } else {
                json(404, serde_json::json!({"error": "not found"}))
            }
        });
        let tmp = TempDir::new().unwrap();
        let out = failed(
            &vudo(
                &[
                    "summon",
                    &name,
                    "--node",
                    &node.url,
                    "--auth-env",
                    "NEXUS_AUTH",
                ],
                tmp.path(),
                tmp.path(),
                &[("NEXUS_AUTH", "u:p")],
            ),
            "vudo summon (422)",
        );
        assert!(out.contains(expect), "{out}");
        assert!(!out.contains("ran on the node"), "{out}");
        let post = node
            .requests()
            .into_iter()
            .find(|r| r.path == "/api/spirits")
            .expect("summon posted");
        assert!(post.header("authorization").is_some());
    }
}
