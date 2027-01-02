//! An open channel: streams over one pair of keys, their flow control, and when a message is sent.
//!
//! One task owns a channel ([`Engine::run`]). It decrypts what arrives and hands it to the streams, and collects what the
//! streams send into as few relay messages as the rule allows, because messages are what the service has least of. It
//! never waits for a stream or for the other side: bytes for a stream go to a queue the window bounds, and the streams
//! wait for it, not it for them.

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use bytes::{Bytes, BytesMut};
use tokio::sync::{OwnedSemaphorePermit, Semaphore, mpsc, oneshot};
use tokio::time::Instant;
use tokio_tungstenite::tungstenite::Message;
use tokio_util::sync::CancellationToken;

use super::frames::{self, Frame, Head, Kind, Malformed, Open, Reader, Reset, StreamKind};
use super::noise::Transport;
use crate::network::relay::Credit;

/// What one side may send on a stream before the other has taken it.
pub const WINDOW: i64 = 4 * 1024 * 1024;
/// How much a stream takes before it tells the sender, so credit costs few messages.
const CREDIT_STEP: usize = WINDOW as usize / 2;
pub const MAX_STREAMS: usize = 32;
/// File bodies are sent in pieces of at most this size.
pub const PIECE: usize = 256 * 1024;
/// The largest body of an HTTP stream, in either direction.
pub const MAX_BODY: u64 = 25 * 1024 * 1024;
/// A stream's queue also counts frames, so empty ones cannot fill the memory the window protects.
const MAX_QUEUED: usize = 64 * 1024;

/// Between two messages when nobody is waiting for an answer.
const CALM: Duration = Duration::from_millis(250);
/// Between two messages while the other side is active.
const LIVELY: Duration = Duration::from_millis(30);
/// How long the other side counts as active after it sent something.
const LIVELY_FOR: Duration = Duration::from_secs(1);
/// This much waiting is sent at once.
const FULL: usize = 256 * 1024;
/// Plaintext that waits for the socket before the streams do.
const BACKLOG: usize = 512 * 1024;

/// Codes of a reset.
pub mod reset {
    pub const TOO_BIG: &str = "too_big";
    pub const TOO_MANY: &str = "too_many";
    pub const CANCELLED: &str = "cancelled";
    pub const OVERRUN: &str = "overrun";
    pub const BAD_OPEN: &str = "bad_open";
    pub const REFUSED: &str = "refused";
}

/// What arrives on a stream.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Item {
    Head(Head),
    Binary(Bytes),
    Text(Bytes),
    /// The other side sends no more.
    End,
    /// The stream is over in both directions.
    Reset(Reset),
}

/// The relay messages of a channel, without their encryption: where they come from and where they go.
pub struct Wire {
    pub incoming: mpsc::Receiver<Bytes>,
    pub outgoing: mpsc::Sender<Message>,
    /// What every outgoing message starts with: the channel's number on a link, nothing on a peer's socket.
    pub prefix: Vec<u8>,
}

/// Why a channel ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ended {
    /// The socket is gone, or the channel was closed here.
    Closed,
    /// The other side sent something that does not decrypt or cannot be read.
    Malformed,
}

enum Command {
    Open {
        open: Open,
        body: Option<Bytes>,
        place: OwnedSemaphorePermit,
        reply: oneshot::Sender<Stream>,
    },
    /// Frames of a stream, in order, and the room they take until they are in a message.
    Send {
        stream: u32,
        frames: Vec<(Kind, Bytes)>,
        _room: Option<OwnedSemaphorePermit>,
    },
    Credit {
        stream: u32,
        bytes: u32,
    },
    Reset {
        stream: u32,
        reset: Reset,
    },
}

/// A channel, for whoever opens streams on it.
#[derive(Clone)]
pub struct Channel {
    commands: mpsc::UnboundedSender<Command>,
    places: Arc<Semaphore>,
    closed: CancellationToken,
}

impl Channel {
    /// Open a stream, waiting for a place under [`MAX_STREAMS`]. With `body`, of at most [`PIECE`], the request goes
    /// out whole, its end included. `None` once the channel is over.
    pub async fn open(&self, open: Open, body: Option<Bytes>) -> Option<Stream> {
        let place = tokio::select! {
            place = self.places.clone().acquire_owned() => place.ok()?,
            _ = self.closed.cancelled() => return None,
        };
        let (reply, opened) = oneshot::channel();
        self.commands.send(Command::Open { open, body, place, reply }).ok()?;
        opened.await.ok()
    }

