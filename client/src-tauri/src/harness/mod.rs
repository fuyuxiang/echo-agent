//! Desktop host integration for the in-process Agent Runtime.

pub(crate) mod agent_config;
pub(crate) mod agent_runtime;
pub(crate) mod bridge;
pub(crate) mod commands;
pub(crate) mod permission_config;
pub(crate) mod policy;
mod recovery;
pub(crate) use recovery::validate_goal_attachments;
pub(crate) mod session_creation;
pub(crate) mod skills;
pub(crate) mod state;
