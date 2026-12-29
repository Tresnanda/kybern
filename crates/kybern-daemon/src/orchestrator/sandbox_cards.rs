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

    /// Nobody answers the cards of a thread that was archived or left its sandbox. The next sandbox asks again.
    pub(super) fn sandbox_cards_drop(&self, thread_id: ThreadId, why: &str) -> Result<()> {
        for card in self.inner.store.approvals_pending(Some(thread_id))?.iter().filter(|card| is_ours(&card.tool_name)) {
            crate::sandbox::project::dropped(self, card)?;
            self.sandbox_card_close(card, ApprovalDecision::Deny { reason: Some(why.into()) })?;
        }
        Ok(())
    }

    pub(crate) fn store(&self) -> &Store {
        &self.inner.store
    }
}
