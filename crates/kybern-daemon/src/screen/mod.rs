//! The screen of a sandbox, for the people who look at it: this is the box daemon's side.
//!
//! ```text
//! client ──/screen/<ticket>/stream──> home daemon ──(its own socket)──> box daemon ──loopback──> screen-relay ──> X11, Wayland
//!          pictures, sound, state <─────────────────────────────────────    │  who has control
//!          input, acknowledgements ─────────────────────────────────────>   └─ agents wait (`hold`)
//! ```
//!
//! One WebSocket per client and screen, apart from the one with the calls, so that a picture never waits for an answer or the
//! other way around. Binary messages are screen-relay's own ([`wire`]): pictures, the pointer's shape and sound come, and
//! acknowledgements and input go. Text messages are [`Told`] and [`Asked`]. A person's input doesn't go to the engine on the
//! connection of their pictures: all of it passes [`control::Control`] and one connection of ours, which is the only one that the
//! engine lets do anything.
//!
//! **Nothing piles up.** Each hop has one message in hand and waits until it is sent. The engine only takes the next picture of
//! the screen when the client's acknowledgements say that the line is free, so on a slow line it takes fewer, always of what
//! the screen shows then. On a line that is much slower than it expected, another engine begins with less ([`Screen::slower`]).
//!
//! **A new size** needs a new engine. The client's connection stays: it sees a picture of another size.
//!
//! Nothing here writes to the log what a person typed, copied or sees.

pub mod control;
pub mod display;
mod engine;
pub mod files;
pub mod hold;
pub mod wire;
#[cfg(target_os = "linux")]
mod x11;

use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::Result;
use axum::extract::ws::{CloseFrame, Message, WebSocket};
use futures::stream::SplitSink;
use futures::{SinkExt as _, StreamExt as _};
use kybern_protocol::{EventPayload, Problem, ProblemKind, ProviderKind, ThreadId, sandbox_subjects};
use serde::{Deserialize, Serialize};
use tokio::sync::{broadcast, mpsc, watch};
use tokio_tungstenite::tungstenite::Message as EngineMessage;

use self::control::{Agent, Control, Viewer};
use self::display::{Looks, Target};
use self::engine::{Engine, Stream};
use crate::previews::tickets::TicketKind;
use crate::state::AppState;

/// The engine sends to four, and one of those is our own connection.
const MOST_VIEWERS: usize = 3;
/// The engine stops when nobody has looked for this long.
const LINGER: Duration = Duration::from_secs(60);
/// How often an agent's pointer is looked at while someone watches it.
const POINTER: Duration = Duration::from_millis(50);
/// An engine that runs on but let a client go after this long did so because nothing arrived there.
const TOO_SLOW: Duration = Duration::from_secs(2);
/// On a slow line pictures still arrive one by one.
const SILENT: Duration = Duration::from_millis(1500);
/// A line that kept up for this long carries what the engine sends, and something else went wrong.
const FITS: Duration = Duration::from_secs(20);
/// Between two tries when the engine ended.
const AGAIN: Duration = Duration::from_millis(400);
const SMALLEST: (u16, u16) = (320, 240);
const LARGEST: (u16, u16) = (4096, 4096);
/// More than the engine takes.
const LARGEST_CLIPBOARD: usize = 256 * 1024;

/// What a client is told besides pictures.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Told {
    State {
        /// Pictures come once this is true. Until then the box gets its screen ready.
        live: bool,
        /// The program that sends the pictures has to be fetched and built first.
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        first: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        agent: Option<ToldAgent>,
        /// This client has the mouse and keyboard.
        mine: bool,
        /// The screen may get another size now.
        resizable: bool,
    },
    /// Where the agent's pointer is, in the screen's own pixels.
    Pointer { x: i32, y: i32 },
    /// The pointer's new shape by its CSS name, after the picture of it. For a client that can't show a picture as its pointer.
    Cursor { name: String },
    /// Something was copied there.
    Clipboard { text: String },
    /// There is no picture, and this is why. A `retry` tries again.
    Failed { problem: Box<Problem> },
}

#[derive(Debug, Clone, PartialEq, Serialize)]
struct ToldAgent {
    provider: ProviderKind,
    name: &'static str,
    /// Threads that share a screen each have an agent.
    thread: ThreadId,
}

