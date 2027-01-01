//! The phones of Android sandboxes, as their home machine tells of them. A box has one, which is on for as long as the box is awake.
//! A Mac with iPhones has several ([`phone_host`]); what goes to them and comes from them takes the same way.
//! Its picture and everything done on it pass through here to the box, and looking never wakes one.
//!
//! **Agents of chats outside the box** use its phone with the same tools: who may is decided here at home, and the rest happens in the
//! box ([`guest`]), which has the line that agents and people wait in.
//!
//! ```text
//! agent ──> home machine ──POST /box/phone──────────────────────> box: phones::agent ──> phone
//!           its page     <──/box/phone/ports/<door>, one socket a connection──  a port in the box <── phone
//! ```
//!
//! **Its localhost.** A box can't reach this machine, and that stays so: this machine opens every socket, to the one port that the agent
//! named, and ends them all when the agent is done with the phone. The box never says a port.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use anyhow::{Context as _, Result, anyhow, bail, ensure};
use axum::Json;
use axum::extract::State;
use axum::extract::ws::{Message, WebSocketUpgrade};
use axum::http::{Method, StatusCode};
use axum::response::Response;
use axum::routing::{get, post};
use bytes::Bytes;
use futures::future::BoxFuture;
use futures::{Sink, SinkExt as _, Stream, StreamExt as _};
use kybern_protocol::methods::{Method as _, PhonesList, PhonesScreenOpen, PhonesScreenshot, PreviewOpen, PreviewOpenResult};
use kybern_protocol::{
    Phone, PhoneParams, PhoneSandbox, PhoneState, PhoneSystem, PhonesListParams, PhonesListResult, PhonesScreenOpenResult,
    PhonesScreenshotResult, PhonesState, ProviderKind, RpcError, SandboxBoxState, SandboxSystem, ThreadId,
};
use kybern_store::{SandboxBoxRow, Store};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinSet;
use tokio_tungstenite::tungstenite::Message as BoxMessage;
use tokio_util::sync::{CancellationToken, DropGuard};
use uuid::Uuid;

use super::agent::{self, Ask, Caller, Own};
use super::lock;
use crate::network::ports;
use crate::orchestrator::phone_tools::{PathGuard, file_named, keep_for_a_while};
use crate::previews::tickets::TicketKind;
use crate::sandbox::calls::Told;
use crate::sandbox::life::{self, Event};
use crate::sandbox::link::Link;
use crate::sandbox::project_files::Target;
use crate::sandbox::{fill, names, phone_host, systems};
use crate::state::AppState;

const BOX: &str = "box:";
/// How long what a box said is told again before it is asked once more.
const FRESH: Duration = Duration::from_millis(1500);
/// A box that is slow to say how its phone is holds up no list.
const SAYS: Duration = Duration::from_secs(5);
/// An agent that did nothing with a phone for this long has to ask for it again, and what it served there is out of reach.
const FORGOTTEN: Duration = Duration::from_secs(10 * 60);
/// Sockets of one port that wait for the phone's next connections: a page opens about six at once.
const SPARES: usize = 4;
/// Connections over the sockets of one of them.
const CONNECTIONS: usize = 16;
/// A socket on which nothing is said for long may be closed on the way.
const PINGS: Duration = Duration::from_secs(20);
/// How long the second half of a connection may take after the first one ended.
const LAST_WORDS: Duration = Duration::from_secs(5);
/// What a box may answer to one call.
const LARGEST_ANSWER: usize = 32 * 1024 * 1024;
/// In the box: where the calls of agents outside go, and the connections to their ports.
const CALLS: &str = "/box/phone";
const PORTS: &str = "/box/phone/ports";

/// What the boxes said last, their servers that a phone elsewhere looks at, and the agents outside that use their phones.
#[derive(Default)]
pub struct Boxes {
    said: Mutex<HashMap<Uuid, Said>>,
    relays: tokio::sync::Mutex<HashMap<(Uuid, u16), Relay>>,
    guests: Mutex<HashMap<Guest, Stay>>,
    /// Held while a port is opened in a box, so that one is opened once.
    opening: tokio::sync::Mutex<()>,
    /// In a box: the ports that lead to the home machine, for as long as one of its sockets is there.
    doors: Mutex<HashMap<Uuid, Weak<TcpListener>>>,
}

