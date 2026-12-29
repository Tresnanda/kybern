//! Agents that put the agents they delegate to into sandboxes: the user's limits, the card that asks for permission,
//! and what a thread shows about the sandboxes its agents work in.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::model::{ProjectId, ThreadId};
use crate::sandbox::SandboxBoxState;

/// The `tool_name` of the card that asks whether an agent may use sandboxes. Its input is a [`SandboxAgentsCardInput`].
/// `AllowOnce` is for the turn that asks, `AllowAlways` for the project from then on. Only the user can answer it.
pub const SANDBOX_AGENTS_TOOL: &str = "kybern_sandbox_agents";
/// Notification with a [`SandboxAgentsSummary`], when what [`SandboxAgentsGetParams`] answers may have changed.
pub const SANDBOX_AGENTS_CHANGED_NOTIFICATION: &str = "sandboxes.agents.changed";

/// What agents may do with sandboxes by themselves (`SandboxSettings.agents`). The daemon enforces it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct SandboxAgentSettings {
    /// Sandboxes made by agents that exist at once, sleeping ones included, over all projects.
    pub max_sandboxes: u32,
    /// The most CPUs a sandbox may have that an agent makes. A size that doesn't say how many it has is refused, unless it
    /// is the service's usual one.
    pub max_cpus: u32,
    /// Agents that work in sandboxes at once for one thread, counting the ones they start themselves. They don't count
    /// towards `OrchestrationSettings.max_active_children`, which protects this computer.
    pub max_children: u32,
}

impl Default for SandboxAgentSettings {
    fn default() -> Self {
        Self { max_sandboxes: 5, max_cpus: 16, max_children: 12 }
    }
}

impl SandboxAgentSettings {
    pub fn is_default(&self) -> bool {
        self == &Self::default()
    }
}

/// The input of a [`SANDBOX_AGENTS_TOOL`] card.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxAgentsCardInput {
    pub project_id: ProjectId,
    pub project_name: String,
    /// Where the agent wants a sandbox. `AllowOnce` is for this service only.
    pub service: String,
    pub service_name: String,
    /// How many sandboxes agents may have at once.
    pub max_sandboxes: u32,
    /// The most CPUs each of them may have.
    pub max_cpus: u32,
}

/// `sandboxes.agents.get`: the sandboxes that the agents below a thread work in.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxAgentsGetParams {
    pub thread_id: ThreadId,
}

/// One line for the thread that delegated: "2 sandboxes, 5 agents, about $0.20 an hour".
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxAgentsSummary {
    pub thread_id: ThreadId,
    /// The ones that exist. Empty: there is nothing to show.
    pub sandboxes: Vec<SandboxAgentsBox>,
    /// Agents that work in them now.
    pub running: u32,
    /// What the awake ones and the ones that start cost, in millionths of `currency` per hour; an estimate from the
    /// service's prices. Absent when one of them has no known price, or they have different currencies.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub price_micros_per_hour: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub currency: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxAgentsBox {
    pub box_id: Uuid,
    pub service: String,
    /// What it is called, here and at the service, as in `ThreadSandbox.name`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// What the agent calls it. Absent for one that a person made.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    /// The service's own id of the size.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<String>,
    pub state: SandboxBoxState,
    /// The threads below the asking one that are in it, finished ones included.
    pub agents: Vec<ThreadId>,
    /// While awake.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub price_micros_per_hour: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub currency: Option<String>,
}

/// `sandboxes.agents.stop`: stop every agent below a thread that works in a sandbox. Their work is saved, and sandboxes
/// that nobody else uses go to sleep. Nothing is deleted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxAgentsStopParams {
    pub thread_id: ThreadId,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxAgentsStopResult {
    /// The agents that were stopped.
    pub stopped: Vec<ThreadId>,
}
