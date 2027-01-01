//! The home machine's connection to one box daemon: a WebSocket for calls and events, and HTTP for bytes, both over the
//! private address the service gave.
//!
//! The home machine always dials. It is an ordinary client of the box daemon, with the box daemon's own token; the
//! service's link token goes along as a cookie or header. Nothing here trusts the box: sizes are bounded, only the
//! notifications named in [`read_frame`] are read, and redirects are never followed.
//!
//! All threads of the box share one connection. Each has an [`EventStream`] with room of its own: a thread that falls
//! behind loses its stream and subscribes again from its last stored event, while the reader goes on for the others.

use std::collections::HashMap;
use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures::{SinkExt, StreamExt};
use kybern_protocol::methods::{BoxAnswer, EventsSubscribe, EventsUnsubscribe, Method, ThreadsUpdate};
use kybern_protocol::*;
use serde_json::{Value, json};
use tokio::sync::{Semaphore, mpsc, oneshot};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::{HeaderName, HeaderValue};
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::{Message, http};
use tokio_util::sync::CancellationToken;

use super::SandboxTiming;
use super::box_mode::{PAGE_COOKIES_HEADER, TOKEN_HEADER};
use super::service::PrivateLink;
use crate::ws_lanes::{self, Lane};

/// The largest message read from a box: a tool result with its text. Pictures travel by HTTP.
pub const MAX_MESSAGE_BYTES: usize = 64 * 1024 * 1024;
/// Text of one thread's events waiting to be stored. One larger event may wait alone.
const STREAM_BYTES: usize = 16 * 1024 * 1024;
/// What an event costs in memory beside its text.
const EVENT_OVERHEAD: usize = 1024;
/// Requests of the box, or output of a terminal, that wait to be handled.
const INBOX: usize = 64;
const OUTBOX: usize = 64;
/// Calls in flight in one lane of the box ([`ws_lanes`]). Every box daemon so far takes 16, or 8 slow ones; what is left
/// here is for [`Link::answer`], which waits for nobody and which other calls can wait for.
const CALLS: usize = 12;
const SLOW_CALLS: usize = 6;
/// Choices for threads the box is told at the same time. It takes them one by one, and one can take seconds.
const CHOICES: usize = 2;

/// Why a call to a box did not give an answer.
#[derive(Debug, Clone)]
pub enum LinkError {
    /// The connection ended, or nothing came in time. The call may have run.
    Lost(String),
    /// The box refused it.
    Refused(RpcError),
}

impl std::fmt::Display for LinkError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Lost(reason) => write!(f, "{reason}"),
            Self::Refused(error) => write!(f, "{}", error.message),
        }
    }
}

/// What a box may send beside events.
#[derive(Debug)]
pub enum FromBox {
    Request(BoxRequest),
    /// Terminal output, on a connection opened for one terminal.
    Terminal(TerminalNote),
}

#[derive(Debug)]
pub enum TerminalNote {
    Output(methods::TerminalOutputNotification),
    Exited(methods::TerminalExitedNotification),
    /// Output is missing from here on.
    Lagged,
}

/// What a connection is for.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Purpose {
    /// Calls, events and the box's requests. The reader never waits for anyone.
    Box,
    /// One terminal's output. The reader waits for whoever takes it, so a fast terminal is slowed down.
    Terminal,
}

/// One step of a thread's [`EventStream`].
#[derive(Debug)]
pub enum FromThread {
    /// A thread event, not checked yet.
    Event(Value),
    /// Every event up to the subscription's start was sent.
    Ready,
    /// The stream ended with events missing: subscribe again from the last one stored.
    Lagged,
}

#[derive(Clone)]
struct Route {
    out: mpsc::UnboundedSender<(usize, FromThread)>,
    waiting: Arc<AtomicUsize>,
}

/// The events of one thread, in the box's order. Dropping it ends the subscription.
pub struct EventStream {
    events: mpsc::UnboundedReceiver<(usize, FromThread)>,
    waiting: Arc<AtomicUsize>,
    id: SubscriptionId,
    streams: Arc<Streams>,
    out: mpsc::Sender<Message>,
}

impl EventStream {
    /// `None`: the connection ended.
    pub async fn next(&mut self) -> Option<FromThread> {
        let (size, item) = self.events.recv().await?;
        self.waiting.fetch_sub(size, Ordering::Relaxed);
        Some(item)
    }
}

impl Drop for EventStream {
    fn drop(&mut self) {
        lock(&self.streams).remove(&self.id);
        // The answer finds no call and is dropped.
        let frame = json!({ "jsonrpc": "2.0", "id": 0, "method": EventsUnsubscribe::NAME, "params": { "subscription_id": self.id } });
        let _ = self.out.try_send(Message::Text(frame.to_string().into()));
    }
}