/// An agent of this thread, at the phone of this box.
pub type Guest = (ThreadId, Uuid);

/// For as long as it has the phone.
struct Stay {
    last: Instant,
    /// By the port on this machine.
    ways: HashMap<u16, Way>,
}

/// A port of this machine, on one of the box.
struct Way {
    there: u16,
    over: CancellationToken,
    _ends: DropGuard,
}

/// A server of a box on a port of this machine.
struct Relay {
    port: u16,
    ticket: String,
}

struct Said {
    at: Instant,
    asking: bool,
    list: Option<PhonesListResult>,
}

/// The sandbox of a phone: `box:<id>`, or `box:<id>:<what the sandbox calls it>` where it has several.
pub fn id_in(phone: &str) -> Option<Uuid> {
    phone.strip_prefix(BOX)?.split(':').next()?.parse().ok()
}

pub fn own_in(phone: &str) -> Option<&str> {
    phone.strip_prefix(BOX)?.split_once(':').map(|(_, own)| own)
}

pub fn id_of(box_id: Uuid) -> String {
    format!("{BOX}{box_id}")
}

/// Every box with phones.
pub fn all(store: &Store) -> Vec<SandboxBoxRow> {
    [androids(store), phone_host::all(store)].concat()
}

/// The boxes that have a phone, without those that are on their way out.
pub fn androids(store: &Store) -> Vec<SandboxBoxRow> {
    let boxes = store.sandbox_boxes().unwrap_or_default();
    boxes.into_iter().filter(|row| systems::is(row, SandboxSystem::Android) && row.closing_at.is_none()).collect()
}

/// The phone of each box. This asks the boxes again in the background.
pub fn list(state: &AppState, open: bool) -> Vec<Phone> {
    if state.box_home.is_some() {
        return Vec::new();
    }
    let said = |row: &SandboxBoxRow| if row.state == SandboxBoxState::Awake { ask(state, row.id, open) } else { None };
    androids(&state.store).iter().map(|row| phone(row, said(row))).collect()
}

fn phone(row: &SandboxBoxRow, said: Option<PhonesListResult>) -> Phone {
    let theirs = said.as_ref().and_then(|list| list.phones.first());
    let state = match row.state {
        SandboxBoxState::Awake | SandboxBoxState::Starting => theirs.map_or(PhoneState::Starting, |phone| phone.state),
        _ => PhoneState::Off,
    };
    Phone {
        id: format!("{BOX}{}", row.id),
        name: theirs.map_or_else(|| "Android 14".into(), |phone| phone.version.clone()),
        system: PhoneSystem::Android,
        version: theirs.map_or_else(|| "Android 14".into(), |phone| phone.version.clone()),
        // What gets ready there is no phone to look at yet.
        state: if said.as_ref().is_some_and(|list| list.state == PhonesState::Installing) { PhoneState::Starting } else { state },
        fresh: false,
        real: false,
        width: theirs.map_or(720, |phone| phone.width),
        height: theirs.map_or(1280, |phone| phone.height),
        sandbox: Some(PhoneSandbox {
            box_id: row.id,
            name: names::shown(&row.name).unwrap_or_else(|| "Android sandbox".into()),
            asleep: row.state == SandboxBoxState::Asleep,
            price_micros_per_hour: None,
            currency: None,
        }),
        problem: said.as_ref().and_then(|list| list.problem.clone()).or_else(|| theirs.and_then(|phone| phone.problem.clone())),
    }
}