    /// End the channel and every stream on it.
    pub fn close(&self) {
        self.closed.cancel();
    }

    pub fn is_closed(&self) -> bool {
        self.closed.is_cancelled()
    }
}

/// One stream. Dropping both halves before it is over ends it for the other side too.
pub struct Stream {
    pub tx: StreamTx,
    pub rx: StreamRx,
}

#[derive(Clone)]
pub struct StreamTx {
    shared: Arc<Shared>,
    room: Arc<Semaphore>,
    credit: Arc<Credit>,
    /// Fires when the stream is over in both directions.
    pub over: CancellationToken,
}

pub struct StreamRx {
    items: mpsc::UnboundedReceiver<Item>,
    /// Frames in `items`, as the channel counts them.
    queued: Arc<AtomicUsize>,
    taken: usize,
    shared: Arc<Shared>,
}

/// Tells the channel when nobody holds the stream any more. A stream that ended both ways is forgotten there by then.
struct Shared {
    stream: u32,
    commands: mpsc::UnboundedSender<Command>,
}

impl Drop for Shared {
    fn drop(&mut self) {
        let _ = self.commands.send(Command::Reset { stream: self.stream, reset: Reset::new(reset::CANCELLED) });
    }
}

impl StreamTx {
    /// Send frames together, waiting for the window and for room. At most one of them counts against the window, or the
    /// other side could see the later ones as too many. `false` once the stream is over.
    pub async fn send_all(&self, frames: Vec<(Kind, Bytes)>) -> bool {
        debug_assert!(frames.iter().filter(|(kind, _)| matches!(kind, Kind::Binary | Kind::Text)).count() <= 1);
        let counted: usize = frames.iter().filter(|(kind, _)| matches!(kind, Kind::Binary | Kind::Text)).map(|(_, body)| body.len()).sum();
        let size: usize = frames.iter().map(|(_, body)| body.len()).sum();
        if counted > 0 && !self.credit.take(counted, &self.over).await {
            return false;
        }
        let room = tokio::select! {
            room = self.room.clone().acquire_many_owned(size.clamp(1, BACKLOG) as u32) => room.ok(),
            _ = self.over.cancelled() => return false,
        };
        !self.over.is_cancelled() && self.shared.commands.send(Command::Send { stream: self.shared.stream, frames, _room: room }).is_ok()
    }

    pub async fn send(&self, kind: Kind, body: Bytes) -> bool {
        self.send_all(vec![(kind, body)]).await
    }

    /// Send a piece of a file's body, cut to [`PIECE`].
    pub async fn send_body(&self, mut body: Bytes) -> bool {
        while !body.is_empty() {
            if !self.send(Kind::Binary, body.split_to(body.len().min(PIECE))).await {
                return false;
            }
        }
        true
    }

    /// End the stream in both directions, and say why.
    pub fn reset(&self, reset: Reset) {
        let _ = self.shared.commands.send(Command::Reset { stream: self.shared.stream, reset });
    }
}

impl StreamRx {
    /// The next item; `None` once the channel is gone. Call [`StreamRx::taken`] when its bytes are passed on.
    pub async fn recv(&mut self) -> Option<Item> {
        let item = self.items.recv().await?;
        if matches!(item, Item::Binary(_) | Item::Text(_)) {
            self.queued.fetch_sub(1, Ordering::Relaxed);
        }
        Some(item)
    }

    /// The bytes of an item were passed on: the sender may send that many more.
    pub fn taken(&mut self, bytes: usize) {
        self.taken += bytes;
        if self.taken >= CREDIT_STEP {
            let bytes = self.taken.min(u32::MAX as usize);
            self.taken -= bytes;
            let _ = self.shared.commands.send(Command::Credit { stream: self.shared.stream, bytes: bytes as u32 });
        }
    }
}

/// What the channel's task knows about one stream.
struct Entry {
    kind: StreamKind,
    items: mpsc::UnboundedSender<Item>,
    credit: Arc<Credit>,
    over: CancellationToken,
    /// What the other side may still send.
    window: i64,
    queued: Arc<AtomicUsize>,
    /// Bytes of an HTTP stream's body so far: sent, and received.
    sent: u64,
    received: u64,
    sent_end: bool,
    received_end: bool,
    _place: Option<OwnedSemaphorePermit>,
}

