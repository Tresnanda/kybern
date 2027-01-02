//! What this machine does with a peer on its link: the handshake, and each stream served against its own listener the way
//! a relayed one is, so the daemon authenticates the peer's own device token.
//!
//! A request from here reaches the listener from a loopback address, as one from this machine does. What the daemon gives
//! such callers and no others stays shut for a peer: the paths of the agents' tools ([`relay::local_target`]), and the
//! credentials that name this machine's own app or another machine's session ([`Guest::gate`]). And until a peer was let
//! in, by [`Accounts::admit`] or by a device token it was given before, it reaches nothing but its own sign-in and the
//! identity check, not even the paths that need no credential.

use std::collections::HashSet;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use bytes::Bytes;
use futures::{SinkExt, StreamExt};
use kybern_protocol::{AUTH_QUERY_PARAM, RelayStreamKind};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;
use tokio_util::sync::CancellationToken;

use super::channel::{self, Ended, Item, MAX_BODY, PIECE, Stream, StreamRx, StreamTx, Wire, reset};
use super::frames::{Head, Kind, Open, Reset, StreamKind};
use super::noise::{Responder, prologue};
use super::{Accounts, Admission, PeerId, PeerKind, TARGET, close};
use crate::network::{relay, relay_pages, well_known};
use crate::state::AppState;

pub const VERSION: u32 = 1;
/// Where a peer signs in. The channel answers these itself; no listener has them.
pub const SESSION_PATH: &str = "/connect/session";
pub const WAIT_PATH: &str = "/connect/session/wait";
/// A daemon that dials asks with this header to hear how a WebSocket was answered: a head, as an HTTP stream gets. The
/// contract has none for a WebSocket, so nobody else is sent one.
pub const WS_HEAD_HEADER: &str = "x-kybern-connect-head";
/// Identity checks a peer that was not let in gets per channel.
const IDENTITY_CHECKS: u32 = 30;
/// Messages a channel may bring before a message 1 that can be read.
const MAX_UNREADABLE: usize = 64;
const MAX_SESSION_BODY: usize = 16 * 1024;
const MAX_LABEL: usize = 200;

/// The payload of message 1.
#[derive(Debug, Serialize, Deserialize)]
pub struct Hello {
    pub v: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub invite: Option<String>,
}

/// The payload of message 2.
#[derive(Debug, Serialize, Deserialize)]
pub struct Welcome {
    pub v: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// The body of `POST /connect/session`.
#[derive(Debug, Serialize, Deserialize)]
pub struct SessionRequest {
    pub device_id: String,
    pub label: String,
}

/// This machine as a host.
pub struct Host {
    state: AppState,
    accounts: Arc<dyn Accounts>,
    /// Peers that were let in since the daemon started. Every stream still needs its own credential where the daemon asks
    /// for one; this only opens the paths that ask for none.
    admitted: Mutex<HashSet<PeerId>>,
}

impl Host {
    pub fn new(state: AppState, accounts: Arc<dyn Accounts>) -> Self {
        Self { state, accounts, admitted: Default::default() }
    }

    fn admitted(&self) -> std::sync::MutexGuard<'_, HashSet<PeerId>> {
        self.admitted.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// A removed peer has to be let in again.
    pub fn forget(&self, peer: &PeerId) {
        self.admitted().remove(peer);
    }

    pub fn forget_all(&self) {
        self.admitted().clear();
    }

