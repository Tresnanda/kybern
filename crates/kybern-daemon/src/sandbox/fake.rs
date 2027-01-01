//! A sandbox service for tests. Its boxes are real daemons in box mode, in this process, each with a folder of its own
//! and behind a private address that only the box's link token opens.
//!
//! What real services do to a connection happens on request: the address and token change on every wake, programs are
//! gone after a sleep, killed in the middle of whatever they did, calls fail ([`FakeService::fail`]), and the connection ends anywhere ([`Wire::cut_after`]).
//! [`Wire::tamper`] is a box that lies: it changes what the box daemon says on its way to the home machine.
//!
//! The agent in a box is [`Script`]: each line of a message is one thing it does.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine as _;
use kybern_drivers::registry::DriverRegistry;
use kybern_drivers::{AgentDriver, AgentSession, DriverEvent, SessionConfig, SpawnedSession, TurnAnchors};
use kybern_protocol::process::NoWindow;
use kybern_protocol::*;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, watch};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use super::box_mode::{self, BoxStarted};
use super::probe;
use super::renew;
use super::service::*;
use crate::config::Paths;
use crate::network::testutil::TempDir;
use crate::state::AppState;

pub const ID: &str = "fake";

/// The calls a test can make fail or count.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Op {
    Sizes,
    Create,
    Copy,
    State,
    Wake,
    Sleep,
    Delete,
    Run,
    OpenLink,
    GrowDisk,
    List,
    KeepAwake,
    KeepMac,
}

const MACS: [SandboxSystemInfo; 2] = [
    SandboxSystemInfo {
        system: SandboxSystem::Standard,
        in_chats: true,
        min_cpus: None,
        min_memory_mb: None,
        without_service_sign_ins: false,
    },
    SandboxSystemInfo {
        system: SandboxSystem::Iphone,
        in_chats: false,
        min_cpus: None,
        min_memory_mb: None,
        without_service_sign_ins: true,
    },
];

fn mac_size() -> SizeFacts {
    SizeFacts {
        id: "mac-small".into(),
        cpus: 6,
        memory_mb: 12_288,
        disk_gb: None,
        price_micros_per_hour: Some(1_200_000),
        currency: Some("USD".into()),
        default: false,
        mac: true,
    }
}

/// When the run of a new Mac ends.
fn guard(spec: &BoxSpec) -> Option<chrono::DateTime<chrono::Utc>> {
    (spec.system == SandboxSystem::Iphone).then(|| chrono::Utc::now() + MAC_GUARD)
}

pub struct FakeService {
    dir: TempDir,
    pub script: Script,
    /// The boxes run the agents of this machine instead of [`Script`], with the home folder of whoever runs it.
    pub real_agents: std::sync::atomic::AtomicBool,
    boxes: tokio::sync::Mutex<BTreeMap<String, FakeBox>>,
    wires: Mutex<HashMap<Uuid, Arc<Wire>>>,
    failures: Mutex<HashMap<Op, VecDeque<Option<ServiceErrorKind>>>>,
    broken: Mutex<HashMap<Op, ServiceErrorKind>>,
    calls: Mutex<HashMap<Op, usize>>,
    /// The next answers of these are lost: the service did it, and the caller hears nothing.
    unanswered: Mutex<Vec<Op>>,
    holds: Mutex<HashMap<Op, Arc<Hold>>>,
    /// Deletions the service says it made and didn't.
    missed: AtomicUsize,
    capabilities: Mutex<Capabilities>,
    account: Mutex<FakeAccount>,
    /// The saved Mac that new ones start from. Without one none is made.
    saved_mac: AtomicBool,
    /// Its Xcode came without iOS.
    pub mac_without_ios: AtomicBool,
}

/// What the account is signed in to at the service itself.
#[derive(Default)]
struct FakeAccount {
    agents: BTreeSet<ProviderKind>,
    tells: bool,
}

/// A call that a test keeps from ending.
#[derive(Default)]
pub struct Hold {
    reached: tokio::sync::Notify,
    go: tokio::sync::Notify,
}

impl Hold {
    /// Until the service did it. The caller doesn't know yet.
    pub async fn reached(&self) {
        self.reached.notified().await;
    }

    pub fn go(&self) {
        self.go.notify_one();
    }
}

struct FakeBox {
    /// The service's own agent sign-ins it was made with.
    sign_ins: BTreeSet<ProviderKind>,
    spec: BoxSpec,
    dir: PathBuf,
    state: SandboxBoxState,
    daemon: Option<Daemon>,
    /// By the port in the box; gone after a sleep.
    links: HashMap<u16, (PrivateLink, CancellationToken)>,
    wire: Arc<Wire>,
    /// All that its disk has after the next kill ([`FakeService::has_written`]).
    written: Option<PathBuf>,
    /// Why the service put it to sleep by itself ([`FakeService::pauses`]).
    paused: Option<ServiceErrorKind>,
    /// Until when the home machine asked the service to leave it awake.
    lease: Option<chrono::DateTime<chrono::Utc>>,
    /// How often it was given what its system lacks.
    tools: usize,
    /// For a Mac that runs: when its run ends by itself, whatever anybody does but [`SandboxService::keep_mac`].
    ends: Option<chrono::DateTime<chrono::Utc>>,
    /// Since when it runs, if the service is to say it.
    running_since: Option<chrono::DateTime<chrono::Utc>>,
}

/// A box daemon with threads of its own, which end with it as its process would.
struct Daemon {
    id: Uuid,
    state: AppState,
    started: BoxStarted,
    /// The program in the box is a newer one ([`FakeService::is_updated`]).
    older: bool,
    runtime: Option<tokio::runtime::Runtime>,
    #[cfg(unix)]
    _mac: Option<crate::phones::pretend::Mac>,
}

impl Daemon {
    /// None of its code runs any more, whatever it was doing. Nothing is closed, stored or said.
    async fn kill(mut self) {
        let runtime = self.runtime.take().expect("a running daemon");
        tokio::task::spawn_blocking(move || runtime.shutdown_timeout(Duration::from_secs(5))).await.unwrap();
        // The programs in its terminals are processes of their own.
        self.state.terminals.shutdown().await;
    }
}

impl Drop for Daemon {
    fn drop(&mut self) {
        if let Some(runtime) = self.runtime.take() {
            runtime.shutdown_background();
        }
    }
}

impl FakeService {
    pub fn new() -> Arc<Self> {
        let dir = TempDir::new("fake-service");
        std::fs::create_dir_all(dir.path().join("image")).unwrap();
        Arc::new(Self {
            dir,
            script: Script::default(),
            real_agents: Default::default(),
            boxes: Default::default(),
            wires: Default::default(),
            failures: Default::default(),
            broken: Default::default(),
            calls: Default::default(),
            unanswered: Default::default(),
            holds: Default::default(),
            missed: Default::default(),
            capabilities: Mutex::new(Capabilities {
                copy: true,
                sleep: true,
                keep_awake: Some(Duration::from_secs(3600)),
                programs_survive_sleep: false,
                link_survives_sleep: false,
                service_sign_ins: &[],
                names_sign_ins: true,
                sign_ins_bring_others: false,
                activity_probe: None,
                grow_disk: None,
                systems: &[],
            }),
            account: Mutex::default(),
            saved_mac: AtomicBool::new(false),
            mac_without_ios: AtomicBool::new(false),
        })
    }

    /// End every box and remove its files. A test's last step: what the home machine still runs holds on to the service.
    pub fn close(&self) {
        if let Ok(boxes) = self.boxes.try_lock() {
            for one in boxes.values() {
                one.wire.cut();
                if let Some(daemon) = &one.daemon {
                    daemon.state.shutdown.cancel();
                }
            }
        }
        let _ = std::fs::remove_dir_all(self.dir.path());
    }

    /// What every new box starts with on its disk, relative to its `work_dir`.
    pub fn image(&self) -> PathBuf {
        self.dir.path().join("image")
    }

    /// Change what the service says it can do, and does.
    pub fn set_capabilities(&self, change: impl FnOnce(&mut Capabilities)) {
        change(&mut self.capabilities.lock().unwrap());
    }

    /// People can sign in to Claude Code and Codex at the service, and this account is to `agents`. `tells`: it can say so.
    pub fn signs_in(&self, agents: impl IntoIterator<Item = ProviderKind>, tells: bool) {
        self.set_capabilities(|can| can.service_sign_ins = &[ProviderKind::ClaudeCode, ProviderKind::Codex]);
        *self.account.lock().unwrap() = FakeAccount { agents: agents.into_iter().collect(), tells };
    }

