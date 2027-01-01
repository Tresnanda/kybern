//! Boxes that run although Kybern put them to sleep, and boxes that sleep although they should run.
//!
//! People wake a box at its service, a service can fail to pause one, and a prepared box can stay on after it was copied.
//! Kybern hears of none of that, and such a box costs money until somebody looks. So while this machine has boxes that
//! it isn't connected to, each service is asked now and then which boxes run, with one call for all of them.
//!
//! A person may be at work in one that was woken elsewhere, so it isn't put to sleep at once:
//! - A thread's box is connected to like any other. From then on [`super::life`] decides, by what the box says.
//! - One that can't be connected to says nothing, and goes to sleep [`UNHEARD`] after it was found.
//! - So does a prepared box. To look into one is a command, and to the service that is use.
//!
//! The other way round, a service can pause a box while this machine waits for it, or while its connection looks fine. The
//! worker finds out when a connection ends; this is for when it doesn't, or when the service gave no answer then. The
//! worker then asks the service about that box, and decides.
//!
//! Only what this store has under the same id of Kybern's *and* the service's is ever touched.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::Ordering;

use chrono::{DateTime, Duration, Utc};
use kybern_protocol::*;
use kybern_store::{PreparedBoxRow, PreparedState, SandboxBoxRow};
use uuid::Uuid;

use super::service::{BoxInfo, SandboxService};
use super::{cost, keep, left, lock, probe, worker};
use crate::state::AppState;

/// How often the services are asked, and how often while a box runs that isn't connected.
const EVERY: Duration = Duration::minutes(3);
const WHILE_ON: Duration = Duration::minutes(1);
/// How long a box runs that can't say what happens in it.
pub const UNHEARD: Duration = Duration::minutes(30);
/// The most that counts between two rounds. This machine may have been asleep.
const LONGEST_STEP: Duration = Duration::minutes(5);

#[derive(Default)]
pub struct Patrol(tokio::sync::Mutex<Rounds>);

#[derive(Default)]
struct Rounds {
    last: Option<DateTime<Utc>>,
    /// For how long the boxes that run have been seen to, without a connection.
    on: HashMap<Uuid, Duration>,
    /// The services that asked to be left alone, and until when.
    later: HashMap<String, DateTime<Utc>>,
}

/// What this machine has at one service.
#[derive(Default)]
struct There {
    boxes: Vec<(String, SandboxBoxRow)>,
    prepared: Vec<(String, PreparedBoxRow)>,
}

/// Ask every service that has a box to ask about, when it is time.
pub async fn round(state: &AppState) {
    // One at a time. After a slow one, whoever waited here finds that it isn't time yet.
    let mut rounds = state.sandboxes.patrol.0.lock().await;
    let now = state.sandboxes.now();
    let every = if rounds.on.is_empty() { EVERY } else { WHILE_ON };
    let since = rounds.last.map_or(EVERY, |last| now - last);
    if since >= Duration::zero() && since < every {
        return;
    }
    rounds.last = Some(now);
    let step = since.clamp(Duration::zero(), LONGEST_STEP);
    let mut services = candidates(state);
    let here: HashSet<Uuid> = services
        .values()
        .flat_map(|there| there.boxes.iter().map(|(_, row)| row.id).chain(there.prepared.iter().map(|(_, row)| row.id)))
        .collect();
    rounds.on.retain(|id, _| here.contains(id));
    for (id, there) in services.drain() {
        if rounds.later.get(&id).is_some_and(|until| now < *until) {
            continue;
        }
        let Ok(service) = state.sandboxes.service(&id) else { continue };
        let listed = match service.list().await {
            Ok(listed) => listed,
            Err(error) => {
                tracing::info!(target: "kybern::sandbox", service = id, %error, "could not ask which boxes run");
                if let Some(wait) = error.retry_after.and_then(|wait| Duration::from_std(wait).ok()) {
                    rounds.later.insert(id, now + wait);
                }
                continue;
            }
        };
        rounds.later.remove(&id);
        let running = |kybern_id: Uuid, at_service: &str| {
            let is_it = |info: &&BoxInfo| info.id == at_service && info.kybern_id == Some(kybern_id);
            listed.iter().find(is_it).filter(|info| info.state == SandboxBoxState::Awake)
        };
        for (at_service, row) in there.boxes {
            match running(row.id, &at_service) {
                Some(_) => thread_box(state, &mut rounds, &row, step).await,
                None => {
                    rounds.on.remove(&row.id);
                    should_run(state, &row);
                }
            }
        }
        for (at_service, row) in there.prepared {
            match running(row.id, &at_service) {
                Some(_) => prepared_box(state, service.as_ref(), &mut rounds, (&at_service, &row), step).await,
                None => {
                    rounds.on.remove(&row.id);
                    // Nothing is open for one that nobody found running.
                    cost::found_stopped(state, row.id);
                }
            }
        }
    }
}

