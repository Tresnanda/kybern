//! Threads whose agent runs in a sandbox: a cloud computer ("box") on the user's own account.
//!
//! This machine, the home machine, owns the threads and keeps the full copy. A restricted Kybern daemon in the box runs
//! the agents. The design, the rule for what is forwarded, and what a box may send are in `docs/design/sandboxes.md`.
//!
//! ```text
//! orchestrator ── message_waits / want ──> Sandboxes ── one BoxHandle per box ──> worker (gets the box, holds the link)
//! rpc, http ───── link ──────────────────>             one Place per thread ──> place::run (events in, messages out)
//! ```

// A `Problem` is large, and only travels when something failed.
#![allow(clippy::result_large_err, clippy::large_enum_variant)]

pub mod agent_apps;
pub mod ahead;
pub mod allow;
pub mod box_mode;
mod box_push;
pub mod box_work;
pub mod calls;
pub mod chips;
pub mod cost;
pub mod disk;
#[cfg(test)]
// Some of its helpers are for tests that need Unix.
#[cfg_attr(not(unix), allow(dead_code))]
pub mod fake;
pub mod fill;
pub mod forward;
pub mod home_copy;
pub mod http;
pub mod install;
pub mod keep;
mod leave_out;
pub mod left;
pub mod life;
pub mod link;
pub mod list;
pub mod models;
pub mod names;
mod patrol;
mod paused;
pub mod phone_host;
pub mod place;
mod power_loss;
pub mod prepare;
mod probe;
pub mod project;
pub mod project_files;
pub mod pull_request;
pub mod push;
pub mod recover;
pub mod renew;
mod runs_programs;
pub mod save;
#[allow(dead_code)]
pub mod service;
pub mod services;
pub mod setup;
pub mod shared;
pub mod sign_in;
pub mod sizes;
pub mod skills;
mod stages;
pub mod systems;
#[cfg(test)]
mod tests;
#[cfg_attr(any(test, not(target_os = "linux")), allow(dead_code))]
mod visitor;
pub mod worker;

use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use std::time::Duration;

use kybern_protocol::*;
use kybern_store::{BoxThreadRow, SandboxBoxRow, Store};
use tokio::sync::{Notify, mpsc, oneshot, watch};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use link::Link;
use service::{SandboxService, ServiceError, ServiceErrorKind};

use crate::state::AppState;
use crate::ws_lanes;

/// Every wait of the connection, so tests can run on short ones.
#[derive(Debug, Clone)]
pub struct SandboxTiming {
    /// One attempt to connect to a box daemon.
    pub connect: Duration,
    /// One call to a box daemon.
    pub call: Duration,
    /// The wait before a call is made again that a box had no room for. It is given up after `call`.
    pub no_room: Duration,
    pub ping_every: Duration,
    /// Nothing arrived for this long: the connection is dead.
    pub dead_after: Duration,
    /// The wait before the second attempt; it doubles up to `longest_retry`.
    pub first_retry: Duration,
    pub longest_retry: Duration,
    /// Failed attempts in a row before the thread says so.
    pub tries: u32,
    /// How long a request waits for a box that has to wake.
    pub wake: Duration,
    /// How long a request that must not wake a box waits for a connection that is just coming back.
    pub look: Duration,
}

impl Default for SandboxTiming {
    fn default() -> Self {
        Self {
            connect: Duration::from_secs(15),
            call: Duration::from_secs(60),
            no_room: Duration::from_millis(ws_lanes::RETRY_AFTER_MS),
            ping_every: Duration::from_secs(20),
            dead_after: Duration::from_secs(60),
            first_retry: Duration::from_secs(1),
            longest_retry: Duration::from_secs(60),
            tries: 8,
            wake: Duration::from_secs(45),
            look: Duration::from_secs(5),
        }
    }
}

/// How far a thread's connection to its box is.
#[derive(Clone, Default)]
pub enum Ready {
    #[default]
    Down,
    /// Its events are up to date and the box takes requests for it.
    Up(Arc<Link>),
    Failed(Box<Problem>),
}

/// One thread in a box.
pub struct Place {
    pub thread_id: ThreadId,
    pub box_id: Uuid,
    ready: watch::Sender<Ready>,
    /// Something may be waiting for the box: a message, or a changed model.
    changed: Notify,
    /// Held while a message goes to the box, so it is not changed or removed here at the same time.
    pub delivery: tokio::sync::Mutex<()>,
    /// The thread left the box, which goes on without it.
    left: CancellationToken,
    /// It waits until the box's daemon is the installed one ([`renew`]).
    updating: AtomicBool,
}

type Slept = Result<(), Box<Problem>>;

