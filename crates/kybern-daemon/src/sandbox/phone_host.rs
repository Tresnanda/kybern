//! Macs that run iPhones ([`SandboxSystem::Iphone`]): when one starts, what it runs for, and when it stops.
//!
//! Such a box is a host for phones and nothing else. No thread works in it, nothing of a project, a person or an agent is copied
//! there, and nothing in it is saved. It is a box without threads that keeps its [`ahead`] mark: making while it starts, ready while
//! its phones can be used, failed with the reason. Its phones are told and used through `phones::boxes`, like those of every sandbox.
//!
//! **It never runs unused**, because it costs many times what a sandbox does ([`Use::is_needed`]):
//!
//! ```text
//! somebody looks at a phone   on, for UNATTENDED after the last touch, by whoever
//! nobody looks any more       off after LINGER
//! an agent uses a phone       on for BETWEEN_CALLS after each call while its turn runs, then off after LINGER
//! the last phone is off       off at once
//! the monthly limit is spent  off at once
//! it doesn't get ready        off after LONGEST_START
//! ```
//!
//! That is this machine's rule, looked at twice a minute. The service has one of its own for when this machine is gone: a Mac ends
//! [`MAC_GUARD`] after it was last asked for ([`keep`]), and it is only asked for while it is needed.
//!
//! **Only somebody who asks starts one**: a person who starts its phone, or an agent by the rules for sandboxes. Looking never does,
//! and neither does a start of this daemon.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use anyhow::{Result, anyhow, bail};
use chrono::{DateTime, Duration, Utc};
use kybern_protocol::methods::{Method as _, PhonesList, PhonesStart, PhonesStop};
use kybern_protocol::*;
use kybern_store::{SandboxBoxRow, Store};
use serde_json::{Value, json};
use tokio::sync::broadcast::error::RecvError;
use uuid::Uuid;

use super::life::{Alone, Event};
use super::link::{Link, LinkError};
use super::service::{MAC_GUARD, ServiceError, ServiceErrorKind};
use super::{ahead, cost, lock, names, prepare, refusal, services, systems};
use crate::phones::{agent, boxes};
use crate::state::AppState;

/// How long one stays on for somebody who may come back. A client ends a picture up to a minute after it was last seen.
const LINGER: Duration = Duration::minutes(3);
/// How long an agent may think, or build, before it touches the phone again. It starts one in three minutes.
const BETWEEN_CALLS: Duration = Duration::minutes(10);
/// A picture that is open and that nobody touched for this long was left open.
const UNATTENDED: Duration = Duration::minutes(30);
/// From being asked for to a list of its phones. It takes about three minutes.
const LONGEST_START: Duration = Duration::minutes(20);

/// In `SandboxBoxRow::data`: its phones as they were listed last, and the one to show.
const PHONES: &str = "phones";
const CHOSEN: &str = "phone";

/// What the Macs that run are used for.
#[derive(Default)]
pub struct Macs(Mutex<HashMap<Uuid, Use>>);

#[derive(Debug, Clone)]
struct Use {
    watching: u32,
    /// When the last one looked away, or when it got ready.
    left: DateTime<Utc>,
    /// When somebody last did something with a phone of it.
    touched: DateTime<Utc>,
    agents: HashMap<ThreadId, DateTime<Utc>>,
    /// Its last phone was turned off.
    over: bool,
    /// It was needed no more when it was looked at last, so it is on its way off.
    ends: bool,
}

impl Use {
    fn new(now: DateTime<Utc>) -> Self {
        Self { watching: 0, left: now, touched: now, agents: HashMap::new(), over: false, ends: false }
    }

    /// Somebody asked for it just now.
    fn wanted(&mut self, now: DateTime<Utc>) {
        (self.over, self.ends, self.left, self.touched) = (false, false, now, now);
    }