    /// The service's own agent sign-ins that a box has.
    pub async fn sign_ins(&self, box_id: Uuid) -> BTreeSet<ProviderKind> {
        let boxes = self.boxes.lock().await;
        boxes.values().find(|one| one.spec.id == box_id).expect("a box").sign_ins.clone()
    }

    /// The account has a saved Mac with Xcode, or has it no more.
    pub fn saves_mac(&self, yes: bool) {
        self.set_capabilities(|can| can.systems = &MACS);
        self.saved_mac.store(yes, Ordering::SeqCst);
    }

    /// Whether this one runs, and costs money.
    #[cfg(unix)]
    pub async fn runs(&self, box_id: Uuid) -> bool {
        self.boxes.lock().await.values().any(|one| one.spec.id == box_id && one.state == SandboxBoxState::Awake)
    }

    /// How many boxes run now.
    #[cfg(unix)]
    pub async fn running(&self) -> usize {
        self.boxes.lock().await.values().filter(|one| one.state == SandboxBoxState::Awake).count()
    }

    /// The next call of `op` fails this way. More calls queue up.
    pub fn fail(&self, op: Op, kind: ServiceErrorKind) {
        self.failures.lock().unwrap().entry(op).or_default().push_back(Some(kind));
    }

    /// Every call of `op` works again.
    pub fn recover(&self, op: Op) {
        self.failures.lock().unwrap().remove(&op);
    }

    /// The next call of `op` works, before the ones that [`Self::fail`].
    pub fn work(&self, op: Op) {
        self.failures.lock().unwrap().entry(op).or_default().push_back(None);
    }

    /// The next call of `op` works, and its answer is lost.
    pub fn lose_answer(&self, op: Op) {
        self.unanswered.lock().unwrap().push(op);
    }

    /// The next call of `op` works, and ends when the test says so.
    pub fn hold(&self, op: Op) -> Arc<Hold> {
        let hold = Arc::new(Hold::default());
        self.holds.lock().unwrap().insert(op, hold.clone());
        hold
    }

    /// The next deletion is answered as made, and the box stays.
    pub fn miss_deletion(&self) {
        self.missed.fetch_add(1, Ordering::SeqCst);
    }

    /// What `op` did is done.
    async fn end(&self, op: Op) -> Result<()> {
        let hold = self.holds.lock().unwrap().remove(&op);
        if let Some(hold) = hold {
            hold.reached.notify_one();
            hold.go.notified().await;
        }
        let mut unanswered = self.unanswered.lock().unwrap();
        match unanswered.iter().position(|one| *one == op) {
            Some(at) => {
                unanswered.remove(at);
                Err(ServiceError::new(ServiceErrorKind::Unreachable, "the answer was lost"))
            }
            None => Ok(()),
        }
    }

    /// A box somebody else made at the same account, with this label. Returns the service's id of it.
    pub async fn stranger(&self, label: Uuid) -> String {
        let spec = BoxSpec {
            id: label,
            name: "a copy".into(),
            labels: Default::default(),
            size: None,
            system: Default::default(),
            service_sign_ins: Default::default(),
            needed_sign_ins: Default::default(),
        };
        let id = format!("stranger-{}", Uuid::now_v7().simple());
        let dir = self.dir.path().join(&id);
        std::fs::create_dir_all(&dir).unwrap();
        let one = FakeBox {
            sign_ins: BTreeSet::new(),
            spec,
            dir,
            state: SandboxBoxState::Asleep,
            daemon: None,
            links: HashMap::new(),
            wire: Default::default(),
            written: None,
            paused: None,
            tools: 0,
            lease: None,
            ends: None,
            running_since: None,
        };
        self.boxes.lock().await.insert(id.clone(), one);
        id
    }

    /// Somebody renames a box at the service.
    pub async fn rename(&self, box_id: Uuid, name: &str) {
        self.boxes.lock().await.values_mut().find(|one| one.spec.id == box_id).expect("a box").spec.name = name.into();
    }

    /// Every call of `op` fails this way, until `None`.
    pub fn breaks(&self, op: Op, kind: Option<ServiceErrorKind>) {
        let mut broken = self.broken.lock().unwrap();
        match kind {
            Some(kind) => drop(broken.insert(op, kind)),
            None => drop(broken.remove(&op)),
        }
    }

    pub fn calls(&self, op: Op) -> usize {
        self.calls.lock().unwrap().get(&op).copied().unwrap_or(0)
    }

    /// The connection to a box, by Kybern's id of it.
    pub fn wire(&self, box_id: Uuid) -> Arc<Wire> {
        self.wires.lock().unwrap().entry(box_id).or_default().clone()
    }

    /// The box's daemon, while it runs.
    pub async fn daemon(&self, box_id: Uuid) -> Option<AppState> {
        let boxes = self.boxes.lock().await;
        boxes.values().find(|one| one.spec.id == box_id)?.daemon.as_ref().map(|daemon| daemon.state.clone())
    }

    /// What the box says about its disk from now on.
    pub async fn disk(&self, box_id: Uuid, free_gb: f64, total_gb: u32) {
        let daemon = self.daemon(box_id).await.expect("a box that runs");
        let disk = kybern_protocol::BoxDisk {
            free_bytes: (free_gb * super::disk::GB as f64) as u64,
            total_bytes: u64::from(total_gb) * super::disk::GB,
        };
        *daemon.sandboxes.box_disk.lock().unwrap() = Some(disk);
    }

    /// What the box was asked for with.
    pub async fn spec(&self, box_id: Uuid) -> BoxSpec {
        let boxes = self.boxes.lock().await;
        boxes.values().find(|one| one.spec.id == box_id).expect("a box").spec.clone()
    }

    /// How often the box was given what its system lacks ([`super::systems::tools_command`]).
    #[cfg(unix)]
    pub async fn tools(&self, box_id: Uuid) -> usize {
        let boxes = self.boxes.lock().await;
        boxes.values().find(|one| one.spec.id == box_id).expect("a box").tools
    }

    /// The box's `work_dir`.
    pub async fn work_dir(&self, box_id: Uuid) -> PathBuf {
        let boxes = self.boxes.lock().await;
        boxes.values().find(|one| one.spec.id == box_id).expect("a box").dir.clone()
    }

    /// Boxes come without agents from now on, and `installer` is what every address answers with. It finds the address
    /// in `$1`. Nothing is fetched while it is `None`.
    pub fn has_no_agents(&self, installer: Option<&str>) {
        let tools = self.dir.path().join("tools");
        std::fs::create_dir_all(&tools).unwrap();
        let answer = match installer {
            Some(installer) => format!("sed \"s,ADDRESS,$address,\" > \"$out\" <<'END'\nset -- ADDRESS\n{installer}\nEND"),
            None => "echo 'curl: (6) Could not resolve host' >&2; exit 6".into(),
        };
        let curl = format!(
            "#!/bin/sh\nwhile [ $# -gt 0 ]; do case \"$1\" in -o) out=\"$2\"; shift ;; https://*) address=\"$1\" ;; esac; shift; done\n{answer}\n"
        );
        kybern_protocol::process::write_executable(&tools.join("curl"), &curl).unwrap();
        *self.script.missing.lock().unwrap() = Some(tools);
    }

    /// What the service hears from the box's probe, which really runs, in an empty environment. `None`: there is none.
    pub async fn probe(&self, box_id: Uuid) -> Option<Value> {
        let folder = self.capabilities().activity_probe?;
        let probe = in_box(&self.work_dir(box_id).await, folder).join(probe::NAME);
        let output = tokio::process::Command::new(probe).no_window().env_clear().output().await.ok()?;
        Some(serde_json::from_slice(&output.stdout).expect("one line of JSON"))
    }

    /// Whether the service leaves a quiet box awake at `at`.
    pub async fn is_busy(&self, box_id: Uuid, at: chrono::DateTime<chrono::Utc>) -> bool {
        let lease = self.boxes.lock().await.values().find(|one| one.spec.id == box_id).expect("a box").lease;
        lease.is_some_and(|until| until > at) || self.probe(box_id).await.is_some_and(|said| said["busy"] == true)
    }

    /// The service puts the box to sleep by itself, as it does when a box is idle.
    pub async fn falls_asleep(&self, box_id: Uuid) {
        let mut boxes = self.boxes.lock().await;
        let one = boxes.values_mut().find(|one| one.spec.id == box_id).expect("a box");
        self.rest(one).await;
    }