/// What a client asks for besides its input. Everything but `retry` needs a ticket that may use the screen.
#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Asked {
    Take,
    Give,
    Resize {
        width: u16,
        height: u16,
    },
    /// Text for the clipboard there, before the keys that paste it.
    Clipboard {
        text: String,
    },
    Retry,
}

/// How a client begins: what sound it can play, and how large its room is.
#[derive(Debug, Default, Deserialize)]
pub struct Wish {
    audio: Option<String>,
    width: Option<u16>,
    height: Option<u16>,
}

/// The screens of this box that somebody looks at, and who uses them.
#[derive(Default)]
pub struct Screens {
    open: Mutex<HashMap<String, Arc<Screen>>>,
    /// The agents whose turn now has used a screen.
    agents: Mutex<HashMap<ThreadId, Agent>>,
    /// When a person last opened a screen or did something on one. An open screen by itself is no use of the box.
    person: Mutex<Option<Instant>>,
    viewers: AtomicU64,
}

impl Screens {
    fn person_was_here(&self) {
        *lock(&self.person) = Some(Instant::now());
    }

    /// How long ago a person used a screen here.
    pub fn person_idle(&self) -> Option<Duration> {
        lock(&self.person).map(|at| at.elapsed())
    }

    fn agent_uses(&self, state: &AppState, thread_id: ThreadId) {
        let Ok(Some(thread)) = state.store.thread_get(thread_id) else { return };
        let agent = Agent { thread: thread_id, provider: thread.provider.kind };
        lock(&self.agents).insert(thread_id, agent.clone());
        if let Some(screen) = self.of(state, thread_id) {
            screen.change(|control| control.uses(agent));
        }
    }

    fn agent_rests(&self, thread_id: ThreadId) {
        if lock(&self.agents).remove(&thread_id).is_some() {
            for screen in lock(&self.open).values() {
                screen.change(|control| control.rests(thread_id));
            }
        }
    }

    /// The open screen that this thread's agent uses: its own where agents have one, else the one they share.
    fn of(&self, state: &AppState, thread_id: ThreadId) -> Option<Arc<Screen>> {
        let own = display::own(session(state, thread_id).as_deref());
        let open = lock(&self.open);
        match own {
            Some(own) => open.get(own.key()).cloned(),
            None => open.values().find(|screen| !screen.own).cloned(),
        }
    }
}

/// The agent's own id of its conversation, which t3os names its screen after.
fn session(state: &AppState, thread_id: ThreadId) -> Option<String> {
    state.store.thread_get(thread_id).ok()??.provider_session_id
}

/// One screen that somebody looks at. It ends a while after the last one left.
struct Screen {
    target: Target,
    /// It belongs to one agent session.
    own: bool,
    looks: Looks,
    control: Mutex<Control>,
    /// Something changed that clients are told.
    changed: watch::Sender<u64>,
    engine: tokio::sync::Mutex<Option<Arc<Running>>>,
    /// What an engine begins with, in bits a second.
    rate: AtomicU32,
    viewers: AtomicUsize,
    left: Mutex<Instant>,
}

/// An engine, and our own connection to it.
struct Running {
    engine: Engine,
    input: mpsc::Sender<[u8; wire::RECORD]>,
    /// Something was copied on the screen.
    copied: broadcast::Sender<()>,
}

impl Screen {
    fn change(&self, change: impl FnOnce(&mut Control)) {
        let let_go = {
            let mut control = lock(&self.control);
            let held = control.held();
            change(&mut control);
            held && !control.held()
        };
        if let_go {
            // Nothing stays pressed for the agent that goes on.
            self.press(wire::RELEASE_ALL);
        }
        self.changed.send_modify(|count| *count += 1);
    }

    /// Give a record to the engine. When it takes none any more, it is on its way out, and nothing should wait for it.
    fn press(&self, record: [u8; wire::RECORD]) {
        if let Ok(engine) = self.engine.try_lock()
            && let Some(running) = &*engine
        {
            let _ = running.input.try_send(record);
        }
    }

    fn told(&self, viewer: Viewer, live: bool, first: bool) -> Told {
        let control = lock(&self.control);
        let agent =
            control.agent().map(|agent| ToldAgent { provider: agent.provider, name: agent.provider.display_name(), thread: agent.thread });
        Told::State { live, first, agent, mine: control.is_mine(viewer), resizable: control.may_resize() }
    }

