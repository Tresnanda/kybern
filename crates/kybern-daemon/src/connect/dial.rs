//! This daemon as a peer: one channel to each machine its local clients ask for through `/relay/{machine_id}/…`, shared
//! by all of them, opened when the first one asks and closed when nobody has used it for a while.
//!
//! A task per machine holds the socket ([`Dialer::hold`]). When the host loses its link the service says `waiting`: the
//! streams end, which is what makes clients connect again and ask for what they missed, and the socket stays. At `ready`
//! a new handshake follows, and the same clients come back over it.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use axum::body::Body;
use axum::extract::ws::{CloseFrame, Message as ClientMessage, WebSocket, WebSocketUpgrade};
use axum::http::{HeaderName, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use bytes::Bytes;
use futures::{SinkExt, StreamExt};
use serde_json::json;
use tokio::sync::{Notify, mpsc, watch};
use tokio::time::Instant;
use tokio_tungstenite::tungstenite::Message;
use tokio_util::sync::CancellationToken;

use super::channel::{self, Channel, Item, MAX_BODY, PIECE, Stream, StreamRx, Wire, reset};
use super::frames::{Kind, Open, Reset, StreamKind};
use super::host::{Hello, SESSION_PATH, SessionRequest, VERSION, WS_HEAD_HEADER, Welcome};
use super::link::{Heard, SocketReader, Timing, open_socket, retry_after, wait_until, write_socket};
use super::noise::{Initiator, prologue};
use super::{Accounts, ConnectError, SessionToken, TARGET, link};
use crate::network::relay::{PageStop, Slot, tokio_stream_from};

/// How long a request waits for one of the channel's streams.
const PLACE_WAIT: Duration = Duration::from_secs(10);

/// Where the channel to a machine stands.
#[derive(Clone)]
enum Phase {
    Connecting,
    /// The machine is not linked to the service right now.
    Waiting,
    Ready(Channel),
    Over(ConnectError),
}

/// The socket to one machine, and who uses it.
struct Target {
    phase: watch::Sender<Phase>,
    /// Requests and streams that hold it open.
    users: watch::Sender<usize>,
    closed: CancellationToken,
}

/// Holds a target's channel open until dropped.
struct Lease(Arc<Target>);

impl Lease {
    fn new(target: Arc<Target>) -> Self {
        target.users.send_modify(|users| *users += 1);
        Self(target)
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        self.0.users.send_modify(|users| *users -= 1);
    }
}

/// A machine that could not be reached, and when it may be tried again.
struct Failure {
    error: ConnectError,
    count: u32,
    /// `None`: not before someone signs in.
    again: watch::Receiver<bool>,
    /// Waking up clears it. Not when the service said to stop.
    passing: bool,
}

#[derive(Default)]
struct Targets {
    open: HashMap<String, Arc<Target>>,
    failed: HashMap<String, Failure>,
}

pub struct Dialer {
    accounts: Arc<dyn Accounts>,
    timing: Timing,
    targets: Mutex<Targets>,
    shutdown: CancellationToken,
    woke: Notify,
}

/// What asking a machine for a token came to.
pub enum Granted {
    Token(SessionToken),
    /// Someone has to allow this machine there first. Both sides show the code.
    Waiting {
        code: String,
    },
}

impl Dialer {
    pub(super) fn new(accounts: Arc<dyn Accounts>, timing: Timing, shutdown: CancellationToken) -> Arc<Self> {
        Arc::new(Self { accounts, timing, targets: Default::default(), shutdown, woke: Default::default() })
    }

    fn targets(&self) -> MutexGuard<'_, Targets> {
        self.targets.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Whether this daemon is signed in and `machine_id` is another machine of the account, with a key that checks out.
    pub fn reaches(&self, machine_id: &str) -> bool {
        self.accounts.own_key().is_some() && self.accounts.machine_id() != machine_id && self.accounts.host_key(machine_id).is_ok()
    }

    /// The machine was removed: its channel ends.
    pub(super) fn end(&self, machine_id: &str) {
        if let Some(target) = self.targets().open.remove(machine_id) {
            target.closed.cancel();
        }
    }

    /// Another account, or none: nothing of the old one stays.
    pub(super) fn refresh(&self) {
        let targets = std::mem::take(&mut *self.targets());
        for target in targets.open.values() {
            target.closed.cancel();
        }
    }

    /// The network may be back: try again what only failed to connect, and ask the open sockets whether they still are.
    pub(super) fn woke(&self) {
        self.targets().failed.retain(|_, failure| !failure.passing);
        self.woke.notify_waiters();
    }

    /// The channel to a machine, opened first if need be. A machine that is not linked right now is offline at once: the
    /// socket stays for a while, so asking again is cheap.
    async fn channel(self: &Arc<Self>, machine_id: &str) -> Result<(Channel, Lease), ConnectError> {
        let (lease, mut phase) = {
            let mut targets = self.targets();
            let target = match targets.open.get(machine_id) {
                Some(target) => target.clone(),
                None => {
                    if let Some(failure) = targets.failed.get(machine_id).filter(|failure| !*failure.again.borrow()) {
                        return Err(failure.error.clone());
                    }
                    let target = Arc::new(Target {
                        phase: watch::channel(Phase::Connecting).0,
                        users: watch::channel(0).0,
                        closed: self.shutdown.child_token(),
                    });
                    targets.open.insert(machine_id.to_string(), target.clone());
                    tokio::spawn(self.clone().hold(machine_id.to_string(), target.clone()));
                    target
                }
            };
            let phase = target.phase.subscribe();
            (Lease::new(target), phase)
        };
        // The holder gives up after its own limits, which are shorter together.
        let reached = tokio::time::timeout(self.timing.open_within * 3, phase.wait_for(|phase| !matches!(phase, Phase::Connecting))).await;
        match reached {
            Ok(Ok(phase)) => match &*phase {
                Phase::Ready(channel) => Ok((channel.clone(), lease)),
                Phase::Over(error) => Err(error.clone()),
                Phase::Waiting | Phase::Connecting => Err(ConnectError::offline()),
            },
            _ => Err(ConnectError::offline()),
        }
    }

    /// Hold the socket to one machine until it ends or nobody needs it.
    async fn hold(self: Arc<Self>, machine_id: String, target: Arc<Target>) {
        let mut used = false;
        let ended = tokio::select! {
            ended = self.serve(&machine_id, &target, &mut used) => ended,
            _ = target.closed.cancelled() => Err(ConnectError::offline()),
        };
        {
            let mut targets = self.targets();
            // Another holder may have taken its place after a removal or a sign-in.
            if targets.open.get(&machine_id).is_some_and(|current| Arc::ptr_eq(current, &target)) {
                targets.open.remove(&machine_id);
                let before = targets.failed.remove(&machine_id).filter(|_| !used).map_or(0, |failure| failure.count);
                if let (Err(error), false) = (&ended, target.closed.is_cancelled()) {
                    let wait = retry_after(error, before, &self.timing);
                    let (over, again) = watch::channel(false);
                    tokio::spawn(async move {
                        tokio::select! {
                            _ = wait_until(wait) => { over.send_replace(true); }
                            _ = over.closed() => {}
                        }
                    });
                    let passing = *error == ConnectError::offline();
                    targets.failed.insert(machine_id.clone(), Failure { error: error.clone(), count: before + 1, again, passing });
                }
            }
        }
        target.closed.cancel();
        let error = ended.err().unwrap_or_else(ConnectError::offline);
        tracing::debug!(target: TARGET, machine = %machine_id, %error, "a channel to another machine ended");
        if let Phase::Ready(channel) = target.phase.send_replace(Phase::Over(error)) {
            channel.close();
        }
    }

    /// The socket's life: `Ok` when it closed for want of use.
    async fn serve(&self, machine_id: &str, target: &Arc<Target>, used: &mut bool) -> Result<(), ConnectError> {
        let own_key = self.accounts.own_key().ok_or_else(|| ConnectError::new("signed_out"))?;
        let host_key = self.accounts.host_key(machine_id)?.connect_key;
        let ticket = tokio::time::timeout(self.timing.open_within, self.accounts.host_ticket(machine_id))
            .await
            .map_err(|_| ConnectError::offline())??;
        let (sink, source) = open_socket(&ticket, self.timing.open_within).await?.split();
        let (outgoing, messages) = mpsc::channel(4);
        let ping_now = Arc::new(Notify::new());
        tokio::spawn(write_socket(sink, messages, ping_now.clone(), self.timing.ping_every, target.closed.child_token()));
        let mut reader = SocketReader::new(source, self.timing.dead_after);
        let named = prologue(machine_id, &self.accounts.machine_id());
        let mut handshake: Option<Initiator> = None;
        let mut incoming: Option<mpsc::Sender<Bytes>> = None;
        // Until the service said whether the host is there, and during a handshake.
        let mut patience = Some(Instant::now() + self.timing.open_within);
        let mut users = target.users.subscribe();
        let (broken, mut broke) = mpsc::channel::<()>(1);
        loop {
            let unused = *users.borrow_and_update() == 0;
            let heard = tokio::select! {
                heard = reader.next() => heard,
                _ = self.woke.notified() => {
                    ping_now.notify_one();
                    reader.hurry(self.timing.wake_answer);
                    continue;
                }
                _ = users.changed() => continue,
                Some(()) = broke.recv() => return Err(ConnectError::offline()),
                _ = tokio::time::sleep_until(patience.unwrap_or_else(Instant::now)), if patience.is_some() => return Err(ConnectError::offline()),
                _ = tokio::time::sleep(self.timing.idle_close), if unused => {
                    let mut targets = self.targets();
                    if *target.users.borrow() == 0 {
                        if targets.open.get(machine_id).is_some_and(|current| Arc::ptr_eq(current, target)) {
                            targets.open.remove(machine_id);
                        }
                        return Ok(());
                    }
                    continue;
                }
            };
            match heard {
                Heard::Over(code) => return Err(link::close_error(code)),
                Heard::Text(text) => {
                    let said = serde_json::from_str::<serde_json::Value>(&text).unwrap_or_default();
                    let phase = match said["t"].as_str() {
                        Some("ready") => Phase::Connecting,
                        Some("waiting") => Phase::Waiting,
                        _ => continue,
                    };
                    // Either way the host has a new link or none, and the old channel is over.
                    (handshake, incoming, patience) = (None, None, None);
                    let connects = matches!(phase, Phase::Connecting);
                    if let Phase::Ready(channel) = target.phase.send_replace(phase) {
                        channel.close();
                    }
                    if connects {
                        let hello = serde_json::to_vec(&Hello { v: VERSION, invite: None }).unwrap_or_default();
                        let (started, message) =
                            Initiator::start(&own_key, &host_key, &named, &hello).map_err(|_| ConnectError::offline())?;
                        handshake = Some(started);
                        patience = Some(Instant::now() + self.timing.open_within);
                        outgoing.send(Message::Binary(message.into())).await.map_err(|_| ConnectError::offline())?;
                    }
                }
                Heard::Binary(message) => {
                    if let Some(started) = handshake.take() {
                        // Only the machine with that key can have written it. Anything else is no answer, and waited out.
                        let (welcome, transport) = match started.finish(&message) {
                            Ok(answered) => answered,
                            Err(started) => {
                                handshake = Some(started);
                                continue;
                            }
                        };
                        let welcome: Welcome = serde_json::from_slice(&welcome).map_err(|_| ConnectError::new("version"))?;
                        if let Some(error) = welcome.error {
                            return Err(ConnectError::new(error));
                        }
                        let (sender, messages) = mpsc::channel(4);
                        let wire = Wire { incoming: messages, outgoing: outgoing.clone(), prefix: Vec::new() };
                        let closed = target.closed.child_token();
                        let (channel, engine) = channel::peer(transport, wire, closed);
                        let broken = broken.clone();
                        tokio::spawn(async move {
                            if engine.run().await == channel::Ended::Malformed {
                                let _ = broken.send(()).await;
                            }
                        });
                        (incoming, patience, *used) = (Some(sender), None, true);
                        target.phase.send_replace(Phase::Ready(channel));
                    } else if let Some(incoming) = &incoming {
                        let _ = incoming.send(message).await;
                    }
                }
            }
        }
    }

    async fn open(self: &Arc<Self>, machine_id: &str, open: Open, body: Option<Bytes>) -> Result<(Stream, Lease), ConnectError> {
        let (channel, lease) = self.channel(machine_id).await?;
        match tokio::time::timeout(PLACE_WAIT, channel.open(open, body)).await {
            Ok(Some(stream)) => Ok((stream, lease)),
            Ok(None) => Err(ConnectError::offline()),
            Err(_) => Err(ConnectError::new("too_many")),
        }
    }

    /// Ask a machine for a token of its own for this one (`POST /connect/session`).
    pub async fn session(self: &Arc<Self>, machine_id: &str, label: &str) -> Result<Granted, ConnectError> {
        let request = SessionRequest { device_id: self.accounts.machine_id(), label: label.into() };
        let body = serde_json::to_vec(&request).unwrap_or_default().into();
        let open = Open { kind: StreamKind::Http, method: Some("POST".into()), path: SESSION_PATH.into(), headers: vec![] };
        let (mut stream, _lease) = self.open(machine_id, open, Some(body)).await?;
        let answer = async {
            let mut head = None;
            let mut body = Vec::new();
            loop {
                match stream.rx.recv().await {
                    Some(Item::Head(answer)) => head = Some(answer.status),
                    Some(Item::Binary(bytes)) if body.len() + bytes.len() <= PIECE => body.extend_from_slice(&bytes),
                    Some(Item::End) => return head.map(|status| (status, body)),
                    _ => return None,
                }
            }
        };
        let answer = tokio::time::timeout(self.timing.open_within, answer).await.ok().flatten();
        let (status, body) = answer.ok_or_else(ConnectError::offline)?;
        let said: serde_json::Value = serde_json::from_slice(&body).unwrap_or_default();
        match status {
            200 => {
                let token: SessionToken = serde_json::from_value(said).map_err(|_| ConnectError::new("version"))?;
                if token.machine_id == machine_id { Ok(Granted::Token(token)) } else { Err(ConnectError::new("refused")) }
            }
            202 => Ok(Granted::Waiting { code: said["code"].as_str().unwrap_or_default().into() }),
            _ => Err(ConnectError::new(said["code"].as_str().unwrap_or("refused"))),
        }
    }

    /// Carry a local client's WebSocket to `path` on a machine.
    pub(crate) async fn carry_ws(
        self: Arc<Self>,
        machine_id: &str,
        mut headers: Vec<(String, String)>,
        path: String,
        ws: WebSocketUpgrade,
        stop: Option<PageStop>,
        slot: Slot,
    ) -> Response {
        if own_path(&path) {
            return answer_error(&ConnectError::new("refused"));
        }
        headers.push((WS_HEAD_HEADER.into(), "1".into()));
        let open = Open { kind: StreamKind::Ws, method: None, path, headers };
        let (mut stream, lease) = match self.open(machine_id, open, None).await {
            Ok(opened) => opened,
            Err(error) => return answer_error(&error),
        };
        // How the machine answered: the client sees its refusal, not a socket that opens and closes.
        match tokio::time::timeout(self.timing.open_within, stream.rx.recv()).await {
            Ok(Some(Item::Head(head))) if head.status == 101 => {}
            Ok(Some(Item::Head(head))) => {
                return (StatusCode::from_u16(head.status).unwrap_or(StatusCode::BAD_GATEWAY), "the machine refused the connection")
                    .into_response();
            }
            Ok(Some(Item::Reset(reset))) => return answer_reset(&reset),
            _ => return answer_error(&ConnectError::offline()),
        }
        ws.on_upgrade(move |socket| async move {
            pump_ws(socket, stream, stop).await;
            drop((lease, slot));
        })
    }

    /// Carry a local client's HTTP request to `path` on a machine and stream the answer back.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn carry_http(
        self: Arc<Self>,
        machine_id: &str,
        method: String,
        headers: Vec<(String, String)>,
        path: String,
        body: Body,
        idle: Duration,
        stop: Option<PageStop>,
        slot: Slot,
    ) -> Response {
        if own_path(&path) {
            return answer_error(&ConnectError::new("refused"));
        }
        // The length of the client's body, when it said so. One that is too long is refused before it costs a message.
        let length = axum::body::HttpBody::size_hint(&body);
        if length.lower() > MAX_BODY {
            // Read to its end all the same: a client that is cut off while it sends sees that, and not the answer.
            let mut body = body.into_data_stream();
            let _ = tokio::time::timeout(PLACE_WAIT, async { while let Some(Ok(_)) = body.next().await {} }).await;
            return answer_error(&ConnectError::new(reset::TOO_BIG));
        }
        let open = Open { kind: StreamKind::Http, method: Some(method), path, headers };
        let (whole, rest) = match length.upper() {
            Some(length) if length <= PIECE as u64 => match axum::body::to_bytes(body, PIECE).await {
                Ok(bytes) => (Some(bytes), None),
                Err(_) => return answer_error(&ConnectError::new("bad_request")),
            },
            _ => (None, Some(body)),
        };
        let (Stream { tx, mut rx }, lease) = match self.open(machine_id, open, whole).await {
            Ok(opened) => opened,
            Err(error) => return answer_error(&error),
        };
        let moved = Arc::new(Mutex::new(Instant::now()));
        if let Some(body) = rest {
            let (tx, moved) = (tx.clone(), moved.clone());
            tokio::spawn(async move {
                let mut body = body.into_data_stream();
                while let Some(piece) = tokio::select! { piece = body.next() => piece, _ = tx.over.cancelled() => None } {
                    // A cut-off file must not arrive as a whole one.
                    let Ok(piece) = piece else { return tx.reset(Reset::new(reset::CANCELLED)) };
                    if !tx.send_body(piece).await {
                        return;
                    }
                    *moved.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Instant::now();
                }
                tx.send(Kind::End, Bytes::new()).await;
            });
        }
        let stopped = async move {
            match stop {
                Some(stop) => stop.stopped().await,
                None => std::future::pending().await,
            }
        };
        let mut stopped = Box::pin(stopped);
        let head = loop {
            let item = tokio::select! {
                item = tokio::time::timeout(idle, rx.recv()) => item,
                _ = &mut stopped => return answer_error(&ConnectError::new("closed")),
            };
            match item {
                Ok(Some(Item::Head(head))) => break head,
                Ok(Some(Item::Reset(reset))) => return answer_reset(&reset),
                // An upload that is still moving is not idle.
                Err(_) if moved.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).elapsed() < idle => {}
                _ => return answer_error(&ConnectError::offline()),
            }
        };
        let (pieces, answer) = mpsc::channel::<Result<Vec<u8>, std::io::Error>>(4);
        tokio::spawn(async move {
            let cut = loop {
                let item = tokio::select! {
                    item = tokio::time::timeout(idle, rx.recv()) => item,
                    _ = &mut stopped => break Some("the page was closed"),
                    _ = pieces.closed() => break None,
                };
                match item {
                    Ok(Some(Item::Binary(bytes) | Item::Text(bytes))) => {
                        let size = bytes.len();
                        if pieces.send(Ok(bytes.into())).await.is_err() {
                            break None;
                        }
                        rx.taken(size);
                    }
                    Ok(Some(Item::End)) => break None,
                    Ok(Some(Item::Head(_))) => {}
                    Ok(Some(Item::Reset(reset))) if reset.code == reset::TOO_BIG => break Some(reset::TOO_BIG),
                    Ok(Some(Item::Reset(_)) | None) => break Some("the connection to the machine ended"),
                    Err(_) => break Some("the answer went idle"),
                }
            };
            if let Some(reason) = cut {
                let _ = pieces.send(Err(std::io::Error::other(reason))).await;
            }
            // An upload that still runs has no one left to answer it.
            tx.reset(Reset::new(reset::CANCELLED));
            drop((lease, slot));
        });
        let mut response = Response::new(Body::from_stream(tokio_stream_from(answer)));
        *response.status_mut() = StatusCode::from_u16(head.status).unwrap_or(StatusCode::BAD_GATEWAY);
        for (name, value) in head.headers {
            if let (Ok(name), Ok(value)) = (HeaderName::from_bytes(name.as_bytes()), HeaderValue::from_str(&value)) {
                response.headers_mut().append(name, value);
            }
        }
        response
    }
}

