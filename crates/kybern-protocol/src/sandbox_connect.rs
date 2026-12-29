//! Connecting a sandbox service in the browser (`sandboxes.connect.*`): the person approves Kybern on the service's own
//! page, and there is no key to copy. Services that offer it say so in [`crate::SandboxServiceInfo::connects_in_browser`].
//!
//! The daemon asks, waits and keeps the key. A client only learns which page to open, the code to compare and how far it
//! is.

use chrono::{DateTime, Utc};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::Scope;
use crate::login_broker::SecretsPushMachine;
use crate::methods::Method;
use crate::rpc::Problem;
use crate::sandbox_services::SandboxServiceInfo;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SandboxConnectPhase {
    Starting,
    /// `page` is ready to open.
    Waiting,
    /// It was approved, and the account is being checked.
    Checking,
    /// `connected` says whose account it is.
    Connected,
    /// `problem` says why. What was connected before still is.
    Failed,
    Canceled,
}

/// One connection while it is made, and for a few minutes after.
#[derive(Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxConnectFlow {
    pub id: String,
    pub service: String,
    pub phase: SandboxConnectPhase,
    /// Where the person approves, in a browser on any computer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page: Option<String>,
    /// The page shows the same code, so the person knows that they approve this request and no other.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    /// The request can be approved until then.
    pub expires_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub problem: Option<Problem>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connected: Option<SandboxServiceInfo>,
    /// The person's other machines and whether the key, sealed for each, arrived there.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub machines: Vec<SecretsPushMachine>,
}

/// The page and its code belong on the person's screen only, so they stay out of `Debug`.
impl std::fmt::Debug for SandboxConnectFlow {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SandboxConnectFlow")
            .field("id", &self.id)
            .field("service", &self.service)
            .field("phase", &self.phase)
            .field("problem", &self.problem)
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxConnectStartParams {
    pub service: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxConnectFlowParams {
    pub id: String,
}

macro_rules! connect_method {
    ($ty:ident, $name:literal, $params:ty) => {
        pub struct $ty;
        impl Method for $ty {
            const NAME: &'static str = $name;
            // They end in a stored key, as `sandboxes.services.connect` does.
            const SCOPE: Option<Scope> = Some(Scope::AccessWrite);
            type Params = $params;
            type Result = SandboxConnectFlow;
        }
    };
}

// Start one, or join the one that already waits for this service.
connect_method!(SandboxConnectStart, "sandboxes.connect.start", SandboxConnectStartParams);
connect_method!(SandboxConnectGet, "sandboxes.connect.get", SandboxConnectFlowParams);
connect_method!(SandboxConnectCancel, "sandboxes.connect.cancel", SandboxConnectFlowParams);

/// A [`SandboxConnectFlow`] moved on. Sent to clients that may start one.
pub const SANDBOX_CONNECT_CHANGED_NOTIFICATION: &str = "sandboxes.connect.changed";