pub fn ask(state: &AppState, box_id: Uuid, open: bool) -> Option<PhonesListResult> {
    let mut boxes = lock(&state.phone_boxes.said);
    let said = boxes.entry(box_id).or_insert(Said { at: Instant::now(), asking: false, list: None });
    if !said.asking && (said.list.is_none() || said.at.elapsed() >= FRESH) {
        said.asking = true;
        let state = state.clone();
        tokio::spawn(async move {
            let list = call(&state, box_id, PhonesList::NAME, &PhonesListParams { open }).await;
            let list = list.ok().and_then(|list| serde_json::from_value(list).ok());
            lock(&state.phone_boxes.said).insert(box_id, Said { at: Instant::now(), asking: false, list });
        });
    }
    said.list.clone()
}

/// What it said before it was off says nothing about its phones now.
pub fn starts_anew(state: &AppState, box_id: Uuid) {
    lock(&state.phone_boxes.said).remove(&box_id);
}

/// Ask an awake box. One that is asleep stays asleep.
pub async fn call(state: &AppState, box_id: Uuid, method: &str, params: &impl Serialize) -> Result<Value, RpcError> {
    let link = state.sandboxes.open_link(box_id).ok_or_else(|| crate::sandbox::refusal(&crate::sandbox::asleep()))?;
    let params = serde_json::to_value(params).map_err(RpcError::internal)?;
    link.call(method, params).await.map_err(crate::sandbox::forward::answer_of)
}

async fn theirs(state: &AppState, box_id: Uuid, phone: &str) -> Result<PhoneParams, RpcError> {
    if let Some(mac) = phone_host::of_phone(&state.store, phone) {
        return phone_host::theirs(&mac, phone);
    }
    let list = call(state, box_id, PhonesList::NAME, &PhonesListParams { open: true }).await?;
    let list: PhonesListResult = serde_json::from_value(list).map_err(RpcError::internal)?;
    let phone = list.phones.into_iter().next().ok_or_else(|| RpcError::not_found("the sandbox's phone"))?;
    Ok(PhoneParams { phone: phone.id })
}

/// A ticket for the picture, which works on both sides.
pub async fn open(state: &AppState, box_id: Uuid, phone: &str, principal: Uuid) -> Result<String, RpcError> {
    let phone = theirs(state, box_id, phone).await?;
    let opened = call(state, box_id, PhonesScreenOpen::NAME, &phone).await?;
    let opened: PhonesScreenOpenResult = serde_json::from_value(opened).map_err(RpcError::internal)?;
    if !state.previews.adopt_phone(&opened.ticket, TicketKind::BoxPhone { box_id, control: false }, principal) {
        return Err(RpcError::internal("the sandbox's answer can't be used"));
    }
    Ok(opened.ticket)
}

pub async fn screenshot(state: &AppState, box_id: Uuid, phone: &str) -> Result<Value, RpcError> {
    let phone = theirs(state, box_id, phone).await?;
    let taken = call(state, box_id, PhonesScreenshot::NAME, &phone).await?;
    let taken: PhonesScreenshotResult = serde_json::from_value(taken).map_err(RpcError::internal)?;
    crate::rpc::ok(taken)
}

/// A port of this machine on which `port` of the box answers, for a phone that isn't in it. It lasts as long as the preview that it is,
/// so archiving the thread ends it.
pub async fn relay(state: &AppState, box_id: Uuid, thread_id: ThreadId, port: u16) -> Result<u16> {
    let mut relays = state.phone_boxes.relays.lock().await;
    relays.retain(|_, relay| state.previews.peek(&relay.ticket).is_some());
    if let Some(relay) = relays.get(&(box_id, port)) {
        return Ok(relay.port);
    }
    let asked = json!({ "thread_id": thread_id, "target": format!("http://localhost:{port}"), "proxy": true });
    let opened =
        call(state, box_id, PreviewOpen::NAME, &asked).await.map_err(|error| anyhow!("port {port} can't be reached: {}", error.message))?;
    let opened: PreviewOpenResult = serde_json::from_value(opened)?;
    let ticket = opened.ticket.context("the sandbox doesn't show this port")?;
    ensure!(state.previews.adopt(&ticket, TicketKind::Box { files: false }, thread_id, None), "the sandbox's answer can't be used");
    let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).await?;
    let here = listener.local_addr()?.port();
    let app = axum::Router::new().fallback({
        let (state, ticket) = (state.clone(), ticket.clone());
        move |request| pass(state.clone(), ticket.clone(), request)
    });
    let (state, still) = (state.clone(), ticket.clone());
    tokio::spawn(async move {
        let over = async move {
            while state.previews.peek(&still).is_some() && !state.shutdown.is_cancelled() {
                tokio::time::sleep(Duration::from_secs(5)).await;
            }
        };
        let _ = axum::serve(listener, app).with_graceful_shutdown(over).await;
    });
    relays.insert((box_id, port), Relay { port: here, ticket });
    Ok(here)
}

