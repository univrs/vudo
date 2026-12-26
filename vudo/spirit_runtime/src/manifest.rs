//! Spirit Manifest Module
//!
//! Defines the manifest format for Spirit packages.
//! Manifests are TOML files containing metadata, dependencies, and capabilities.
//!
//! # Features
//!
//! - **Parsing**: Load manifests from TOML or JSON format
//! - **Validation**: Validate manifest content and dependencies
//! - **Signing**: Ed25519 signing and verification
//! - **Serialization**: Serialize to TOML or JSON
//! - **File I/O**: Read/write manifests from/to files
//!
//! # Example
//!
//! ```rust
//! use spirit_runtime::manifest::{Manifest, ManifestBuilder, Capability};
//! use spirit_runtime::version::SemVer;
//!
//! // Create a manifest using the builder
//! let manifest = ManifestBuilder::new("my-spirit", SemVer::new(1, 0, 0), "a".repeat(64))
//!     .description("A sample Spirit")
//!     .license("MIT")
//!     .capability(Capability::SensorTime)
//!     .build();
//! ```

use crate::dependency::Dependency;
use crate::pricing::PricingModel;
use crate::version::SemVer;
use ed25519_dalek::{Signature, SigningKey, Verifier, VerifyingKey};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fmt;
use std::path::Path;
use std::str::FromStr;

/// Resource requirements declared by a Spirit (`[resources]` in manifest.toml).
///
/// Every field is optional; hosts fall back to their defaults
/// (`vudo run`: 64 MiB memory, 1,000,000 fuel).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Resources {
    /// Maximum linear memory in bytes
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory_bytes: Option<u64>,
    /// Fuel budget per invocation
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fuel: Option<u64>,
    /// Advisory CPU share (0.0–1.0) for schedulers
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cpu_hint: Option<f64>,
}

/// World Spirit section (`[world]` in manifest.toml, RFC 0004 C1).
///
/// Present only for Spirits built against the `vudo_world_v1` ABI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorldSection {
    /// Guest exports the host drives (e.g. `init`, `tick`, `frame`)
    #[serde(default)]
    pub exports: Vec<String>,
    /// Fixed simulation rate in Hz (e.g. 60)
    pub fixed_hz: u32,
}

/// Catalog presentation (`[presentation]` in manifest.toml, RFC 0004 C1).
///
/// Mirrors the `summary` and `tags` of `demos/demo.schema.json`, plus a
/// thumbnail path or URL.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Presentation {
    /// One-line summary (no newlines)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    /// Lowercase kebab-case tags
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
    /// Thumbnail image path (relative to the package) or URL
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thumbnail: Option<String>,
}

/// Spirit manifest - metadata for a Spirit package
///
/// A manifest contains:
/// - Package identity (name, version, author)
/// - Dependencies on other Spirits
/// - Required capabilities for execution
/// - Pricing model for credit consumption
/// - Ed25519 signature for authenticity
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Manifest {
    /// Package name (unique identifier)
    pub name: String,

    /// Semantic version
    pub version: SemVer,

    /// Author's Ed25519 public key (32 bytes, hex-encoded)
    pub author: String,

    /// Optional human-readable description
    pub description: Option<String>,

    /// Optional license identifier (SPDX)
    pub license: Option<String>,

    /// Optional repository URL
    pub repository: Option<String>,

    /// Host ABI the Spirit imports (e.g. `"vudo_world_v1"`). Absent means
    /// the legacy `"vudo"` ABI.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub abi: Option<String>,

    /// Required capabilities for execution
    #[serde(default)]
    pub capabilities: Vec<Capability>,

    /// Dependencies on other Spirits
    #[serde(default)]
    pub dependencies: HashMap<String, Dependency>,

    /// Pricing model for credit consumption (`[pricing]`). Absent means the
    /// host default; use [`Manifest::effective_pricing`] to read it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pricing: Option<PricingModel>,

    /// Resource requirements (`[resources]`). Optional: manifests without it
    /// parse unchanged and hosts apply their defaults.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resources: Option<Resources>,

    /// World Spirit section (`[world]`), for `abi = "vudo_world_v1"`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub world: Option<WorldSection>,

    /// Catalog presentation (`[presentation]`)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub presentation: Option<Presentation>,

    /// Ed25519 signature over manifest content (hex-encoded)
    pub signature: Option<String>,
}