    /// The engine, started when it isn't running.
    async fn engine(&self, state: &AppState) -> Result<Arc<Running>> {
        let mut engine = self.engine.lock().await;
        if let Some(running) = engine.as_ref().filter(|running| !running.engine.is_gone()) {
            return Ok(running.clone());
        }
        *engine = None;
        engine::sound(&self.target).await;
        let running = Arc::new(Running::start(state, &self.target, self.rate.load(Ordering::Relaxed)).await?);
        *engine = Some(running.clone());
        Ok(running)
    }

    async fn resize(&self, state: &AppState, width: u16, height: u16) -> Result<()> {
        // Even, as H.264 wants it.
        let width = width.clamp(SMALLEST.0, LARGEST.0) & !1;
        let height = height.clamp(SMALLEST.1, LARGEST.1) & !1;
        // Held until the new engine runs: two that drag at once get one size after the other.
        let mut engine = self.engine.lock().await;
        if !lock(&self.control).may_resize() || self.looks.size().await == Some((width, height)) {
            return Ok(());
        }
        // An engine reads a screen of one size. It goes before the size does, so that it never reads past the edge.
        if let Some(running) = engine.take() {
            running.engine.stop().await;
        }
        let resized = self.looks.resize(width, height).await;
        *engine = Some(Arc::new(Running::start(state, &self.target, self.rate.load(Ordering::Relaxed)).await?));
        resized
    }

    /// The line to a client didn't keep up with this engine for three seconds, and it gave up. It would begin again as fast as
    /// before and lose the client again, so another one begins slower and finds its way up from there. False: this was the slowest.
    async fn slower(&self, state: &AppState, running: &Arc<Running>) -> Result<bool> {
        let mut engine = self.engine.lock().await;
        if !engine.as_ref().is_some_and(|now| Arc::ptr_eq(now, running)) {
            // Another client's line was slow too.
            return Ok(true);
        }
        let rate = self.rate.load(Ordering::Relaxed);
        if rate <= engine::SLOWEST {
            return Ok(false);
        }
        self.rate.store((rate / 4).max(engine::SLOWEST), Ordering::Relaxed);
        *engine = None;
        running.engine.stop().await;
        *engine = Some(Arc::new(Running::start(state, &self.target, self.rate.load(Ordering::Relaxed)).await?));
        Ok(true)
    }

    /// Looks after the screen for as long as anybody watches it.
    async fn tend(self: Arc<Self>, state: AppState) {
        let mut every = tokio::time::interval(Duration::from_millis(500));
        every.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut changed = self.changed.subscribe();
        let mut kept: Option<Instant> = None;
        loop {
            tokio::select! {
                _ = state.shutdown.cancelled() => break,
                _ = every.tick() => {}
                _ = changed.changed() => {}
            }
            for thread_id in hold::used(&state.paths.root) {
                state.screens.agent_uses(&state, thread_id);
            }
            let now = Instant::now();
            let runs_out = {
                let mut control = lock(&self.control);
                let held = control.held();
                control.tick(now);
                held && !control.held()
            };
            if runs_out {
                self.change(|_| {});
                self.press(wire::RELEASE_ALL);
            }
            let held = lock(&self.control).held();
            if held && kept.is_none_or(|at| at.elapsed() >= hold::RENEW) {
                kept = Some(now);
                hold::keep(&state.paths.root, &self.target).await;
            } else if !held && kept.take().is_some() {
                hold::release(&state.paths.root, &self.target).await;
            }
            // Under the lock that a new viewer takes too, so that nobody joins a screen that is going.
            let mut open = lock(&state.screens.open);
            if self.viewers.load(Ordering::Relaxed) == 0 && lock(&self.left).elapsed() >= LINGER {
                open.remove(self.target.key());
                break;
            }
        }
        if kept.is_some() {
            hold::release(&state.paths.root, &self.target).await;
        }
        if let Some(running) = self.engine.lock().await.take() {
            running.engine.stop().await;
        }
    }
}

impl Running {
    async fn start(state: &AppState, target: &Target, rate: u32) -> Result<Self> {
        let engine = Engine::start(&state.paths.root, target, rate).await?;
        // Sound only makes it a connection without pictures. It is turned off at once.
        let ours = engine.connect("/stream?clipboard=1&audio=pcm&video=0").await?;
        let (input, records) = mpsc::channel(256);
        let copied = broadcast::channel(4).0;
        tokio::spawn(own_connection(ours, records, copied.clone()));
        Ok(Self { engine, input, copied })
    }
}

