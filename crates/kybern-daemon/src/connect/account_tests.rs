//! The account side against a small service over real HTTP ([`super::fake_service`]), and its network parts on the
//! in-process multi-daemon harness. The link is a recorder: what it would bring is handed over by the tests.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::http::StatusCode;
use base64::Engine;
use base64::engine::general_purpose::{STANDARD as B64, URL_SAFE_NO_PAD};
use kybern_client::{Client, Endpoint};
use kybern_protocol::methods::*;
use kybern_protocol::*;
use serde_json::{Value, json};

use super::account::{self, LinkControl};
use super::fake_service::{ACCOUNT, Phone, Service, visit};
use super::{Accounts, Admission, ConnectError, LinkState, PeerId, PeerKind, SessionToken, sign_in};
use crate::network::MachineKeys;
use crate::network::harness::*;
use crate::state::AppState;

/// Stands in for the link: what it was told.
#[derive(Default)]
struct Recorder {
    ended: Mutex<Vec<PeerId>>,
    refreshed: AtomicUsize,
}

impl LinkControl for Recorder {
    fn end_peer(&self, peer: &PeerId) {
        self.ended.lock().unwrap().push(peer.clone());
    }

    fn refresh(&self) {
        self.refreshed.fetch_add(1, Ordering::SeqCst);
    }
}

impl Recorder {
    fn ended(&self, id: &str) -> bool {
        self.ended.lock().unwrap().iter().any(|peer| peer.id == id)
    }
}

/// Wait for a status, as a client hears of it.
pub(super) async fn until(state: &AppState, what: &str, wanted: impl Fn(&ConnectStatus) -> bool) -> ConnectStatus {
    let mut changes = state.connect.subscribe();
    let waiting = async {
        let mut status = account::status(state);
        while !wanted(&status) {
            status = changes.recv().await.unwrap();
        }
        status
    };
    tokio::time::timeout(WAIT, waiting).await.unwrap_or_else(|_| panic!("never heard: {what}"))
}

pub(super) async fn sign_in(service: &Service, state: &AppState) {
    state.connect.use_service(&service.url);
    sign_in::start(state, Default::default()).await.unwrap();
    service.approve(ACCOUNT).await;
    until(state, "signed in", |status| status.account.is_some()).await;
}

/// One machine, signed in, with a recording link.
async fn one() -> (Cluster, Node, Service, Arc<Recorder>) {
    let cluster = Cluster::alone("a");
    let node = cluster.start("a", false).await;
    let service = Service::start().await;
    sign_in(&service, &node.state).await;
    let link = Arc::new(Recorder::default());
    node.state.connect.attach_link(&link);
    (cluster, node, service, link)
}

pub(super) async fn call<M: Method>(state: &AppState, params: M::Params) -> Result<M::Result, RpcError>
where
    M::Params: serde::Serialize,
    M::Result: serde::de::DeserializeOwned,
{
    let answer = account::answer(state, M::NAME, serde_json::to_value(params).unwrap()).await?;
    Ok(serde_json::from_value(answer).unwrap())
}

pub(super) async fn require_approval(state: &AppState, on: bool) {
    call::<ConnectSet>(state, ConnectSetParams { require_approval: Some(on), ..Default::default() }).await.unwrap();
}

/// The link brings the directory.
async fn hear(service: &Service, state: &AppState) {
    Accounts::directory(state, service.directory()).await;
}

fn device(phone: &Phone) -> PeerId {
    PeerId { kind: PeerKind::Device, id: phone.id.clone() }
}

fn machine(id: &str) -> PeerId {
    PeerId { kind: PeerKind::Machine, id: id.into() }
}

fn token(admission: Admission) -> SessionToken {
    match admission {
        Admission::Token(token) => token,
        Admission::Waiting { .. } => panic!("it waits"),
        Admission::Refused => panic!("it was refused"),
    }
}

fn code(admission: Admission) -> String {
    match admission {
        Admission::Waiting { code } => code,
        Admission::Token(_) => panic!("it got in"),
        Admission::Refused => panic!("it was refused"),
    }
}

fn refused(admission: Admission) -> bool {
    matches!(admission, Admission::Refused)
}

pub(super) fn works(state: &AppState, token: &SessionToken) -> bool {
    crate::auth::authenticate(&state.store, &token.token).unwrap().is_some()
}

fn kind_of(error: &RpcError) -> ProblemKind {
    error.problem().unwrap().kind
}

/// What a QR code made by this machine holds.
pub(super) async fn scan(state: &AppState) -> Value {
    let link = call::<ConnectInvite>(state, Empty {}).await.unwrap().url;
    let (page, held) = link.split_once("/c#").unwrap();
    let [version, invite, secret, machine, key, name] = held.split(',').collect::<Vec<_>>().try_into().unwrap();
    let text = |part: &str| String::from_utf8(URL_SAFE_NO_PAD.decode(part).unwrap()).unwrap();
    json!({ "v": version, "s": page, "i": invite, "x": secret, "m": machine, "k": B64.encode(URL_SAFE_NO_PAD.decode(key).unwrap()), "n": text(name) })
}

// ---- signing in ----

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn signing_in_needs_only_a_link_and_a_code() {
    let cluster = Cluster::alone("a");
    let node = cluster.start("a", false).await;
    let service = Service::start().await;
    let state = &node.state;
    state.connect.use_service(&service.url);
    assert_eq!(account::status(state).state, ConnectState::SignedOut);
    assert!(state.own_key().is_none());

    let shown = call::<ConnectSignInStart>(state, Default::default()).await.unwrap();
    assert!(shown.url.starts_with(&format!("{}/login/", service.url)));
    assert_eq!(shown.code, "AB12-CD34");
    let status = account::status(state);
    assert_eq!((status.state, status.sign_in.as_ref()), (ConnectState::SigningIn, Some(&shown)));
    assert_eq!(call::<ConnectSignInStart>(state, Default::default()).await.unwrap(), shown, "asking again shows the same");

    service.approve(ACCOUNT).await;
    let status = until(state, "signed in", |status| status.account.is_some()).await;
    assert_eq!(status.state, ConnectState::Connecting);
    assert_eq!(status.account.unwrap(), ConnectAccount { id: ACCOUNT.into(), login: "octo".into() });
    assert!(status.sign_in.is_none() && status.joined.is_empty() && status.problem.is_none());
    assert!(status.machines.len() == 1 && status.machines[0].this_machine && status.machines[0].id == node.id());
    let again = call::<ConnectSignInStart>(state, Default::default()).await.unwrap_err();
    assert_eq!(kind_of(&again), ProblemKind::Conflict);

    // The key is in its own protected file, and nowhere else.
    let key = state.own_key().unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let file = node.root.join("network/connect.key");
        assert_eq!(std::fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600);
    }
    let settings = std::fs::read_to_string(node.root.join("settings.json")).unwrap();
    let meta = state.store.meta_list_prefix("connect.").unwrap();
    for text in meta.iter().map(|(_, value)| value).chain([&settings]) {
        assert!(!text.contains(&B64.encode(key)) && !text.contains("secret1"));
    }
    assert!(!settings.contains(ACCOUNT));
    // And a restart finds both again.
    let reopened = account::Connect::open(&node.root, &state.store, &state.network);
    assert!(reopened.is_signed_in());
}