    /// Serve one channel of the link, from message 1 to its end. Returns the code to close it with, `None` when it was
    /// closed already.
    pub async fn serve(self: Arc<Self>, own_key: [u8; 32], peer: PeerId, mut wire: Wire, closed: CancellationToken) -> Option<u16> {
        let named = prologue(&self.accounts.machine_id(), &peer.id);
        let mut unreadable = 0;
        let responder = loop {
            let message = tokio::select! {
                message = wire.incoming.recv() => message?,
                _ = closed.cancelled() => return None,
            };
            match Responder::read(&own_key, &named, &message) {
                Ok(responder) => break responder,
                // Late bytes of a channel on the link before this one, so they are dropped. Not without end.
                Err(_) if unreadable < MAX_UNREADABLE => unreadable += 1,
                Err(_) => return Some(close::BAD_MESSAGE),
            }
        };
        // Message 1 may be a repeated one: it is read and compared here, and nothing else is done with it.
        let hello = serde_json::from_slice::<Hello>(&responder.payload).ok();
        let error = if self.accounts.peer_key(&peer) != Some(responder.peer_key) {
            Some("unknown_peer")
        } else if hello.as_ref().is_none_or(|hello| hello.v != VERSION) {
            Some("version")
        } else {
            None
        };
        let welcome = Welcome { v: VERSION, error: error.map(str::to_string) };
        let Ok((message, transport)) = responder.answer(&serde_json::to_vec(&welcome).unwrap_or_default()) else {
            return Some(close::BAD_MESSAGE);
        };
        let message = [wire.prefix.as_slice(), &message].concat();
        tokio::select! {
            sent = wire.outgoing.send(Message::Binary(message.into())) => sent.ok()?,
            _ = closed.cancelled() => return None,
        }
        if let Some(error) = error {
            tracing::info!(target: TARGET, peer = %peer.id, kind = ?peer.kind, error, "refused a peer");
            return Some(close::BAD_MESSAGE);
        }
        let (mut opened, engine) = channel::host(transport, wire, closed.clone());
        let guest = Arc::new(Guest { host: self, peer, invite: hello.and_then(|hello| hello.invite), identity_checks: AtomicU32::new(0) });
        let streams = async move {
            while let Some((open, stream)) = opened.recv().await {
                tokio::spawn(guest.clone().serve(open, stream));
            }
        };
        let (ended, ()) = tokio::join!(engine.run(), streams);
        (ended == Ended::Malformed).then_some(close::BAD_MESSAGE)
    }
}

/// A peer on an open channel.
struct Guest {
    host: Arc<Host>,
    peer: PeerId,
    /// The secret of the link it was added with.
    invite: Option<String>,
    identity_checks: AtomicU32,
}

fn refusal(status: u16, body: Value) -> Vec<(Kind, Bytes)> {
    let head = Head { status, headers: vec![("content-type".into(), "application/json".into())] };
    vec![
        (Kind::Head, serde_json::to_vec(&head).unwrap_or_default().into()),
        (Kind::Binary, body.to_string().into()),
        (Kind::End, Bytes::new()),
    ]
}

fn header<'a>(open: &'a Open, name: &str) -> Option<&'a str> {
    open.headers.iter().find(|(key, _)| key.eq_ignore_ascii_case(name)).map(|(_, value)| value.as_str())
}

impl Guest {
    async fn serve(self: Arc<Self>, mut open: Open, stream: Stream) {
        // Names are compared in lower case from here on, as the listener does.
        for (name, _) in &mut open.headers {
            name.make_ascii_lowercase();
        }
        let path = open.path.split('?').next().unwrap_or_default();
        if path == SESSION_PATH || path == WAIT_PATH {
            return self.session(&open, stream).await;
        }
        let kind = match open.kind {
            StreamKind::Ws => RelayStreamKind::Ws,
            StreamKind::Http => RelayStreamKind::Http,
        };
        let allowed = match relay::local_target(&self.host.state, kind, &open.path, true) {
            Ok(url) => self.gate(&open, &url).map(|()| url),
            Err(error) => Err((if error.code == kybern_protocol::codes::FORBIDDEN { 403 } else { 503 }, "refused")),
        };
        let url = match allowed {
            Ok(url) => url,
            Err((status, code)) => return refuse(&open, &stream.tx, status, code).await,
        };
        // The address a page has on another machine, which only that machine's relay writes.
        if self.peer.kind == PeerKind::Device {
            open.headers.retain(|(name, _)| name != relay_pages::PREFIX_HEADER);
        }
        relay::mark_relayed(&self.host.state, &mut open.headers);
        match open.kind {
            StreamKind::Ws => serve_ws(open, url, stream).await,
            StreamKind::Http => serve_http(open, url, stream).await,
        }
    }

    /// Whether a stream may go on to the listener: see the module's comment. The listener still checks the credential
    /// for what the request wants.
    fn gate(&self, open: &Open, url: &reqwest::Url) -> Result<(), (u16, &'static str)> {
        let state = &self.host.state;
        // Every one the request brings: which of two the listener takes depends on the route. A request to relay on brings
        // this machine's credential in a header of its own, and one for the next machine.
        let in_headers = open.headers.iter().filter(|(name, _)| name == "authorization" || name == relay::RELAY_AUTH_HEADER);
        let in_headers = in_headers.map(|(_, value)| value.split_once(' ').map_or(value.as_str(), |(_, token)| token).trim().to_string());
        let in_query = url.query_pairs().filter(|(key, _)| key == AUTH_QUERY_PARAM).map(|(_, value)| value.into_owned());
        let tokens: Vec<String> = in_headers.chain(in_query).collect();
        let mut known = false;
        for token in &tokens {
            // The credential of this machine's own app, and of a session with another machine: neither travels this way.
            if state.network.grants.lookup(token).is_some() {
                return Err((403, "refused"));
            }
            if let Ok(Some(principal)) = crate::auth::authenticate(&state.store, token) {
                if crate::auth::is_bootstrap(state, &principal) {
                    return Err((403, "refused"));
                }
                known = true;
            }
        }
        if known {
            self.host.admitted().insert(self.peer.clone());
        }
        let admitted = known || self.host.admitted().contains(&self.peer);
        if admitted {
            return Ok(());
        }
        if open.kind == StreamKind::Http && url.path() == well_known::PATH {
            // The listener counts these per address, and lets its own machine's pass.
            let checks = self.identity_checks.fetch_add(1, Ordering::Relaxed);
            return if checks < IDENTITY_CHECKS { Ok(()) } else { Err((429, "rate_limited")) };
        }
        Err(if tokens.is_empty() { (403, "not_admitted") } else { (401, "unauthorized") })
    }