/// One box, for its worker.
pub struct BoxHandle {
    pub id: Uuid,
    places: Mutex<Vec<Arc<Place>>>,
    /// Something needs the box: wake it.
    wanted: AtomicBool,
    /// How many requests wait for the connection.
    waiting: AtomicUsize,
    /// Connect to it if it is awake.
    look: AtomicBool,
    nudge: Notify,
    /// The box is gone, and nothing is left to do for it.
    ended: AtomicBool,
    /// Who asked for the box to sleep, and waits for it.
    sleep: Mutex<Option<oneshot::Sender<Slept>>>,
    /// The connection to it, while there is one. A place has it only once its thread is open in the box.
    link: Mutex<Option<Arc<Link>>>,
    /// The last look at the box got no answer. Its connection can stay open after the box stopped.
    silent: AtomicBool,
    /// Its daemon is older than the program installed in it.
    older: Mutex<Option<renew::Older>>,
    /// Connect to it again, so that such a daemon gives way.
    renew: AtomicBool,
}

impl BoxHandle {
    pub fn places(&self) -> Vec<Arc<Place>> {
        lock(&self.places).clone()
    }

    /// The open connection to the box.
    fn link(&self) -> Option<Arc<Link>> {
        lock(&self.link).clone().filter(|link| link.is_open())
    }

    /// Something needs the box. What failed before is tried again.
    fn want(&self) {
        for place in lock(&self.places).iter() {
            place.ready.send_if_modified(|ready| {
                let failed = matches!(ready, Ready::Failed(_));
                if failed {
                    *ready = Ready::Down;
                }
                failed
            });
            place.changed.notify_one();
        }
        self.wanted.store(true, Ordering::SeqCst);
        self.nudge.notify_one();
    }
}

/// One request that waits for the connection.
struct Waiter<'a>(&'a AtomicUsize);

impl<'a> Waiter<'a> {
    fn new(waiting: &'a AtomicUsize) -> Self {
        waiting.fetch_add(1, Ordering::SeqCst);
        Self(waiting)
    }
}

impl Drop for Waiter<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Whether each of these agents has a sign-in for a box, in their order.
type HasSignIns =
    Box<dyn Fn(Vec<ProviderKind>, SandboxBoxRow) -> futures::future::BoxFuture<'static, Vec<Result<(), Box<Problem>>>> + Send + Sync>;

/// Gives a message to the turn that runs in a box ([`place::steer`]).
type Steer = Box<dyn Fn(methods::QueuedMessage) -> futures::future::BoxFuture<'static, anyhow::Result<Option<TurnId>>> + Send + Sync>;

type OpenService = Box<dyn Fn(&str) -> Result<Arc<dyn SandboxService>, ServiceError> + Send + Sync>;

#[cfg(test)]
type TestKinds = Arc<dyn Fn() -> Vec<Box<dyn service::SandboxServiceKind>> + Send + Sync>;

/// The boxes this machine works with, and the services they are at.
pub struct Sandboxes {
    /// What gets boxes ready for their projects.
    pub preparing: prepare::Preparing,
    pub costs: cost::Costs,
    /// Finds boxes that run although Kybern put them to sleep.
    patrol: patrol::Patrol,
    /// What the user's machines tell each other about them.
    pub shared: shared::Shared,
    /// What agents in boxes have this machine do.
    pub calls: calls::Calls,
    /// What the Macs that run are used for.
    pub macs: phone_host::Macs,
    timing: RwLock<SandboxTiming>,
    /// Opens the account connected at a service, with the key this machine has now.
    open: OnceLock<OpenService>,
    has_sign_ins: OnceLock<HasSignIns>,
    steer: OnceLock<Steer>,
    /// Held while an agent's sandbox is chosen and its thread gets its place there, so that limits hold and several
    /// agents that start at once get the same one.
    pub choosing: tokio::sync::Mutex<()>,
    /// Held while the outcome of an agent in a sandbox is taken in, so that it is taken once.
    pub settling: tokio::sync::Mutex<()>,
    /// What clients show about the sandboxes of a thread's agents.
    agents: tokio::sync::broadcast::Sender<SandboxAgentsSummary>,
    /// The list of the sandboxes themselves.
    list: list::Listed,
    /// The sandboxes made ahead of time that changed.
    ahead: tokio::sync::broadcast::Sender<SandboxAhead>,
    /// Accounts used in place of those, in tests.
    services: RwLock<BTreeMap<String, Arc<dyn SandboxService>>>,
    boxes: Mutex<HashMap<Uuid, Arc<BoxHandle>>>,
    /// Whose terminal is whose, for the ones in boxes that a client asked about.
    terminals: Mutex<HashMap<TerminalId, ThreadId>>,
    /// New handles, for [`run`] to start their workers.
    born: mpsc::UnboundedSender<Arc<BoxHandle>>,
    unborn: Mutex<Option<mpsc::UnboundedReceiver<Arc<BoxHandle>>>>,
    /// What happened to the boxes, for the [`keep`]er.
    notes: mpsc::UnboundedSender<keep::Note>,
    unread: Mutex<Option<mpsc::UnboundedReceiver<keep::Note>>>,
    /// Held while a thread gets a new box, so that it gets one.
    reviving: Mutex<()>,
    /// Held from the choice of a box's name until it is stored, so that no two get the same.
    naming: Mutex<()>,
    /// Held while a failed thread is tried again or moves to this machine: it does one of them.
    pub moving: tokio::sync::Mutex<()>,
    /// The services whose key is being checked in the background, and whether a new key arrived meanwhile.
    checking: Mutex<HashMap<String, bool>>,
    /// The services, as tests have them.
    #[cfg(test)]
    kinds: Mutex<Option<TestKinds>>,
    /// Time that tests let pass.
    #[cfg(test)]
    passed: Mutex<chrono::Duration>,
    /// Free space on the disk, as tests want it.
    #[cfg(test)]
    pub free: Mutex<Option<u64>>,
    /// In a box: what it says about its disk, as tests want it.
    #[cfg(test)]
    pub box_disk: Mutex<Option<BoxDisk>>,
    /// In a box: how many seconds ago a person did something there, as tests want it.
    #[cfg(test)]
    pub visitor: Mutex<Option<u64>>,
    /// In a box: it takes no notice of a part of a request that came after it.
    #[cfg(test)]
    pub knows_no_bundles: AtomicBool,
}