impl Manifest {
    /// Create a new manifest with minimal required fields
    pub fn new(name: impl Into<String>, version: SemVer, author: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            version,
            author: author.into(),
            description: None,
            license: None,
            repository: None,
            abi: None,
            capabilities: Vec::new(),
            dependencies: HashMap::new(),
            pricing: None,
            resources: None,
            world: None,
            presentation: None,
            signature: None,
        }
    }

    /// Parse manifest from TOML string
    pub fn from_toml(content: &str) -> Result<Self, ManifestError> {
        toml::from_str(content).map_err(|e| ManifestError::ParseError(e.to_string()))
    }

    /// Serialize manifest to TOML string
    pub fn to_toml(&self) -> Result<String, ManifestError> {
        toml::to_string_pretty(self).map_err(|e| ManifestError::SerializeError(e.to_string()))
    }

    /// Parse manifest from JSON string
    ///
    /// # Example
    ///
    /// ```rust
    /// use spirit_runtime::manifest::Manifest;
    ///
    /// let json = r#"{"name": "test", "version": {"major": 1, "minor": 0, "patch": 0}, "author": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}"#;
    /// let manifest = Manifest::from_json(json).unwrap();
    /// assert_eq!(manifest.name, "test");
    /// ```
    pub fn from_json(content: &str) -> Result<Self, ManifestError> {
        serde_json::from_str(content).map_err(|e| ManifestError::ParseError(e.to_string()))
    }

    /// Serialize manifest to pretty-printed JSON string
    ///
    /// # Example
    ///
    /// ```rust
    /// use spirit_runtime::manifest::Manifest;
    /// use spirit_runtime::version::SemVer;
    ///
    /// let manifest = Manifest::new("test", SemVer::new(1, 0, 0), "a".repeat(64));
    /// let json = manifest.to_json().unwrap();
    /// assert!(json.contains("\"name\": \"test\""));
    /// ```
    pub fn to_json(&self) -> Result<String, ManifestError> {
        serde_json::to_string_pretty(self).map_err(|e| ManifestError::SerializeError(e.to_string()))
    }

    /// Read manifest from a file (supports .toml and .json extensions)
    ///
    /// The file format is determined by the file extension:
    /// - `.toml` files are parsed as TOML
    /// - `.json` files are parsed as JSON
    ///
    /// # Example
    ///
    /// ```rust,no_run
    /// use spirit_runtime::manifest::Manifest;
    ///
    /// let manifest = Manifest::from_file("spirit.toml").unwrap();
    /// ```
    pub fn from_file(path: impl AsRef<Path>) -> Result<Self, ManifestError> {
        let path = path.as_ref();
        let content = std::fs::read_to_string(path).map_err(|e| ManifestError::IoError {
            path: path.display().to_string(),
            message: e.to_string(),
        })?;

        // Determine format from extension
        match path.extension().and_then(|e| e.to_str()) {
            Some("json") => Self::from_json(&content),
            Some("toml") | None => Self::from_toml(&content),
            Some(ext) => Err(ManifestError::ParseError(format!(
                "Unsupported file extension: {}",
                ext
            ))),
        }
    }

    /// Write manifest to a file (format determined by extension)
    ///
    /// The file format is determined by the file extension:
    /// - `.toml` files are written as TOML
    /// - `.json` files are written as JSON
    ///
    /// # Example
    ///
    /// ```rust,no_run
    /// use spirit_runtime::manifest::Manifest;
    /// use spirit_runtime::version::SemVer;
    ///
    /// let manifest = Manifest::new("test", SemVer::new(1, 0, 0), "a".repeat(64));
    /// manifest.to_file("spirit.toml").unwrap();
    /// ```
    pub fn to_file(&self, path: impl AsRef<Path>) -> Result<(), ManifestError> {
        let path = path.as_ref();

        // Determine format from extension
        let content = match path.extension().and_then(|e| e.to_str()) {
            Some("json") => self.to_json()?,
            Some("toml") | None => self.to_toml()?,
            Some(ext) => {
                return Err(ManifestError::SerializeError(format!(
                    "Unsupported file extension: {}",
                    ext
                )))
            }
        };

        std::fs::write(path, content).map_err(|e| ManifestError::IoError {
            path: path.display().to_string(),
            message: e.to_string(),
        })
    }

    /// Validate manifest content
    ///
    /// Checks:
    /// - Name is non-empty, <= 128 chars, alphanumeric with dash/underscore
    /// - Author is 64 hex characters (32-byte Ed25519 public key)
    /// - Signature (if present) is 128 hex characters (64-byte Ed25519 signature)
    /// - All dependencies have valid version syntax
    pub fn validate(&self) -> Result<(), ManifestError> {
        // Name validation
        if self.name.is_empty() {
            return Err(ManifestError::InvalidName(
                "Name cannot be empty".to_string(),
            ));
        }
        if self.name.len() > 128 {
            return Err(ManifestError::InvalidName(
                "Name too long (max 128 chars)".to_string(),
            ));
        }
        if !self
            .name
            .chars()
            .all(|c| c.is_alphanumeric() || c == '-' || c == '_')
        {
            return Err(ManifestError::InvalidName(
                "Name must contain only alphanumeric, dash, or underscore".to_string(),
            ));
        }

        // Author validation (should be 64 hex chars = 32 bytes)
        if self.author.len() != 64 {
            return Err(ManifestError::InvalidAuthor(
                "Author must be 64 hex characters (32 bytes Ed25519 public key)".to_string(),
            ));
        }
        if !self.author.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err(ManifestError::InvalidAuthor(
                "Author must be hex-encoded".to_string(),
            ));
        }

        // Signature validation (if present)
        if let Some(ref sig) = self.signature {
            if sig.len() != 128 {
                return Err(ManifestError::InvalidSignature(
                    "Signature must be 128 hex characters (64 bytes Ed25519 signature)".to_string(),
                ));
            }
            if !sig.chars().all(|c| c.is_ascii_hexdigit()) {
                return Err(ManifestError::InvalidSignature(
                    "Signature must be hex-encoded".to_string(),
                ));
            }
        }

        // Validate dependencies
        self.validate_dependencies()?;

        Ok(())
    }

    /// Validate all dependency version requirements
    ///
    /// Checks that each dependency has valid version syntax.
    ///
    /// # Example
    ///
    /// ```rust
    /// use spirit_runtime::manifest::Manifest;
    /// use spirit_runtime::version::SemVer;
    /// use spirit_runtime::dependency::Dependency;
    ///
    /// let mut manifest = Manifest::new("test", SemVer::new(1, 0, 0), "a".repeat(64));
    /// manifest.add_dependency("dep1", Dependency::new("^1.0.0"));
    /// assert!(manifest.validate_dependencies().is_ok());
    /// ```
    pub fn validate_dependencies(&self) -> Result<(), ManifestError> {
        for (name, dep) in &self.dependencies {
            // Local and git dependencies don't require version validation
            if dep.is_local() || dep.is_git() {
                continue;
            }

            // Registry dependencies need valid version requirement
            if !dep.version.is_empty() {
                dep.version_requirement()
                    .map_err(|e| ManifestError::InvalidDependency {
                        name: name.clone(),
                        reason: e.to_string(),
                    })?;
            }
        }
        Ok(())
    }

    /// Add a capability requirement
    pub fn add_capability(&mut self, capability: Capability) {
        if !self.capabilities.contains(&capability) {
            self.capabilities.push(capability);
        }
    }

    /// Add a dependency
    pub fn add_dependency(&mut self, name: impl Into<String>, dependency: Dependency) {
        self.dependencies.insert(name.into(), dependency);
    }

    /// Check if manifest requires a specific capability
    pub fn requires_capability(&self, cap: &Capability) -> bool {
        self.capabilities.contains(cap)
    }

    /// The pricing model in effect: the declared `[pricing]`, or the default.
    pub fn effective_pricing(&self) -> PricingModel {
        self.pricing.clone().unwrap_or_default()
    }

    /// Get the hash of manifest content for signing
    ///
    /// Excludes the signature field itself. Two encodings exist:
    ///
    /// - **Legacy** (none of `abi`, `pricing`, `world`, `presentation` is
    ///   present): SHA-256 over name, version, author, description (if
    ///   present), capabilities and resources (if present), exactly as before
    ///   RFC 0004, so existing signatures still verify.
    /// - **v2** (any of them is present): SHA-256 over
    ///   [`CONTENT_HASH_V2_TAG`] followed by every signed field, each
    ///   length-prefixed (layout on [`CONTENT_HASH_V2_TAG`]). The tag starts
    ///   with `0xFF`, which never occurs in UTF-8, so no legacy preimage
    ///   (a concatenation of UTF-8 strings) equals a v2 preimage, and no field
    ///   can be moved into another (e.g. into `description`).
    ///
    /// `license`, `repository` and `dependencies` are not signed.
    pub fn content_hash(&self) -> Vec<u8> {
        if self.abi.is_some()
            || self.pricing.is_some()
            || self.world.is_some()
            || self.presentation.is_some()
        {
            return self.content_hash_v2();
        }

        use sha2::{Digest, Sha256};

        let mut hasher = Sha256::new();
        hasher.update(self.name.as_bytes());
        hasher.update(self.version.to_string().as_bytes());
        hasher.update(self.author.as_bytes());

        if let Some(ref desc) = self.description {
            hasher.update(desc.as_bytes());
        }

        for cap in &self.capabilities {
            hasher.update(format!("{:?}", cap).as_bytes());
        }

        // Resources are signed when declared, so a host cannot inflate a
        // Spirit's limits. Absent resources leave the hash unchanged.
        if let Some(ref r) = self.resources {
            hasher.update(
                format!(
                    "resources:{:?}:{:?}:{:?}",
                    r.memory_bytes, r.fuel, r.cpu_hint
                )
                .as_bytes(),
            );
        }

        hasher.finalize().to_vec()
    }

    /// The v2 content hash (RFC 0004 C1). Layout: [`CONTENT_HASH_V2_TAG`].
    fn content_hash_v2(&self) -> Vec<u8> {
        use sha2::{Digest, Sha256};

        fn put_str(h: &mut Sha256, s: &str) {
            h.update((s.len() as u64).to_le_bytes());
            h.update(s.as_bytes());
        }
        fn put_opt<T>(h: &mut Sha256, v: Option<T>, put: impl FnOnce(&mut Sha256, T)) {
            match v {
                None => h.update([0u8]),
                Some(x) => {
                    h.update([1u8]);
                    put(h, x);
                }
            }
        }
        fn put_list(h: &mut Sha256, items: &[String]) {
            h.update((items.len() as u64).to_le_bytes());
            for s in items {
                put_str(h, s);
            }
        }
        fn put_u64(h: &mut Sha256, v: u64) {
            h.update(v.to_le_bytes());
        }

        let mut h = Sha256::new();
        h.update(CONTENT_HASH_V2_TAG);
        put_str(&mut h, &self.name);
        put_str(&mut h, &self.version.to_string());
        put_str(&mut h, &self.author);
        put_opt(&mut h, self.description.as_deref(), put_str);
        let caps: Vec<String> = self.capabilities.iter().map(|c| c.to_string()).collect();
        put_list(&mut h, &caps);
        put_opt(&mut h, self.resources.as_ref(), |h, r| {
            put_opt(h, r.memory_bytes, put_u64);
            put_opt(h, r.fuel, put_u64);
            put_opt(h, r.cpu_hint.map(f64::to_bits), put_u64);
        });
        put_opt(&mut h, self.abi.as_deref(), put_str);
        put_opt(&mut h, self.pricing.as_ref(), |h, p| {
            for v in [
                p.base_cost,
                p.per_fuel_cost,
                p.per_memory_byte_cost,
                p.per_storage_read_cost,
                p.per_storage_write_cost,
                p.per_network_op_cost,
                p.min_balance,
            ] {
                put_u64(h, v);
            }
        });
        put_opt(&mut h, self.world.as_ref(), |h, w| {
            put_list(h, &w.exports);
            h.update(w.fixed_hz.to_le_bytes());
        });
        put_opt(&mut h, self.presentation.as_ref(), |h, p| {
            put_opt(h, p.summary.as_deref(), put_str);
            put_list(h, &p.tags);
            put_opt(h, p.thumbnail.as_deref(), put_str);
        });
        h.finalize().to_vec()
    }

    /// Sign the manifest with an Ed25519 private key
    ///
    /// Computes the content hash and signs it, returning the hex-encoded signature.
    /// The signature is NOT automatically stored in the manifest.
    ///
    /// # Example
    ///
    /// ```rust
    /// use spirit_runtime::manifest::Manifest;
    /// use spirit_runtime::version::SemVer;
    /// use ed25519_dalek::SigningKey;
    /// use rand::rngs::OsRng;
    ///
    /// // Generate a keypair
    /// let signing_key = SigningKey::generate(&mut OsRng);
    /// let public_key = signing_key.verifying_key();
    /// let author = hex::encode(public_key.as_bytes());
    ///
    /// let mut manifest = Manifest::new("test", SemVer::new(1, 0, 0), author);
    /// let signature = manifest.sign(&signing_key).unwrap();
    /// manifest.signature = Some(signature);
    /// ```
    pub fn sign(&self, private_key: &SigningKey) -> Result<String, ManifestError> {
        use ed25519_dalek::Signer;

        let hash = self.content_hash();
        let signature = private_key.sign(&hash);
        Ok(hex::encode(signature.to_bytes()))
    }

    /// Verify the manifest signature against the author's public key
    ///
    /// The author field must contain the hex-encoded Ed25519 public key.
    /// The signature field must contain the hex-encoded signature.
    ///
    /// # Example
    ///
    /// ```rust
    /// use spirit_runtime::manifest::Manifest;
    /// use spirit_runtime::version::SemVer;
    /// use ed25519_dalek::SigningKey;
    /// use rand::rngs::OsRng;
    ///
    /// // Generate a keypair
    /// let signing_key = SigningKey::generate(&mut OsRng);
    /// let public_key = signing_key.verifying_key();
    /// let author = hex::encode(public_key.as_bytes());
    ///
    /// let mut manifest = Manifest::new("test", SemVer::new(1, 0, 0), author);
    /// let signature = manifest.sign(&signing_key).unwrap();
    /// manifest.signature = Some(signature);
    ///
    /// // Verification should succeed
    /// assert!(manifest.verify().is_ok());
    /// ```
    pub fn verify(&self) -> Result<(), ManifestError> {
        // Get the signature
        let signature_hex = self
            .signature
            .as_ref()
            .ok_or_else(|| ManifestError::SignatureError("No signature present".to_string()))?;

        // Decode the signature
        let signature_bytes = hex::decode(signature_hex)
            .map_err(|e| ManifestError::CryptoError(format!("Invalid signature hex: {}", e)))?;

        let signature_array: [u8; 64] = signature_bytes
            .try_into()
            .map_err(|_| ManifestError::CryptoError("Signature must be 64 bytes".to_string()))?;

        let signature = Signature::from_bytes(&signature_array);

        // Decode the public key from author
        let public_key_bytes = hex::decode(&self.author)
            .map_err(|e| ManifestError::CryptoError(format!("Invalid author hex: {}", e)))?;

        let public_key_array: [u8; 32] = public_key_bytes.try_into().map_err(|_| {
            ManifestError::CryptoError("Author public key must be 32 bytes".to_string())
        })?;

        let public_key = VerifyingKey::from_bytes(&public_key_array)
            .map_err(|e| ManifestError::CryptoError(format!("Invalid public key: {}", e)))?;

        // Verify the signature
        let hash = self.content_hash();
        public_key
            .verify(&hash, &signature)
            .map_err(|_| ManifestError::SignatureError("Signature verification failed".to_string()))
    }
}

