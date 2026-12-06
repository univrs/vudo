//! A DOLOS node's Spirit package format and HTTP API (Spirit Hosting Plan H2d-3).
//!
//! This is the client side of univrs/network `mycelial-node` `spirit_host`:
//!
//! * **Package**: JSON `{manifest, wasm, wasm_signature}`. `manifest` is a
//!   [`Manifest`] signed by its `author` key (`Manifest::sign`), `wasm` is the
//!   module in standard base64, and `wasm_signature` is the author's hex
//!   Ed25519 signature over SHA-256(wasm) (`SigningKey::sign_prehashed`). A
//!   node refuses (403) a package unless both signatures verify.
//! * **Publish**: `POST /api/packages` with the exact package bytes. The node
//!   stores them under SHA-256(bytes), announces them, and puts the name
//!   record `author/name@version` → hash into the DHT.
//! * **Summon**: `POST /api/spirits {name | hash, entry, args, fuel}`. The node
//!   resolves the name in the DHT, fetches the package from a provider through
//!   its verified path, and runs it. `201` = the run completed; `422` = it ran
//!   and failed, or (RFC 0004 C4) it is a world Spirit
//!   (`world_spirit_client_run`) or has an unknown ABI (`unsupported_abi`).
//! * **Read** (public, RFC 0004 C3): `GET /api/packages/<hash>` serves the
//!   exact bytes; `GET /api/packages/resolve?name=…` maps a name to a hash
//!   (rate-limited: 1 r/s, so answers are cached per [`Node`]).
//! * **Auth** (RFC 0004 C2 option (i)): writes go through nginx Basic auth;
//!   [`BasicAuth`] is read from an env var named in `vudo.toml`, never stored.

use anyhow::{bail, Context, Result};
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use spirit_runtime::{Manifest, Signature, SigningKey, VerifyingKey};

/// A signed Spirit package exactly as a node stores and serves it.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SignedPackage {
    pub manifest: Manifest,
    /// Base64 (standard) WASM module.
    pub wasm: String,
    /// Hex Ed25519 signature by the manifest author over SHA-256(wasm).
    pub wasm_signature: String,
}

impl SignedPackage {
    /// Sign `wasm` and `manifest` with `key`. The manifest's `author` must be
    /// `key`'s public key: a node refuses anything else, and the author is
    /// part of the Spirit's name, so it is never rewritten here.
    pub fn sign(mut manifest: Manifest, wasm: &[u8], key: &SigningKey) -> Result<Self> {
        check_wasm(wasm)?;
        let public = key.verifying_key().to_hex();
        if !manifest.author.eq_ignore_ascii_case(&public) {
            bail!(
                "manifest author {} is not the signing key {public}; set `author = \"{public}\"` in the manifest or sign with the author's key",
                manifest.author
            );
        }
        manifest.signature = None;
        let ed = ed25519_dalek::SigningKey::from_bytes(&key.to_bytes());
        manifest.signature = Some(manifest.sign(&ed).context("sign manifest")?);
        Ok(Self {
            manifest,
            wasm: base64::engine::general_purpose::STANDARD.encode(wasm),
            wasm_signature: key.sign_prehashed(wasm).to_hex(),
        })
    }

    /// The checks a node makes before it stores or loads a package. Returns
    /// the WASM bytes.
    pub fn verify(&self) -> Result<Vec<u8>> {
        self.manifest
            .verify()
            .map_err(|e| anyhow::anyhow!("manifest: {e}"))?;
        let wasm = base64::engine::general_purpose::STANDARD
            .decode(&self.wasm)
            .context("wasm is not base64")?;
        check_wasm(&wasm)?;
        let author = VerifyingKey::from_hex(&self.manifest.author)
            .map_err(|e| anyhow::anyhow!("author key: {e}"))?;
        let sig = Signature::from_hex(&self.wasm_signature)
            .map_err(|e| anyhow::anyhow!("wasm_signature: {e}"))?;
        author
            .verify_prehashed(&wasm, &sig)
            .map_err(|_| anyhow::anyhow!("wasm is not signed by the manifest author"))?;
        Ok(wasm)
    }

