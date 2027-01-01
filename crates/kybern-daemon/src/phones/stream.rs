//! The live picture of a phone for one client, and what the client does on it. It speaks as a sandbox's screen does (`crate::screen`):
//! binary messages are pictures, acknowledgements and input, text messages are [`Told`] and [`Asked`].
//!
//! **Nothing piles up.** A client says when it has drawn a picture. While it is behind, pictures are left out, and once it has caught
//! up a new key picture is asked for. A client that doesn't look gets none, and the phone isn't asked for any.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicU32, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::extract::ws::{CloseFrame, Message, WebSocket};
use futures::stream::SplitSink;
use futures::{SinkExt as _, StreamExt as _};
use kybern_protocol::{PhoneState, Problem, ProblemKind, ProviderKind, ThreadId, phone_subjects};
use serde::{Deserialize, Serialize};
use tokio::sync::{broadcast, mpsc, watch};

use super::actions::{self, Change, Settings};
use super::pictures::{Picture, Pictures};
use super::sdk::At;
use super::wire::{self, Act, Point, Turned};
use super::{Phones, gone, lock, steer};
use crate::previews::tickets::TicketKind;
use crate::screen::control::{Control, Viewer};
use crate::screen::wire::{ACK, INPUT, Input, TRACKS, generation, kind, message};
use crate::state::AppState;

/// "There are tracks to choose from": the page then says whether it wants pictures.
const AUDIO_STATE: u8 = 10;
/// Clients at one phone. Each has pictures of its own from the hub.
const MOST_VIEWERS: usize = 6;
/// A phone shows something as soon as it is asked. A slow emulator took nine seconds.
const NO_PICTURE: Duration = Duration::from_secs(60);
/// A client is behind when it hasn't drawn this many, or one that is this old.
const MOST_UNDRAWN: usize = 24;
const OLDEST_UNDRAWN: Duration = Duration::from_millis(1200);
const LARGEST_CLIPBOARD: usize = 256 * 1024 - 64;

/// What a client is told besides pictures.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Told {
    State {
        live: bool,
        /// The helpers are fetched first.
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        first: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        agent: Option<ToldAgent>,
        mine: bool,
        resizable: bool,
    },
    /// Where the agent touched, as shares of the picture as it stands.
    Touch {
        x: f64,
        y: f64,
    },
    Clipboard {
        text: String,
    },
    /// How many quarters the picture is turned, clockwise.
    Turn {
        quarters: u8,
    },
    Settings {
        settings: Settings,
    },
    /// A change that the person asked for didn't happen.
    Refused {
        problem: Box<Problem>,
    },
    Failed {
        problem: Box<Problem>,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize)]
struct ToldAgent {
    provider: ProviderKind,
    name: &'static str,
    thread: ThreadId,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Button {
    Home,
    Back,
    Recents,
    Rotate,
}

/// What a client asks for. Everything but `retry` and `look` needs a ticket that may use the phone.
#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Asked {
    Take,
    Give,
    Retry,
    Press {
        button: Button,
    },
    Set {
        change: Change,
    },
    Clipboard {
        text: String,
    },
    /// Somebody opens the menu with the settings.
    Look,
}

/// How a client begins.
#[derive(Debug, Default, Deserialize)]
pub struct Wish {
    /// It reads every kind of H.264, and not only the simplest.
    #[serde(default)]
    high: Option<u8>,
}

/// A phone that somebody looks at, from the first client on.
pub struct Watched {
    pub id: String,
    pub at: At,
    control: Mutex<Control>,
    /// Something changed that clients are told.
    changed: watch::Sender<u64>,
    acts: mpsc::Sender<Act>,
    viewers: AtomicUsize,
    settings: watch::Sender<Option<Settings>>,
    turned: watch::Sender<Turned>,
    /// The picture is wider than high, as it stands.
    wide: std::sync::atomic::AtomicBool,
    /// Where the agent touched last, and how often it has.
    touched: watch::Sender<(u32, Option<Point>)>,
    copied: broadcast::Sender<String>,
    /// Looks after it until the last client has left.
    ends: tokio_util::sync::CancellationToken,
}