/// Domain tag that starts every v2 content-hash preimage (RFC 0004 C1).
///
/// The leading `0xFF` byte never occurs in UTF-8, which separates v2
/// preimages from legacy ones.
///
/// Full v2 preimage, used when any RFC 0004 field is present, in order.
/// `str(x)` is the u64 LE byte length, then the bytes; `opt(x)` is byte 0
/// if absent, else byte 1 then `x`; `u32`/`u64` are little-endian;
/// `list(xs)` is the u64 LE count, then each item.
///
/// ```text
/// CONTENT_HASH_V2_TAG
/// str(name) str(version) str(author) opt(str(description))
/// list(str(capability))                       // snake_case names
/// opt(opt(u64 memory_bytes) opt(u64 fuel) opt(u64 cpu_hint.to_bits()))
/// opt(str(abi))
/// opt(u64 base_cost, per_fuel_cost, per_memory_byte_cost,
///     per_storage_read_cost, per_storage_write_cost,
///     per_network_op_cost, min_balance)       // pricing
/// opt(list(str(export)) u32 fixed_hz)         // world
/// opt(opt(str(summary)) list(str(tag)) opt(str(thumbnail)))  // presentation
/// ```
pub const CONTENT_HASH_V2_TAG: &[u8] = b"\xFFvudo.manifest.content.v2\x00";

/// Builder for creating Manifest instances with a fluent API
///
/// # Example
///
/// ```rust
/// use spirit_runtime::manifest::{ManifestBuilder, Capability};
/// use spirit_runtime::version::SemVer;
/// use spirit_runtime::dependency::Dependency;
///
/// let manifest = ManifestBuilder::new("my-spirit", SemVer::new(1, 0, 0), "a".repeat(64))
///     .description("A sample Spirit package")
///     .license("MIT")
///     .repository("https://github.com/example/my-spirit")
///     .capability(Capability::SensorTime)
///     .capability(Capability::ActuatorLog)
///     .dependency("other-spirit", Dependency::new("^1.0"))
///     .build();
///
/// assert_eq!(manifest.name, "my-spirit");
/// assert_eq!(manifest.license, Some("MIT".to_string()));
/// assert_eq!(manifest.capabilities.len(), 2);
/// ```
#[derive(Debug, Clone)]
pub struct ManifestBuilder {
    manifest: Manifest,
}

impl ManifestBuilder {
    /// Create a new ManifestBuilder with required fields
    ///
    /// # Arguments
    ///
    /// * `name` - Package name (unique identifier)
    /// * `version` - Semantic version
    /// * `author` - Author's Ed25519 public key (hex-encoded)
    pub fn new(name: impl Into<String>, version: SemVer, author: impl Into<String>) -> Self {
        Self {
            manifest: Manifest::new(name, version, author),
        }
    }

    /// Set the description
    pub fn description(mut self, description: impl Into<String>) -> Self {
        self.manifest.description = Some(description.into());
        self
    }