    /// The Spirit's network name, `author/name@version`.
    pub fn name(&self) -> String {
        let m = &self.manifest;
        format!("{}/{}@{}", m.author.to_ascii_lowercase(), m.name, m.version)
    }

    /// The bytes to publish. Their SHA-256 is the package's content address.
    pub fn to_bytes(&self) -> Result<Vec<u8>> {
        Ok(serde_json::to_vec_pretty(self)?)
    }

    pub fn from_bytes(bytes: &[u8]) -> Result<Self> {
        serde_json::from_slice(bytes).context("not a signed Spirit package (run `vudo sign`)")
    }
}

fn check_wasm(wasm: &[u8]) -> Result<()> {
    if wasm.len() < 8 || &wasm[0..4] != b"\0asm" {
        bail!("not a WASM module (missing \\0asm magic)");
    }
    Ok(())
}

/// Content address: lowercase hex SHA-256 of the exact package bytes.
pub fn content_hash(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn is_content_hash(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// What a node answers to a publish.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Published {
    pub hash: String,
    pub name: String,
    pub version: String,
    pub author: String,
    pub size: usize,
}

impl Published {
    /// `author/name@version`, the name to summon it by.
    pub fn spirit_name(&self) -> String {
        format!(
            "{}/{}@{}",
            self.author.to_ascii_lowercase(),
            self.name,
            self.version
        )
    }
}

/// A Spirit instance as a node reports it after a run.
#[derive(Debug, Clone, Deserialize)]
pub struct Instance {
    pub id: String,
    pub name: String,
    pub version: String,
    pub author: String,
    pub entry: String,
    /// `completed` or `failed`.
    pub state: String,
    pub result: Vec<Value>,
    pub fuel_consumed: u64,
    #[serde(default)]
    pub credits_charged: u64,
    pub error: Option<String>,
}

/// Which Spirit to summon: a name `author/name@version` or a content hash.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Target {
    Name(String),
    Hash(String),
}

impl std::str::FromStr for Target {
    type Err = anyhow::Error;

    fn from_str(s: &str) -> Result<Self> {
        if is_content_hash(s) {
            return Ok(Target::Hash(s.to_string()));
        }
        let ok = s
            .split_once('/')
            .and_then(|(author, rest)| rest.rsplit_once('@').map(|(n, v)| (author, n, v)))
            .is_some_and(|(author, name, version)| {
                author.len() == 64
                    && author.bytes().all(|b| b.is_ascii_hexdigit())
                    && !name.is_empty()
                    && !name.contains('/')
                    && !version.is_empty()
            });
        if !ok {
            bail!("not a Spirit name `<author key hex>/<name>@<version>` or a SHA-256 hash: {s}");
        }
        Ok(Target::Name(s.to_string()))
    }
}

/// A summon: run `entry(args)` of the target on the node.
#[derive(Debug, Clone)]
pub struct Summon {
    pub target: Target,
    pub entry: String,
    pub args: Vec<i64>,
    pub fuel: Option<u64>,
}

/// Where the browser player lives (RFC 0004 D4c).
pub const PLAY_BASE: &str = "https://vudo.univrs.io/play";

/// The host ABI of world Spirits (RFC 0004 C1).
pub const WORLD_ABI: &str = "vudo_world_v1";

/// Browser player URL for a Spirit name or content hash.
pub fn play_url(name_or_hash: &str) -> String {
    format!("{PLAY_BASE}/{name_or_hash}")
}

/// The DHT key a node writes for `author/name@version` (`packages::name_key`
/// in mycelial-node).
pub fn dht_name_key(spirit_name: &str) -> String {
    format!("/dolos/spirit-name/{spirit_name}")
}

/// Whether a package is a world Spirit (RFC 0004 C4): its signed manifest
/// says `abi = "vudo_world_v1"`, or its wasm imports `vudo_world_v1`.
pub fn is_world_spirit(manifest: &Manifest, wasm: &[u8]) -> bool {
    manifest.abi.as_deref() == Some(WORLD_ABI)
        || vudo_vm::world::driver::WorldModuleInfo::inspect(wasm)
            .map(|i| i.imports_world())
            .unwrap_or(false)
}

