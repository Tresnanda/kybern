//! A stand-in for the service that follows "Relay socket" of the contract, an account kept in memory, and a phone.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use bytes::Bytes;
use futures::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::sync::{mpsc, watch};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_util::sync::CancellationToken;

use super::channel::{self, Channel, Ended, Item, Wire};
use super::frames::{Open, Reset, StreamKind};
use super::host::{Hello, Welcome};
use super::noise::{Initiator, Transport, prologue, public_key};
use super::{Accounts, Admission, ConnectError, HostKey, LinkState, PeerId, PeerKind, SessionToken, Ticket, close};

/// Long enough for a busy machine; nothing waits for it unless a test fails.
pub const WAIT: Duration = Duration::from_secs(30);

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

pub fn unhex(text: &str) -> Vec<u8> {
    (0..text.len()).step_by(2).map(|at| u8::from_str_radix(&text[at..at + 2], 16).unwrap()).collect()
}

pub fn device(id: &str) -> PeerId {
    PeerId { kind: PeerKind::Device, id: id.into() }
}

pub fn machine(id: &str) -> PeerId {
    PeerId { kind: PeerKind::Machine, id: id.into() }
}

pub async fn soon<T>(what: &str, future: impl Future<Output = T>) -> T {
    tokio::time::timeout(WAIT, future).await.unwrap_or_else(|_| panic!("timed out waiting for: {what}"))
}

// ---- the service ----

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Toward {
    Host,
    Peer,
}

type Socket = mpsc::UnboundedSender<Message>;
type Alter = Box<dyn FnMut(Toward, &mut Vec<u8>) + Send>;

#[derive(Default)]
pub struct Room {
    link: Option<Socket>,
    last_ch: u32,
    pub peers: HashMap<u32, (PeerId, Socket)>,
}

#[derive(Default)]
pub struct Rooms {
    pub rooms: HashMap<String, Room>,
    /// Every binary message that was forwarded, without the channel number.
    pub forwarded: Vec<(Toward, Vec<u8>)>,
    /// Sockets peers opened, and the links of hosts.
    pub dialed: usize,
    pub linked: usize,
    /// Changes a message on its way.
    pub alter: Option<Alter>,
}

#[derive(Clone)]
pub struct Service {
    pub url: String,
    rooms: Arc<Mutex<Rooms>>,
    changed: Arc<watch::Sender<()>>,
}

fn close_frame(code: u16) -> Message {
    Message::Close(Some(CloseFrame { code: code.into(), reason: "".into() }))
}

fn text(value: Value) -> Message {
    Message::Text(value.to_string().into())
}

impl Room {
    fn announce(&mut self, peer: &PeerId, socket: &Socket) -> u32 {
        self.last_ch += 1;
        if let Some(link) = &self.link {
            let _ = link.send(text(json!({ "t": "open", "ch": self.last_ch, "peer": { "kind": peer.kind, "id": peer.id } })));
            let _ = socket.send(text(json!({ "t": "ready" })));
        } else {
            let _ = socket.send(text(json!({ "t": "waiting" })));
        }
        self.last_ch
    }
}