    /// Set the license (SPDX identifier)
    pub fn license(mut self, license: impl Into<String>) -> Self {
        self.manifest.license = Some(license.into());
        self
    }

    /// Set the repository URL
    pub fn repository(mut self, repository: impl Into<String>) -> Self {
        self.manifest.repository = Some(repository.into());
        self
    }

    /// Add a capability requirement
    pub fn capability(mut self, capability: Capability) -> Self {
        self.manifest.add_capability(capability);
        self
    }

    /// Add multiple capabilities at once
    pub fn capabilities(mut self, capabilities: impl IntoIterator<Item = Capability>) -> Self {
        for cap in capabilities {
            self.manifest.add_capability(cap);
        }
        self
    }

    /// Add a dependency
    pub fn dependency(mut self, name: impl Into<String>, dependency: Dependency) -> Self {
        self.manifest.add_dependency(name, dependency);
        self
    }

    /// Set the pricing model
    pub fn pricing(mut self, pricing: PricingModel) -> Self {
        self.manifest.pricing = Some(pricing);
        self
    }

    /// Set the host ABI (e.g. `"vudo_world_v1"`)
    pub fn abi(mut self, abi: impl Into<String>) -> Self {
        self.manifest.abi = Some(abi.into());
        self
    }

    /// Set the `[world]` section
    pub fn world(mut self, world: WorldSection) -> Self {
        self.manifest.world = Some(world);
        self
    }

    /// Set the `[presentation]` section
    pub fn presentation(mut self, presentation: Presentation) -> Self {
        self.manifest.presentation = Some(presentation);
        self
    }

    /// Set the signature
    pub fn signature(mut self, signature: impl Into<String>) -> Self {
        self.manifest.signature = Some(signature.into());
        self
    }

    /// Build the manifest
    pub fn build(self) -> Manifest {
        self.manifest
    }

    /// Build and validate the manifest
    ///
    /// Returns an error if validation fails.
    pub fn build_validated(self) -> Result<Manifest, ManifestError> {
        let manifest = self.build();
        manifest.validate()?;
        Ok(manifest)
    }
}

/// Capability requirements for Spirits
///
/// Maps to vudo_vm::CapabilityType
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Capability {
    // Network capabilities
    /// Allow listening for incoming network connections
    NetworkListen,
    /// Allow outgoing network connections
    NetworkConnect,
    /// Allow broadcast/multicast network operations
    NetworkBroadcast,
    /// Allow receiving inbound messages (`host_network_recv`)
    NetworkReceive,

    // Storage capabilities
    /// Allow reading from persistent storage
    StorageRead,
    /// Allow writing to persistent storage
    StorageWrite,
    /// Allow deleting from persistent storage
    StorageDelete,

    // Compute capabilities
    /// Allow spawning child sandboxes
    SpawnSandbox,
    /// Allow cross-sandbox function calls
    CrossSandboxCall,

    // Sensor capabilities
    /// Allow reading the current time
    SensorTime,
    /// Allow generating random numbers
    SensorRandom,
    /// Allow reading environment variables
    SensorEnvironment,

    // Actuator capabilities
    /// Allow logging output
    ActuatorLog,
    /// Allow sending notifications
    ActuatorNotify,
    /// Allow credit/billing operations
    ActuatorCredit,

    // `vudo_world_v1` capability families (RFC 0004 C1). Appended so that
    // existing variants keep their positions; names match the VM's
    // `CapabilityType::World*` variants.
    /// `world.time.v1`: monotonic simulation clock
    WorldTime,
    /// `world.input.v1`: input snapshots and pointer lock
    WorldInput,
    /// `world.render.v1`: surface info, GPU resources, RenderPackets
    WorldRender,
    /// `world.physics.v1`: physics adapter
    WorldPhysics,
    /// `world.asset.v1`: content-addressed asset retrieval
    WorldAsset,
    /// `world.storage.v1`: world storage
    WorldStorage,
    /// `world.identity.v1`: signature verification
    WorldIdentity,
    /// `world.network.v1`: world definition resolution
    WorldNetwork,
    /// `world.sound.v1` (RFC 0010): playback of recorded sound events.
    WorldSound,
}

impl Capability {
    /// Get all available capabilities
    pub fn all() -> Vec<Capability> {
        vec![
            Capability::NetworkListen,
            Capability::NetworkConnect,
            Capability::NetworkBroadcast,
            Capability::NetworkReceive,
            Capability::StorageRead,
            Capability::StorageWrite,
            Capability::StorageDelete,
            Capability::SpawnSandbox,
            Capability::CrossSandboxCall,
            Capability::SensorTime,
            Capability::SensorRandom,
            Capability::SensorEnvironment,
            Capability::ActuatorLog,
            Capability::ActuatorNotify,
            Capability::ActuatorCredit,
            Capability::WorldTime,
            Capability::WorldInput,
            Capability::WorldRender,
            Capability::WorldPhysics,
            Capability::WorldAsset,
            Capability::WorldStorage,
            Capability::WorldIdentity,
            Capability::WorldNetwork,
            Capability::WorldSound,
        ]
    }
}

impl fmt::Display for Capability {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let s = match self {
            Capability::NetworkListen => "network_listen",
            Capability::NetworkConnect => "network_connect",
            Capability::NetworkBroadcast => "network_broadcast",
            Capability::NetworkReceive => "network_receive",
            Capability::StorageRead => "storage_read",
            Capability::StorageWrite => "storage_write",
            Capability::StorageDelete => "storage_delete",
            Capability::SpawnSandbox => "spawn_sandbox",
            Capability::CrossSandboxCall => "cross_sandbox_call",
            Capability::SensorTime => "sensor_time",
            Capability::SensorRandom => "sensor_random",
            Capability::SensorEnvironment => "sensor_environment",
            Capability::ActuatorLog => "actuator_log",
            Capability::ActuatorNotify => "actuator_notify",
            Capability::ActuatorCredit => "actuator_credit",
            Capability::WorldTime => "world_time",
            Capability::WorldInput => "world_input",
            Capability::WorldRender => "world_render",
            Capability::WorldPhysics => "world_physics",
            Capability::WorldAsset => "world_asset",
            Capability::WorldStorage => "world_storage",
            Capability::WorldIdentity => "world_identity",
            Capability::WorldNetwork => "world_network",
            Capability::WorldSound => "world_sound",
        };
        write!(f, "{}", s)
    }
}

impl FromStr for Capability {
    type Err = ManifestError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.to_lowercase().as_str() {
            "network_listen" => Ok(Capability::NetworkListen),
            "network_connect" => Ok(Capability::NetworkConnect),
            "network_broadcast" => Ok(Capability::NetworkBroadcast),
            "network_receive" => Ok(Capability::NetworkReceive),
            "storage_read" => Ok(Capability::StorageRead),
            "storage_write" => Ok(Capability::StorageWrite),
            "storage_delete" => Ok(Capability::StorageDelete),
            "spawn_sandbox" => Ok(Capability::SpawnSandbox),
            "cross_sandbox_call" => Ok(Capability::CrossSandboxCall),
            "sensor_time" => Ok(Capability::SensorTime),
            "sensor_random" => Ok(Capability::SensorRandom),
            "sensor_environment" => Ok(Capability::SensorEnvironment),
            "actuator_log" => Ok(Capability::ActuatorLog),
            "actuator_notify" => Ok(Capability::ActuatorNotify),
            "actuator_credit" => Ok(Capability::ActuatorCredit),
            "world_time" => Ok(Capability::WorldTime),
            "world_input" => Ok(Capability::WorldInput),
            "world_render" => Ok(Capability::WorldRender),
            "world_physics" => Ok(Capability::WorldPhysics),
            "world_asset" => Ok(Capability::WorldAsset),
            "world_storage" => Ok(Capability::WorldStorage),
            "world_identity" => Ok(Capability::WorldIdentity),
            "world_network" => Ok(Capability::WorldNetwork),
            "world_sound" => Ok(Capability::WorldSound),
            _ => Err(ManifestError::ParseError(format!(
                "Unknown capability: {}",
                s
            ))),
        }
    }
}