/// A call waiting for its answer. For a subscription the reader itself notes where its events go, before it reads on.
struct Call {
    answer: oneshot::Sender<Result<Value, RpcError>>,
    route: Option<Route>,
}

type Waiting = Mutex<HashMap<i64, Call>>;
type Streams = Mutex<HashMap<SubscriptionId, Route>>;

pub struct Link {
    private: PrivateLink,
    token: String,
    out: mpsc::Sender<Message>,
    waiting: Arc<Waiting>,
    streams: Arc<Streams>,
    next_id: AtomicI64,
    closed: CancellationToken,
    timing: SandboxTiming,
    room: Room,
}

/// How many more calls this machine makes at once.
struct Room {
    control: Semaphore,
    standard: Semaphore,
    slow: Semaphore,
    choices: Semaphore,
}

impl Drop for Link {
    fn drop(&mut self) {
        self.closed.cancel();
    }
}

impl Link {
    pub async fn connect(
        private: &PrivateLink,
        token: &str,
        timing: &SandboxTiming,
    ) -> Result<(Arc<Self>, mpsc::Receiver<FromBox>), String> {
        Self::dial(private, token, timing, Purpose::Box).await
    }

    async fn dial(
        private: &PrivateLink,
        token: &str,
        timing: &SandboxTiming,
        purpose: Purpose,
    ) -> Result<(Arc<Self>, mpsc::Receiver<FromBox>), String> {
        // Never in the text of an error: the address and the headers open the box.
        let request = handshake(private, token, "/ws", None).ok_or("the service gave an address that can't be used")?;
        let config = WebSocketConfig::default().max_message_size(Some(MAX_MESSAGE_BYTES)).max_frame_size(Some(MAX_MESSAGE_BYTES));
        let connecting = tokio_tungstenite::connect_async_with_config(request, Some(config), true);
        let (socket, _) = tokio::time::timeout(timing.connect, connecting)
            .await
            .map_err(|_| "the box didn't answer in time".to_string())?
            .map_err(|error| format!("could not connect to the box: {}", handshake_error(&error)))?;
        let (mut sink, mut stream) = socket.split();
        let (out, mut out_rx) = mpsc::channel::<Message>(OUTBOX);
        let (inbox, inbox_rx) = mpsc::channel(INBOX);
        let closed = CancellationToken::new();
        let waiting: Arc<Waiting> = Arc::default();
        let streams: Arc<Streams> = Arc::default();

        let writer_closed = closed.clone();
        let ping_every = timing.ping_every;
        tokio::spawn(async move {
            loop {
                let message = tokio::select! {
                    _ = writer_closed.cancelled() => break,
                    message = out_rx.recv() => match message { Some(message) => message, None => break },
                    _ = tokio::time::sleep(ping_every) => Message::Ping(Vec::new().into()),
                };
                let sent = tokio::select! {
                    _ = writer_closed.cancelled() => break,
                    sent = sink.send(message) => sent,
                };
                if sent.is_err() {
                    break;
                }
            }
            writer_closed.cancel();
            let _ = tokio::time::timeout(Duration::from_secs(1), sink.close()).await;
        });

        let (reader_closed, reader_waiting, reader_streams) = (closed.clone(), waiting.clone(), streams.clone());
        let dead_after = timing.dead_after;
        tokio::spawn(async move {
            loop {
                let frame = tokio::select! {
                    _ = reader_closed.cancelled() => break,
                    frame = tokio::time::timeout(dead_after, stream.next()) => frame,
                };
                let Ok(Some(Ok(message))) = frame else { break };
                let Message::Text(text) = message else {
                    if matches!(message, Message::Close(_)) {
                        break;
                    }
                    continue;
                };
                match (read_frame(text.as_str(), &reader_waiting, &reader_streams), purpose) {
                    // A box that asks faster than it is answered gets no answer.
                    (Some(note @ FromBox::Request(_)), Purpose::Box) => drop(inbox.try_send(note)),
                    (Some(note @ FromBox::Terminal(_)), Purpose::Terminal) => {
                        let delivered = tokio::select! {
                            _ = reader_closed.cancelled() => break,
                            delivered = inbox.send(note) => delivered,
                        };
                        if delivered.is_err() {
                            break;
                        }
                    }
                    _ => {}
                }
            }
            reader_closed.cancel();
            // Dropping the senders ends the calls and the streams.
            lock(&reader_waiting).clear();
            lock(&reader_streams).clear();
        });

        let link = Self {
            private: private.clone(),
            token: token.to_string(),
            out,
            waiting,
            streams,
            next_id: AtomicI64::new(1),
            closed,
            timing: timing.clone(),
            room: Room {
                control: Semaphore::new(CALLS),
                standard: Semaphore::new(CALLS),
                slow: Semaphore::new(SLOW_CALLS),
                choices: Semaphore::new(CHOICES),
            },
        };
        Ok((Arc::new(link), inbox_rx))
    }