impl Watched {
    pub fn tell(&self) {
        self.changed.send_modify(|count| *count += 1);
    }

    pub fn is_held(&self) -> bool {
        lock(&self.control).held()
    }

    pub fn change(&self, change: impl FnOnce(&mut Control)) {
        let let_go = {
            let mut control = lock(&self.control);
            let held = control.held();
            change(&mut control);
            held && !control.held()
        };
        if let_go {
            self.act(Act::ReleaseAll);
        }
        self.tell();
    }

    fn act(&self, act: Act) {
        let _ = self.acts.try_send(act);
    }

    pub fn copied(&self, text: String) {
        let _ = self.copied.send(text);
    }

    pub fn turned(&self, turned: Turned) {
        self.turned.send_if_modified(|now| std::mem::replace(now, turned) != turned);
    }

    pub fn turned_now(&self) -> Turned {
        *self.turned.borrow()
    }

    /// It lies on its side.
    pub fn lies(&self) -> bool {
        self.wide.load(Ordering::Relaxed) != matches!(self.turned_now(), Turned::Left | Turned::Right)
    }

    /// An agent touched the phone here.
    pub fn touched(&self, at: Point) {
        self.touched.send_modify(|(count, point)| (*count, *point) = (*count + 1, Some(at)));
    }

    fn told(&self, phones: &Phones, viewer: Viewer, live: bool, first: bool) -> Told {
        let holder = phones.line.holder(&self.id).map(|who| who.thread);
        let control = lock(&self.control);
        let agent = control.agent(holder);
        let agent = agent.map(|agent| ToldAgent { provider: agent.provider, name: agent.provider.display_name(), thread: agent.thread });
        Told::State { live, first, agent, mine: control.is_mine(viewer), resizable: false }
    }

    async fn read_settings(self: Arc<Self>, phones: Arc<Phones>) {
        let Ok(tools) = phones.tools().await else { return };
        let sdk = phones.sdk().await;
        let in_front = match &self.at {
            At::Simulator(udid) => phones.in_front(udid).await,
            _ => None,
        };
        let settings = actions::read(&sdk, &tools, &self.at, in_front).await;
        self.settings.send_if_modified(|now| now.replace(settings.clone()) != Some(settings));
    }

    /// Control goes back by itself, and an agent that does nothing lets go.
    async fn tend(self: Arc<Self>, phones: Arc<Phones>) {
        let mut every = tokio::time::interval(Duration::from_millis(500));
        every.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                () = self.ends.cancelled() => return,
                _ = every.tick() => {}
            }
            phones.line.tick(&*phones, &self.id);
            let now = Instant::now();
            if lock(&self.control).held() {
                self.change(|control| control.tick(now));
            }
        }
    }
}

/// A client's place at a phone.
struct Seat {
    watched: Arc<Watched>,
    phones: Arc<Phones>,
}

impl Drop for Seat {
    fn drop(&mut self) {
        let mut all = lock(&self.phones.watched);
        if self.watched.viewers.fetch_sub(1, Ordering::SeqCst) == 1 {
            self.watched.ends.cancel();
            if all.get(&self.watched.id).is_some_and(|now| Arc::ptr_eq(now, &self.watched)) {
                all.remove(&self.watched.id);
            }
        }
    }
}

impl Phones {
    pub(super) fn watched(&self, id: &str) -> Option<Arc<Watched>> {
        lock(&self.watched).get(id).cloned()
    }

