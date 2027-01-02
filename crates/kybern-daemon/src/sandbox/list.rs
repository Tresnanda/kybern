//! `sandboxes.list`: this machine's sandboxes themselves, with who uses each and what it cost this month, and the word to
//! clients that the answer changed.
//!
//! Agents are never listed on their own. A sandbox is used by the thread the user started, and by how many agents work
//! there for it, however deep they were started.

use std::collections::{BTreeMap, HashMap};
use std::time::Duration;

use anyhow::Result;
use kybern_protocol::*;
use kybern_store::{PreparedBoxRow, PreparedState, SandboxBoxRow, Store};
use tokio::sync::broadcast::error::RecvError;
use tokio::sync::watch;

use super::service::SizeFacts;
use super::{ahead, cost, names, systems};
use crate::state::AppState;

/// Many threads of one sandbox change at the same moment. Clients hear of it once.
const TOGETHER: Duration = Duration::from_millis(300);
/// How far up an agent's thread is looked for. Agents start agents only a few levels deep.
const DEEPEST: usize = 16;

/// Who hears that the list changed.
pub struct Listed {
    changes: watch::Sender<()>,
    told: watch::Sender<()>,
}

impl Default for Listed {
    fn default() -> Self {
        Self { changes: watch::Sender::new(()), told: watch::Sender::new(()) }
    }
}

impl Listed {
    /// Something that no thread shows is another one now.
    pub fn changed(&self) {
        self.changes.send_replace(());
    }

    pub fn subscribe(&self) -> watch::Receiver<()> {
        self.told.subscribe()
    }
}

/// Until the daemon stops: tell clients when a thread's sandbox, or what it does there, is another one.
pub async fn run(state: AppState) {
    let mut events = state.events.subscribe();
    let mut changes = state.sandboxes.list.changes.subscribe();
    let mut shown = HashMap::<ThreadId, String>::new();
    loop {
        let changed = tokio::select! {
            _ = state.shutdown.cancelled() => return,
            changed = changes.changed() => match changed {
                Ok(()) => true,
                Err(_) => return,
            },
            event = events.recv() => match event {
                Ok(event) => match &event.payload {
                    EventPayload::ThreadCreated { thread } | EventPayload::ThreadUpdated { thread } => shows_another(&mut shown, thread),
                    _ => false,
                },
                Err(RecvError::Lagged(_)) => true,
                Err(RecvError::Closed) => return,
            },
        };
        if changed {
            tokio::select! {
                _ = state.shutdown.cancelled() => return,
                _ = tokio::time::sleep(TOGETHER) => {}
            }
            state.sandboxes.list.told.send_replace(());
        }
    }
}

/// Whether the list says something else because of this thread.
fn shows_another(shown: &mut HashMap<ThreadId, String>, thread: &Thread) -> bool {
    let Some(sandbox) = &thread.sandbox else { return shown.remove(&thread.id).is_some() };
    let Thread { status, provider, title, .. } = thread;
    let now = format!(
        "{:?} {:?} {:?} {:?} {:?} {status:?} {:?} {title}",
        sandbox.box_id, sandbox.name, sandbox.state, sandbox.stage, sandbox.screen, provider.kind
    );
    shown.insert(thread.id, now.clone()) != Some(now)
}

/// `sandboxes.list`.
pub async fn list(state: &AppState, params: SandboxesListParams) -> Result<SandboxesListResult, RpcError> {
    let zone = params.time_zone.or_else(|| state.settings.get().sandboxes.monthly_limit?.time_zone);
    let boxes = state.store.sandbox_boxes().map_err(RpcError::internal)?;
    let mut prepared = state.store.sandbox_prepared(None).map_err(RpcError::internal)?;
    // The row of one that couldn't be made stays without a sandbox, to say what was wrong.
    prepared.retain(|row| row.service_box_id.is_some() || row.state == PreparedState::Building);
    let mut sizes = BTreeMap::<String, Vec<SizeFacts>>::new();
    for id in boxes.iter().map(|row| &row.service).chain(prepared.iter().map(|row| &row.service)) {
        if !sizes.contains_key(id) {
            // A service that isn't connected any more tells nothing.
            let facts = match state.sandboxes.service(id) {
                Ok(service) => cost::sizes_soon(state, service.as_ref()).await,
                Err(_) => Vec::new(),
            };
            sizes.insert(id.clone(), facts);
        }
    }
    items(state, boxes, prepared, &sizes, zone.as_deref()).map(|sandboxes| SandboxesListResult { sandboxes }).map_err(RpcError::internal)
}