/// What the phone asks of `/` is at the ticket's address.
async fn pass(state: AppState, ticket: String, mut request: axum::extract::Request) -> axum::response::Response {
    use axum::response::IntoResponse as _;
    let path = request.uri().path_and_query().map_or("/", |path| path.as_str());
    let Ok(uri) = format!("/preview-proxy/{ticket}{path}").parse() else { return axum::http::StatusCode::BAD_REQUEST.into_response() };
    *request.uri_mut() = uri;
    let answer = crate::sandbox::http::preview(&state, &ticket, false, request).await;
    answer.unwrap_or_else(|| axum::http::StatusCode::GONE.into_response())
}

// ---- agents outside the box ----

/// The phone of a box as `kybern_phone_list` tells it.
pub async fn for_agent(state: &AppState, row: &SandboxBoxRow) -> Vec<Value> {
    if phone_host::is(row) {
        return phone_host::for_agent(state, row).await;
    }
    let phone = phone(row, if row.state == SandboxBoxState::Awake { says(state, row.id).await } else { None });
    let sandbox = phone.sandbox.map(|sandbox| sandbox.name);
    let mut told =
        json!({ "id": phone.id, "name": phone.name, "machine": sandbox, "system": phone.version, "state": agent::state_of(phone.state) });
    if row.state == SandboxBoxState::Asleep {
        told["asleep"] = "Its sandbox sleeps. kybern_phone_open wakes it, which costs the user money while it runs.".into();
    }
    vec![told]
}

/// What an awake box has now.
pub async fn says(state: &AppState, box_id: Uuid) -> Option<PhonesListResult> {
    let asked = call(state, box_id, PhonesList::NAME, &PhonesListParams { open: false });
    let list = tokio::time::timeout(SAYS, asked).await.ok()?.ok()?;
    serde_json::from_value(list).ok()
}

impl Boxes {
    /// The person's rules let this agent have the phone.
    pub fn welcome(&self, guest: Guest) {
        lock(&self.guests).entry(guest).or_insert_with(|| Stay { last: Instant::now(), ways: HashMap::new() });
    }

    /// Whether it still has it. It does something now.
    pub fn stays(&self, guest: Guest) -> bool {
        let mut guests = lock(&self.guests);
        guests.retain(|_, stay| stay.last.elapsed() < FORGOTTEN);
        guests.get_mut(&guest).map(|stay| stay.last = Instant::now()).is_some()
    }

    pub fn leaves(&self, guest: Guest) {
        lock(&self.guests).remove(&guest);
    }

    fn is_forgotten(&self, guest: Guest) -> bool {
        lock(&self.guests).get(&guest).is_none_or(|stay| stay.last.elapsed() >= FORGOTTEN)
    }
}

/// The box rests no sooner after this than after the end of a turn in it. Each call says so, and nothing else does for a box without a
/// thread.
pub fn is_used(state: &AppState, (thread, box_id): Guest, row: &SandboxBoxRow) {
    if phone_host::is(row) {
        phone_host::is_used(state, box_id, thread);
    }
    // As if a person had been there, who gets a longer time.
    let at = state.sandboxes.now() - (life::VISITOR_IDLE - life::IDLE);
    state.sandboxes.tell(box_id, Event::Visited(at));
}

