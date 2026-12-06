//! Node selection and credentials shared by `vudo publish`, `vudo fetch` and
//! `vudo summon` (RFC 0004 C2): flags override `vudo.toml [publish]`.

use anyhow::{Context, Result};
use clap::Args;
use std::path::PathBuf;

use crate::project::Project;
use vudo_cli::node::{BasicAuth, Node};
use vudo_cli::publish_config::{AuthRef, PublishSection};

/// The public nexus, the default for public reads only.
pub const NEXUS: &str = "https://nexus.univrs.io";

/// `--node`, `--auth-env`, `--path`.
#[derive(Args, Debug, Clone, Default)]
pub struct RemoteArgs {
    /// Node API base URL (default: `[publish] node` in vudo.toml)
    #[arg(long)]
    pub node: Option<String>,

    /// Name of the env var holding the node's `user:password` (default:
    /// `[publish] auth` in vudo.toml)
    #[arg(long, value_name = "VAR")]
    pub auth_env: Option<String>,

    /// Project directory holding vudo.toml (defaults to the current directory)
    #[arg(short, long)]
    pub path: Option<PathBuf>,
}

impl RemoteArgs {
    /// The project directory.
    pub fn dir(&self) -> PathBuf {
        self.path.clone().unwrap_or_else(|| PathBuf::from("."))
    }

    /// `[publish]` of the project's vudo.toml, or the empty section.
    pub fn section(&self) -> Result<PublishSection> {
        Ok(Project::find(&self.dir())?
            .map(|p| p.file.publish)
            .unwrap_or_default())
    }

    /// The node URL: `--node`, else `[publish] node`, else `default` (or an
    /// error when there is none).
    pub fn node_url(&self, section: &PublishSection, default: Option<&str>) -> Result<String> {
        self.node
            .clone()
            .or_else(|| section.node.clone())
            .or_else(|| default.map(str::to_string))
            .context("no node: pass --node <url> or set `[publish] node` in vudo.toml")
    }

    /// The auth reference: `--auth-env`, else `[publish] auth`.
    pub fn auth_ref(&self, section: &PublishSection) -> Option<AuthRef> {
        self.auth_env
            .clone()
            .map(AuthRef::Env)
            .or_else(|| section.auth.clone())
    }

    /// Credentials from the environment. A configured reference that does
    /// not resolve is an error, raised before any request.
    pub fn credentials(&self, section: &PublishSection) -> Result<Option<BasicAuth>> {
        self.auth_ref(section).map(|r| r.from_env()).transpose()
    }

    /// A client for the selected node with the configured credentials.
    pub fn client(&self, section: &PublishSection, default: Option<&str>) -> Result<Node> {
        let url = self.node_url(section, default)?;
        Ok(Node::new(&url, self.credentials(section)?))
    }
}
