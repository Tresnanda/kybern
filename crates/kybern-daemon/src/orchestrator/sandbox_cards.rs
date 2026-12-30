//! Questions this machine itself asks in a sandbox thread: which env files may go to the service, whether the setup steps
//! an agent worked out may run, and whether a sandbox may be created at the monthly limit. They belong to no session, so
//! they are kept in the store and outlive a restart. What an answer means is decided in `crate::sandbox::project`.

use anyhow::Result;

use super::*;

/// Whether the card is this machine's own. A box can't open one with such a name (`sandbox::home_copy`).
pub(crate) fn is_ours(tool_name: &str) -> bool {
    matches!(tool_name, SANDBOX_ENV_TOOL | SANDBOX_SETUP_TOOL | SANDBOX_LIMIT_TOOL)
}

impl Orchestrator {
    /// The open cards of this kind, of one project.
    pub(crate) fn sandbox_cards(&self, tool: &str, project: ProjectId) -> Result<Vec<ApprovalRequest>> {
        let of_project = |card: &ApprovalRequest| card.input["project_id"].as_str().and_then(|id| id.parse().ok()) == Some(project);
        Ok(self.inner.store.approvals_pending(None)?.into_iter().filter(|card| card.tool_name == tool && of_project(card)).collect())
    }

    pub(crate) fn sandbox_card_open(&self, thread_id: ThreadId, tool: &str, input: serde_json::Value, summary: &str) -> Result<()> {
        let approval = ApprovalRequest {
            id: Uuid::now_v7(),
            thread_id,
            turn_id: Uuid::nil(),
            tool_call_id: None,
            tool_name: tool.into(),
            input,
            summary: summary.into(),
            suggestions: Vec::new(),
            created_at: Utc::now(),
            questions: Vec::new(),
        };
        self.inner.store.approval_insert(&approval)?;
        self.emit(thread_id, None, EventPayload::ApprovalRequested { approval }).map(drop)
    }

    /// Close a card with `decision`, the user's or this machine's own.
    pub(crate) fn sandbox_card_close(&self, card: &ApprovalRequest, decision: ApprovalDecision) -> Result<()> {
        self.inner.store.approval_resolve(card.id, &decision)?;
        let resolved = EventPayload::ApprovalResolved { approval_id: card.id, decision, answered_by: None };
        self.emit(card.thread_id, None, resolved)?;
        self.sandbox_waits_for_answer(card.thread_id, false)
    }

    /// Show that the thread's message waits for an answer, or that it doesn't any more.
    pub(crate) fn sandbox_waits_for_answer(&self, thread_id: ThreadId, waits: bool) -> Result<()> {
        let (from, to) = match waits {
            true => (ThreadStatus::Idle, ThreadStatus::AwaitingApproval),
            false => (ThreadStatus::AwaitingApproval, ThreadStatus::Idle),
        };
        self.update_sandbox(thread_id, |thread| {
            let changed = thread.status == from;
            if changed {
                thread.status = to;
            }
            changed
        })
        .map(drop)
    }

    /// The user answered one.
    pub(super) fn sandbox_card_answered(
        &self,
        card: &ApprovalRequest,
        decision: ApprovalDecision,
        answered_by: Option<RequestAnswerer>,
    ) -> Result<()> {
        anyhow::ensure!(answered_by.is_none(), "only the user can answer this");
        card.validate_decision(&decision).map_err(|message| anyhow!(message))?;
        crate::sandbox::project::answered(self, card, decision)
    }

    /// The cards of a thread that was archived or left its sandbox: a project's question moves to another thread that waits
    /// for it; one nobody else waits for is dropped, and the next sandbox asks again.
    pub(super) fn sandbox_cards_drop(&self, thread_id: ThreadId, why: &str) -> Result<()> {
        for card in self.inner.store.approvals_pending(Some(thread_id))?.iter().filter(|card| is_ours(&card.tool_name)) {
            if let Some(to) = crate::sandbox::project::moves_to(self, card, thread_id)? {
                self.sandbox_card_close(card, ApprovalDecision::Deny { reason: Some(why.into()) })?;
                self.sandbox_card_open(to, &card.tool_name, card.input.clone(), &card.summary)?;
                continue;
            }
            crate::sandbox::project::dropped(self, card)?;
            self.sandbox_card_close(card, ApprovalDecision::Deny { reason: Some(why.into()) })?;
        }
        Ok(())
    }

    /// Where a project's question is asked for `thread_id`: the topmost thread the person started that it works for, so
    /// it is answered where the person is, once. `leaving` and archived threads are passed over; `None` when
    /// `thread_id` is one of them.
    pub(crate) fn sandbox_card_thread(&self, thread_id: ThreadId, leaving: Option<ThreadId>) -> Result<Option<ThreadId>> {
        let usable = |thread: &Thread| Some(thread.id) != leaving && thread.status != ThreadStatus::Archived;
        let Some(mut thread) = self.inner.store.thread_get(thread_id)?.filter(usable) else { return Ok(None) };
        // Deeper than any delegation goes; a loop in bad data ends here too.
        for _ in 0..12 {
            let Some(parent) = thread.parent_thread_id else { break };
            let Some(parent) = self.inner.store.thread_get(parent)?.filter(usable) else { break };
            thread = parent;
        }
        Ok(Some(thread.id))
    }

    pub(crate) fn store(&self) -> &Store {
        &self.inner.store
    }
}