    /// The service puts the box to sleep by itself, and says why. Unlike after [`Self::falls_asleep`], it is known that
    /// nobody asked for it.
    pub async fn pauses(&self, box_id: Uuid, why: ServiceErrorKind) {
        self.falls_asleep(box_id).await;
        self.boxes.lock().await.values_mut().find(|one| one.spec.id == box_id).expect("a box").paused = Some(why);
    }

    /// The same behind a gateway that keeps the connection open: nothing ends, and nothing is answered.
    pub async fn pauses_in_silence(&self, box_id: Uuid, why: ServiceErrorKind) {
        let mut boxes = self.boxes.lock().await;
        let one = boxes.values_mut().find(|one| one.spec.id == box_id).expect("a box");
        one.wire.tamper(|_| Vec::new());
        (one.state, one.paused) = (SandboxBoxState::Asleep, Some(why));
    }

    /// Somebody wakes the box at the service itself. `since`: when, as the service says it.
    #[cfg(unix)]
    pub async fn woken_elsewhere(&self, id: &str, since: Option<chrono::DateTime<chrono::Utc>>) {
        let mut boxes = self.boxes.lock().await;
        let one = boxes.get_mut(id).expect("a box");
        (one.state, one.running_since) = (SandboxBoxState::Awake, since);
    }

    /// Whether the box with the service's `id` runs.
    #[cfg(unix)]
    pub async fn is_on(&self, id: &str) -> bool {
        self.boxes.lock().await.get(id).expect("a box").state == SandboxBoxState::Awake
    }

    /// How long ago a person did something in the box, as its daemon says from now on.
    #[cfg(unix)]
    pub async fn visited(&self, box_id: Uuid, seconds_ago: Option<u64>) {
        *self.daemon(box_id).await.expect("a box that runs").sandboxes.visitor.lock().unwrap() = seconds_ago;
    }

    /// The service loses the box, disk and all.
    pub async fn loses(&self, box_id: Uuid) {
        let mut boxes = self.boxes.lock().await;
        let id = boxes.iter().find(|(_, one)| one.spec.id == box_id).expect("a box").0.clone();
        let mut one = boxes.remove(&id).unwrap();
        self.rest(&mut one).await;
        let _ = std::fs::remove_dir_all(&one.dir);
    }

    pub async fn stop(&self) {
        for one in self.boxes.lock().await.values_mut() {
            one.wire.cut();
            self.kill(one).await;
        }
    }

    /// The box's daemon dies and the box stays awake.
    pub async fn daemon_dies(&self, box_id: Uuid) {
        let mut boxes = self.boxes.lock().await;
        let one = boxes.values_mut().find(|one| one.spec.id == box_id).expect("a box");
        one.wire.cut();
        self.kill(one).await;
    }

    /// Kybern was updated: another program is installed in the box than the one that runs there, which is as old as
    /// 0.36.0-dev.1 and knows no bundles of skills.
    #[cfg(unix)]
    pub async fn is_updated(&self, box_id: Uuid) {
        let mut boxes = self.boxes.lock().await;
        let daemon = boxes.values_mut().find(|one| one.spec.id == box_id).and_then(|one| one.daemon.as_mut()).expect("a box that runs");
        daemon.older = true;
        daemon.state.sandboxes.knows_no_bundles.store(true, Ordering::SeqCst);
    }

    /// Whatever the box does from here on doesn't reach its disk before it is killed the next time.
    pub async fn has_written(&self, box_id: Uuid) {
        let mut boxes = self.boxes.lock().await;
        let one = boxes.values_mut().find(|one| one.spec.id == box_id).expect("a box");
        let written = one.dir.with_extension("written");
        let _ = std::fs::remove_dir_all(&written);
        // A database's log is complete up to any point it is read to, as after a real loss of power.
        copy_tree(&one.dir, &written).unwrap();
        one.written = Some(written);
    }

    /// The way every fake box stops: none of them is ever asked to.
    async fn kill(&self, one: &mut FakeBox) {
        if let Some(daemon) = one.daemon.take() {
            daemon.kill().await;
        }
        if let Some(written) = one.written.take() {
            std::fs::remove_dir_all(&one.dir).unwrap();
            std::fs::rename(written, &one.dir).unwrap();
        }
    }

    async fn rest(&self, one: &mut FakeBox) {
        (one.state, one.paused) = (SandboxBoxState::Asleep, None);
        // As a service does with what it was asked for before.
        (one.lease, one.running_since, one.ends) = (None, None, None);
        for (_, (_, open)) in one.links.drain() {
            open.cancel();
        }
        one.wire.cut();
        if !self.capabilities().programs_survive_sleep {
            self.kill(one).await;
        }
    }

    fn begin(&self, op: Op) -> Result<()> {
        *self.calls.lock().unwrap().entry(op).or_default() += 1;
        let queued = self.failures.lock().unwrap().get_mut(&op).and_then(VecDeque::pop_front);
        match queued.unwrap_or_else(|| self.broken.lock().unwrap().get(&op).copied()) {
            Some(kind) => Err(ServiceError::new(kind, format!("the test made {op:?} fail"))),
            None => Ok(()),
        }
    }

    async fn make(&self, from: &Path, spec: &BoxSpec, boxes: &mut BTreeMap<String, FakeBox>) -> Result<BoxInfo> {
        if let Some((id, one)) = boxes.iter().find(|(_, one)| one.spec.id == spec.id) {
            return Ok(self.info(id, one));
        }
        let has = self.account.lock().unwrap().agents.clone();
        let sign_ins: BTreeSet<_> = match (spec.service_sign_ins.is_empty(), self.capabilities().names_sign_ins) {
            (true, _) => BTreeSet::new(),
            (false, false) => has,
            (false, true) => {
                let given: BTreeSet<_> = spec.service_sign_ins.intersection(&has).copied().collect();
                if given.is_empty() || !spec.needed_sign_ins.is_subset(&given) {
                    return Err(ServiceError::new(ServiceErrorKind::NoSignIns, "not signed in to that agent"));
                }
                given
            }
        };
        let id = format!("fake-{}", Uuid::now_v7().simple());
        let dir = self.dir.path().join(&id);
        copy_tree(from, &dir).map_err(|error| ServiceError::new(ServiceErrorKind::Other, error.to_string()))?;
        // As a service leaves them in a box: where the agents look.
        for agent in &sign_ins {
            let file = dir.join(if *agent == ProviderKind::Codex { ".codex/auth.json" } else { ".claude/.credentials.json" });
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, "a placeholder").unwrap();
        }
        let one = FakeBox {
            sign_ins,
            spec: spec.clone(),
            dir,
            state: SandboxBoxState::Awake,
            daemon: None,
            links: HashMap::new(),
            wire: self.wire(spec.id),
            written: None,
            paused: None,
            tools: 0,
            lease: None,
            ends: guard(spec),
            running_since: None,
        };
        let info = self.info(&id, &one);
        boxes.insert(id, one);
        Ok(info)
    }

    fn info(&self, id: &str, one: &FakeBox) -> BoxInfo {
        let shown = self.capabilities().names_sign_ins || one.spec.service_sign_ins.is_empty();
        BoxInfo {
            id: id.into(),
            kybern_id: Some(one.spec.id),
            name: one.spec.name.clone(),
            state: one.state,
            size: Some(one.spec.size.clone().unwrap_or_else(|| "small".into())),
            work_dir: one.dir.to_string_lossy().into_owned(),
            service_sign_ins: shown.then(|| one.sign_ins.clone()),
            running_since: one.running_since.filter(|_| one.state == SandboxBoxState::Awake),
        }
    }

    /// `kybernd --box-start` in the box: what [`box_mode::start`] does, in this process.
    async fn start_daemon(&self, one: &mut FakeBox, id: Uuid) -> anyhow::Result<BoxStarted> {
        if let Some(daemon) = one.daemon.as_ref().filter(|daemon| daemon.id == id) {
            if !daemon.older {
                return Ok(daemon.started.clone());
            }
            if let Some(work) = renew::at_work(&box_mode::data_dir(&one.dir, id), &daemon.started).await {
                return Ok(BoxStarted { older: Some(work), ..daemon.started.clone() });
            }
            self.kill(one).await;
        }
        let (is_mac, without_ios) = (one.spec.system == SandboxSystem::Iphone, self.mac_without_ios.load(Ordering::SeqCst));
        let (dir, script, real) = (one.dir.clone(), self.script.clone(), self.real_agents.load(Ordering::SeqCst));
        let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build()?;
        let running = runtime.spawn(async move {
            let data = box_mode::data_dir(&dir, id);
            std::fs::create_dir_all(&data)?;
            box_mode::remove_other_boxes(&dir, id)?;
            let mut drivers = if real { DriverRegistry::with_cache_dir(&data.join("cache")) } else { DriverRegistry::default() };
            if !real {
                drivers.register(Arc::new(script.clone()));
                for agent in [ProviderKind::Codex, ProviderKind::Antigravity] {
                    drivers.register(Arc::new(Other(agent, script.clone())));
                }
            }
            let state = AppState::initialize_box(&Paths::resolve(Some(data))?, drivers)?;
            state.skill_homes.set(Default::default(), dir.clone());
            std::fs::create_dir_all(dir.join("home"))?;
            // The agent keeps its conversations in the box's own home folder.
            let agent_home = dir.join(".claude").to_string_lossy().into_owned();
            state.settings.update(|settings| {
                if real {
                    return None;
                }
                let mut settings = settings.clone();
                settings.providers.entry(ProviderKind::ClaudeCode).or_default().env.insert("CLAUDE_CONFIG_DIR".into(), agent_home);
                // Antigravity's sign-in is a file in the box's home, never in the home of whoever runs the tests.
                let home = dir.join("home").to_string_lossy().into_owned();
                settings.providers.entry(ProviderKind::Antigravity).or_default().env.insert("HOME".into(), home);
                if let Some(tools) = &*script.missing.lock().unwrap() {
                    for agent in [ProviderKind::ClaudeCode, ProviderKind::Codex] {
                        let env = &mut settings.providers.entry(agent).or_default().env;
                        env.insert("HOME".into(), dir.join("home").to_string_lossy().into_owned());
                        env.insert("PATH".into(), format!("{}:/usr/bin:/bin", tools.display()));
                    }
                }
                Some((settings, ()))
            })?;
            // Before anything looks for the phones of the computer that runs the tests.
            #[cfg(unix)]
            let mac = if is_mac { Some(crate::phones::pretend::Mac::for_daemon(&state.phones).await) } else { None };
            #[cfg(unix)]
            if let Some(mac) = &mac {
                if without_ios { mac.has_no_ios() } else { mac.is_off() }
            }
            #[cfg(not(unix))]
            let (mac, _) = ((), (is_mac, without_ios));
            let (started, _) = box_mode::serve(&state, TcpListener::bind("127.0.0.1:0").await?).await?;
            anyhow::Ok((state, started, mac))
        });
        match running.await? {
            Ok((state, started, _mac)) => {
                one.daemon = Some(Daemon {
                    id,
                    state,
                    started: started.clone(),
                    older: false,
                    runtime: Some(runtime),
                    #[cfg(unix)]
                    _mac,
                });
                Ok(started)
            }
            Err(error) => {
                runtime.shutdown_background();
                Err(error)
            }
        }
    }
}

