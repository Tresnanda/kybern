//! Two daemons and a phone through a stand-in service that keeps every byte it forwards.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use futures::{SinkExt, StreamExt};
use kybern_protocol::{EventPayload, JoinVia, RouteKind, Scope};
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::{Error as SocketError, Message};

use super::channel::{Ended, Item, MAX_BODY, reset};
use super::frames::{Open, StreamKind};
use super::link::{Link, Timing, start_with};
use super::noise::{Initiator, prologue};
use super::testing::{Account, Identity, Line, Phone, Service, Toward, WAIT, machine, soon};
use super::{LinkState, close};
use crate::network::harness::{Cluster, Node, NodeSpec, eventually, linked};
use crate::network::{relay, well_known};

/// The contract's numbers, but attempts follow each other fast.
pub(super) fn timing() -> Timing {
    Timing { backoff_min: Duration::from_millis(20), backoff_max: Duration::from_millis(200), ..Timing::default() }
}

pub(super) struct Machine {
    pub node: Node,
    pub account: Arc<Account>,
    pub link: Arc<Link>,
    _cluster: Cluster,
}

impl Machine {
    async fn start(name: &str, seed: u8, service: &Service) -> Self {
        Self::start_as(name, seed, service, true).await
    }

    pub(super) async fn start_as(name: &str, seed: u8, service: &Service, signed_in: bool) -> Self {
        let cluster = Cluster::alone(name);
        let node = cluster.start(name, false).await;
        let account = Account::new(&node.id(), seed, service, &node.state.store);
        account.signed_in.store(signed_in, Ordering::SeqCst);
        let link = start_with(node.state.clone(), account.clone(), timing());
        if signed_in {
            account.state("the link", LinkState::Online).await;
            service.linked(&node.id()).await;
        }
        Self { node, account, link, _cluster: cluster }
    }

    pub(super) fn id(&self) -> String {
        self.node.id()
    }

    pub(super) fn sign_in(&self) {
        self.account.signed_in.store(true, Ordering::SeqCst);
        self.link.refresh();
    }

    /// A phone of the account, on a channel to this machine.
    async fn phone(&self, service: &Service, me: &Identity) -> Phone {
        self.account.knows(me.peer.clone(), me.public());
        Phone::dial(service, me, (&self.id(), self.account.public()), None).await
    }
}

fn acquaint(a: &Machine, b: &Machine) {
    a.account.knows(machine(&b.id()), b.account.public());
    b.account.knows(machine(&a.id()), a.account.public());
}

pub(super) type Socket = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

/// A client of `via` on `target`, as the desktop app connects.
pub(super) async fn client(via: &Machine, target: &Machine, token: &str) -> Result<Socket, SocketError> {
    client_on(&via.node, &target.id(), token).await
}

pub(super) async fn client_on(via: &Node, target: &str, token: &str) -> Result<Socket, SocketError> {
    let mut request = format!("ws://{}/relay/{target}/ws", via.primary).into_client_request().unwrap();
    let own = &via.state.bootstrap_token;
    request.headers_mut().insert(relay::RELAY_AUTH_HEADER, format!("Bearer {own}").parse().unwrap());
    request.headers_mut().insert("authorization", format!("Bearer {token}").parse().unwrap());
    soon("the relayed socket", tokio_tungstenite::connect_async(request)).await.map(|(socket, _)| socket)
}

async fn local(at: &Machine, token: &str) -> Socket {
    local_on(&at.node, token).await
}

pub(super) async fn local_on(at: &Node, token: &str) -> Socket {
    let mut request = at.ws_url().into_client_request().unwrap();
    request.headers_mut().insert("authorization", format!("Bearer {token}").parse().unwrap());
    tokio_tungstenite::connect_async(request).await.unwrap().0
}

pub(super) async fn next(socket: &mut Socket) -> Option<Value> {
    loop {
        match soon("a message", socket.next()).await {
            Some(Ok(Message::Text(text))) => return Some(serde_json::from_str(&text).unwrap()),
            Some(Ok(Message::Close(_)) | Err(_)) | None => return None,
            Some(Ok(_)) => {}
        }
    }
}

pub(super) async fn call(socket: &mut Socket, method: &str, params: Value) -> Value {
    static ID: AtomicUsize = AtomicUsize::new(1);
    let id = ID.fetch_add(1, Ordering::SeqCst);
    socket.send(Message::Text(json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }).to_string().into())).await.unwrap();
    loop {
        let value = next(socket).await.expect("the socket ended");
        if value["id"] == id {
            return value;
        }
    }
}

/// The text of the next assistant message of a subscription, and its seq.
pub(super) async fn event(socket: &mut Socket) -> (i64, String) {
    loop {
        let value = next(socket).await.expect("the socket ended");
        let event = &value["params"]["event"];
        if let Some(delta) = event["payload"]["delta"].as_str().or_else(|| event["delta"].as_str()) {
            return (event["seq"].as_i64().unwrap(), delta.to_string());
        }
    }
}

