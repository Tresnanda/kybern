//! Phones of this machine, for people and for agents: iPhone simulators, Android emulators and Android phones on a cable. In a box it
//! is the phone of an Android sandbox.
//!
//! ```text
//! client ──phones.list──> what Xcode and adb say (`sdk`)
//!        ──/phone/<ticket>/stream──> `stream` ──loopback, its token──> device hub (`hub`) ──> simulator, emulator, phone
//!                                      │ who has control, whose turn
//! agent  ──kybern_phone_*──────────> `agent` ──> agent-device
//! ```
//!
//! **Nothing runs until it is needed.** Listing asks the tools that are there. The helpers are fetched (`install`) once somebody has
//! phones open, and the hub starts with the first phone that is shown, started or used. It ends [`LINGER`] after the last.
//!
//! **A person comes first** and agents take turns, as on a sandbox's screen: it is the same code (`screen::control`, `screen::line`).

mod actions;
pub mod agent;
pub mod boxes;
pub mod commands;
pub mod hub;
pub mod install;
mod pictures;
#[cfg(all(test, unix))]
pub mod pretend;
pub mod rpc;
mod scrcpy;
pub mod sdk;
mod steer;
pub mod stream;
#[cfg(all(test, unix))]
mod stream_tests;
mod wire;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{Context as _, Result};
use kybern_protocol::{
    Phone, PhoneNeed, PhoneOpenedNotification, PhoneState, PhonesListResult, PhonesState, Problem, ProblemKind, phone_subjects,
};
use kybern_store::Store;

use self::hub::Hub;
use self::install::Tools;
use self::sdk::{At, Found, Sdk, Seen};
use self::stream::Watched;
use crate::screen::line::{Line, Shared};
use crate::settings::SettingsStore;
use crate::state::AppState;

/// The hub ends when nobody has needed it for this long.
const LINGER: Duration = Duration::from_secs(60);
/// What was seen this long ago is still told, and looked at again.
const FRESH: Duration = Duration::from_millis(1500);
/// How often it is checked where the tools are: somebody may install them meanwhile.
const TOOLS_FRESH: Duration = Duration::from_secs(20);
/// How long a first question waits before the answer is "looking".
const FIRST_LOOK: Duration = Duration::from_millis(1200);
/// A phone that isn't up after this long won't be. A new emulator without a fast processor takes several minutes.
const LONGEST_START: Duration = Duration::from_secs(10 * 60);

/// A start that somebody asked for.
#[derive(Debug, Clone)]
enum Start {
    Since(Instant),
    Failed(Box<Problem>),
}

#[derive(Debug, Clone, Default)]
enum Getting {
    #[default]
    Nothing,
    Busy,
    Failed(Box<Problem>),
}

/// The download of iOS.
#[derive(Debug, Clone)]
enum Download {
    Busy(String),
    Failed(Box<Problem>),
}

pub struct Phones {
    root: PathBuf,
    in_box: bool,
    settings: SettingsStore,
    store: Store,
    sdk: Mutex<Option<(Sdk, Instant)>>,
    seen: Mutex<Option<(Found, Instant)>>,
    /// Held by the one that looks.
    androids: tokio::sync::Mutex<sdk::Androids>,
    looked: tokio::sync::Notify,
    getting: Mutex<Getting>,
    tools: Mutex<Option<Tools>>,
    hub: tokio::sync::Mutex<Option<Arc<Hub>>>,
    /// When the hub was last needed.
    needed: Mutex<Instant>,
    starts: Mutex<HashMap<String, Start>>,
    ios: Mutex<Option<Download>>,
    /// The phones that somebody looks at.
    watched: Mutex<HashMap<String, Arc<Watched>>>,
    viewers: AtomicU64,
    line: Line,
    agents: agent::Agents,
    away: Mutex<HashMap<kybern_protocol::ThreadId, String>>,
    person: Mutex<Option<Instant>>,
    opened: tokio::sync::broadcast::Sender<PhoneOpenedNotification>,
    pub daemon: std::sync::OnceLock<std::sync::Weak<crate::state::Inner>>,
}