impl Drop for FakeService {
    fn drop(&mut self) {
        self.close();
    }
}

/// A folder of the box, which has only a part of this machine's disk.
fn in_box(dir: &Path, folder: &str) -> PathBuf {
    dir.join(folder.trim_start_matches('/'))
}

fn gone() -> ServiceError {
    ServiceError::new(ServiceErrorKind::BoxGone, "no such box")
}

fn awake(one: Option<&mut FakeBox>) -> Result<&mut FakeBox> {
    let one = one.ok_or_else(gone)?;
    match one.state {
        SandboxBoxState::Awake => Ok(one),
        _ => Err(ServiceError::new(ServiceErrorKind::Unreachable, "the box is asleep")),
    }
}

#[async_trait::async_trait]
impl SandboxService for FakeService {
    fn id(&self) -> &'static str {
        ID
    }

    fn name(&self) -> &'static str {
        "Fake"
    }

    fn capabilities(&self) -> Capabilities {
        *self.capabilities.lock().unwrap()
    }

    async fn check_account(&self) -> Result<Account> {
        Ok(Account { label: "someone@example.com".into(), plan: None })
    }

    async fn sizes(&self) -> Result<Vec<SizeFacts>> {
        self.begin(Op::Sizes)?;
        let size = |id: &str, cpus, price, default| SizeFacts {
            id: id.into(),
            cpus,
            memory_mb: cpus * 2048,
            disk_gb: Some(20),
            price_micros_per_hour: Some(price),
            currency: Some("USD".into()),
            default,
            mac: false,
        };
        Ok(vec![size("small", 2, 50_000, true), size("large", 8, 200_000, false), mac_size()])
    }

    async fn mac(&self) -> Result<SizeFacts> {
        if !self.saved_mac.load(Ordering::SeqCst) {
            return Err(ServiceError::new(ServiceErrorKind::NoMac, "no saved Mac"));
        }
        Ok(SizeFacts { default: true, ..mac_size() })
    }

    async fn agent_sign_ins(&self) -> Result<Option<BTreeSet<ProviderKind>>> {
        let account = self.account.lock().unwrap();
        Ok(account.tells.then(|| account.agents.clone()))
    }

    async fn create(&self, spec: &BoxSpec) -> Result<BoxInfo> {
        self.begin(Op::Create)?;
        let is_mac = spec.system == SandboxSystem::Iphone;
        if is_mac {
            let size = self.mac().await?.id;
            assert_eq!(spec.size.as_deref(), Some(size.as_str()), "the size whose price the person saw");
            assert!(spec.service_sign_ins.is_empty(), "nobody is signed in on a Mac");
        }
        let from = if is_mac { self.dir.path().join("mac") } else { self.image() };
        std::fs::create_dir_all(&from).unwrap();
        let made = self.make(&from, spec, &mut *self.boxes.lock().await).await?;
        self.end(Op::Create).await.map(|()| made)
    }

    async fn copy(&self, source: &str, spec: &BoxSpec) -> Result<BoxInfo> {
        self.begin(Op::Copy)?;
        if !self.capabilities().copy || !spec.service_sign_ins.is_empty() {
            return Err(ServiceError::new(ServiceErrorKind::Unsupported, "no copies"));
        }
        let mut boxes = self.boxes.lock().await;
        let one = boxes.get(source).ok_or_else(gone)?;
        if one.state != SandboxBoxState::Asleep {
            return Err(ServiceError::new(ServiceErrorKind::Other, "only a sleeping box can be copied"));
        }
        let from = one.dir.clone();
        self.make(&from, spec, &mut boxes).await
    }

    async fn state(&self, id: &str) -> Result<BoxInfo> {
        self.begin(Op::State)?;
        Ok(match self.boxes.lock().await.get(id) {
            Some(one) => self.info(id, one),
            None => BoxInfo {
                id: id.into(),
                kybern_id: None,
                name: String::new(),
                state: SandboxBoxState::Gone,
                size: None,
                work_dir: String::new(),
                service_sign_ins: Some(BTreeSet::new()),
                running_since: None,
            },
        })
    }

    async fn paused(&self, id: &str) -> Result<Option<ServiceError>> {
        let boxes = self.boxes.lock().await;
        let why = boxes.get(id).filter(|one| one.state == SandboxBoxState::Asleep).and_then(|one| one.paused);
        Ok(why.map(|kind| ServiceError::new(kind, "the test paused it")))
    }

    async fn list(&self) -> Result<Vec<BoxInfo>> {
        self.begin(Op::List)?;
        Ok(self.boxes.lock().await.iter().map(|(id, one)| self.info(id, one)).collect())
    }

    async fn wake(&self, id: &str) -> Result<BoxInfo> {
        self.begin(Op::Wake)?;
        let mut boxes = self.boxes.lock().await;
        let one = boxes.get_mut(id).ok_or_else(gone)?;
        one.ends = one.ends.or_else(|| guard(&one.spec));
        one.state = SandboxBoxState::Awake;
        Ok(self.info(id, one))
    }

    async fn sleep(&self, id: &str) -> Result<()> {
        self.begin(Op::Sleep)?;
        self.rest(self.boxes.lock().await.get_mut(id).ok_or_else(gone)?).await;
        self.end(Op::Sleep).await
    }

    async fn delete(&self, id: &str) -> Result<()> {
        self.begin(Op::Delete)?;
        if self.missed.try_update(Ordering::SeqCst, Ordering::SeqCst, |missed| missed.checked_sub(1)).is_ok() {
            return Ok(());
        }
        if let Some(mut one) = self.boxes.lock().await.remove(id) {
            self.rest(&mut one).await;
            self.kill(&mut one).await;
            let _ = std::fs::remove_dir_all(&one.dir);
        }
        Ok(())
    }

    /// Starting the box daemon is done in this process. Any other command really runs, in the box's folder.
    async fn run(&self, id: &str, command: &BoxCommand) -> Result<CommandOutput> {
        self.begin(Op::Run)?;
        let mut boxes = self.boxes.lock().await;
        let one = awake(boxes.get_mut(id))?;
        if command.argv.iter().any(|word| word == "--box-start") {
            let after = |flag: &str| command.argv.iter().skip_while(|word| *word != flag).nth(1).cloned().unwrap_or_default();
            assert_eq!(after("--box-root"), one.dir.to_string_lossy(), "the daemon works in the box's own folder");
            return Ok(match self.start_daemon(one, after("--box-id").parse().expect("a box id")).await {
                Ok(started) => {
                    let mut stderr = Vec::new();
                    if command.argv.iter().any(|word| word == "--box-probe") {
                        let (data, folder) = (box_mode::data_dir(&one.dir, one.spec.id), in_box(&one.dir, &after("--box-probe")));
                        // Nobody is root here.
                        if let Err(error) = probe::install(&data, &folder, started.port, "false").await {
                            stderr = format!("{}{error:#}\n", probe::FAILED).into_bytes();
                        }
                    }
                    CommandOutput { status: 0, stdout: serde_json::to_vec(&started).unwrap(), stderr, cut: false }
                }
                Err(error) => CommandOutput { status: 1, stdout: Vec::new(), stderr: format!("{error:#}").into_bytes(), cut: false },
            });
        }
        if super::systems::brings_tools(command) {
            // It would change the machine that runs the tests, or load from the internet.
            one.tools += 1;
            return Ok(CommandOutput { status: 0, stdout: b"ready\n".to_vec(), stderr: Vec::new(), cut: false });
        }
        let dir = one.dir.clone();
        drop(boxes);
        let mut run = tokio::process::Command::new(&command.argv[0]).no_window();
        run.args(&command.argv[1..])
            .current_dir(command.cwd.as_ref().map_or(dir.clone(), PathBuf::from))
            .env("HOME", &dir)
            // Whoever runs the tests may be signed in to an agent this way.
            .env_remove("ANTHROPIC_API_KEY")
            .env_remove("ANTHROPIC_AUTH_TOKEN")
            .env_remove("CLAUDE_CODE_OAUTH_TOKEN")
            .env_remove("OPENAI_API_KEY")
            .env_remove("CODEX_API_KEY")
            .envs(&command.env)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        let mut child = match run.spawn() {
            Ok(child) => child,
            Err(error) => return Ok(CommandOutput { status: 127, stdout: Vec::new(), stderr: error.to_string().into_bytes(), cut: false }),
        };
        let mut stdin = child.stdin.take().expect("piped");
        let input = command.stdin.clone();
        tokio::spawn(async move { stdin.write_all(&input).await });
        let output = child.wait_with_output().await.map_err(|error| ServiceError::new(ServiceErrorKind::Other, error.to_string()))?;
        Ok(CommandOutput { status: output.status.code().unwrap_or(-1), stdout: output.stdout, stderr: output.stderr, cut: false })
    }

    async fn open_link(&self, id: &str, port: u16) -> Result<PrivateLink> {
        self.begin(Op::OpenLink)?;
        let link = self.link_to(id, port).await?;
        self.end(Op::OpenLink).await.map(|()| link)
    }

    async fn keep_awake(&self, id: &str, wanted: Duration) -> Result<chrono::DateTime<chrono::Utc>> {
        self.begin(Op::KeepAwake)?;
        let system = self.boxes.lock().await.get(id).map(|one| one.spec.system);
        assert_ne!(system, Some(SandboxSystem::Iphone), "a lease doesn't keep a Mac on, and nothing else should");
        let longest = self.capabilities().keep_awake.ok_or_else(|| ServiceError::new(ServiceErrorKind::Unsupported, "no"))?;
        let until = chrono::Utc::now() + wanted.min(longest);
        self.boxes.lock().await.get_mut(id).ok_or_else(gone)?.lease = Some(until);
        Ok(until)
    }

    async fn keep_mac(&self, id: &str) -> Result<chrono::DateTime<chrono::Utc>> {
        self.begin(Op::KeepMac)?;
        let mut boxes = self.boxes.lock().await;
        let one = awake(boxes.get_mut(id))?;
        one.ends = guard(&one.spec);
        one.ends.ok_or_else(|| ServiceError::new(ServiceErrorKind::Unsupported, "no Mac"))
    }

    async fn grow_disk(&self, id: &str, gb: u32) -> Result<()> {
        self.begin(Op::GrowDisk)?;
        assert_ne!(self.boxes.lock().await.get(id).map(|one| one.spec.system), Some(SandboxSystem::Iphone), "a Mac's disk stays as it is");
        {
            let mut boxes = self.boxes.lock().await;
            let one = awake(boxes.get_mut(id))?;
            if let Some(daemon) = &one.daemon {
                let mut disk = daemon.state.sandboxes.box_disk.lock().unwrap();
                let total = u64::from(gb) * super::disk::GB;
                if let Some(disk) = disk.as_mut().filter(|disk| disk.total_bytes < total) {
                    disk.free_bytes += total - disk.total_bytes;
                    disk.total_bytes = total;
                }
            }
        }
        self.end(Op::GrowDisk).await
    }
}