    fn is_needed(&self, now: DateTime<Utc>, works: impl Fn(ThreadId) -> bool) -> bool {
        if self.over {
            return false;
        }
        let looked_at = if self.watching > 0 { now - self.touched < UNATTENDED } else { now - self.left < LINGER };
        let used = |(thread, at): (&ThreadId, &DateTime<Utc>)| now - *at < if works(*thread) { BETWEEN_CALLS } else { LINGER };
        looked_at || self.agents.iter().any(used)
    }
}

impl Macs {
    fn change<T>(&self, box_id: Uuid, now: DateTime<Utc>, change: impl FnOnce(&mut Use) -> T) -> T {
        change(lock(&self.0).entry(box_id).or_insert_with(|| Use::new(now)))
    }
}

pub fn is(row: &SandboxBoxRow) -> bool {
    systems::is(row, SandboxSystem::Iphone)
}

/// Without those that are on their way out.
pub fn all(store: &Store) -> Vec<SandboxBoxRow> {
    let boxes = store.sandbox_boxes().unwrap_or_default();
    boxes.into_iter().filter(|row| is(row) && row.closing_at.is_none()).collect()
}

/// The one of this phone, which a phone of another sandbox has none of.
pub fn of_phone(store: &Store, phone: &str) -> Option<SandboxBoxRow> {
    store.sandbox_box(boxes::id_in(phone)?).ok()?.filter(|row| is(row) && row.deleted_at.is_none())
}

/// It ran, and its phones are off with it.
pub fn is_off(row: &SandboxBoxRow) -> bool {
    is(row) && ahead::stage(row) == Some(SandboxAheadStage::Ready) && row.state != SandboxBoxState::Awake
}

// ---- starting one ----

/// `sandboxes.create` for one. `project` is where the person asked, and only says whose costs they are: nothing of it is used.
pub async fn create(state: &AppState, params: SandboxesCreateParams) -> Result<SandboxAhead, RpcError> {
    let orchestrator = &state.orchestrator;
    orchestrator.sandbox_admit_service(&params.service).map_err(crate::rpc::bad)?;
    let told = |error: ServiceError| refusal(&error.about(SandboxSystem::Iphone).problem(services::name(&params.service)));
    let facts = state.sandboxes.service(&params.service).map_err(told)?.mac().await.map_err(told)?;
    super::shared::refresh(state).await;
    let price = facts.price_micros_per_hour.zip(facts.currency.clone());
    let price = price.map(|(micros_per_hour, currency)| cost::Price { micros_per_hour, currency });
    let now = state.sandboxes.now();
    let id = {
        let _naming = state.sandboxes.naming();
        let mut row = SandboxBoxRow::new(&params.service, params.project_id, "", now);
        match &params.name {
            Some(name) => {
                let name = names::given(&state.store, name, None).map_err(RpcError::internal)?;
                names::give(&mut row, name.map_err(|problem| refusal(&problem))?);
            }
            None => row.name = names::for_new(&state.store, SandboxSystem::Iphone.name()).map_err(RpcError::internal)?,
        }
        row.size = Some(facts.id);
        systems::set(&mut row, Some(SandboxSystem::Iphone));
        if let Some(price) = &price {
            row.data["price"] = json!({ "micros": price.micros_per_hour, "currency": price.currency });
        }
        ahead::mark(&mut row, now);
        let id = row.id;
        match cost::admit_ahead(orchestrator, row, price.as_ref()).map_err(RpcError::internal)? {
            cost::Admission::Yes => id,
            cost::Admission::AtLimit(status) => return Err(refusal(&ahead::limit_reached(&status))),
        }
    };
    state.sandboxes.add_alone(id, true);
    ahead::changed(orchestrator, id);
    ahead::one(state, id)
}