/// The one connection that the engine takes input from. It ends with the engine, or once nobody can send any more.
async fn own_connection(ours: Stream, mut records: mpsc::Receiver<[u8; wire::RECORD]>, copied: broadcast::Sender<()>) {
    let (mut to, mut from) = ours.split();
    let mut generation = None;
    loop {
        tokio::select! {
            // Input before the first message can't be numbered yet, and waits for it.
            record = records.recv(), if generation.is_some() => {
                let Some(record) = record else { break };
                let message = wire::message(wire::INPUT, generation.unwrap_or_default(), &record);
                if to.send(EngineMessage::binary(message)).await.is_err() { break }
            }
            message = from.next() => {
                let Some(Ok(message)) = message else { break };
                let EngineMessage::Binary(bytes) = message else { continue };
                if generation.is_none() {
                    generation = wire::generation(&bytes);
                    let quiet = wire::message(wire::TRACKS, generation.unwrap_or_default(), &[0]);
                    if to.send(EngineMessage::binary(quiet)).await.is_err() { break }
                }
                if wire::kind(&bytes) == Some(wire::CLIPBOARD) {
                    let _ = copied.send(());
                }
            }
        }
    }
    let _ = to.close().await;
}

/// The screen that a thread sees, tended from its first viewer on. The place of a viewer in it is taken already.
async fn enter(state: &AppState, thread_id: ThreadId, size: Option<(u16, u16)>) -> Result<Seat, Box<Problem>> {
    let session = session(state, thread_id);
    let own = display::own(session.as_deref()).is_some();
    let target = display::find(session.as_deref(), size).await.map_err(|error| failed(&error))?;
    let known = lock(&state.screens.open).get(target.key()).cloned();
    let screen = match known {
        Some(screen) => screen,
        None => {
            let looks = Looks::open(target.clone()).await;
            let mut open = lock(&state.screens.open);
            let there = open.get(target.key()).cloned();
            there.unwrap_or_else(|| {
                let mut control = Control::default();
                let agents = lock(&state.screens.agents);
                for agent in agents.values().filter(|agent| !own || agent.thread == thread_id) {
                    control.uses(agent.clone());
                }
                let screen = Arc::new(Screen {
                    target: target.clone(),
                    own,
                    looks,
                    control: Mutex::new(control),
                    changed: watch::channel(0).0,
                    engine: Default::default(),
                    rate: AtomicU32::new(engine::FASTEST_START),
                    viewers: AtomicUsize::new(0),
                    left: Mutex::new(Instant::now()),
                });
                open.insert(target.key().to_owned(), screen.clone());
                tokio::spawn(screen.clone().tend(state.clone()));
                screen
            })
        }
    };
    // It may have begun to end since it was found.
    let open = lock(&state.screens.open);
    if !open.get(target.key()).is_some_and(|there| Arc::ptr_eq(there, &screen)) {
        drop(open);
        return Err(failed(&anyhow::anyhow!("the screen was just closed")));
    }
    if screen.viewers.load(Ordering::Relaxed) >= MOST_VIEWERS {
        let problem = Problem::new(ProblemKind::Conflict, "every place at the screen is taken")
            .with_copy("This screen is open in three other places", "Close it in one of them, then try again.");
        return Err(problem.into());
    }
    screen.viewers.fetch_add(1, Ordering::Relaxed);
    Ok(Seat(screen.clone()))
}

/// A viewer's place at a screen.
struct Seat(Arc<Screen>);

impl Drop for Seat {
    fn drop(&mut self) {
        *lock(&self.0.left) = Instant::now();
        self.0.viewers.fetch_sub(1, Ordering::Relaxed);
    }
}

fn failed(error: &anyhow::Error) -> Box<Problem> {
    tracing::warn!(target: "kybern::screen", error = %format!("{error:#}"), "a screen can't be shown");
    let problem = Problem::new(ProblemKind::Internal, format!("{error:#}"))
        .with_subject(sandbox_subjects::NOT_READY)
        .with_copy("The desktop didn’t start", "The sandbox itself still works.");
    problem.into()
}

/// The way from a client to the engine, which another engine takes over now and then.
#[derive(Default)]
struct Way {
    /// Where acknowledgements go, with the engine's own number of the connection.
    engine: Option<(SplitSink<Stream, EngineMessage>, u32)>,
}

/// What a client has seen.
#[derive(Default)]
struct Shown {
    /// The number of the pictures that it sees now.
    number: AtomicU32,
    /// When it last said that it has drawn a picture, of whatever number.
    drew: watch::Sender<Option<Instant>>,
}