/// Why a world Spirit is not summoned, and where to play it instead.
pub fn world_spirit_message(target: &str) -> String {
    format!(
        "this is a world Spirit (abi {WORLD_ABI}): nodes cannot run it one-shot. \
         Play it locally with `vudo serve` (or headless with `vudo run`), \
         or in the browser at {}",
        play_url(target)
    )
}

/// Basic-auth credentials for a node's write routes (RFC 0004 C2, option
/// (i)). Read from an environment variable at use; never stored. `Debug`
/// does not print the password.
#[derive(Clone, PartialEq, Eq)]
pub struct BasicAuth {
    pub user: String,
    pub password: String,
}

impl std::fmt::Debug for BasicAuth {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BasicAuth")
            .field("user", &self.user)
            .field("password", &"<redacted>")
            .finish()
    }
}

impl BasicAuth {
    /// Parse `user:password`. `source` names where it came from (an env
    /// var) for the error; the value itself is never echoed.
    pub fn parse(value: &str, source: &str) -> Result<Self> {
        match value.trim_end_matches(['\r', '\n']).split_once(':') {
            Some((user, password)) if !user.is_empty() => Ok(Self {
                user: user.to_string(),
                password: password.to_string(),
            }),
            _ => bail!("{source} must hold `user:password` for the node's Basic auth"),
        }
    }
}

/// What a node answered: the status and its body.
fn api_error(status: reqwest::StatusCode, body: &str, sent_auth: bool) -> anyhow::Error {
    let json = serde_json::from_str::<Value>(body).ok();
    let field = |k: &str| {
        json.as_ref()
            .and_then(|v| v[k].as_str().map(str::to_string))
    };
    let msg = field("error").unwrap_or_else(|| body.trim().chars().take(200).collect());
    match status.as_u16() {
        401 if sent_auth => anyhow::anyhow!(
            "the node rejected the credentials (401): check the `user:password` in the env var named by `[publish] auth`"
        ),
        401 => anyhow::anyhow!(
            "the node requires authentication (401): set `[publish] auth = {{ env = \"NEXUS_AUTH\" }}` in vudo.toml (or pass --auth-env NEXUS_AUTH) and export NEXUS_AUTH=user:password"
        ),
        // The node itself answers 403 (with a JSON error) when a signature
        // does not verify; nginx answers 403 (HTML) to a user without write
        // access.
        403 if field("error").is_some() => {
            anyhow::anyhow!("the node refused the package signature (403): {msg}")
        }
        403 => anyhow::anyhow!(
            "forbidden (403): these credentials may not write to the node (the read-only user cannot publish or summon)"
        ),
        429 => anyhow::anyhow!(
            "rate limited by the node (429): wait a few seconds and retry; name resolution allows 1 request/s, so prefer the content hash"
        ),
        422 if msg == "world_spirit_client_run" => anyhow::anyhow!(
            "the node answered 422 world_spirit_client_run: {}",
            world_spirit_message("<author>/<name>@<version>")
        ),
        422 if msg == "unsupported_abi" => anyhow::anyhow!(
            "the node does not support this Spirit's host ABI `{}` (422 unsupported_abi)",
            field("abi").unwrap_or_default()
        ),
        _ => anyhow::anyhow!("node answered {status}: {msg}"),
    }
}

/// A client for one node's HTTP API.
#[derive(Debug, Clone)]
pub struct Node {
    base: String,
    auth: Option<BasicAuth>,
    http: reqwest::Client,
    /// `resolve` answers: the node rate-limits resolution (1 r/s).
    resolved: std::sync::Arc<std::sync::Mutex<std::collections::HashMap<String, String>>>,
}

/// A package fetched from a node and verified locally.
#[derive(Debug, Clone)]
pub struct Fetched {
    /// SHA-256 of `bytes`, the content address.
    pub hash: String,
    /// The exact bytes the node served.
    pub bytes: Vec<u8>,
    pub package: SignedPackage,
    /// The verified wasm.
    pub wasm: Vec<u8>,
}

impl Node {
    /// A client for the node at `base` (e.g. `https://nexus.univrs.io`).
    pub fn new(base: &str, auth: Option<BasicAuth>) -> Self {
        Self {
            base: base.trim_end_matches('/').to_string(),
            auth,
            http: reqwest::Client::new(),
            resolved: Default::default(),
        }
    }

