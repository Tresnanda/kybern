//! The sandboxes themselves, for the Sandboxes page: `sandboxes.list` and `sandboxes.prepared.delete`.

use chrono::{DateTime, Utc};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::{Problem, ProjectId, ProviderKind, SandboxScreen, SandboxSpend, SandboxSystem, ThreadId};

/// Notification without content: `sandboxes.list` answers something else now.
pub const SANDBOXES_CHANGED_NOTIFICATION: &str = "sandboxes.changed";

/// `sandboxes.list`: this machine's own sandboxes, and what each cost this month. A client asks every machine it reaches.
/// Needs `sandboxes.list.v1`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct SandboxesListParams {
    /// IANA name of the time zone in which the month begins. Absent: the limit's, or this machine's.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub time_zone: Option<String>,
}

/// The newest first, those that new ones are copied from last.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxesListResult {
    pub sandboxes: Vec<SandboxListItem>,
}

/// What a sandbox does, all its threads together.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SandboxListState {
    /// One of its threads waits for the user.
    Waiting,
    Working,
    /// Awake, with nothing to do.
    On,
    Starting,
    Asleep,
    /// It couldn't start or come back.
    Failed,
    /// Its work is being saved before it is deleted.
    Deleting,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxListItem {
    /// Kybern's own id of it (`ThreadSandbox.box_id`).
    pub box_id: Uuid,
    /// What it is called, here and at the service. Absent for one that never got a name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub service: String,
    pub project_id: ProjectId,
    /// Absent when the project was removed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_name: Option<String>,
    /// New sandboxes are copies of it. No thread runs in it; `sandboxes.prepared.delete` deletes it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub prepared: bool,
    /// Made with `sandboxes.create`, and no thread is in it: `sandboxes.delete` deletes it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub ahead: bool,
    /// Why one that was made ahead failed. `sandboxes.retry` goes on where it stopped.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub problem: Option<Problem>,
    pub state: SandboxListState,
    /// What it runs, when that isn't the standard system.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "crate::sandbox_systems::known_system")]
    pub system: Option<SandboxSystem>,
    /// It has a screen that `sandbox.screen.open` shows, for any thread in it. Absent: it has none, or nothing ran there yet.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "crate::sandbox::known_screen")]
    pub screen: Option<SandboxScreen>,
    /// Absent while the service hasn't said what its sizes have.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cpus: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory_mb: Option<u32>,
    /// Who uses it, by the thread the user started. The one that joined first comes first.
    #[serde(default)]
    pub used_by: Vec<SandboxUse>,
    /// This month, in the caller's time zone.
    pub cost: SandboxSpend,
    /// While it is awake, in millionths of `currency`. Absent: unknown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub price_micros_per_hour: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub currency: Option<String>,
    pub created_at: DateTime<Utc>,
}

/// A thread of the user's and what works in the sandbox for it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxUse {
    pub thread_id: ThreadId,
    pub title: String,
    /// The harness of this thread. Its agents can have others.
    pub provider: ProviderKind,
    /// The thread itself runs there. Otherwise only its agents do.
    pub inside: bool,
    /// Its agents there, and theirs.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub agents: Vec<ThreadId>,
}

/// `sandboxes.prepared.delete`: delete a sandbox that new ones are copied from. The next new sandbox of its project makes
/// another one. Answers once it is gone, and does nothing for one that is gone already.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxesPreparedDeleteParams {
    pub box_id: Uuid,
}
