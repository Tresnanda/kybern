//! A box that its service put to sleep by itself while an agent worked in it: what the threads say, and who hears of it.
//!
//! Only the service can say that it did this ([`super::service::SandboxService::paused`]). A box that sleeps for any other
//! reason, or for one that nobody tells, is just asleep: Kybern put it there, here or on another machine, or a person did.
//! And only an answer that the box sleeps ends a turn: one that can't be reached may still be at work.
//!
//! Such a box is asked for again at once, because its agent isn't done. When the service lets it run, the turn goes on and
//! nobody hears of the break. When it doesn't, its reason is what the threads say, and the [`super::keep`]er tries again
//! for as long as there is work to save in it.

use kybern_protocol::*;
use kybern_store::SandboxBoxRow;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::place;
use super::service::SandboxService;
use crate::state::AppState;

/// In `SandboxBoxRow::data`, from the pause until the box runs again.
const KEY: &str = "paused";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Paused {
    /// The service's name.
    service: String,
    pub problem: Problem,
    /// The threads whose turn it cut.
    pub threads: Vec<ThreadId>,
    /// A person asked for the box since, so its threads show how it starts.
    #[serde(default)]
    pub asked: bool,
}

pub fn title(service: &str) -> String {
    format!("{service} paused this sandbox")
}

pub fn of(row: &SandboxBoxRow) -> Option<Paused> {
    serde_json::from_value(row.data.get(KEY)?.clone()).ok()
}

/// The same for a box whose row isn't at hand.
pub fn of_box(state: &AppState, box_id: Uuid) -> Option<Paused> {
    of(&state.store.sandbox_box(box_id).ok()??)
}

/// It runs again.
pub fn forget(row: &mut SandboxBoxRow) {
    if let Some(data) = row.data.as_object_mut() {
        data.remove(KEY);
    }
}

/// Somebody asked for the box, or it was tried and refused (`false`).
pub fn asked(state: &AppState, box_id: Uuid, yes: bool) {
    let noted = state.store.sandbox_box_update(box_id, |row| {
        if row.data[KEY].is_object() {
            row.data[KEY]["asked"] = yes.into();
        }
    });
    if let Err(error) = noted {
        tracing::warn!(target: "kybern::sandbox", %box_id, %error, "could not note who asked for a paused box");
    }
}

/// The box was awake when it was last heard of, and its service says that it sleeps. Note it when the service did that by
/// itself under an agent.
pub async fn look(state: &AppState, service: &dyn SandboxService, row: &SandboxBoxRow, at_service: &str) -> anyhow::Result<bool> {
    let mut threads = Vec::new();
    for place in state.store.sandbox_box_threads(row.id)? {
        let works = |thread: &Thread| matches!(thread.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval);
        if state.store.thread_get(place.thread_id)?.as_ref().is_some_and(works) {
            threads.push(place.thread_id);
        }
    }
    if threads.is_empty() {
        return Ok(false);
    }
    let why = match service.paused(at_service).await {
        Ok(why) => why,
        Err(error) => {
            tracing::info!(target: "kybern::sandbox", box_id = %row.id, %error, "could not ask who put a box to sleep");
            None
        }
    };
    let Some(why) = why else { return Ok(false) };
    tracing::warn!(target: "kybern::sandbox", box_id = %row.id, kind = ?why.kind, %why, "a service paused a box while an agent worked in it");
    let paused =
        Paused { service: service.name().into(), problem: words(service.name(), &why.problem(service.name())), threads, asked: false };
    let paused = serde_json::to_value(paused)?;
    state.store.sandbox_box_update(row.id, |row| row.data[KEY] = paused)?;
    Ok(true)
}

/// The pause, with the reason that `why` gives, in one sentence with what to do about it.
fn words(service: &str, why: &Problem) -> Problem {
    use sandbox_subjects as subjects;
    let hint = match why.subject.as_deref() {
        Some(subjects::OUT_OF_CREDIT) => format!("Your account is out of credit, so add some at {service}, then try again."),
        Some(subjects::PLAN_LIMIT) => {
            format!("Your plan doesn't allow it to run, so delete a sandbox you don't need or change your plan at {service}.")
        }
        _ => return why.clone(),
    };
    why.clone().with_copy(title(service), hint)
}

impl Paused {
    /// What the threads say when the box didn't come back because of `refusal`.
    pub fn refused(&self, refusal: &Problem) -> Problem {
        use sandbox_subjects as subjects;
        match refusal.subject.as_deref() {
            // The newest reason: what was missing at the pause can be there by now, and something else be missing.
            Some(subjects::OUT_OF_CREDIT | subjects::PLAN_LIMIT) => words(&self.service, refusal),
            // It has a button of its own, and nothing else helps before.
            Some(subjects::OFF | subjects::NOT_CONNECTED | subjects::KEY_REFUSED | subjects::KEY_EXPIRED | subjects::KEY_LIMITED) => {
                refusal.clone()
            }
            _ if refusal.title == self.problem.title => refusal.clone(),
            _ => Problem { detail: refusal.detail.clone().or(self.problem.detail.clone()), ..self.problem.clone() },
        }
    }

    /// Tell who started the agents that they stopped. One with a message that waits is told of with that.
    pub fn tell(&self, state: &AppState, problem: &Problem) {
        for thread in self.threads.iter().filter(|thread| !place::has_waiting(&state.store, **thread)) {
            let why = format!("{}. Send it a message to go on.", super::worker::words(problem));
            state.orchestrator.sandbox_child_stopped(*thread, why, false);
        }
    }
}
