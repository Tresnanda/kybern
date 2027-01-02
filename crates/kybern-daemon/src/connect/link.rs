//! The host's one socket to the service: a worker that keeps it open, and what arrives on it.
//!
//! An idle link sends nothing but a ping every 30 s. A link that was silent for three of them is dropped and opened
//! again. Waits between attempts grow to five minutes; waking up, a network change or a sign-in cut them short. After a
//! removal nothing is tried until [`Link::refresh`], and after a limit of the service not before the next day there.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use bytes::{Buf, Bytes};
use chrono::{DateTime, Utc};
use futures::stream::{SplitSink, SplitStream};
use futures::{SinkExt, StreamExt};
use rand::RngExt;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::{Notify, mpsc, watch};
use tokio::time::Instant;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::{Error as SocketError, Message};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};
use tokio_util::sync::CancellationToken;

use super::channel::Wire;
use super::dial::Dialer;
use super::frames::MAX_MESSAGE;
use super::host::Host;
use super::{Accounts, ConnectError, LinkState, PeerId, PeerKind, TARGET, Ticket, close};
use crate::state::AppState;

/// The subprotocol of the relay socket.
const PROTOCOL: &str = "kybern.connect.v1";
/// Relay messages that wait for a channel, and for the socket. Few: what waits here is not part of a stream's window.
const QUEUE: usize = 4;
/// More channels than the service opens on one link; past it a channel is refused.
const MAX_CHANNELS: usize = 64;

#[derive(Debug, Clone)]
pub struct Timing {
    pub ping_every: Duration,
    /// A socket with no frame for this long is dead: three missed pings.
    pub dead_after: Duration,
    /// How long a socket has to answer after the machine woke up.
    pub wake_answer: Duration,
    pub backoff_min: Duration,
    pub backoff_max: Duration,
    /// How long opening a socket, and a handshake, may take.
    pub open_within: Duration,
    /// A channel this daemon opened closes after this long without streams.
    pub idle_close: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        Self {
            ping_every: Duration::from_secs(30),
            dead_after: Duration::from_secs(95),
            wake_answer: Duration::from_secs(10),
            backoff_min: Duration::from_secs(1),
            backoff_max: Duration::from_secs(300),
            open_within: Duration::from_secs(15),
            idle_close: Duration::from_secs(30),
        }
    }
}

impl Timing {
    /// The wait after `failures` failed attempts: 1, 2, 4 … 300 s, less a random part of up to half, so that the machines
    /// a restart of the service cut off don't all come back at once.
    pub fn backoff(&self, failures: u32) -> Duration {
        let full = self.backoff_min.saturating_mul(1 << failures.min(16)).min(self.backoff_max);
        full.mul_f64(1.0 - rand::rng().random::<f64>() / 2.0)
    }
}

/// How long until the service counts anew: 00:00 UTC, and a random part of two minutes for the same reason.
fn until_next_day(now: DateTime<Utc>) -> Duration {
    let day = 24 * 60 * 60;
    let left = day - now.timestamp().rem_euclid(day);
    Duration::from_secs(left as u64) + Duration::from_millis(rand::rng().random_range(0..120_000))
}

/// The close code that says the same as an error code of the service, for the errors that stop a client.
fn stop_code(error: &ConnectError) -> Option<u16> {
    Some(match error.code.as_str() {
        "person_limit" => close::PERSON_LIMIT,
        "service_limit" => close::SERVICE_LIMIT,
        "relay_off" => close::RELAY_OFF,
        _ => return None,
    })
}

/// What a close code means to whoever asked for the connection.
pub(super) fn close_error(code: Option<u16>) -> ConnectError {
    match code {
        Some(close::REMOVED) => ConnectError::new("removed"),
        Some(close::PERSON_LIMIT) => ConnectError::new("person_limit"),
        Some(close::SERVICE_LIMIT) => ConnectError::new("service_limit"),
        Some(close::RELAY_OFF) => ConnectError::new("relay_off"),
        Some(close::HOST_REMOVED) => ConnectError::new("not_found"),
        Some(close::TOO_MANY_PEERS) => ConnectError::new("too_many_peers"),
        _ => ConnectError::offline(),
    }
}

/// When a client may dial again after `error`: `None` for not before a person does something.
pub(super) fn retry_after(error: &ConnectError, failures: u32, timing: &Timing) -> Option<Duration> {
    match error.code.as_str() {
        "removed" => None,
        _ if stop_code(error).is_some() => Some(until_next_day(Utc::now())),
        _ => Some(timing.backoff(failures)),
    }
}