impl Service {
    pub async fn start() -> Self {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/v1/relay", listener.local_addr().unwrap());
        let service = Self { url, rooms: Default::default(), changed: Arc::new(watch::channel(()).0) };
        let accepting = service.clone();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                tokio::spawn(accepting.clone().socket(stream));
            }
        });
        service
    }

    pub fn rooms(&self) -> MutexGuard<'_, Rooms> {
        self.rooms.lock().unwrap()
    }

    /// Wait until the rooms look as `condition` says.
    pub async fn until(&self, what: &str, condition: impl Fn(&Rooms) -> bool) {
        let mut changed = self.changed.subscribe();
        soon(what, async {
            while !condition(&self.rooms()) {
                changed.changed().await.unwrap();
            }
        })
        .await;
    }

    fn change<T>(&self, change: impl FnOnce(&mut Rooms) -> T) -> T {
        let result = change(&mut self.rooms());
        self.changed.send_replace(());
        result
    }

    /// Wait for the host's link. A daemon is online a moment before this stand-in noted it.
    pub async fn linked(&self, host: &str) {
        self.until("the host's link", |rooms| rooms.rooms.get(host).is_some_and(|room| room.link.is_some())).await;
    }

    /// Cut the host's link, as a lost network does, or end it with a code.
    pub async fn cut_link(&self, host: &str, code: Option<u16>) {
        self.linked(host).await;
        self.change(|rooms| {
            if let Some(link) = rooms.rooms.get_mut(host).and_then(|room| room.link.take()) {
                let _ = link.send(close_frame(code.unwrap_or(1011)));
            }
            let room = rooms.rooms.get_mut(host).unwrap();
            for (_, socket) in room.peers.values() {
                let _ = socket.send(text(json!({ "t": "waiting" })));
            }
        });
    }

    pub fn tell_host(&self, host: &str, said: Value) {
        let _ = self.rooms().rooms[host].link.as_ref().unwrap().send(text(said));
    }

    /// Messages forwarded so far.
    pub fn count(&self, toward: Toward) -> usize {
        self.rooms().forwarded.iter().filter(|(to, _)| *to == toward).count()
    }

    /// Whether `secret` was ever there to be read.
    pub fn saw(&self, secret: &[u8]) -> bool {
        self.rooms().forwarded.iter().any(|(_, message)| message.windows(secret.len()).any(|part| part == secret))
    }

    /// The ticket of a test names the room and who comes: nothing here checks it.
    async fn socket(self, stream: tokio::net::TcpStream) {
        let mut ticket = String::new();
        #[allow(clippy::result_large_err)]
        let accept = |request: &Request, mut response: Response| {
            let offered = request.headers()["sec-websocket-protocol"].to_str().unwrap();
            let (protocol, rest) = offered.split_once(", ticket.").unwrap();
            ticket = rest.to_string();
            response.headers_mut().insert("sec-websocket-protocol", protocol.parse().unwrap());
            Ok(response)
        };
        let Ok(socket) = tokio_tungstenite::accept_hdr_async(stream, accept).await else { return };
        let (mut sink, mut source) = socket.split();
        let (tx, mut rx) = mpsc::unbounded_channel::<Message>();
        tokio::spawn(async move {
            while let Some(message) = rx.recv().await {
                let over = message.is_close();
                if sink.send(message).await.is_err() || over {
                    break;
                }
            }
        });
        let parts: Vec<&str> = ticket.split('~').collect();
        match parts[..] {
            ["link", host] => {
                self.change(|rooms| {
                    rooms.linked += 1;
                    let room = rooms.rooms.entry(host.into()).or_default();
                    if let Some(old) = room.link.replace(tx.clone()) {
                        let _ = old.send(close_frame(close::REPLACED));
                    }
                    for (_, (peer, socket)) in std::mem::take(&mut room.peers) {
                        let ch = room.announce(&peer, &socket);
                        room.peers.insert(ch, (peer, socket));
                    }
                });
                while let Some(Ok(message)) = source.next().await {
                    self.host_said(host, message);
                }
                self.change(|rooms| {
                    let room = rooms.rooms.get_mut(host).unwrap();
                    if room.link.as_ref().is_some_and(|link| link.same_channel(&tx)) {
                        room.link = None;
                        for (_, socket) in room.peers.values() {
                            let _ = socket.send(text(json!({ "t": "waiting" })));
                        }
                    }
                });
            }
            ["peer", host, kind, id] => {
                let kind = if kind == "device" { PeerKind::Device } else { PeerKind::Machine };
                let peer = PeerId { kind, id: id.into() };
                self.change(|rooms| {
                    rooms.dialed += 1;
                    let room = rooms.rooms.entry(host.into()).or_default();
                    let ch = room.announce(&peer, &tx);
                    room.peers.insert(ch, (peer, tx.clone()));
                });
                while let Some(Ok(message)) = source.next().await {
                    if let Message::Binary(bytes) = message {
                        self.peer_said(host, &tx, bytes);
                    }
                }
                self.change(|rooms| {
                    let room = rooms.rooms.get_mut(host).unwrap();
                    let gone: Vec<u32> = room.peers.iter().filter(|(_, (_, socket))| socket.same_channel(&tx)).map(|(ch, _)| *ch).collect();
                    for ch in gone {
                        room.peers.remove(&ch);
                        if let Some(link) = &room.link {
                            let _ = link.send(text(json!({ "t": "close", "ch": ch })));
                        }
                    }
                });
            }
            _ => panic!("no such ticket: {ticket}"),
        }
    }

    fn host_said(&self, host: &str, message: Message) {
        self.change(|rooms| match message {
            Message::Binary(bytes) => {
                let ch = u32::from_be_bytes(bytes[..4].try_into().unwrap());
                let mut bytes = bytes[4..].to_vec();
                if let Some(alter) = &mut rooms.alter {
                    alter(Toward::Peer, &mut bytes);
                }
                rooms.forwarded.push((Toward::Peer, bytes.clone()));
                if let Some((_, socket)) = rooms.rooms[host].peers.get(&ch) {
                    let _ = socket.send(Message::Binary(bytes.into()));
                }
            }
            Message::Text(said) => {
                let said: Value = serde_json::from_str(&said).unwrap();
                assert_eq!(said["t"], "close", "{said}");
                let ch = said["ch"].as_u64().unwrap() as u32;
                if let Some((_, socket)) = rooms.rooms.get_mut(host).unwrap().peers.remove(&ch) {
                    let _ = socket.send(close_frame(said["code"].as_u64().unwrap() as u16));
                }
            }
            _ => {}
        });
    }

    fn peer_said(&self, host: &str, socket: &Socket, bytes: Bytes) {
        self.change(|rooms| {
            let mut bytes = bytes.to_vec();
            if let Some(alter) = &mut rooms.alter {
                alter(Toward::Host, &mut bytes);
            }
            rooms.forwarded.push((Toward::Host, bytes.clone()));
            let room = &rooms.rooms[host];
            let ch = room.peers.iter().find(|(_, (_, peer))| peer.same_channel(socket)).map(|(ch, _)| *ch);
            if let (Some(ch), Some(link)) = (ch, &room.link) {
                let _ = link.send(Message::Binary([ch.to_be_bytes().as_slice(), &bytes].concat().into()));
            }
        });
    }
}

