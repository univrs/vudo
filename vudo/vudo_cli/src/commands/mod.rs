//! VUDO CLI Commands
//!
//! This module contains all the command implementations for the VUDO CLI.

pub mod build;
pub mod check;
pub mod doc;
pub mod dol;
pub mod fetch;
pub mod fmt;
pub mod info;
pub mod install;
pub mod keygen;
pub mod list;
pub mod new;
pub mod pack;
pub mod publish;
pub mod remote;
pub mod replay;
pub mod run;
pub mod search;
pub mod serve;
pub mod sign;
pub mod summon;
pub mod test;
pub mod uninstall;
pub mod upgrade;
pub mod version;

// Re-export Args structs for convenience
pub use build::BuildArgs;
pub use check::CheckArgs;
pub use doc::DocArgs;
pub use dol::DolArgs;
pub use fetch::FetchArgs;
pub use fmt::FmtArgs;
pub use info::InfoArgs;
pub use install::InstallArgs;
pub use keygen::KeygenArgs;
pub use list::ListArgs;
pub use new::NewArgs;
pub use pack::PackArgs;
pub use publish::PublishArgs;
pub use run::RunArgs;
pub use search::SearchArgs;
pub use serve::ServeArgs;
pub use sign::SignArgs;
pub use summon::SummonArgs;
pub use test::TestArgs;
pub use uninstall::UninstallArgs;
pub use upgrade::UpgradeArgs;
