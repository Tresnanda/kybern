//! Kybern Connect: sign in once with GitHub and reach your computers from anywhere (`docs/design/connect.md`, "RPC").

use chrono::{DateTime, Utc};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::{MachineId, Problem};

/// Carries the whole [`ConnectStatus`] to clients that may read the network.
pub const CONNECT_CHANGED_NOTIFICATION: &str = "connect.changed";
/// `Problem::subject` of every problem with Kybern Connect.
pub const CONNECT_SUBJECT: &str = "connect";

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ConnectState {
    /// Not allowed on this machine.
    Off,
    #[default]
    SignedOut,
    SigningIn,
    Connecting,
    Online,
    /// The service ended the connection and it isn't dialed again by itself for now; `problem` says why.
    Stopped,
}

/// What is on an account.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ConnectKind {
    Machine,
    Device,
}

/// The GitHub user that signed in.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ConnectAccount {
    /// GitHub's numeric id.
    pub id: String,
    pub login: String,
}

/// A sign-in that waits for the browser, on this computer or any other.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ConnectSignIn {
    pub url: String,
    /// `XXXX-XXXX`; the page shows the same.
    pub code: String,
    pub expires_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ConnectMachine {
    pub id: MachineId,
    pub name: String,
    pub os: String,
    pub online: bool,
    pub last_active_at: DateTime<Utc>,
    pub this_machine: bool,
    /// It is a member of this machine's network too.
    pub member: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ConnectDevice {
    pub id: String,
    pub name: String,
    pub os: String,
    pub last_active_at: DateTime<Utc>,
    pub added_at: DateTime<Utc>,
}

/// A device that waits until someone allows it (`connect.decide`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ConnectWaiting {
    pub device_id: String,
    pub name: String,
    pub os: String,
    /// Four digits; the device shows the same.
    pub code: String,
    pub asked_at: DateTime<Utc>,
}

/// Something that signed in since a client last said it showed it (`connect.set` `seen`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ConnectJoined {
    pub kind: ConnectKind,
    pub id: String,
    pub name: String,
    pub at: DateTime<Utc>,
}

/// `connect.status`, and the params of `connect.changed`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ConnectStatus {
    pub state: ConnectState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<ConnectAccount>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sign_in: Option<ConnectSignIn>,
    pub machines: Vec<ConnectMachine>,
    pub devices: Vec<ConnectDevice>,
    pub waiting: Vec<ConnectWaiting>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub joined: Vec<ConnectJoined>,
    /// New devices wait until someone allows them. One setting for every machine of the network.
    pub require_approval: bool,
    /// Connect may be used on this machine.
    pub allowed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub problem: Option<Problem>,
}

/// `connect.invite`: a link for a QR code. It works once.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ConnectInviteResult {
    pub url: String,
    pub expires_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ConnectRemoveParams {
    pub kind: ConnectKind,
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ConnectDecideParams {
    pub device_id: String,
    pub allow: bool,
    /// The code the person compared. When another device waits under this id by now, nothing is decided.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ConnectSetParams {
    /// For every machine of the network.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub require_approval: Option<bool>,
    /// For this machine alone.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed: Option<bool>,
    /// Ids of `ConnectStatus::joined` that a client showed: no client is told about them again.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub seen: Vec<String>,
    /// Connect to the service again now, also after it said to stop.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub try_again: bool,
}

/// `peer.connect.offer`: a member that signed in offers its account to one that hasn't.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PeerConnectOfferParams {
    /// JSON `{"invite","service"}`, sealed to the receiving machine's key; standard base64.
    pub sealed: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ConnectOfferOutcome {
    Joined,
    /// It is signed in already, or somebody is signing in on it right now.
    SignedIn,
    /// It left on purpose, or was removed from its account.
    Left,
    /// Connect isn't allowed there.
    NotAllowed,
    /// The service didn't take it.
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PeerConnectOfferResult {
    pub outcome: ConnectOfferOutcome,
}

/// Kybern Connect on this machine. Changed through `connect.set` only.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct ConnectSettings {
    /// Connect may be used on this machine.
    pub allowed: bool,
    /// New devices wait until someone allows them. Follows the network's own register.
    pub require_approval: bool,
}

impl Default for ConnectSettings {
    fn default() -> Self {
        Self { allowed: true, require_approval: false }
    }
}