// ---- the account ----

/// One machine's account, in memory.
pub struct Account {
    id: String,
    key: [u8; 32],
    service: String,
    store: kybern_store::Store,
    pub signed_in: AtomicBool,
    keys: watch::Sender<HashMap<PeerId, [u8; 32]>>,
    /// Someone has to allow a peer that brings no secret.
    pub asks: AtomicBool,
    pub secret: Mutex<Option<String>>,
    decided: watch::Sender<HashMap<PeerId, bool>>,
    /// Who asked to be let in: the peer, its label, and the secret it brought.
    pub asked: Mutex<Vec<(PeerId, String, Option<String>)>>,
    pub link: watch::Sender<LinkState>,
    pub tickets: AtomicUsize,
    /// What the ticket call answers instead of a ticket.
    pub refuses: Mutex<Option<&'static str>>,
    /// The real service, in the test against it: tickets come from there.
    pub member: std::sync::OnceLock<super::service_tests::Member>,
}

impl Account {
    pub fn new(id: &str, seed: u8, service: &Service, store: &kybern_store::Store) -> Arc<Self> {
        Arc::new(Self {
            id: id.into(),
            key: [seed; 32],
            service: service.url.clone(),
            store: store.clone(),
            signed_in: AtomicBool::new(true),
            keys: watch::channel(HashMap::new()).0,
            asks: Default::default(),
            secret: Default::default(),
            decided: watch::channel(HashMap::new()).0,
            asked: Default::default(),
            link: watch::channel(LinkState::Off).0,
            tickets: Default::default(),
            refuses: Default::default(),
            member: Default::default(),
        })
    }

    pub fn public(&self) -> [u8; 32] {
        public_key(&self.key)
    }

    pub fn knows(&self, peer: PeerId, key: [u8; 32]) {
        self.keys.send_modify(|keys| {
            keys.insert(peer, key);
        });
    }

    /// Wait until a directory without `peer` came.
    pub async fn forgets(&self, peer: &PeerId) {
        soon("the directory without it", self.keys.subscribe().wait_for(|keys| !keys.contains_key(peer))).await.unwrap();
    }

    pub async fn state(&self, what: &str, state: LinkState) {
        soon(what, self.link.subscribe().wait_for(|now| *now == state)).await.unwrap();
    }

    /// Someone on this machine decides about a peer that waits.
    pub fn decide(&self, peer: &PeerId, allow: bool) {
        self.decided.send_modify(|decided| {
            decided.insert(peer.clone(), allow);
        });
    }

    fn ticket(&self, ticket: String) -> Result<Ticket, ConnectError> {
        self.tickets.fetch_add(1, Ordering::SeqCst);
        match *self.refuses.lock().unwrap() {
            Some(code) => Err(ConnectError::new(code)),
            None => Ok(Ticket { url: self.service.clone(), ticket, directory: None }),
        }
    }