/// A call of an agent outside, on its way to the box.
#[derive(Serialize, Deserialize)]
pub struct Asked {
    pub thread: ThreadId,
    pub provider: ProviderKind,
    pub name: String,
    /// Where the box has several.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub phone: Option<String>,
    pub arguments: Value,
}

/// Run one of the tools in the box.
pub async fn ask_guest(link: &Link, asked: &Asked) -> Result<Value> {
    const GONE: &str = "The connection to the sandbox ended. Call kybern_phone_open to go on.";
    let request = link.http(Method::POST, CALLS, None).context(GONE)?.json(asked);
    let answer = async {
        let mut answer = request.send().await.map_err(|_| anyhow!(GONE))?;
        ensure!(
            answer.status() != StatusCode::NOT_FOUND,
            "The sandbox still runs an older Kybern, which is replaced once nothing works there. Try again later."
        );
        ensure!(answer.status().is_success(), GONE);
        let mut bytes = Vec::new();
        while let Some(chunk) = answer.chunk().await.map_err(|_| anyhow!(GONE))? {
            ensure!(bytes.len() + chunk.len() <= LARGEST_ANSWER, "The sandbox's answer is too large.");
            bytes.extend_from_slice(&chunk);
        }
        serde_json::from_slice(&bytes).context("The sandbox gave an unreadable answer.")
    };
    let told = tokio::select! {
        () = link.closed() => bail!(GONE),
        answer = answer => answer?,
    };
    match told {
        Told::Done(mut done) => {
            // What a box says is text and pictures, whatever it says it is.
            if let Some(blocks) = done.get_mut(crate::computer::CONTENT_KEY).and_then(Value::as_array_mut) {
                blocks.retain(|block| block["type"] == "text" || block["type"] == "image");
            }
            Ok(done)
        }
        Told::Failed(why) => bail!(why),
        Told::Working => bail!("The sandbox gave an unreadable answer."),
    }
}

/// Bring a file into the box. The answer is what it is called there.
pub async fn bring(state: &AppState, box_id: Uuid, link: &Arc<Link>, file: &Path) -> Result<String> {
    let name = format!("phone-{}", Uuid::new_v4());
    let target = Target { link: link.clone(), box_id, thread: None, project_dir: String::new() };
    let shown = file.file_name().unwrap_or_default().to_string_lossy().into_owned();
    target.upload(state, file, &name).await.map_err(|why| anyhow!("{shown} didn't reach the sandbox: {why}"))?;
    Ok(format!("{name}/{shown}"))
}

type Socket = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>>;

/// Port `here` of this machine, for the phone of a box and for as long as the agent has that. The answer is the port in the box.
pub async fn way(state: &AppState, link: &Arc<Link>, guest: Guest, here: u16) -> Result<u16> {
    ensure!(!ports::own_ports(state).contains(&here), "Port {here} belongs to Kybern itself, which a phone can't open.");
    let _opening = state.phone_boxes.opening.lock().await;
    let known = |stay: &Stay| stay.ways.get(&here).filter(|way| !way.over.is_cancelled()).map(|way| way.there);
    if let Some(there) = lock(&state.phone_boxes.guests).get(&guest).and_then(known) {
        return Ok(there);
    }
    let at = format!("{PORTS}/{}", Uuid::new_v4());
    let (holder, there) = async {
        let mut holder = dial(link, &at).await?;
        match tokio::time::timeout(Duration::from_secs(15), holder.next()).await.ok()? {
            Some(Ok(BoxMessage::Text(port))) => Some((holder, port.parse::<u16>().ok()?)),
            _ => None,
        }
    }
    .await
    .with_context(|| format!("The sandbox can't open port {here} for its phone. Try again."))?;
    let over = CancellationToken::new();
    let way = Way { there, over: over.clone(), _ends: over.clone().drop_guard() };
    lock(&state.phone_boxes.guests).get_mut(&guest).context("The phone was closed.")?.ways.insert(here, way);
    let (state, link) = (state.clone(), link.clone());
    tokio::spawn(async move {
        let mut spares = JoinSet::new();
        for _ in 0..SPARES {
            spares.spawn(spare(link.clone(), at.clone(), here));
        }
        let forgotten = async {
            while !state.phone_boxes.is_forgotten(guest) && state.phones.agents_may() {
                tokio::time::sleep(Duration::from_secs(5)).await;
            }
        };
        tokio::select! {
            () = over.cancelled() => {}
            () = hold(holder) => {}
            () = link.closed() => {}
            () = forgotten => {}
            () = state.shutdown.cancelled() => {}
        }
        over.cancel();
    });
    Ok(there)
}