/// One client that looks at the screen of a thread, until it leaves.
pub async fn serve(state: AppState, thread_id: ThreadId, ticket: String, wish: Wish, socket: WebSocket) {
    let viewer = state.screens.viewers.fetch_add(1, Ordering::Relaxed) + 1;
    state.screens.person_was_here();
    let (to, from) = socket.split();
    let way = Arc::new(tokio::sync::Mutex::new(Way::default()));
    let shown = Arc::new(Shown::default());
    let (at, seen_at) = watch::channel(None::<Arc<Screen>>);
    let (retry, retries) = mpsc::channel(1);
    let reading = read(&state, viewer, &ticket, from, seen_at, way.clone(), shown.clone(), retry);
    let writing = write(&state, viewer, thread_id, &ticket, &wish, to, &at, way, shown, retries);
    // Each on its own: a picture that takes long to leave never holds back a key.
    tokio::select! {
        () = reading => {}
        () = writing => {}
    }
    let last = at.borrow().clone();
    if let Some(screen) = last {
        screen.change(|control| control.give(viewer));
    }
}

/// What a client sends.
#[allow(clippy::too_many_arguments)]
async fn read(
    state: &AppState,
    viewer: Viewer,
    ticket: &str,
    mut from: impl futures::Stream<Item = Result<Message, axum::Error>> + Unpin,
    at: watch::Receiver<Option<Arc<Screen>>>,
    way: Arc<tokio::sync::Mutex<Way>>,
    shown: Arc<Shown>,
    retry: mpsc::Sender<()>,
) {
    let may_use = || matches!(state.previews.peek(ticket).map(|info| info.kind), Some(TicketKind::Screen { control: true }));
    while let Some(Ok(message)) = from.next().await {
        let screen = at.borrow().clone();
        match message {
            Message::Binary(bytes) => match wire::kind(&bytes) {
                Some(kind @ (wire::ACK | wire::TRACKS)) => {
                    if kind == wire::ACK {
                        shown.drew.send_replace(Some(Instant::now()));
                    }
                    if wire::generation(&bytes) != Some(shown.number.load(Ordering::Acquire)) {
                        continue;
                    }
                    if let Some((engine, theirs)) = &mut way.lock().await.engine {
                        let mut bytes = Vec::from(bytes);
                        if kind == wire::TRACKS && bytes.len() > wire::HEADER {
                            // Whether pictures and sound come is the client's. Letting go of input isn't: it has none.
                            bytes[wire::HEADER] &= 3;
                        }
                        wire::renumber(&mut bytes, *theirs);
                        let _ = engine.send(EngineMessage::binary(bytes)).await;
                    }
                }
                Some(wire::INPUT) => {
                    let (Some(screen), Some((input, record))) = (screen, wire::Input::read(&bytes)) else { continue };
                    if !may_use() {
                        continue;
                    }
                    let (passes, took) = {
                        let mut control = lock(&screen.control);
                        let held = control.held();
                        (control.input(viewer, input, Instant::now()), !held && control.held())
                    };
                    if passes {
                        state.screens.person_was_here();
                        screen.press(record);
                    }
                    if took {
                        screen.changed.send_modify(|count| *count += 1);
                    }
                }
                _ => {}
            },
            Message::Text(text) => {
                let Ok(asked) = serde_json::from_str::<Asked>(&text) else { continue };
                if matches!(asked, Asked::Retry) {
                    let _ = retry.try_send(());
                    continue;
                }
                let Some(screen) = screen.filter(|_| may_use()) else { continue };
                state.screens.person_was_here();
                match asked {
                    Asked::Take => {
                        screen.change(|control| control.take(viewer, Instant::now()));
                        // Before the first key or click can reach the screen, and not after the next look.
                        hold::keep(&state.paths.root, &screen.target).await;
                    }
                    Asked::Give => screen.change(|control| control.give(viewer)),
                    Asked::Resize { width, height } => {
                        // Not here: the next key would wait for it.
                        let state = state.clone();
                        tokio::spawn(async move {
                            if let Err(error) = screen.resize(&state, width, height).await {
                                tracing::warn!(target: "kybern::screen", error = %format!("{error:#}"), "a screen kept its size");
                            }
                            screen.changed.send_modify(|count| *count += 1);
                        });
                    }
                    Asked::Clipboard { text } => {
                        let allowed = {
                            let control = lock(&screen.control);
                            control.agent().is_none() || control.is_mine(viewer)
                        };
                        if allowed
                            && text.len() <= LARGEST_CLIPBOARD
                            && let Some(running) = screen.engine.lock().await.clone()
                        {
                            // Here, so that the keys that paste it come after.
                            let _ = running.engine.set_clipboard(text).await;
                        }
                    }
                    Asked::Retry => {}
                }
            }
            Message::Close(_) => break,
            Message::Ping(_) | Message::Pong(_) => {}
        }
    }
}

