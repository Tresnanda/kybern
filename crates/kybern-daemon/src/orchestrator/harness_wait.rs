//! A send that arrives while its harness updates waits for the update instead of failing (#483).
//!
//! An update holds the write side of its harness's gate ([`HarnessUpdateGuard`]); sends, one-shot jobs and session
//! readers hold the read side. A send that finds the gate taken announces the wait on its thread
//! (`SendWaitingForHarness`, so clients show the message as waiting), waits at most [`HARNESS_UPDATE_WAIT`] without
//! holding any of the thread's locks, and ends it with `SendWaitEnded`. An update that failed, or one that outlasts
//! the bound, fails the send with a problem the client words; the message stays with the client for Retry.

use std::time::Duration;

use anyhow::Result;
use kybern_protocol::rpc::{Problem, ProblemKind};
use kybern_protocol::{EventPayload, MessageId, ProviderKind, ThreadId};
use tokio::sync::{OwnedRwLockReadGuard, OwnedRwLockWriteGuard};

use super::Orchestrator;

/// How long a send waits for its harness to finish updating.
pub(crate) const HARNESS_UPDATE_WAIT: Duration = Duration::from_secs(10 * 60);

/// The problem subject of a send that could not wait out an update; clients word it from the daemon's copy.
pub(crate) const HARNESS_UPDATE_SUBJECT: &str = "harness_update";

/// What a harness's gate guards: how the update that last held it ended.
#[derive(Debug, Default)]
pub struct HarnessGate {
    update_failed: bool,
}

/// The write side of a harness gate, held while that harness updates. Dropping it lets waiting sends go on and
/// wakes the queue worker, whose follow-ups for this harness waited too.
pub struct HarnessUpdateGuard {
    gate: Option<OwnedRwLockWriteGuard<HarnessGate>>,
    orchestrator: Orchestrator,
}

impl HarnessUpdateGuard {
    pub(super) fn new(mut gate: OwnedRwLockWriteGuard<HarnessGate>, orchestrator: Orchestrator) -> Self {
        gate.update_failed = false;
        Self { gate: Some(gate), orchestrator }
    }

    /// Record that the update failed: a send that waited for it fails rather than starting the harness.
    pub fn mark_failed(&mut self) {
        if let Some(gate) = self.gate.as_mut() {
            gate.update_failed = true;
        }
    }
}

impl Drop for HarnessUpdateGuard {
    fn drop(&mut self) {
        // Release first: the woken queue worker must find the gate open.
        drop(self.gate.take());
        self.orchestrator.inner.queue_wakeup.notify_one();
    }
}

/// Why a send that waited for its harness did not go. `problem::typed` reads it.
#[derive(Debug)]
pub(crate) struct HarnessUpdateWait(pub(crate) Problem);

impl std::fmt::Display for HarnessUpdateWait {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0.detail.as_deref().unwrap_or("the harness is updating"))
    }
}

impl std::error::Error for HarnessUpdateWait {}

fn wait_failed(title: String, hint: &str, detail: String) -> anyhow::Error {
    HarnessUpdateWait(Problem::new(ProblemKind::Conflict, detail).with_subject(HARNESS_UPDATE_SUBJECT).with_copy(title, hint)).into()
}

pub(crate) fn still_updating(kind: ProviderKind) -> anyhow::Error {
    let name = kind.display_name();
    wait_failed(
        format!("{name} is still updating"),
        "Try sending again in a few minutes.",
        format!("{name} was still updating after {} minutes.", HARNESS_UPDATE_WAIT.as_secs() / 60),
    )
}

fn update_failed(kind: ProviderKind) -> anyhow::Error {
    let name = kind.display_name();
    wait_failed(
        format!("{name} couldn't update"),
        "Try sending again. If it fails again, check the agent in Settings.",
        format!("The {name} update failed while this message waited for it."),
    )
}

/// Ends a wait announced on a thread, however the send goes on.
struct WaitAnnounced<'a> {
    orchestrator: &'a Orchestrator,
    thread_id: ThreadId,
    message_id: MessageId,
}

impl Drop for WaitAnnounced<'_> {
    fn drop(&mut self) {
        let ended = EventPayload::SendWaitEnded { message_id: self.message_id };
        if let Err(error) = self.orchestrator.emit(self.thread_id, None, ended) {
            tracing::warn!(thread_id = %self.thread_id, %error, "could not record the end of a send's wait for its harness");
        }
    }
}

impl Orchestrator {
    /// The read side of `kind`'s gate when no update holds it.
    pub(super) fn try_harness_gate(&self, kind: ProviderKind) -> Option<OwnedRwLockReadGuard<HarnessGate>> {
        self.inner.harness_gates[&kind].clone().try_read_owned().ok()
    }

    /// Whether an update of `kind` holds its gate now.
    pub(super) fn harness_updating(&self, kind: ProviderKind) -> bool {
        self.inner.harness_gates[&kind].try_read().is_err()
    }

    /// Waits, holding none of the thread's locks, for the update of `kind` that holds its gate. The caller found the
    /// gate taken. The thread shows the message as waiting meanwhile.
    pub(super) async fn wait_for_harness_update(
        &self,
        thread_id: ThreadId,
        message_id: MessageId,
        kind: ProviderKind,
    ) -> Result<OwnedRwLockReadGuard<HarnessGate>> {
        let gate = self.inner.harness_gates[&kind].clone();
        self.emit(thread_id, None, EventPayload::SendWaitingForHarness { message_id, harness: kind })?;
        let _announced = WaitAnnounced { orchestrator: self, thread_id, message_id };
        tracing::info!(%thread_id, %message_id, harness = kind.display_name(), "send waits for the harness update");
        let guard = tokio::time::timeout(HARNESS_UPDATE_WAIT, gate.read_owned()).await.map_err(|_| still_updating(kind))?;
        if guard.update_failed {
            return Err(update_failed(kind));
        }
        Ok(guard)
    }
}
