//! Shared identities and provider-independent views of CI runs.
mod actions;
mod artifacts;
mod deployments;
pub use actions::{CiIntent, CiOutcome};
mod download;
mod github;
mod logs;
pub use artifacts::Artifact;
pub use logs::LogWindow;
mod gitlab;
mod pages;
mod stages;
pub mod transport;
mod types;
mod workflow_inputs;
pub use workflow_inputs::{CiRef, WorkflowInput};

pub use types::*;

#[cfg(test)]
mod tests;