/// Somebody else's link brings nobody here, and somebody here gets in with no other code than their own.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn only_the_browser_of_this_sign_in_finishes_it() {
    let cluster = Cluster::alone("a");
    let node = cluster.start("a", false).await;
    let service = Service::start().await;
    let state = &node.state;
    state.connect.use_service(&service.url);
    call::<ConnectSignInStart>(state, Default::default()).await.unwrap();
    // The browser of somebody else, who is sent the same link, ends at their own computer.
    let port = service.port();
    let at = |query: &str| format!("http://127.0.0.1:{port}/connect/back{query}");
    for query in ["", "?login=login9&code=code-login9", "?login=login1", "?code=code-login1"] {
        assert_eq!(visit(&at(query)).await.unwrap(), (404, String::new()), "{query}");
    }
    assert_eq!(service.calls("finish"), 0, "the service hears nothing of it");
    let wrong = visit(&at("?login=login1&code=guess")).await.unwrap();
    assert_eq!(wrong, (303, format!("{}/login/done?problem=bad_request", service.url)));
    assert_eq!(account::status(state).state, ConnectState::SigningIn, "a wrong code ends nothing");

    let back = service.approve(ACCOUNT).await;
    assert!(account::status(state).account.is_some());
    assert!(visit(&back[0]).await.is_err(), "nothing listens any more");

    call::<ConnectSignOut>(state, Empty {}).await.unwrap();
    call::<ConnectSignInStart>(state, Default::default()).await.unwrap();
    call::<ConnectSignInCancel>(state, Empty {}).await.unwrap();
    let back = service.approve(ACCOUNT).await;
    eventually("the port is free", WAIT, || std::net::TcpListener::bind(back[0][7..].split('/').next().unwrap()).is_ok()).await;
    let status = account::status(state);
    assert_eq!((status.state, status.sign_in, status.problem), (ConnectState::SignedOut, None, None));
    assert!(!service.lists_machine(&node.id()));
}

async fn start_by_link(service: &Service, state: &AppState) -> ConnectSignIn {
    state.connect.use_service(&service.url);
    call::<ConnectSignInStart>(state, ConnectSignInParams { by_link: true }).await.unwrap();
    service.approve(ACCOUNT).await;
    until(state, "who signed in", |status| status.sign_in.as_ref().is_some_and(|shown| shown.signed_in.is_some())).await.sign_in.unwrap()
}