/// Manifest parsing/validation errors
#[derive(Debug, Clone, thiserror::Error)]
pub enum ManifestError {
    /// Error parsing manifest content
    #[error("Parse error: {0}")]
    ParseError(String),

    /// Error serializing manifest
    #[error("Serialize error: {0}")]
    SerializeError(String),

    /// Invalid package name
    #[error("Invalid name: {0}")]
    InvalidName(String),

    /// Invalid author public key
    #[error("Invalid author: {0}")]
    InvalidAuthor(String),

    /// Invalid signature format
    #[error("Invalid signature: {0}")]
    InvalidSignature(String),

    /// Missing required field
    #[error("Missing field: {0}")]
    MissingField(String),

    /// Signature verification error
    #[error("Signature error: {0}")]
    SignatureError(String),

    /// Cryptographic operation error
    #[error("Crypto error: {0}")]
    CryptoError(String),

    /// File I/O error
    #[error("I/O error for {path}: {message}")]
    IoError {
        /// Path that caused the error
        path: String,
        /// Error message
        message: String,
    },

    /// Invalid dependency specification
    #[error("Invalid dependency '{name}': {reason}")]
    InvalidDependency {
        /// Dependency name
        name: String,
        /// Reason for invalidity
        reason: String,
    },
}

// Implement PartialEq manually since thiserror doesn't derive it
impl PartialEq for ManifestError {
    fn eq(&self, other: &Self) -> bool {
        match (self, other) {
            (ManifestError::ParseError(a), ManifestError::ParseError(b)) => a == b,
            (ManifestError::SerializeError(a), ManifestError::SerializeError(b)) => a == b,
            (ManifestError::InvalidName(a), ManifestError::InvalidName(b)) => a == b,
            (ManifestError::InvalidAuthor(a), ManifestError::InvalidAuthor(b)) => a == b,
            (ManifestError::InvalidSignature(a), ManifestError::InvalidSignature(b)) => a == b,
            (ManifestError::MissingField(a), ManifestError::MissingField(b)) => a == b,
            (ManifestError::SignatureError(a), ManifestError::SignatureError(b)) => a == b,
            (ManifestError::CryptoError(a), ManifestError::CryptoError(b)) => a == b,
            (
                ManifestError::IoError {
                    path: p1,
                    message: m1,
                },
                ManifestError::IoError {
                    path: p2,
                    message: m2,
                },
            ) => p1 == p2 && m1 == m2,
            (
                ManifestError::InvalidDependency {
                    name: n1,
                    reason: r1,
                },
                ManifestError::InvalidDependency {
                    name: n2,
                    reason: r2,
                },
            ) => n1 == n2 && r1 == r2,
            _ => false,
        }
    }
}

impl Eq for ManifestError {}

#[cfg(test)]
mod tests {
    use super::*;

    fn valid_author() -> String {
        "a".repeat(64) // 64 hex chars
    }

    #[test]
    fn test_manifest_new() {
        let manifest = Manifest::new("test-spirit", SemVer::new(1, 0, 0), valid_author());
        assert_eq!(manifest.name, "test-spirit");
        assert_eq!(manifest.version, SemVer::new(1, 0, 0));
    }

    #[test]
    fn test_manifest_validate_valid() {
        let manifest = Manifest::new("test-spirit", SemVer::new(1, 0, 0), valid_author());
        assert!(manifest.validate().is_ok());
    }

    #[test]
    fn test_manifest_validate_empty_name() {
        let manifest = Manifest::new("", SemVer::new(1, 0, 0), valid_author());
        assert!(matches!(
            manifest.validate(),
            Err(ManifestError::InvalidName(_))
        ));
    }

    #[test]
    fn test_manifest_validate_invalid_author() {
        let manifest = Manifest::new("test", SemVer::new(1, 0, 0), "short");
        assert!(matches!(
            manifest.validate(),
            Err(ManifestError::InvalidAuthor(_))
        ));
    }

    #[test]
    fn test_manifest_toml_roundtrip() {
        let mut manifest = Manifest::new("hello-world", SemVer::new(0, 1, 0), valid_author());
        manifest.description = Some("A test Spirit".to_string());
        manifest.add_capability(Capability::SensorTime);
        manifest.add_capability(Capability::ActuatorLog);

        let toml = manifest.to_toml().unwrap();
        let parsed = Manifest::from_toml(&toml).unwrap();

        assert_eq!(parsed.name, manifest.name);
        assert_eq!(parsed.version, manifest.version);
        assert_eq!(parsed.capabilities.len(), 2);
    }

    #[test]
    fn test_manifest_capabilities() {
        let mut manifest = Manifest::new("test", SemVer::new(1, 0, 0), valid_author());
        manifest.add_capability(Capability::NetworkConnect);

        assert!(manifest.requires_capability(&Capability::NetworkConnect));
        assert!(!manifest.requires_capability(&Capability::StorageWrite));
    }

    #[test]
    fn test_manifest_from_toml() {
        let toml = r#"
name = "example-spirit"
version = { major = 1, minor = 0, patch = 0 }
author = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
description = "An example Spirit"
capabilities = ["sensor_time", "actuator_log"]

[dependencies]

[pricing]
base_cost = 100
per_fuel_cost = 1
"#;

        let manifest = Manifest::from_toml(toml).unwrap();
        assert_eq!(manifest.name, "example-spirit");
        assert_eq!(manifest.capabilities.len(), 2);
    }

    // ==================== New Tests ====================

    #[test]
    fn test_manifest_json_roundtrip() {
        let mut manifest = Manifest::new("json-test", SemVer::new(1, 2, 3), valid_author());
        manifest.description = Some("JSON roundtrip test".to_string());
        manifest.license = Some("MIT".to_string());
        manifest.add_capability(Capability::SensorTime);

        let json = manifest.to_json().unwrap();
        let parsed = Manifest::from_json(&json).unwrap();

        assert_eq!(parsed.name, manifest.name);
        assert_eq!(parsed.version, manifest.version);
        assert_eq!(parsed.description, manifest.description);
        assert_eq!(parsed.license, manifest.license);
        assert_eq!(parsed.capabilities, manifest.capabilities);
    }

    #[test]
    fn test_manifest_from_json() {
        let json = r#"{
            "name": "json-spirit",
            "version": {"major": 2, "minor": 1, "patch": 0},
            "author": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "description": "A JSON manifest",
            "capabilities": ["network_connect", "storage_read"]
        }"#;