    /// Another connection to the same box, for the output of one terminal.
    pub async fn for_terminal(&self) -> Result<(Arc<Self>, mpsc::Receiver<FromBox>), String> {
        Self::dial(&self.private, &self.token, &self.timing, Purpose::Terminal).await
    }

    pub fn close(&self) {
        self.closed.cancel();
    }

    pub fn is_open(&self) -> bool {
        !self.closed.is_cancelled()
    }

    pub async fn closed(&self) {
        self.closed.cancelled().await;
    }

    pub async fn call(&self, method: &str, params: Value) -> Result<Value, LinkError> {
        self.call_routed(method, params, None).await
    }

    /// Follow a thread's events after `after_seq`.
    pub async fn subscribe(&self, thread_id: ThreadId, after_seq: EventSeq) -> Result<EventStream, LinkError> {
        let (out, events) = mpsc::unbounded_channel();
        let waiting = Arc::new(AtomicUsize::new(0));
        let route = Route { out, waiting: waiting.clone() };
        let params = json!({ "thread_id": thread_id, "after_seq": after_seq });
        let answer = self.call_routed(EventsSubscribe::NAME, params, Some(route)).await?;
        let id = subscription_of(&answer).ok_or_else(|| LinkError::Refused(RpcError::internal("the box gave an unreadable answer")))?;
        Ok(EventStream { events, waiting, id, streams: self.streams.clone(), out: self.out.clone() })
    }

