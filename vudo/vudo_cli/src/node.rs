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
//! * **World run** (RFC 0004 N4): the same `POST /api/spirits` with
//!   `"kind": "world"` and exactly one of `"ticks": N` or `"script": {…}`
//!   (`vudo-world-script/1`) drives a headless world instance with the shared
//!   driver; `fuel` is the budget for the whole run ([`node_fuel_budget`]).
//!   `201` answers `result: [{tick, state_hash}]`, entry `"world"`; see
//!   [`Node::summon_world`] for every refusal.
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
    /// DOLOS lifecycle (`dormant`, `wilt`, …); absent on old nodes.
    #[serde(default)]
    pub lifecycle: Option<String>,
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

/// A node's fuel cap for one run (`NODE_MAX_FUEL` in mycelial-node).
pub const NODE_MAX_FUEL: u64 = 50_000_000;

/// The budget a node uses when neither the request nor the signed manifest
/// sets one (`DEFAULT_FUEL` in mycelial-node).
pub const NODE_DEFAULT_FUEL: u64 = 1_000_000;

/// The fuel budget a node gives a run (`limits_for` in mycelial-node): a
/// requested budget may lower the manifest's signed `resources.fuel`, never
/// raise it; without either it is [`NODE_DEFAULT_FUEL`]; always capped at
/// [`NODE_MAX_FUEL`].
pub fn node_fuel_budget(signed: Option<u64>, requested: Option<u64>) -> u64 {
    match (requested, signed) {
        (Some(r), Some(d)) => r.min(d),
        (r, d) => r.or(d).unwrap_or(NODE_DEFAULT_FUEL),
    }
    .clamp(1, NODE_MAX_FUEL)
}

/// What a world run on a node executes (RFC 0004 N4).
#[derive(Debug, Clone, PartialEq)]
pub enum WorldSession {
    /// `init()` then `tick()` × N.
    Ticks(u64),
    /// A `vudo-world-script/1` input script, sent as JSON.
    Script(Value),
}

/// Which package a world run uses: a published one by name or hash, or a
/// signed package sent inline.
#[derive(Debug, Clone)]
pub enum Source {
    Target(Target),
    Package(Box<SignedPackage>),
}

/// A world summon: drive `session` headless on the node.
#[derive(Debug, Clone)]
pub struct WorldSummon {
    pub source: Source,
    pub session: WorldSession,
    /// Budget for the whole run; may only lower the signed one.
    pub fuel: Option<u64>,
}

impl WorldSummon {
    /// The `POST /api/spirits` body.
    pub fn body(&self) -> Result<Value> {
        let mut body = match &self.source {
            Source::Target(Target::Name(n)) => serde_json::json!({ "name": n }),
            Source::Target(Target::Hash(h)) => serde_json::json!({ "hash": h }),
            Source::Package(p) => serde_json::to_value(p.as_ref())?,
        };
        body["kind"] = Value::from("world");
        match &self.session {
            WorldSession::Ticks(n) => body["ticks"] = Value::from(*n),
            WorldSession::Script(s) => body["script"] = s.clone(),
        }
        if let Some(f) = self.fuel {
            body["fuel"] = Value::from(f);
        }
        Ok(body)
    }

    fn shown(&self) -> String {
        match &self.source {
            Source::Target(Target::Name(n)) | Source::Target(Target::Hash(n)) => n.clone(),
            Source::Package(p) => p.name(),
        }
    }
}

/// A world run a node completed.
#[derive(Debug, Clone)]
pub struct WorldRunResult {
    pub instance: Instance,
    /// Committed world tick, if the guest exports `world_tick`.
    pub tick: Option<u64>,
    /// Committed state hash, 64 lower-case hex.
    pub state_hash: String,
}

/// Why a world Spirit was summoned without a session.
pub fn not_a_world_message(target: &str) -> String {
    format!(
        "{target} is a legacy one-shot Spirit (abi \"vudo\"), not a world Spirit: \
         summon it without --ticks/--script (`vudo summon {target} --entry main`)"
    )
}