    /// The base URL.
    pub fn base(&self) -> &str {
        &self.base
    }

    fn url(&self, path: &str) -> String {
        format!("{}{path}", self.base)
    }

    fn with_auth(&self, req: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        match &self.auth {
            Some(a) => req.basic_auth(&a.user, Some(&a.password)),
            None => req,
        }
    }

    async fn send(&self, req: reqwest::RequestBuilder) -> Result<(reqwest::StatusCode, String)> {
        let resp = req
            .send()
            .await
            .with_context(|| format!("cannot reach node {}", self.base))?;
        let status = resp.status();
        Ok((status, resp.text().await?))
    }

    /// Publish package `bytes` (`POST /api/packages`, authenticated). The
    /// package is verified locally first; the node's content address must
    /// equal SHA-256 of the bytes sent. Returns the node's record and
    /// whether it was newly stored.
    pub async fn publish(&self, bytes: &[u8]) -> Result<(Published, bool)> {
        SignedPackage::from_bytes(bytes)?
            .verify()
            .map_err(|e| anyhow::anyhow!("refusing to publish: {e:#}"))?;
        let req = self
            .http
            .post(self.url("/api/packages"))
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(bytes.to_vec());
        let (status, body) = self.send(self.with_auth(req)).await?;
        if !status.is_success() {
            return Err(api_error(status, &body, self.auth.is_some()));
        }
        let published: Published =
            serde_json::from_str(&body).with_context(|| format!("unexpected answer: {body}"))?;
        let hash = content_hash(bytes);
        if published.hash != hash {
            bail!(
                "node stored the package as {}, but its content hash is {hash}",
                published.hash
            );
        }
        Ok((published, status == reqwest::StatusCode::CREATED))
    }

    /// Resolve `author/name@version` to a content hash (public
    /// `GET /api/packages/resolve`). Cached per client.
    pub async fn resolve(&self, name: &str) -> Result<String> {
        if let Some(h) = self.resolved.lock().unwrap().get(name) {
            return Ok(h.clone());
        }
        let req = self
            .http
            .get(self.url("/api/packages/resolve"))
            .query(&[("name", name)]);
        let (status, body) = self.send(req).await?;
        if status == reqwest::StatusCode::NOT_FOUND {
            bail!("no Spirit named {name} is known to node {}", self.base);
        }
        if !status.is_success() {
            return Err(api_error(status, &body, false));
        }
        let v: Value =
            serde_json::from_str(&body).with_context(|| format!("unexpected answer: {body}"))?;
        let hash = v["hash"]
            .as_str()
            .filter(|h| is_content_hash(h))
            .with_context(|| format!("resolve answered no content hash: {body}"))?
            .to_string();
        self.resolved
            .lock()
            .unwrap()
            .insert(name.to_string(), hash.clone());
        Ok(hash)
    }

    /// Fetch a package by hash or name over the public read API and verify
    /// it locally: SHA-256 of the bytes must be the hash, both signatures
    /// must verify, and a package fetched by name must be that name. If the
    /// node does not hold it and credentials are set, ask the node to pull
    /// it from `providers` (then the announced providers) first.
    pub async fn fetch(&self, target: &Target, providers: &[String]) -> Result<Fetched> {
        let hash = match target {
            Target::Hash(h) => h.clone(),
            Target::Name(n) => self.resolve(n).await?,
        };
        let path = format!("/api/packages/{hash}");
        let (mut status, mut body) = self.get_bytes(&path).await?;
        if status == reqwest::StatusCode::NOT_FOUND && self.auth.is_some() {
            let req = self
                .http
                .post(self.url("/api/packages/fetch"))
                .json(&serde_json::json!({ "hash": hash, "from": providers }));
            let (s, b) = self.send(self.with_auth(req)).await?;
            if !s.is_success() {
                let e = api_error(s, &b, true);
                bail!(
                    "node {} does not hold {hash} and could not pull it: {e}",
                    self.base
                );
            }
            (status, body) = self.get_bytes(&path).await?;
        }
        if status == reqwest::StatusCode::NOT_FOUND {
            bail!(
                "package {hash} is not stored on node {} (with `[publish] auth` set, vudo asks the node to pull it from its providers)",
                self.base
            );
        }
        if !status.is_success() {
            return Err(api_error(status, &String::from_utf8_lossy(&body), false));
        }
        let got = content_hash(&body);
        if got != hash {
            bail!("tampered package: asked for {hash}, the bytes hash to {got}");
        }
        let package = SignedPackage::from_bytes(&body)?;
        let wasm = package
            .verify()
            .map_err(|e| anyhow::anyhow!("tampered package: {e:#}"))?;
        if let Target::Name(n) = target {
            if !package.name().eq_ignore_ascii_case(n) {
                bail!(
                    "tampered name record: {n} resolved to a package for {}",
                    package.name()
                );
            }
        }
        Ok(Fetched {
            hash,
            bytes: body,
            package,
            wasm,
        })
    }

