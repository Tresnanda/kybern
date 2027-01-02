//! Kybern Connect: this machine reached from anywhere through a service that forwards bytes it cannot read. The contract
//! is `docs/design/connect.md`; this is the daemon's encrypted channel, both ends of it.
//!
//! ```text
//! a phone, another daemon ── room (service) ── link ── host ── this daemon's own listener     (this machine answers)
//! a local client ── /relay/{machine_id}/… ── dial ── room (service) ── another machine        (this machine asks)
//! ```
//!
//! * [`noise`] is the handshake and the keys, [`frames`] what the decrypted bytes mean, [`channel`] the streams on them,
//!   their flow control and the rule for when a message is sent. None of them knows a socket, so tests run them on a
//!   paused clock.
//! * [`link`] is the host's one socket to the service, [`host`] what it does with a peer's streams, [`dial`] this daemon
//!   as a peer.
//! * Who may come in is not decided by the channel but by [`Accounts`], which is the account side: [`account`] is who is
//!   signed in, who gets in, removal, offers to network members and the `connect.*` methods, [`sign_in`] the way from a
//!   browser to an account, [`api`] the signed calls to the service, and [`directory`] what the service says is on the
//!   account and what of it this machine believes.

pub mod account;
#[cfg(test)]
mod account_tests;
pub mod api;
pub mod channel;
pub mod dial;
pub mod directory;
#[cfg(test)]
mod fake_service;
#[cfg(test)]
mod fixtures;
pub mod frames;
pub mod host;
pub mod link;
pub mod noise;
#[cfg(test)]
mod service_tests;
pub mod sign_in;
#[cfg(test)]
mod testing;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod together_tests;

use std::sync::{Arc, Mutex};

use tokio::sync::Notify;

pub use link::{Link, start};

const TARGET: &str = "kybern::connect";

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PeerKind {
    Device,
    Machine,
}

impl From<PeerKind> for kybern_protocol::ConnectKind {
    fn from(kind: PeerKind) -> Self {
        match kind {
            PeerKind::Device => Self::Device,
            PeerKind::Machine => Self::Machine,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct PeerId {
    pub kind: PeerKind,
    pub id: String,
}

/// Where a socket to the service is opened, and with what.
pub struct Ticket {
    pub url: String,
    pub ticket: String,
    pub directory: Option<serde_json::Value>,
}

pub struct HostKey {
    pub connect_key: [u8; 32],
}

/// Whether a peer may use this machine.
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

/// What the channel needs to know from the account: keys, tickets, and who gets in.
#[async_trait::async_trait]
pub trait Accounts: Send + Sync + 'static {
    /// This machine's Connect private key, `None` when signed out.
    fn own_key(&self) -> Option<[u8; 32]>;
    fn machine_id(&self) -> String;
    async fn link_ticket(&self) -> Result<Ticket, ConnectError>;
    async fn host_ticket(&self, machine_id: &str) -> Result<Ticket, ConnectError>;
    /// A directory from the link. Returns when it is applied, before any `open` is handled.
    async fn directory(&self, directory: serde_json::Value);
    /// A peer's key, from the directory.
    fn peer_key(&self, peer: &PeerId) -> Option<[u8; 32]>;
    /// Another machine's key, its certificate checked and its signing key pinned.
    fn host_key(&self, machine_id: &str) -> Result<HostKey, ConnectError>;
    async fn admit(&self, peer: &PeerId, label: &str, invite: Option<&str>) -> Admission;
    /// Waits until someone decides: `Token` or `Refused`.
    async fn wait_admission(&self, peer: &PeerId) -> Admission;
    fn link_state(&self, state: LinkState);
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinkState {
    Off,
    Connecting,
    Online,
    /// The service said to stop: a close code of the contract.
    Stopped {
        code: u16,
    },
}

/// Why Connect could not do something: the service's error code, or `offline`.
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

/// The close codes of the contract that this side acts on or sends.
pub mod close {
    /// Said to a peer: the host was removed from the account.
    pub const HOST_REMOVED: u16 = 1001;
    pub const REPLACED: u16 = 4001;
    pub const REMOVED: u16 = 4003;
    pub const PERSON_LIMIT: u16 = 4004;
    pub const SERVICE_LIMIT: u16 = 4005;
    pub const RELAY_OFF: u16 = 4006;
    pub const BAD_MESSAGE: u16 = 4007;
    pub const TOO_MANY_PEERS: u16 = 4008;
}

/// Where the rest of the daemon finds Connect once it runs: the relay and the client grant ask for the dialer, the wake
/// watch says when the network may be back.
#[derive(Default)]
pub struct Hook(Mutex<Option<Running>>);

struct Running {
    dialer: Arc<dial::Dialer>,
    woke: Arc<Notify>,
}

impl Hook {
    fn set(&self, dialer: Arc<dial::Dialer>, woke: Arc<Notify>) {
        *self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(Running { dialer, woke });
    }

    /// The daemon stops. What runs here holds the daemon's state, and that holds this.
    fn clear(&self) {
        *self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
    }

    /// The dialer, when `machine_id` can be asked for through it: it is another machine of the account.
    pub fn route_to(&self, machine_id: &str) -> Option<Arc<dial::Dialer>> {
        let running = self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        running.as_ref().map(|running| running.dialer.clone()).filter(|dialer| dialer.reaches(machine_id))
    }

    /// The machine woke up or its network changed: whatever waits to reconnect does it now.
    pub fn woke(&self) {
        if let Some(running) = &*self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) {
            running.woke.notify_waiters();
            running.dialer.woke();
        }
    }
}