impl Default for Sandboxes {
    fn default() -> Self {
        let (born, unborn) = mpsc::unbounded_channel();
        let (notes, unread) = mpsc::unbounded_channel();
        Self {
            preparing: Default::default(),
            costs: Default::default(),
            patrol: Default::default(),
            shared: Default::default(),
            calls: Default::default(),
            macs: Default::default(),
            timing: RwLock::default(),
            open: OnceLock::new(),
            has_sign_ins: OnceLock::new(),
            steer: OnceLock::new(),
            choosing: Default::default(),
            settling: Default::default(),
            agents: tokio::sync::broadcast::channel(64).0,
            list: Default::default(),
            ahead: tokio::sync::broadcast::channel(64).0,
            services: RwLock::default(),
            boxes: Mutex::default(),
            terminals: Mutex::default(),
            born,
            unborn: Mutex::new(Some(unborn)),
            notes,
            unread: Mutex::new(Some(unread)),
            reviving: Mutex::default(),
            naming: Mutex::default(),
            moving: Default::default(),
            checking: Mutex::default(),
            #[cfg(test)]
            kinds: Mutex::default(),
            #[cfg(test)]
            passed: Mutex::default(),
            #[cfg(test)]
            free: Mutex::default(),
            #[cfg(test)]
            box_disk: Mutex::default(),
            #[cfg(test)]
            visitor: Mutex::default(),
            #[cfg(test)]
            knows_no_bundles: AtomicBool::new(false),
        }
    }
}

// The idle timer (2b) will call `sleep`; until then only tests do more than archive a thread.
#[cfg_attr(not(test), allow(dead_code))]
impl Sandboxes {
    /// Use this account at its service, whatever is connected.
    pub fn connect_service(&self, service: Arc<dyn SandboxService>) {
        write(&self.services).insert(service.id().to_string(), service);
        self.look_again();
    }

    /// Check keys with these services in place of the real ones.
    #[cfg(test)]
    pub fn use_kinds(&self, kinds: TestKinds) {
        *lock(&self.kinds) = Some(kinds);
    }

    #[cfg(test)]
    pub fn test_kinds(&self) -> Option<Vec<Box<dyn service::SandboxServiceKind>>> {
        lock(&self.kinds).as_ref().map(|kinds| kinds())
    }

    pub fn set_timing(&self, timing: SandboxTiming) {
        *write(&self.timing) = timing;
    }

    /// Put a box to sleep now. Every thread in it shows as asleep; the next message or request that needs it wakes it.
    pub async fn sleep(&self, box_id: Uuid) -> Result<(), Box<Problem>> {
        let Some(handle) = lock(&self.boxes).get(&box_id).cloned() else { return Err(box_gone().into()) };
        let (done, outcome) = oneshot::channel();
        *lock(&handle.sleep) = Some(done);
        handle.nudge.notify_one();
        outcome.await.unwrap_or_else(|_| Err(unreachable("the box is busy").into()))
    }
}

impl Sandboxes {
    pub fn timing(&self) -> SandboxTiming {
        self.timing.read().unwrap_or_else(|poisoned| poisoned.into_inner()).clone()
    }