    async fn get_bytes(&self, path: &str) -> Result<(reqwest::StatusCode, Vec<u8>)> {
        let resp = self
            .http
            .get(self.url(path))
            .send()
            .await
            .with_context(|| format!("cannot reach node {}", self.base))?;
        let status = resp.status();
        Ok((status, resp.bytes().await?.to_vec()))
    }

    /// Summon a Spirit on the node (`POST /api/spirits`, authenticated):
    /// it is resolved, fetched and run there. `Ok` only if the node ran it
    /// to completion. A world Spirit is refused with a pointer to the
    /// player (RFC 0004 C4).
    pub async fn summon(&self, req: &Summon) -> Result<Instance> {
        let mut body = serde_json::json!({ "entry": req.entry, "args": req.args });
        let shown = match &req.target {
            Target::Name(n) => {
                body["name"] = Value::from(n.as_str());
                n
            }
            Target::Hash(h) => {
                body["hash"] = Value::from(h.as_str());
                h
            }
        };
        if let Some(f) = req.fuel {
            body["fuel"] = Value::from(f);
        }
        let http = self.http.post(self.url("/api/spirits")).json(&body);
        let (status, text) = self.send(self.with_auth(http)).await?;
        if status == reqwest::StatusCode::UNPROCESSABLE_ENTITY {
            let v: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
            match v["error"].as_str() {
                Some("world_spirit_client_run") => bail!("{}", world_spirit_message(shown)),
                Some("unsupported_abi") => {
                    return Err(api_error(status, &text, self.auth.is_some()))
                }
                _ => {}
            }
        }
        if status != reqwest::StatusCode::CREATED
            && status != reqwest::StatusCode::UNPROCESSABLE_ENTITY
        {
            return Err(api_error(status, &text, self.auth.is_some()));
        }
        let instance: Instance =
            serde_json::from_str(&text).with_context(|| format!("unexpected answer: {text}"))?;
        if status != reqwest::StatusCode::CREATED || instance.state != "completed" {
            bail!(
                "Spirit {} ran on the node and failed: {}",
                instance.id,
                instance.error.as_deref().unwrap_or("unknown error")
            );
        }
        Ok(instance)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use spirit_runtime::SemVer;

    const WASM: &[u8] = b"\0asm\x01\0\0\0";

    fn manifest_for(key: &SigningKey) -> Manifest {
        Manifest::new("hello", SemVer::new(0, 1, 0), key.verifying_key().to_hex())
    }

    #[test]
    fn signed_package_passes_the_node_checks() {
        let key = SigningKey::generate();
        let pkg = SignedPackage::sign(manifest_for(&key), WASM, &key).unwrap();
        assert_eq!(pkg.verify().unwrap(), WASM);
        // Exactly the node's checks (spirit_host::verify), spelled out.
        pkg.manifest.verify().unwrap();
        let wasm = base64::engine::general_purpose::STANDARD
            .decode(&pkg.wasm)
            .unwrap();
        VerifyingKey::from_hex(&pkg.manifest.author)
            .unwrap()
            .verify_prehashed(&wasm, &Signature::from_hex(&pkg.wasm_signature).unwrap())
            .unwrap();
        // Wire shape: exactly these three fields.
        let v: Value = serde_json::from_slice(&pkg.to_bytes().unwrap()).unwrap();
        let mut keys: Vec<_> = v.as_object().unwrap().keys().cloned().collect();
        keys.sort();
        assert_eq!(keys, ["manifest", "wasm", "wasm_signature"]);
        assert_eq!(
            pkg.name(),
            format!("{}/hello@0.1.0", key.verifying_key().to_hex())
        );
    }

    #[test]
    fn sign_never_signs_for_another_author() {
        let key = SigningKey::generate();
        let other = SigningKey::generate();
        let err = SignedPackage::sign(manifest_for(&other), WASM, &key).unwrap_err();
        assert!(err.to_string().contains("not the signing key"), "{err}");
    }

    #[test]
    fn sign_refuses_non_wasm() {
        let key = SigningKey::generate();
        assert!(SignedPackage::sign(manifest_for(&key), b"MANIFEST\nx", &key).is_err());
    }

    #[test]
    fn tampered_wasm_or_manifest_fails_verification() {
        let key = SigningKey::generate();
        let pkg = SignedPackage::sign(manifest_for(&key), WASM, &key).unwrap();

        let mut wasm = pkg.clone();
        wasm.wasm = base64::engine::general_purpose::STANDARD.encode(b"\0asm\x01\0\0\x01");
        assert!(wasm.verify().is_err(), "swapped wasm must not verify");

        let mut manifest = pkg.clone();
        manifest.manifest.name = "evil".into();
        assert!(
            manifest.verify().is_err(),
            "edited manifest must not verify"
        );

        let mut unsigned = pkg;
        unsigned.manifest.signature = None;
        assert!(unsigned.verify().is_err());
    }

    #[test]
    fn targets_are_names_or_hashes() {
        let author = "ab".repeat(32);
        let hash = "0f".repeat(32);
        assert_eq!(
            format!("{author}/hello@0.1.0").parse::<Target>().unwrap(),
            Target::Name(format!("{author}/hello@0.1.0"))
        );
        assert_eq!(hash.parse::<Target>().unwrap(), Target::Hash(hash.clone()));
        for bad in [
            "hello",
            "@someone/thing",
            "abc/hello@1",
            &format!("{author}/hello"),
        ] {
            assert!(bad.parse::<Target>().is_err(), "{bad}");
        }
    }

    #[tokio::test]
    async fn publish_refuses_an_unsigned_package_before_any_network_call() {
        let key = SigningKey::generate();
        let mut pkg = SignedPackage::sign(manifest_for(&key), WASM, &key).unwrap();
        pkg.manifest.signature = None;
        // Port 9 (discard) on a reserved address: a network attempt would
        // fail with "cannot reach", not "refusing to publish".
        let err = Node::new("http://127.0.0.1:9", None)
            .publish(&pkg.to_bytes().unwrap())
            .await
            .unwrap_err();
        assert!(
            format!("{err:#}").contains("refusing to publish"),
            "{err:#}"
        );
    }

    #[test]
    fn basic_auth_parses_user_password_and_never_echoes_it() {
        let a = BasicAuth::parse("alice:s3cr:et\n", "NEXUS_AUTH").unwrap();
        assert_eq!(a.user, "alice");
        assert_eq!(a.password, "s3cr:et");
        assert!(!format!("{a:?}").contains("s3cr"));
        let err = BasicAuth::parse("hunter2", "NEXUS_AUTH").unwrap_err();
        assert!(err.to_string().contains("NEXUS_AUTH"), "{err}");
        assert!(!err.to_string().contains("hunter2"), "{err}");
    }

    #[test]
    fn world_spirits_are_detected_by_manifest_abi() {
        let key = SigningKey::generate();
        let mut m = manifest_for(&key);
        assert!(!is_world_spirit(&m, WASM));
        m.abi = Some(WORLD_ABI.into());
        assert!(is_world_spirit(&m, WASM));
    }

    #[test]
    fn play_urls_and_dht_keys() {
        let name = format!("{}/w@0.1.0", "ab".repeat(32));
        assert_eq!(
            play_url(&name),
            format!("https://vudo.univrs.io/play/{name}")
        );
        assert_eq!(dht_name_key(&name), format!("/dolos/spirit-name/{name}"));
    }
}
