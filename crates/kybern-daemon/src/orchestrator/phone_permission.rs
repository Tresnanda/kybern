//! Whether agents may use phones, asked where an agent wants one.
//!
//! The person answers once for all machines (`Settings.phones.agents`), in the Phone panel or on a card in the chat of the first agent
//! that wants a phone. Before that an agent is offered the tools, and every one of them asks first, so it learns nothing about phones.
//! The machine of a phone holds to its own copy of the answer. One that has none says so to the others
//! ([`features::PHONES_ASK_V1`]), which pass theirs on ([`crate::phones::run`]).

use anyhow::{Result, bail, ensure};
use kybern_protocol::features;
use serde_json::json;

use super::*;

/// The same for every agent, so that one answer closes all questions.
const KEY: &str = "phones:agents";
/// How long the phones of other machines have to follow a yes, before they are left out.
const FOLLOW: Duration = Duration::from_secs(8);

impl Orchestrator {
    /// The machines with these phones for agents of others, as their presence says.
    fn phone_machines_that(&self, feature: &str) -> Vec<remote_delegation::RemoteTarget> {
        let has = |target: &remote_delegation::RemoteTarget| {
            target.online && !target.paused && target.features.as_ref().is_some_and(|list| list.iter().any(|one| one == feature))
        };
        self.remote_hub().map(|hub| hub.targets().into_iter().filter(has).collect()).unwrap_or_default()
    }

    /// The machines whose phones agents of others may use.
    pub(super) fn phone_machines(&self, thread: &Thread) -> Vec<remote_delegation::RemoteTarget> {
        if fork_machine::second_hop(thread) || thread.inbound.is_some() {
            return Vec::new();
        }
        self.phone_machines_that(features::PHONES_AGENTS_V1)
    }

    /// The machines that can have phones and were never told whether agents may use them.
    pub(crate) fn machines_that_ask_about_phones(&self) -> Vec<String> {
        self.phone_machines_that(features::PHONES_ASK_V1).into_iter().map(|target| target.id).collect()
    }

    /// Whether a new session of this thread gets the phone tools: some machine of the person can have a phone, or a sandbox can be made
    /// for one, and the person didn't say no.
    pub(crate) fn phone_tools_offered(&self, thread: &Thread) -> bool {
        !self.phone_machines(thread).is_empty() || self.inner.phones.answer() != Some(false) && self.phones_possible(thread)
    }

    fn phones_possible(&self, thread: &Thread) -> bool {
        self.phones_possible_here(thread) || !fork_machine::second_hop(thread) && !self.machines_that_ask_about_phones().is_empty()
    }

    fn phones_possible_here(&self, thread: &Thread) -> bool {
        self.inner.phones.can_have_some() || !self.phones_in_boxes(thread).is_empty() || !self.phone_systems(thread).is_empty()
    }

    /// Nobody said yet whether this agent may use phones. A yes that another machine has counts for its phones.
    pub(super) fn phones_unanswered(&self, thread: &Thread) -> bool {
        thread.inbound.is_none()
            && self.inner.phones.answer().is_none()
            && (self.phones_possible_here(thread) || self.phone_machines(thread).is_empty() && self.phones_possible(thread))
    }

    /// Ask the person, unless they answered before.
    pub(super) async fn phones_allowed(&self, thread: &Thread, turn_id: TurnId, live: &Arc<LiveSession>) -> Result<()> {
        let refused = self.inner.phones.answer() == Some(false) && thread.inbound.is_none();
        ensure!(!refused || !self.phone_machines(thread).is_empty(), "{}", crate::phones::agent::TURNED_OFF);
        if !self.phones_unanswered(thread) {
            return Ok(());
        }
        let summary = "Let agents use phones".to_owned();
        let asked = self.ask_daemon_approval(thread.id, turn_id, live, KEY.into(), PHONES_AGENTS_TOOL, json!({}), summary, None).await?;
        if let DaemonAnswer::Pending = asked.1 {
            bail!("The user hasn't answered yet whether agents may use phones. {}", crate::phones::agent::CALL_AGAIN);
        }
        match self.inner.phones.answer() {
            Some(true) => {
                self.phones_follow().await;
                Ok(())
            }
            Some(false) => bail!("The user doesn't let agents use phones. Don't ask again."),
            None => bail!("The turn ended before the user answered."),
        }
    }

    /// The other machines hear the answer and then say that their phones can be used.
    async fn phones_follow(&self) {
        let all = async {
            while !self.machines_that_ask_about_phones().is_empty() {
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        };
        let _ = tokio::time::timeout(FOLLOW, all).await;
    }

    /// The person answered the card. It counts from here on, whether or not the agent still waits for it.
    pub(super) fn phones_answered(&self, decision: &ApprovalDecision) -> Result<()> {
        let agents = matches!(decision, ApprovalDecision::AllowOnce | ApprovalDecision::AllowAlways);
        let said = PhoneSettings { agents: Some(agents) };
        self.inner.settings.update(|now| (now.phones != said).then(|| (Settings { phones: said.clone(), ..now.clone() }, ())))?;
        let state = self.inner.phones.daemon()?;
        tokio::spawn(async move {
            let fields = [("phones".to_owned(), serde_json::to_value(said).unwrap_or_default())].into();
            if let Err(error) = crate::settings_share::share(&state, SettingsShareParams { fields, machines: None }).await {
                tracing::warn!(target: "kybern::phones", error = error.message, "the other machines didn't hear whether agents may use phones");
            }
        });
        Ok(())
    }

    /// The person answered somewhere else, so the cards in chats go.
    pub(crate) async fn close_phone_questions(&self, agents: bool) {
        let cards = self.inner.store.approvals_pending(None).unwrap_or_default();
        for card in cards.into_iter().filter(|card| card.tool_name == PHONES_AGENTS_TOOL) {
            let session = self.inner.sessions.lock().await.get(&card.thread_id).cloned();
            let Some(live) = session.or_else(|| self.sandbox_desk_of_card(&card)) else { continue };
            let decision = match agents {
                true => ApprovalDecision::AllowAlways,
                false => ApprovalDecision::Deny { reason: None },
            };
            if let Err(error) = self.finish_daemon_card(card.thread_id, card.turn_id, &live, card.id, decision).await {
                tracing::warn!(target: "kybern::phones", thread_id = %card.thread_id, %error, "a question about phones stayed open");
            }
        }
    }
}