/// Somebody wants `phone` of it, or the one it showed last. Its Mac is started when it doesn't run.
pub async fn start(state: &AppState, box_id: Uuid, phone: Option<&str>) -> Result<(), RpcError> {
    let row = state.store.sandbox_box(box_id).map_err(RpcError::internal)?;
    let row = row.filter(|row| row.closing_at.is_none() && row.deleted_at.is_none()).ok_or_else(|| refusal(&ahead::no_such_box()))?;
    if let Some(phone) = phone {
        state.store.sandbox_box_update(box_id, |row| row.data[CHOSEN] = phone.into()).map_err(RpcError::internal)?;
    }
    let now = state.sandboxes.now();
    let is_making = ahead::is_making(&state.store, box_id);
    if let Some(link) = state.sandboxes.open_link(box_id).filter(|_| !is_making) {
        state.sandboxes.macs.change(box_id, now, |used| used.wanted(now));
        let phone = phone.map(str::to_owned).or_else(|| row.data[CHOSEN].as_str().map(str::to_owned));
        let Some(phone) = phone else { return Ok(()) };
        return link.call_typed::<PhonesStart>(&PhoneParams { phone }).await.map(drop).map_err(super::forward::answer_of);
    }
    if !is_making {
        if !state.settings.get().sandboxes.enabled {
            return Err(refusal(&super::off()));
        }
        if let Some(status) = spent(state) {
            return Err(refusal(&ahead::limit_reached(&status)));
        }
        ahead::makes(&state.orchestrator, box_id);
    }
    state.sandboxes.add_alone(box_id, true);
    Ok(())
}

/// The monthly limit, once it is used up. What is held for others doesn't count: one that runs is paid for already.
fn spent(state: &AppState) -> Option<SandboxLimitStatus> {
    cost::status_now(&state.orchestrator).ok()?.filter(|status| status.spent_micros >= status.limit.micros)
}

/// Whether its worker may ask for it, or go on waiting. What fails again and again is not tried for hours at this price.
pub fn may_run(state: &AppState, row: &SandboxBoxRow) -> Result<(), Box<Problem>> {
    if !is(row) || ahead::making_since(row).is_some_and(|since| state.sandboxes.now() - since < LONGEST_START) {
        return Ok(());
    }
    let problem = Problem::new(ProblemKind::Offline, "the Mac wasn't ready in time").with_subject(sandbox_subjects::UNREACHABLE);
    Err(problem.with_copy("The iPhone didn’t start in time", "Its Mac is off again. Try again in a few minutes.").into())
}

/// This daemon starts, and nobody waits for one any more that was on its way when it stopped.
pub fn forget_start(state: &AppState, row: &SandboxBoxRow) {
    if is(row) && ahead::making_since(row).is_some() {
        let problem = Problem::new(ProblemKind::Internal, "Kybern stopped while the Mac started").with_subject(sandbox_subjects::NOT_READY);
        ahead::stops(&state.orchestrator, row.id, problem.with_copy("The iPhone didn’t start", "Kybern was closed meanwhile. Try again."));
        let (state, box_id) = (state.clone(), row.id);
        tokio::spawn(async move { find_left(&state, box_id).await });
    }
}

/// Nobody tries again for now. When the service never answered, it may have made one: then it is known from here on, and stopped.
pub async fn find_left(state: &AppState, box_id: Uuid) {
    let Ok(Some(row)) = state.store.sandbox_box(box_id) else { return };
    if !is(&row) || row.service_box_id.is_some() || row.data["asked"] != true {
        return;
    }
    let Ok(service) = state.sandboxes.service(&row.service) else { return };
    match prepare::left_at_service(service.as_ref(), box_id).await {
        Ok(Some(there)) => {
            let noted = state.store.sandbox_box_update(box_id, |row| row.service_box_id = Some(there.id.clone()));
            if let Err(error) = noted {
                tracing::error!(target: "kybern::sandbox", %box_id, %error, "could not note a Mac that was found");
            }
            if let Err(error) = service.sleep(&there.id).await {
                tracing::warn!(target: "kybern::sandbox", %box_id, %error, "a Mac that nobody waits for runs until it ends by itself");
            }
        }
        Ok(None) => {}
        Err(error) => tracing::warn!(target: "kybern::sandbox", %box_id, %error, "could not look for a Mac that was asked for"),
    }
}