    fn token(&self, label: &str) -> Admission {
        let (token, scopes) = (crate::auth::generate(), crate::access::paired_scopes());
        self.store.token_insert(uuid::Uuid::now_v7(), &crate::auth::hash(&token), label, &scopes).unwrap();
        Admission::Token(SessionToken { token, scopes, machine_id: self.id.clone() })
    }
}

#[async_trait::async_trait]
impl Accounts for Account {
    fn own_key(&self) -> Option<[u8; 32]> {
        self.signed_in.load(Ordering::SeqCst).then_some(self.key)
    }

    fn machine_id(&self) -> String {
        self.id.clone()
    }

    async fn link_ticket(&self) -> Result<Ticket, ConnectError> {
        if let Some(member) = self.member.get() {
            return member.ticket(json!({ "link": true })).await;
        }
        self.ticket(format!("link~{}", self.id))
    }

    async fn host_ticket(&self, machine_id: &str) -> Result<Ticket, ConnectError> {
        if let Some(member) = self.member.get() {
            return member.ticket(json!({ "host": machine_id })).await;
        }
        self.ticket(format!("peer~{machine_id}~machine~{}", self.id))
    }

    async fn directory(&self, directory: Value) {
        let read = |list: &str, kind: PeerKind| -> Vec<(PeerId, [u8; 32])> {
            let entry = |entry: &Value| {
                let key = B64.decode(entry["connect_key"].as_str().unwrap()).unwrap().try_into().unwrap();
                (PeerId { kind, id: entry["id"].as_str().unwrap().into() }, key)
            };
            directory[list].as_array().unwrap().iter().map(entry).collect()
        };
        let keys = read("devices", PeerKind::Device).into_iter().chain(read("machines", PeerKind::Machine)).collect();
        self.keys.send_replace(keys);
    }

    fn peer_key(&self, peer: &PeerId) -> Option<[u8; 32]> {
        self.keys.borrow().get(peer).copied()
    }

    fn host_key(&self, machine_id: &str) -> Result<HostKey, ConnectError> {
        let key = self.peer_key(&machine(machine_id)).ok_or_else(|| ConnectError::new("not_found"))?;
        Ok(HostKey { connect_key: key })
    }

    async fn admit(&self, peer: &PeerId, label: &str, invite: Option<&str>) -> Admission {
        self.asked.lock().unwrap().push((peer.clone(), label.into(), invite.map(str::to_string)));
        let invited = invite.is_some() && self.secret.lock().unwrap().as_deref() == invite;
        match self.decided.borrow().get(peer) {
            Some(true) => self.token(label),
            Some(false) => Admission::Refused,
            None if invited || !self.asks.load(Ordering::SeqCst) => self.token(label),
            None => Admission::Waiting { code: "1234".into() },
        }
    }

    async fn wait_admission(&self, peer: &PeerId) -> Admission {
        let mut decided = self.decided.subscribe();
        let allowed = decided.wait_for(|decided| decided.contains_key(peer)).await.unwrap()[peer];
        if allowed { self.token("waited") } else { Admission::Refused }
    }

    fn link_state(&self, state: LinkState) {
        self.link.send_replace(state);
    }
}

// ---- a phone ----

/// A peer's socket, before any encryption.
pub struct Line {
    socket: tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
}

impl Line {
    pub async fn dial(service: &Service, host: &str, peer: &PeerId) -> Self {
        let kind = if peer.kind == PeerKind::Device { "device" } else { "machine" };
        let ticket = Ticket { url: service.url.clone(), ticket: format!("peer~{host}~{kind}~{}", peer.id), directory: None };
        Self::open(&ticket).await
    }

    pub async fn open(ticket: &Ticket) -> Self {
        Self { socket: super::link::open_socket(ticket, WAIT).await.unwrap() }
    }

    pub async fn send(&mut self, bytes: Vec<u8>) {
        self.socket.send(Message::Binary(bytes.into())).await.unwrap();
    }

    /// The next message, or the code the socket was closed with.
    pub async fn hear(&mut self) -> Result<Message, u16> {
        loop {
            match soon("a message from the service", self.socket.next()).await {
                Some(Ok(Message::Close(frame))) => return Err(frame.unwrap().code.into()),
                Some(Ok(message @ (Message::Text(_) | Message::Binary(_)))) => return Ok(message),
                Some(Ok(_)) => {}
                Some(Err(_)) | None => return Err(0),
            }
        }
    }

    pub async fn told(&mut self, what: &str) {
        let Ok(Message::Text(said)) = self.hear().await else { panic!("expected {what}") };
        assert_eq!(serde_json::from_str::<Value>(&said).unwrap()["t"], what);
    }