impl Shared for Phones {
    const NAME: &str = "phone";

    fn person_has(&self, key: &str) -> bool {
        lock(&self.watched).get(key).is_some_and(|watched| watched.is_held())
    }

    fn changed(&self) {
        for watched in lock(&self.watched).values() {
            watched.tell();
        }
    }
}

impl Phones {
    pub fn new(root: PathBuf, in_box: bool, settings: SettingsStore, store: Store) -> Self {
        Self {
            root,
            in_box,
            settings,
            store,
            sdk: Default::default(),
            seen: Default::default(),
            androids: Default::default(),
            looked: Default::default(),
            getting: Default::default(),
            tools: Default::default(),
            hub: Default::default(),
            needed: Mutex::new(Instant::now()),
            starts: Default::default(),
            ios: Default::default(),
            watched: Default::default(),
            viewers: AtomicU64::new(0),
            line: Line::default(),
            agents: Default::default(),
            away: Default::default(),
            person: Default::default(),
            opened: tokio::sync::broadcast::channel(8).0,
            daemon: Default::default(),
        }
    }

    /// Phones that agents open, here and elsewhere, for the clients that are connected.
    pub fn subscribe_opened(&self) -> tokio::sync::broadcast::Receiver<PhoneOpenedNotification> {
        self.opened.subscribe()
    }

    pub fn tell_opened(&self, opened: PhoneOpenedNotification) {
        let _ = self.opened.send(opened);
    }

    fn person_was_here(&self) {
        *lock(&self.person) = Some(Instant::now());
    }

    /// In a box: an agent outside of it uses the phone.
    pub fn has_guest(&self) -> bool {
        self.agents.has_guest()
    }

    /// How long ago a person used a phone here.
    pub fn person_idle(&self) -> Option<Duration> {
        lock(&self.person).map(|at| at.elapsed())
    }

    /// The machine of the phone that this agent opened last, where it isn't here.
    pub fn away(&self, thread: kybern_protocol::ThreadId) -> Option<String> {
        lock(&self.away).get(&thread).cloned()
    }

    pub fn went_to(&self, thread: kybern_protocol::ThreadId, machine: Option<String>) {
        let mut away = lock(&self.away);
        match machine {
            Some(machine) => drop(away.insert(thread, machine)),
            None => drop(away.remove(&thread)),
        }
    }

    /// Agents may use phones, and this machine can have some.
    pub fn offers_agents(&self) -> bool {
        self.agents_may() && self.can_have_some()
    }

    /// This machine has tools for phones, or is a Mac. As far as somebody looked: see [`run`].
    pub fn can_have_some(&self) -> bool {
        lock(&self.sdk).as_ref().is_some_and(|(sdk, _)| !sdk.is_empty())
    }

    /// What the person said about agents. `None`: nobody asked yet.
    pub fn answer(&self) -> Option<bool> {
        if self.in_box { Some(true) } else { self.settings.get().phones.agents }
    }

    /// Whether agents may use the phones of this machine. A box's phone is there for them.
    pub fn agents_may(&self) -> bool {
        self.answer() == Some(true)
    }

    /// The daemon that these phones belong to, until it stops.
    pub fn daemon(&self) -> Result<AppState> {
        let inner = self.daemon.get().and_then(std::sync::Weak::upgrade).context("Kybern is stopping.")?;
        Ok(AppState { inner })
    }

    // ---- which phones there are ----

    async fn sdk(&self) -> Sdk {
        let known = lock(&self.sdk).clone();
        if let Some((sdk, _)) = known.filter(|(_, at)| at.elapsed() < TOOLS_FRESH) {
            return sdk;
        }
        let sdk = Sdk::find(self.in_box).await;
        *lock(&self.sdk) = Some((sdk.clone(), Instant::now()));
        sdk
    }