fn items(
    state: &AppState,
    boxes: Vec<SandboxBoxRow>,
    prepared: Vec<PreparedBoxRow>,
    sizes: &BTreeMap<String, Vec<SizeFacts>>,
    zone: Option<&str>,
) -> Result<Vec<SandboxListItem>> {
    let (store, now) = (&state.store, state.sandboxes.now());
    let (month_start, _) = cost::month_in(zone, now)?;
    let costs = cost::boxes(&state.orchestrator, month_start, now)?.into_iter();
    let mut costs: HashMap<_, _> = costs.map(|one| (one.box_id, one.cost)).collect();
    let projects: HashMap<_, _> = store.projects_list()?.into_iter().map(|project| (project.id, project.name)).collect();
    let facts = |service: &str, size: Option<&str>| cost::size_of(sizes.get(service).map_or(&[], Vec::as_slice), size);
    let mut items = Vec::with_capacity(boxes.len() + prepared.len());
    for row in boxes.into_iter().rev() {
        let mut threads = Vec::new();
        for place in store.sandbox_box_threads(row.id)? {
            threads.extend(store.thread_get(place.thread_id)?);
        }
        let facts = facts(&row.service, row.size.as_deref());
        // What the box itself says counts a disk that grew, too.
        let price = (row.data["price"]["micros"].as_i64(), row.data["price"]["currency"].as_str().map(str::to_string));
        let ahead = if threads.is_empty() { ahead::view(store, &row)? } else { None };
        items.push(SandboxListItem {
            state: state_of(&row, &threads, ahead.as_ref()),
            ahead: ahead.is_some(),
            problem: ahead.and_then(|ahead| ahead.problem),
            used_by: used_by(store, &threads)?,
            box_id: row.id,
            system: systems::of(&row).unusual(),
            screen: threads.iter().find_map(|thread| thread.sandbox.as_ref()?.screen),
            name: names::shown(&row.name),
            project_id: row.project_id,
            project_name: projects.get(&row.project_id).cloned(),
            prepared: false,
            cpus: facts.map(|facts| facts.cpus),
            memory_mb: facts.map(|facts| facts.memory_mb),
            cost: costs.remove(&row.id).unwrap_or_default(),
            price_micros_per_hour: price.0.or_else(|| facts?.price_micros_per_hour),
            currency: price.1.or_else(|| facts?.currency.clone()),
            created_at: row.created_at,
            service: row.service,
        });
    }
    for row in prepared {
        let facts = facts(&row.service, row.data["size"].as_str());
        items.push(SandboxListItem {
            state: if row.state == PreparedState::Building { SandboxListState::Starting } else { SandboxListState::Asleep },
            used_by: Vec::new(),
            box_id: row.id,
            name: names::shown(&row.name),
            project_id: row.project_id,
            project_name: projects.get(&row.project_id).cloned(),
            prepared: true,
            system: None,
            screen: None,
            ahead: false,
            problem: None,
            cpus: facts.map(|facts| facts.cpus),
            memory_mb: facts.map(|facts| facts.memory_mb),
            cost: costs.remove(&row.id).unwrap_or_default(),
            price_micros_per_hour: facts.and_then(|facts| facts.price_micros_per_hour),
            currency: facts.and_then(|facts| facts.currency.clone()),
            created_at: row.created_at,
            service: row.service,
        });
    }
    Ok(items)
}

/// What the box does. Its threads say it (`ThreadSandbox::stage`), or how far one is that was made ahead of them; the box
/// alone knows only whether it is awake.
fn state_of(row: &SandboxBoxRow, threads: &[Thread], ahead: Option<&SandboxAhead>) -> SandboxListState {
    let is = |stage| ahead.is_some_and(|ahead| ahead.stage == stage);
    let stage = |stage| threads.iter().filter_map(|thread| thread.sandbox.as_ref()).any(|sandbox| sandbox.stage == stage);
    if row.closing_at.is_some() || stage(SandboxStage::Saving) {
        SandboxListState::Deleting
    } else if threads.iter().any(|thread| thread.status == ThreadStatus::AwaitingApproval) {
        SandboxListState::Waiting
    } else if stage(SandboxStage::Failed) || is(SandboxAheadStage::Failed) {
        SandboxListState::Failed
    } else if stage(SandboxStage::Starting) || is(SandboxAheadStage::Making) || row.state == SandboxBoxState::Starting {
        SandboxListState::Starting
    } else if row.state != SandboxBoxState::Awake {
        SandboxListState::Asleep
    } else if stage(SandboxStage::Working) {
        SandboxListState::Working
    } else {
        SandboxListState::On
    }
}

/// The threads the user started that these belong to, in the order they came.
fn used_by(store: &Store, threads: &[Thread]) -> Result<Vec<SandboxUse>> {
    let mut used = Vec::<SandboxUse>::new();
    for thread in threads {
        let main = main_thread(store, thread)?;
        let at = used.iter().position(|one| one.thread_id == main.id).unwrap_or_else(|| {
            let (thread_id, provider) = (main.id, main.provider.kind);
            used.push(SandboxUse { thread_id, title: main.title, provider, inside: false, agents: Vec::new() });
            used.len() - 1
        });
        match thread.id == used[at].thread_id {
            true => used[at].inside = true,
            false => used[at].agents.push(thread.id),
        }
    }
    Ok(used)
}

/// The thread at the top of the agents that led to this one; itself when the user started it.
fn main_thread(store: &Store, thread: &Thread) -> Result<Thread> {
    let mut main = thread.clone();
    for _ in 0..DEEPEST {
        let parent = main.delegation.as_ref().and(main.parent_thread_id);
        let Some(parent) = parent.map(|id| store.thread_get(id)).transpose()?.flatten() else { break };
        main = parent;
    }
    Ok(main)
}
