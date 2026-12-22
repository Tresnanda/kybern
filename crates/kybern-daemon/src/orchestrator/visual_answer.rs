//! `kybern_html_publish` with `await_answer`: the published visual waits for the
//! reader. The question is a daemon-owned [`VISUAL_ANSWER_TOOL`] card that
//! clients draw as an answer bar under the visual. The reader sends a value
//! the page drafted, types a reply in the composer instead, or skips.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Result, anyhow};
use kybern_protocol::*;
use serde_json::{Value, json};
use uuid::Uuid;

use super::request_tools::{ASK_KEY, BLOCK_KEY};
use super::{DaemonAnswer, DaemonApproval, LiveSession, Orchestrator};

const VISUAL_KEY: &str = "visual:";
const TURN_ENDED: &str = "turn ended";
const TIMED_OUT: &str = "timed out";

fn card_key(visual_id: Uuid) -> String {
    format!("{VISUAL_KEY}{visual_id}")
}

/// A turn has one question at a time that the reader answers in the transcript (a visual, a question with a block), and
/// no other question beside it. Plain questions queue behind each other. `key` is the card about to open; any other kind
/// of card passes.
pub(super) fn one_waiting_question(cards: &HashMap<ApprovalId, DaemonApproval>, turn_id: TurnId, key: &str) -> Result<()> {
    let in_transcript = |key: &str| key.starts_with(VISUAL_KEY) || key.starts_with(BLOCK_KEY);
    let plain = |key: &str| key.starts_with(ASK_KEY);
    let taken = cards
        .values()
        .filter(|card| card.turn_id == turn_id && card.decision.borrow().is_none())
        .any(|card| (in_transcript(key) && (in_transcript(&card.key) || plain(&card.key))) || (plain(key) && in_transcript(&card.key)));
    anyhow::ensure!(!taken, "A question in this turn is already waiting for an answer. Wait for it before asking another.");
    Ok(())
}

impl Orchestrator {
    /// Refuse a second waiting visual before it is published; opening its card checks again.
    pub(super) async fn ensure_one_visual_question(&self, turn_id: TurnId, live: &LiveSession) -> Result<()> {
        one_waiting_question(&*live.daemon_approvals.lock().await, turn_id, &card_key(Uuid::nil()))
    }

    pub(super) async fn execute_visual_answer(
        &self,
        thread_id: ThreadId,
        turn_id: TurnId,
        live: &Arc<LiveSession>,
        visual: HtmlVisual,
        wait: Duration,
    ) -> Result<Value> {
        let (this, live) = (self.clone(), live.clone());
        // Like the secret card: an answer the reader gives after the harness gave up still lands in the transcript.
        tokio::spawn(async move { this.run_visual_answer(thread_id, turn_id, live, visual, wait).await })
            .await
            .map_err(|_| anyhow!("The visual stopped waiting. Ask in your reply instead."))?
    }

    async fn run_visual_answer(
        &self,
        thread_id: ThreadId,
        turn_id: TurnId,
        live: Arc<LiveSession>,
        visual: HtmlVisual,
        wait: Duration,
    ) -> Result<Value> {
        let input = serde_json::to_value(VisualAnswerInput {
            visual_id: visual.id,
            title: visual.title.clone(),
            schema: visual.ask.as_ref().and_then(|ask| ask.schema.clone()),
        })?;
        let summary = format!("Choose in “{}”", visual.title);
        let (card, answer) = self
            .ask_daemon_approval_within(thread_id, turn_id, &live, card_key(visual.id), VISUAL_ANSWER_TOOL, input, summary, None, wait)
            .await?;
        let decision = match answer {
            DaemonAnswer::Decided(decision) => Some(decision),
            DaemonAnswer::TurnEnded => None,
            DaemonAnswer::Pending => match self.close_unanswered_secret_card(thread_id, turn_id, &live, card).await? {
                Some(decision) => Some(decision),
                None => Some(ApprovalDecision::Deny { reason: Some(TIMED_OUT.into()) }),
            },
        };
        let (status, answer, label, reply) = match decision {
            Some(ApprovalDecision::Submit { response }) => match response.get("reply").and_then(Value::as_str) {
                Some(reply) => (VisualAnswerStatus::Replied, None, None, Some(reply.trim().to_owned())),
                None => (
                    VisualAnswerStatus::Answered,
                    response.get("answer").cloned(),
                    response.get("label").and_then(Value::as_str).map(str::to_owned),
                    None,
                ),
            },
            Some(ApprovalDecision::Deny { reason }) if reason.as_deref() == Some(TIMED_OUT) => {
                (VisualAnswerStatus::TimedOut, None, None, None)
            }
            Some(ApprovalDecision::Deny { reason }) if reason.as_deref() == Some(TURN_ENDED) => {
                (VisualAnswerStatus::Cancelled, None, None, None)
            }
            Some(ApprovalDecision::Deny { .. }) => (VisualAnswerStatus::Skipped, None, None, None),
            Some(_) => (VisualAnswerStatus::Skipped, None, None, None),
            None => (VisualAnswerStatus::Cancelled, None, None, None),
        };
        let message = reply.as_ref().map(|reply| UserMessage::text(reply.clone()));
        let message_id = message.as_ref().map(|_| Uuid::now_v7());
        self.emit(
            thread_id,
            Some(turn_id),
            EventPayload::VisualAnswered {
                visual_id: visual.id,
                status,
                answer: answer.clone(),
                label: label.clone(),
                message_id,
                message,
            },
        )?;
        Ok(visual_result(status, answer, label, reply))
    }
}

/// What the waiting tool call returns.
pub(super) fn visual_result(status: VisualAnswerStatus, answer: Option<Value>, label: Option<String>, reply: Option<String>) -> Value {
    let (name, note) = match status {
        VisualAnswerStatus::Answered => ("answered", "The reader answered in the visual. Continue with this answer."),
        VisualAnswerStatus::Replied => {
            ("replied", "The reader typed this reply instead of choosing in the visual. Treat it as their answer.")
        }
        VisualAnswerStatus::Skipped => ("skipped", "The reader skipped the question. Continue without it or ask in words."),
        VisualAnswerStatus::Cancelled => ("cancelled", "The turn ended before an answer."),
        VisualAnswerStatus::TimedOut => {
            ("timed_out", "Nobody answered in time. Continue without it; the reader can answer later as a message.")
        }
    };
    let mut result = json!({ "status": name, "message": note });
    if let Some(answer) = answer {
        result["answer"] = answer;
    }
    if let Some(label) = label {
        result["label"] = label.into();
    }
    if let Some(reply) = reply {
        result["reply"] = reply.into();
    }
    result
}