    /// The handshake, from `ready`. `Err` is the code the host ended the channel with instead.
    pub async fn handshake(&mut self, me: &Identity, host: (&str, [u8; 32]), invite: Option<&str>) -> Result<(Welcome, Transport), u16> {
        self.told("ready").await;
        let hello = serde_json::to_vec(&Hello { v: 1, invite: invite.map(str::to_string) }).unwrap();
        let (start, message) = Initiator::start(&me.key, &host.1, &prologue(host.0, &me.peer.id), &hello).unwrap();
        self.send(message).await;
        let Message::Binary(answer) = self.hear().await? else { panic!("expected message 2") };
        let (welcome, transport) = start.finish(&answer).ok().unwrap();
        Ok((serde_json::from_slice(&welcome).unwrap(), transport))
    }

    /// Streams over the socket from here on.
    pub fn phone(self, transport: Transport) -> Phone {
        let (mut sink, mut source) = self.socket.split();
        let (outgoing, mut messages) = mpsc::channel::<Message>(4);
        let (incoming, received) = mpsc::channel(4);
        let closed = CancellationToken::new();
        let (channel, engine) = channel::peer(transport, Wire { incoming: received, outgoing, prefix: vec![] }, closed.clone());
        tokio::spawn(async move {
            while let Some(message) = messages.recv().await {
                if sink.send(message).await.is_err() {
                    break;
                }
            }
        });
        let code = tokio::spawn(async move {
            while let Some(Ok(message)) = source.next().await {
                match message {
                    Message::Binary(bytes) => drop(incoming.send(bytes).await),
                    Message::Close(frame) => return frame.map(|frame| frame.code.into()),
                    _ => {}
                }
            }
            None
        });
        Phone { channel, ended: tokio::spawn(engine.run()), code }
    }
}

pub struct Identity {
    pub peer: PeerId,
    pub key: [u8; 32],
}

impl Identity {
    pub fn phone(id: &str, seed: u8) -> Self {
        Self { peer: device(id), key: [seed; 32] }
    }

    pub fn public(&self) -> [u8; 32] {
        public_key(&self.key)
    }
}

pub struct Phone {
    pub channel: Channel,
    pub ended: tokio::task::JoinHandle<Ended>,
    /// The code the socket closed with.
    pub code: tokio::task::JoinHandle<Option<u16>>,
}

impl Phone {
    pub async fn dial(service: &Service, me: &Identity, host: (&str, [u8; 32]), invite: Option<&str>) -> Self {
        let mut line = Line::dial(service, host.0, &me.peer).await;
        let (welcome, transport) = line.handshake(me, host, invite).await.unwrap();
        assert_eq!((welcome.v, welcome.error), (1, None));
        line.phone(transport)
    }

    pub async fn request(&self, method: &str, path: &str, token: Option<&str>, body: &[u8]) -> Result<(u16, Vec<u8>), Reset> {
        let headers: Vec<(&str, String)> = token.map(|token| ("Authorization", format!("Bearer {token}"))).into_iter().collect();
        self.request_with(method, path, &headers, body).await
    }

    pub async fn request_with(&self, method: &str, path: &str, headers: &[(&str, String)], body: &[u8]) -> Result<(u16, Vec<u8>), Reset> {
        let headers = headers.iter().map(|(name, value)| (name.to_string(), value.clone())).collect();
        let open = Open { kind: StreamKind::Http, method: Some(method.into()), path: path.into(), headers };
        let mut stream = soon("a stream", self.channel.open(open, Some(body.to_vec().into()))).await.expect("the channel is open");
        let (mut status, mut answer) = (0, Vec::new());
        loop {
            match soon("an answer", stream.rx.recv()).await {
                Some(Item::Head(head)) => status = head.status,
                Some(Item::Binary(bytes) | Item::Text(bytes)) => {
                    answer.extend_from_slice(&bytes);
                    stream.rx.taken(bytes.len());
                }
                Some(Item::End) => return Ok((status, answer)),
                Some(Item::Reset(reset)) => return Err(reset),
                None => return Err(Reset::new("lost")),
            }
        }
    }

    /// Sign in: the status and the body of `POST /connect/session`.
    pub async fn sign_in(&self, label: &str) -> (u16, Value) {
        let body = json!({ "device_id": "anything", "label": label }).to_string();
        let (status, body) = self.request("POST", "/connect/session", None, body.as_bytes()).await.unwrap();
        (status, serde_json::from_slice(&body).unwrap())
    }
}
