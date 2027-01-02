//! What a client hears when it follows only some threads (`events.subscribe` with `follow`, and `events.follow`): every
//! event of those, and of all others what a list shows. Kybern Connect counts messages, and an agent at work writes
//! several a second, so a phone follows the thread on its screen.

use std::collections::{HashMap, HashSet};
use std::time::Duration;

use kybern_protocol::*;

/// How long a change that can wait is kept, so that several travel together. It leaves sooner with whatever can't wait.
pub const HOLD: Duration = Duration::from_secs(2);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Delivery {
    No,
    /// It changes a list, and nobody waits for it.
    Soon,
    Now,
}

#[derive(Debug, Clone, Default)]
pub struct Follow {
    threads: HashSet<ThreadId>,
    held: Vec<ThreadEvent>,
    /// The running tasks, as lists count them.
    tasks: HashMap<String, Counted>,
}

/// What a list shows of a task. Its progress, which changes with every step an agent takes, is not part of it.
type Counted = (RuntimeTaskKind, RuntimeTaskStatus, bool, bool);

/// Running tasks remembered. Past it an update is sent though it may change nothing.
const MAX_TASKS: usize = 1024;

impl Follow {
    pub fn new(threads: Vec<ThreadId>) -> Self {
        Self { threads: threads.into_iter().collect(), ..Default::default() }
    }

    pub fn set(&mut self, threads: Vec<ThreadId>) {
        self.threads = threads.into_iter().collect();
    }

    pub fn delivery(&mut self, event: &ThreadEvent) -> Delivery {
        let counts_differently = self.count_task(&event.payload);
        if self.threads.contains(&event.thread_id) {
            return Delivery::Now;
        }
        if counts_differently { shown_in_lists(&event.payload) } else { Delivery::No }
    }

    /// False only for an update of a task that leaves every list as it was.
    fn count_task(&mut self, payload: &EventPayload) -> bool {
        match payload {
            EventPayload::RuntimeTaskStarted { task } | EventPayload::RuntimeTaskUpdated { task } => {
                let counted = (task.kind, task.status, task.backgrounded, task.left_running);
                if self.tasks.len() >= MAX_TASKS && !self.tasks.contains_key(&task.id) {
                    return true;
                }
                self.tasks.insert(task.id.clone(), counted) != Some(counted)
            }
            EventPayload::RuntimeTaskCompleted { task } => {
                self.tasks.remove(&task.id);
                true
            }
            _ => true,
        }
    }

    /// Keep an event until [`Follow::take`]. Answers whether it is the first one, which starts the wait.
    pub fn hold(&mut self, event: &ThreadEvent) -> bool {
        // Both carry the whole row or task: an older one says nothing the newer one doesn't.
        self.held.retain(|old| match (&old.payload, &event.payload) {
            (EventPayload::ThreadUpdated { thread: old }, EventPayload::ThreadUpdated { thread: new }) => old.id != new.id,
            (EventPayload::RuntimeTaskUpdated { task: old }, EventPayload::RuntimeTaskUpdated { task: new }) => old.id != new.id,
            _ => true,
        });
        self.held.push(event.clone());
        self.held.len() == 1
    }

    /// What was kept, oldest first. It goes out before any newer event, so that a client's cursor never passes one.
    pub fn take(&mut self) -> Vec<ThreadEvent> {
        std::mem::take(&mut self.held)
    }
}

/// Whether a list, a badge or a notice shows this for a thread that isn't open. Without a catch-all: whoever adds an event
/// decides it here.
fn shown_in_lists(payload: &EventPayload) -> Delivery {
    use EventPayload as E;
    match payload {
        E::ThreadCreated { .. }
        | E::ThreadArchived
        | E::MessageQueued { .. }
        | E::MessageRemoved { .. }
        | E::MessageQueueUpdated { .. }
        | E::TurnStarted { .. }
        | E::TurnResumed
        | E::TurnCompleted { .. }
        | E::TurnFailed { .. }
        // Says that the turn is Kybern's own, which leaves no mark on the thread.
        | E::IdleCompactionStarted { .. }
        // Each of these waits for a person, or no longer does.
        | E::UserInputRequested { .. }
        | E::ApprovalRequested { .. }
        | E::ApprovalResolved { .. }
        | E::AsyncQuestionsRequested { .. }
        | E::AsyncQuestionsAnswered { .. }
        | E::BrowserOpenRequested { .. }
        | E::BrowserOpenResolved { .. }
        | E::McpSignInRequested { .. }
        | E::McpSignInResolved { .. }
        | E::ThreadMessageHeld { .. }
        | E::ThreadMessageResolved { .. }
        | E::WorkspaceReverted { .. } => Delivery::Now,

        E::ThreadUpdated { .. }
        | E::RuntimeTaskStarted { .. }
        | E::RuntimeTaskUpdated { .. }
        | E::RuntimeTaskCompleted { .. }
        | E::AccountWait { .. }
        | E::AccountWaitEnded { .. }
        | E::PullRequestLinked { .. } => Delivery::Soon,

        E::WorktreeCleaned { .. }
        | E::WorktreeRestored { .. }
        | E::SessionImported { .. }
        | E::SubagentMessageUpdated { .. }
        | E::MessageSteered { .. }
        | E::SendWaitingForHarness { .. }
        | E::SendWaitEnded { .. }
        | E::ThreadNotesUpdated { .. }
        | E::ThreadMessageUpdated { .. }
        | E::ProviderSessionBound { .. }
        | E::ProviderSessionReleased { .. }
        | E::AssistantTextDelta { .. }
        | E::ImageReceived { .. }
        | E::AssistantThinkingDelta { .. }
        | E::AssistantThinkingCompleted { .. }
        | E::AssistantMessageCompleted { .. }
        | E::AssistantMessageBlocksRecovered { .. }
        | E::HtmlPublished { .. }
        | E::VisualAnswered { .. }
        | E::McpAppAttached { .. }
        | E::ToolCallStarted { .. }
        | E::ToolCallOutputDelta { .. }
        | E::ToolCallCompleted { .. }
        | E::ApprovalAutoAllowed { .. }
        | E::ProviderCommandsUpdated { .. }
        | E::SessionTransitioned { .. }
        | E::SessionCleared { .. }
        | E::TurnSettingsChanged { .. }
        | E::AccountSwitched { .. }
        | E::ProviderUsageUpdated { .. }
        | E::ProviderNotice { .. }
        | E::CheckpointUpdated { .. }
        | E::OutsideRepoChanged { .. }
        | E::ContextRotationStarted { .. }
        | E::ContextRotated { .. }
        | E::HandoffEdited { .. }
        | E::HistoryImported { .. } => Delivery::No,
    }
}