    /// Look at everything again, unless somebody just did.
    async fn look(&self, fresh: Duration) -> Found {
        let mut androids = self.androids.lock().await;
        if let Some((found, _)) = lock(&self.seen).as_ref().filter(|(_, at)| at.elapsed() < fresh) {
            return found.clone();
        }
        let found = self.sdk().await.look(&mut androids).await;
        *lock(&self.seen) = Some((found.clone(), Instant::now()));
        if let Ok(hub) = self.hub.try_lock()
            && let Some(hub) = &*hub
        {
            for seen in &found.phones {
                if let (At::Simulator(udid), PhoneState::Off) = (&seen.at, seen.phone.state) {
                    hub.forget_soon(udid);
                }
            }
        }
        self.looked.notify_waiters();
        found
    }

    /// The phones as the last look found them, with what this daemon knows of their starts.
    fn phones(&self, found: &Found) -> Vec<Phone> {
        let mut starts = lock(&self.starts);
        let told = found.phones.iter().map(|seen| {
            let mut phone = seen.phone.clone();
            match starts.get(&phone.id) {
                Some(Start::Since(since)) if phone.state != PhoneState::On || boots_on(&seen.at) => {
                    if since.elapsed() < LONGEST_START {
                        phone.state = PhoneState::Starting;
                    } else {
                        let problem = not_started(&phone.name, "it took longer than ten minutes");
                        phone.problem = Some(problem.clone());
                        starts.insert(phone.id.clone(), Start::Failed(problem.into()));
                    }
                }
                Some(Start::Since(_)) => drop(starts.remove(&phone.id)),
                Some(Start::Failed(problem)) if phone.state == PhoneState::Off => phone.problem = Some((**problem).clone()),
                Some(Start::Failed(_)) => drop(starts.remove(&phone.id)),
                None => {}
            }
            phone
        });
        told.collect()
    }

    pub async fn list(self: &Arc<Self>, open: bool) -> PhonesListResult {
        let known = lock(&self.seen).clone();
        let found = match known {
            Some((found, at)) => {
                if at.elapsed() >= FRESH {
                    let phones = self.clone();
                    tokio::spawn(async move { phones.look(FRESH).await });
                }
                Some(found)
            }
            None => {
                let phones = self.clone();
                let looking = tokio::spawn(async move { phones.look(FRESH).await });
                tokio::time::timeout(FIRST_LOOK, looking).await.ok().and_then(Result::ok)
            }
        };
        let agents = self.answer();
        let Some(found) = found else {
            return PhonesListResult {
                state: PhonesState::Looking,
                phones: Vec::new(),
                needs: Vec::new(),
                progress: None,
                problem: None,
                agents,
            };
        };
        if open && !found.phones.is_empty() {
            self.get_ready();
        }
        let getting = lock(&self.getting).clone();
        let (state, mut problem) = match getting {
            Getting::Busy => (PhonesState::Installing, None),
            Getting::Failed(problem) => (PhonesState::Failed, Some(*problem)),
            Getting::Nothing => (PhonesState::Ready, None),
        };
        let mut progress = None;
        match lock(&self.ios).clone() {
            Some(Download::Busy(said)) => progress = Some(said),
            Some(Download::Failed(why)) => problem = problem.or(Some(*why)),
            None => {}
        }
        PhonesListResult { state, phones: self.phones(&found), needs: found.needs, progress, problem, agents }
    }

    async fn find(&self, id: &str) -> Result<Seen, Box<Problem>> {
        let find = |found: Found| found.phones.into_iter().find(|seen| seen.phone.id == id);
        // Nothing that was seen a moment ago is asked for again.
        for fresh in [Duration::from_secs(5), Duration::ZERO] {
            if let Some(mut seen) = find(self.look(fresh).await) {
                if boots_on(&seen.at) && matches!(lock(&self.starts).get(id), Some(Start::Since(_))) {
                    seen.phone.state = PhoneState::Starting;
                }
                return Ok(seen);
            }
        }
        Err(gone(id).into())
    }

    // ---- the helpers ----

    fn has_tools(&self) -> bool {
        lock(&self.tools).is_some()
    }

    /// Get the helpers in the background, unless they are there or couldn't be had.
    fn get_ready(self: &Arc<Self>) {
        if self.has_tools() || !matches!(*lock(&self.getting), Getting::Nothing) {
            return;
        }
        let phones = self.clone();
        tokio::spawn(async move { phones.tools().await });
    }