        let manifest = Manifest::from_json(json).unwrap();
        assert_eq!(manifest.name, "json-spirit");
        assert_eq!(manifest.version, SemVer::new(2, 1, 0));
        assert_eq!(manifest.capabilities.len(), 2);
    }

    #[test]
    fn test_manifest_to_json_pretty() {
        let manifest = Manifest::new("pretty", SemVer::new(1, 0, 0), valid_author());
        let json = manifest.to_json().unwrap();

        // Pretty print should have newlines and indentation
        assert!(json.contains('\n'));
        assert!(json.contains("  ")); // indentation
        assert!(json.contains("\"name\": \"pretty\""));
    }

    #[test]
    fn test_manifest_file_roundtrip_toml() {
        let manifest = Manifest::new("file-test", SemVer::new(1, 0, 0), valid_author());

        let temp_dir = std::env::temp_dir();
        let toml_path = temp_dir.join("test_manifest.toml");

        manifest.to_file(&toml_path).unwrap();
        let loaded = Manifest::from_file(&toml_path).unwrap();

        assert_eq!(loaded.name, manifest.name);
        assert_eq!(loaded.version, manifest.version);

        // Cleanup
        std::fs::remove_file(&toml_path).ok();
    }

    #[test]
    fn test_manifest_file_roundtrip_json() {
        let manifest = Manifest::new("file-json", SemVer::new(2, 0, 0), valid_author());

        let temp_dir = std::env::temp_dir();
        let json_path = temp_dir.join("test_manifest.json");

        manifest.to_file(&json_path).unwrap();
        let loaded = Manifest::from_file(&json_path).unwrap();

        assert_eq!(loaded.name, manifest.name);
        assert_eq!(loaded.version, manifest.version);

        // Cleanup
        std::fs::remove_file(&json_path).ok();
    }

    #[test]
    fn test_manifest_file_not_found() {
        let result = Manifest::from_file("/nonexistent/path/manifest.toml");
        assert!(matches!(result, Err(ManifestError::IoError { .. })));
    }

    #[test]
    fn test_manifest_sign_and_verify() {
        use ed25519_dalek::SigningKey;
        use rand::rngs::OsRng;

        // Generate keypair
        let signing_key = SigningKey::generate(&mut OsRng);
        let public_key = signing_key.verifying_key();
        let author = hex::encode(public_key.as_bytes());

        // Create and sign manifest
        let mut manifest = Manifest::new("signed-spirit", SemVer::new(1, 0, 0), author);
        manifest.description = Some("Signed manifest".to_string());
        manifest.add_capability(Capability::SensorTime);

        let signature = manifest.sign(&signing_key).unwrap();
        manifest.signature = Some(signature);

        // Verify should succeed
        assert!(manifest.verify().is_ok());
    }

    #[test]
    fn test_manifest_verify_fails_no_signature() {
        let manifest = Manifest::new("unsigned", SemVer::new(1, 0, 0), valid_author());
        let result = manifest.verify();
        assert!(matches!(result, Err(ManifestError::SignatureError(_))));
    }

    #[test]
    fn test_manifest_verify_fails_wrong_key() {
        use ed25519_dalek::SigningKey;
        use rand::rngs::OsRng;

        // Generate two different keypairs
        let signing_key1 = SigningKey::generate(&mut OsRng);
        let signing_key2 = SigningKey::generate(&mut OsRng);
        let public_key2 = signing_key2.verifying_key();
        let author2 = hex::encode(public_key2.as_bytes());

        // Sign with key1 but claim author is key2
        let mut manifest = Manifest::new("wrong-key", SemVer::new(1, 0, 0), author2);
        let signature = manifest.sign(&signing_key1).unwrap();
        manifest.signature = Some(signature);

        // Verify should fail
        let result = manifest.verify();
        assert!(matches!(result, Err(ManifestError::SignatureError(_))));
    }

    #[test]
    fn test_manifest_verify_fails_tampered() {
        use ed25519_dalek::SigningKey;
        use rand::rngs::OsRng;

        // Generate keypair
        let signing_key = SigningKey::generate(&mut OsRng);
        let public_key = signing_key.verifying_key();
        let author = hex::encode(public_key.as_bytes());

        // Create and sign manifest
        let mut manifest = Manifest::new("tampered", SemVer::new(1, 0, 0), author);
        let signature = manifest.sign(&signing_key).unwrap();
        manifest.signature = Some(signature);

        // Tamper with the manifest
        manifest.name = "tampered-name".to_string();

        // Verify should fail
        let result = manifest.verify();
        assert!(matches!(result, Err(ManifestError::SignatureError(_))));
    }

    #[test]
    fn test_manifest_builder_basic() {
        let manifest =
            ManifestBuilder::new("builder-test", SemVer::new(1, 0, 0), valid_author()).build();

        assert_eq!(manifest.name, "builder-test");
        assert_eq!(manifest.version, SemVer::new(1, 0, 0));
    }

    #[test]
    fn test_manifest_builder_full() {
        let manifest = ManifestBuilder::new("full-builder", SemVer::new(2, 1, 0), valid_author())
            .description("A fully built manifest")
            .license("MIT")
            .repository("https://github.com/example/repo")
            .capability(Capability::SensorTime)
            .capability(Capability::ActuatorLog)
            .dependency("other", Dependency::new("^1.0"))
            .build();

        assert_eq!(manifest.name, "full-builder");
        assert_eq!(manifest.version, SemVer::new(2, 1, 0));
        assert_eq!(
            manifest.description,
            Some("A fully built manifest".to_string())
        );
        assert_eq!(manifest.license, Some("MIT".to_string()));
        assert_eq!(
            manifest.repository,
            Some("https://github.com/example/repo".to_string())
        );
        assert_eq!(manifest.capabilities.len(), 2);
        assert!(manifest.requires_capability(&Capability::SensorTime));
        assert!(manifest.requires_capability(&Capability::ActuatorLog));
        assert_eq!(manifest.dependencies.len(), 1);
        assert!(manifest.dependencies.contains_key("other"));
    }

    #[test]
    fn test_manifest_builder_capabilities_iter() {
        let caps = vec![
            Capability::NetworkConnect,
            Capability::StorageRead,
            Capability::SensorTime,
        ];

        let manifest = ManifestBuilder::new("caps-iter", SemVer::new(1, 0, 0), valid_author())
            .capabilities(caps)
            .build();

        assert_eq!(manifest.capabilities.len(), 3);
    }

    #[test]
    fn test_manifest_builder_validated() {
        let result =
            ManifestBuilder::new("valid", SemVer::new(1, 0, 0), valid_author()).build_validated();

        assert!(result.is_ok());
    }

    #[test]
    fn test_manifest_builder_validated_fails() {
        let result =
            ManifestBuilder::new("", SemVer::new(1, 0, 0), valid_author()).build_validated();

        assert!(matches!(result, Err(ManifestError::InvalidName(_))));
    }

    #[test]
    fn test_capability_from_str() {
        assert_eq!(
            "network_connect".parse::<Capability>().unwrap(),
            Capability::NetworkConnect
        );
        assert_eq!(
            "storage_write".parse::<Capability>().unwrap(),
            Capability::StorageWrite
        );
        assert_eq!(
            "sensor_time".parse::<Capability>().unwrap(),
            Capability::SensorTime
        );
        assert_eq!(
            "actuator_log".parse::<Capability>().unwrap(),
            Capability::ActuatorLog
        );
    }

    #[test]
    fn test_capability_from_str_case_insensitive() {
        assert_eq!(
            "NETWORK_CONNECT".parse::<Capability>().unwrap(),
            Capability::NetworkConnect
        );
        assert_eq!(
            "Network_Listen".parse::<Capability>().unwrap(),
            Capability::NetworkListen
        );
    }

    #[test]
    fn test_capability_from_str_invalid() {
        let result = "invalid_capability".parse::<Capability>();
        assert!(matches!(result, Err(ManifestError::ParseError(_))));
    }

    #[test]
    fn test_capability_display() {
        assert_eq!(Capability::NetworkConnect.to_string(), "network_connect");
        assert_eq!(Capability::NetworkListen.to_string(), "network_listen");
        assert_eq!(
            Capability::NetworkBroadcast.to_string(),
            "network_broadcast"
        );
        assert_eq!(Capability::NetworkReceive.to_string(), "network_receive");
        assert_eq!(Capability::StorageRead.to_string(), "storage_read");
        assert_eq!(Capability::StorageWrite.to_string(), "storage_write");
        assert_eq!(Capability::StorageDelete.to_string(), "storage_delete");
        assert_eq!(Capability::SpawnSandbox.to_string(), "spawn_sandbox");
        assert_eq!(
            Capability::CrossSandboxCall.to_string(),
            "cross_sandbox_call"
        );
        assert_eq!(Capability::SensorTime.to_string(), "sensor_time");
        assert_eq!(Capability::SensorRandom.to_string(), "sensor_random");
        assert_eq!(
            Capability::SensorEnvironment.to_string(),
            "sensor_environment"
        );
        assert_eq!(Capability::ActuatorLog.to_string(), "actuator_log");
        assert_eq!(Capability::ActuatorNotify.to_string(), "actuator_notify");
        assert_eq!(Capability::ActuatorCredit.to_string(), "actuator_credit");
    }

    #[test]
    fn test_capability_roundtrip_string() {
        for cap in Capability::all() {
            let s = cap.to_string();
            let parsed: Capability = s.parse().unwrap();
            assert_eq!(cap, parsed);
        }
    }

    #[test]
    fn test_capability_all() {
        let all = Capability::all();
        assert_eq!(all.len(), 24);
    }

    #[test]
    fn test_validate_dependencies_valid() {
        let mut manifest = Manifest::new("dep-test", SemVer::new(1, 0, 0), valid_author());
        manifest.add_dependency("dep1", Dependency::new("^1.0.0"));
        manifest.add_dependency("dep2", Dependency::new(">=2.0.0"));
        manifest.add_dependency("dep3", Dependency::new("*"));

        assert!(manifest.validate_dependencies().is_ok());
    }

    #[test]
    fn test_validate_dependencies_local() {
        let mut manifest = Manifest::new("local-dep", SemVer::new(1, 0, 0), valid_author());
        manifest.add_dependency("local", Dependency::from_path("../local-spirit"));

        // Local dependencies should pass validation (no version to check)
        assert!(manifest.validate_dependencies().is_ok());
    }

    #[test]
    fn test_validate_dependencies_git() {
        let mut manifest = Manifest::new("git-dep", SemVer::new(1, 0, 0), valid_author());
        manifest.add_dependency(
            "git-spirit",
            Dependency::from_git("https://github.com/example/spirit", None),
        );

        // Git dependencies should pass validation (no version to check)
        assert!(manifest.validate_dependencies().is_ok());
    }

    #[test]
    fn test_validate_dependencies_invalid_version() {
        let mut manifest = Manifest::new("bad-dep", SemVer::new(1, 0, 0), valid_author());
        manifest.add_dependency("bad", Dependency::new("invalid-version"));

        let result = manifest.validate_dependencies();
        assert!(matches!(
            result,
            Err(ManifestError::InvalidDependency { .. })
        ));
    }

    #[test]
    fn test_validate_includes_dependencies() {
        let mut manifest = Manifest::new("validate-all", SemVer::new(1, 0, 0), valid_author());
        manifest.add_dependency("bad", Dependency::new("not-a-version"));

        // Full validate should catch invalid dependencies
        let result = manifest.validate();
        assert!(matches!(
            result,
            Err(ManifestError::InvalidDependency { .. })
        ));
    }

    #[test]
    fn test_manifest_error_display() {
        let err = ManifestError::ParseError("test error".to_string());
        assert_eq!(err.to_string(), "Parse error: test error");

        let err = ManifestError::IoError {
            path: "/some/path".to_string(),
            message: "not found".to_string(),
        };
        assert_eq!(err.to_string(), "I/O error for /some/path: not found");

        let err = ManifestError::InvalidDependency {
            name: "dep".to_string(),
            reason: "bad version".to_string(),
        };
        assert_eq!(err.to_string(), "Invalid dependency 'dep': bad version");

        let err = ManifestError::SignatureError("no sig".to_string());
        assert_eq!(err.to_string(), "Signature error: no sig");

        let err = ManifestError::CryptoError("bad key".to_string());
        assert_eq!(err.to_string(), "Crypto error: bad key");
    }

    #[test]
    fn test_manifest_error_equality() {
        let err1 = ManifestError::ParseError("test".to_string());
        let err2 = ManifestError::ParseError("test".to_string());
        let err3 = ManifestError::ParseError("other".to_string());

        assert_eq!(err1, err2);
        assert_ne!(err1, err3);
    }

    #[test]
    fn test_content_hash_consistency() {
        let manifest1 = Manifest::new("hash-test", SemVer::new(1, 0, 0), valid_author());
        let manifest2 = Manifest::new("hash-test", SemVer::new(1, 0, 0), valid_author());

        // Same content should produce same hash
        assert_eq!(manifest1.content_hash(), manifest2.content_hash());
    }

    #[test]
    fn test_content_hash_changes_with_content() {
        let manifest1 = Manifest::new("hash1", SemVer::new(1, 0, 0), valid_author());
        let manifest2 = Manifest::new("hash2", SemVer::new(1, 0, 0), valid_author());

        // Different names should produce different hash
        assert_ne!(manifest1.content_hash(), manifest2.content_hash());
    }

    #[test]
    fn test_signature_hex_length() {
        use ed25519_dalek::SigningKey;
        use rand::rngs::OsRng;

        let signing_key = SigningKey::generate(&mut OsRng);
        let public_key = signing_key.verifying_key();
        let author = hex::encode(public_key.as_bytes());

        let manifest = Manifest::new("sig-len", SemVer::new(1, 0, 0), author);
        let signature = manifest.sign(&signing_key).unwrap();

        // Ed25519 signature is 64 bytes = 128 hex chars
        assert_eq!(signature.len(), 128);
    }

    // ── RFC 0004 C1: world manifest fields and the signing rule ─────────

    /// Deterministic key so pinned signatures are reproducible.
    fn fixed_key() -> ed25519_dalek::SigningKey {
        ed25519_dalek::SigningKey::from_bytes(&[7u8; 32])
    }

    /// A manifest as written before RFC 0004: no `pricing`, `abi`, `[world]`
    /// or `[presentation]`.
    const LEGACY_TOML: &str = r#"name = "legacy-spirit"