    async fn enter(self: &Arc<Self>, id: &str) -> Result<Seat, Box<Problem>> {
        let seen = self.find(id).await?;
        if let Some(problem) = seen.phone.problem {
            return Err(problem.into());
        }
        if seen.phone.state != PhoneState::On {
            return Err(gone(id).into());
        }
        self.needs_hub();
        let mut all = lock(&self.watched);
        let known = all.get(id).filter(|watched| watched.at == seen.at).cloned();
        let watched = known.unwrap_or_else(|| {
            let (acts, done) = mpsc::channel(512);
            let mut control = Control::default();
            for agent in self.agents.using(id) {
                control.uses(agent);
            }
            let watched = Arc::new(Watched {
                id: id.to_owned(),
                at: seen.at,
                control: Mutex::new(control),
                changed: watch::channel(0).0,
                acts,
                viewers: AtomicUsize::new(0),
                settings: watch::channel(None).0,
                turned: watch::channel(Turned::default()).0,
                wide: Default::default(),
                touched: watch::channel((0, None)).0,
                copied: broadcast::channel(4).0,
                ends: Default::default(),
            });
            all.insert(id.to_owned(), watched.clone());
            let ends = watched.ends.clone();
            let steering = steer::run(self.clone(), watched.clone(), done);
            tokio::spawn(async move {
                tokio::select! { () = ends.cancelled() => {}, () = steering => {} }
            });
            tokio::spawn(watched.clone().tend(self.clone()));
            watched
        });
        if watched.viewers.load(Ordering::SeqCst) >= MOST_VIEWERS {
            let problem = Problem::new(ProblemKind::Conflict, "every place at the phone is taken")
                .with_copy("This phone is open in six other places", "Close it in one of them, then try again.");
            return Err(problem.into());
        }
        watched.viewers.fetch_add(1, Ordering::SeqCst);
        Ok(Seat { watched, phones: self.clone() })
    }

    /// The app in front of a simulator, by its id and name. serve-sim tells it as the first thing to everyone who listens.
    async fn in_front(self: &Arc<Self>, udid: &str) -> Option<(String, String)> {
        let hub = self.hub().await.ok()?;
        let first = async {
            let path = format!("/vendor/serve-sim/appstate?device={udid}");
            let mut stream = hub.request(reqwest::Method::GET, &path).send().await.ok()?.error_for_status().ok()?.bytes_stream();
            let mut text = String::new();
            while let Some(Ok(bytes)) = stream.next().await {
                text.push_str(&String::from_utf8_lossy(&bytes));
                let event = text
                    .lines()
                    .filter_map(|line| line.strip_prefix("data:"))
                    .find_map(|data| serde_json::from_str::<serde_json::Value>(data).ok());
                if let Some(event) = event {
                    let id = event["bundleId"].as_str()?.to_owned();
                    return Some((id, event["label"].as_str().unwrap_or_default().to_owned()));
                }
            }
            None
        };
        // The home screen is no app.
        tokio::time::timeout(Duration::from_secs(4), first).await.ok().flatten().filter(|(id, _)| id != "com.apple.springboard")
    }
}

/// What a client has drawn.
#[derive(Default)]
struct Shown {
    /// The number of the pictures that it sees now.
    generation: AtomicU32,
    undrawn: Mutex<VecDeque<(u32, Instant)>>,
    drew: tokio::sync::Notify,
}

impl Shown {
    fn is_behind(&self) -> bool {
        let undrawn = lock(&self.undrawn);
        undrawn.len() >= MOST_UNDRAWN || (undrawn.len() > 2 && undrawn.front().is_some_and(|(_, sent)| sent.elapsed() > OLDEST_UNDRAWN))
    }

    fn caught_up(&self) -> bool {
        lock(&self.undrawn).len() <= 1
    }

    fn drawn(&self, number: u32) {
        lock(&self.undrawn).retain(|(known, _)| *known > number);
        self.drew.notify_one();
    }
}

/// Whether a client's message is something that a person does on the phone, and not only how its picture gets on.
pub fn is_touch(message: &Message) -> bool {
    match message {
        Message::Binary(bytes) => kind(bytes) == Some(INPUT),
        Message::Text(text) => !matches!(serde_json::from_str(text), Err(_) | Ok(Asked::Look | Asked::Retry)),
        _ => false,
    }
}