    /// Make a call when there is room for it, and again for a while when the box had none after all: a call that was
    /// refused for that never started.
    async fn call_routed(&self, method: &str, params: Value, route: Option<Route>) -> Result<Value, LinkError> {
        let lane = match ws_lanes::lane_for(method, false, false) {
            Lane::Control => &self.room.control,
            Lane::Standard => &self.room.standard,
            Lane::Slow => &self.room.slow,
        };
        let permits = async {
            let choice = if method == ThreadsUpdate::NAME { Some(self.room.choices.acquire().await) } else { None };
            (choice, lane.acquire().await)
        };
        let _permits = tokio::select! {
            _ = self.closed.cancelled() => return Err(LinkError::Lost("the connection to the box ended".into())),
            permits = permits => permits,
        };
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let frame = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }).to_string();
        let frame = Message::Text(frame.into());
        let give_up = tokio::time::Instant::now() + self.timing.call;
        loop {
            match self.call_once(id, frame.clone(), route.clone()).await {
                Err(LinkError::Refused(error)) if error.code == codes::CAPACITY_EXCEEDED => {
                    if tokio::time::Instant::now() >= give_up {
                        // Whoever called tries again later, as after a lost connection.
                        return Err(LinkError::Lost("the box has too much to do to take a call".into()));
                    }
                    tokio::time::sleep(self.timing.no_room).await;
                }
                answer => return answer,
            }
        }
    }

    async fn call_once(&self, id: i64, frame: Message, route: Option<Route>) -> Result<Value, LinkError> {
        let lost = || LinkError::Lost("the connection to the box ended".into());
        let (tx, rx) = oneshot::channel();
        lock(&self.waiting).insert(id, Call { answer: tx, route });
        let _forget = Forget { waiting: &self.waiting, id };
        let answer = async {
            self.out.send(frame).await.map_err(|_| lost())?;
            rx.await.map_err(|_| lost())?.map_err(LinkError::Refused)
        };
        tokio::select! {
            _ = self.closed.cancelled() => Err(lost()),
            answer = tokio::time::timeout(self.timing.call, answer) => {
                answer.unwrap_or_else(|_| Err(LinkError::Lost("the box didn't answer in time".into())))
            }
        }
    }

    pub async fn call_typed<M: Method>(&self, params: &M::Params) -> Result<M::Result, LinkError> {
        let params = serde_json::to_value(params).map_err(|error| LinkError::Refused(RpcError::internal(error)))?;
        let result = self.call(M::NAME, params).await?;
        serde_json::from_value(result).map_err(|_| LinkError::Refused(RpcError::internal("the box gave an unreadable answer")))
    }

    /// Answer a [`BoxRequest`]. Never waits: a box that asks faster than it reads gets no answer.
    pub fn answer(&self, id: uuid::Uuid, answer: Result<Value, RpcError>) {
        let (result, error) = match answer {
            Ok(result) => (Some(result), None),
            Err(error) => (None, Some(error)),
        };
        let frame = json!({
            "jsonrpc": "2.0",
            "id": self.next_id.fetch_add(1, Ordering::Relaxed),
            "method": BoxAnswer::NAME,
            "params": BoxAnswerParams { id, result, error },
        });
        let _ = self.out.try_send(Message::Text(frame.to_string().into()));
    }

    /// A request to the box daemon's HTTP routes. `path` starts with `/`; `cookies` are the page's own.
    pub fn http(&self, method: http::Method, path: &str, cookies: Option<&str>) -> Option<reqwest::RequestBuilder> {
        let base = reqwest::Url::parse(&self.private.url).ok()?;
        let url = reqwest::Url::parse(&format!("{}{path}", self.private.url)).ok()?;
        // A path can't move the request to another host.
        if !path.starts_with('/') || url.origin() != base.origin() {
            return None;
        }
        let mut request = client().request(method, url).header(TOKEN_HEADER, &self.token);
        for (name, value) in &self.private.headers {
            request = request.header(name, value);
        }
        if !self.private.cookies.is_empty() {
            request = request.header(http::header::COOKIE, cookie_line(&self.private.cookies));
        }
        if let Some(cookies) = cookies {
            request = request.header(PAGE_COOKIES_HEADER, cookies);
        }
        Some(request)
    }

    /// A page's own WebSocket, through the box daemon.
    pub async fn websocket(
        &self,
        path: &str,
        page: &http::HeaderMap,
        cookies: Option<&str>,
        protocols: &[String],
    ) -> Option<tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>> {
        let mut request = handshake(&self.private, &self.token, path, cookies)?;
        let headers = request.headers_mut();
        for name in [http::header::AUTHORIZATION, http::header::ORIGIN] {
            if let Some(value) = page.get(&name) {
                headers.insert(name, value.clone());
            }
        }
        if !protocols.is_empty() {
            headers.insert("sec-websocket-protocol", HeaderValue::from_str(&protocols.join(", ")).ok()?);
        }
        // At once: held back, a key press would wait for the answer to the one before it.
        let connecting = tokio_tungstenite::connect_async_with_config(request, None, true);
        Some(tokio::time::timeout(self.timing.connect, connecting).await.ok()?.ok()?.0)
    }

    /// The body of `GET path`, at most `limit` bytes. `Ok(None)`: the box answered, but not with that.
    pub async fn fetch(&self, path: &str, limit: u64) -> Result<Option<Vec<u8>>, LinkError> {
        let lost = |_| LinkError::Lost("the box didn't send the file".into());
        let Some(request) = self.http(http::Method::GET, path, None) else { return Ok(None) };
        let mut response = tokio::select! {
            _ = self.closed.cancelled() => return Err(LinkError::Lost("the connection to the box ended".into())),
            response = request.send() => response.map_err(lost)?,
        };
        // A gateway in front of a box that is going away answers 5xx: worth another try.
        if response.status().is_server_error() {
            return Err(LinkError::Lost("the box can't be reached".into()));
        }
        if !response.status().is_success() || response.content_length().is_some_and(|length| length > limit) {
            return Ok(None);
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(lost)? {
            if (bytes.len() + chunk.len()) as u64 > limit {
                return Ok(None);
            }
            bytes.extend_from_slice(&chunk);
        }
        Ok(Some(bytes))
    }
}

struct Forget<'a> {
    waiting: &'a Waiting,
    id: i64,
}

impl Drop for Forget<'_> {
    fn drop(&mut self) {
        lock(self.waiting).remove(&self.id);
    }
}

fn lock<T>(shared: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    shared.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn subscription_of(value: &Value) -> Option<SubscriptionId> {
    value.get("subscription_id")?.as_str()?.parse().ok()
}

fn client() -> &'static reqwest::Client {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(15))
            .read_timeout(Duration::from_secs(60))
            // Upgrades (a preview's own WebSocket) exist in HTTP/1.1 only.
            .http1_only()
            .build()
            .expect("sandbox client")
    })
}

fn cookie_line(cookies: &[(String, String)]) -> String {
    cookies.iter().map(|(name, value)| format!("{name}={value}")).collect::<Vec<_>>().join("; ")
}

