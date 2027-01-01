//! The sandbox services a person connected with an API key (`sandboxes.services.*`). A key only ever goes in.

use chrono::{DateTime, Utc};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::login_broker::SecretsPushMachine;
use crate::model::ThreadId;
use crate::rpc::Problem;
use crate::sandbox_systems::SandboxSystemInfo;

/// A service Kybern can rent boxes from, and the account connected at it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxServiceInfo {
    /// Stable id, such as `boat` or `instabox`.
    pub id: String,
    /// The service's own spelling of its name.
    pub name: String,
    /// This machine has a key for it: typed here, or shared by another machine of the same person.
    pub connected: bool,
    /// The person can connect it by approving Kybern in the browser (`sandboxes.connect.start`), without a key to copy.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub connects_in_browser: bool,
    /// Whose key it is. Absent until a check reached the service.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<SandboxAccount>,
    /// Why the last check failed, or that sandboxes are left there which can't be reached with the key that is here now:
    /// they can cost money, and Kybern still knows them when that account is connected again.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub problem: Option<Problem>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checked_at: Option<DateTime<Utc>>,
    /// The threads that have a box there now.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub threads: Vec<ThreadId>,
    /// Boxes set up ahead for a project, which no thread uses yet.
    #[serde(default)]
    pub prepared: u32,
    /// Its own agent sign-ins come with the account's other variables and logins, the one for GitHub among them. They aren't
    /// used where the GitHub login is turned off (`sandbox.github.set`). Only said while connected.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub sign_ins_bring_others: bool,
    /// How a new sandbox starts there. Absent: not connected, or it isn't known yet whether the service has agent sign-ins.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start: Option<SandboxStart>,
    /// What a new sandbox can run there, the standard system first. Empty where there is nothing to choose. Needs
    /// `sandbox.systems.v1`.
    #[serde(default, skip_serializing_if = "Vec::is_empty", deserialize_with = "crate::sandbox_systems::known_systems")]
    pub systems: Vec<SandboxSystemInfo>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SandboxStart {
    /// As a copy of the project's prepared sandbox, once there is one.
    Fast,
    /// From nothing: the project is copied and its setup steps run each time. A copy never has the service's own agent
    /// sign-ins, or the service can't copy.
    Slow,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxAccount {
    /// What a person knows the account by: an email address or a workspace name.
    pub label: String,
    /// The plan and how many boxes it allows, for display.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxServicesListParams {
    /// Ask every connected service whether its key still works, instead of answering with the last check.
    #[serde(default)]
    pub check: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxServicesListResult {
    pub services: Vec<SandboxServiceInfo>,
}

/// Check a key and keep it in place of the service's earlier one. A key that fails the check is not kept, and the
/// earlier one stays.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxServiceConnectParams {
    pub service: String,
    pub api_key: String,
}

impl std::fmt::Debug for SandboxServiceConnectParams {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SandboxServiceConnectParams").field("service", &self.service).finish_non_exhaustive()
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxServiceConnectResult {
    pub service: SandboxServiceInfo,
    /// The person's other machines and whether the key, sealed for each, arrived there.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub machines: Vec<SecretsPushMachine>,
}

/// Forget a service's key on this machine. The person's other machines keep theirs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxServiceDisconnectParams {
    pub service: String,
    /// Go on although boxes are left there that Kybern can then no longer wake or delete.
    #[serde(default)]
    pub leave_boxes: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxServiceDisconnectResult {
    /// False: boxes are left there, so nothing was changed. Ask the person, then call again with `leave_boxes`.
    pub disconnected: bool,
    /// The threads that have a box there.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub threads: Vec<ThreadId>,
    /// Boxes set up ahead for a project, which no thread uses yet.
    #[serde(default)]
    pub prepared: u32,
}
