//! Boxes left at a service that nobody would notice: a box whose creation was never answered, one that a deletion
//! missed, and the ones at a service that was disconnected or belongs to another account now.
//!
//! Only this machine's own store proves that a box is ours. The label alone doesn't: it can be copied.

use std::collections::BTreeMap;
use std::sync::Arc;

use anyhow::Result;
use kybern_protocol::*;
use kybern_store::Store;
use serde_json::Value;
use uuid::Uuid;

use super::service::{BoxInfo, SandboxService};
use super::shared::heard;
use super::{ahead, cost, keep, lock, prepare, services, worker};
use crate::state::AppState;

/// What this store knows about a box that carries one of its ids.
pub struct Known {
    pub service: String,
    /// The service's own id of it, once it answered.
    pub service_box_id: Option<String>,
    pub deleted: bool,
}

/// The box or prepared box this store asked for under `id`, deleted ones included.
pub fn known(store: &Store, id: Uuid) -> Result<Option<Known>> {
    if let Some(row) = store.sandbox_box(id)? {
        return Ok(Some(Known { service: row.service, service_box_id: row.service_box_id, deleted: row.deleted_at.is_some() }));
    }
    let prepared = store.sandbox_prepared_by_id(id)?;
    Ok(prepared.map(|row| Known { service: row.service, service_box_id: row.service_box_id, deleted: row.deleted_at.is_some() }))
}

impl Known {
    /// Whether the service's box `id` is the one that was asked for. Another box with its label is a copy somebody made.
    pub fn is(&self, service: &str, id: &str) -> bool {
        self.service == service && self.service_box_id.as_deref().is_none_or(|own| own == id)
    }
}

// ---- the account a box is in ----

/// Whose key this machine has for `service`, as far as it was checked.
pub fn account(state: &AppState, service: &str) -> Option<String> {
    let row = state.store.sandbox_service(service).ok()??;
    row.account?.get("label")?.as_str().map(str::to_string)
}

/// The account a box was made in, when that isn't the one connected now. `data` is the box's.
fn other_account(state: &AppState, service: &str, data: &Value) -> Option<String> {
    let made_in = data.get("account")?.as_str()?;
    (account(state, service)? != made_in).then(|| made_in.to_string())
}

/// The connected service of a box. With another account's key the service would only say that the box doesn't exist,
/// and it would be forgotten while it still costs money.
pub fn service_of(state: &AppState, service: &str, data: &Value) -> Result<Arc<dyn SandboxService>, Box<Problem>> {
    let name = services::name(service);
    let connected = state.sandboxes.service(service).map_err(|error| Box::new(error.problem(name)))?;
    let Some(made_in) = other_account(state, service, data) else { return Ok(connected) };
    let detail = format!("the box was made with the account {made_in}, and another one is connected");
    Err(Box::new(Problem::new(ProblemKind::SignedOut, detail).with_subject(sandbox_subjects::NOT_CONNECTED).with_copy(
        format!("This sandbox belongs to another {name} account"),
        format!("Connect {name} with the account {made_in} in Settings → Sandboxes."),
    )))
}

/// What is left at a service that Kybern can't reach with the key it has now, in words for the list of services.
pub fn left_behind(state: &AppState, service: &str, connected: bool) -> Result<Option<Problem>> {
    let boxes = state.store.sandbox_boxes()?.into_iter().filter(|row| row.service_box_id.is_some()).map(|row| (row.service, row.data));
    let prepared = state.store.sandbox_prepared(None)?.into_iter().filter(|row| row.service_box_id.is_some());
    let mut left = 0;
    let mut accounts = BTreeMap::new();
    for (at, data) in boxes.chain(prepared.map(|row| (row.service, row.data))) {
        let made_in = data["account"].as_str().map(str::to_string);
        if at == service && (!connected || other_account(state, service, &data).is_some()) {
            left += 1;
            accounts.extend(made_in.map(|account| (account, ())));
        }
    }
    if !connected {
        // Disconnected on every machine, so the others can't reach theirs either.
        left += heard::boxes_at(&state.store, service);
    }
    let name = services::name(service);
    if left == 0 {
        return Ok(left_by_removed(name, &heard::left_at(&state.store, service)));
    }
    let with = accounts.into_keys().collect::<Vec<_>>().join(", ");
    let account = if with.is_empty() { String::new() } else { format!(" with {with}") };
    let title = if left == 1 { format!("1 sandbox is still at {name}") } else { format!("{left} sandboxes are still at {name}") };
    let detail = format!("{left} boxes can't be reached with the connected account");
    Ok(Some(
        Problem::new(ProblemKind::SignedOut, detail)
            .with_subject(sandbox_subjects::NOT_CONNECTED)
            .with_copy(title, format!("They can cost money. Connect {name}{account} to use or delete them.")),
    ))
}

/// What machines had here when they were removed. Kybern never deletes those: one that only lost its place in the network
/// still works with them.
fn left_by_removed(service: &str, names: &[Option<String>]) -> Option<Problem> {
    let called: Vec<_> = names.iter().flatten().map(String::as_str).collect();
    let which = if called.is_empty() || called.len() > 5 { String::new() } else { format!(" ({})", called.join(", ")) };
    let (title, help) = match names.len() {
        0 => return None,
        1 => (
            format!("A machine you removed left a sandbox at {service}"),
            format!("It can cost money. Delete it at {service}{which} if you don't need it."),
        ),
        count => (
            format!("Machines you removed left {count} sandboxes at {service}"),
            format!("They can cost money. Delete them at {service}{which} if you don't need them."),
        ),
    };
    let detail = format!("{} boxes of removed machines were still there when they were last heard", names.len());
    Some(Problem::new(ProblemKind::Conflict, detail).with_subject(sandbox_subjects::LEFT_BY_REMOVED).with_copy(title, help))
}