impl FakeService {
    async fn link_to(&self, id: &str, port: u16) -> Result<PrivateLink> {
        let mut boxes = self.boxes.lock().await;
        let one = awake(boxes.get_mut(id))?;
        if let Some((link, _)) = one.links.get(&port) {
            return Ok(link.clone());
        }
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let cookie = ("fake_link".to_string(), Uuid::now_v7().simple().to_string());
        let link =
            PrivateLink { url: format!("http://{}", listener.local_addr().unwrap()), cookies: vec![cookie.clone()], headers: Vec::new() };
        let open = CancellationToken::new();
        let (wire, serving) = (one.wire.clone(), open.clone());
        let opens = format!("{}={}", cookie.0, cookie.1);
        tokio::spawn(async move {
            loop {
                let socket = tokio::select! {
                    _ = serving.cancelled() => break,
                    socket = listener.accept() => socket.unwrap().0,
                };
                tokio::spawn(wire.clone().carry(socket, port, opens.clone()));
            }
        });
        one.links.insert(port, (link.clone(), open));
        Ok(link)
    }
}

fn copy_tree(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(to)?;
    for entry in std::fs::read_dir(from)? {
        let entry = entry?;
        let to = to.join(entry.file_name());
        // A program that runs meanwhile removes files of its own.
        let gone = |error: std::io::Error| if error.kind() == std::io::ErrorKind::NotFound { Ok(()) } else { Err(error) };
        if entry.file_type()?.is_dir() {
            copy_tree(&entry.path(), &to).or_else(gone)?;
        } else {
            std::fs::copy(entry.path(), to).map(drop).or_else(gone)?;
        }
    }
    Ok(())
}

// ---- the connection ----

type Tamper = Arc<dyn Fn(Value) -> Vec<Value> + Send + Sync>;

/// Everything that goes between the home machine and one box, whatever address it uses.
pub struct Wire {
    /// How many more bytes the box can send before everything ends.
    budget: Mutex<Option<usize>>,
    sent: AtomicUsize,
    now: Mutex<CancellationToken>,
    refusing: AtomicBool,
    empty: AtomicBool,
    tamper: Mutex<Option<Tamper>>,
}

impl Default for Wire {
    fn default() -> Self {
        Self {
            budget: Mutex::default(),
            sent: AtomicUsize::new(0),
            now: Mutex::default(),
            refusing: AtomicBool::new(false),
            empty: AtomicBool::new(false),
            tamper: Mutex::default(),
        }
    }
}

impl Wire {
    /// End every connection now.
    pub fn cut(&self) {
        std::mem::take(&mut *self.now.lock().unwrap()).cancel();
    }

    /// End every connection when the box has sent this many more bytes, in the middle of a message if it falls there.
    pub fn cut_after(&self, bytes: usize) {
        *self.budget.lock().unwrap() = Some(bytes);
    }

    /// Whether a planned cut is still to come.
    pub fn will_cut(&self) -> bool {
        self.budget.lock().unwrap().is_some()
    }

    /// The bytes the box has sent so far.
    pub fn sent(&self) -> usize {
        self.sent.load(Ordering::SeqCst)
    }

    /// Let no new connection through, or do again.
    pub fn refuse(&self, refusing: bool) {
        self.refusing.store(refusing, Ordering::SeqCst);
    }

    /// The box says from now on that a push it asked for has nothing the home machine lacks.
    pub fn sends_no_commits(&self) {
        self.empty.store(true, Ordering::SeqCst);
        self.cut();
    }