/// It runs and is connected. Nothing is copied there: its phones are listed, and the one to show is started.
pub async fn fill(state: &AppState, row: &SandboxBoxRow, link: &Link) -> Result<Option<Problem>, LinkError> {
    let timing = state.sandboxes.timing();
    let mut left = timing.tries * 15;
    let list = loop {
        let mut list = link.call_typed::<PhonesList>(&PhonesListParams { open: true }).await?;
        list.phones.retain(|phone| phone.system == PhoneSystem::Ios);
        // Just after its start Xcode lists nothing for a while.
        if !list.phones.is_empty() || left == 0 {
            break list;
        }
        left -= 1;
        tokio::time::sleep(timing.first_retry).await;
    };
    if list.phones.is_empty() {
        return Ok(Some(lacks(&list, services::name(&row.service))));
    }
    let chosen = row.data[CHOSEN].as_str().and_then(|id| list.phones.iter().find(|phone| phone.id == id));
    let chosen = chosen.or_else(|| list.phones.iter().find(|phone| phone.state == PhoneState::On));
    let chosen = chosen.or_else(|| list.phones.iter().find(|phone| phone.name.starts_with("iPhone"))).unwrap_or(&list.phones[0]).clone();
    let noted = state.store.sandbox_box_update(row.id, |row| {
        row.data[CHOSEN] = chosen.id.clone().into();
        row.data[PHONES] = json!(list.phones);
    });
    noted.map_err(|error| LinkError::Refused(RpcError::internal(error)))?;
    if chosen.state == PhoneState::Off {
        link.call_typed::<PhonesStart>(&PhoneParams { phone: chosen.id }).await?;
    }
    boxes::starts_anew(state, row.id);
    // Whoever asked for it gets some time to come and look.
    let now = state.sandboxes.now();
    state.sandboxes.macs.change(row.id, now, |used| used.wanted(now));
    Ok(None)
}

/// Why a Mac has no iPhone.
fn lacks(list: &PhonesListResult, service: &str) -> Problem {
    let problem = |detail: &str, title: &str, hint: String| {
        let show = ServiceError::new(ServiceErrorKind::NoMac, detail).problem(service).action;
        let problem = Problem::new(ProblemKind::NotFound, detail).with_subject(sandbox_subjects::NO_MAC).with_copy(title, hint);
        Problem { action: show, ..problem }
    };
    let again = format!("Then save it again at {service}.");
    match list.needs.iter().find(|need| matches!(need, PhoneNeed::Xcode | PhoneNeed::XcodeSetup | PhoneNeed::Ios)) {
        Some(PhoneNeed::Xcode) => {
            problem("xcode-select finds no simctl", "The saved Mac has no Xcode", format!("Install it there. {again}"))
        }
        Some(PhoneNeed::XcodeSetup) => {
            problem("simctl list failed", "Xcode isn’t set up on the saved Mac", format!("Open it there once. {again}"))
        }
        _ => problem("simctl lists no iPhone", "The saved Mac has no iPhone simulators", format!("Install iOS in its Xcode. {again}")),
    }
}

// ---- for how long ----

/// What its life has to know: one that is needed neither sleeps nor goes.
pub fn in_use(state: &AppState, row: &SandboxBoxRow, alone: Option<Alone>) -> Option<Alone> {
    let Some(alone) = alone.filter(|_| is(row)) else { return alone };
    let now = state.sandboxes.now();
    let macs = &state.sandboxes.macs;
    let needed = match ahead::stage(row) {
        Some(SandboxAheadStage::Making) => now - alone.since < LONGEST_START,
        Some(SandboxAheadStage::Ready) if row.state == SandboxBoxState::Awake => {
            let works = |thread| {
                let thread = state.store.thread_get(thread).ok().flatten();
                // One of another machine doesn't say when its turn ends.
                thread
                    .is_none_or(|one| one.inbound.is_some() || matches!(one.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval))
            };
            let needed = macs.change(row.id, now, |used| used.clone()).is_needed(now, works);
            macs.change(row.id, now, |used| used.ends = !needed);
            needed
        }
        _ => {
            lock(&macs.0).remove(&row.id);
            false
        }
    };
    Some(Alone { making: needed, over: !needed, ..alone })
}