/// One client that looks at a phone, until it leaves.
pub async fn serve(state: AppState, id: String, ticket: String, wish: Wish, socket: WebSocket) {
    let phones = state.phones.clone();
    let viewer = phones.next_viewer();
    phones.person_was_here();
    let (to, from) = socket.split();
    let shown = Arc::new(Shown::default());
    let (at, seen_at) = watch::channel(None::<Arc<Watched>>);
    let (looks, looking) = watch::channel(true);
    let (retry, retries) = mpsc::channel(1);
    let (refused, refusals) = mpsc::channel(4);
    let reading = read(&state, viewer, &ticket, from, seen_at, shown.clone(), looks, retry, refused);
    let writing = write(&state, viewer, &id, &ticket, &wish, to, &at, shown, looking, retries, refusals);
    tokio::select! {
        () = reading => {}
        () = writing => {}
    }
    let last = at.borrow().clone();
    if let Some(watched) = last {
        watched.change(|control| control.give(viewer));
    }
}

#[allow(clippy::too_many_arguments)]
async fn read(
    state: &AppState,
    viewer: Viewer,
    ticket: &str,
    mut from: impl futures::Stream<Item = Result<Message, axum::Error>> + Unpin,
    at: watch::Receiver<Option<Arc<Watched>>>,
    shown: Arc<Shown>,
    looks: watch::Sender<bool>,
    retry: mpsc::Sender<()>,
    refused: mpsc::Sender<Box<Problem>>,
) {
    let phones = &state.phones;
    let may_use = || matches!(state.previews.peek(ticket).map(|info| info.kind), Some(TicketKind::Phone { control: true, .. }));
    // Whether this act goes to the phone, as on a screen: a click on a picture that an agent uses doesn't.
    let passes = |watched: &Watched, input: Input| {
        if !may_use() {
            return false;
        }
        let (passes, took) = {
            let mut control = lock(&watched.control);
            let held = control.held();
            (control.input(viewer, input, Instant::now()), !held && control.held())
        };
        if passes {
            phones.person_was_here();
            if input.is_deliberate() {
                // What an agent saw before may be gone.
                phones.line.another_was_here(&watched.id);
            }
        }
        if took {
            watched.tell();
        }
        passes
    };
    while let Some(Ok(said)) = from.next().await {
        let watched = at.borrow().clone();
        match said {
            Message::Binary(bytes) => match kind(&bytes) {
                Some(ACK) if generation(&bytes) == Some(shown.generation.load(Ordering::Acquire)) => {
                    shown.drawn(u32::from_be_bytes(bytes[12..16].try_into().expect("a whole header")));
                }
                Some(TRACKS) => {
                    let wanted = bytes.get(20).is_some_and(|wanted| wanted & 1 == 1);
                    looks.send_if_modified(|now| std::mem::replace(now, wanted) != wanted);
                }
                Some(INPUT) => {
                    let (Some(watched), Some((input, record))) = (watched, Input::read(&bytes)) else { continue };
                    if passes(&watched, input)
                        && let Some(act) = wire::act(&record)
                    {
                        watched.act(act);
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
                let Some(watched) = watched else { continue };
                match asked {
                    Asked::Retry => {}
                    Asked::Look => drop(tokio::spawn(watched.read_settings(phones.clone()))),
                    Asked::Take if may_use() => {
                        phones.person_was_here();
                        watched.change(|control| control.take(viewer, Instant::now()));
                        phones.line.another_was_here(&watched.id);
                    }
                    Asked::Give => watched.change(|control| control.give(viewer)),
                    Asked::Press { button } if passes(&watched, Input::Press) => watched.act(match button {
                        Button::Home => Act::Home,
                        Button::Back => Act::Back,
                        Button::Recents => Act::Recents,
                        Button::Rotate => Act::Rotate,
                    }),
                    Asked::Set { change } if passes(&watched, Input::Press) => {
                        let (phones, refused) = (phones.clone(), refused.clone());
                        // Not here: the next touch would wait for it.
                        tokio::spawn(async move {
                            let changed = async {
                                let tools = phones.tools().await.map_err(|problem| anyhow::anyhow!(problem.detail.unwrap_or_default()))?;
                                actions::change(&phones.sdk().await, &tools, &watched.at, &change).await
                            };
                            if let Err(error) = changed.await {
                                let problem = Problem::new(ProblemKind::Internal, format!("{error:#}"));
                                let _ = refused
                                    .send(Box::new(problem.with_copy("The phone didn’t change that", "Its system may not allow it.")))
                                    .await;
                            }
                            watched.read_settings(phones).await;
                        });
                    }
                    Asked::Clipboard { text } if text.len() <= LARGEST_CLIPBOARD && passes(&watched, Input::Press) => {
                        watched.act(Act::Clipboard(text));
                    }
                    _ => {}
                }
            }
            Message::Close(_) => break,
            Message::Ping(_) | Message::Pong(_) => {}
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn write(
    state: &AppState,
    viewer: Viewer,
    id: &str,
    ticket: &str,
    wish: &Wish,
    mut to: SplitSink<WebSocket, Message>,
    at: &watch::Sender<Option<Arc<Watched>>>,
    shown: Arc<Shown>,
    mut looking: watch::Receiver<bool>,
    mut retries: mpsc::Receiver<()>,
    mut refusals: mpsc::Receiver<Box<Problem>>,
) {
    let mut failures = 0;
    loop {
        let first = !state.phones.has_tools() && super::install::installed(&state.paths.root, state.box_home.is_some()).await.is_none();
        if tell(&mut to, &Told::State { live: false, first, agent: None, mine: false, resizable: false }).await.is_err() {
            return;
        }
        let ready = async {
            let seat = state.phones.enter(id).await?;
            let hub = state.phones.hub().await?;
            Ok::<_, Box<Problem>>((seat, hub))
        };
        let problem = match ready.await {
            Err(problem) => problem,
            Ok((seat, hub)) => {
                let watched = seat.watched.clone();
                at.send_replace(Some(watched.clone()));
                tokio::spawn(watched.clone().read_settings(state.phones.clone()));
                let (began, sdk) = (Instant::now(), state.phones.sdk().await);
                let open = || Pictures::of(hub.clone(), sdk.clone(), watched.at.clone(), wish.high == Some(1));
                match show(state, viewer, ticket, &watched, &open, &shown, &mut looking, &mut refusals, &mut to).await {
                    End::Left => return,
                    End::Lost(why) => {
                        failures = if began.elapsed() > Duration::from_secs(20) { 1 } else { failures + 1 };
                        tracing::info!(target: "kybern::phones", failures, why, "the pictures of a phone ended");
                        if failures < 4 {
                            tokio::time::sleep(Duration::from_millis(700) * failures).await;
                            // The phone may be the reason.
                            state.phones.look(Duration::ZERO).await;
                            continue;
                        }
                        no_picture(why)
                    }
                    End::Nothing => no_picture("no picture came for a minute".into()),
                }
            }
        };
        failures = 0;
        if tell(&mut to, &Told::Failed { problem }).await.is_err() || retries.recv().await.is_none() {
            return;
        }
    }
}

fn no_picture(why: String) -> Box<Problem> {
    let problem = Problem::new(ProblemKind::Internal, why).with_subject(phone_subjects::NO_PICTURE);
    problem.with_copy("The picture isn’t arriving", "The phone is still running.").into()
}

enum End {
    Left,
    Lost(String),
    /// The phone is there and sends nothing.
    Nothing,
}

#[allow(clippy::too_many_arguments)]
async fn show(
    state: &AppState,
    viewer: Viewer,
    ticket: &str,
    watched: &Arc<Watched>,
    open: &impl Fn() -> Pictures,
    shown: &Shown,
    looking: &mut watch::Receiver<bool>,
    refusals: &mut mpsc::Receiver<Box<Problem>>,
    to: &mut SplitSink<WebSocket, Message>,
) -> End {
    let number = shown.generation.fetch_add(1, Ordering::AcqRel) + 1;
    lock(&shown.undrawn).clear();
    if to.send(Message::Binary(message(AUDIO_STATE, number, &[0]).into())).await.is_err() {
        return End::Left;
    }
    let mut pictures = looking.borrow_and_update().then(open);
    let (mut changed, mut settings, mut turned) = (watched.changed.subscribe(), watched.settings.subscribe(), watched.turned.subscribe());
    let (mut touched, mut copied) = (watched.touched.subscribe(), watched.copied.subscribe());
    touched.mark_unchanged();
    settings.mark_changed();
    turned.mark_changed();
    let mut checks = tokio::time::interval(Duration::from_secs(2));
    checks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let (mut said, mut sequence) = (None, 0u32);
    let (mut since, mut needs_key, mut waiting) = (Instant::now(), true, None::<Picture>);
    macro_rules! say {
        ($told:expr) => {
            if tell(to, &$told).await.is_err() {
                return End::Left;
            }
        };
    }
    macro_rules! draw {
        ($picture:expr) => {
            let picture = $picture;
            watched.wide.store(picture.size.0 > picture.size.1, Ordering::Relaxed);
            sequence += 1;
            lock(&shown.undrawn).push_back((sequence, Instant::now()));
            let message = wire::picture(picture.still, number, sequence, picture.size, &picture.unit);
            if to.send(Message::Binary(message.into())).await.is_err() {
                return End::Left;
            }
        };
    }
    loop {
        let told = watched.told(&state.phones, viewer, true, false);
        if said.as_ref() != Some(&told) {
            say!(told);
            said = Some(told);
        }
        tokio::select! {
            picture = async { match &mut pictures { Some(pictures) => pictures.next.recv().await, None => std::future::pending().await } } => {
                let picture = match picture {
                    Some(Ok(picture)) => picture,
                    Some(Err(why)) => return End::Lost(format!("{why:#}")),
                    None => return End::Lost("the pictures ended".into()),
                };
                if (needs_key && !picture.key) || shown.is_behind() {
                    needs_key = true;
                    // A phone that stands still sends no other.
                    waiting = picture.still.then_some(picture);
                    continue;
                }
                (needs_key, waiting) = (false, None);
                draw!(picture);
            }
            () = shown.drew.notified() => {
                if needs_key && sequence > 0 && shown.caught_up() {
                    if let Some(picture) = waiting.take() {
                        needs_key = false;
                        draw!(picture);
                    } else if let Some(pictures) = &pictures {
                        pictures.begin_again();
                    }
                }
            }
            _ = changed.changed() => {}
            Ok(()) = looking.changed() => {
                let looks = *looking.borrow_and_update();
                (pictures, needs_key, since) = (looks.then(open), true, Instant::now());
                sequence = 0;
                lock(&shown.undrawn).clear();
            }
            Ok(()) = settings.changed() => {
                let now = settings.borrow_and_update().clone();
                if let Some(settings) = now {
                    say!(Told::Settings { settings });
                }
            }
            Ok(()) = turned.changed() => {
                let quarters = turned.borrow_and_update().quarters();
                say!(Told::Turn { quarters });
            }
            Ok(()) = touched.changed() => {
                let (_, at) = *touched.borrow_and_update();
                if let Some(Point { x, y }) = at {
                    say!(Told::Touch { x, y });
                }
            }
            Ok(text) = copied.recv() => {
                if lock(&watched.control).is_mine(viewer) && text.len() <= LARGEST_CLIPBOARD {
                    say!(Told::Clipboard { text });
                }
            }
            Some(problem) = refusals.recv() => say!(Told::Refused { problem }),
            _ = checks.tick() => {
                if state.previews.lookup(ticket).is_none() {
                    let _ = to.send(Message::Close(Some(CloseFrame { code: 4001, reason: "ticket".into() }))).await;
                    return End::Left;
                }
                if pictures.is_some() && sequence == 0 && since.elapsed() > NO_PICTURE {
                    return End::Nothing;
                }
            }
        }
    }
}

async fn tell(to: &mut SplitSink<WebSocket, Message>, told: &Told) -> Result<(), axum::Error> {
    to.send(Message::text(serde_json::to_string(told).unwrap_or_default())).await
}