/// `path` starts with `/`; `page` are a previewed page's own cookies.
fn handshake(private: &PrivateLink, token: &str, path: &str, page: Option<&str>) -> Option<http::Request<()>> {
    let url = match private.url.split_once("://")? {
        _ if !path.starts_with('/') => return None,
        ("https", rest) => format!("wss://{rest}{path}"),
        ("http", rest) => format!("ws://{rest}{path}"),
        _ => return None,
    };
    let mut request = url.into_client_request().ok()?;
    let headers = request.headers_mut();
    headers.insert(TOKEN_HEADER, HeaderValue::from_str(token).ok()?);
    for (name, value) in &private.headers {
        headers.insert(HeaderName::from_bytes(name.as_bytes()).ok()?, HeaderValue::from_str(value).ok()?);
    }
    if !private.cookies.is_empty() {
        headers.insert(http::header::COOKIE, HeaderValue::from_str(&cookie_line(&private.cookies)).ok()?);
    }
    if let Some(page) = page {
        headers.insert(PAGE_COOKIES_HEADER, HeaderValue::from_str(page).ok()?);
    }
    Some(request)
}

/// What a failed handshake says, without the address.
fn handshake_error(error: &tokio_tungstenite::tungstenite::Error) -> String {
    use tokio_tungstenite::tungstenite::Error;
    match error {
        Error::Http(response) => format!("it answered {}", response.status()),
        Error::Io(error) => error.kind().to_string(),
        Error::Tls(_) => "the secure connection failed".into(),
        _ => "it didn't accept the connection".into(),
    }
}

/// Hand a thread its next step, or end its stream when too much waits there already.
fn deliver(streams: &Streams, id: SubscriptionId, size: usize, item: FromThread) {
    let mut streams = lock(streams);
    // An event of a stream that ended here a moment ago.
    let Some(route) = streams.get(&id) else { return };
    let waiting = route.waiting.load(Ordering::Relaxed);
    if waiting > 0 && waiting + size > STREAM_BYTES {
        let _ = route.out.send((0, FromThread::Lagged));
        streams.remove(&id);
        return;
    }
    route.waiting.fetch_add(size, Ordering::Relaxed);
    if route.out.send((size, item)).is_err() {
        streams.remove(&id);
    }
}

/// Read one frame: an answer goes to its call, an event to its thread's stream. The rest of what a box may send is
/// returned, and anything else is dropped.
fn read_frame(text: &str, waiting: &Waiting, streams: &Streams) -> Option<FromBox> {
    #[derive(serde::Deserialize)]
    struct Frame {
        #[serde(default)]
        id: Option<i64>,
        #[serde(default)]
        method: Option<String>,
        #[serde(default)]
        params: Value,
        #[serde(default)]
        result: Option<Value>,
        #[serde(default)]
        error: Option<RpcError>,
    }
    let mut frame: Frame = serde_json::from_str(text).ok()?;
    let Some(method) = frame.method else {
        let answer = match frame.error {
            Some(error) => Err(error),
            None => Ok(frame.result.unwrap_or(Value::Null)),
        };
        if let Some(call) = lock(waiting).remove(&frame.id?) {
            if let (Some(route), Ok(value)) = (call.route, &answer)
                && let Some(id) = subscription_of(value)
            {
                lock(streams).insert(id, route);
            }
            let _ = call.answer.send(answer);
        }
        return None;
    };
    match method.as_str() {
        EVENT_NOTIFICATION => {
            let event = frame.params.get_mut("event")?.take();
            deliver(streams, subscription_of(&frame.params)?, text.len() + EVENT_OVERHEAD, FromThread::Event(event));
            None
        }
        EVENTS_READY_NOTIFICATION => {
            deliver(streams, subscription_of(&frame.params)?, 0, FromThread::Ready);
            None
        }
        // It doesn't say which one.
        "events.lagged" => {
            for (_, route) in lock(streams).drain() {
                let _ = route.out.send((0, FromThread::Lagged));
            }
            None
        }
        BOX_REQUEST_NOTIFICATION => serde_json::from_value(frame.params).ok().map(FromBox::Request),
        methods::TERMINAL_OUTPUT_NOTIFICATION => {
            serde_json::from_value(frame.params).ok().map(|note| FromBox::Terminal(TerminalNote::Output(note)))
        }
        methods::TERMINAL_EXITED_NOTIFICATION => {
            serde_json::from_value(frame.params).ok().map(|note| FromBox::Terminal(TerminalNote::Exited(note)))
        }
        "terminal.lagged" => Some(FromBox::Terminal(TerminalNote::Lagged)),
        _ => None,
    }
}

#[cfg(test)]
#[path = "link_tests.rs"]
mod tests;