author = "ea4a6c63e29c520abef5507b132ec5f9954776aebebe7b92421eea691446d22c"
description = "Signed before D1a"
capabilities = ["sensor_time", "actuator_log"]
signature = "4a265ad0825927bfb3566d03e66f62e23c51d7e4f33ce1958b9ae933b53ced23d11f3a0f6804512d9bfcb5e7d9dffa6841a4dbd4e37b7b56f5d6899282dd990b"

[version]
major = 1
minor = 2
patch = 3

[resources]
fuel = 5000
"#;

    #[test]
    fn test_content_hash_golden_without_new_fields() {
        // Pinned from origin/main before RFC 0004 D1a. A manifest with no
        // pricing key and none of the new fields must hash byte-identically.
        let json = r#"{"name":"hash-golden","version":{"major":0,"minor":1,"patch":0},"author":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}"#;
        let m = Manifest::from_json(json).unwrap();
        assert!(m.pricing.is_none());
        assert_eq!(
            hex::encode(m.content_hash()),
            "f24f8357db4f1cbd1be84e3ae83cd41f27f945efd71083c4262fca6def7f78c6"
        );

        let legacy = Manifest::from_toml(LEGACY_TOML).unwrap();
        assert_eq!(
            hex::encode(legacy.content_hash()),
            "78ab2253fd125a64b0986abd21aae56ecdae1592bd4081041e83a590f06b993c"
        );
    }

    #[test]
    fn test_legacy_signed_manifest_parses_and_verifies() {
        // Signature produced by the pre-D1a code (Ed25519 is deterministic).
        let m = Manifest::from_toml(LEGACY_TOML).unwrap();
        assert!(m.abi.is_none() && m.world.is_none() && m.presentation.is_none());
        assert!(m.pricing.is_none());
        assert_eq!(m.effective_pricing(), PricingModel::default());
        assert!(m.validate().is_ok());
        assert!(m.verify().is_ok());
        assert_eq!(
            m.author,
            hex::encode(fixed_key().verifying_key().as_bytes())
        );
    }

    fn signed_world_manifest() -> Manifest {
        let key = fixed_key();
        let author = hex::encode(key.verifying_key().as_bytes());
        let mut m = ManifestBuilder::new("cube", SemVer::new(0, 1, 0), author)
            .description("Spinning cube")
            .capability(Capability::WorldTime)
            .capability(Capability::WorldRender)
            .abi("vudo_world_v1")
            .world(WorldSection {
                exports: vec!["init".into(), "tick".into(), "frame".into()],
                fixed_hz: 60,
            })
            .presentation(Presentation {
                summary: Some("A cube".into()),
                tags: vec!["render".into(), "p4".into()],
                thumbnail: Some("thumb.webp".into()),
            })
            .pricing(PricingModel::default())
            .build();
        m.signature = Some(m.sign(&key).unwrap());
        assert!(m.verify().is_ok());
        m
    }

    fn assert_tamper_detected(tamper: impl FnOnce(&mut Manifest)) {
        let mut m = signed_world_manifest();
        tamper(&mut m);
        assert!(
            matches!(m.verify(), Err(ManifestError::SignatureError(_))),
            "tampered manifest still verifies: {:?}",
            m
        );
    }

    #[test]
    fn test_tamper_abi_fails_verify() {
        assert_tamper_detected(|m| m.abi = Some("vudo".into()));
        assert_tamper_detected(|m| m.abi = None);
    }

    #[test]
    fn test_tamper_world_fails_verify() {
        assert_tamper_detected(|m| m.world.as_mut().unwrap().exports.push("evil".into()));
        assert_tamper_detected(|m| m.world.as_mut().unwrap().exports.truncate(1));
        assert_tamper_detected(|m| m.world.as_mut().unwrap().fixed_hz = 30);
        assert_tamper_detected(|m| m.world = None);
    }

    #[test]
    fn test_tamper_presentation_fails_verify() {
        assert_tamper_detected(|m| m.presentation.as_mut().unwrap().summary = Some("x".into()));
        assert_tamper_detected(|m| m.presentation.as_mut().unwrap().tags.clear());
        assert_tamper_detected(|m| m.presentation.as_mut().unwrap().thumbnail = None);
        assert_tamper_detected(|m| m.presentation = None);
    }

    #[test]
    fn test_tamper_pricing_fails_verify() {
        assert_tamper_detected(|m| m.pricing.as_mut().unwrap().base_cost = 0);
        assert_tamper_detected(|m| m.pricing.as_mut().unwrap().per_fuel_cost += 1);
        assert_tamper_detected(|m| m.pricing.as_mut().unwrap().min_balance = 0);
        assert_tamper_detected(|m| m.pricing = None);
    }

    #[test]
    fn test_tamper_pricing_without_world_fields_fails_verify() {
        // Explicit pricing alone (no world fields) is signed too.
        let key = fixed_key();
        let author = hex::encode(key.verifying_key().as_bytes());
        let mut m = ManifestBuilder::new("priced", SemVer::new(1, 0, 0), author)
            .pricing(PricingModel {
                base_cost: 500,
                ..PricingModel::default()
            })
            .build();
        m.signature = Some(m.sign(&key).unwrap());
        assert!(m.verify().is_ok());
        let mut stripped = m.clone();
        stripped.pricing = None; // downgrade to the legacy hash
        assert!(matches!(
            stripped.verify(),
            Err(ManifestError::SignatureError(_))
        ));
        m.pricing.as_mut().unwrap().base_cost = 1;
        assert!(matches!(m.verify(), Err(ManifestError::SignatureError(_))));
    }

    #[test]
    fn test_tamper_base_fields_of_world_manifest_fails_verify() {
        assert_tamper_detected(|m| m.capabilities.clear());
        assert_tamper_detected(|m| m.resources = Some(Resources::default()));
        assert_tamper_detected(|m| m.description = None);
    }

    #[test]
    fn test_new_fields_cannot_be_moved_into_description() {
        // A relay must not be able to strip a signed field by folding its
        // bytes into the (unstructured) description.
        let key = fixed_key();
        let author = hex::encode(key.verifying_key().as_bytes());
        let mut m = ManifestBuilder::new("fold", SemVer::new(1, 0, 0), author)
            .description("d")
            .abi("vudo_world_v1")
            .build();
        m.signature = Some(m.sign(&key).unwrap());
        assert!(m.verify().is_ok());
        for folded in [
            "dabi:vudo_world_v1",
            "dabi:\"vudo_world_v1\"",
            "dvudo_world_v1",
        ] {
            let mut t = m.clone();
            t.abi = None;
            t.description = Some(folded.into());
            assert!(t.verify().is_err(), "folded {:?} verifies", folded);
        }
    }

    #[test]
    fn test_world_manifest_toml_roundtrip() {
        let m = signed_world_manifest();
        let toml = m.to_toml().unwrap();
        assert!(toml.contains("abi = \"vudo_world_v1\""), "{}", toml);
        assert!(toml.contains("[world]"), "{}", toml);
        assert!(toml.contains("[presentation]"), "{}", toml);
        assert!(toml.contains("world_render"), "{}", toml);
        let back = Manifest::from_toml(&toml).unwrap();
        assert_eq!(back.abi, m.abi);
        assert_eq!(back.world, m.world);
        assert_eq!(back.presentation, m.presentation);
        assert_eq!(back.pricing, m.pricing);
        assert_eq!(back.capabilities, m.capabilities);
        assert!(back.verify().is_ok());

        let json = m.to_json().unwrap();
        assert!(Manifest::from_json(&json).unwrap().verify().is_ok());
    }

    #[test]
    fn test_world_manifest_from_handwritten_toml() {
        let toml = r#"
name = "orrery"
author = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
abi = "vudo_world_v1"
capabilities = ["world_time", "world_input", "world_render"]

[version]
major = 0
minor = 1
patch = 0

[world]
exports = ["init", "tick", "frame"]
fixed_hz = 60

[presentation]
summary = "Planets on rails"
tags = ["spatial"]
"#;
        let m = Manifest::from_toml(toml).unwrap();
        assert_eq!(m.abi.as_deref(), Some("vudo_world_v1"));
        assert_eq!(m.world.as_ref().unwrap().fixed_hz, 60);
        assert_eq!(m.world.as_ref().unwrap().exports, ["init", "tick", "frame"]);
        assert_eq!(m.presentation.as_ref().unwrap().thumbnail, None);
        assert_eq!(
            m.capabilities,
            [
                Capability::WorldTime,
                Capability::WorldInput,
                Capability::WorldRender
            ]
        );
    }

    #[test]
    fn test_world_capability_names() {
        let expected = [
            (Capability::WorldTime, "world_time"),
            (Capability::WorldInput, "world_input"),
            (Capability::WorldRender, "world_render"),
            (Capability::WorldPhysics, "world_physics"),
            (Capability::WorldAsset, "world_asset"),
            (Capability::WorldStorage, "world_storage"),
            (Capability::WorldIdentity, "world_identity"),
            (Capability::WorldNetwork, "world_network"),
            (Capability::WorldSound, "world_sound"),
        ];
        for (cap, name) in expected.clone() {
            assert_eq!(cap.to_string(), name);
            assert_eq!(name.parse::<Capability>().unwrap(), cap);
            assert_eq!(serde_json::to_value(&cap).unwrap(), name);
            assert!(Capability::all().contains(&cap));
        }
        // Appended at the end: existing variants keep their positions.
        assert_eq!(&Capability::all()[15..], expected.map(|(c, _)| c));
    }
}