    async fn tools(&self) -> Result<Tools, Box<Problem>> {
        let known = lock(&self.tools).clone();
        if let Some(tools) = known {
            return Ok(tools);
        }
        let installed = install::installed(&self.root, self.in_box).await;
        let tools = match installed {
            Some(tools) => Ok(tools),
            None => {
                *lock(&self.getting) = Getting::Busy;
                install::install(&self.root, self.in_box).await
            }
        };
        match tools {
            Ok(tools) => {
                *lock(&self.getting) = Getting::Nothing;
                *lock(&self.tools) = Some(tools.clone());
                Ok(tools)
            }
            Err(error) => {
                tracing::warn!(target: "kybern::phones", error = %format!("{error:#}"), "the phone helpers can't be installed");
                let (kind, help) = match error.chain().any(|cause| cause.is::<reqwest::Error>()) {
                    true => (ProblemKind::Offline, "Check the internet connection, then try again."),
                    false => (ProblemKind::Internal, "Check that there is free disk space, then try again."),
                };
                let problem = Problem::new(kind, format!("{error:#}"))
                    .with_subject(phone_subjects::HELPERS)
                    .with_copy("Phones couldn’t be set up", help);
                *lock(&self.getting) = Getting::Failed(problem.clone().into());
                Err(problem.into())
            }
        }
    }

    /// Somebody tries again after the helpers couldn't be had.
    fn forget_failure(&self) {
        let mut getting = lock(&self.getting);
        if matches!(*getting, Getting::Failed(_)) {
            *getting = Getting::Nothing;
        }
    }

    fn needs_hub(&self) {
        *lock(&self.needed) = Instant::now();
    }

    async fn hub(self: &Arc<Self>) -> Result<Arc<Hub>, Box<Problem>> {
        self.needs_hub();
        let tools = self.tools().await?;
        let mut hub = self.hub.lock().await;
        if let Some(running) = hub.as_ref().filter(|hub| !hub.is_gone()) {
            return Ok(running.clone());
        }
        let sdk = self.sdk().await;
        match Hub::start(&self.root, &tools, &sdk).await {
            Ok(started) => {
                let started = Arc::new(started);
                if hub.replace(started.clone()).is_none() {
                    tokio::spawn(self.clone().tend());
                }
                Ok(started)
            }
            Err(error) => {
                tracing::warn!(target: "kybern::phones", error = %format!("{error:#}"), "the device hub didn't start");
                let problem = Problem::new(ProblemKind::Internal, format!("{error:#}"))
                    .with_subject(phone_subjects::HELPERS)
                    .with_copy("Phones couldn’t be reached", "The program that shows them didn’t start.");
                Err(problem.into())
            }
        }
    }

    /// Ends the hub once nobody needs it. For as long as it runs.
    async fn tend(self: Arc<Self>) {
        loop {
            tokio::time::sleep(Duration::from_secs(5)).await;
            self.rest_by_the_clock();
            let starts = lock(&self.starts).values().any(|start| matches!(start, Start::Since(_)));
            if starts || !lock(&self.watched).is_empty() || self.agents.any_recently(LINGER) {
                self.needs_hub();
            }
            let mut hub = self.hub.lock().await;
            if lock(&self.needed).elapsed() >= LINGER {
                *hub = None;
                tracing::info!(target: "kybern::phones", "nobody uses phones, so the device hub ends");
                return;
            }
        }
    }

    // ---- turning one on and off ----