/// One of them runs, and is looked at. `false`: nobody can tell.
pub fn look(state: &AppState, row: &SandboxBoxRow) -> bool {
    let is_there = state.sandboxes.open_link(row.id).is_some();
    if is_there {
        // With what it cost until now.
        cost::seen(state, row.id);
    }
    if let Some(status) = spent(state).filter(|_| ahead::stage(row) != Some(SandboxAheadStage::Failed)) {
        ahead::stops(&state.orchestrator, row.id, ahead::limit_reached(&status));
        state.sandboxes.tell(row.id, Event::SleepNow);
    }
    is_there
}

/// It is needed: its service lets it run for a while longer.
pub async fn keep(state: &AppState, box_id: Uuid) {
    let Ok(Some(row)) = state.store.sandbox_box(box_id) else { return };
    let (Some(id), Ok(service)) = (&row.service_box_id, state.sandboxes.service(&row.service)) else { return };
    let left = row.awake_until.and_then(|until| (until - state.sandboxes.now()).to_std().ok()).unwrap_or_default();
    if left > MAC_GUARD / 2 {
        return;
    }
    match service.keep_mac(id).await {
        Ok(until) => drop(state.store.sandbox_box_update(box_id, |row| row.awake_until = Some(until))),
        Err(error) => tracing::warn!(target: "kybern::sandbox", %box_id, %error, "could not ask a service to let a Mac run on"),
    }
}

/// A picture of one of its phones, for as long as a client has it.
pub struct Watching(AppState, Uuid);

pub fn watches(state: &AppState, box_id: Uuid) -> Option<Watching> {
    let row = state.store.sandbox_box(box_id).ok().flatten()?;
    is(&row).then(|| {
        state.sandboxes.macs.change(box_id, state.sandboxes.now(), |used| used.watching += 1);
        Watching(state.clone(), box_id)
    })
}

impl Watching {
    /// The person does something on it.
    pub fn touches(&self) {
        let now = self.0.sandboxes.now();
        self.0.sandboxes.macs.change(self.1, now, |used| used.touched = now);
    }
}

impl Drop for Watching {
    fn drop(&mut self) {
        let now = self.0.sandboxes.now();
        if let Some(used) = lock(&self.0.sandboxes.macs.0).get_mut(&self.1) {
            (used.watching, used.left) = (used.watching.saturating_sub(1), now);
        }
    }
}

#[cfg(all(test, unix))]
pub fn is_watched(state: &AppState, box_id: Uuid) -> bool {
    lock(&state.sandboxes.macs.0).get(&box_id).is_some_and(|used| used.watching > 0)
}

#[cfg(all(test, unix))]
pub fn touched_within(state: &AppState, box_id: Uuid, minutes: i64) -> bool {
    let now = state.sandboxes.now();
    lock(&state.sandboxes.macs.0).get(&box_id).is_some_and(|used| now - used.touched < Duration::minutes(minutes))
}

/// An agent uses a phone of it now.
pub fn is_used(state: &AppState, box_id: Uuid, thread: ThreadId) {
    let now = state.sandboxes.now();
    state.sandboxes.macs.change(box_id, now, |used| {
        used.touched = now;
        used.agents.insert(thread, now);
    });
}

/// A phone of it was turned off. Without another one that is on, there is nothing to run for.
pub async fn rest(state: &AppState, box_id: Uuid) -> Result<(), RpcError> {
    let list = boxes::call(state, box_id, PhonesList::NAME, &PhonesListParams::default()).await?;
    let list: PhonesListResult = serde_json::from_value(list).map_err(RpcError::internal)?;
    if list.phones.iter().all(|phone| phone.state == PhoneState::Off) {
        state.sandboxes.macs.change(box_id, state.sandboxes.now(), |used| used.over = true);
        state.sandboxes.tell(box_id, Event::SleepNow);
    }
    Ok(())
}

// ---- its phones ----