/// Paths the channel itself answers are for this daemon, which asks there in its own name.
fn own_path(path: &str) -> bool {
    path.trim_start_matches('/').split(['/', '?']).next().is_some_and(|first| first.eq_ignore_ascii_case("connect"))
}

fn answer_reset(reset: &Reset) -> Response {
    match reset.status.and_then(|status| StatusCode::from_u16(status).ok()) {
        Some(status) => (status, "the machine refused the connection").into_response(),
        None => answer_error(&ConnectError::new(reset.code.as_str())),
    }
}

/// The answer to a local client whose request could not be carried: the code says why.
fn answer_error(error: &ConnectError) -> Response {
    let status = match error.code.as_str() {
        reset::TOO_BIG => StatusCode::PAYLOAD_TOO_LARGE,
        "too_many" => StatusCode::TOO_MANY_REQUESTS,
        "refused" => StatusCode::FORBIDDEN,
        "bad_request" => StatusCode::BAD_REQUEST,
        _ => StatusCode::BAD_GATEWAY,
    };
    (status, [(header::CONTENT_TYPE, "application/json")], json!({ "code": error.code }).to_string()).into_response()
}

/// A local client's socket and its stream, until either ends.
async fn pump_ws(socket: WebSocket, stream: Stream, stop: Option<PageStop>) {
    let (mut sink, mut source) = socket.split();
    let Stream { tx, mut rx } = stream;
    let stopped = async {
        match &stop {
            Some(stop) => stop.stopped().await,
            None => std::future::pending().await,
        }
    };
    let down = async {
        loop {
            let (message, size) = match rx.recv().await {
                Some(Item::Text(bytes)) => {
                    let size = bytes.len();
                    let Ok(text) = bytes.try_into() else { break };
                    (ClientMessage::Text(text), size)
                }
                Some(Item::Binary(bytes)) => (ClientMessage::Binary(bytes.clone()), bytes.len()),
                Some(Item::Head(_)) => continue,
                _ => break,
            };
            if sink.send(message).await.is_err() {
                break;
            }
            rx.taken(size);
        }
    };
    let up = async {
        while let Some(Ok(message)) = source.next().await {
            let sent = match message {
                ClientMessage::Text(text) => tx.send(Kind::Text, text.into()).await,
                ClientMessage::Binary(bytes) => tx.send(Kind::Binary, bytes).await,
                ClientMessage::Close(_) => break,
                _ => true,
            };
            if !sent {
                // What the machine sent before it ended the stream still goes to the client.
                std::future::pending::<()>().await;
            }
        }
    };
    tokio::select! {
        _ = down => {}
        _ = up => {}
        _ = stopped => {}
    }
    let _ = sink.send(ClientMessage::Close(Some(CloseFrame { code: 1000, reason: "".into() }))).await;
    tx.send(Kind::End, Bytes::new()).await;
    // The machine ends its half in answer. Nobody reads what it sent until then.
    let _ = tokio::time::timeout(PLACE_WAIT, drain(&mut rx)).await;
}

async fn drain(rx: &mut StreamRx) {
    while let Some(item) = rx.recv().await {
        match item {
            Item::Binary(bytes) | Item::Text(bytes) => rx.taken(bytes.len()),
            Item::Head(_) => {}
            Item::End | Item::Reset(_) => return,
        }
    }
}