async fn dial(link: &Link, at: &str) -> Option<Socket> {
    link.websocket(at, &Default::default(), None, &[]).await
}

/// Keeps the port in the box open, until this ends. Without it, connections that come faster than sockets for them would be refused.
async fn hold(mut holder: Socket) {
    let mut every = tokio::time::interval(PINGS);
    loop {
        tokio::select! {
            _ = every.tick() => {
                if holder.send(BoxMessage::Ping(Bytes::new())).await.is_err() {
                    return;
                }
            }
            said = holder.next() => {
                if !said.is_some_and(|said| said.is_ok_and(|said| !said.is_close())) {
                    return;
                }
            }
        }
    }
}

/// Keeps one socket ready for the phone's next connection, and carries those that came.
async fn spare(link: Arc<Link>, at: String, here: u16) {
    let mut open = JoinSet::new();
    loop {
        while open.try_join_next().is_some() {}
        let taken = match dial(&link, &at).await {
            Some(socket) => taken(socket).await,
            None => None,
        };
        match taken {
            Some(socket) if open.len() < CONNECTIONS => drop(open.spawn(async move {
                // Where nothing listens, the phone sees the connection end.
                let Ok(server) = ports::connect_loopback(here).await else { return };
                carry(socket, server, BoxMessage::Binary, |message| match message {
                    BoxMessage::Binary(bytes) => Some(bytes),
                    BoxMessage::Close(_) => None,
                    _ => Some(Bytes::new()),
                })
                .await;
            })),
            Some(_) => {}
            None => tokio::time::sleep(Duration::from_secs(1)).await,
        }
    }
}

/// The socket, once the phone connected. The box says so with an empty message.
async fn taken(mut socket: Socket) -> Option<Socket> {
    while let Some(Ok(message)) = socket.next().await {
        match message {
            BoxMessage::Binary(_) => return Some(socket),
            BoxMessage::Close(_) => return None,
            _ => {}
        }
    }
    None
}

/// Carry one connection over a socket, on either side of it. `unpack` gives nothing for the message that ends it.
async fn carry<S, M, E>(socket: S, tcp: TcpStream, pack: impl Fn(Bytes) -> M, unpack: impl Fn(M) -> Option<Bytes>)
where
    S: Stream<Item = Result<M, E>> + Sink<M>,
{
    let _ = tcp.set_nodelay(true);
    let (mut to, mut from) = socket.split();
    let (mut read, mut write) = tcp.into_split();
    let out = async {
        let mut some = vec![0; 32 * 1024];
        while let Ok(length @ 1..) = read.read(&mut some).await {
            if to.send(pack(Bytes::copy_from_slice(&some[..length]))).await.is_err() {
                return;
            }
        }
        let _ = to.close().await;
    };
    let into = async {
        while let Some(Ok(message)) = from.next().await {
            let Some(bytes) = unpack(message) else { break };
            if write.write_all(&bytes).await.is_err() {
                break;
            }
        }
        let _ = write.shutdown().await;
    };
    tokio::pin!(out, into);
    let _ = tokio::select! {
        () = &mut out => tokio::time::timeout(LAST_WORDS, into).await,
        () = &mut into => tokio::time::timeout(LAST_WORDS, out).await,
    };
}

// ---- in the box ----

/// For the home machine, as everything that needs its token.
pub fn routes() -> axum::Router<AppState> {
    axum::Router::new().route(CALLS, post(guest)).route(&format!("{PORTS}/{{door}}"), get(door))
}

