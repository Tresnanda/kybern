//! Sandboxes that are made before a thread needs them (`sandboxes.create`), and what a sandbox is called.

use chrono::{DateTime, Utc};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::{Problem, ProjectId, SandboxBoxState, SandboxProgress, SandboxStep, SandboxSystem};

/// Sent with a [`SandboxAhead`] whenever one changes.
pub const SANDBOX_AHEAD_CHANGED_NOTIFICATION: &str = "sandboxes.ahead.changed";

/// How far a sandbox made ahead of time is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SandboxAheadStage {
    /// It is made and filled; [`SandboxAhead::step`] says with what.
    Making,
    /// The project and what its setup installs are in it. It sleeps until a thread needs it.
    Ready,
    /// [`SandboxAhead::problem`] says why. `sandboxes.retry` goes on where it stopped; `sandboxes.delete` gives it up.
    Failed,
    /// It doesn't exist any more. Only in the notification.
    Deleted,
}

/// A sandbox made with `sandboxes.create`, for as long as it exists. New threads of its project join it by default.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxAhead {
    pub box_id: Uuid,
    pub project_id: ProjectId,
    /// The sandbox service's id.
    pub service: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<String>,
    /// What it runs, when that isn't the standard system.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "crate::sandbox_systems::known_system")]
    pub system: Option<SandboxSystem>,
    /// What the service last said about the box.
    pub state: SandboxBoxState,
    pub stage: SandboxAheadStage,
    /// While it is made.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step: Option<SandboxStep>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub progress: Option<SandboxProgress>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub problem: Option<Problem>,
    /// When it came to this stage.
    pub since: DateTime<Utc>,
    /// It is on its way out: no thread joins it any more.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub deleting: bool,
    /// How many threads are in it now. With some it is deleted like any other sandbox (`sandbox.delete`).
    #[serde(default)]
    pub threads: u32,
}

/// `sandboxes.create`: answers as soon as nothing speaks against it; the notification tells of the rest. It is refused
/// at the monthly limit, and while nobody decided about the project's env files at the service
/// (`sandboxes.project.get` → `env_files_decided`; `sandboxes.project.update` decides).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxesCreateParams {
    pub project_id: ProjectId,
    /// The sandbox service's id.
    pub service: String,
    /// An id from `sandboxes.sizes`. Absent: the usual size.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<String>,
    /// One of `SandboxServiceInfo.systems`. Absent: the standard system. Needs `sandbox.systems.v1`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub system: Option<SandboxSystem>,
    /// Absent: the project's name and a number.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

/// `sandboxes.ahead`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxesAheadParams {
    /// Only this project's.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<ProjectId>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxesAheadResult {
    /// The one a new thread joins first.
    pub sandboxes: Vec<SandboxAhead>,
}

/// `sandboxes.retry` and `sandboxes.delete`: a sandbox made with `sandboxes.create`. One that has threads is deleted from
/// a thread (`sandbox.delete`), which says whose work is in it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxBoxParams {
    pub box_id: Uuid,
}

/// `sandboxes.rename`: any sandbox. The name stays, whatever the service calls it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxesRenameParams {
    pub box_id: Uuid,
    /// One line, at most 80 characters.
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxesRenameResult {
    /// As it is shown from now on.
    pub name: String,
}