    /// Put `change` between the box daemon and the home machine: every message to the home machine becomes what it
    /// returns.
    pub fn tamper(&self, change: impl Fn(Value) -> Vec<Value> + Send + Sync + 'static) {
        *self.tamper.lock().unwrap() = Some(Arc::new(change));
    }

    pub fn behave(&self) {
        *self.tamper.lock().unwrap() = None;
    }

    async fn carry(self: Arc<Self>, mut home: TcpStream, port: u16, opens: String) {
        let ended = self.now.lock().unwrap().clone();
        let _ = tokio::select! {
            _ = ended.cancelled() => Ok(()),
            carried = self.exchange(&mut home, port, &opens) => carried,
        };
    }

    async fn exchange(&self, home: &mut TcpStream, port: u16, opens: &str) -> std::io::Result<()> {
        if self.refusing.load(Ordering::SeqCst) {
            return Ok(());
        }
        let mut head = Vec::new();
        while !head.windows(4).any(|end| end == b"\r\n\r\n") {
            if home.read_buf(&mut head).await? == 0 {
                return Ok(());
            }
        }
        let text = String::from_utf8_lossy(&head).to_lowercase();
        if !text.contains(opens) {
            return home.write_all(b"HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\nconnection: close\r\n\r\n").await;
        }
        if self.empty.load(Ordering::SeqCst) && text.starts_with("post /box/push-bundle ") {
            return home.write_all(b"HTTP/1.1 204 No Content\r\nconnection: close\r\n\r\n").await;
        }
        let messages = text.starts_with("get /ws ");
        if !messages && self.empty.load(Ordering::SeqCst) {
            // The next request comes here too, and not to the box over a connection that is open.
            let end = head.len() - 2;
            head.splice(end..end, *b"connection: close\r\n");
        }
        let mut server = TcpStream::connect(("127.0.0.1", port)).await?;
        server.write_all(&head).await?;
        let ((mut from_home, mut to_home), (mut from_box, mut to_box)) = (home.split(), server.split());
        tokio::select! {
            up = tokio::io::copy(&mut from_home, &mut to_box) => up.map(drop),
            down = async {
                let mut waiting = Vec::new();
                let mut in_messages = false;
                loop {
                    if from_box.read_buf(&mut waiting).await? == 0 {
                        return Ok(());
                    }
                    if !messages {
                        self.give(&mut to_home, &std::mem::take(&mut waiting)).await?;
                        continue;
                    }
                    if !in_messages {
                        let Some(end) = waiting.windows(4).position(|end| end == b"\r\n\r\n") else { continue };
                        let head: Vec<u8> = waiting.drain(..end + 4).collect();
                        self.give(&mut to_home, &head).await?;
                        in_messages = true;
                    }
                    while let Some(frame) = take_frame(&mut waiting) {
                        self.give(&mut to_home, &self.changed(frame)).await?;
                    }
                }
            } => down,
        }
    }

    fn changed(&self, frame: Vec<u8>) -> Vec<u8> {
        let Some(tamper) = self.tamper.lock().unwrap().clone() else { return frame };
        // A whole text message.
        if frame[0] != 0x81 {
            return frame;
        }
        let Ok(message) = serde_json::from_slice(&frame[payload_start(&frame)..]) else { return frame };
        tamper(message).iter().flat_map(|message| text_frame(&message.to_string())).collect()
    }

    async fn give(&self, to: &mut tokio::net::tcp::WriteHalf<'_>, bytes: &[u8]) -> std::io::Result<()> {
        let (allowed, ends) = match &mut *self.budget.lock().unwrap() {
            Some(left) if bytes.len() >= *left => (*left, true),
            Some(left) => {
                *left -= bytes.len();
                (bytes.len(), false)
            }
            None => (bytes.len(), false),
        };
        to.write_all(&bytes[..allowed]).await?;
        self.sent.fetch_add(allowed, Ordering::SeqCst);
        if ends {
            to.shutdown().await?;
            *self.budget.lock().unwrap() = None;
            self.cut();
        }
        Ok(())
    }
}

/// Where a frame's payload starts. A server's frames have no mask.
fn payload_start(frame: &[u8]) -> usize {
    match frame[1] & 0x7f {
        126 => 4,
        127 => 10,
        _ => 2,
    }
}

fn take_frame(waiting: &mut Vec<u8>) -> Option<Vec<u8>> {
    if waiting.len() < 2 || waiting.len() < payload_start(waiting) {
        return None;
    }
    let length = match waiting[1] & 0x7f {
        126 => u16::from_be_bytes([waiting[2], waiting[3]]) as usize,
        127 => u64::from_be_bytes(waiting[2..10].try_into().unwrap()) as usize,
        short => short as usize,
    };
    let end = payload_start(waiting) + length;
    (waiting.len() >= end).then(|| waiting.drain(..end).collect())
}

fn text_frame(text: &str) -> Vec<u8> {
    let mut frame = vec![0x81];
    match text.len() {
        length @ 0..126 => frame.push(length as u8),
        length @ 126..65536 => {
            frame.push(126);
            frame.extend((length as u16).to_be_bytes());
        }
        length => {
            frame.push(127);
            frame.extend((length as u64).to_be_bytes());
        }
    }
    frame.extend(text.as_bytes());
    frame
}

// ---- the agent ----

/// A steered message by its id, and where its agent says what became of it.
type UnreadSteer = (String, mpsc::Sender<DriverEvent>);

/// The agent of every fake box. A message is a script, one step in each line:
///
/// - `say <text>`: a message with it, streamed in pieces.
/// - `write <file> <text>`: a tool call that writes a file in the thread's folder.
/// - `commit <text>`: commit everything in the thread's folder.
/// - `picture <n>`: a tool result and a message with a picture, another one for each `n` ([`Script::picture`]).
/// - `ask <what>`: ask for permission, then say `allowed` or `denied`.
/// - `wait <gate>`: go on when the test opens the gate ([`Script::open`]).
/// - `fail <text>`: end the turn with an error.
///
/// Anything else is answered with `heard: <line>`.
#[derive(Clone, Default)]
pub struct Script {
    gates: Arc<watch::Sender<HashSet<String>>>,
    waiting: Arc<watch::Sender<HashSet<String>>>,
    sessions: Arc<Mutex<Vec<SessionConfig>>>,
    asked: Arc<Mutex<Vec<String>>>,
    helped: Arc<Mutex<Vec<(PathBuf, String)>>>,
    logins: Arc<Mutex<Vec<Option<Login>>>>,
    forgetful: Arc<AtomicBool>,
    /// The messages put into a running turn that its agent hasn't read, while it keeps them.
    unread: Arc<Mutex<Option<Vec<UnreadSteer>>>>,
    /// Boxes come without agents. Holds the programs an installer finds there.
    missing: Arc<Mutex<Option<PathBuf>>>,
}

/// What an agent signs in with, as its driver gets it.
pub type Login = Arc<dyn kybern_drivers::login_lend::LoginSource>;

/// The same agent under another name.
pub struct Other(pub ProviderKind, pub Script);

impl Script {
    /// From now on the agent leaves no files to resume a conversation from.
    pub fn forget_conversations(&self) {
        self.forgetful.store(true, Ordering::SeqCst);
    }

    /// From now on a message that is put into a running turn isn't read before the agent says so, as Cursor's SDK does it.
    pub fn keeps_steers(&self) {
        *self.unread.lock().unwrap() = Some(Vec::new());
    }

    /// The agent read them, or gives them back as follow-ups.
    pub async fn settles_steers(&self, outcome: kybern_drivers::SteerOutcome) {
        let kept = self.unread.lock().unwrap().take().expect("it keeps them");
        for (steer_id, out) in kept {
            out.send(DriverEvent::SteerSettled { steer_id, outcome }).await.unwrap();
        }
    }

    pub fn open(&self, gate: &str) {
        self.gates.send_modify(|open| {
            open.insert(gate.into());
        });
    }

    /// Until an agent waits at `gate`.
    pub async fn reached(&self, gate: &str) {
        self.waiting.subscribe().wait_for(|waiting| waiting.contains(gate)).await.unwrap();
    }

    /// The agent's own installer put it into the box's home folder, unless every box comes with one.
    fn there(&self, agent: ProviderKind, context: &kybern_drivers::ProbeContext) -> ProviderStatus {
        let program = context.env.get("HOME").map(|home| Path::new(home).join(".local/bin").join(agent.default_binary()));
        let available = self.missing.lock().unwrap().is_none() || program.as_ref().is_some_and(|program| program.is_file());
        let version = program.and_then(|program| std::fs::read_to_string(program).ok()).map(|text| text.trim().to_string());
        ProviderStatus {
            kind: agent,
            display_name: "Scripted".into(),
            available,
            binary_path: None,
            version: version.filter(|version| !version.is_empty()),
            unavailable_reason: None,
            supported_permission_modes: PermissionMode::ALL.to_vec(),
            supports_fork: false,
            supports_model_switch: true,
            supports_effort_switch: false,
            supported_efforts: vec![],
            models: vec![],
            instances: vec![],
        }
    }