// ---- the socket ----

/// Open the socket a ticket is for.
pub(super) async fn open_socket(
    ticket: &Ticket,
    within: Duration,
) -> Result<WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>, ConnectError> {
    let mut request = ticket.url.as_str().into_client_request().map_err(|_| ConnectError::new("bad_request"))?;
    let protocols = format!("{PROTOCOL}, ticket.{}", ticket.ticket).parse().map_err(|_| ConnectError::new("bad_request"))?;
    request.headers_mut().insert("sec-websocket-protocol", protocols);
    // A little more than a relay message: the channel's number comes before it on a link.
    let config = WebSocketConfig::default().max_message_size(Some(MAX_MESSAGE + 1024)).max_frame_size(Some(MAX_MESSAGE + 1024));
    match tokio::time::timeout(within, tokio_tungstenite::connect_async_with_config(request, Some(config), true)).await {
        Ok(Ok((socket, _))) => Ok(socket),
        // The address and the ticket open the room, so neither goes in the log.
        Ok(Err(SocketError::Http(response))) => {
            tracing::debug!(target: TARGET, status = response.status().as_u16(), "the service refused a socket");
            let said = response.body().as_deref().and_then(|body| serde_json::from_slice::<Value>(body).ok());
            let code = said.as_ref().and_then(|said| said["error"]["code"].as_str()).unwrap_or("offline");
            Err(ConnectError::new(code))
        }
        Ok(Err(_)) | Err(_) => Err(ConnectError::offline()),
    }
}

/// Writes a socket's messages and its pings until the socket or `closed` ends; then `closed` is set.
pub(super) async fn write_socket<S: AsyncRead + AsyncWrite + Unpin>(
    mut sink: SplitSink<WebSocketStream<S>, Message>,
    mut messages: mpsc::Receiver<Message>,
    ping_now: Arc<Notify>,
    ping_every: Duration,
    closed: CancellationToken,
) {
    let mut ping = tokio::time::interval_at(Instant::now() + ping_every, ping_every);
    ping.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        let message = tokio::select! {
            _ = closed.cancelled() => break,
            _ = ping.tick() => Message::Ping(Bytes::new()),
            _ = ping_now.notified() => Message::Ping(Bytes::new()),
            Some(message) = messages.recv() => message,
        };
        let sent = tokio::select! {
            _ = closed.cancelled() => break,
            sent = sink.send(message) => sent,
        };
        if sent.is_err() {
            break;
        }
    }
    closed.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(1), sink.close()).await;
}

/// What a reader of a socket has to act on.
pub(super) enum Heard {
    Text(String),
    Binary(Bytes),
    /// The socket is over, with the service's close code if it sent one.
    Over(Option<u16>),
}

/// Reads a socket, and notices when it went silent.
pub(super) struct SocketReader<S> {
    source: SplitStream<WebSocketStream<S>>,
    dead_at: Instant,
    dead_after: Duration,
}

impl<S: AsyncRead + AsyncWrite + Unpin> SocketReader<S> {
    pub fn new(source: SplitStream<WebSocketStream<S>>, dead_after: Duration) -> Self {
        Self { source, dead_at: Instant::now() + dead_after, dead_after }
    }

    /// The machine woke up: the other end has `within` to show that it is still there.
    pub fn hurry(&mut self, within: Duration) {
        self.dead_at = self.dead_at.min(Instant::now() + within);
    }

    pub async fn next(&mut self) -> Heard {
        loop {
            let frame = tokio::time::timeout_at(self.dead_at, self.source.next()).await;
            self.dead_at = Instant::now() + self.dead_after;
            match frame {
                Ok(Some(Ok(Message::Text(text)))) => return Heard::Text(text.to_string()),
                Ok(Some(Ok(Message::Binary(bytes)))) => return Heard::Binary(bytes),
                Ok(Some(Ok(Message::Close(frame)))) => return Heard::Over(frame.map(|frame| frame.code.into())),
                Ok(Some(Ok(_))) => {}
                Ok(Some(Err(_)) | None) | Err(_) => return Heard::Over(None),
            }
        }
    }
}

// ---- the link ----

/// What the service says to the host in text.
#[derive(Deserialize)]
#[serde(tag = "t", rename_all = "snake_case")]
enum Control {
    Directory {
        directory: Value,
    },
    Open {
        ch: u32,
        peer: Peer,
    },
    Close {
        ch: u32,
    },
    #[serde(other)]
    Other,
}