/// A node's answer to a world summon that did not complete, as a clear
/// message (`base` names the node).
fn world_run_error(
    status: reqwest::StatusCode,
    text: &str,
    shown: &str,
    base: &str,
    sent_auth: bool,
) -> anyhow::Error {
    let v: Value = serde_json::from_str(text).unwrap_or(Value::Null);
    let error = v["error"].as_str().unwrap_or_default();
    match (status.as_u16(), error) {
        (422, "world_spirit_client_run") => anyhow::anyhow!(
            "node {base} does not run world Spirits yet: it answered 422 world_spirit_client_run \
             to kind \"world\", so it predates RFC 0004 N4 (prod-2026-12-05-n4). \
             Use an N4 node, or run the world locally with `vudo run`"
        ),
        (422, "not_a_world_spirit") => anyhow::anyhow!("{}", not_a_world_message(shown)),
        (422, "unsupported_abi") => api_error(status, text, sent_auth),
        (422, _) if v.get("lifecycle").is_some() || v.get("fuel_consumed").is_some() => {
            match serde_json::from_value::<Instance>(v.clone()) {
                Ok(i) => world_wilt_error(&i),
                Err(_) => anyhow::anyhow!("node answered 422: {text}"),
            }
        }
        (400, _) => anyhow::anyhow!(
            "the node refused the world request (400): {}",
            if error.is_empty() { text.trim() } else { error }
        ),
        _ => api_error(status, text, sent_auth),
    }
}

/// A world instance that wilted on the node (422 with an instance body).
fn world_wilt_error(i: &Instance) -> anyhow::Error {
    let error = i.error.as_deref().unwrap_or("unknown error");
    if error.contains("out of fuel") {
        return anyhow::anyhow!(
            "the world ran out of fuel on the node: {error}. Charged {} credits for {} fuel burnt \
             (instance {}). Shorten the session, or raise the budget: --fuel can only lower the \
             manifest's signed [resources] fuel (re-sign to raise it), and the node caps every run \
             at {NODE_MAX_FUEL}",
            i.credits_charged,
            i.fuel_consumed,
            i.id
        );
    }
    if i.fuel_consumed == 0 && i.credits_charged == 0 {
        let hint = if error.contains("CAPABILITY_DENIED") {
            ": sign the missing world_* capabilities in manifest.toml `capabilities` and publish again"
        } else if error.contains("not a vudo_world_v1 world Spirit") {
            ": the module does not export the world.core.v1 set (init, tick, state_hash_ptr, …)"
        } else {
            ""
        };
        return anyhow::anyhow!(
            "the node refused to run the world before any guest code ran (lifecycle wilt, not \
             charged): {error}{hint}"
        );
    }
    anyhow::anyhow!(
        "the world failed on the node after {} fuel (charged {} credits, instance {}): {error}",
        i.fuel_consumed,
        i.credits_charged,
        i.id
    )
}