async fn say(state: &AppState, account_id: &str, yes: bool) -> Result<Empty, RpcError> {
    call::<ConnectSignInAnswer>(state, ConnectSignInAnswerParams { account_id: account_id.into(), yes }).await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn by_link_nothing_is_added_before_the_person_here_says_yes() {
    let cluster = Cluster::alone("a");
    let node = cluster.start("a", false).await;
    let service = Service::start().await;
    let state = &node.state;
    let shown = start_by_link(&service, state).await;
    assert_eq!((shown.by_link, shown.signed_in.unwrap().login.as_str()), (true, "octo"));
    assert!(!service.lists_machine(&node.id()) && account::status(state).account.is_none());
    assert_eq!(kind_of(&say(state, "1", true).await.unwrap_err()), ProblemKind::NotFound, "a yes to somebody else");
    say(state, ACCOUNT, false).await.unwrap();
    let status = account::status(state);
    assert_eq!((status.state, status.sign_in, status.problem), (ConnectState::SignedOut, None, None));
    assert!(!service.lists_machine(&node.id()) && service.calls("finish") == 0);
    assert!(say(state, ACCOUNT, true).await.is_err(), "a no stays one");

    start_by_link(&service, state).await;
    // The service can't be reached for a moment: the question stays.
    service.break_with(Some((StatusCode::BAD_GATEWAY, "unavailable")));
    assert_eq!(kind_of(&say(state, ACCOUNT, true).await.unwrap_err()), ProblemKind::ConnectOffline);
    service.break_with(None);
    say(state, ACCOUNT, true).await.unwrap();
    let status = account::status(state);
    assert!(status.account.is_some() && status.machines[0].unconfirmed, "nobody was there to allow it");

    // The other way replaces one that is under way, and the same way goes on with it.
    call::<ConnectSignOut>(state, Empty {}).await.unwrap();
    let here = call::<ConnectSignInStart>(state, Default::default()).await.unwrap();
    let link = call::<ConnectSignInStart>(state, ConnectSignInParams { by_link: true }).await.unwrap();
    assert!(here.url != link.url && link.by_link && !here.by_link);
    assert_eq!(call::<ConnectSignInStart>(state, ConnectSignInParams { by_link: true }).await.unwrap(), link);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_next_computer_by_link_is_allowed_on_one_that_is_there() {
    let (_cluster, node, service, _link) = one().await;
    let a = &node.state;
    require_approval(a, true).await;
    let others = Cluster::alone("b");
    let other = others.start("b", false).await;
    let b = &other.state;
    let asks = async || {
        start_by_link(&service, b).await;
        say(b, ACCOUNT, true).await.unwrap();
        let allow = account::status(b).sign_in.unwrap().allow.unwrap();
        hear(&service, a).await;
        let waiting = account::status(a).waiting;
        assert_eq!((waiting.len(), waiting[0].kind, waiting[0].device_id.as_str()), (1, ConnectWaitingKind::Join, other.id().as_str()));
        assert_eq!(waiting[0].code, allow.code, "both show the same code");
        assert_eq!(allow.machines, [account::status(a).machines[0].name.clone()]);
        assert!(!service.lists_machine(&other.id()) && account::status(b).account.is_none());
        allow.code
    };
    let decide = |allow: bool, code: &str| ConnectDecideParams { device_id: other.id(), allow, code: Some(code.into()) };

    let code = asks().await;
    assert_eq!(kind_of(&call::<ConnectDecide>(a, decide(true, "9999")).await.unwrap_err()), ProblemKind::NotFound);
    call::<ConnectDecide>(a, decide(false, &code)).await.unwrap();
    assert!(account::status(a).waiting.is_empty());
    let refused = until(b, "it was refused", |status| status.problem.is_some()).await;
    assert_eq!(
        (refused.state, refused.problem.unwrap().title.unwrap().as_str()),
        (ConnectState::SignedOut, "This computer wasn't allowed")
    );

    // Nobody answers.
    asks().await;
    a.connect.advance(Duration::from_secs(10 * 60 + 1));
    account::tick(a).await;
    assert!(account::status(a).waiting.is_empty());
    service.fail_logins("expired");
    service.ring();
    let late = until(b, "nobody allowed it", |status| status.problem.is_some()).await;
    assert_eq!(
        (late.state, late.problem.unwrap().title.unwrap().as_str()),
        (ConnectState::SignedOut, "Nobody allowed this computer in time")
    );

    // It goes on by itself once it is allowed, and whoever allowed it has let it in there too.
    let code = asks().await;
    call::<ConnectDecide>(a, decide(true, &code)).await.unwrap();
    let status = until(b, "it is on the account", |status| status.account.is_some()).await;
    assert!(status.machines.iter().all(|machine| !machine.unconfirmed));
    hear(&service, a).await;
    assert!(account::status(a).joined.is_empty(), "no news for whoever allowed it");
    token(a.admit(&machine(&other.id()), "b", None).await);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn what_nobody_allowed_waits_on_every_other_computer_until_one_does() {
    let (_cluster, node, service, _link) = one().await;
    let state = &node.state;
    let (phone, scanned) = (Phone::new("p1"), Phone::new("p2"));
    service.add_machine("first", &MachineKeys::generate(), &[5u8; 32]);
    service.add_phone(&phone);
    service.add_phone(&scanned);
    service.mark_unconfirmed("first");
    service.mark_unconfirmed("p2");
    hear(&service, state).await;
    assert!(!account::status(state).require_approval);
    token(state.admit(&device(&phone), "Pixel", None).await);
    let code_of = code(state.admit(&machine("first"), "first", None).await);
    code(state.admit(&device(&scanned), "Pixel", None).await);
    assert!(state.host_key("first").is_ok(), "others reach it");

    let yes = ConnectDecideParams { device_id: "first".into(), allow: true, code: Some(code_of) };
    call::<ConnectDecide>(state, yes).await.unwrap();
    token(state.admit(&machine("first"), "first", None).await);
    eventually("the others are told", WAIT, || service.calls("POST /v1/machines/first/confirm") == 1).await;
    hear(&service, state).await;
    assert!(account::status(state).machines.iter().all(|machine| !machine.unconfirmed));

    // One that isn't confirmed itself lets in whom it likes, and tells nobody that it did.
    service.mark_unconfirmed(&node.id());
    hear(&service, state).await;
    let shown = code(state.admit(&device(&scanned), "Pixel", None).await);
    call::<ConnectDecide>(state, ConnectDecideParams { device_id: "p2".into(), allow: true, code: Some(shown) }).await.unwrap();
    token(state.admit(&device(&scanned), "Pixel", None).await);
    account::tick(state).await;
    assert_eq!(service.calls("POST /v1/devices/p2/confirm"), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_sign_in_that_ended_says_why_and_can_be_repeated() {
    let cluster = Cluster::alone("a");
    let node = cluster.start("a", false).await;
    let service = Service::start().await;
    let state = &node.state;
    state.connect.use_service(&service.url);
    call::<ConnectSignInStart>(state, Default::default()).await.unwrap();
    service.fail_logins("expired");
    service.approve(ACCOUNT).await;
    let status = until(state, "it expired", |status| status.problem.is_some()).await;
    assert_eq!((status.state, status.problem.unwrap().kind), (ConnectState::SignedOut, ProblemKind::SignInExpired));

    let first = call::<ConnectSignInStart>(state, Default::default()).await.unwrap();
    assert!(account::status(state).problem.is_none());
    state.connect.advance(Duration::from_secs(11 * 60));
    // By this computer's clock the first one is over, whatever the service says.
    let second = call::<ConnectSignInStart>(state, Default::default()).await.unwrap();
    assert_ne!(first.url, second.url);

    service.break_with(Some((StatusCode::BAD_GATEWAY, "down")));
    call::<ConnectSignInCancel>(state, Empty {}).await.unwrap();
    service.break_with(Some((StatusCode::FORBIDDEN, "sign_up_off")));
    let error = call::<ConnectSignInStart>(state, Default::default()).await.unwrap_err();
    assert_eq!(kind_of(&error), ProblemKind::Permission);
    state.connect.use_service("http://127.0.0.1:1");
    let error = call::<ConnectSignInStart>(state, Default::default()).await.unwrap_err();
    assert_eq!(kind_of(&error), ProblemKind::ConnectOffline);
    assert!(!error.message.contains("127.0.0.1") && !error.message.contains("offline"), "{}", error.message);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_wrong_clock_is_no_removal_and_a_removal_is_noticed() {
    let (_cluster, node, service, link) = one().await;
    let state = &node.state;
    service.set_ahead(3600, false);
    assert!(state.link_ticket().await.is_ok(), "signed again with the service's time");
    service.set_ahead(0, false);
    assert!(state.link_ticket().await.is_ok());
    // Where the right time can't be learned, a person has to set the clock.
    service.set_ahead(3600, true);
    assert_eq!(state.link_ticket().await.err().unwrap().code, "clock");
    let status = account::status(state);
    assert!(status.account.is_some() && status.problem.unwrap().title.unwrap().contains("clock"));
    service.set_ahead(0, false);
    state.link_state(LinkState::Online);

    let phone = Phone::new("p1");
    service.add_phone(&phone);
    hear(&service, state).await;
    let held = token(state.admit(&device(&phone), "Pixel", None).await);
    service.drop_entry(&node.id());
    assert_eq!(state.link_ticket().await.err().unwrap().code, "unauthorized");
    let status = account::status(state);
    assert_eq!((status.state, status.problem.unwrap().kind), (ConnectState::SignedOut, ProblemKind::ConnectRemoved));
    assert!(state.own_key().is_none() && !node.root.join("network/connect.key").exists());
    assert!(!works(state, &held), "what came in through the account is over");
    assert!(refused(state.admit(&device(&phone), "Pixel", None).await));
    assert!(link.refreshed.load(Ordering::SeqCst) > 0);
}

// ---- who gets in ----

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_device_on_the_account_gets_in_and_holds_one_token() {
    let (_cluster, node, service, _link) = one().await;
    let state = &node.state;
    let phone = Phone::new("p1");
    assert!(state.peer_key(&device(&phone)).is_none());
    assert!(refused(state.admit(&device(&phone), "Pixel 9", None).await), "not on the account yet");
    service.add_phone(&phone);
    hear(&service, state).await;
    assert_eq!(state.peer_key(&device(&phone)), Some(phone.connect_key));

    let first = token(state.admit(&device(&phone), "Pixel 9\u{1b}[2J", None).await);
    assert_eq!((first.scopes.clone(), first.machine_id.clone()), (crate::access::paired_scopes(), node.id()));
    let listed = state.store.tokens_list().unwrap();
    assert!(listed.iter().any(|token| token.label == "Pixel 9 [2J"), "listed under the paired devices");
    state.store.token_insert(uuid::Uuid::now_v7(), "paired-by-code", "Pixel 9", &crate::access::paired_scopes()).unwrap();
    let of = |label: &str| account::paired(state).unwrap().into_iter().find(|token| token.label == label).unwrap().connect;
    assert_eq!(of("Pixel 9 [2J"), Some(TokenConnect { kind: ConnectKind::Device, id: "p1".into() }));
    assert_eq!(of("Pixel 9"), None, "a name is no proof");
    let second = token(state.admit(&device(&phone), "Pixel 9", None).await);
    assert!(!works(state, &first) && works(state, &second));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn with_approval_on_a_new_device_waits_for_a_person() {
    let (_cluster, node, service, _link) = one().await;
    let state = &node.state;
    require_approval(state, true).await;
    let (phone, other) = (Phone::new("p1"), Phone::new("p2"));
    service.add_phone(&phone);
    service.add_phone(&other);
    hear(&service, state).await;

    let asked = code(state.admit(&device(&phone), "Pixel 9", None).await);
    assert!(asked.len() == 4 && asked.bytes().all(|byte| byte.is_ascii_digit()));
    assert_eq!(code(state.admit(&device(&phone), "Pixel 9", None).await), asked, "the same code when it asks again");
    let waiting = account::status(state).waiting;
    assert_eq!((waiting.len(), waiting[0].device_id.as_str(), waiting[0].code.as_str()), (1, "p1", asked.as_str()));

    let open = tokio::spawn({
        let (state, peer) = (state.clone(), device(&phone));
        async move { state.wait_admission(&peer).await }
    });
    // Its code outlives the ten minutes while the device still waits.
    eventually("the request is open", WAIT, || state.connect.open_waits() == 1).await;
    state.connect.advance(Duration::from_secs(11 * 60));
    account::tick(state).await;
    assert_eq!(account::status(state).waiting[0].code, asked);
    call::<ConnectDecide>(state, ConnectDecideParams { device_id: "p1".into(), allow: true, code: None }).await.unwrap();
    assert!(works(state, &token(open.await.unwrap())));
    assert!(account::status(state).waiting.is_empty());
    token(state.admit(&device(&phone), "Pixel 9", None).await);

    code(state.admit(&device(&other), "Other", None).await);
    call::<ConnectDecide>(state, ConnectDecideParams { device_id: "p2".into(), allow: false, code: None }).await.unwrap();
    assert!(refused(state.wait_admission(&device(&other)).await));
    assert!(refused(state.admit(&device(&other), "Other", None).await), "a no counts for a while");
    let gone = call::<ConnectDecide>(state, ConnectDecideParams { device_id: "p2".into(), allow: true, code: None }).await.unwrap_err();
    assert_eq!(kind_of(&gone), ProblemKind::NotFound);
    state.connect.advance(Duration::from_secs(11 * 60));
    code(state.admit(&device(&other), "Other", None).await);
    // Nobody waits on that one, so the question runs out by itself.
    state.connect.advance(Duration::from_secs(11 * 60));
    account::tick(state).await;
    assert!(account::status(state).waiting.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_scanned_link_lets_one_device_in_within_five_minutes() {
    let (_cluster, node, service, _link) = one().await;
    let state = &node.state;
    require_approval(state, true).await;
    let link = scan(state).await;
    assert_eq!(
        (link["v"].as_str(), link["s"].as_str(), link["m"].as_str()),
        (Some("1"), Some(service.url.as_str()), Some(node.id().as_str()))
    );
    assert_eq!(link["k"].as_str(), Some(node.membership().keys().signing_public_b64().as_str()));
    let secret = link["x"].as_str().unwrap();
    assert_eq!(URL_SAFE_NO_PAD.decode(secret).unwrap().len(), 16);

    let (phone, thief) = (Phone::new("p1"), Phone::new("p2"));
    service.redeem_phone(link["i"].as_str().unwrap(), &phone).unwrap();
    service.add_phone(&thief);
    hear(&service, state).await;
    for wrong in ["", "x", &secret[1..], link["i"].as_str().unwrap()] {
        code(state.admit(&device(&thief), "Thief", Some(wrong)).await);
    }
    token(state.admit(&device(&phone), "Pixel", Some(secret)).await);
    code(state.admit(&device(&thief), "Thief", Some(secret)).await);
    token(state.admit(&device(&phone), "Pixel", None).await);

    let late = scan(state).await;
    state.connect.advance(Duration::from_secs(5 * 60 + 1));
    code(state.admit(&device(&thief), "Thief", late["x"].as_str()).await);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn whoever_signs_in_is_told_about_once_and_an_invited_device_not_at_all() {
    let (_cluster, node, service, _link) = one().await;
    let state = &node.state;
    let names = || account::status(state).joined.into_iter().map(|new| new.id).collect::<Vec<_>>();
    service.add_phone(&Phone::new("p1"));
    hear(&service, state).await;
    hear(&service, state).await;
    assert_eq!(names(), ["p1"]);
    call::<ConnectSet>(state, ConnectSetParams { seen: vec!["p1".into()], ..Default::default() }).await.unwrap();
    hear(&service, state).await;
    assert!(names().is_empty());

    // Two sign in while a code is shown. Which one scanned it is clear only when it comes with the secret.
    let link = scan(state).await;
    let invited = Phone::new("p2");
    service.redeem_phone(link["i"].as_str().unwrap(), &invited).unwrap();
    service.add_phone(&Phone::new("p3"));
    hear(&service, state).await;
    assert!(names().is_empty());
    token(state.admit(&device(&invited), "Pixel", link["x"].as_str()).await);
    assert_eq!(names(), ["p3"]);

    // A code nobody used: whoever signed in is told about when it runs out.
    scan(state).await;
    service.add_phone(&Phone::new("p4"));
    hear(&service, state).await;
    assert_eq!(names(), ["p3"]);
    state.connect.advance(Duration::from_secs(5 * 60 + 1));
    account::tick(state).await;
    assert_eq!(names(), ["p3", "p4"]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_lying_service_gets_nobody_in_while_approval_is_on() {
    let (_cluster, node, service, link) = one().await;
    let state = &node.state;
    require_approval(state, true).await;
    let phone = Phone::new("p1");
    service.add_phone(&phone);
    hear(&service, state).await;
    code(state.admit(&device(&phone), "Pixel", None).await);
    call::<ConnectDecide>(state, ConnectDecideParams { device_id: "p1".into(), allow: true, code: None }).await.unwrap();
    let held = token(state.admit(&device(&phone), "Pixel", None).await);

    // A device nobody listed.
    assert!(refused(state.admit(&device(&Phone::new("ghost")), "Ghost", None).await));
    // A new device of the service's own making waits like any other.
    service.add_phone(&Phone::new("made-up"));
    hear(&service, state).await;
    code(state.admit(&PeerId { kind: PeerKind::Device, id: "made-up".into() }, "Pixel", None).await);
    // An older list, another account's, one without this machine, and nonsense: the last good one stays.
    let good = service.directory();
    let mut old = good.clone();
    old["revision"] = json!(1);
    old["devices"] = json!([]);
    let mut foreign = good.clone();
    foreign["account"]["id"] = json!("1");
    let mut without = good.clone();
    without["revision"] = json!(999);
    without["machines"] = json!([]);
    without["devices"] = json!([]);
    for lie in [old, foreign, without, json!("nonsense"), Value::Null] {
        Accounts::directory(state, lie).await;
    }
    assert!(works(state, &held) && state.peer_key(&device(&phone)) == Some(phone.connect_key));
    // The approved device's id with the service's own key: it is another device, and the real one's token is over.
    let forged = B64.encode([9u8; 32]);
    service.lie(move |directory| directory["devices"][1]["connect_key"] = json!(forged));
    assert_eq!(service.directory()["devices"][1]["id"], "p1");
    service.add_phone(&Phone::new("p9"));
    hear(&service, state).await;
    assert_eq!(state.peer_key(&device(&phone)), Some([9; 32]));
    code(state.admit(&device(&phone), "Pixel", None).await);
    assert!(!works(state, &held) && link.ended("p1"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_machine_with_another_key_is_refused_out_loud() {
    let (_cluster, node, service, _link) = one().await;
    let state = &node.state;
    // Another computer signs in on the same account.
    let (studio, connect_key) = (MachineKeys::generate(), [5u8; 32]);
    let entry = |keys: &MachineKeys, connect_key: [u8; 32], certified: [u8; 32]| {
        json!({ "id": "studio", "name": "Studio", "os": "macos", "signing_key": keys.signing_public_b64(), "connect_key": B64.encode(connect_key),
            "cert": B64.encode(keys.sign(&super::directory::cert_message("studio", &certified))), "online": true,
            "added_at": "2027-01-02T00:00:00Z", "last_active_at": "2027-01-02T00:00:00Z" })
    };
    let list = |entry: Value| {
        let mut directory = service.directory();
        directory["machines"].as_array_mut().unwrap().push(entry);
        directory
    };
    Accounts::directory(state, list(entry(&studio, connect_key, connect_key))).await;
    assert_eq!(state.host_key("studio").ok().unwrap().connect_key, connect_key);
    let held = token(state.admit(&machine("studio"), "Studio", None).await);

    let stranger = MachineKeys::generate();
    for lie in [entry(&stranger, connect_key, connect_key), entry(&studio, [6; 32], connect_key)] {
        Accounts::directory(state, list(lie)).await;
        assert_eq!(state.host_key("studio").err().unwrap().code, "key_changed");
        assert_eq!(state.host_ticket("studio").await.err().unwrap().code, "key_changed");
        assert!(state.peer_key(&machine("studio")).is_none());
        assert!(refused(state.admit(&machine("studio"), "Studio", None).await));
        let problem = account::status(state).problem.unwrap();
        assert_eq!(problem.kind, ProblemKind::MachineKeyChanged);
        assert!(problem.title.unwrap().starts_with("Studio "));
        assert!(works(state, &held), "a lie about a machine doesn't end what the real one holds");
    }
    Accounts::directory(state, list(entry(&studio, connect_key, connect_key))).await;
    assert!(account::status(state).problem.is_none());

    // Leaving it out for a while doesn't make the service free to name another key.
    hear(&service, state).await;
    Accounts::directory(state, list(entry(&stranger, connect_key, connect_key))).await;
    assert_eq!(state.host_key("studio").err().unwrap().code, "key_changed");
    // A person removing it does.
    call::<ConnectRemove>(state, ConnectRemoveParams { kind: ConnectKind::Machine, id: "studio".into() }).await.unwrap();
    Accounts::directory(state, list(entry(&stranger, [7; 32], [7; 32]))).await;
    assert_eq!(state.host_key("studio").ok().unwrap().connect_key, [7; 32]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_service_cannot_try_keys_until_the_code_is_the_one_on_the_phone() {
    let (_cluster, node, service, _link) = one().await;
    let state = &node.state;
    require_approval(state, true).await;
    let phone = Phone::new("p1");
    service.add_phone(&phone);
    hear(&service, state).await;
    let shown = code(state.admit(&device(&phone), "Pixel", None).await);
    let listed = service.directory();
    // Another key under the phone's name, and it asks in the phone's place.
    let swap = async |tried: u8| {
        let mut lie = listed.clone();
        lie["devices"][0]["connect_key"] = json!(B64.encode([tried; 32]));
        Accounts::directory(state, lie).await;
        state.admit(&device(&phone), "Pixel", None).await
    };
    let mut asked = 1;
    while matches!(swap(asked).await, Admission::Waiting { .. }) {
        asked += 1;
        assert!(asked < 100, "it goes on");
    }
    assert!(asked >= 32, "{asked}");
    state.connect.advance(Duration::from_secs(10 * 60 + 1));
    let other = code(swap(200).await);

    // A yes to the code on the phone is none for what waits under its name now.
    if other != shown {
        let yes = |code: &str| ConnectDecideParams { device_id: "p1".into(), allow: true, code: Some(code.into()) };
        assert_eq!(kind_of(&call::<ConnectDecide>(state, yes(&shown)).await.unwrap_err()), ProblemKind::NotFound);
        call::<ConnectDecide>(state, yes(&other)).await.unwrap();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn whoever_got_in_is_told_about_also_when_it_left_again() {
    let (_cluster, node, service, _link) = one().await;
    let state = &node.state;
    let names = || account::status(state).joined.into_iter().map(|new| new.id).collect::<Vec<_>>();
    let (thief, other, mine) = (Phone::new("thief"), Phone::new("other"), Phone::new("mine"));
    for phone in [&thief, &other, &mine] {
        service.add_phone(phone);
    }
    hear(&service, state).await;
    let held = token(state.admit(&device(&thief), "Pixel", None).await);
    token(state.admit(&device(&mine), "Pixel", None).await);
    // It takes itself off the account. One that never got in leaves nothing to tell.
    service.drop_entry("thief");
    service.drop_entry("other");
    hear(&service, state).await;
    assert!(!works(state, &held));
    assert_eq!(names(), ["mine", "thief"]);
    // What the person removes is no news to them.
    call::<ConnectRemove>(state, ConnectRemoveParams { kind: ConnectKind::Device, id: "mine".into() }).await.unwrap();
    hear(&service, state).await;
    assert_eq!(names(), ["thief"]);
    call::<ConnectSet>(state, ConnectSetParams { seen: vec!["thief".into()], ..Default::default() }).await.unwrap();
    assert!(names().is_empty());
}

// ---- removal ----

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_removed_device_is_out_at_once_and_may_sign_in_again() {
    let (_cluster, node, service, link) = one().await;
    let state = &node.state;
    require_approval(state, true).await;
    let phone = Phone::new("p1");
    service.add_phone(&phone);
    hear(&service, state).await;
    code(state.admit(&device(&phone), "Pixel", None).await);
    call::<ConnectDecide>(state, ConnectDecideParams { device_id: "p1".into(), allow: true, code: None }).await.unwrap();
    let held = token(state.admit(&device(&phone), "Pixel", None).await);

    // The service can't be reached: the error says so, and the device is out all the same.
    service.break_with(Some((StatusCode::BAD_GATEWAY, "down_for_now")));
    let params = || ConnectRemoveParams { kind: ConnectKind::Device, id: "p1".into() };
    call::<ConnectRemove>(state, params()).await.unwrap_err();
    assert!(!works(state, &held) && link.ended("p1") && state.peer_key(&device(&phone)).is_none());
    assert!(refused(state.admit(&device(&phone), "Pixel", None).await));
    service.break_with(None);
    call::<ConnectRemove>(state, params()).await.unwrap();
    assert!(account::status(state).devices.is_empty());
    assert_eq!(kind_of(&call::<ConnectRemove>(state, params()).await.unwrap_err()), ProblemKind::NotFound);

    // It signs in again with the keys it has: a new device, which needs a new yes.
    service.add_phone(&phone);
    hear(&service, state).await;
    code(state.admit(&device(&phone), "Pixel", None).await);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn revoking_its_token_under_devices_keeps_it_out_too() {
    let (_cluster, node, service, _link) = one().await;
    let state = &node.state;
    let phone = Phone::new("p1");
    service.add_phone(&phone);
    hear(&service, state).await;
    let held = token(state.admit(&device(&phone), "Pixel", None).await);
    let id = crate::auth::authenticate(&state.store, &held.token).unwrap().unwrap().token_id;
    let admin = Client::connect(&Endpoint { url: node.ws_url(), token: node.device_token(&Scope::ALL) }).await.unwrap();
    admin.call::<TokensRevoke>(TokensRevokeParams { token_id: id }).await.unwrap();
    assert!(!works(state, &held));
    assert!(refused(state.admit(&device(&phone), "Pixel", None).await));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn signing_out_works_offline_and_the_service_hears_later() {
    let (_cluster, node, service, _link) = one().await;
    let state = &node.state;
    let phone = Phone::new("p1");
    service.add_phone(&phone);
    hear(&service, state).await;
    let held = token(state.admit(&device(&phone), "Pixel", None).await);
    service.break_with(Some((StatusCode::BAD_GATEWAY, "down")));
    call::<ConnectSignOut>(state, Empty {}).await.unwrap();
    let status = account::status(state);
    assert_eq!((status.state, status.account, status.problem), (ConnectState::SignedOut, None, None));
    assert!(state.own_key().is_none() && !works(state, &held) && service.lists_machine(&node.id()));
    service.break_with(None);
    state.connect.advance(Duration::from_secs(6 * 60));
    account::tick(state).await;
    assert!(!service.lists_machine(&node.id()));

    sign_in(&service, state).await;
    call::<ConnectAccountDelete>(state, Empty {}).await.unwrap();
    assert_eq!(account::status(state).state, ConnectState::SignedOut);
    assert_eq!(kind_of(&call::<ConnectInvite>(state, Empty {}).await.unwrap_err()), ProblemKind::SignedOut);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn leaving_is_no_removal_when_the_link_hears_first() {
    let (_cluster, node, service, _link) = one().await;
    let state = &node.state;
    let link = state.clone();
    service.when_leaving(move || link.link_state(LinkState::Stopped { code: 4003 }));
    call::<ConnectSignOut>(state, Empty {}).await.unwrap();
    let status = account::status(state);
    assert_eq!((status.state, status.problem), (ConnectState::SignedOut, None));
    assert!(!service.lists_machine(&node.id()));
    sign_in(&service, state).await;
    call::<ConnectAccountDelete>(state, Empty {}).await.unwrap();
    assert_eq!(account::status(state).problem, None);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_link_says_how_things_are_and_off_means_off() {
    let (_cluster, node, service, link) = one().await;
    let state = &node.state;
    state.link_state(LinkState::Online);
    assert_eq!(account::status(state).state, ConnectState::Online);
    for (code, kind) in
        [(4004, ProblemKind::ConnectPersonLimit), (4005, ProblemKind::ConnectServiceLimit), (4006, ProblemKind::ConnectRelayOff)]
    {
        state.link_state(LinkState::Stopped { code });
        let status = account::status(state);
        let problem = status.problem.unwrap();
        assert_eq!((status.state, problem.kind), (ConnectState::Stopped, kind));
        assert!(problem.hint.unwrap().contains("Your threads keep running"));
        if kind != ProblemKind::ConnectRelayOff {
            let at: chrono::DateTime<chrono::Utc> = serde_json::from_value(problem.action.unwrap().params.unwrap()["at"].clone()).unwrap();
            assert!(at > chrono::Utc::now() && at.timestamp() % 86_400 == 0);
        }
    }
    // "Try again" doesn't wait for the next day.
    let before = link.refreshed.load(Ordering::SeqCst);
    call::<ConnectSet>(state, ConnectSetParams { try_again: true, ..Default::default() }).await.unwrap();
    assert!(link.refreshed.load(Ordering::SeqCst) == before + 1 && account::status(state).problem.is_none());
    state.link_state(LinkState::Online);
    assert!(account::status(state).problem.is_none());
    // One call that fails while the link holds is no news.
    service.break_with(Some((StatusCode::BAD_GATEWAY, "unavailable")));
    assert_eq!(state.link_ticket().await.err().unwrap().code, "unavailable");
    assert!(account::status(state).problem.is_none());
    service.break_with(None);

    let phone = Phone::new("p1");
    service.add_phone(&phone);
    hear(&service, state).await;
    call::<ConnectSet>(state, ConnectSetParams { allowed: Some(false), ..Default::default() }).await.unwrap();
    assert_eq!(account::status(state).state, ConnectState::Off);
    assert!(state.own_key().is_none() && refused(state.admit(&device(&phone), "Pixel", None).await));
    assert_eq!(kind_of(&call::<ConnectSignInStart>(state, Default::default()).await.unwrap_err()), ProblemKind::Permission);
    // A whole settings document, as the app saves it, changes neither.
    let mut document = state.settings.get();
    document.connect = ConnectSettings { allowed: true, require_approval: true };
    let saved = state.settings.replace(document, None).unwrap();
    assert_eq!(saved.connect, ConnectSettings { allowed: false, require_approval: false });
    call::<ConnectSet>(state, ConnectSetParams { allowed: Some(true), ..Default::default() }).await.unwrap();
    token(state.admit(&device(&phone), "Pixel", None).await);

    state.link_state(LinkState::Stopped { code: 4003 });
    assert_eq!(account::status(state).problem.unwrap().kind, ProblemKind::ConnectRemoved);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_desktop_hears_why_another_computer_is_out_of_reach() {
    let (_cluster, node, service, _link) = one().await;
    let state = &node.state;
    service.add_machine("studio", &MachineKeys::generate(), &[5u8; 32]);
    hear(&service, state).await;
    let why = |code: &str, shown| {
        let problem = account::no_grant(state, "studio", &ConnectError::new(code), shown).problem().unwrap();
        (problem.kind, problem.title.unwrap())
    };
    let waiting = account::no_grant(state, "studio", &ConnectError::new("waiting"), Some("0417"));
    assert_eq!(waiting.data.as_ref().unwrap()["code"], "0417");
    assert_eq!(why("waiting", Some("0417")), (ProblemKind::WaitingForApproval, "Allow this computer on studio".into()));
    assert_eq!(why("refused", None), (ProblemKind::Permission, "studio doesn't let this computer in".into()));
    assert_eq!(why("key_changed", None).0, ProblemKind::MachineKeyChanged);
    assert_eq!(why("person_limit", None).0, ProblemKind::ConnectPersonLimit);
    assert_eq!(why("removed", None).0, ProblemKind::ConnectRemoved);
    // Whose connection it is depends on whether this computer has one.
    assert_eq!(why("offline", None).0, ProblemKind::ConnectOffline);
    state.link_state(LinkState::Online);
    assert_eq!(why("offline", None), (ProblemKind::Offline, "studio can't be reached right now".into()));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn looking_at_an_old_list_asks_for_a_new_one() {
    let (_cluster, node, service, _link) = one().await;
    let state = &node.state;
    let (studio, connect_key) = (MachineKeys::generate(), [5u8; 32]);
    service.add_machine("studio", &studio, &connect_key);
    hear(&service, state).await;
    state.link_state(LinkState::Online);
    let look = || call::<ConnectStatusMethod>(state, Empty {});
    look().await.unwrap();
    eventually("asked once", WAIT, || service.calls("GET /v1/directory") == 1).await;
    service.set_online("studio");
    look().await.unwrap();
    assert!(!look().await.unwrap().machines.iter().any(|machine| machine.online && !machine.this_machine), "it was fresh");
    state.connect.advance(Duration::from_secs(61));
    look().await.unwrap();
    until(state, "studio came online", |status| status.machines.iter().any(|machine| machine.online && !machine.this_machine)).await;
    assert_eq!(service.calls("GET /v1/directory"), 2);
    // Without the link nobody says what changed, so a look a few seconds later asks again.
    state.link_state(LinkState::Connecting);
    state.connect.advance(Duration::from_secs(4));
    look().await.unwrap();
    eventually("asked sooner", WAIT, || service.calls("GET /v1/directory") == 3).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn clients_read_with_one_scope_and_change_with_another() {
    let (_cluster, node, _service, _link) = one().await;
    let reader = Client::connect(&Endpoint { url: node.ws_url(), token: node.device_token(&[Scope::NetworkRead]) }).await.unwrap();
    assert!(reader.call::<ConnectStatusMethod>(Empty {}).await.unwrap().account.is_some());
    assert!(reader.call::<ConnectInvite>(Empty {}).await.is_err());
    assert!(reader.call::<ConnectSet>(ConnectSetParams { require_approval: Some(false), ..Default::default() }).await.is_err());
    hears_changes(&node, &reader).await;
    let nobody = Client::connect(&Endpoint { url: node.ws_url(), token: node.device_token(&[Scope::OrchestrationRead]) }).await.unwrap();
    assert!(nobody.call::<ConnectStatusMethod>(Empty {}).await.is_err());
    // No client may play another machine.
    let admin = Client::connect(&Endpoint { url: node.ws_url(), token: node.device_token(&Scope::ALL) }).await.unwrap();
    assert!(admin.call::<PeerConnectOffer>(PeerConnectOfferParams { sealed: String::new() }).await.is_err());
}

/// `connect.changed` carries the whole status.
async fn hears_changes(node: &Node, reader: &Client) {
    use futures::StreamExt;
    node.state.link_state(LinkState::Online);
    let mut heard = reader.notifications.lock().await;
    let next = async {
        loop {
            let notification = heard.next().await.expect("still connected");
            if notification.method == CONNECT_CHANGED_NOTIFICATION {
                break serde_json::from_value::<ConnectStatus>(notification.params).unwrap();
            }
        }
    };
    let status = tokio::time::timeout(WAIT, next).await.expect("connect.changed");
    assert_eq!(status, account::status(&node.state));
}

// ---- the network ----

/// `to` hears what `from` decided, as when it comes back after a while.
fn catch_up(from: &Node, to: &Node) {
    to.state.network.apply_remote(None, from.membership().ops_since(&to.membership().op_ids())).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn one_answer_counts_for_every_member_also_for_one_that_was_away() {
    let specs = [NodeSpec::owner("a"), NodeSpec::owner("b"), NodeSpec::owner("c")];
    let Some(cluster) = Cluster::new(&specs) else { return };
    let (a, b, c) = (cluster.start("a", false).await, cluster.start("b", false).await, cluster.start("c", false).await);
    // c asks for approval by itself before it meets the others.
    require_approval(&c.state, true).await;
    cluster.form(&a, &[&b, &c], JoinVia::Auto).await;
    let service = Service::start().await;
    for node in [&a, &b] {
        sign_in(&service, &node.state).await;
    }
    let phone = Phone::new("p1");
    service.add_phone(&phone);
    hear(&service, &a.state).await;
    hear(&service, &b.state).await;
    assert!(account::status(&a.state).machines.iter().all(|machine| machine.member));

    // The stricter answer counts when they meet, and then whoever changes it.
    account::tick(&c.state).await;
    catch_up(&c, &a);
    catch_up(&c, &b);
    account::tick(&a.state).await;
    assert!(account::status(&a.state).require_approval && a.state.settings.get().connect.require_approval);
    code(a.state.admit(&device(&phone), "Pixel", None).await);
    code(b.state.admit(&device(&phone), "Pixel", None).await);

    call::<ConnectDecide>(&a.state, ConnectDecideParams { device_id: "p1".into(), allow: true, code: None }).await.unwrap();
    let on_a = token(a.state.admit(&device(&phone), "Pixel", None).await);
    code(b.state.admit(&device(&phone), "Pixel", None).await);
    catch_up(&a, &b);
    let on_b = token(b.state.admit(&device(&phone), "Pixel", None).await);

    // Removed on a while b is away: b still has its old list, and refuses as soon as it hears from a.
    let recorder = Arc::new(Recorder::default());
    b.state.connect.attach_link(&recorder);
    call::<ConnectRemove>(&a.state, ConnectRemoveParams { kind: ConnectKind::Device, id: "p1".into() }).await.unwrap();
    assert!(!works(&a.state, &on_a) && works(&b.state, &on_b));
    catch_up(&a, &b);
    assert!(!works(&b.state, &on_b));
    assert!(refused(b.state.admit(&device(&phone), "Pixel", None).await));
    account::tick(&b.state).await;
    assert!(recorder.ended("p1"));
    // c isn't on the account and knows it as a revoked device all the same.
    catch_up(&a, &c);
    assert_eq!(c.membership().projection().revoked_devices.len(), 1);

    require_approval(&b.state, false).await;
    catch_up(&b, &c);
    account::tick(&c.state).await;
    assert!(!account::status(&c.state).require_approval);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_machine_the_network_removed_gets_nowhere_through_the_account() {
    let Some(cluster) = Cluster::new(&[NodeSpec::owner("a"), NodeSpec::owner("b")]) else { return };
    let (a, b) = (cluster.start("a", false).await, cluster.start("b", false).await);
    cluster.form(&a, &[&b], JoinVia::Auto).await;
    let service = Service::start().await;
    sign_in(&service, &a.state).await;
    sign_in(&service, &b.state).await;
    hear(&service, &a.state).await;
    require_approval(&a.state, true).await;
    let held = token(a.state.admit(&machine(&b.id()), "b", None).await);
    assert!(a.state.host_key(&b.id()).is_ok(), "a member needs no approval");
    crate::network::removal::remove(&a.state, &b.id(), true, &[]).await.unwrap();
    assert!(!works(&a.state, &held));
    assert!(a.state.peer_key(&machine(&b.id())).is_none() && a.state.host_key(&b.id()).is_err());
    assert!(refused(a.state.admit(&machine(&b.id()), "b", None).await));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn members_are_offered_the_account_unless_they_left_or_may_not() {
    let specs = [NodeSpec::owner("a"), NodeSpec::owner("b"), NodeSpec::owner("c"), NodeSpec::owner("d")];
    let Some(cluster) = Cluster::new(&specs) else { return };
    let mut nodes = Vec::new();
    for spec in &specs {
        nodes.push(cluster.start(&spec.name, true).await);
    }
    let [a, b, c, d] = nodes.as_slice() else { unreachable!() };
    cluster.form(a, &[b, c, d], JoinVia::Auto).await;
    let service = Service::start().await;
    for node in [b, c, d] {
        node.state.connect.use_service(&service.url);
    }
    sign_in(&service, &c.state).await;
    call::<ConnectSignOut>(&c.state, Empty {}).await.unwrap();
    call::<ConnectSet>(&d.state, ConnectSetParams { allowed: Some(false), ..Default::default() }).await.unwrap();
    let ready = |node: &Node| {
        linked(a, node)
            && a.state.network.peers.status(&node.id()).presence.is_some_and(|p| p.features.iter().any(|f| f == features::CONNECT_V1))
            && a.membership().digest() == node.membership().digest()
    };
    for node in [b, c, d] {
        eventually("everyone is connected and agrees", WAIT, || ready(node)).await;
    }

    sign_in(&service, &a.state).await;
    account::offer_to_members(&a.state).await;
    assert!(account::status(&b.state).account.is_some(), "b took it");
    assert_eq!(account::status(&c.state).state, ConnectState::SignedOut, "c left on purpose");
    assert_eq!(account::status(&d.state).state, ConnectState::Off);
    assert!(service.lists_machine(&b.id()) && !service.lists_machine(&c.id()) && !service.lists_machine(&d.id()));
    assert_eq!(service.calls("POST /v1/invites"), 2, "nothing was made for the one that left");
    hear(&service, &a.state).await;
    assert!(account::status(&a.state).joined.is_empty(), "this machine brought it in itself");
    account::offer_to_members(&a.state).await;
    assert_eq!(service.calls("POST /v1/invites"), 2, "and nobody is asked twice");

    // Removed by a person, b isn't brought back by the next offer.
    call::<ConnectRemove>(&a.state, ConnectRemoveParams { kind: ConnectKind::Machine, id: b.id() }).await.unwrap();
    b.state.link_state(LinkState::Stopped { code: 4003 });
    a.state.connect.advance(Duration::from_secs(48 * 60 * 60));
    account::offer_to_members(&a.state).await;
    assert!(!service.lists_machine(&b.id()) && account::status(&b.state).account.is_none());
    // Somebody signing in on it makes it one of them again.
    sign_in(&service, &b.state).await;
    assert!(service.lists_machine(&b.id()));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_offer_from_a_paused_member_or_for_another_machine_is_worth_nothing() {
    let Some(cluster) = Cluster::new(&[NodeSpec::owner("a"), NodeSpec::owner("b")]) else { return };
    let (a, b) = (cluster.start("a", false).await, cluster.start("b", false).await);
    cluster.form(&a, &[&b], JoinVia::Auto).await;
    let service = Service::start().await;
    b.state.connect.use_service(&service.url);
    let seal = |to: &str, service: &str| {
        let plain = json!({ "invite": "invite1", "service": service }).to_string();
        let context = format!("kybern-connect-offer-v1\0{}\0{to}", a.id());
        let key = b.membership().keys().sealing_public();
        PeerConnectOfferParams { sealed: B64.encode(crate::secret_store::seal(&key, context.as_bytes(), plain.as_bytes()).unwrap()) }
    };
    assert!(account::take_offer(&b.state, &a.id(), seal("someone-else", &service.url)).await.is_err());
    assert!(account::take_offer(&b.state, &a.id(), seal(&b.id(), "http://evil.example.com")).await.is_err());
    assert!(account::take_offer(&b.state, "stranger", seal(&b.id(), &service.url)).await.is_err());
    // An invite the service doesn't know.
    let answer = account::take_offer(&b.state, &a.id(), seal(&b.id(), &service.url)).await.unwrap();
    assert_eq!(answer.outcome, ConnectOfferOutcome::Failed);
    b.membership().set(&format!("machine.{}.paused", a.id()), json!(true)).unwrap();
    assert!(account::take_offer(&b.state, &a.id(), seal(&b.id(), &service.url)).await.is_err());
    assert!(account::status(&b.state).account.is_none());
}