#[derive(Deserialize)]
struct Peer {
    kind: PeerKind,
    id: String,
}

/// One channel of the link, as the link's reader knows it.
struct Open {
    peer: PeerId,
    /// The peer's key when the channel opened: a directory with another one ends it.
    key: Option<[u8; 32]>,
    incoming: mpsc::Sender<Bytes>,
    closed: CancellationToken,
}

/// The channels of the current link and the way to its socket.
#[derive(Default)]
struct Channels {
    open: HashMap<u32, Open>,
    outgoing: Option<mpsc::Sender<Message>>,
}

/// Kybern Connect on this daemon: its link, and the channels it opens itself.
pub struct Link {
    accounts: Arc<dyn Accounts>,
    host: Arc<Host>,
    dialer: Arc<Dialer>,
    timing: Timing,
    channels: Mutex<Channels>,
    /// Counts sign-ins and sign-outs: a link that began before the last one ends.
    generation: watch::Sender<u64>,
    woke: Arc<Notify>,
    state: watch::Sender<Option<LinkState>>,
    shutdown: CancellationToken,
}

/// Run the link until the daemon stops, and let the relay and the client grant use Connect.
pub fn start(state: AppState, accounts: Arc<dyn Accounts>) -> Arc<Link> {
    start_with(state, accounts, Timing::default())
}

pub(super) fn start_with(state: AppState, accounts: Arc<dyn Accounts>, timing: Timing) -> Arc<Link> {
    let dialer = Dialer::new(accounts.clone(), timing.clone(), state.shutdown.clone());
    let link = Arc::new(Link {
        accounts: accounts.clone(),
        host: Arc::new(Host::new(state.clone(), accounts)),
        dialer: dialer.clone(),
        timing,
        channels: Default::default(),
        generation: watch::channel(0).0,
        woke: Default::default(),
        state: watch::channel(None).0,
        shutdown: state.shutdown.clone(),
    });
    state.network.connect.set(dialer, link.woke.clone());
    tokio::spawn(link.clone().run());
    link
}

/// How one link ended.
enum Ending {
    Shutdown,
    /// A sign-in or a sign-out: start over at once.
    Refreshed,
    Over(ConnectError, Option<u16>),
}

impl Link {
    fn channels(&self) -> MutexGuard<'_, Channels> {
        self.channels.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// A peer was removed: its channels end, and it has to be let in again.
    pub fn end_peer(&self, peer: &PeerId) {
        self.host.forget(peer);
        self.end_channels(|other, _| other == peer);
        if peer.kind == PeerKind::Machine {
            self.dialer.end(&peer.id);
        }
    }

    /// Someone signed in or out, or asked to try again: drop what there is and start over now.
    pub fn refresh(&self) {
        self.host.forget_all();
        self.dialer.refresh();
        self.generation.send_modify(|generation| *generation += 1);
    }

    /// End the channels `which` picks by their peer and its key, telling the service why.
    fn end_channels(&self, which: impl Fn(&PeerId, Option<[u8; 32]>) -> bool) {
        // Asked without the lock: the account's side may be calling here while it holds its own.
        let open: Vec<_> = self.channels().open.iter().map(|(ch, open)| (*ch, open.peer.clone(), open.key)).collect();
        let ended: Vec<u32> = open.iter().filter(|(_, peer, key)| which(peer, *key)).map(|(ch, ..)| *ch).collect();
        let mut channels = self.channels();
        for ch in ended {
            if let Some(open) = channels.open.remove(&ch) {
                open.closed.cancel();
                say_closed(channels.outgoing.clone(), ch, close::REMOVED);
            }
        }
    }

    fn tell(&self, state: LinkState) {
        if self.state.send_replace(Some(state)) != Some(state) {
            tracing::debug!(target: TARGET, ?state, "the link to the service");
            self.accounts.link_state(state);
        }
    }