/// Parse a node's 201 answer to a world summon.
fn world_run_result(text: &str, base: &str) -> Result<WorldRunResult> {
    let instance: Instance =
        serde_json::from_str(text).with_context(|| format!("unexpected answer: {text}"))?;
    let first = instance.result.first();
    let state_hash = first
        .and_then(|r| r["state_hash"].as_str())
        .filter(|h| is_content_hash(h))
        .map(str::to_string);
    let Some(state_hash) = state_hash.filter(|_| instance.entry == "world") else {
        bail!(
            "node {base} ran `{}` one-shot instead of a world session (result {}): it predates \
             RFC 0004 N4 and ignored kind \"world\"",
            instance.entry,
            Value::from(instance.result.clone())
        );
    };
    let tick = first.and_then(|r| r["tick"].as_u64());
    Ok(WorldRunResult {
        instance,
        tick,
        state_hash,
    })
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

/// Why a world Spirit is not summoned one-shot, and how to run it instead.
pub fn world_spirit_message(target: &str) -> String {
    format!(
        "this is a world Spirit (abi {WORLD_ABI}): nodes cannot run it one-shot. \
         Run it on the node as a world session with `vudo summon {target} --ticks N` \
         (or `--script FILE`), play it locally with `vudo serve` (or headless with `vudo run`), \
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

    /// Run a world session on the node (`POST /api/spirits` with
    /// `kind: "world"`, authenticated, RFC 0004 N4). `Ok` only for a 201
    /// with a committed state hash. Every refusal becomes a clear message:
    /// 400 bad kind/session, 422 `not_a_world_spirit` / `unsupported_abi` /
    /// `world_spirit_client_run` (a pre-N4 node), and 422 instances that
    /// wilted (out of fuel: charged for the fuel burnt; refused at load:
    /// not charged).
    pub async fn summon_world(&self, req: &WorldSummon) -> Result<WorldRunResult> {
        let body = req.body()?;
        let http = self.http.post(self.url("/api/spirits")).json(&body);
        let (status, text) = self.send(self.with_auth(http)).await?;
        if status != reqwest::StatusCode::CREATED {
            return Err(world_run_error(
                status,
                &text,
                &req.shown(),
                &self.base,
                self.auth.is_some(),
            ));
        }
        world_run_result(&text, &self.base)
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

    #[test]
    fn node_fuel_budget_mirrors_the_node() {
        // A request lowers the signed budget, never raises it.
        assert_eq!(node_fuel_budget(Some(50_000_000), Some(900_000)), 900_000);
        assert_eq!(node_fuel_budget(Some(500_000), Some(900_000)), 500_000);
        // Either alone; neither: the node default.
        assert_eq!(node_fuel_budget(Some(7), None), 7);
        assert_eq!(node_fuel_budget(None, Some(7)), 7);
        assert_eq!(node_fuel_budget(None, None), NODE_DEFAULT_FUEL);
        // Always capped.
        assert_eq!(node_fuel_budget(Some(u64::MAX), None), NODE_MAX_FUEL);
        assert_eq!(node_fuel_budget(None, Some(80_000_000)), NODE_MAX_FUEL);
    }

    #[test]
    fn world_summon_bodies_carry_kind_session_and_fuel() {
        let hash = "0f".repeat(32);
        let ticks = WorldSummon {
            source: Source::Target(Target::Hash(hash.clone())),
            session: WorldSession::Ticks(10),
            fuel: Some(900_000),
        };
        assert_eq!(
            ticks.body().unwrap(),
            serde_json::json!({"hash": hash, "kind": "world", "ticks": 10, "fuel": 900_000})
        );
        let script = serde_json::json!({"format": "vudo-world-script/1", "steps": []});
        let key = SigningKey::generate();
        let pkg = SignedPackage::sign(manifest_for(&key), WASM, &key).unwrap();
        let inline = WorldSummon {
            source: Source::Package(Box::new(pkg.clone())),
            session: WorldSession::Script(script.clone()),
            fuel: None,
        };
        let b = inline.body().unwrap();
        assert_eq!(b["kind"], "world");
        assert_eq!(b["script"], script);
        assert_eq!(b["wasm"], Value::from(pkg.wasm));
        assert!(b.get("ticks").is_none() && b.get("fuel").is_none(), "{b}");
    }

    #[test]
    fn world_run_answers_parse_or_say_pre_n4() {
        let h = "b4".repeat(32);
        let ok = serde_json::json!({
            "id": "i1", "name": "w", "version": "0.1.0", "author": "a", "entry": "world",
            "state": "completed", "result": [{"tick": 634, "state_hash": h}],
            "fuel_consumed": 25_201_593u64, "credits_charged": 3, "error": null,
            "lifecycle": "dormant", "started_at": 0
        });
        let r = world_run_result(&ok.to_string(), "http://n").unwrap();
        assert_eq!((r.tick, r.state_hash.as_str()), (Some(634), h.as_str()));
        assert_eq!(r.instance.fuel_consumed, 25_201_593);

        // A pre-N2 node ignores `kind` and runs `main` one-shot.
        let mut one_shot = ok.clone();
        one_shot["entry"] = "main".into();
        one_shot["result"] = serde_json::json!([0]);
        let e = world_run_result(&one_shot.to_string(), "http://n").unwrap_err();
        assert!(e.to_string().contains("predates RFC 0004 N4"), "{e}");
    }
}