impl Entry {
    fn over_limit(&self, total: u64, most: u64) -> bool {
        self.kind == StreamKind::Http && total > most
    }
}

/// The task of a channel.
pub struct Engine {
    transport: Transport,
    wire: Wire,
    commands: mpsc::UnboundedReceiver<Command>,
    /// For the streams made here.
    sender: mpsc::UnboundedSender<Command>,
    room: Arc<Semaphore>,
    closed: CancellationToken,
    streams: HashMap<u32, Entry>,
    /// The host's end: where streams the peer opens go. `None` on the peer, which takes none.
    accept: Option<mpsc::UnboundedSender<(Open, Stream)>>,
    /// The last id used: by the peer for its next stream, by the host to check that ids rise.
    last_id: Option<u32>,
    reader: Reader,
    plain: BytesMut,
    sent_at: Option<Instant>,
    heard_at: Option<Instant>,
    /// [`MAX_BODY`], except in a test that would have to encrypt that much.
    max_body: u64,
}

/// The peer's end of a channel: it opens the streams.
pub fn peer(transport: Transport, wire: Wire, closed: CancellationToken) -> (Channel, Engine) {
    engine(transport, wire, closed, None)
}

/// The host's end: the streams the peer opens, and the channel's task. Nothing comes out before the peer's first record
/// decrypted, which is what shows that message 1 was not a repeated one.
pub fn host(transport: Transport, wire: Wire, closed: CancellationToken) -> (mpsc::UnboundedReceiver<(Open, Stream)>, Engine) {
    let (accept, accepted) = mpsc::unbounded_channel();
    (accepted, engine(transport, wire, closed, Some(accept)).1)
}

fn engine(
    transport: Transport,
    wire: Wire,
    closed: CancellationToken,
    accept: Option<mpsc::UnboundedSender<(Open, Stream)>>,
) -> (Channel, Engine) {
    let (sender, commands) = mpsc::unbounded_channel();
    let channel = Channel { commands: sender.clone(), places: Arc::new(Semaphore::new(MAX_STREAMS)), closed: closed.clone() };
    let engine = Engine {
        transport,
        wire,
        commands,
        sender,
        room: Arc::new(Semaphore::new(BACKLOG)),
        closed,
        streams: HashMap::new(),
        accept,
        last_id: None,
        reader: Reader::default(),
        plain: BytesMut::new(),
        sent_at: None,
        heard_at: None,
        max_body: MAX_BODY,
    };
    (channel, engine)
}

impl Engine {
    /// Serve the channel until it is closed, its socket goes, or the other side breaks the rules.
    pub async fn run(mut self) -> Ended {
        let ended = self.serve().await.err().unwrap_or(Ended::Closed);
        self.closed.cancel();
        for entry in self.streams.values() {
            entry.over.cancel();
        }
        ended
    }

    async fn serve(&mut self) -> Result<(), Ended> {
        let (outgoing, closed) = (self.wire.outgoing.clone(), self.closed.clone());
        loop {
            let due = self.due();
            tokio::select! {
                biased;
                _ = closed.cancelled() => return Ok(()),
                message = self.wire.incoming.recv() => match message {
                    Some(message) => self.receive(&message).map_err(|Malformed| Ended::Malformed)?,
                    None => return Ok(()),
                },
                // First everything that waits already, so that what belongs together leaves together.
                Some(command) = self.commands.recv(), if self.plain.len() < BACKLOG => self.obey(command),
                room = outgoing.reserve(), if due.is_some_and(|due| due <= Instant::now()) => {
                    let Ok(room) = room else { return Ok(()) };
                    let mut message = self.wire.prefix.clone();
                    frames::seal(&mut self.transport, &mut self.plain, &mut message).map_err(|_| Ended::Malformed)?;
                    self.sent_at = Some(Instant::now());
                    room.send(Message::Binary(message.into()));
                }
                _ = tokio::time::sleep_until(due.unwrap_or_else(Instant::now)), if due.is_some_and(|due| due > Instant::now()) => {}
            }
        }
    }