    async fn run(self: Arc<Self>) {
        let mut generation = self.generation.subscribe();
        let mut failures = 0;
        loop {
            generation.borrow_and_update();
            let Some(own_key) = self.accounts.own_key() else {
                self.tell(LinkState::Off);
                tokio::select! {
                    _ = self.shutdown.cancelled() => return,
                    _ = generation.changed() => continue,
                }
            };
            self.tell(LinkState::Connecting);
            let started = Instant::now();
            let ending = tokio::select! {
                _ = self.shutdown.cancelled() => Ending::Shutdown,
                _ = generation.changed() => Ending::Refreshed,
                (error, code) = self.connect(own_key) => Ending::Over(error, code),
            };
            self.drop_channels();
            let (error, code) = match ending {
                Ending::Shutdown => return,
                Ending::Refreshed => {
                    failures = 0;
                    continue;
                }
                Ending::Over(error, code) => (error, code),
            };
            // A link that held was a good one. One that another link of this machine replaced says nothing of the kind:
            // two daemons with one identity must not take it from each other without end.
            if started.elapsed() >= Duration::from_secs(60) && code != Some(close::REPLACED) {
                failures = 0;
            }
            let stopped = if error.code == "removed" { Some(close::REMOVED) } else { stop_code(&error) };
            self.tell(stopped.map_or(LinkState::Connecting, |code| LinkState::Stopped { code }));
            let wait = retry_after(&error, failures, &self.timing);
            tracing::debug!(target: TARGET, error = %error, ?code, wait_s = ?wait.map(|wait| wait.as_secs_f32()), "the link to the service ended");
            failures = failures.saturating_add(1);
            tokio::select! {
                _ = self.shutdown.cancelled() => return,
                _ = generation.changed() => failures = 0,
                _ = wait_until(wait) => {}
                // A wake is no reason to ask a service again that said to stop.
                _ = self.woke.notified(), if stopped.is_none() => failures = 0,
            }
        }
    }

    /// One link, from its ticket to its end.
    async fn connect(self: &Arc<Self>, own_key: [u8; 32]) -> (ConnectError, Option<u16>) {
        let ticket = match tokio::time::timeout(self.timing.open_within, self.accounts.link_ticket()).await {
            Ok(Ok(ticket)) => ticket,
            Ok(Err(error)) => return (error, None),
            Err(_) => return (ConnectError::offline(), None),
        };
        let socket = match open_socket(&ticket, self.timing.open_within).await {
            Ok(socket) => socket,
            Err(error) => return (error, None),
        };
        if let Some(directory) = ticket.directory {
            self.accounts.directory(directory).await;
        }
        let code = self.serve(socket, own_key).await;
        (close_error(code), code)
    }

    /// Serve an open link until its socket is over. Returns the service's close code.
    pub(super) async fn serve<S>(self: &Arc<Self>, socket: WebSocketStream<S>, own_key: [u8; 32]) -> Option<u16>
    where
        S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    {
        let (sink, source) = socket.split();
        let (outgoing, messages) = mpsc::channel(QUEUE);
        let (closed, ping_now) = (CancellationToken::new(), Arc::new(Notify::new()));
        // Ends the writer also when this future is dropped.
        let _over = closed.clone().drop_guard();
        tokio::spawn(write_socket(sink, messages, ping_now.clone(), self.timing.ping_every, closed.clone()));
        self.channels().outgoing = Some(outgoing.clone());
        self.tell(LinkState::Online);
        let mut reader = SocketReader::new(source, self.timing.dead_after);
        loop {
            let heard = tokio::select! {
                heard = reader.next() => heard,
                _ = closed.cancelled() => return None,
                _ = self.woke.notified() => {
                    ping_now.notify_one();
                    reader.hurry(self.timing.wake_answer);
                    continue;
                }
            };
            match heard {
                Heard::Over(code) => return code,
                Heard::Text(text) => match serde_json::from_str(&text) {
                    Ok(Control::Directory { directory }) => {
                        self.accounts.directory(directory).await;
                        // Who is gone, or has another key now, has no channel either, whatever else is done about it.
                        self.end_channels(|peer, key| self.accounts.peer_key(peer) != key);
                    }
                    Ok(Control::Open { ch, peer }) => self.open(ch, PeerId { kind: peer.kind, id: peer.id }, own_key, &outgoing),
                    Ok(Control::Close { ch }) => {
                        if let Some(open) = self.channels().open.remove(&ch) {
                            open.closed.cancel();
                        }
                    }
                    Ok(Control::Other) => {}
                    Err(error) => tracing::debug!(target: TARGET, %error, "the service said something this version can't read"),
                },
                Heard::Binary(mut message) => {
                    if message.len() < 4 {
                        continue;
                    }
                    let ch = message.get_u32();
                    let incoming = self.channels().open.get(&ch).map(|open| open.incoming.clone());
                    // A channel never keeps its messages waiting for anything but the processor, so this is short.
                    if let Some(incoming) = incoming {
                        let _ = incoming.send(message).await;
                    }
                }
            }
        }
    }