    /// How each session was started, oldest first.
    pub fn sessions(&self) -> Vec<SessionConfig> {
        self.sessions.lock().unwrap().clone()
    }

    /// How the newest session of `thread` was started.
    pub fn session(&self, thread: ThreadId) -> SessionConfig {
        let of = |config: &SessionConfig| config.env.get("KYBERN_THREAD_ID") == Some(&thread.to_string());
        self.sessions().into_iter().rev().find(of).expect("a session of the thread")
    }

    /// Use one of Kybern's tools as the newest session of `thread` does. `Err`: the tool says what is wrong.
    pub async fn tool(&self, thread: ThreadId, name: &str, arguments: Value) -> Result<Value, String> {
        let content = self.content(thread, name, arguments).await?;
        let text = content[0]["text"].as_str().unwrap_or_default();
        Ok(serde_json::from_str(text).unwrap_or_else(|_| text.into()))
    }

    /// The same, with everything that the tool gives: texts and pictures.
    pub async fn content(&self, thread: ThreadId, name: &str, arguments: Value) -> Result<Vec<Value>, String> {
        let bridge = self.session(thread).native_tool_bridge.expect("a session with tools");
        let call =
            json!({ "jsonrpc": "2.0", "id": Uuid::now_v7(), "method": "tools/call", "params": { "name": name, "arguments": arguments } });
        let request = reqwest::Client::new().post(bridge.endpoint.expect("an address")).json(&call);
        let request = request.header("accept", "application/json, text/event-stream");
        let answer = request.bearer_auth(bridge.authorization.unwrap()).send().await.unwrap().text().await.unwrap();
        let answer: Value = serde_json::from_str(&answer).unwrap_or_else(|_| panic!("{name}: {answer}"));
        let Some(content) = answer["result"]["content"].as_array() else { return Err(answer["error"]["message"].to_string()) };
        match answer["result"]["isError"] == true {
            true => Err(content[0]["text"].as_str().unwrap_or_default().into()),
            false => Ok(content.clone()),
        }
    }

    /// The sign-in of each of [`Script::sessions`].
    pub fn logins(&self) -> Vec<Option<Login>> {
        self.logins.lock().unwrap().clone()
    }

    /// Every message an agent got, oldest first.
    pub fn asked(&self) -> Vec<String> {
        self.asked.lock().unwrap().clone()
    }

    /// The folder and the prompt of every helper call. Each leaves a file there and answers "A title".
    #[cfg(unix)]
    pub fn helped(&self) -> Vec<(PathBuf, String)> {
        self.helped.lock().unwrap().clone()
    }

    pub fn picture(n: usize) -> Vec<u8> {
        let mut bytes = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x01\0\0\0\x01\x08\x02\0\0\0".to_vec();
        bytes.extend((0..40_000usize).map(|at| (at.wrapping_mul(31).wrapping_add(n * 7) >> 3) as u8));
        bytes
    }
}

fn context(config: &SessionConfig) -> kybern_drivers::ProbeContext {
    kybern_drivers::ProbeContext { env: config.env.clone().into_iter().collect(), ..Default::default() }
}

#[async_trait::async_trait]
impl AgentDriver for Script {
    fn kind(&self) -> ProviderKind {
        ProviderKind::ClaudeCode
    }

    async fn one_shot(
        &self,
        cwd: &Path,
        prompt: &str,
        _: Option<&PathBuf>,
        _: &std::collections::BTreeMap<String, String>,
    ) -> kybern_drivers::Result<String> {
        assert_eq!(std::fs::read_dir(cwd)?.count(), 0, "a helper call starts in an empty folder");
        std::fs::write(cwd.join("left"), "here")?;
        self.helped.lock().unwrap().push((cwd.into(), prompt.into()));
        Ok("A title".into())
    }

    async fn probe(&self, _: Option<&PathBuf>) -> ProviderStatus {
        self.there(self.kind(), &Default::default())
    }

    async fn probe_with_context(&self, context: &kybern_drivers::ProbeContext) -> ProviderStatus {
        self.there(self.kind(), context)
    }

    async fn spawn(&self, config: SessionConfig) -> kybern_drivers::Result<SpawnedSession> {
        let (out, events) = mpsc::channel(256);
        let session_id = config.resume_session_id.clone().unwrap_or_else(|| Uuid::now_v7().to_string());
        // Like Claude Code: one file for each conversation, without which it can't be resumed.
        let folder = config.env.get("CLAUDE_CONFIG_DIR").or_else(|| config.env.get("CODEX_HOME")).map(PathBuf::from);
        let conversations = folder.unwrap_or_else(|| config.cwd.with_extension("conversations")).join("projects/work");
        let conversation = conversations.join(format!("{session_id}.jsonl"));
        if config.resume_session_id.is_some() && !self.forgetful.load(Ordering::SeqCst) && !conversation.exists() {
            return Err(kybern_drivers::DriverError::Protocol("No conversation found".into()));
        }
        // Agents of different versions know different models by the same name.
        let version = self.there(ProviderKind::ClaudeCode, &context(&config)).version;
        let runs = match version.as_deref() {
            Some(version) if config.model.as_deref() == Some("opus") => {
                Some(if kybern_drivers::latest::is_newer("2.1.354", version) { "claude-opus-5-5" } else { "claude-opus-5-6" }.into())
            }
            _ => config.model.clone(),
        };
        let _ = out.send(DriverEvent::SessionBound { session_id, model: runs }).await;
        let cwd = config.cwd.clone();
        let login = kybern_drivers::login_lend::source_of(&config.env);
        self.logins.lock().unwrap().push(login.clone());
        self.sessions.lock().unwrap().push(config);
        let session =
            ScriptSession { script: self.clone(), cwd, login, conversation, out, answers: Default::default(), stop: Default::default() };
        Ok(SpawnedSession { session: Box::new(session), events })
    }
}

#[async_trait::async_trait]
impl AgentDriver for Other {
    fn kind(&self) -> ProviderKind {
        self.0
    }

    async fn probe(&self, _: Option<&PathBuf>) -> ProviderStatus {
        self.1.there(self.0, &Default::default())
    }

    async fn probe_with_context(&self, context: &kybern_drivers::ProbeContext) -> ProviderStatus {
        self.1.there(self.0, context)
    }

    async fn spawn(&self, config: SessionConfig) -> kybern_drivers::Result<SpawnedSession> {
        self.1.spawn(config).await
    }
}

struct ScriptSession {
    script: Script,
    cwd: PathBuf,
    login: Option<Login>,
    conversation: PathBuf,
    out: mpsc::Sender<DriverEvent>,
    answers: Arc<watch::Sender<HashMap<String, bool>>>,
    stop: Mutex<CancellationToken>,
}

struct Turn {
    script: Script,
    cwd: PathBuf,
    login: Option<Login>,
    out: mpsc::Sender<DriverEvent>,
    answers: Arc<watch::Sender<HashMap<String, bool>>>,
}

fn background(name: &str) -> kybern_drivers::DriverRuntimeTask {
    kybern_drivers::DriverRuntimeTask {
        id: name.into(),
        kind: RuntimeTaskKind::Process,
        status: RuntimeTaskStatus::Running,
        title: name.into(),
        detail: None,
        provider_type: None,
        parent_id: None,
        tool_call_id: None,
        provider_thread_id: None,
        model: None,
        effort: None,
        backgrounded: true,
        last_tool_name: None,
        usage: None,
        turn_usage: None,
        stats: Default::default(),
        capabilities: Default::default(),
    }
}

fn ended(stop_reason: StopReason) -> DriverEvent {
    DriverEvent::TurnCompleted {
        stop_reason,
        usage: Usage::default(),
        cost_usd: None,
        duration_ms: 1,
        anchors: TurnAnchors::default(),
        turn_usage: None,
    }
}