    /// On its way when this answers. [`Self::list`] has the rest.
    pub async fn start(self: &Arc<Self>, id: &str) -> Result<(), Box<Problem>> {
        let seen = self.find(id).await?;
        if seen.phone.state == PhoneState::On {
            return Ok(());
        }
        if matches!(lock(&self.starts).insert(id.to_owned(), Start::Since(Instant::now())), Some(Start::Since(_))) {
            return Ok(());
        }
        let (phones, id) = (self.clone(), id.to_owned());
        tokio::spawn(async move {
            let started = async {
                let hub = phones.hub().await?;
                let asked = match &seen.at {
                    At::Simulator(udid) => {
                        async {
                            hub.forget(udid).await?;
                            hub.boot("ios", udid).await?;
                            hub.attach(udid).await
                        }
                        .await
                    }
                    At::Avd(name) => hub.boot("android", name).await,
                    At::Android(_) => Ok(()),
                };
                asked.map_err(|error| Box::new(not_started(&seen.phone.name, format!("{error:#}"))))
            };
            match started.await {
                Err(problem) => {
                    tracing::warn!(target: "kybern::phones", detail = problem.detail.as_deref(), "a phone didn't start");
                    lock(&phones.starts).insert(id, Start::Failed(problem));
                }
                Ok(()) if boots_on(&seen.at) => drop(lock(&phones.starts).remove(&id)),
                Ok(()) => {}
            }
            phones.look(Duration::ZERO).await;
        });
        Ok(())
    }

    pub async fn stop(self: &Arc<Self>, id: &str) -> Result<(), Box<Problem>> {
        let seen = self.find(id).await?;
        lock(&self.starts).remove(id);
        let off = async {
            match &seen.at {
                At::Simulator(udid) => self.sdk().await.simctl(&["shutdown", udid]).await.map(drop),
                At::Android(_) if seen.phone.real || self.in_box => anyhow::bail!("this phone is turned off by hand"),
                At::Android(serial) => self.sdk().await.adb(serial, &["emu", "kill"]).await.map(drop),
                At::Avd(_) => Ok(()),
            }
        };
        off.await.map_err(|error| {
            let problem = Problem::new(ProblemKind::Internal, format!("{error:#}"));
            Box::new(problem.with_copy(format!("{} didn’t turn off", seen.phone.name), "Try again."))
        })?;
        self.look(Duration::ZERO).await;
        Ok(())
    }

    /// A PNG of the whole screen.
    pub async fn screenshot(&self, id: &str) -> Result<Vec<u8>, Box<Problem>> {
        let seen = self.find(id).await?;
        let sdk = self.sdk().await;
        let taken = async {
            let png = match &seen.at {
                At::Android(serial) => {
                    let mut command = sdk.command(sdk.adb.as_ref().context("this machine has no adb")?);
                    command.args(["-s", serial, "exec-out", "screencap", "-p"]);
                    let output = tokio::time::timeout(Duration::from_secs(30), command.output()).await.context("it took too long")??;
                    anyhow::ensure!(output.stdout.starts_with(b"\x89PNG"), "{}", String::from_utf8_lossy(&output.stderr).trim());
                    output.stdout
                }
                At::Simulator(udid) => {
                    // Xcode 27 takes "-" for the name of a file.
                    let file = hub::folder(&self.root)?.join(format!("{}.png", uuid::Uuid::new_v4()));
                    let taken = sdk.simctl(&["io", udid, "screenshot", "--type=png", &file.to_string_lossy()]).await;
                    let png = tokio::fs::read(&file).await;
                    let _ = tokio::fs::remove_file(&file).await;
                    taken?;
                    png?
                }
                At::Avd(_) => anyhow::bail!("it is off"),
            };
            Ok(png)
        };
        taken.await.map_err(|error| {
            let problem = Problem::new(ProblemKind::Internal, format!("{error:#}")).with_subject(phone_subjects::NO_PICTURE);
            Box::new(problem.with_copy("The screenshot wasn’t taken", format!("Check that {} is on, then try again.", seen.phone.name)))
        })
    }

    // ---- what a machine lacks ----