pub(super) fn say(at: &Machine, thread: uuid::Uuid, words: &str) {
    let delta = EventPayload::AssistantTextDelta { message_id: uuid::Uuid::nil(), origin: Default::default(), delta: words.into() };
    at.node.state.orchestrator.emit(thread, None, delta).unwrap();
}

pub(super) async fn thread(at: &Machine) -> uuid::Uuid {
    let folder = at.node.root.join("project");
    std::fs::create_dir_all(&folder).unwrap();
    let orchestrator = &at.node.state.orchestrator;
    let project = orchestrator.add_project(folder.to_string_lossy().into_owned(), Some("Project".into()), None).unwrap();
    let params =
        json!({ "project_id": project.id, "provider": { "kind": "claude-code", "instance": "default" }, "permission_mode": "supervised" });
    orchestrator.create_thread(serde_json::from_value(params).unwrap()).await.unwrap().id
}

/// A token on `target` for the app on `via`, the way the app asks for it.
async fn grant(via: &Machine, target: &Machine) -> Value {
    let mut app = local(via, &via.node.state.bootstrap_token).await;
    call(&mut app, "network.client_grant", json!({ "machine_id": target.id(), "device_id": "desktop" })).await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_desktop_uses_a_machine_through_the_service_which_reads_nothing() {
    let service = Service::start().await;
    let (a, b) = (Machine::start("a", 1, &service).await, Machine::start("b", 2, &service).await);
    acquaint(&a, &b);

    let granted = grant(&a, &b).await;
    let token = granted["result"]["token"].as_str().unwrap_or_else(|| panic!("{granted}")).to_string();
    let routes: Vec<kybern_protocol::Route> = serde_json::from_value(granted["result"]["routes"].clone()).unwrap();
    assert_eq!(routes.len(), 1, "{routes:?}");
    assert_eq!((routes[0].kind, routes[0].via.as_deref()), (RouteKind::Connect, Some(a.id().as_str())));
    assert_eq!(routes[0].url, format!("http://{}/relay/{}", a.node.primary, b.id()));

    // A call, and a subscription that streams.
    let mut socket = client(&a, &b, &token).await.unwrap();
    assert_eq!(call(&mut socket, "daemon.info", json!({})).await["result"]["environment_id"], b.id());
    let thread = thread(&b).await;
    assert!(call(&mut socket, "events.subscribe", json!({ "thread_id": thread })).await["result"].is_object());
    for words in ["a private ", "thought ", "in pieces"] {
        say(&b, thread, words);
    }
    for words in ["a private ", "thought ", "in pieces"] {
        assert_eq!(event(&mut socket).await.1, words);
    }

    // A file up and down.
    let file: Vec<u8> = (0..700_000u32).map(|i| (i.wrapping_mul(2654435761) >> 13) as u8).collect();
    let http = reqwest::Client::new();
    let base = format!("{}/relay/{}/http", a.node.http_url(), b.id());
    let with = |request: reqwest::RequestBuilder| {
        request.bearer_auth(&token).header(relay::RELAY_AUTH_HEADER, format!("Bearer {}", a.node.state.bootstrap_token))
    };
    let sent = with(http.post(format!("{base}/assets")))
        .header("content-type", "application/octet-stream")
        .header("x-kybern-filename", "blob.bin")
        .body(file.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(sent.status(), 200);
    let id = sent.json::<Value>().await.unwrap()["id"].as_str().unwrap().to_string();
    let fetched = with(http.get(format!("{base}/assets/{id}"))).send().await.unwrap();
    assert_eq!(fetched.status(), 200);
    assert!(fetched.bytes().await.unwrap() == file, "every byte came back");

    // The identity check passes, for the address the app asked.
    let nonce = well_known::new_nonce();
    let answer = with(http.get(format!("{base}{}?nonce={nonce}", well_known::PATH))).send().await.unwrap();
    let key = b.node.membership().keys().signing_public_b64();
    let expected = well_known::Expected { machine_id: &b.id(), signing_key: &key };
    well_known::verify(&answer.json().await.unwrap(), &nonce, &a.node.primary.to_string(), Some(expected), WAIT).unwrap();

    // A refusal arrives as one, not as a socket that opens and closes.
    let Err(SocketError::Http(refused)) = client(&a, &b, "kyb_forged").await else { panic!("a forged token was let in") };
    assert_eq!(refused.status(), 401);

    assert_eq!(service.rooms().dialed, 1, "everything shared one channel");
    for secret in [token.as_bytes(), b"daemon.info", b"a private ", b"thought ", b"authorization", &file[1000..1040]] {
        assert!(!service.saw(secret), "the service read {:?}", String::from_utf8_lossy(secret));
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_host_that_comes_back_loses_and_repeats_no_event() {
    let service = Service::start().await;
    let (a, b) = (Machine::start("a", 1, &service).await, Machine::start("b", 2, &service).await);
    acquaint(&a, &b);
    let token = b.node.device_token(&Scope::CLIENT);
    let thread = thread(&b).await;
    let mut socket = client(&a, &b, &token).await.unwrap();
    call(&mut socket, "events.subscribe", json!({ "thread_id": thread })).await;
    say(&b, thread, "one");
    let (seen, words) = event(&mut socket).await;
    assert_eq!(words, "one");

    // The link is lost in the middle of a reply; the host goes on working.
    service.cut_link(&b.id(), None).await;
    say(&b, thread, "two");
    say(&b, thread, "three");
    let mut early = Vec::new();
    while let Some(value) = next(&mut socket).await {
        early.push(value);
    }
    assert!(early.is_empty(), "nothing came over a link that was cut: {early:?}");
    service.until("the host is back", |rooms| rooms.linked == 3).await;

    let mut socket = loop {
        // Asked between two links, the machine is offline, and the client asks again.
        match client(&a, &b, &token).await {
            Ok(socket) => break socket,
            Err(SocketError::Http(refused)) => assert_eq!(refused.status(), 502),
            Err(error) => panic!("{error}"),
        }
    };
    call(&mut socket, "events.subscribe", json!({ "thread_id": thread, "after_seq": seen })).await;
    say(&b, thread, "four");
    for words in ["two", "three", "four"] {
        assert_eq!(event(&mut socket).await.1, words);
    }
    assert_eq!(service.rooms().dialed, 1, "the same socket, with a new handshake");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_request_for_a_machine_that_is_away_fails_at_once_and_works_when_it_is_back() {
    let service = Service::start().await;
    let (a, b) = (Machine::start("a", 1, &service).await, Machine::start_as("b", 2, &service, false).await);
    acquaint(&a, &b);
    let token = b.node.device_token(&Scope::CLIENT);
    let health = || {
        let own = &a.node.state.bootstrap_token;
        let request = reqwest::Client::new().get(format!("{}/relay/{}/http/health", a.node.http_url(), b.id()));
        request.bearer_auth(&token).header(relay::RELAY_AUTH_HEADER, format!("Bearer {own}")).send()
    };
    let away = health().await.unwrap();
    assert_eq!(away.status(), 502);
    assert_eq!(away.json::<Value>().await.unwrap()["code"], "offline");
    b.sign_in();
    b.account.state("b's link", LinkState::Online).await;
    loop {
        let answer = health().await.unwrap();
        if answer.status() == 200 {
            break;
        }
        // Between `waiting` and the end of the handshake.
        assert_eq!(answer.status(), 502);
    }
    assert_eq!(service.rooms().dialed, 1, "waiting kept the socket");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn only_the_key_the_directory_names_gets_in() {
    let service = Service::start().await;
    let b = Machine::start("b", 2, &service).await;
    let (phone, thief) = (Identity::phone("phone", 5), Identity::phone("phone", 6));
    b.account.knows(phone.peer.clone(), phone.public());
    let (id, public) = (b.id(), b.account.public());

    let mut line = Line::dial(&service, &id, &thief.peer).await;
    let (welcome, _) = line.handshake(&thief, (&id, public), None).await.unwrap();
    assert_eq!(welcome.error.as_deref(), Some("unknown_peer"), "the phone's name with another key");
    assert_eq!(line.hear().await.err(), Some(close::BAD_MESSAGE));

    let stranger = Identity::phone("stranger", 7);
    let mut line = Line::dial(&service, &id, &stranger.peer).await;
    assert_eq!(line.handshake(&stranger, (&id, public), None).await.unwrap().0.error.as_deref(), Some("unknown_peer"));

    // A message 1 for another machine's key is dropped, as late bytes of an older channel are. The right one still works,
    // and nobody sends such bytes without end.
    let mut line = Line::dial(&service, &id, &phone.peer).await;
    let named = prologue(&id, &phone.peer.id);
    let (_, wrong) = Initiator::start(&phone.key, &[3; 32], &named, br#"{"v":1}"#).unwrap();
    line.send(wrong).await;
    line.send(b"late".to_vec()).await;
    assert_eq!(line.handshake(&phone, (&id, public), None).await.unwrap().0.error, None);
    let mut line = Line::dial(&service, &id, &phone.peer).await;
    line.told("ready").await;
    for _ in 0..65 {
        line.send(b"late".to_vec()).await;
    }
    assert_eq!(line.hear().await.err(), Some(close::BAD_MESSAGE));
    assert!(b.account.asked.lock().unwrap().is_empty(), "none of them was even considered");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_repeated_first_message_changes_nothing() {
    let service = Service::start().await;
    let b = Machine::start("b", 2, &service).await;
    b.account.asks.store(true, Ordering::SeqCst);
    *b.account.secret.lock().unwrap() = Some("from-the-code".into());
    let me = Identity::phone("phone", 5);
    b.account.knows(me.peer.clone(), me.public());
    let (id, public) = (b.id(), b.account.public());
    let phone = Phone::dial(&service, &me, (&id, public), Some("from-the-code")).await;
    let first = service.rooms().forwarded[0].1.clone();
    let record = {
        phone
            .channel
            .open(Open { kind: StreamKind::Http, method: None, path: "/health".into(), headers: vec![] }, Some(vec![].into()))
            .await;
        service.until("the phone's first record", |rooms| rooms.forwarded.iter().filter(|(to, _)| *to == Toward::Host).count() == 2).await;
        service.rooms().forwarded.iter().filter(|(to, _)| *to == Toward::Host).nth(1).unwrap().1.clone()
    };

    // The service, or whoever broke into it, plays both messages again under the phone's name.
    let mut line = Line::dial(&service, &id, &me.peer).await;
    line.told("ready").await;
    line.send(first).await;
    assert!(matches!(line.hear().await, Ok(Message::Binary(_))), "message 1 opens, so it is answered");
    assert!(b.account.asked.lock().unwrap().is_empty(), "but its secret is not used");
    line.send(record).await;
    assert_eq!(line.hear().await.err(), Some(close::BAD_MESSAGE));
    assert!(b.account.asked.lock().unwrap().is_empty());
    // The phone itself still gets in with the secret.
    assert_eq!(phone.sign_in("Pixel").await.0, 200);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_changed_byte_ends_the_channel() {
    let service = Service::start().await;
    let b = Machine::start("b", 2, &service).await;
    let me = Identity::phone("phone", 5);
    for toward in [Toward::Host, Toward::Peer] {
        let phone = b.phone(&service, &me).await;
        assert_eq!(phone.sign_in("Pixel").await.0, 200);
        service.rooms().alter = Some(Box::new(move |to, bytes| {
            if to == toward {
                *bytes.last_mut().unwrap() ^= 1;
            }
        }));
        let lost = phone.request("GET", "/health", None, b"").await;
        assert!(lost.is_err(), "{toward:?}: {lost:?}");
        service.rooms().alter = None;
        match toward {
            Toward::Host => assert_eq!(soon("the close", phone.code).await.unwrap(), Some(close::BAD_MESSAGE)),
            Toward::Peer => assert_eq!(soon("the end", phone.ended).await.unwrap(), Ended::Malformed),
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_removed_peer_is_cut_off() {
    let service = Service::start().await;
    let (a, b) = (Machine::start("a", 1, &service).await, Machine::start("b", 2, &service).await);
    acquaint(&a, &b);
    let (gone, stays) = (Identity::phone("gone", 5), Identity::phone("stays", 6));
    let (first, second) = (b.phone(&service, &gone).await, b.phone(&service, &stays).await);
    assert_eq!((first.sign_in("Gone").await.0, second.sign_in("Stays").await.0), (200, 200));
    b.link.end_peer(&gone.peer);
    assert_eq!(soon("the close", first.code).await.unwrap(), Some(close::REMOVED));
    assert_eq!(second.request("GET", "/health", None, b"").await.unwrap().0, 200, "the other goes on");

    // Without that call the directory alone does it: the entry disappears, and its channel with it.
    let listed = |id: &str, key: [u8; 32]| json!({ "id": id, "connect_key": B64.encode(key) });
    service
        .tell_host(&b.id(), json!({ "t": "directory", "directory": { "machines": [listed(&a.id(), a.account.public())], "devices": [] } }));
    assert_eq!(soon("the close", second.code).await.unwrap(), Some(close::REMOVED));

    // A removed machine loses the channels both ways.
    let token = b.node.device_token(&Scope::CLIENT);
    let mut socket = client(&a, &b, &token).await.unwrap();
    a.link.end_peer(&machine(&b.id()));
    assert_eq!(next(&mut socket).await, None);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_machine_that_asks_first_lets_in_who_is_allowed() {
    let service = Service::start().await;
    let (a, b) = (Machine::start("a", 1, &service).await, Machine::start("b", 2, &service).await);
    acquaint(&a, &b);
    b.account.asks.store(true, Ordering::SeqCst);
    let me = Identity::phone("phone", 5);
    let phone = b.phone(&service, &me).await;
    assert_eq!(phone.sign_in("Pixel 9").await, (202, json!({ "waiting": true, "code": "1234" })));
    assert_eq!(phone.request("GET", "/health", None, b"").await.unwrap().0, 403, "waiting is not being in");
    let wait = phone.request("GET", "/connect/session/wait", None, b"");
    let decide = async { b.account.decide(&me.peer, true) };
    let (answer, ()) = tokio::join!(wait, decide);
    let (status, body) = answer.unwrap();
    let granted: super::SessionToken = serde_json::from_slice(&body).unwrap();
    assert_eq!((status, granted.machine_id), (200, b.id()));
    assert_eq!(phone.request("GET", "/health", None, b"").await.unwrap().0, 200);
    assert_eq!(b.account.asked.lock().unwrap()[0], (me.peer.clone(), "Pixel 9".into(), None));

    // The desktop hears the code to compare, then a refusal.
    let waiting = grant(&a, &b).await;
    assert_eq!(waiting["error"]["data"]["problem"]["kind"], "waiting_for_approval", "{waiting}");
    assert_eq!(waiting["error"]["data"]["code"], "1234");
    b.account.decide(&machine(&a.id()), false);
    let refused = grant(&a, &b).await;
    assert_eq!(refused["error"]["data"]["problem"]["kind"], "permission", "{refused}");
}

/// What a caller from this machine's own loopback address may do, a peer may not, although its requests arrive from there.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_peer_is_no_local_caller() {
    let service = Service::start().await;
    let b = Machine::start("b", 2, &service).await;
    let state = &b.node.state;
    let me = Identity::phone("phone", 5);
    let phone = b.phone(&service, &me).await;
    let status = async |method: &str, path: &str, token: Option<&str>| phone.request(method, path, token, b"{}").await.unwrap().0;

    // Not let in yet: not even what needs no credential, and no guessing of pairing codes.
    for path in ["/health", "/pair", "/preview-files/x/", "/visual-frame/x"] {
        assert_eq!(status("GET", path, None).await, 403, "{path}");
    }
    assert_eq!(status("GET", "/health", Some("kyb_forged")).await, 401);
    // The identity check is open to anyone, but not without limit: the listener never limits its own machine.
    let identity = format!("{}?nonce={}", well_known::PATH, well_known::new_nonce());
    for _ in 0..30 {
        let host = [("Host", "b.example".to_string())];
        assert_eq!(phone.request_with("GET", &identity, &host, b"").await.unwrap().0, 200);
    }
    assert_eq!(status("GET", &identity, None).await, 429);

    let (signed_in, body) = phone.sign_in("bootstrap").await;
    assert_eq!(signed_in, 200);
    assert_eq!(b.account.asked.lock().unwrap()[0].1, "paired device", "the name of this machine's own app is not for others");
    let token = body["token"].as_str().unwrap().to_string();
    assert_eq!(status("GET", "/health", None).await, 200, "let in now");

    // The endpoints of this machine's agents, with a credential that works from here.
    state.native_tools.set_endpoint(b.node.primary);
    let (_, agents) = state.native_tools.register_browser(uuid::Uuid::new_v4(), uuid::Uuid::new_v4()).unwrap();
    for path in ["/native-tools/browser", "/native-tools/askpass", "/native-tools/mcp", "/mcp/up/files", "/x/../%6Dcp/up/files"] {
        for token in [&agents, &token] {
            assert_eq!(status("POST", path, Some(token)).await, 403, "{path}");
        }
    }
    // Other machines' handshakes, and any other address.
    for path in ["/network/session", "//127.0.0.1:1/health", "@127.0.0.1:1/health"] {
        assert_eq!(status("POST", path, Some(&token)).await, 403, "{path}");
    }
    // The credential of this machine's own app, and a session's that was made for this very address.
    assert_eq!(status("GET", "/health", Some(&state.bootstrap_token)).await, 403);
    let in_query = format!("/health?token={}", state.bootstrap_token);
    assert_eq!(status("GET", &in_query, None).await, 403);
    let (session, _) = state.network.grants.issue("other", "127.0.0.1".parse().unwrap(), vec![Scope::MachinePeer], WAIT);
    for credential in [&session, &state.bootstrap_token] {
        // Hidden behind a good one, too.
        let headers = [&token, credential].map(|token| ("Authorization".into(), format!("Bearer {token}"))).to_vec();
        let open = Open { kind: StreamKind::Ws, method: None, path: "/ws".into(), headers };
        let mut stream = phone.channel.open(open, None).await.unwrap();
        let Some(Item::Reset(refused)) = soon("the refusal", stream.rx.recv()).await else { panic!("a local credential was taken") };
        assert_eq!((refused.code.as_str(), refused.status), (reset::REFUSED, Some(403)));
    }
    // What its own token gives is what any paired device has: it cannot stop the daemon.
    let mut open = Open { kind: StreamKind::Ws, method: None, path: "/ws".into(), headers: vec![] };
    open.headers.push(("authorization".into(), format!("Bearer {token}")));
    let mut stream = phone.channel.open(open, None).await.unwrap();
    let stop = json!({ "jsonrpc": "2.0", "id": 1, "method": "daemon.shutdown", "params": {} }).to_string();
    assert!(stream.tx.send(super::frames::Kind::Text, stop.into()).await);
    let Some(Item::Text(answer)) = soon("the answer", stream.rx.recv()).await else { panic!("no answer") };
    assert!(serde_json::from_slice::<Value>(&answer).unwrap()["error"].is_object());
}

/// One machine on Connect reaches the members of its network that aren't, and no further.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_phone_reaches_a_member_through_the_machine_it_is_on_and_nothing_beyond() {
    let Some(cluster) = Cluster::new(&[NodeSpec::owner("m"), NodeSpec::owner("b")]) else { return };
    let service = Service::start().await;
    let (node, b) = (cluster.start("m", true).await, cluster.start("b", true).await);
    cluster.form(&node, &[&b], JoinVia::Auto).await;
    eventually("m and b are linked", WAIT, || linked(&node, &b)).await;
    let account = Account::new(&node.id(), 1, &service, &node.state.store);
    let link = start_with(node.state.clone(), account.clone(), timing());
    account.state("m's link", LinkState::Online).await;
    service.linked(&node.id()).await;
    let m = Machine { node, account, link, _cluster: cluster };
    // c is on the account, and no member of the network.
    let c = Machine::start("c", 3, &service).await;
    acquaint(&m, &c);

    let phone = m.phone(&service, &Identity::phone("phone", 5)).await;
    let at_m = format!("Bearer {}", phone.sign_in("Pixel").await.1["token"].as_str().unwrap());
    let at_b = format!("Bearer {}", b.device_token(&Scope::CLIENT));
    let through = async |machine: &str, path: &str, relay_auth: Option<&str>| {
        let mut headers = vec![("Authorization", at_b.clone()), ("Host", "m.example".into())];
        headers.extend(relay_auth.map(|token| ("X-Kybern-Relay-Auth", token.to_string())));
        phone.request_with("GET", &format!("/relay/{machine}/http{path}"), &headers, b"").await.unwrap()
    };
    let identity = format!("{}?nonce={}", well_known::PATH, well_known::new_nonce());
    let (status, answer) = through(&b.id(), &identity, Some(&at_m)).await;
    assert_eq!((status, serde_json::from_slice::<Value>(&answer).unwrap()["machine_id"].as_str()), (200, Some(b.id().as_str())));
    let headers = vec![("authorization".into(), at_b.clone()), ("x-kybern-relay-auth".into(), at_m.clone())];
    let open = Open { kind: StreamKind::Ws, method: None, path: format!("/relay/{}/ws", b.id()), headers };
    let mut stream = phone.channel.open(open, None).await.unwrap();
    let ask = json!({ "jsonrpc": "2.0", "id": 1, "method": "daemon.info", "params": {} }).to_string();
    assert!(stream.tx.send(super::frames::Kind::Text, ask.into()).await);
    let Some(Item::Text(info)) = soon("b's answer", stream.rx.recv()).await else { panic!("no answer") };
    assert_eq!(serde_json::from_slice::<Value>(&info).unwrap()["result"]["environment_id"], b.id());

    // The relay asks for its own credential, as it does anyone, and doesn't take this machine's app's.
    assert_eq!(through(&b.id(), "/health", None).await.0, 401);
    assert_eq!(through(&b.id(), "/health", Some(&format!("Bearer {}", m.node.state.bootstrap_token))).await.0, 403);
    // No second hop, and no agents' endpoints over there either.
    assert_eq!(through(&b.id(), &format!("/relay/{}/http/health", m.id()), Some(&at_m)).await.0, 403);
    assert_eq!(through(&b.id(), "/mcp/up/files", Some(&at_m)).await.0, 403);
    // m itself reaches c through the service, and keeps that channel. Somebody who came through the service can't use it.
    let token = c.node.device_token(&Scope::CLIENT);
    assert!(call(&mut client(&m, &c, &token).await.unwrap(), "daemon.info", json!({})).await["result"].is_object());
    let dialed = service.rooms().dialed;
    assert_eq!(through(&c.id(), "/health", Some(&at_m)).await.0, 404);
    assert_eq!(service.rooms().dialed, dialed);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_phone_of_the_desktop_gets_no_token_through_its_connect() {
    let service = Service::start().await;
    let (a, b) = (Machine::start("a", 1, &service).await, Machine::start("b", 2, &service).await);
    acquaint(&a, &b);
    let paired = a.node.device_token(&crate::access::paired_scopes());
    let mut phone = local(&a, &paired).await;
    let refused = call(&mut phone, "network.client_grant", json!({ "machine_id": b.id(), "device_id": "phone" })).await;
    assert!(refused["error"].is_object(), "{refused}");
    let routes = call(&mut phone, "network.routes", json!({ "machine_id": b.id() })).await;
    assert_eq!(routes["result"]["routes"], json!([]));
    // Nor by asking there in the desktop's name.
    let url = format!("{}/relay/{}/http/connect/session", a.node.http_url(), b.id());
    let asked =
        reqwest::Client::new().post(url).header(relay::RELAY_AUTH_HEADER, format!("Bearer {paired}")).body("{}").send().await.unwrap();
    assert_eq!(asked.status(), 403);
    assert!(b.account.asked.lock().unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_file_that_is_too_big_is_refused_before_it_costs_anything() {
    let service = Service::start().await;
    let (a, b) = (Machine::start("a", 1, &service).await, Machine::start("b", 2, &service).await);
    acquaint(&a, &b);
    let token = b.node.device_token(&Scope::CLIENT);
    let too_big = vec![7u8; MAX_BODY as usize + 1];
    let http = reqwest::Client::new();
    // Straight to b it is fine, and there it can't be fetched from afar.
    let kept = http.post(format!("{}/assets", b.node.http_url())).bearer_auth(&token).body(too_big.clone()).send().await.unwrap();
    let id = kept.json::<Value>().await.unwrap()["id"].as_str().unwrap().to_string();
    let base = format!("{}/relay/{}/http", a.node.http_url(), b.id());
    let own = format!("Bearer {}", a.node.state.bootstrap_token);
    let down = http.get(format!("{base}/assets/{id}")).bearer_auth(&token).header(relay::RELAY_AUTH_HEADER, &own).send().await.unwrap();
    assert_eq!((down.status().as_u16(), down.json::<Value>().await.unwrap()["code"].as_str()), (413, Some("too_big")));
    let before = service.rooms().forwarded.len();
    let up =
        http.post(format!("{base}/assets")).bearer_auth(&token).header(relay::RELAY_AUTH_HEADER, &own).body(too_big).send().await.unwrap();
    assert_eq!(up.status(), 413);
    assert_eq!(service.rooms().forwarded.len(), before);

    // A phone that says the length is refused by the host, too.
    let me = Identity::phone("phone", 5);
    let phone = b.phone(&service, &me).await;
    let headers = [("Authorization", format!("Bearer {token}")), ("Content-Length", (MAX_BODY + 1).to_string())];
    assert_eq!(phone.request_with("POST", "/assets", &headers, b"").await.unwrap_err().code, reset::TOO_BIG);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_cancelled_upload_is_no_file_and_an_unused_channel_closes() {
    let service = Service::start().await;
    let b = Machine::start("b", 2, &service).await;
    let cluster = Cluster::alone("a");
    let node = cluster.start("a", false).await;
    let account = Account::new(&node.id(), 1, &service, &node.state.store);
    let link = start_with(node.state.clone(), account.clone(), Timing { idle_close: Duration::from_millis(50), ..timing() });
    let a = Machine { node, account, link, _cluster: cluster };
    acquaint(&a, &b);
    let token = b.node.device_token(&Scope::CLIENT);
    let (cut, mut pieces) = tokio::sync::mpsc::channel::<Result<Vec<u8>, std::io::Error>>(1);
    let sending = tokio::spawn(
        reqwest::Client::new()
            .post(format!("{}/relay/{}/http/assets", a.node.http_url(), b.id()))
            .bearer_auth(&token)
            .header(relay::RELAY_AUTH_HEADER, format!("Bearer {}", a.node.state.bootstrap_token))
            .body(reqwest::Body::wrap_stream(futures::stream::poll_fn(move |cx| pieces.poll_recv(cx))))
            .send(),
    );
    for _ in 0..20 {
        cut.send(Ok(vec![7; 64 * 1024])).await.unwrap();
    }
    let arrived = |rooms: &super::testing::Rooms| rooms.forwarded.iter().map(|(_, message)| message.len()).sum::<usize>();
    service.until("half of the file is on its way", |rooms| arrived(rooms) > 1024 * 1024).await;
    cut.send(Err(std::io::Error::other("cancelled"))).await.unwrap();
    assert!(sending.await.unwrap().is_err());
    // Nothing uses the channel now, so its socket goes, and with it every stream on b.
    let room = b.id();
    service.until("the unused channel closes", |rooms| rooms.rooms[&room].peers.is_empty()).await;
    assert_eq!(service.rooms().dialed, 1);
    assert_eq!(std::fs::read_dir(&b.node.state.paths.assets).map_or(0, |assets| assets.count()), 0, "a cut-off upload is not a file");
    // The next request opens one again.
    let mut socket = client(&a, &b, &token).await.unwrap();
    assert!(call(&mut socket, "daemon.info", json!({})).await["result"].is_object());
    assert_eq!(service.rooms().dialed, 2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_link_follows_sign_in_sign_out_and_what_the_service_says() {
    let service = Service::start().await;
    let b = Machine::start_as("b", 2, &service, false).await;
    assert_eq!(b.account.tickets.load(Ordering::SeqCst), 0, "signed out, it asks for nothing");
    b.sign_in();
    b.account.state("online after the sign-in", LinkState::Online).await;
    // A lost link comes back by itself.
    service.cut_link(&b.id(), None).await;
    service.until("it is back", |rooms| rooms.linked == 2).await;
    // A limit of the service stops it, until a person asks.
    for code in [close::SERVICE_LIMIT, close::REMOVED] {
        b.account.state("online", LinkState::Online).await;
        let asked = b.account.tickets.load(Ordering::SeqCst);
        service.cut_link(&b.id(), Some(code)).await;
        b.account.state("stopped", LinkState::Stopped { code }).await;
        b.node.state.network.connect.woke();
        assert_eq!(b.account.tickets.load(Ordering::SeqCst), asked, "waking up is no reason to ask again");
        b.link.refresh();
    }
    b.account.state("online once more", LinkState::Online).await;
    // The ticket call can say the same.
    *b.account.refuses.lock().unwrap() = Some("relay_off");
    b.link.refresh();
    b.account.state("stopped", LinkState::Stopped { code: close::RELAY_OFF }).await;
    b.account.signed_in.store(false, Ordering::SeqCst);
    b.link.refresh();
    b.account.state("off", LinkState::Off).await;
}

/// A link's socket in memory, so that time can be paused.
async fn quiet_link()
-> (Cluster, Node, Arc<Link>, tokio_tungstenite::WebSocketStream<tokio::io::DuplexStream>, tokio::task::JoinHandle<Option<u16>>) {
    use tokio_tungstenite::tungstenite::protocol::Role;
    let service = Service::start().await;
    let cluster = Cluster::alone("b");
    let node = cluster.start("b", false).await;
    let account = Account::new(&node.id(), 2, &service, &node.state.store);
    account.signed_in.store(false, Ordering::SeqCst);
    let link = start_with(node.state.clone(), account, Timing::default());
    let (ours, theirs) = tokio::io::duplex(64 * 1024);
    let socket = tokio_tungstenite::WebSocketStream::from_raw_socket(ours, Role::Client, None).await;
    let other = tokio_tungstenite::WebSocketStream::from_raw_socket(theirs, Role::Server, None).await;
    let serving = tokio::spawn({
        let link = link.clone();
        async move { link.serve(socket, [2; 32]).await }
    });
    tokio::time::pause();
    (cluster, node, link, other, serving)
}

#[tokio::test]
async fn an_idle_link_sends_a_ping_every_thirty_seconds_and_nothing_else() {
    let (_cluster, _node, _link, mut service, serving) = quiet_link().await;
    let start = tokio::time::Instant::now();
    for count in 1..=20u32 {
        // Reading answers the ping, as the service's runtime does.
        let message = service.next().await.unwrap().unwrap();
        assert!(matches!(message, Message::Ping(_)), "{message:?}");
        service.flush().await.unwrap();
        let at = start.elapsed().as_secs();
        assert!((u64::from(count) * 30 - 1..=u64::from(count) * 30).contains(&at), "ping {count} after {at} s");
    }
    assert!(!serving.is_finished());
}

#[tokio::test]
async fn a_silent_link_is_dropped_and_sooner_after_a_wake() {
    for woke in [false, true] {
        let (_cluster, node, _link, service, serving) = quiet_link().await;
        let start = tokio::time::Instant::now();
        if woke {
            // The link has to be reading before it can hear of the wake.
            tokio::time::sleep(Duration::from_millis(1)).await;
            node.state.network.connect.woke();
        }
        // Nobody reads the other end, so no ping is answered.
        assert_eq!(serving.await.unwrap(), None);
        let after = start.elapsed().as_secs();
        assert!(if woke { (9..=11).contains(&after) } else { (94..=96).contains(&after) }, "woke: {woke}, after {after} s");
        drop(service);
        tokio::time::resume();
    }
}

/// What a reply that streams into the desktop costs on a real clock: `cargo test … connect::tests::measure -- --ignored --nocapture`.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "a measurement, on a real clock"]
async fn measure_a_streamed_reply() {
    let service = Service::start().await;
    let (a, b) = (Machine::start("a", 1, &service).await, Machine::start("b", 2, &service).await);
    acquaint(&a, &b);
    let token = b.node.device_token(&Scope::CLIENT);
    let thread = thread(&b).await;
    let mut socket = client(&a, &b, &token).await.unwrap();
    call(&mut socket, "events.subscribe", json!({ "thread_id": thread })).await;
    tokio::time::sleep(Duration::from_secs(2)).await;
    let before = (service.count(Toward::Peer), service.count(Toward::Host));
    const TOKENS: usize = 600;
    let speak = async {
        let mut tick = tokio::time::interval(Duration::from_millis(33));
        for _ in 0..TOKENS {
            tick.tick().await;
            say(&b, thread, "some words ");
        }
    };
    let listen = async {
        for _ in 0..TOKENS {
            event(&mut socket).await;
        }
    };
    let start = std::time::Instant::now();
    tokio::join!(speak, listen);
    let seconds = start.elapsed().as_secs_f64();
    let after = (service.count(Toward::Peer), service.count(Toward::Host));
    println!(
        "{TOKENS} events in {seconds:.1} s: {:.2} messages a second to the desktop, {:.2} back",
        (after.0 - before.0) as f64 / seconds,
        (after.1 - before.1) as f64 / seconds
    );
}