/// What a client gets.
#[allow(clippy::too_many_arguments)]
async fn write(
    state: &AppState,
    viewer: Viewer,
    thread_id: ThreadId,
    ticket: &str,
    wish: &Wish,
    mut to: SplitSink<WebSocket, Message>,
    at: &watch::Sender<Option<Arc<Screen>>>,
    way: Arc<tokio::sync::Mutex<Way>>,
    shown: Arc<Shown>,
    mut retries: mpsc::Receiver<()>,
) {
    let size = wish.width.zip(wish.height);
    let audio = match wish.audio.as_deref() {
        Some("opus") => "&audio=1",
        Some("pcm") => "&audio=pcm",
        _ => "",
    };
    let (mut failures, mut silences) = (0u32, 0u32);
    loop {
        if tell(&mut to, &Told::State { live: false, first: false, agent: None, mine: false, resizable: false }).await.is_err() {
            return;
        }
        let problem = match enter(state, thread_id, size).await {
            Err(problem) => problem,
            Ok(seat) => {
                let screen = seat.0.clone();
                at.send_replace(Some(screen.clone()));
                let first = !engine::is_installed(&state.paths.root, &screen.target);
                if first && tell(&mut to, &screen.told(viewer, false, true)).await.is_err() {
                    return;
                }
                let ready = async {
                    engine::install(&state.paths.root, &screen.target).await?;
                    let running = screen.engine(state).await?;
                    let pictures = running.engine.connect(&format!("/stream?view=1{audio}")).await?;
                    anyhow::Ok((running, pictures))
                };
                match ready.await {
                    Err(error) => failed(&error),
                    Ok((running, pictures)) => {
                        let number = shown.number.fetch_add(1, Ordering::AcqRel) + 1;
                        let (began, mut drew) = (Instant::now(), shown.drew.subscribe());
                        let end = show(state, viewer, thread_id, ticket, &screen, &running, pictures, number, &way, &mut to).await;
                        way.lock().await.engine = None;
                        match end {
                            End::Left => return,
                            // A new size, or another screen of the same thread. The next one is on its way already.
                            End::Next => {
                                failures = 0;
                                continue;
                            }
                            End::Lost if began.elapsed() > TOO_SLOW && !running.engine.is_gone() => {
                                // A client that went silent isn't slow: its computer sleeps, for example. It gets no more until
                                // it goes on. Silent again and again, it may be a line that never gets a whole picture across.
                                let silent = drew.borrow_and_update().is_none_or(|at| at.elapsed() > SILENT);
                                silences = if silent { silences + 1 } else { 0 };
                                if silent {
                                    if drew.changed().await.is_err() {
                                        return;
                                    }
                                    if silences % 2 == 1 {
                                        continue;
                                    }
                                }
                                // This line carried it until now.
                                if began.elapsed() > FITS {
                                    continue;
                                }
                                match screen.slower(state, &running).await {
                                    Ok(true) => continue,
                                    Ok(false) => Problem::new(ProblemKind::Conflict, "the line carries less than the slowest picture")
                                        .with_copy("Your connection is too slow for the desktop", "Try again when it’s faster.")
                                        .into(),
                                    Err(error) => failed(&error),
                                }
                            }
                            End::Lost if began.elapsed() > Duration::from_secs(10) || failures < 5 => {
                                failures = if began.elapsed() > Duration::from_secs(10) { 0 } else { failures + 1 };
                                tokio::time::sleep(AGAIN).await;
                                continue;
                            }
                            End::Lost => failed(&anyhow::anyhow!("screen-relay keeps ending")),
                        }
                    }
                }
            }
        };
        failures = 0;
        if tell(&mut to, &Told::Failed { problem }).await.is_err() || retries.recv().await.is_none() {
            return;
        }
    }
}

enum End {
    /// The client is gone, or may not look any more.
    Left,
    Next,
    Lost,
}