    /// Do something about it here. What comes back is a page for the client to open instead.
    pub async fn fix(self: &Arc<Self>, need: Option<PhoneNeed>) -> Result<Option<String>, Box<Problem>> {
        let open = |what: &'static [&'static str]| async move {
            let opened = self.sdk().await.run("/usr/bin/open".as_ref(), what, Duration::from_secs(20)).await;
            opened.map(|_| None).map_err(|error| Box::new(Problem::new(ProblemKind::Internal, format!("{error:#}"))))
        };
        match need {
            None => {
                self.forget_failure();
                self.get_ready();
                Ok(None)
            }
            // It opens where Xcode goes, which may be another computer than the client's.
            Some(PhoneNeed::Xcode) => open(&["macappstore://apps.apple.com/app/id497799835"]).await,
            Some(PhoneNeed::XcodeSetup) => open(&["-a", "Xcode"]).await,
            Some(PhoneNeed::Ios) => {
                self.install_ios();
                Ok(None)
            }
            Some(PhoneNeed::Android) => Ok(Some("https://developer.android.com/studio".into())),
            Some(PhoneNeed::Emulator) => Ok(Some("https://developer.android.com/studio/run/managing-avds".into())),
        }
    }

    fn install_ios(self: &Arc<Self>) {
        {
            let mut ios = lock(&self.ios);
            if matches!(*ios, Some(Download::Busy(_))) {
                return;
            }
            *ios = Some(Download::Busy(String::new()));
        }
        let phones = self.clone();
        tokio::spawn(async move {
            let done = phones.download_ios().await;
            *lock(&phones.ios) = done.err().map(|error| {
                tracing::warn!(target: "kybern::phones", error = %format!("{error:#}"), "iOS wasn't installed");
                let problem = Problem::new(ProblemKind::Internal, format!("{error:#}"));
                let problem =
                    problem.with_copy("iOS wasn’t installed", "Check the internet connection and the free space, then try again.");
                Download::Failed(problem.into())
            });
            phones.look(Duration::ZERO).await;
        });
    }

    async fn download_ios(&self) -> Result<()> {
        use tokio::io::AsyncReadExt as _;
        let sdk = self.sdk().await;
        let mut command = sdk.command(sdk.xcrun.as_ref().context("this machine has no Xcode")?);
        command.args(["xcodebuild", "-downloadPlatform", "iOS"]).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped());
        let mut download = command.spawn()?;
        let (mut out, mut errors) = (download.stdout.take().context("no output")?, download.stderr.take().context("no output")?);
        let errors = tokio::spawn(async move {
            let mut text = String::new();
            let _ = errors.read_to_string(&mut text).await;
            text
        });
        let (mut some, mut last) = ([0; 2048], String::new());
        while let Ok(read @ 1..) = out.read(&mut some).await {
            last.push_str(&String::from_utf8_lossy(&some[..read]));
            let over = last.len().saturating_sub(400);
            last = last.chars().skip(over).collect();
            if let Some(progress) = progress(&last) {
                *lock(&self.ios) = Some(Download::Busy(progress));
            }
        }
        let status = download.wait().await?;
        anyhow::ensure!(status.success(), "{} {}", last.trim(), errors.await.unwrap_or_default().trim());
        Ok(())
    }

    fn next_viewer(&self) -> u64 {
        self.viewers.fetch_add(1, Ordering::Relaxed) + 1
    }
}

/// Tell the other machines how things are here, and a machine that waits for the person's answer what it was.
fn tell(state: &AppState, told: &mut HashMap<String, kybern_protocol::SettingsStamp>) {
    use kybern_protocol::features;
    // The phones of its sandboxes count as its own.
    let has_some = state.phones.can_have_some() || !boxes::all(&state.store).is_empty();
    state.network.set_dynamic_feature(features::PHONES_AGENTS_V1, has_some && state.phones.agents_may());
    state.network.set_dynamic_feature(features::PHONES_ASK_V1, has_some && state.phones.answer().is_none());
    if state.phones.in_box || state.phones.answer().is_none() {
        return;
    }
    for machine in state.orchestrator.machines_that_ask_about_phones() {
        match crate::settings_share::pass_on(state, "phones", &machine, told.get(&machine)) {
            Ok(Some(stamp)) => drop(told.insert(machine, stamp)),
            Ok(None) => {}
            Err(error) => {
                tracing::info!(target: "kybern::phones", error = error.message, "could not pass on whether agents may use phones")
            }
        }
    }
}