/// The phones of each. This asks those that run again in the background.
pub fn list(state: &AppState, open: bool) -> Vec<Phone> {
    if state.box_home.is_some() {
        return Vec::new();
    }
    let runs = |row: &SandboxBoxRow| row.state == SandboxBoxState::Awake && ahead::stage(row) == Some(SandboxAheadStage::Ready);
    let said = |row: &SandboxBoxRow| if runs(row) { boxes::ask(state, row.id, open) } else { None };
    all(&state.store).iter().flat_map(|row| phones(row, said(row).as_ref(), goes_off(state, row.id))).collect()
}

/// It still runs, and is being stopped.
fn goes_off(state: &AppState, box_id: Uuid) -> bool {
    lock(&state.sandboxes.macs.0).get(&box_id).is_some_and(|used| used.over || used.ends)
}

/// As it says now, or as they were when it ran last. One that never ran has one that stands for them all.
fn phones(row: &SandboxBoxRow, said: Option<&PhonesListResult>, goes_off: bool) -> Vec<Phone> {
    let Some(stage) = ahead::stage(row) else { return Vec::new() };
    let known = said.map(|list| list.phones.iter().filter(|phone| phone.system == PhoneSystem::Ios).cloned().collect::<Vec<_>>());
    let known = known.filter(|phones| !phones.is_empty()).or_else(|| serde_json::from_value(row.data[PHONES].clone()).ok());
    let phones = known.filter(|phones| !phones.is_empty()).unwrap_or_else(|| {
        vec![Phone {
            id: String::new(),
            name: "iPhone".into(),
            system: PhoneSystem::Ios,
            version: "iOS".into(),
            state: PhoneState::Off,
            fresh: false,
            real: false,
            width: 402,
            height: 874,
            sandbox: None,
            problem: None,
        }]
    });
    let chosen = row.data[CHOSEN].as_str().filter(|id| phones.iter().any(|phone| phone.id == *id)).unwrap_or(&phones[0].id).to_owned();
    // What one that stops said last can be from before.
    let runs = stage == SandboxAheadStage::Ready && row.state == SandboxBoxState::Awake && !goes_off;
    let sandbox = PhoneSandbox {
        box_id: row.id,
        name: names::shown(&row.name).unwrap_or_else(|| "iPhone sandbox".into()),
        asleep: !runs,
        price_micros_per_hour: row.data["price"]["micros"].as_i64(),
        currency: row.data["price"]["currency"].as_str().map(str::to_owned),
    };
    let told = phones.into_iter().map(|phone| {
        let is_chosen = phone.id == chosen;
        let starts = if is_chosen { PhoneState::Starting } else { PhoneState::Off };
        let state = match said {
            _ if stage == SandboxAheadStage::Making => starts,
            _ if !runs => PhoneState::Off,
            Some(list) if list.state == PhonesState::Installing => starts,
            Some(_) => phone.state,
            None => starts,
        };
        let problem = match said {
            _ if stage == SandboxAheadStage::Failed => ahead::problem(row).filter(|_| is_chosen),
            Some(list) if runs => list.problem.clone().filter(|_| is_chosen).or(phone.problem),
            _ => None,
        };
        let id = if phone.id.is_empty() { boxes::id_of(row.id) } else { format!("{}:{}", boxes::id_of(row.id), phone.id) };
        Phone { id, state, problem, sandbox: Some(sandbox.clone()), ..phone }
    });
    told.collect()
}

/// The same as `kybern_phone_list` tells it.
pub async fn for_agent(state: &AppState, row: &SandboxBoxRow) -> Vec<Value> {
    let said = if row.state == SandboxBoxState::Awake { boxes::says(state, row.id).await } else { None };
    let price =
        row.data["price"]["micros"].as_i64().map(|micros| format!(" about ${:.2} an hour", micros as f64 / 1e6)).unwrap_or_default();
    let told = phones(row, said.as_ref(), goes_off(state, row.id)).into_iter().map(|phone| {
        let sandbox = phone.sandbox.as_ref();
        let mut told = json!({
            "id": phone.id, "name": phone.name, "machine": sandbox.map(|sandbox| &sandbox.name), "system": phone.version,
            "state": agent::state_of(phone.state),
        });
        if phone.state != PhoneState::Starting && sandbox.is_some_and(|sandbox| sandbox.asleep) {
            told["asleep"] =
                format!("It runs on a cloud Mac that is off. kybern_phone_open starts it, which takes minutes and costs the user{price}.")
                    .into();
        }
        told
    });
    told.collect()
}