    /// `POST /connect/session` and `GET /connect/session/wait`.
    async fn session(&self, open: &Open, mut stream: Stream) {
        let accounts = &self.host.accounts;
        let method = open.method.as_deref().unwrap_or("GET");
        let waits = open.path.split('?').next() == Some(WAIT_PATH);
        let admission = match (open.kind, method, waits) {
            (StreamKind::Http, "POST", false) => {
                let Some(request) = small_body(&mut stream.rx).await.and_then(|body| serde_json::from_slice::<SessionRequest>(&body).ok())
                else {
                    return refuse(open, &stream.tx, 400, "bad_request").await;
                };
                let label: String = request.label.trim().chars().take(MAX_LABEL).collect();
                let label = if label.is_empty() || crate::auth::is_reserved_label(&label) { "paired device" } else { &label };
                accounts.admit(&self.peer, label, self.invite.as_deref()).await
            }
            (StreamKind::Http, "GET", true) => tokio::select! {
                admission = accounts.wait_admission(&self.peer) => admission,
                _ = stream.tx.over.cancelled() => return,
            },
            _ => return refuse(open, &stream.tx, 405, "bad_request").await,
        };
        let frames = match admission {
            Admission::Token(token) => {
                self.host.admitted().insert(self.peer.clone());
                refusal(200, serde_json::to_value(token).unwrap_or_default())
            }
            Admission::Waiting { code } => refusal(202, json!({ "waiting": true, "code": code })),
            Admission::Refused => refusal(403, json!({ "code": "refused" })),
        };
        stream.tx.send_all(frames).await;
        drain(&mut stream.rx).await;
    }
}

/// Answer a stream that is not served.
async fn refuse(open: &Open, tx: &StreamTx, status: u16, code: &str) {
    if open.kind == StreamKind::Ws && header(open, WS_HEAD_HEADER).is_none() {
        return tx.reset(Reset { code: reset::REFUSED.into(), status: Some(status) });
    }
    tx.send_all(refusal(status, json!({ "code": code }))).await;
    // The request may still be on its way; it is not worth the messages.
    tx.reset(Reset::new(reset::REFUSED));
}

/// A request body of at most [`MAX_SESSION_BODY`], once it ended.
async fn small_body(rx: &mut StreamRx) -> Option<Bytes> {
    let mut body = Vec::new();
    loop {
        match rx.recv().await? {
            Item::Binary(bytes) if body.len() + bytes.len() <= MAX_SESSION_BODY => body.extend_from_slice(&bytes),
            Item::End => return Some(body.into()),
            _ => return None,
        }
    }
}

/// Take what still comes until the other side ends its half, so that a stream that is answered is not cut off.
async fn drain(rx: &mut StreamRx) {
    loop {
        match rx.recv().await {
            Some(Item::Binary(bytes) | Item::Text(bytes)) => rx.taken(bytes.len()),
            Some(Item::Head(_)) => {}
            Some(Item::End | Item::Reset(_)) | None => return,
        }
    }
}