// ---- the sweep ----

/// Ask every service this store ever had a box at which boxes it has, and delete the ones of this store that it no
/// longer keeps. Anything it can't prove to be its own stays as it is.
pub async fn sweep(state: &AppState) {
    forget_unborn(state);
    let mut used = state.store.sandbox_services_used().unwrap_or_default();
    used.extend(heard::left_where(&state.store).into_iter().filter(|service| !used.contains(service)).collect::<Vec<_>>());
    for service in used {
        let Ok(connected) = state.sandboxes.service(&service) else { continue };
        match connected.list().await {
            Ok(there) => {
                heard::still_there(&state.store, &service, &there.iter().map(|info| info.id.as_str()).collect());
                for info in &there {
                    let labels = there.iter().filter(|other| other.kybern_id == info.kybern_id).count();
                    if let Err(error) = look_at(state, connected.as_ref(), info, labels).await {
                        tracing::warn!(target: "kybern::sandbox", service, found = %info.id, error = format!("{error:#}"), "could not look after a box that was left");
                    }
                }
            }
            Err(error) => tracing::info!(target: "kybern::sandbox", service, %error, "could not ask which boxes are left"),
        }
    }
}

/// The daemon stopped while a thread was made: its box was never asked for, and no thread has it.
fn forget_unborn(state: &AppState) {
    for row in state.store.sandbox_boxes().unwrap_or_default() {
        let places = state.store.sandbox_box_threads(row.id).unwrap_or_default();
        let unborn = |thread| matches!(state.store.thread_get(thread), Ok(None));
        let old = chrono::Utc::now() - row.created_at > chrono::Duration::hours(1);
        // Made ahead of time, it has none yet. Its project says whether anybody still wants it.
        let ahead = ahead::is_ahead(&row) && !matches!(state.store.project_get(row.project_id), Ok(None));
        if old && !ahead && row.service_box_id.is_none() && places.iter().all(|place| unborn(place.thread_id)) {
            worker::gone(state, row.id, worker::Gone::Deleted);
        }
    }
}

async fn look_at(state: &AppState, service: &dyn SandboxService, info: &BoxInfo, labels: usize) -> Result<()> {
    let Some(id) = info.kybern_id.filter(|_| info.state != SandboxBoxState::Gone) else { return Ok(()) };
    let Some(known) = known(&state.store, id)? else { return Ok(()) };
    // Without the service's id on record only the label says whose it is, and then no other box may have it.
    if !known.is(service.id(), &info.id) || (known.service_box_id.is_none() && labels != 1) {
        return Ok(());
    }
    if !known.deleted {
        // One that is just being made is noted by whoever makes it. For a prepared one, `prepare::tidy` does it.
        if known.service_box_id.is_none() && state.store.sandbox_box(id)?.is_some() {
            adopt(state, id, info)?;
        }
        return Ok(());
    }
    if let Some(row) = state.store.sandbox_box(id)?
        && row.data["deleting"] != true
        && let unsaved = keep::lost_work(&row)
        && !unsaved.is_empty()
    {
        // The service said it was gone, and it isn't. What is in it is the user's.
        if row.data["found_again"] != true {
            state.store.sandbox_box_update(id, |row| row.data["found_again"] = true.into())?;
            for thread in unsaved {
                let text = format!(
                    "The sandbox that seemed lost still exists at {} as “{}”, with work that isn't saved. Kybern won't use \
                     or delete it, and it can cost money. Get what you need from it there, then delete it there.",
                    service.name(),
                    info.name
                );
                if state.store.thread_get(thread)?.is_some() {
                    state.orchestrator.sandbox_notice(thread, text, None);
                }
            }
        }
        return Ok(());
    }
    tracing::info!(target: "kybern::sandbox", box_id = %id, found = %info.id, "deleting a box that was left at its service");
    service.delete(&info.id).await?;
    Ok(())
}

/// The answer to its creation was lost, and nobody asks again: from now on it is looked after like any other.
fn adopt(state: &AppState, id: Uuid, info: &BoxInfo) -> Result<()> {
    let account = state.store.sandbox_box(id)?.and_then(|row| account(state, &row.service));
    let row = state.store.sandbox_box_update(id, |row| {
        if row.service_box_id.is_none() {
            row.service_box_id = Some(info.id.clone());
            row.size = info.size.clone().or(row.size.take());
            row.data["account"] = account.into();
        }
    })?;
    prepare::note_origin(state, &row)?;
    if matches!(info.state, SandboxBoxState::Awake | SandboxBoxState::Starting) {
        // Nobody knows since when.
        cost::runs(state, cost::Counted { id, service: &row.service, project: row.project_id, size: row.size.clone() }, None)?;
    }
    if let Some(handle) = lock(&state.sandboxes.boxes).get(&id) {
        handle.look.store(true, std::sync::atomic::Ordering::SeqCst);
        handle.nudge.notify_one();
    }
    Ok(())
}
