//! One set of sandbox settings for a person: what the user's machines tell each other (`peer.sandboxes.sync`), so that
//! the limits, the switches, a project's decisions and what a month costs are the same from every one of them.

use chrono::{DateTime, Utc};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::{OpEnvelope, SandboxBoxCost, SandboxDayCost, SandboxMoney};

/// `peer.sandboxes.sync`: hand over the signed setting registers the other machine doesn't have, and hear its own.
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct PeerSandboxesSyncParams {
    /// IANA name of the time zone the caller counts its month and its days in.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub time_zone: Option<String>,
    /// The registers the caller has.
    pub ids: Vec<String>,
    pub fields: Vec<OpEnvelope>,
    /// Only ask what the machine's own sandboxes cost between two moments.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub between: Option<(DateTime<Utc>, DateTime<Utc>)>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct PeerSandboxesSyncResult {
    /// Every register this machine has now.
    pub ids: Vec<String>,
    /// The ones the caller doesn't have.
    pub fields: Vec<OpEnvelope>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub report: Option<SandboxMachineReport>,
    /// The answer to `between`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub between: Option<Vec<SandboxBoxReport>>,
}

/// What a machine's own sandboxes cost this month, and which ones it has.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxMachineReport {
    pub at: DateTime<Utc>,
    pub month_start: DateTime<Utc>,
    /// The ones that ran this month, and the ones that exist.
    #[serde(default)]
    pub boxes: Vec<SandboxBoxReport>,
    /// What its new sandboxes are counted for beyond that (`SandboxLimitStatus.held_micros`), by currency.
    #[serde(default)]
    pub held: Vec<SandboxMoney>,
    /// The services it has a key for.
    #[serde(default)]
    pub connected: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxBoxReport {
    /// In the time that was asked about.
    pub cost: SandboxBoxCost,
    /// The same by day, in the caller's time zone.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub days: Vec<SandboxDayCost>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_name: Option<String>,
    /// The project's repository (`RepoIdentity::key`), which finds the same project on another machine.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    /// What it is called at the service.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// The service's own id, while it exists there.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service_box_id: Option<String>,
    /// An agent had it made, and it exists: it counts towards `SandboxAgentSettings.max_sandboxes`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub by_agent: bool,
}
