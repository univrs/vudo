//! `[publish]` in `vudo.toml` (RFC 0004 C2).
//!
//! ```toml
//! [publish]
//! node = "https://nexus.univrs.io"
//! auth = { env = "NEXUS_AUTH" }   # the NAME of an env var holding user:password
//! providers = ["12D3Koo…"]        # optional: peers the node asks first
//! [publish.pricing]               # optional: written into the signed manifest
//! base_cost = 100
//! ```
//!
//! `auth` is a reference, never a secret: an inline string is rejected.

use anyhow::{bail, Result};
use serde::{Deserialize, Deserializer};
use spirit_runtime::PricingModel;

use crate::node::BasicAuth;

/// `[publish]`.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct PublishSection {
    /// Node API base URL.
    pub node: Option<String>,
    /// Where the node credentials live.
    #[serde(default, deserialize_with = "auth_ref")]
    pub auth: Option<AuthRef>,
    /// Peer IDs or multiaddrs the node asks first when it pulls a package.
    #[serde(default)]
    pub providers: Vec<String>,
    /// Pricing written into the manifest before it is signed (C1).
    pub pricing: Option<PricingModel>,
}

/// A reference to node credentials (`user:password`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AuthRef {
    /// `{ env = "NEXUS_AUTH" }`: the env var holding `user:password`.
    Env(String),
    /// `{ keyring = "entry" }`: an OS keyring entry. Reserved; not supported
    /// yet.
    Keyring(String),
}

impl AuthRef {
    /// The credentials, read with `lookup` (the process environment in
    /// `vudo`). Errors name the reference, never the value.
    pub fn resolve(&self, lookup: impl Fn(&str) -> Option<String>) -> Result<BasicAuth> {
        match self {
            AuthRef::Env(var) => match lookup(var) {
                Some(v) if !v.trim().is_empty() => BasicAuth::parse(&v, &format!("${var}")),
                _ => bail!(
                    "the node credentials env var {var} is not set: export {var}=user:password (never put it in vudo.toml or commit it)"
                ),
            },
            AuthRef::Keyring(entry) => bail!(
                "auth = {{ keyring = \"{entry}\" }} is not supported yet; use auth = {{ env = \"NEXUS_AUTH\" }}"
            ),
        }
    }

    /// The process environment's credentials.
    pub fn from_env(&self) -> Result<BasicAuth> {
        self.resolve(|k| std::env::var(k).ok())
    }
}

fn auth_ref<'de, D: Deserializer<'de>>(d: D) -> Result<Option<AuthRef>, D::Error> {
    use serde::de::Error;
    let v = toml::Value::deserialize(d)?;
    let bad = || {
        D::Error::custom(
            "`[publish] auth` must be a reference such as auth = { env = \"NEXUS_AUTH\" }; never put a password in vudo.toml",
        )
    };
    let table = v.as_table().ok_or_else(bad)?;
    if table.len() != 1 {
        return Err(bad());
    }
    let (kind, value) = table.iter().next().unwrap();
    let value = value.as_str().filter(|s| !s.is_empty()).ok_or_else(bad)?;
    match kind.as_str() {
        "env" => Ok(Some(AuthRef::Env(value.to_string()))),
        "keyring" => Ok(Some(AuthRef::Keyring(value.to_string()))),
        _ => Err(bad()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Deserialize)]
    struct File {
        publish: PublishSection,
    }

    fn parse(src: &str) -> Result<PublishSection, toml::de::Error> {
        toml::from_str::<File>(src).map(|f| f.publish)
    }

    #[test]
    fn parses_node_env_auth_providers_and_pricing() {
        let p = parse(
            r#"
[publish]
node = "https://nexus.univrs.io"
auth = { env = "NEXUS_AUTH" }
providers = ["12D3KooWabc"]
[publish.pricing]
base_cost = 7
per_fuel_cost = 0
"#,
        )
        .unwrap();
        assert_eq!(p.node.as_deref(), Some("https://nexus.univrs.io"));
        assert_eq!(p.auth, Some(AuthRef::Env("NEXUS_AUTH".into())));
        assert_eq!(p.providers, ["12D3KooWabc"]);
        let pricing = p.pricing.unwrap();
        assert_eq!((pricing.base_cost, pricing.per_fuel_cost), (7, 0));
    }

    #[test]
    fn inline_secrets_are_rejected_without_echoing_them() {
        for src in [
            "[publish]\nauth = \"alice:hunter2\"",
            "[publish]\nauth = { password = \"hunter2\" }",
            "[publish]\nauth = { env = \"A\", keyring = \"hunter2\" }",
        ] {
            // `vudo` prints the message, never the TOML source snippet.
            let err = parse(src).unwrap_err().message().to_string();
            assert!(err.contains("reference"), "{err}");
            assert!(!err.contains("hunter2"), "{err}");
        }
    }

    #[test]
    fn env_auth_resolves_or_names_the_missing_var() {
        let r = AuthRef::Env("NEXUS_AUTH".into());
        let a = r
            .resolve(|k| (k == "NEXUS_AUTH").then(|| "bob:pw".to_string()))
            .unwrap();
        assert_eq!((a.user.as_str(), a.password.as_str()), ("bob", "pw"));
        let err = r.resolve(|_| None).unwrap_err().to_string();
        assert!(err.contains("NEXUS_AUTH is not set"), "{err}");
        assert!(AuthRef::Keyring("x".into()).resolve(|_| None).is_err());
    }
}