async fn serve_ws(open: Open, url: reqwest::Url, stream: Stream) {
    let wants_head = header(&open, WS_HEAD_HEADER).is_some();
    let Stream { tx, mut rx } = stream;
    let socket = match relay::open_local_socket(&url, &open.headers).await {
        Ok(socket) => socket,
        Err(error) => {
            let status = error.data.as_ref().and_then(|data| data["status"].as_u64()).and_then(|status| u16::try_from(status).ok());
            return refuse(&open, &tx, status.unwrap_or(502), reset::REFUSED).await;
        }
    };
    if wants_head && !tx.send(Kind::Head, serde_json::to_vec(&Head { status: 101, headers: vec![] }).unwrap_or_default().into()).await {
        return;
    }
    let (mut sink, mut source) = socket.split();
    let up = async {
        loop {
            let (message, size) = match rx.recv().await {
                Some(Item::Text(bytes)) => {
                    let size = bytes.len();
                    let Ok(text) = bytes.try_into() else { break };
                    (Message::Text(text), size)
                }
                Some(Item::Binary(bytes)) => (Message::Binary(bytes.clone()), bytes.len()),
                _ => break,
            };
            if sink.send(message).await.is_err() {
                break;
            }
            rx.taken(size);
        }
    };
    let down = async {
        while let Some(Ok(message)) = source.next().await {
            let sent = match message {
                Message::Text(text) => tx.send(Kind::Text, text.into()).await,
                Message::Binary(bytes) => tx.send(Kind::Binary, bytes).await,
                Message::Close(_) => break,
                _ => true,
            };
            if !sent {
                break;
            }
        }
    };
    // Either side closing closes the other: a WebSocket has no half that stays open.
    tokio::select! {
        _ = up => {}
        _ = down => {}
        _ = tx.over.cancelled() => {}
    }
    let _ = sink.close().await;
    tx.send(Kind::End, Bytes::new()).await;
    drain(&mut rx).await;
}

async fn serve_http(open: Open, url: reqwest::Url, stream: Stream) {
    let Stream { tx, mut rx } = stream;
    if header(&open, "content-length").and_then(|length| length.trim().parse::<u64>().ok()).is_some_and(|length| length > MAX_BODY) {
        return tx.reset(Reset::new(reset::TOO_BIG));
    }
    let (request, has_body) = match relay::local_request(url, open.method.as_deref(), &open.headers) {
        Ok(request) => request,
        Err(_) => return refuse(&open, &tx, 400, "bad_request").await,
    };
    let (body_tx, body_rx) = mpsc::channel::<Result<Vec<u8>, std::io::Error>>(4);
    let request = if has_body { request.body(reqwest::Body::wrap_stream(relay::tokio_stream_from(body_rx))) } else { request };
    let feed = async move {
        let mut body = has_body.then_some(body_tx);
        loop {
            match rx.recv().await {
                Some(Item::Binary(bytes) | Item::Text(bytes)) => {
                    let size = bytes.len();
                    if let Some(to) = &body
                        && to.send(Ok(bytes.into())).await.is_err()
                    {
                        // Answered before all of it was read. The rest is taken and dropped.
                        body = None;
                    }
                    rx.taken(size);
                }
                Some(Item::Head(_)) => {}
                Some(Item::End) => break,
                Some(Item::Reset(_)) | None => {
                    // A cut-off file must not look like a whole one.
                    if let Some(to) = &body {
                        let _ = to.send(Err(std::io::Error::other("the request was cancelled"))).await;
                    }
                    break;
                }
            }
        }
    };
    let over = tx.over.clone();
    let answer = async move {
        let response = match request.send().await {
            Ok(response) => response,
            Err(error) => {
                tracing::debug!(target: TARGET, %error, "the local request of a Connect stream failed");
                tx.send_all(refusal(502, json!({ "code": "no_answer" }))).await;
                return;
            }
        };
        let length = response.content_length();
        if length.is_some_and(|length| length > MAX_BODY) {
            return tx.reset(Reset::new(reset::TOO_BIG));
        }
        let head = Head { status: response.status().as_u16(), headers: relay::answer_headers(response.headers()) };
        let head = serde_json::to_vec(&head).unwrap_or_default().into();
        // A short answer whose length is known leaves whole, in one message.
        if length.is_some_and(|length| length <= PIECE as u64) {
            match response.bytes().await {
                Ok(body) => tx.send_all(vec![(Kind::Head, head), (Kind::Binary, body), (Kind::End, Bytes::new())]).await,
                Err(_) => tx.send_all(refusal(502, json!({ "code": "no_answer" }))).await,
            };
            return;
        }
        if !tx.send(Kind::Head, head).await {
            return;
        }
        let mut body = response.bytes_stream();
        while let Some(piece) = body.next().await {
            let Ok(piece) = piece else { return tx.reset(Reset::new(reset::CANCELLED)) };
            if !tx.send_body(piece).await {
                return;
            }
        }
        tx.send(Kind::End, Bytes::new()).await;
    };
    // The answer stops with the stream: when the peer resets it, the local request is dropped.
    let answer = async {
        tokio::select! {
            biased;
            _ = answer => {}
            _ = over.cancelled() => {}
        }
    };
    tokio::join!(feed, answer);
}