/// Pass one engine's pictures on until it or the client ends.
#[allow(clippy::too_many_arguments)]
async fn show(
    state: &AppState,
    viewer: Viewer,
    thread_id: ThreadId,
    ticket: &str,
    screen: &Arc<Screen>,
    running: &Arc<Running>,
    pictures: Stream,
    number: u32,
    way: &tokio::sync::Mutex<Way>,
    to: &mut SplitSink<WebSocket, Message>,
) -> End {
    let (engine_to, mut engine_from) = pictures.split();
    let mut engine_to = Some(engine_to);
    let mut changed = screen.changed.subscribe();
    let mut copied = running.copied.subscribe();
    let mut looks = tokio::time::interval(POINTER);
    looks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut checks = tokio::time::interval(Duration::from_secs(2));
    checks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let (mut said, mut pointer) = (None, None);
    loop {
        let told = screen.told(viewer, true, false);
        if said.as_ref() != Some(&told) {
            // A pointer that was somebody else's is told anew.
            pointer = None;
            if tell(to, &told).await.is_err() {
                return End::Left;
            }
            said = Some(told);
        }
        let watches_agent = matches!(&said, Some(Told::State { agent: Some(_), mine: false, .. }));
        tokio::select! {
            message = engine_from.next() => {
                let Some(Ok(message)) = message else { return if running_is_replaced(screen, running).await { End::Next } else { End::Lost } };
                let EngineMessage::Binary(bytes) = message else { continue };
                let mut bytes = Vec::from(bytes);
                if let Some(engine_to) = engine_to.take() {
                    way.lock().await.engine = Some((engine_to, wire::generation(&bytes).unwrap_or_default()));
                }
                wire::renumber(&mut bytes, number);
                let reshaped = wire::kind(&bytes) == Some(wire::CURSOR);
                if to.send(Message::Binary(bytes.into())).await.is_err() {
                    return End::Left;
                }
                if reshaped
                    && let Some(name) = screen.looks.cursor().await
                    && tell(to, &Told::Cursor { name }).await.is_err()
                {
                    return End::Left;
                }
            }
            _ = changed.changed() => {}
            Ok(()) = copied.recv() => {
                // Only for who did it: what is copied while an agent works, or by another person, is theirs.
                if lock(&screen.control).is_mine(viewer)
                    && let Ok(text) = running.engine.clipboard().await
                    && text.len() <= LARGEST_CLIPBOARD
                    && tell(to, &Told::Clipboard { text }).await.is_err()
                {
                    return End::Left;
                }
            }
            _ = looks.tick(), if watches_agent => {
                let now = screen.looks.pointer().await;
                if now.is_some() && now != pointer && let Some((x, y)) = now {
                    pointer = now;
                    if tell(to, &Told::Pointer { x, y }).await.is_err() {
                        return End::Left;
                    }
                }
            }
            _ = checks.tick() => {
                // Looking keeps the ticket, and a ticket that was taken away ends the picture.
                if state.previews.lookup(ticket).is_none() {
                    let _ = to.send(Message::Close(Some(CloseFrame { code: 4001, reason: "ticket".into() }))).await;
                    return End::Left;
                }
                // The agent opened a screen of its own, or its screen went away.
                let own = display::own(session(state, thread_id).as_deref());
                if own.as_ref().is_some_and(|own| own != &screen.target) || (screen.own && own.is_none()) {
                    return End::Next;
                }
            }
        }
    }
}

/// The screen got another engine, or is about to.
async fn running_is_replaced(screen: &Screen, running: &Arc<Running>) -> bool {
    screen.engine.lock().await.as_ref().is_some_and(|now| !Arc::ptr_eq(now, running))
}

async fn tell(to: &mut SplitSink<WebSocket, Message>, told: &Told) -> Result<(), axum::Error> {
    to.send(Message::text(serde_json::to_string(told).unwrap_or_default())).await
}

/// Notice when agents use a screen, from what they do in the conversation. For the life of the box daemon.
pub async fn watch_agents(state: AppState) {
    let mut events = state.events.subscribe();
    loop {
        let event = tokio::select! {
            _ = state.shutdown.cancelled() => return,
            event = events.recv() => event,
        };
        let event = match event {
            Ok(event) => event,
            // What was missed can only make a screen look free for longer or shorter than it is.
            Err(broadcast::error::RecvError::Lagged(_)) => continue,
            Err(broadcast::error::RecvError::Closed) => return,
        };
        match &event.payload {
            EventPayload::ToolCallStarted { call, .. } if hold::uses_screen(call) => state.screens.agent_uses(&state, event.thread_id),
            EventPayload::TurnCompleted { .. } | EventPayload::TurnFailed { .. } => state.screens.agent_rests(event.thread_id),
            _ => {}
        }
    }
}