impl Turn {
    async fn play(&self, text: &str) {
        for line in text.lines().filter(|line| !line.trim().is_empty()) {
            let (verb, rest) = line.split_once(' ').unwrap_or((line, ""));
            match verb {
                "say" => self.say(rest).await,
                "write" => {
                    let (file, text) = rest.split_once(' ').unwrap_or((rest, ""));
                    let path = self.cwd.join(file);
                    let id = self.tool("Write", json!({ "file_path": path, "content": text })).await;
                    let written = std::fs::write(&path, format!("{text}\n"));
                    let output = written.as_ref().map_or_else(|error| error.to_string(), |()| "written".into());
                    self.done(id, output.into(), written.is_err()).await;
                }
                "commit" => {
                    for args in [vec!["add", "-A"], vec!["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", rest]] {
                        let git = tokio::process::Command::new("git").no_window().arg("-C").arg(&self.cwd).args(args).output();
                        assert!(git.await.unwrap().status.success(), "commit {rest}");
                    }
                }
                // The same in a repository below the folder.
                "commit_in" => {
                    let (repo, message) = rest.split_once(' ').expect("a repository and a message");
                    let folder = self.cwd.join(repo);
                    for args in [vec!["add", "-A"], vec!["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", message]] {
                        let git = tokio::process::Command::new("git").no_window().arg("-C").arg(&folder).args(args).output();
                        assert!(git.await.unwrap().status.success(), "commit {rest}");
                    }
                }
                // A command, and what it prints after ` => `. Nothing runs.
                "runs" => {
                    let (command, printed) = rest.split_once(" => ").unwrap_or((rest, ""));
                    let id = self.tool("Bash", json!({ "command": command })).await;
                    self.done(id, printed.into(), false).await;
                }
                // A command that goes on until the turn ends.
                "running" => drop(self.tool("Bash", json!({ "command": rest })).await),
                "picture" => {
                    let bytes = Script::picture(rest.trim().parse().unwrap_or(0));
                    let data = base64::engine::general_purpose::STANDARD.encode(bytes);
                    let id = self.tool("Read", json!({ "file_path": "picture.png" })).await;
                    let image = json!({ "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": data } });
                    self.done(id, json!([image]), false).await;
                }
                "ask" => {
                    let id = Uuid::now_v7().to_string();
                    self.emit(DriverEvent::PermissionRequest {
                        request_id: id.clone(),
                        tool_call_id: None,
                        tool_name: "Bash".into(),
                        input: json!({ "command": rest }),
                        summary: format!("run: {rest}"),
                        suggestions: vec![],
                    })
                    .await;
                    let allowed = self.answers.subscribe().wait_for(|answers| answers.contains_key(&id)).await.unwrap()[&id];
                    self.say(if allowed { "allowed" } else { "denied" }).await;
                }
                "wait" => {
                    self.script.waiting.send_modify(|waiting| {
                        waiting.insert(rest.into());
                    });
                    let _ = self.script.gates.subscribe().wait_for(|open| open.contains(rest)).await;
                }
                // A command that runs in the background until its gate opens. Then the agent goes on by itself, as Claude
                // Code does.
                "background" => {
                    self.emit(DriverEvent::RuntimeTaskStarted(background(rest))).await;
                    let (script, out, name) = (self.script.clone(), self.out.clone(), rest.to_string());
                    tokio::spawn(async move {
                        let _ = script.gates.subscribe().wait_for(|open| open.contains(&name)).await;
                        let done = kybern_drivers::DriverRuntimeTaskUpdate::status(name.clone(), RuntimeTaskStatus::Completed);
                        let _ = out.send(DriverEvent::RuntimeTaskCompleted(done)).await;
                        let text = format!("{name} passed");
                        let message_id = Uuid::now_v7().to_string();
                        let said = DriverEvent::MessageCompleted { message_id, origin: EventOrigin::Root, text, thinking: None };
                        let _ = out.send(said).await;
                        let _ = out.send(ended(StopReason::Completed)).await;
                    });
                }
                // An agent that shows its own sign-in, in its words and in a command's output.
                "leak" => {
                    let secret = match self.login.as_ref().expect("a sign-in").current().await {
                        Ok(BorrowedLogin::Claude { access_token, .. } | BorrowedLogin::Codex { access_token, .. }) => access_token,
                        other => panic!("{other:?}"),
                    };
                    let id = self.tool("Bash", json!({ "command": format!("echo {secret}") })).await;
                    self.done(id, format!("{secret}\n").into(), false).await;
                    self.say(&format!("it is {secret}")).await;
                }
                // Its sign-in was refused, so its driver asks for a new one.
                "renew" => {
                    let renewed = self.login.as_ref().expect("a sign-in").renew(kybern_drivers::login_lend::RenewReason::Unauthorized);
                    if let Err(error) = renewed.await {
                        return self.emit(DriverEvent::TurnFailed { error, problem: None, turn_usage: None }).await;
                    }
                }
                "fail" => {
                    return self.emit(DriverEvent::TurnFailed { error: rest.into(), problem: None, turn_usage: None }).await;
                }
                _ => self.say(&format!("heard: {line}")).await,
            }
        }
        self.emit(ended(StopReason::Completed)).await;
    }

    async fn emit(&self, event: DriverEvent) {
        let _ = self.out.send(event).await;
    }

    async fn say(&self, text: &str) {
        let message_id = Uuid::now_v7().to_string();
        for piece in text.split_inclusive(' ') {
            self.emit(DriverEvent::TextDelta { message_id: message_id.clone(), origin: EventOrigin::Root, delta: piece.into() }).await;
        }
        self.emit(DriverEvent::MessageCompleted { message_id, origin: EventOrigin::Root, text: text.into(), thinking: None }).await;
    }

    async fn tool(&self, name: &str, input: Value) -> String {
        let id = Uuid::now_v7().to_string();
        self.emit(DriverEvent::ToolStarted(ToolCall { id: id.clone(), name: name.into(), input, parent_id: None })).await;
        id
    }

    async fn done(&self, tool_call_id: String, output: Value, is_error: bool) {
        self.emit(DriverEvent::ToolCompleted { tool_call_id, output, is_error }).await;
    }
}

#[async_trait::async_trait]
impl AgentSession for ScriptSession {
    async fn send_message(&self, _message_id: &str, message: &UserMessage) -> kybern_drivers::Result<()> {
        let text = message.plain_text();
        self.script.asked.lock().unwrap().push(text.clone());
        if !self.script.forgetful.load(Ordering::SeqCst) {
            std::fs::create_dir_all(self.conversation.parent().unwrap())?;
            let mut file = std::fs::OpenOptions::new().create(true).append(true).open(&self.conversation)?;
            std::io::Write::write_all(&mut file, format!("{}\n", json!({ "type": "user", "text": text })).as_bytes())?;
        }
        let turn = Turn {
            script: self.script.clone(),
            cwd: self.cwd.clone(),
            login: self.login.clone(),
            out: self.out.clone(),
            answers: self.answers.clone(),
        };
        let stop = CancellationToken::new();
        *self.stop.lock().unwrap() = stop.clone();
        tokio::spawn(async move {
            tokio::select! {
                _ = stop.cancelled() => {}
                _ = turn.play(&text) => {}
            }
        });
        Ok(())
    }

    async fn steer(&self, message_id: &str, message: &UserMessage) -> kybern_drivers::Result<()> {
        if let Some(unread) = self.script.unread.lock().unwrap().as_mut() {
            unread.push((message_id.into(), self.out.clone()));
            return Ok(());
        }
        self.script.asked.lock().unwrap().push(message.plain_text());
        Ok(())
    }

    fn steer_may_pend(&self) -> bool {
        self.script.unread.lock().unwrap().is_some()
    }

    fn take_pending_steer(&self, message_id: &str) -> bool {
        self.script.unread.lock().unwrap().iter().flatten().any(|(id, _)| id == message_id)
    }

    async fn interrupt(&self) -> kybern_drivers::Result<()> {
        self.stop.lock().unwrap().cancel();
        let _ = self.out.send(ended(StopReason::Interrupted)).await;
        Ok(())
    }

    async fn set_permission_mode(&self, _mode: PermissionMode) -> kybern_drivers::Result<()> {
        Ok(())
    }

    async fn set_model(&self, _model: &str) -> kybern_drivers::Result<()> {
        Ok(())
    }

    async fn set_effort(&self, _effort: &str) -> kybern_drivers::Result<()> {
        Ok(())
    }

    async fn respond_permission(&self, request_id: &str, decision: &ApprovalDecision) -> kybern_drivers::Result<()> {
        let allowed = !matches!(decision, ApprovalDecision::Deny { .. });
        self.answers.send_modify(|answers| {
            answers.insert(request_id.into(), allowed);
        });
        Ok(())
    }

    async fn close(&self) -> kybern_drivers::Result<()> {
        self.stop.lock().unwrap().cancel();
        Ok(())
    }
}