    /// When the waiting plaintext is sent: the sending rule of the contract. `None` when nothing waits.
    fn due(&self) -> Option<Instant> {
        if self.plain.is_empty() {
            return None;
        }
        let Some(sent) = self.sent_at.filter(|_| self.plain.len() < FULL) else { return Some(Instant::now()) };
        let soon = sent + LIVELY;
        let lively = self.heard_at.is_some_and(|heard| soon < heard + LIVELY_FOR);
        Some(if lively { soon } else { sent + CALM })
    }

    fn stream(&mut self, id: u32, kind: StreamKind, place: Option<OwnedSemaphorePermit>) -> Stream {
        let (items, received) = mpsc::unbounded_channel();
        let queued = Arc::new(AtomicUsize::new(0));
        let (credit, over) = (Arc::new(Credit::new(WINDOW)), CancellationToken::new());
        let entry = Entry {
            kind,
            items,
            credit: credit.clone(),
            over: over.clone(),
            window: WINDOW,
            queued: queued.clone(),
            sent: 0,
            received: 0,
            sent_end: false,
            received_end: false,
            _place: place,
        };
        self.streams.insert(id, entry);
        let shared = Arc::new(Shared { stream: id, commands: self.sender.clone() });
        Stream {
            tx: StreamTx { shared: shared.clone(), room: self.room.clone(), credit, over },
            rx: StreamRx { items: received, queued, taken: 0, shared },
        }
    }

    fn write_json(&mut self, kind: Kind, stream: u32, body: &impl serde::Serialize) {
        let body = serde_json::to_vec(body).unwrap_or_default();
        frames::encode(kind, stream, &body, &mut self.plain);
    }

    /// Forget a stream that is over both ways.
    fn finish(&mut self, id: u32) {
        if self.streams.get(&id).is_some_and(|entry| entry.sent_end && entry.received_end)
            && let Some(entry) = self.streams.remove(&id)
        {
            entry.over.cancel();
        }
    }

    /// End a stream in both directions, here and on the other side.
    fn reset(&mut self, id: u32, reset: Reset) {
        if let Some(entry) = self.streams.remove(&id) {
            self.write_json(Kind::Reset, id, &reset);
            let _ = entry.items.send(Item::Reset(reset));
            entry.over.cancel();
        }
    }

    /// What a stream of this side asked for.
    fn obey(&mut self, command: Command) {
        match command {
            Command::Open { open, body, place, reply } => {
                let Some(id) = self.last_id.map_or(Some(1), |last| last.checked_add(2)) else { return self.closed.cancel() };
                self.last_id = Some(id);
                self.write_json(Kind::Open, id, &open);
                let stream = self.stream(id, open.kind, Some(place));
                if let Some(body) = body {
                    stream.tx.credit.add(-(body.len() as i64));
                    let mut frames = vec![(Kind::Binary, body), (Kind::End, Bytes::new())];
                    frames.retain(|(kind, body)| *kind == Kind::End || !body.is_empty());
                    self.write(id, frames);
                }
                let _ = reply.send(stream);
            }
            Command::Send { stream, frames, _room } => self.write(stream, frames),
            Command::Credit { stream, bytes } => {
                if let Some(entry) = self.streams.get_mut(&stream).filter(|entry| !entry.received_end) {
                    entry.window += i64::from(bytes);
                    frames::encode(Kind::Credit, stream, &bytes.to_be_bytes(), &mut self.plain);
                }
            }
            Command::Reset { stream, reset } => self.reset(stream, reset),
        }
    }

    fn write(&mut self, id: u32, frames: Vec<(Kind, Bytes)>) {
        for (kind, body) in frames {
            let Some(entry) = self.streams.get_mut(&id).filter(|entry| !entry.sent_end) else { return };
            match kind {
                Kind::Binary | Kind::Text => {
                    entry.sent += body.len() as u64;
                    if entry.over_limit(entry.sent, self.max_body) {
                        return self.reset(id, Reset::new(reset::TOO_BIG));
                    }
                }
                Kind::End => entry.sent_end = true,
                _ => {}
            }
            frames::encode(kind, id, &body, &mut self.plain);
        }
        self.finish(id);
    }

    fn receive(&mut self, message: &[u8]) -> Result<(), Malformed> {
        self.reader.open(&mut self.transport, message)?;
        // Credit alone is no activity: nobody waits for an answer to it, and a download would otherwise hurry itself.
        let (mut credits, mut others) = (0, 0);
        while let Some(frame) = self.reader.next()? {
            *(if frame.kind == Kind::Credit { &mut credits } else { &mut others }) += 1;
            self.take(frame)?;
        }
        if others > 0 || credits == 0 {
            self.heard_at = Some(Instant::now());
        }
        Ok(())
    }