/// What the Mac calls this phone of it.
pub fn own_id(row: &SandboxBoxRow, phone: &str) -> Option<String> {
    boxes::own_in(phone).or_else(|| row.data[CHOSEN].as_str()).map(str::to_owned)
}

pub fn theirs(row: &SandboxBoxRow, phone: &str) -> Result<PhoneParams, RpcError> {
    Ok(PhoneParams { phone: own_id(row, phone).ok_or_else(|| RpcError::not_found("the sandbox's phone"))? })
}

pub async fn stop(state: &AppState, row: &SandboxBoxRow, phone: &str) -> Result<(), RpcError> {
    boxes::call(state, row.id, PhonesStop::NAME, &theirs(row, phone)?).await?;
    rest(state, row.id).await
}

/// The connection for an agent that opens `phone`, whose Mac is started for it. `None`: it still starts.
pub async fn link_for_agent(state: &AppState, box_id: Uuid, phone: Option<&str>) -> Result<Option<Arc<Link>>> {
    let mut changes = state.sandboxes.subscribe_ahead();
    let mut asked = ahead::is_making(&state.store, box_id);
    loop {
        let row = state.store.sandbox_box(box_id)?.filter(|row| row.deleted_at.is_none()).ok_or_else(|| anyhow!("This phone is gone."))?;
        let stage = ahead::stage(&row);
        if let (Some(SandboxAheadStage::Ready), Some(link)) = (stage, state.sandboxes.open_link(box_id)) {
            return Ok(Some(link));
        }
        if stage == Some(SandboxAheadStage::Failed) {
            // Only a person tries again what failed: an agent would, as often as it calls.
            let problem = ahead::problem(&row).unwrap_or_else(super::box_gone);
            bail!("The iPhone didn't start. {} The user can start it in the Phone panel.", super::worker::words(&problem));
        }
        if stage == Some(SandboxAheadStage::Making) {
            asked = true;
            if let Err(RecvError::Closed) = changes.recv().await {
                return Ok(None);
            }
        } else if !asked {
            start(state, box_id, phone).await.map_err(|error| anyhow!(words(&error)))?;
            asked = true;
        } else {
            return Ok(None);
        }
    }
}

fn words(error: &RpcError) -> String {
    error.problem().map_or_else(|| error.message.clone(), |problem| super::worker::words(&problem))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_mac_runs_only_for_somebody_who_uses_it() {
        let start: DateTime<Utc> = "2027-01-01T12:00:00Z".parse().unwrap();
        let at = |minutes: i64| start + Duration::minutes(minutes);
        let thread = Uuid::now_v7();
        let (rests, works) = (|_: ThreadId| false, |_: ThreadId| true);
        let mut used = Use::new(start);
        assert!(used.is_needed(at(2), rests), "whoever asked for it is on the way");
        assert!(!used.is_needed(at(3), rests), "nobody came");
        used.watching = 1;
        assert!(used.is_needed(at(29), rests));
        assert!(!used.is_needed(at(30), works), "the panel was left open");
        used.touched = at(20);
        assert!(used.is_needed(at(49), rests));
        (used.watching, used.left) = (0, at(40));
        assert!(used.is_needed(at(42), rests) && !used.is_needed(at(43), rests), "they looked away");
        used.agents.insert(thread, at(50));
        assert!(used.is_needed(at(59), works), "it builds");
        assert!(!used.is_needed(at(60), works) && !used.is_needed(at(53), rests), "its turn ended");
        used.over = true;
        assert!(!used.is_needed(at(50), works), "its last phone is off");
    }
}