/// For the daemon's life: agents let go when their turns end, phones that they started are turned off after them, and the other
/// machines learn whether agents may use phones here.
pub async fn run(state: AppState) {
    use kybern_protocol::EventPayload;
    let mut events = state.events.subscribe();
    let mut settings = state.settings.subscribe();
    let mut every = tokio::time::interval(Duration::from_secs(60));
    every.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut answer = state.phones.answer();
    let mut told = HashMap::new();
    loop {
        tokio::select! {
            _ = state.shutdown.cancelled() => break,
            event = events.recv() => match event {
                Ok(event) => {
                    if matches!(event.payload, EventPayload::TurnCompleted { .. } | EventPayload::TurnFailed { .. }) {
                        state.phones.turn_ended(event.thread_id);
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            },
            changed = settings.recv() => {
                if matches!(changed, Err(tokio::sync::broadcast::error::RecvError::Closed)) {
                    break;
                }
                let now = state.phones.answer();
                if let Some(agents) = now.filter(|_| now != answer) {
                    // It was given in the panel or on another machine, and nobody has to answer a second time.
                    state.orchestrator.close_phone_questions(agents).await;
                }
                answer = now;
                tell(&state, &mut told);
            }
            _ = every.tick() => {
                // The hub does it too, and a phone can be used without one.
                state.phones.rest_by_the_clock();
                if state.phones.answer() != Some(false) {
                    // Only where the tools are: nothing is started for it.
                    state.phones.sdk().await;
                }
                tell(&state, &mut told);
                for (phone, thread) in state.phones.started() {
                    // A Mac with iPhones doesn't know the threads that use them.
                    let known = state.box_home.is_none() || matches!(state.store.thread_get(thread), Ok(Some(_)));
                    if state.phones.is_forgotten(thread) || known && crate::settle::is_settled(&state, thread).await {
                        state.phones.release(&phone, thread).await;
                    }
                }
                state.phones.rest_agent_device().await;
            }
        }
    }
    *state.phones.hub.lock().await = None;
}

/// How far xcodebuild is: "… 12.3% (1.1 GB of 8.4 GB)" is "1.1 of 8.4 GB".
fn progress(said: &str) -> Option<String> {
    let (_, last) = said.rsplit_once('(').filter(|(_, last)| last.contains(" of ") && last.contains(')'))?;
    let (done, all) = last.split_once(')')?.0.split_once(" of ")?;
    let (number, unit) = done.split_once(' ')?;
    Some(if all.ends_with(unit) { format!("{number} of {all}") } else { format!("{done} of {all}") })
}

/// Xcode calls a simulator booted long before it shows anything, so its start ends when that is over.
fn boots_on(at: &At) -> bool {
    matches!(at, At::Simulator(_))
}

fn not_started(name: &str, why: impl Into<String>) -> Problem {
    Problem::new(ProblemKind::Internal, why)
        .with_subject(phone_subjects::NOT_STARTED)
        .with_copy(format!("{name} didn’t start"), "Try again. If it keeps failing, start it once outside Kybern to see why.")
}

fn gone(id: &str) -> Problem {
    Problem::new(ProblemKind::NotFound, format!("no phone {id}"))
        .with_subject(phone_subjects::GONE)
        .with_copy("This phone isn’t there any more", "Choose another one.")
}

fn lock<T>(shared: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    shared.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_download_says_how_far_it_is() {
        let said = "Finding content...\nDownloading iOS 27.1 Simulator (24B80): 3.5% (288.2 MB of 8.23 GB)\rDownloading iOS 27.1 Simulator (24B80): 13.1% (1.1 GB of 8.23 GB)";
        assert_eq!(progress(said).as_deref(), Some("1.1 of 8.23 GB"));
        assert_eq!(progress("Downloading iOS 27.1 Simulator (24B80): 3.5% (288.2 MB of 8.23 GB)").as_deref(), Some("288.2 MB of 8.23 GB"));
        assert_eq!(progress("Downloading iOS 27.1 Simulator (24B80): 3.5% (288.2 MB o"), None);
    }
}