    /// One frame from the other side. Frames of a stream that is over are late, not wrong.
    fn take(&mut self, frame: Frame) -> Result<(), Malformed> {
        let Frame { kind, stream: id, body } = frame;
        if kind == Kind::Open {
            return self.accept(id, &body);
        }
        let Some(entry) = self.streams.get_mut(&id) else { return Ok(()) };
        match kind {
            Kind::Open => {}
            Kind::Credit => {
                let bytes: [u8; 4] = body.as_ref().try_into().map_err(|_| Malformed)?;
                entry.credit.add(i64::from(u32::from_be_bytes(bytes)));
            }
            Kind::Reset => {
                let reset = serde_json::from_slice(&body).map_err(|_| Malformed)?;
                if let Some(entry) = self.streams.remove(&id) {
                    let _ = entry.items.send(Item::Reset(reset));
                    entry.over.cancel();
                }
            }
            _ if entry.received_end => return Err(Malformed),
            Kind::Head => {
                // Only the host answers.
                if self.accept.is_some() {
                    return Err(Malformed);
                }
                let _ = entry.items.send(Item::Head(serde_json::from_slice(&body).map_err(|_| Malformed)?));
            }
            Kind::End => {
                entry.received_end = true;
                let _ = entry.items.send(Item::End);
                self.finish(id);
            }
            Kind::Binary | Kind::Text => {
                if entry.window <= 0 || entry.queued.fetch_add(1, Ordering::Relaxed) >= MAX_QUEUED {
                    self.reset(id, Reset::new(reset::OVERRUN));
                    return Ok(());
                }
                entry.window -= body.len() as i64;
                entry.received += body.len() as u64;
                if entry.over_limit(entry.received, self.max_body) {
                    self.reset(id, Reset::new(reset::TOO_BIG));
                    return Ok(());
                }
                let _ = entry.items.send(if kind == Kind::Text { Item::Text(body) } else { Item::Binary(body) });
            }
        }
        Ok(())
    }

