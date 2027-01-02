//! Kybern Connect (`docs/design/connect.md`): sign in once with GitHub and reach your computers from anywhere.
//!
//! * [`account`]: who is signed in, who gets in, removal, offers to network members, and the `connect.*` methods.
//! * [`api`]: signed calls to the service.
//! * [`directory`]: what the service says is on the account, and what of it this machine believes.
//!
//! [`Accounts`] is the seam to the encrypted channel: the link and the dialer ask it for tickets, keys and admission.

// The link and the dialer (`link`, `dial`) are what uses most of this.
#![allow(dead_code)]

pub mod account;
pub mod api;
pub mod directory;

#[cfg(test)]
mod account_tests;
#[cfg(test)]
mod fake_service;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PeerKind {
    Device,
    Machine,
}

/// The side that dials.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct PeerId {
    pub kind: PeerKind,
    pub id: String,
}

pub struct Ticket {
    pub url: String,
    pub ticket: String,
    pub directory: Option<serde_json::Value>,
}

pub struct HostKey {
    pub connect_key: [u8; 32],
}

pub enum Admission {
    Token(SessionToken),
    Waiting { code: String },
    Refused,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct SessionToken {
    pub token: String,
    pub scopes: Vec<kybern_protocol::Scope>,
    pub machine_id: String,
}

/// The service's error code, `offline` when it couldn't be reached, or `machine_key_changed`.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{code}")]
pub struct ConnectError {
    pub code: String,
}

impl ConnectError {
    pub fn new(code: impl Into<String>) -> Self {
        Self { code: code.into() }
    }

    pub fn offline() -> Self {
        Self::new("offline")
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinkState {
    Off,
    Connecting,
    Online,
    Stopped { code: u16 },
}

#[async_trait::async_trait]
pub trait Accounts: Send + Sync + 'static {
    /// This machine's Connect private key, `None` when signed out.
    fn own_key(&self) -> Option<[u8; 32]>;
    fn machine_id(&self) -> String;
    async fn link_ticket(&self) -> Result<Ticket, ConnectError>;
    async fn host_ticket(&self, machine_id: &str) -> Result<Ticket, ConnectError>;
    /// From the link; returns when applied, before any `open` is handled.
    async fn directory(&self, directory: serde_json::Value);
    /// From the directory.
    fn peer_key(&self, peer: &PeerId) -> Option<[u8; 32]>;
    /// Verified cert and pin.
    fn host_key(&self, machine_id: &str) -> Result<HostKey, ConnectError>;
    async fn admit(&self, peer: &PeerId, label: &str, invite: Option<&str>) -> Admission;
    /// `Token` or `Refused`.
    async fn wait_admission(&self, peer: &PeerId) -> Admission;
    fn link_state(&self, state: LinkState);
}