/// Nobody is asked in a box: the home machine did that.
struct Settled;

impl Ask for Settled {
    fn may_use<'a>(&'a self, _: &'a str, _: &'a str, _: bool) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async { Err("This phone can't be used from outside its sandbox.".into()) })
    }
}

async fn guest(State(state): State<AppState>, Json(asked): Json<Asked>) -> Json<Told> {
    Json(run_for_guest(&state, asked).await.map_or_else(|why| Told::Failed(format!("{why:#}")), Told::Done))
}

async fn run_for_guest(state: &AppState, asked: Asked) -> Result<Value> {
    let Asked { thread, provider, name, phone, mut arguments } = asked;
    let phones = &state.phones;
    let until = Instant::now() + agent::WAITS;
    let phone = loop {
        if let Some(phone) = phone {
            break phone;
        }
        let found = phones.look(Duration::from_secs(1)).await;
        if let Some(phone) = phones.phones(&found).into_iter().next() {
            break phone.id;
        }
        ensure!(name == agent::OPEN, "The phone isn't on yet. Wait for it with kybern_phone_open.");
        // Android starts after its box.
        if Instant::now() >= until {
            return Ok(agent::still_starting());
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    };
    arguments["phone"] = phone.into();
    let mut own: Own = serde_json::from_value(arguments[agent::OWN].take()).unwrap_or_default();
    let mut kept: Vec<PathGuard> = Vec::new();
    for file in &mut own.files {
        let (upload, shown) = file.split_once('/').context("a file without a name")?;
        let at = file_named(&state.paths.root, shown)?;
        tokio::fs::rename(fill::upload_path(state, upload)?, at.path()).await.with_context(|| format!("{shown} didn't arrive"))?;
        *file = at.path().to_string_lossy().into_owned();
        kept.push(at);
    }
    arguments[agent::OWN] = serde_json::to_value(own)?;
    let caller =
        Caller { thread, provider, part: None, elsewhere: true, by_clock: true, supervised: false, folder: PathBuf::new(), ask: &Settled };
    let done = phones.call(&caller, &name, arguments).await;
    keep_for_a_while(kept);
    done
}

/// A port of the box that leads to one of the home machine. The first socket is told which it is, and keeps it open. Each of the others
/// takes one connection.
async fn door(State(state): State<AppState>, axum::extract::Path(door): axum::extract::Path<Uuid>, upgrade: WebSocketUpgrade) -> Response {
    use axum::response::IntoResponse as _;
    let (listener, holds) = {
        let mut doors = lock(&state.phone_boxes.doors);
        doors.retain(|_, door| door.strong_count() > 0);
        match doors.get(&door).and_then(Weak::upgrade) {
            Some(there) => (there, false),
            None => match listen() {
                Ok(new) => {
                    doors.insert(door, Arc::downgrade(&new));
                    (new, true)
                }
                Err(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
            },
        }
    };
    upgrade.on_upgrade(async move |mut socket| {
        let port = listener.local_addr().map_or(0, |at| at.port());
        if holds && socket.send(Message::text(port.to_string())).await.is_err() {
            return;
        }
        let gone = async { while let Some(Ok(_)) = socket.recv().await {} };
        if holds {
            return gone.await;
        }
        let phone = tokio::select! {
            taken = listener.accept() => taken,
            () = gone => return,
        };
        drop(listener);
        let Ok((phone, _)) = phone else { return };
        if socket.send(Message::Binary(Bytes::new())).await.is_err() {
            return;
        }
        carry(socket, phone, Message::Binary, |message| match message {
            Message::Binary(bytes) => Some(bytes),
            Message::Close(_) => None,
            _ => Some(Bytes::new()),
        })
        .await;
    })
}

fn listen() -> std::io::Result<Arc<TcpListener>> {
    let listener = std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))?;
    listener.set_nonblocking(true)?;
    Ok(Arc::new(TcpListener::from_std(listener)?))
}