    /// How connected accounts are opened ([`services::connect::open`]).
    pub fn open_services_with(&self, open: OpenService) {
        let _ = self.open.set(open);
    }

    /// The connected account at a service, opened again each time: the key can change on another machine.
    pub fn service(&self, id: &str) -> Result<Arc<dyn SandboxService>, ServiceError> {
        if let Some(service) = self.services.read().unwrap_or_else(|poisoned| poisoned.into_inner()).get(id) {
            return Ok(service.clone());
        }
        match self.open.get() {
            Some(open) => open(id),
            None => Err(ServiceError::new(ServiceErrorKind::NotConnected, "no sandbox service is connected")),
        }
    }

    /// Whether `id` has a connected account: this machine has its key, also one another machine sent and nobody
    /// checked here yet. The one test every caller uses; what the store knows about the account doesn't count.
    pub fn is_connected(&self, id: &str) -> bool {
        self.service(id).is_ok()
    }

    /// The services with a connected account ([`Self::is_connected`]), in the order clients list them.
    pub fn connected(&self) -> Vec<String> {
        self.accounts().iter().map(|service| service.id().to_string()).collect()
    }

    /// A check of `service`'s key is to start. False when one runs already: that one checks once more when it ends.
    pub fn start_check(&self, service: &str) -> bool {
        let mut checking = lock(&self.checking);
        match checking.get_mut(service) {
            Some(again) => {
                *again = true;
                false
            }
            None => {
                checking.insert(service.to_string(), false);
                true
            }
        }
    }

    /// A check of `service`'s key ended. True when it is to run once more.
    pub fn check_again(&self, service: &str) -> bool {
        let mut checking = lock(&self.checking);
        match checking.get_mut(service) {
            Some(again) if *again => {
                *again = false;
                true
            }
            _ => {
                checking.remove(service);
                false
            }
        }
    }

    /// Whether `agent` could sign in in this box, or in one that would be made for it. The problem says what is missing.
    pub async fn has_sign_in(&self, agent: ProviderKind, row: SandboxBoxRow) -> Result<(), Box<Problem>> {
        self.have_sign_ins(vec![agent], row).await.pop().unwrap_or_else(|| Err(unreachable("sandboxes aren't running yet").into()))
    }

    /// The same for several agents, with one question to the service. Empty before sandboxes run.
    pub async fn have_sign_ins(&self, agents: Vec<ProviderKind>, row: SandboxBoxRow) -> Vec<Result<(), Box<Problem>>> {
        match self.has_sign_ins.get() {
            Some(ask) => ask(agents, row).await,
            None => Vec::new(),
        }
    }

    /// Put a message of this machine's own into the turn that runs in the box of its thread. The turn that took it, or
    /// `None`: it waits in the queue. `Err`: it can't be steered, and nothing was done with it.
    pub async fn steer(&self, message: methods::QueuedMessage) -> anyhow::Result<Option<TurnId>> {
        self.steer.get().ok_or_else(|| anyhow::anyhow!("sandboxes aren't running yet"))?(message).await
    }

    pub fn subscribe_agents(&self) -> tokio::sync::broadcast::Receiver<SandboxAgentsSummary> {
        self.agents.subscribe()
    }

    /// Says when `sandboxes.list` answers something else.
    pub fn subscribe_list(&self) -> tokio::sync::watch::Receiver<()> {
        self.list.subscribe()
    }

    pub fn agents_watched(&self) -> bool {
        self.agents.receiver_count() > 0
    }

    pub fn agents_changed(&self, summary: SandboxAgentsSummary) {
        let _ = self.agents.send(summary);
    }

    pub fn subscribe_ahead(&self) -> tokio::sync::broadcast::Receiver<SandboxAhead> {
        self.ahead.subscribe()
    }

    /// The sizes the account at `service` can have now, with their prices.
    pub async fn sizes(&self, service: &str) -> Result<Vec<SandboxSizeInfo>, Problem> {
        let told = |error: ServiceError| error.problem(services::name(service));
        let facts = self.service(service).map_err(told)?.sizes().await.map_err(told)?;
        Ok(sizes::offered(&facts))
    }

    /// The same for a new one with this system: an iPhone's Mac is none of the usual ones.
    pub async fn sizes_for(&self, service: &str, system: Option<SandboxSystem>) -> Result<Vec<SandboxSizeInfo>, Problem> {
        if system != Some(SandboxSystem::Iphone) {
            return self.sizes(service).await;
        }
        let told = |error: ServiceError| error.about(SandboxSystem::Iphone).problem(services::name(service));
        let mac = self.service(service).map_err(told)?.mac().await.map_err(told)?;
        Ok(vec![sizes::info(&mac, true)])
    }