fn lock<T>(shared: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    shared.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::network::testutil::TempDir;

    const THREAD: ThreadId = ThreadId::from_u128(1);

    fn state(dir: &TempDir) -> AppState {
        AppState::initialize_in_memory(&crate::config::Paths::resolve(Some(dir.path().join("data"))).unwrap()).unwrap()
    }

    fn screen(control: Control) -> (Arc<Screen>, mpsc::Receiver<[u8; wire::RECORD]>) {
        let (input, records) = mpsc::channel(8);
        let running = Running { engine: Engine::none(), input, copied: broadcast::channel(1).0 };
        let screen = Screen {
            target: Target::X11 { display: ":0".into() },
            own: false,
            looks: Looks::none(),
            control: Mutex::new(control),
            changed: watch::channel(0).0,
            engine: tokio::sync::Mutex::new(Some(Arc::new(running))),
            rate: AtomicU32::new(engine::FASTEST_START),
            viewers: AtomicUsize::new(1),
            left: Mutex::new(Instant::now()),
        };
        (Arc::new(screen), records)
    }

    /// Say this as a client with the ticket, and see what the engine is given.
    async fn says(state: &AppState, ticket: &str, screen: &Arc<Screen>, said: Vec<Message>) {
        let (_at, at) = watch::channel(Some(screen.clone()));
        let (retry, _retries) = mpsc::channel(1);
        read(state, 1, ticket, futures::stream::iter(said.into_iter().map(Ok)), at, Default::default(), Default::default(), retry).await;
    }

    fn input(kind: u8) -> Message {
        let mut record = [0; wire::RECORD];
        record[0] = kind;
        Message::Binary(wire::message(wire::INPUT, 1, &record).into())
    }

    #[tokio::test]
    async fn only_a_ticket_that_may_use_the_screen_moves_anything_on_it() {
        let dir = TempDir::new("screen");
        let state = state(&dir);
        let (screen, mut records) = screen(Control::default());
        let principal = uuid::Uuid::now_v7();
        let ticket = state.previews.mint(TicketKind::Screen { control: false }, THREAD, Some(principal));
        let tries = || vec![Message::text(r#"{"type":"take"}"#), input(1), input(3), input(4), input(8)];
        says(&state, &ticket, &screen, tries()).await;
        assert!(records.try_recv().is_err() && !lock(&screen.control).held(), "a ticket to look moves nothing");

        assert!(!state.previews.allow_control(&ticket, ThreadId::from_u128(2), principal), "another thread's");
        assert!(!state.previews.allow_control(&ticket, THREAD, uuid::Uuid::now_v7()), "another client's");
        assert!(state.previews.allow_control(&ticket, THREAD, principal));
        says(&state, &ticket, &screen, vec![input(1)]).await;
        assert_eq!(records.try_recv().unwrap()[0], 1);

        state.previews.revoke_principal(principal);
        says(&state, &ticket, &screen, tries()).await;
        assert!(records.try_recv().is_err(), "and nothing once the client was removed");
    }

    #[tokio::test]
    async fn a_click_on_an_agents_screen_only_reaches_it_after_control_is_taken() {
        let dir = TempDir::new("screen");
        let state = state(&dir);
        let mut control = Control::default();
        control.uses(Agent { thread: THREAD, provider: ProviderKind::ClaudeCode });
        let (screen, mut records) = screen(control);
        let ticket = state.previews.mint(TicketKind::Screen { control: true }, THREAD, None);
        says(&state, &ticket, &screen, vec![input(4), input(5), input(1)]).await;
        assert!(records.try_recv().is_err());
        says(&state, &ticket, &screen, vec![Message::text(r#"{"type":"take"}"#), input(4), Message::text(r#"{"type":"give"}"#), input(4)])
            .await;
        assert_eq!(records.try_recv().unwrap()[0], 4);
        assert_eq!(records.try_recv().unwrap(), wire::RELEASE_ALL, "nothing stays pressed for the agent");
        assert!(records.try_recv().is_err());
    }
}
