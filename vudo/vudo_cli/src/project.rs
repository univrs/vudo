//! `vudo.toml`, the project file (RFC 0004 C2).
//!
//! One file drives every command. D1b reads only the sections it needs:
//!
//! ```toml
//! [build]
//! track = "rust"                  # "rust": cargo → wasm32-unknown-unknown
//!                                 # "dol":  src/main.dol (the legacy path)
//! output = "my-world.wasm"        # default: "<manifest name>.wasm" (rust),
//!                                 #          "<manifest name>.spirit" (dol)
//! memory_pages = 16               # dol: module memory in 64 KiB pages
//!
//! [run]                           # defaults for `vudo run` (flags override)
//! script = "tests/session.script.json"   # one of: ticks, frames, script, replay
//! capabilities = ["world_time"]   # added to the manifest's capabilities
//! render = false                  # true: fake GPU, packets recorded
//!
//! [[test.golden]]                 # `vudo test`: one fresh instance per case
//! name = "scripted session"
//! script = "tests/session.script.json"   # one of: ticks, frames, script, replay
//! tick = 634                      # expected committed tick (optional)
//! state_hash = "b4bffdcb…"        # expected state hash (64 hex)
//! ```
//!
//! `[publish]` (node, auth reference, providers, pricing) is documented in
//! `vudo_cli::publish_config`.
//!
//! Unknown sections and keys (`[serve]`, …) are ignored, so
//! later steps can extend the file without breaking older CLIs. Paths are
//! relative to the directory holding `vudo.toml`.

use anyhow::{bail, Context, Result};
use serde::Deserialize;
use std::fs;
use std::path::{Path, PathBuf};

/// The project file name.
pub const FILE: &str = "vudo.toml";

/// A parsed `vudo.toml` plus its directory.
#[derive(Debug, Clone)]
pub struct Project {
    /// Directory holding `vudo.toml`.
    pub dir: PathBuf,
    /// The parsed file.
    pub file: ProjectFile,
}

/// `vudo.toml` contents (the D1b subset).
#[derive(Debug, Clone, Default, Deserialize)]
pub struct ProjectFile {
    /// `[build]`.
    #[serde(default)]
    pub build: BuildSection,
    /// `[run]`.
    #[serde(default)]
    pub run: RunSection,
    /// `[test]`.
    #[serde(default)]
    pub test: TestSection,
    /// `[publish]` (D4c).
    #[serde(default)]
    pub publish: vudo_cli::publish_config::PublishSection,
}

/// Build track.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Track {
    /// DOL source compiled by the DOL WASM backend (`src/main.dol`).
    #[default]
    Dol,
    /// A Rust crate built with cargo for `wasm32-unknown-unknown` (Track A).
    Rust,
}

/// `[build]`.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct BuildSection {
    /// `track = "rust" | "dol"`.
    #[serde(default)]
    pub track: Track,
    /// Output file, relative to the project.
    pub output: Option<PathBuf>,
    /// DOL track: linear memory of the compiled module, in 64 KiB pages
    /// (default: the DOL compiler's).
    pub memory_pages: Option<u32>,
}

/// One way to drive a world session. Exactly one field is set.
#[derive(Debug, Clone, Default, Deserialize, PartialEq, Eq)]
pub struct SessionSpec {
    /// `init` + `tick()` × N.
    pub ticks: Option<u64>,
    /// `init` + N frames at the manifest `fixed_hz` on the manual clock.
    pub frames: Option<u64>,
    /// A `vudo-world-script/1` file.
    pub script: Option<PathBuf>,
    /// A `VCIL` kernel-input log.
    pub replay: Option<PathBuf>,
}

/// A resolved session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Session {
    /// `init` + `tick()` × N.
    Ticks(u64),
    /// N frames at `fixed_hz`.
    Frames(u64),
    /// Scripted input file.
    Script(PathBuf),
    /// VCIL log file.
    Replay(PathBuf),
}

impl Session {
    /// A short description for output.
    pub fn describe(&self) -> String {
        match self {
            Session::Ticks(n) => format!("init + tick() x {n}"),
            Session::Frames(n) => format!("init + {n} frames"),
            Session::Script(p) => format!("script {}", p.display()),
            Session::Replay(p) => format!("VCIL replay {}", p.display()),
        }
    }
}