    /// An account was connected: boxes that waited for it carry on.
    pub fn look_again(&self) {
        for handle in lock(&self.boxes).values() {
            handle.look.store(true, Ordering::SeqCst);
            handle.nudge.notify_one();
        }
    }

    /// Follow a thread that was placed in a box. The first one of a box starts its worker.
    pub fn add(&self, box_id: Uuid, thread_id: ThreadId, wanted: bool) {
        let place = Arc::new(Place {
            thread_id,
            box_id,
            ready: watch::Sender::default(),
            changed: Notify::new(),
            delivery: tokio::sync::Mutex::default(),
            left: CancellationToken::new(),
            updating: AtomicBool::new(false),
        });
        let mut boxes = lock(&self.boxes);
        let handle = self.handle(&mut boxes, box_id);
        let mut places = lock(&handle.places);
        if places.iter().all(|place| place.thread_id != thread_id) {
            places.push(place);
        }
        drop(places);
        if wanted { handle.want() } else { handle.nudge.notify_one() }
    }

    /// Follow a box that no thread is in yet.
    fn add_alone(&self, box_id: Uuid, wanted: bool) {
        let handle = self.handle(&mut lock(&self.boxes), box_id);
        if wanted { handle.want() } else { handle.nudge.notify_one() }
    }

    fn handle(&self, boxes: &mut HashMap<Uuid, Arc<BoxHandle>>, box_id: Uuid) -> Arc<BoxHandle> {
        let new = || {
            let handle = Arc::new(BoxHandle {
                id: box_id,
                places: Mutex::default(),
                wanted: AtomicBool::new(false),
                waiting: AtomicUsize::new(0),
                look: AtomicBool::new(true),
                nudge: Notify::new(),
                ended: AtomicBool::new(false),
                sleep: Mutex::default(),
                link: Mutex::default(),
                silent: AtomicBool::new(false),
                older: Mutex::default(),
                renew: AtomicBool::new(false),
            });
            let _ = self.born.send(handle.clone());
            handle
        };
        boxes.entry(box_id).or_insert_with(new).clone()
    }

    /// The box is gone: nothing follows it any more.
    fn forget(&self, box_id: Uuid) {
        if let Some(handle) = lock(&self.boxes).remove(&box_id) {
            handle.ended.store(true, Ordering::SeqCst);
            handle.nudge.notify_one();
        }
    }

    /// One thread left a box that others still use.
    fn leave(&self, box_id: Uuid, thread_id: ThreadId) {
        let Some(handle) = lock(&self.boxes).get(&box_id).cloned() else { return };
        lock(&handle.places).retain(|place| {
            if place.thread_id == thread_id {
                place.left.cancel();
                place.ready.send_replace(Ready::Failed(box_gone().into()));
            }
            place.thread_id != thread_id
        });
        // The box forgets the sign-in of an agent that no thread left there uses.
        self.sign_ins_changed();
    }

    fn take_notes(&self) -> Option<mpsc::UnboundedReceiver<keep::Note>> {
        lock(&self.unread).take()
    }