    fn open(self: &Arc<Self>, ch: u32, peer: PeerId, own_key: [u8; 32], outgoing: &mpsc::Sender<Message>) {
        let (incoming, messages) = mpsc::channel(QUEUE);
        let closed = CancellationToken::new();
        let key = self.accounts.peer_key(&peer);
        {
            let mut channels = self.channels();
            if channels.open.contains_key(&ch) || channels.open.len() >= MAX_CHANNELS {
                drop(channels);
                return say_closed(Some(outgoing.clone()), ch, close::TOO_MANY_PEERS);
            }
            channels.open.insert(ch, Open { peer: peer.clone(), key, incoming, closed: closed.clone() });
        }
        let wire = Wire { incoming: messages, outgoing: outgoing.clone(), prefix: ch.to_be_bytes().to_vec() };
        let (link, outgoing) = (Arc::downgrade(self), outgoing.clone());
        let host = self.host.clone();
        tokio::spawn(async move {
            let code = host.serve(own_key, peer, wire, closed.clone()).await;
            closed.cancel();
            let Some(link) = link.upgrade() else { return };
            // Gone from the table already when the service or a removal closed it, or when the link is another one.
            let mine = {
                let mut channels = link.channels();
                let same = channels.outgoing.as_ref().is_some_and(|current| current.same_channel(&outgoing));
                same && channels.open.remove(&ch).is_some()
            };
            if let Some(code) = code.filter(|_| mine) {
                say_closed(Some(outgoing), ch, code);
            }
        });
    }

    /// The link is over, and every channel on it.
    fn drop_channels(&self) {
        let channels = std::mem::take(&mut *self.channels());
        for open in channels.open.values() {
            open.closed.cancel();
        }
    }
}

/// Tell the service that the host ended a channel, after what is already on its way.
fn say_closed(outgoing: Option<mpsc::Sender<Message>>, ch: u32, code: u16) {
    if let Some(outgoing) = outgoing {
        let message = Message::Text(json!({ "t": "close", "ch": ch, "code": code }).to_string().into());
        tokio::spawn(async move { outgoing.send(message).await });
    }
}

/// Wait `wait`, or for ever. In steps, because a timer stands still while the machine sleeps and the day does not.
pub(super) async fn wait_until(wait: Option<Duration>) {
    let Some(wait) = wait else { return std::future::pending().await };
    if wait <= Duration::from_secs(300) {
        return tokio::time::sleep(wait).await;
    }
    let until = Utc::now() + wait;
    while let Ok(left) = (until - Utc::now()).to_std() {
        tokio::time::sleep(left.min(Duration::from_secs(300))).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn waits_grow_to_five_minutes_and_are_never_all_the_same() {
        let timing = Timing::default();
        for (failures, full) in [(0, 1.0), (1, 2.0), (2, 4.0), (8, 256.0), (9, 300.0), (400, 300.0)] {
            let waits: Vec<f64> = (0..200).map(|_| timing.backoff(failures).as_secs_f64()).collect();
            assert!(waits.iter().all(|wait| (full / 2.0..=full).contains(wait)), "{failures}: {waits:?}");
            let spread = waits.iter().cloned().fold(f64::MIN, f64::max) - waits.iter().cloned().fold(f64::MAX, f64::min);
            assert!(spread > full / 4.0, "{failures}: spread over {spread}");
        }
    }

    #[test]
    fn what_the_service_says_decides_when_to_ask_again() {
        let timing = Timing::default();
        let retry = |code: u16| retry_after(&close_error(Some(code)), 0, &timing);
        assert_eq!(retry(close::REMOVED), None, "not before someone signs in");
        for code in [close::PERSON_LIMIT, close::SERVICE_LIMIT, close::RELAY_OFF] {
            let now = Utc::now();
            let next = now + retry(code).unwrap();
            let midnight = (now.date_naive() + chrono::Days::new(1)).and_hms_opt(0, 0, 0).unwrap().and_utc();
            let after = (next - midnight).num_milliseconds();
            assert!((-1000..=121_000).contains(&after), "{code}: {after} ms after 00:00 UTC");
        }
        for code in [close::REPLACED, close::BAD_MESSAGE, close::TOO_MANY_PEERS, close::HOST_REMOVED, 1013, 1006] {
            assert!(retry(code).unwrap() <= Duration::from_secs(1), "{code}");
        }
    }
}