    fn accept(&mut self, id: u32, body: &[u8]) -> Result<(), Malformed> {
        let Some(accept) = self.accept.clone() else { return Err(Malformed) };
        if id.is_multiple_of(2) || self.last_id.is_some_and(|last| id <= last) {
            return Err(Malformed);
        }
        self.last_id = Some(id);
        if self.streams.len() >= MAX_STREAMS {
            self.write_json(Kind::Reset, id, &Reset::new(reset::TOO_MANY));
            return Ok(());
        }
        let Ok(open) = serde_json::from_slice::<Open>(body) else {
            self.write_json(Kind::Reset, id, &Reset::new(reset::BAD_OPEN));
            return Ok(());
        };
        let stream = self.stream(id, open.kind, None);
        let _ = accept.send((open, stream));
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use super::super::noise::{Initiator, Responder, prologue, public_key};
    use super::*;

    fn keys() -> (Transport, Transport) {
        let (host, named) = ([7; 32], prologue("host", "phone"));
        let (start, one) = Initiator::start(&[9; 32], &public_key(&host), &named, b"{}").unwrap();
        let (two, at_host) = Responder::read(&host, &named, &one).unwrap().answer(b"{}").unwrap();
        (start.finish(&two).ok().unwrap().1, at_host)
    }

    /// When each message crossed, and its size.
    type Crossed = Arc<Mutex<Vec<(Instant, usize)>>>;

    fn cross(mut from: mpsc::Receiver<Message>, to: mpsc::Sender<Bytes>) -> Crossed {
        let crossed = Crossed::default();
        let seen = crossed.clone();
        tokio::spawn(async move {
            while let Some(Message::Binary(bytes)) = from.recv().await {
                seen.lock().unwrap().push((Instant::now(), bytes.len()));
                if to.send(bytes).await.is_err() {
                    break;
                }
            }
        });
        crossed
    }

    struct Pair {
        channel: Channel,
        opened: mpsc::UnboundedReceiver<(Open, Stream)>,
        to_host: Crossed,
        to_peer: Crossed,
        host_ended: tokio::task::JoinHandle<Ended>,
    }

    fn pair() -> Pair {
        pair_with(MAX_BODY)
    }

    /// Both ends of a channel, joined directly.
    fn pair_with(max_body: u64) -> Pair {
        let (at_peer, at_host) = keys();
        let wire = || {
            let (to_it, incoming) = mpsc::channel(4);
            let (outgoing, from_it) = mpsc::channel(4);
            (Wire { incoming, outgoing, prefix: Vec::new() }, to_it, from_it)
        };
        let (peer_wire, to_peer, from_peer) = wire();
        let (host_wire, to_host, from_host) = wire();
        let (channel, mut peer) = super::peer(at_peer, peer_wire, CancellationToken::new());
        let (opened, mut host) = super::host(at_host, host_wire, CancellationToken::new());
        (peer.max_body, host.max_body) = (max_body, max_body);
        tokio::spawn(peer.run());
        let host_ended = tokio::spawn(host.run());
        Pair { channel, opened, to_host: cross(from_peer, to_host), to_peer: cross(from_host, to_peer), host_ended }
    }

    fn open(kind: StreamKind) -> Open {
        Open { kind, method: None, path: "/ws".into(), headers: vec![] }
    }

    async fn stream(pair: &mut Pair, kind: StreamKind) -> (Stream, Stream) {
        let here = pair.channel.open(open(kind), None).await.unwrap();
        (here, pair.opened.recv().await.unwrap().1)
    }

    fn since(start: Instant, crossed: &Crossed) -> Vec<u128> {
        crossed.lock().unwrap().iter().filter(|(at, _)| *at >= start).map(|(at, _)| (*at - start).as_millis()).collect()
    }

    /// Takes everything that arrives, as an app does.
    fn take_all(mut rx: StreamRx) -> tokio::task::JoinHandle<(usize, Option<Reset>)> {
        tokio::spawn(async move {
            let mut total = 0;
            while let Some(item) = rx.recv().await {
                match item {
                    Item::Binary(bytes) | Item::Text(bytes) => {
                        total += bytes.len();
                        rx.taken(bytes.len());
                    }
                    Item::Reset(reset) => return (total, Some(reset)),
                    Item::End => return (total, None),
                    Item::Head(_) => {}
                }
            }
            (total, None)
        })
    }

    #[tokio::test(start_paused = true)]
    async fn a_streamed_reply_costs_four_messages_a_second() {
        let mut pair = pair();
        let (here, there) = stream(&mut pair, StreamKind::Ws).await;
        take_all(here.rx);
        tokio::time::sleep(Duration::from_secs(5)).await;
        let start = Instant::now();
        // A token every 20 ms, for ten seconds.
        for _ in 0..500 {
            assert!(there.tx.send(Kind::Text, Bytes::from(vec![b'x'; 300])).await);
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let sent = since(start, &pair.to_peer);
        assert_eq!(sent[0], 0, "the first words don't wait");
        assert!((40..=41).contains(&sent.len()), "{} messages in ten seconds", sent.len());
        assert!(sent.windows(2).all(|pair| pair[1] - pair[0] >= 250), "{sent:?}");
        assert!(since(start, &pair.to_host).is_empty(), "and reading it costs none");
    }

    #[tokio::test(start_paused = true)]
    async fn typing_is_answered_at_once_while_a_reply_streams_and_calm_returns() {
        let mut pair = pair();
        let (here, mut there) = stream(&mut pair, StreamKind::Ws).await;
        take_all(here.rx);
        let replies = there.tx.clone();
        tokio::spawn(async move {
            while replies.send(Kind::Text, Bytes::from_static(b"word")).await {
                tokio::time::sleep(Duration::from_millis(10)).await
            }
        });
        tokio::time::sleep(Duration::from_millis(5100)).await;
        let start = Instant::now();
        assert!(here.tx.send(Kind::Text, Bytes::from_static(b"k")).await);
        assert_eq!(there.rx.recv().await, Some(Item::Text(Bytes::from_static(b"k"))));
        assert_eq!(start.elapsed(), Duration::ZERO, "a key that follows a pause leaves at once");
        tokio::time::sleep(Duration::from_secs(4)).await;
        let sent = since(start, &pair.to_peer);
        assert!(sent[0] <= 30, "the answer is there after {} ms", sent[0]);
        let (lively, calm): (Vec<u128>, Vec<u128>) = sent.iter().partition(|at| **at < 1000);
        assert!((25..=34).contains(&lively.len()), "{} messages in the second after the key", lively.len());
        assert!((11..=13).contains(&calm.len()), "{} messages in the three after it", calm.len());
    }

    #[tokio::test(start_paused = true)]
    async fn much_at_once_does_not_wait() {
        let mut pair = pair();
        let (here, there) = stream(&mut pair, StreamKind::Ws).await;
        let taking = take_all(here.rx);
        tokio::time::sleep(Duration::from_secs(5)).await;
        let start = Instant::now();
        for _ in 0..12 {
            assert!(there.tx.send(Kind::Binary, Bytes::from(vec![1; FULL])).await);
        }
        assert!(there.tx.send(Kind::End, Bytes::new()).await);
        assert_eq!(taking.await.unwrap(), (12 * FULL, None));
        assert!(start.elapsed() <= CALM, "{:?}", start.elapsed());
        let messages = pair.to_peer.lock().unwrap().clone();
        assert!(messages.len() <= 14, "{} messages for 3 MiB", messages.len());
        assert!(messages.iter().all(|(_, size)| *size <= frames::MAX_MESSAGE));
    }

    #[tokio::test(start_paused = true)]
    async fn a_sender_waits_for_the_window_and_credit_is_rare() {
        let mut pair = pair();
        let (mut here, there) = stream(&mut pair, StreamKind::Ws).await;
        let tx = there.tx.clone();
        let sending = tokio::spawn(async move {
            let mut sent = 0;
            while sent < 32 && tx.send(Kind::Binary, Bytes::from(vec![1; PIECE])).await {
                sent += 1;
            }
            sent
        });
        tokio::time::sleep(Duration::from_secs(10)).await;
        assert!(!sending.is_finished(), "nobody took anything yet");
        let crossed: usize = pair.to_peer.lock().unwrap().iter().map(|(_, size)| size).sum();
        assert!(crossed < WINDOW as usize + PIECE, "{crossed} bytes crossed");
        let before = pair.to_host.lock().unwrap().len();
        let mut taken = 0;
        while taken < 32 * PIECE {
            let Some(Item::Binary(bytes)) = here.rx.recv().await else { panic!("the stream ended") };
            taken += bytes.len();
            here.rx.taken(bytes.len());
        }
        assert_eq!(sending.await.unwrap(), 32);
        let credits = pair.to_host.lock().unwrap().len() - before;
        assert!(credits <= 4, "{credits} messages of credit for 8 MiB");
    }

    #[tokio::test(start_paused = true)]
    async fn a_message_larger_than_the_window_passes_whole() {
        let mut pair = pair();
        let (mut here, there) = stream(&mut pair, StreamKind::Ws).await;
        let large = Bytes::from(vec![3; WINDOW as usize * 2 + 5]);
        assert!(there.tx.send(Kind::Text, large.clone()).await);
        assert_eq!(here.rx.recv().await, Some(Item::Text(large.clone())));
        let tx = there.tx.clone();
        let next = tokio::spawn(async move { tx.send(Kind::Text, Bytes::from_static(b"next")).await });
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert!(!next.is_finished(), "and is paid back before the next");
        here.rx.taken(large.len());
        assert!(next.await.unwrap());
        assert_eq!(here.rx.recv().await, Some(Item::Text(Bytes::from_static(b"next"))));
    }

    #[tokio::test(start_paused = true)]
    async fn a_file_ends_at_its_limit_in_either_direction_and_a_socket_has_none() {
        assert_eq!(MAX_BODY, 25 * 1024 * 1024);
        let most = 4 * PIECE;
        let mut pair = pair_with(most as u64);
        let over = most / PIECE + 1;
        let fill = |tx: StreamTx| async move {
            let mut sent = 0;
            while sent < over && tx.send(Kind::Binary, Bytes::from(vec![1; PIECE])).await {
                sent += 1;
            }
            sent
        };
        for up in [true, false] {
            let (here, there) = stream(&mut pair, StreamKind::Http).await;
            let (from, to) = if up { (here, there) } else { (there, here) };
            let taking = take_all(to.rx);
            fill(from.tx.clone()).await;
            let (total, reset) = taking.await.unwrap();
            assert_eq!(reset, Some(Reset::new(reset::TOO_BIG)), "up: {up}");
            assert_eq!(total, most, "exactly the limit is allowed");
        }
        let (here, there) = stream(&mut pair, StreamKind::Ws).await;
        let taking = take_all(here.rx);
        assert_eq!(fill(there.tx.clone()).await, over);
        there.tx.send(Kind::End, Bytes::new()).await;
        assert_eq!(taking.await.unwrap(), (over * PIECE, None));
    }

    #[tokio::test(start_paused = true)]
    async fn a_stream_over_the_most_waits_for_a_place_and_a_dropped_one_ends_for_both() {
        let mut pair = pair();
        let mut held = Vec::new();
        for _ in 0..MAX_STREAMS {
            held.push(stream(&mut pair, StreamKind::Ws).await);
        }
        let channel = pair.channel.clone();
        let waiting = tokio::spawn(async move { channel.open(open(StreamKind::Ws), None).await.is_some() });
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert!(!waiting.is_finished());
        let (here, mut there) = held.pop().unwrap();
        drop(here);
        assert_eq!(there.rx.recv().await, Some(Item::Reset(Reset::new(reset::CANCELLED))));
        assert!(!there.tx.send(Kind::Text, Bytes::from_static(b"late")).await);
        assert!(waiting.await.unwrap());
    }

    /// Frames written by hand: what a broken or hostile peer could send.
    async fn hand_written(write: impl FnOnce(&mut BytesMut)) -> (Ended, usize) {
        let (mut at_peer, at_host) = keys();
        let (to_host, incoming) = mpsc::channel(64);
        let (outgoing, _from_host) = mpsc::channel(64);
        let (mut opened, host) = super::host(at_host, Wire { incoming, outgoing, prefix: vec![] }, CancellationToken::new());
        let mut plain = BytesMut::new();
        write(&mut plain);
        while !plain.is_empty() {
            let mut message = Vec::new();
            frames::seal(&mut at_peer, &mut plain, &mut message).unwrap();
            to_host.send(message.into()).await.unwrap();
        }
        drop(to_host);
        let ended = host.run().await;
        let mut streams = 0;
        while let Ok(_stream) = opened.try_recv() {
            streams += 1;
        }
        (ended, streams)
    }

    #[tokio::test(start_paused = true)]
    async fn a_peer_that_breaks_the_rules_loses_the_channel() {
        let body = serde_json::to_vec(&open(StreamKind::Ws)).unwrap();
        let opens = |ids: &'static [u32]| {
            let body = body.clone();
            move |out: &mut BytesMut| ids.iter().for_each(|id| frames::encode(Kind::Open, *id, &body, out))
        };
        assert_eq!(hand_written(opens(&[1, 3, 9])).await, (Ended::Closed, 3));
        assert_eq!(hand_written(opens(&[2])).await, (Ended::Malformed, 0), "the host's ids");
        assert_eq!(hand_written(opens(&[3, 1])).await, (Ended::Malformed, 1), "falling ids");
        assert_eq!(hand_written(opens(&[3, 3])).await, (Ended::Malformed, 1), "an id twice");
        let after_open = |kind: Kind, body: &'static [u8]| {
            let first = opens(&[1]);
            move |out: &mut BytesMut| {
                first(out);
                frames::encode(Kind::End, 1, b"", out);
                frames::encode(kind, 1, body, out);
            }
        };
        assert_eq!(hand_written(after_open(Kind::Text, b"more")).await.0, Ended::Malformed, "after its end");
        assert_eq!(hand_written(after_open(Kind::Head, b"{\"status\":200}")).await.0, Ended::Malformed, "only the host answers");
        // Data past the window ends the stream, not the channel.
        let flood = opens(&[1]);
        let flood = hand_written(move |out| {
            flood(out);
            for _ in 0..18 {
                frames::encode(Kind::Binary, 1, &[0; PIECE], out);
            }
        });
        assert_eq!(flood.await, (Ended::Closed, 1));
    }

    #[tokio::test(start_paused = true)]
    async fn a_channel_that_ends_ends_its_streams() {
        let mut pair = pair();
        let (mut here, mut there) = stream(&mut pair, StreamKind::Ws).await;
        pair.channel.close();
        assert_eq!(here.rx.recv().await, None);
        assert!(!here.tx.send(Kind::Text, Bytes::from_static(b"late")).await);
        assert_eq!(there.rx.recv().await, None);
        assert_eq!(pair.host_ended.await.unwrap(), Ended::Closed);
        assert!(pair.channel.open(open(StreamKind::Ws), None).await.is_none());
    }
}