    pub fn reviving(&self) -> std::sync::MutexGuard<'_, ()> {
        lock(&self.reviving)
    }

    pub fn naming(&self) -> std::sync::MutexGuard<'_, ()> {
        lock(&self.naming)
    }

    /// The time by which boxes are kept, put to sleep and deleted.
    pub fn now(&self) -> chrono::DateTime<chrono::Utc> {
        #[cfg(test)]
        return chrono::Utc::now() + *lock(&self.passed);
        #[cfg(not(test))]
        chrono::Utc::now()
    }

    /// Let `time` pass, as far as [`Self::now`] goes, and look at every box.
    #[cfg(test)]
    pub fn pass(&self, time: chrono::Duration) {
        *lock(&self.passed) += time;
        let _ = self.notes.send(keep::Note::Look);
    }

    /// The thread's place, while its box exists.
    pub fn place(&self, thread_id: ThreadId) -> Option<Arc<Place>> {
        self.find(thread_id).map(|(_, place)| place)
    }

    fn find(&self, thread_id: ThreadId) -> Option<(Arc<BoxHandle>, Arc<Place>)> {
        lock(&self.boxes).values().find_map(|handle| {
            let place = lock(&handle.places).iter().find(|place| place.thread_id == thread_id).cloned()?;
            Some((handle.clone(), place))
        })
    }

    /// A message waits for the box of `thread_id`.
    pub fn message_waits(&self, thread_id: ThreadId) {
        if let Some((handle, _)) = self.find(thread_id) {
            self.tell(handle.id, life::Event::Needed(thread_id));
            handle.want();
        }
    }

    /// The thread's model, effort or permission mode changed. The box learns it when it is awake.
    pub fn choice_changed(&self, thread_id: ThreadId) {
        if let Some((_, place)) = self.find(thread_id) {
            place.changed.notify_one();
        }
    }

    /// A sign-in for sandboxes or the GitHub login changed here, or a thread stopped using its box: tell the boxes that
    /// are connected, and try the threads again that wait for a sign-in. The others learn it when they connect.
    pub fn sign_ins_changed(&self) {
        // Whether new sandboxes are copies of a prepared box can have changed with them.
        self.preparing.sign_ins_changed();
        for handle in lock(&self.boxes).values() {
            let mut waits = false;
            for place in handle.places() {
                // Nothing was even made for it.
                waits |= matches!(&*place.ready.borrow(), Ready::Failed(problem) if problem.subject.as_deref() == Some(sandbox_subjects::AGENT_SIGNED_OUT));
                place.changed.notify_one();
            }
            if waits {
                handle.want();
            }
        }
    }

    /// Every connected account that can be opened now.
    pub fn accounts(&self) -> Vec<Arc<dyn SandboxService>> {
        let mut ids: Vec<String> = services::kinds().iter().map(|kind| kind.id().to_string()).collect();
        for id in self.services.read().unwrap_or_else(|poisoned| poisoned.into_inner()).keys() {
            if !ids.contains(id) {
                ids.push(id.clone());
            }
        }
        ids.iter().filter_map(|id| self.service(id).ok()).collect()
    }

    /// The connection to a box, if there is one now.
    pub fn open_link(&self, box_id: Uuid) -> Option<Arc<Link>> {
        lock(&self.boxes).get(&box_id)?.link()
    }

    /// The connection to a box whose phone somebody needs, which is woken for it, also when no thread is in it. `None`: it isn't
    /// there yet.
    pub async fn wake_box(&self, box_id: Uuid) -> Option<Arc<Link>> {
        let handle = lock(&self.boxes).get(&box_id).cloned()?;
        let _waits = Waiter::new(&handle.waiting);
        if handle.link().is_none() {
            handle.want();
        }
        let there = async {
            loop {
                if let Some(link) = handle.link() {
                    return link;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        };
        tokio::time::timeout(self.timing().wake, there).await.ok()
    }

    /// The connection for a request about `thread_id`. With `wake` a sleeping box is woken for it; without, a box that
    /// isn't awake is an answer, given at once.
    pub async fn link(&self, store: &Store, thread_id: ThreadId, wake: bool) -> Result<Arc<Link>, Box<Problem>> {
        let Some((handle, place)) = self.find(thread_id) else { return Err(box_gone().into()) };
        let mut ready = place.ready.subscribe();
        if let Ready::Up(link) = &*ready.borrow()
            && link.is_open()
        {
            return Ok(link.clone());
        }
        let timing = self.timing();
        let _waits = wake.then(|| Waiter::new(&handle.waiting));
        let wait = if wake {
            handle.want();
            timing.wake
        } else {
            match store.sandbox_box(place.box_id) {
                Ok(Some(row)) if row.state == SandboxBoxState::Awake => timing.look,
                Ok(Some(row)) if row.state == SandboxBoxState::Starting => return Err(starting().into()),
                _ => return Err(asleep().into()),
            }
        };
        let up = ready.wait_for(|ready| match ready {
            Ready::Down => false,
            Ready::Up(link) => link.is_open(),
            Ready::Failed(_) => true,
        });
        match tokio::time::timeout(wait, up).await {
            Ok(Ok(ready)) => match &*ready {
                Ready::Up(link) => Ok(link.clone()),
                Ready::Failed(problem) => Err(problem.clone()),
                Ready::Down => Err(unreachable("the sandbox isn't connected").into()),
            },
            _ => Err(unreachable("the sandbox didn't connect in time").into()),
        }
    }
}

/// Keep a worker for every box, from the daemon's start until it stops. A box that sleeps is left asleep.
pub async fn run(state: AppState) {
    let Some(mut unborn) = lock(&state.sandboxes.unborn).take() else { return };
    let weak = Arc::downgrade(&state.inner);
    let _ = state.sandboxes.has_sign_ins.set(Box::new(move |agents, row| {
        let weak = weak.clone();
        Box::pin(async move {
            let Some(inner) = weak.upgrade() else { return Vec::new() };
            sign_in::give::could_sign_in(&AppState { inner }, &agents, &row).await
        })
    }));
    let weak = Arc::downgrade(&state.inner);
    let _ = state.sandboxes.steer.set(Box::new(move |message| {
        let weak = weak.clone();
        Box::pin(async move {
            let inner = weak.upgrade().ok_or_else(|| anyhow::anyhow!("Kybern is stopping"))?;
            place::steer(&AppState { inner }, message).await
        })
    }));
    services::connect::check_at_start(&state);
    match state.store.sandbox_boxes() {
        Ok(boxes) => {
            for row in boxes {
                names::fill_in(&state, &row);
                if ahead::is_ahead(&row) {
                    phone_host::forget_start(&state, &row);
                    state.sandboxes.add_alone(row.id, ahead::is_making(&state.store, row.id));
                }
                for place in state.store.sandbox_box_threads(row.id).unwrap_or_default() {
                    // The daemon stopped while the thread was made.
                    if !matches!(state.store.thread_get(place.thread_id), Ok(Some(_))) {
                        continue;
                    }
                    state.sandboxes.add(row.id, place.thread_id, place::has_waiting(&state.store, place.thread_id));
                }
            }
        }
        Err(error) => tracing::error!(target: "kybern::sandbox", %error, "could not read the sandboxes"),
    }
    let mut workers = tokio::task::JoinSet::new();
    workers.spawn(shared::run(state.clone()));
    workers.spawn(list::run(state.clone()));
    let mut settings = state.settings.subscribe();
    let mut limit = state.settings.get().sandboxes.monthly_limit;
    loop {
        tokio::select! {
            changed = settings.recv() => {
                if matches!(changed, Err(tokio::sync::broadcast::error::RecvError::Closed)) {
                    break;
                }
                let now = state.settings.get().sandboxes.monthly_limit;
                if now != limit {
                    limit = now;
                    cost::look_again(&state.orchestrator);
                }
            }
            _ = state.shutdown.cancelled() => break,
            handle = unborn.recv() => match handle {
                Some(handle) => drop(workers.spawn(worker::work(state.clone(), handle))),
                None => break,
            },
            Some(_) = workers.join_next() => {}
        }
    }
    // Every worker watches the same token.
    while workers.join_next().await.is_some() {}
}

// ---- where things are in a box ----

/// The folder of a project in its boxes, under the box's `work_dir`.
pub fn project_dir(project: &Project) -> String {
    format!("projects/{}", crate::orchestrator::worktree_label(&project.name))
}

/// The folder of a thread that joins a box: a worktree of its own.
pub fn joined_checkout(thread_id: ThreadId, project_dir: &str) -> String {
    format!("threads/{thread_id}/{}", project_dir.rsplit('/').next().unwrap_or("project"))
}

/// What a thread's place says about its repository, in `BoxThreadRow::data`.
pub fn base_branch(place: &BoxThreadRow) -> Option<String> {
    place.data.get("base_branch")?.as_str().map(str::to_string)
}

/// The box's own facts beside its columns, in `SandboxBoxRow::data`.
pub fn work_dir(row: &SandboxBoxRow) -> Option<String> {
    row.data.get("work_dir")?.as_str().map(str::to_string)
}

pub fn box_project_dir(row: &SandboxBoxRow) -> Option<String> {
    row.data.get("project_dir")?.as_str().map(str::to_string)
}

/// What a sandbox thread has as `Thread.cwd`: a folder that never exists here, so nothing on this machine can take a
/// folder of its own for one in the box. The box's folder is `ThreadSandbox::checkout`.
pub fn home_cwd(root: &Path, thread_id: ThreadId) -> String {
    root.join("sandboxes").join(thread_id.to_string()).to_string_lossy().into_owned()
}

// ---- what people see ----

/// Show what a thread itself does, now that its box can do something.
pub fn working_or_idle(thread: &mut Thread) {
    let working = matches!(thread.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval);
    if let Some(sandbox) = thread.sandbox.as_mut().filter(|sandbox| matches!(sandbox.stage, SandboxStage::Working | SandboxStage::Idle)) {
        set_stage(sandbox, if working { SandboxStage::Working } else { SandboxStage::Idle });
    }
}

pub fn set_stage(sandbox: &mut ThreadSandbox, stage: SandboxStage) {
    if sandbox.stage != stage {
        sandbox.stage = stage;
        sandbox.since = chrono::Utc::now();
    }
    if stage != SandboxStage::Starting {
        sandbox.step = None;
    }
    if stage != SandboxStage::Failed {
        sandbox.problem = None;
    }
}

pub fn asleep() -> Problem {
    Problem::new(ProblemKind::Offline, "the sandbox is asleep")
        .with_subject(sandbox_subjects::ASLEEP)
        .with_copy("This sandbox is asleep", "Send a message to wake it.")
}

fn starting() -> Problem {
    Problem::new(ProblemKind::Offline, "the sandbox is still starting")
        .with_subject(sandbox_subjects::ASLEEP)
        .with_copy("This sandbox is still starting", "Try again in a moment.")
}

pub fn off() -> Problem {
    Problem::new(ProblemKind::Permission, "sandboxes are turned off")
        .with_subject(sandbox_subjects::OFF)
        .with_copy("Sandboxes are turned off", "Turn them on in Settings → Sandboxes, then try again.")
        .with_action(settings_action("Open Settings"))
}

/// Kybern couldn't get a box ready, whatever its service did.
pub fn not_ready(detail: impl Into<String>) -> Problem {
    Problem::new(ProblemKind::Internal, detail)
        .with_subject(sandbox_subjects::NOT_READY)
        .with_copy("Kybern couldn't get this sandbox ready", "Try again; your messages are kept.")
        .with_action(retry_action())
        .with_secondary(run_here_action())
}

/// Free space that nothing from a sandbox may use up: this machine needs some to work at all.
const KEPT_FREE: u64 = 2 * 1024 * 1024 * 1024;

/// Whether `bytes` more from a sandbox fit on this machine's disk.
pub fn has_room(state: &AppState, bytes: u64) -> Result<(), Box<Problem>> {
    let free = crate::storage::free_disk_bytes(&state.paths.root.join("state"));
    #[cfg(test)]
    let free = lock(&state.sandboxes.free).or(free);
    if free.is_none_or(|free| free.saturating_sub(bytes) >= KEPT_FREE) {
        return Ok(());
    }
    let problem = not_ready("less than 2 GiB would stay free on the disk of this computer")
        .with_copy("This computer is almost out of disk space", "Free up some space, then try again. The work is still in the sandbox.");
    Err(Box::new(problem))
}

pub fn unreachable(detail: impl Into<String>) -> Problem {
    Problem::new(ProblemKind::Offline, detail)
        .with_subject(sandbox_subjects::UNREACHABLE)
        .with_copy("This sandbox can't be reached", "Kybern keeps trying, and your messages are kept.")
        .with_action(retry_action())
        .with_secondary(run_here_action())
}

pub fn box_gone() -> Problem {
    Problem::new(ProblemKind::NotFound, "the sandbox no longer exists")
        .with_subject(sandbox_subjects::BOX_GONE)
        .with_copy("This sandbox no longer exists", "Send a message to continue this thread in a new one.")
}

pub fn unsupported(detail: impl Into<String>) -> Problem {
    Problem::new(ProblemKind::InvalidInput, detail)
        .with_subject(sandbox_subjects::UNSUPPORTED)
        .with_copy("This isn't possible in a sandbox yet", "Use a thread without a sandbox for it.")
}

pub fn retry_action() -> ProblemAction {
    ProblemAction::new(SANDBOX_RETRY_ACTION, "Try again")
}

pub fn run_here_action() -> ProblemAction {
    ProblemAction::new(SANDBOX_RUN_HERE_ACTION, "Run on this computer")
}

/// Settings → Sandboxes.
pub fn settings_action(label: &str) -> ProblemAction {
    ProblemAction::new(SANDBOX_SETTINGS_ACTION, label)
}

/// `problem` as a thread shows it: with the fix first if there is one, then "Try again", then "Run on this computer".
/// Every problem of a thread has words, also one that only this machine's own store can have.
pub fn for_thread(problem: &Problem) -> Problem {
    let mut problem = match problem.title {
        Some(_) => problem.clone(),
        None => not_ready(problem.detail.clone().unwrap_or_default()),
    };
    let next = match &problem.action {
        None => {
            problem.action = Some(retry_action());
            run_here_action()
        }
        Some(action) if action.id == SANDBOX_RETRY_ACTION => run_here_action(),
        Some(_) => retry_action(),
    };
    problem.secondary.get_or_insert(next);
    problem
}

/// A message from outside, for Show details: without what looks like a key or a link.
pub fn told_by_a_service(text: &str) -> String {
    text.lines().map(|line| kybern_drivers::account_auth::redact(&services::http::redact(line))).collect::<Vec<_>>().join("\n")
}

/// `problem` as the answer to a call.
pub fn refusal(problem: &Problem) -> RpcError {
    let code = match problem.kind {
        ProblemKind::Offline => codes::NOT_AVAILABLE,
        ProblemKind::NotFound => codes::NOT_FOUND,
        ProblemKind::InvalidInput => codes::INVALID_PARAMS,
        _ => codes::FORBIDDEN,
    };
    RpcError::new(code, problem.detail.clone().unwrap_or_default()).with_problem(problem)
}

fn lock<T>(shared: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    shared.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn write<T>(shared: &RwLock<T>) -> std::sync::RwLockWriteGuard<'_, T> {
    shared.write().unwrap_or_else(|poisoned| poisoned.into_inner())
}