impl SessionSpec {
    /// The single session this spec names, with paths resolved against
    /// `base`. `None` if nothing is set; an error if more than one is.
    pub fn resolve(&self, base: &Path) -> Result<Option<Session>> {
        let mut all = Vec::new();
        if let Some(n) = self.ticks {
            all.push(Session::Ticks(n));
        }
        if let Some(n) = self.frames {
            all.push(Session::Frames(n));
        }
        if let Some(p) = &self.script {
            all.push(Session::Script(base.join(p)));
        }
        if let Some(p) = &self.replay {
            all.push(Session::Replay(base.join(p)));
        }
        match all.len() {
            0 => Ok(None),
            1 => Ok(all.pop()),
            _ => bail!("set only one of ticks, frames, script, replay"),
        }
    }
}

/// `[run]`.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct RunSection {
    /// Default session.
    #[serde(flatten)]
    pub session: SessionSpec,
    /// Extra capabilities beyond the manifest's.
    #[serde(default)]
    pub capabilities: Vec<String>,
    /// Keep rendering available.
    #[serde(default)]
    pub render: bool,
}

/// `[test]`.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct TestSection {
    /// `[[test.golden]]` cases.
    #[serde(default)]
    pub golden: Vec<GoldenCase>,
}

/// One `[[test.golden]]` case.
#[derive(Debug, Clone, Deserialize)]
pub struct GoldenCase {
    /// Case name (defaults to its index).
    pub name: Option<String>,
    /// How to drive the world.
    #[serde(flatten)]
    pub session: SessionSpec,
    /// Expected committed tick.
    pub tick: Option<u64>,
    /// Expected state hash, 64 lower-case hex digits.
    pub state_hash: String,
}

impl Project {
    /// Loads `dir/vudo.toml` if it exists.
    pub fn find(dir: &Path) -> Result<Option<Project>> {
        let path = dir.join(FILE);
        if !path.is_file() {
            return Ok(None);
        }
        let text = fs::read_to_string(&path).with_context(|| format!("reading {path:?}"))?;
        // The cause goes into the message (`vudo` prints only the outermost
        // error), but not the source snippet: a mistyped `[publish] auth`
        // may hold a secret.
        let file: ProjectFile = toml::from_str(&text).map_err(|e| {
            let line = e
                .span()
                .map(|s| text[..s.start].matches('\n').count() + 1)
                .map(|l| format!(" line {l}:"))
                .unwrap_or_default();
            anyhow::anyhow!("parsing {path:?}:{line} {}", e.message())
        })?;
        Ok(Some(Project {
            dir: dir.to_path_buf(),
            file,
        }))
    }

    /// Path of `vudo.toml`.
    pub fn path(&self) -> PathBuf {
        self.dir.join(FILE)
    }

    /// The build output for a Spirit named `name`.
    pub fn output(&self, name: &str) -> PathBuf {
        match &self.file.build.output {
            Some(p) => self.dir.join(p),
            None => match self.file.build.track {
                Track::Rust => self.dir.join(format!("{name}.wasm")),
                Track::Dol => self.dir.join(format!("{name}.spirit")),
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_the_d1b_subset_and_ignores_later_sections() {
        let f: ProjectFile = toml::from_str(
            r#"
[build]
track = "rust"
[run]
ticks = 600
render = true
[[test.golden]]
name = "a"
script = "s.json"
tick = 634
state_hash = "00"
[publish]
node = "https://nexus.univrs.io"
"#,
        )
        .unwrap();
        assert_eq!(f.build.track, Track::Rust);
        assert_eq!(
            f.run.session.resolve(Path::new("/p")).unwrap(),
            Some(Session::Ticks(600))
        );
        assert!(f.run.render);
        let g = &f.test.golden[0];
        assert_eq!(
            g.session.resolve(Path::new("/p")).unwrap(),
            Some(Session::Script(PathBuf::from("/p/s.json")))
        );
        assert_eq!(g.tick, Some(634));
    }

    #[test]
    fn a_session_names_exactly_one_source() {
        let s = SessionSpec {
            ticks: Some(1),
            frames: Some(2),
            ..Default::default()
        };
        assert!(s.resolve(Path::new(".")).is_err());
        assert_eq!(
            SessionSpec::default().resolve(Path::new(".")).unwrap(),
            None
        );
    }

    #[test]
    fn default_output_follows_the_track() {
        let mut p = Project {
            dir: PathBuf::from("/p"),
            file: ProjectFile::default(),
        };
        assert_eq!(p.output("w"), PathBuf::from("/p/w.spirit"));
        p.file.build.track = Track::Rust;
        assert_eq!(p.output("w"), PathBuf::from("/p/w.wasm"));
    }
}