/// The boxes to ask about, by service: those this machine isn't connected to or hears nothing from, and the prepared ones that should sleep.
/// Another account's key would not find what this one doesn't have.
fn candidates(state: &AppState) -> HashMap<String, There> {
    let mut services: HashMap<String, There> = HashMap::new();
    let handles = lock(&state.sandboxes.boxes).clone();
    for row in state.store.sandbox_boxes().unwrap_or_default() {
        let connected = handles.get(&row.id).is_none_or(|handle| handle.link().is_some() && !handle.silent.load(Ordering::SeqCst));
        if let Some(id) = row.service_box_id.clone().filter(|_| !connected)
            && left::service_of(state, &row.service, &row.data).is_ok()
        {
            services.entry(row.service.clone()).or_default().boxes.push((id, row));
        }
    }
    for row in state.store.sandbox_prepared(None).unwrap_or_default() {
        if let Some(id) = row.service_box_id.clone().filter(|_| matches!(row.state, PreparedState::Ready | PreparedState::Stale))
            && left::service_of(state, &row.service, &row.data).is_ok()
        {
            services.entry(row.service.clone()).or_default().prepared.push((id, row));
        }
    }
    services
}

/// A thread's box doesn't run at its service. When it was awake as far as is known here, its worker has to look.
fn should_run(state: &AppState, row: &SandboxBoxRow) {
    if row.state != SandboxBoxState::Awake {
        return;
    }
    let Some(handle) = lock(&state.sandboxes.boxes).get(&row.id).cloned() else { return };
    if let Some(link) = handle.link() {
        if !handle.silent.load(Ordering::SeqCst) {
            return;
        }
        link.close();
    }
    if !handle.look.swap(true, Ordering::SeqCst) {
        handle.nudge.notify_one();
    }
}

/// A thread's box runs, and nobody here is connected to it.
async fn thread_box(state: &AppState, rounds: &mut Rounds, row: &SandboxBoxRow, step: Duration) {
    let Some(handle) = lock(&state.sandboxes.boxes).get(&row.id).cloned() else { return };
    // It may have connected, or been put to sleep, since the service was asked.
    if handle.link().is_some() {
        rounds.on.remove(&row.id);
        return;
    }
    let on = match rounds.on.get(&row.id) {
        Some(on) => *on + step,
        None => Duration::zero(),
    };
    rounds.on.insert(row.id, on);
    if row.state == SandboxBoxState::Awake {
        cost::seen(state, row.id);
    }
    // Its worker asks the service about this box, notes that it runs and connects.
    if !handle.look.swap(true, Ordering::SeqCst) {
        handle.nudge.notify_one();
    }
    // An agent that was at work when it was last heard of may still be.
    let longest = if keep::in_turn(row) { probe::ALONE } else { UNHEARD };
    if on < longest || worker::is_needed(state, &handle) {
        return;
    }
    tracing::info!(target: "kybern::sandbox", box_id = %row.id, "putting a box to sleep that runs and can't be reached");
    match state.sandboxes.sleep(row.id).await {
        Ok(()) => drop(rounds.on.remove(&row.id)),
        Err(problem) => {
            tracing::warn!(target: "kybern::sandbox", box_id = %row.id, problem = ?problem.detail, "could not put a box to sleep")
        }
    }
}

/// A prepared box runs, and nobody makes it.
async fn prepared_box(state: &AppState, service: &dyn SandboxService, rounds: &mut Rounds, one: (&str, &PreparedBoxRow), step: Duration) {
    let (at_service, row) = one;
    // A service can wake it for a copy.
    let Ok(_alone) = state.sandboxes.preparing.alone() else { return };
    let info = match service.state(at_service).await {
        Ok(info) if info.state == SandboxBoxState::Awake => info,
        Ok(_) => return,
        Err(error) => {
            tracing::info!(target: "kybern::sandbox", prepared = %row.id, %error, "could not ask about a prepared box");
            return;
        }
    };
    let on = match rounds.on.get(&row.id) {
        Some(on) => {
            cost::seen(state, row.id);
            *on + step
        }
        None => {
            tracing::info!(target: "kybern::sandbox", prepared = %row.id, "a prepared box runs that should be asleep");
            let counted = cost::Counted { id: row.id, service: &row.service, project: row.project_id, size: info.size.clone() };
            if let Err(error) = cost::runs(state, counted, cost::found_began(state, row.id, info.running_since)) {
                tracing::warn!(target: "kybern::sandbox", prepared = %row.id, %error, "could not note what a prepared box costs");
            }
            Duration::zero()
        }
    };
    rounds.on.insert(row.id, on);
    if on < UNHEARD {
        return;
    }
    match service.sleep(at_service).await {
        Ok(()) => {
            rounds.on.remove(&row.id);
            cost::stopped(state, row.id);
        }
        Err(error) => tracing::warn!(target: "kybern::sandbox", prepared = %row.id, %error, "could not put a prepared box to sleep"),
    }
}
