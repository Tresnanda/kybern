//! Connecting instabox in the browser, against recorded answers. Every key and token is made up, and time only moves when
//! a test lets it.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use kybern_protocol::{
    ProblemKind, SandboxConnectFlow, SandboxConnectPhase as Phase, SandboxConnectStartParams, SandboxServiceConnectParams,
    SandboxServiceDisconnectParams, SandboxServicesListParams,
};
use serde_json::{Value, json};
use tokio::sync::{Semaphore, broadcast};

use super::boat::BoatKind;
use super::browser::{Clock, start_with};
use super::connect::{connect_of, disconnect, list_of, secret_name};
use super::fake::Fake;
use super::instabox::InstaboxKind;
use crate::network::testutil::TempDir;
use crate::sandbox::service::SandboxServiceKind;
use crate::secret_store::{SecretSource, store_of};
use crate::state::AppState;

const KEY: &str = "ibk_SENTINEL0123456789abcdefghijkl";
const CLAIM: &str = "claim_SENTINEL0123456789abcdefghij";
const OLD: &str = "ibk_old0123456789abcdefghijklmnop";
const PAGE: &str = "https://dashboard.instabox.sh/claim?code=KFXR-7Q2M";
const ASK: &str = "POST /v1/auth/agent";
const POLL: &str = "POST /v1/auth/agent/token";
const ME: &str = "GET /v1/me";

/// Time that passes only in waits, and a wait ends when the test allows one more.
struct Hand {
    now: Mutex<Duration>,
    waits: Mutex<Vec<u64>>,
    allowed: Semaphore,
}

#[async_trait]
impl Clock for Hand {
    fn now(&self) -> Duration {
        *self.now.lock().unwrap()
    }

    async fn pause(&self, wait: Duration) {
        self.allowed.acquire().await.unwrap().forget();
        *self.now.lock().unwrap() += wait;
        self.waits.lock().unwrap().push(wait.as_secs());
    }
}

struct World {
    state: AppState,
    fake: Fake,
    clock: Arc<Hand>,
    told: broadcast::Receiver<SandboxConnectFlow>,
    /// Everything clients were told.
    heard: Vec<SandboxConnectFlow>,
    _dir: TempDir,
}

/// A poll that is refused, by a service that repeats what it was sent and what it is about.
fn refusal(status: u16, code: &str) -> (u16, Value) {
    let message = format!("Not with {CLAIM} or {KEY}.");
    (status, json!({ "error": { "code": code, "message": message, "retryable": code == "authorization_pending" } }))
}

/// Any other call that is refused. None of them carries the claim token.
fn refused(status: u16, code: &str) -> (u16, Value) {
    (status, json!({ "error": { "code": code, "message": format!("Not with {KEY}."), "retryable": false } }))
}

fn pending() -> (u16, Value) {
    refusal(400, "authorization_pending")
}

fn registered(page: &str) -> (u16, Value) {
    let asked = json!({
        "claimToken": CLAIM, "userCode": "KFXR-7Q2M", "verificationUri": "https://dashboard.instabox.sh/claim",
        "verificationUriComplete": page, "interval": 5, "expiresIn": 86400,
    });
    (200, asked)
}

fn approved(scopes: &[&str]) -> (u16, Value) {
    let key = json!({ "id": "k1", "name": "Kybern", "scopes": scopes });
    (200, json!({ "key": KEY, "apiKey": key, "userId": "u1", "login": "sam" }))
}

fn all() -> (u16, Value) {
    approved(&["machines:read", "machines:write", "machines:delete"])
}

fn me() -> (u16, Value) {
    (200, json!({ "login": "sam", "email": "sam@acme.example", "org": { "name": "Acme", "tier": "pro" } }))
}

impl World {
    async fn new(polls: impl IntoIterator<Item = (u16, Value)>) -> Self {
        let dir = TempDir::new("sandbox-browser");
        let state = AppState::initialize_in_memory(&crate::config::Paths::resolve(Some(dir.path().join("data"))).unwrap()).unwrap();
        let fake = Fake::start().await;
        fake.on(ASK, [registered(PAGE)]).on(POLL, polls).on(ME, [me()]);
        fake.on("GET /v1/usage", [(200, json!({ "limits": { "maxMachines": 5 } }))]);
        for call in ["DELETE /v1/machines/kybern_scope_check", "DELETE /v1/machines/kybern_scope_check/ports/1"] {
            fake.on(call, [refused(404, "not_found")]);
        }
        let clock = Arc::new(Hand { now: Mutex::default(), waits: Mutex::default(), allowed: Semaphore::new(0) });
        let told = state.sandbox_connects.subscribe();
        Self { state, fake, clock, told, heard: vec![], _dir: dir }
    }

    /// A world where time runs as fast as the flow wants.
    async fn running(polls: impl IntoIterator<Item = (u16, Value)>) -> Self {
        let world = Self::new(polls).await;
        world.clock.allowed.add_permits(1000);
        world
    }

    fn kinds(&self) -> Vec<Box<dyn SandboxServiceKind>> {
        vec![Box::new(InstaboxKind::at(&self.fake.base)), Box::new(BoatKind::at(&self.fake.base))]
    }

    fn start(&self) -> SandboxConnectFlow {
        start_with(&self.state, self.kinds(), SandboxConnectStartParams { service: "instabox".into() }, self.clock.clone()).unwrap()
    }

    /// Follow what clients are told until this.
    async fn until(&mut self, phase: Phase) -> SandboxConnectFlow {
        loop {
            let next = tokio::time::timeout(Duration::from_secs(30), self.told.recv()).await;
            let flow = next.unwrap_or_else(|_| panic!("never {phase:?}: {:?}", self.heard)).unwrap();
            self.heard.push(flow.clone());
            if flow.phase == phase {
                return flow;
            }
        }
    }

    fn secret(&self, name: &str) -> Option<String> {
        store_of(&self.state).unwrap().get(name).unwrap().map(|value| value.expose().to_string())
    }

    fn key(&self) -> Option<String> {
        self.secret(&secret_name("instabox"))
    }

    fn waiting(&self) -> Option<String> {
        self.secret("sandbox.approved_key.instabox")
    }

    fn has_old_key(&self) {
        store_of(&self.state).unwrap().put(&secret_name("instabox"), OLD, &SecretSource::Local).unwrap();
    }

    fn waits(&self) -> Vec<u64> {
        self.clock.waits.lock().unwrap().clone()
    }

    /// The title and hint of a flow that failed, which had to be plain and to keep the old key.
    async fn fails(&mut self) -> (ProblemKind, String, String) {
        self.has_old_key();
        self.start();
        let flow = self.until(Phase::Failed).await;
        assert_eq!((flow.page, flow.code, flow.connected), (None, None, None));
        assert_eq!(self.key().as_deref(), Some(OLD));
        let problem = flow.problem.unwrap();
        assert_eq!(problem.action.as_ref().unwrap().label, "Try again");
        assert!(!format!("{problem:?}").contains("SENTINEL"), "{problem:?}");
        (problem.kind, problem.title.unwrap(), problem.hint.unwrap())
    }
}

/// Everything this process logs, at every level.
#[derive(Clone, Default)]
struct Log(Arc<Mutex<Vec<u8>>>);

impl std::io::Write for Log {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().write(bytes)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[tokio::test]
async fn an_approval_connects_the_account_and_no_secret_shows() {
    let log = Log::default();
    let writer = log.clone();
    let all_levels = tracing_subscriber::fmt().with_max_level(tracing::Level::TRACE).with_ansi(false).with_writer(move || writer.clone());
    let _ = tracing::subscriber::set_global_default(all_levels.finish());

    let mut world = World::running([pending(), pending(), all()]).await;
    world.has_old_key();
    let first = world.start();
    assert_eq!((first.phase, &first.page), (Phase::Starting, &None));
    let waiting = world.until(Phase::Waiting).await;
    assert_eq!((waiting.page.as_deref(), waiting.code.as_deref()), (Some(PAGE), Some("KFXR-7Q2M")));
    let connected = world.until(Phase::Connected).await;
    assert_eq!((&connected.page, &connected.code, &connected.problem), (&None, &None, &None));
    let service = connected.connected.clone().unwrap();
    assert!(service.connected && service.connects_in_browser);
    assert_eq!(service.account.unwrap().label, "sam@acme.example");
    assert_eq!((world.key().as_deref(), world.waiting()), (Some(KEY), None));
    assert_eq!(world.waits(), [6, 6, 6]);
    assert_eq!(world.state.sandbox_connects.get(&first.id).unwrap(), connected);
    assert_eq!(world.state.sandbox_connects.running(), 0);

    // What instabox is told: the machine, the rights Kybern uses and nothing about the person.
    let asked = &world.fake.seen(ASK)[0];
    let name = asked.body["name"].as_str().unwrap();
    assert!(name.starts_with("Kybern on ") && name.len() > "Kybern on ".len(), "{name}");
    assert_eq!(asked.body, json!({ "name": name, "scopes": ["machines:read", "machines:write", "machines:delete", "images:read"] }));
    let polls = world.fake.seen(POLL);
    assert_eq!(polls.len(), 3);
    assert!(polls.iter().all(|poll| poll.body == json!({ "claimToken": CLAIM }) && poll.header("authorization").is_empty()));

    let told = serde_json::to_string(&world.heard).unwrap();
    assert!(!told.contains("SENTINEL"), "{told}");
    assert!(!format!("{:?}", world.heard).contains("KFXR"), "nor the page and the code in Debug");
    let logged = String::from_utf8_lossy(&log.0.lock().unwrap()).into_owned();
    assert!(!logged.is_empty() && !logged.contains("SENTINEL"));
}

#[tokio::test]
async fn it_asks_less_often_when_told_to() {
    let slow = || refusal(400, "slow_down");
    // The second is how OAuth words the same refusal.
    let mut world = World::running([slow(), pending(), (400, json!({ "error": "slow_down" })), pending(), all()]).await;
    world.start();
    world.until(Phase::Connected).await;
    assert_eq!(world.waits(), [6, 11, 11, 16, 16], "told now and then, it stays within seconds");
    let mut world = World::running([slow(), slow(), slow(), all()]).await;
    world.start();
    world.until(Phase::Connected).await;
    assert_eq!(world.waits(), [6, 11, 22, 44], "told again and again, it catches up");
}

#[tokio::test]
async fn a_denied_or_expired_request_says_so_and_changes_nothing() {
    let mut world = World::running([pending(), refusal(400, "access_denied")]).await;
    let denied = (ProblemKind::Permission, "Access was denied at instabox".into(), "Start again and choose Approve on the page.".into());
    assert_eq!(world.fails().await, denied);

    let expired =
        (ProblemKind::SignedOut, "The request at instabox expired".to_string(), "Start again and approve it in the browser.".to_string());
    let mut world = World::running([refusal(400, "expired_token")]).await;
    assert_eq!(world.fails().await, expired);

    // Nobody decides, and the service never says that the time is over.
    let mut world = World::running([pending()]).await;
    let (status, mut short) = registered(PAGE);
    short["expiresIn"] = json!(12);
    world.fake.on(ASK, [(status, short)]);
    assert_eq!(world.fails().await, expired);
    assert_eq!(world.waits(), [6, 6]);
}

#[tokio::test]
async fn a_key_with_fewer_rights_is_refused_without_being_used() {
    let mut world = World::running([approved(&["machines:read", "machines:write"])]).await;
    let (kind, title, hint) = world.fails().await;
    assert_eq!((kind, title.as_str()), (ProblemKind::Permission, "Kybern needs more access at instabox"));
    assert_eq!(hint, "It has to be allowed to delete machines. Start again and leave every permission on the page ticked.");
    assert_eq!((world.waiting(), world.fake.seen(ME).len()), (None, 0));

    // The answer doesn't list the rights: the account check finds out.
    let (status, mut silent) = all();
    silent.as_object_mut().unwrap().remove("apiKey");
    let mut world = World::running([(status, silent)]).await;
    world.fake.on("DELETE /v1/machines/kybern_scope_check", [refused(403, "missing_scope")]);
    let (_, title, hint) = world.fails().await;
    assert_eq!(title, "Kybern needs more access at instabox");
    assert_eq!(hint, "Start again and leave every permission on the page ticked.");
    assert_eq!(world.waiting(), None);
}

#[tokio::test]
async fn a_lost_answer_is_asked_for_again() {
    // The person approved; twice the answer with the key doesn't arrive whole.
    let mut world = World::running([pending(), (502, Value::Null), (200, json!({ "key": null })), all()]).await;
    world.start();
    world.until(Phase::Connected).await;
    assert_eq!(world.key().as_deref(), Some(KEY));
    assert_eq!(world.fake.seen(POLL).len(), 4);
}

#[tokio::test]
async fn a_service_out_of_reach_is_given_time_and_then_said() {
    // While waiting for the person.
    let mut world = World::running([pending(), refusal(503, "host_unavailable")]).await;
    let (kind, title, hint) = world.fails().await;
    assert_eq!((kind, title.as_str()), (ProblemKind::Offline, "instabox can't be reached"));
    assert_eq!(hint, "Check your connection, then try again.");
    assert_eq!(world.waits().iter().sum::<u64>(), 6 + 6 + 300);

    // Before there is a page.
    let mut world = World::running([]).await;
    world.fake.on(ASK, [refused(503, "host_unavailable")]);
    assert_eq!(world.fails().await.1, "instabox can't be reached");
    assert_eq!(world.fake.seen(ASK).len(), 3);
}

#[tokio::test]
async fn an_approved_key_is_kept_until_its_account_can_be_checked() {
    let mut world = World::running([all()]).await;
    world.fake.on(ME, [refused(503, "host_unavailable")]);
    let (_, title, hint) = world.fails().await;
    assert_eq!(title, "instabox can't be reached");
    assert_eq!(hint, "Your approval is kept. Check your connection, then try again.");
    assert_eq!(world.waiting().as_deref(), Some(KEY));

    // The next start uses it, and nobody has to approve again.
    world.fake.on(ME, [me()]);
    world.start();
    world.until(Phase::Connected).await;
    assert_eq!((world.key().as_deref(), world.waiting()), (Some(KEY), None));
    assert_eq!(world.fake.seen(ASK).len(), 1);
}

#[tokio::test]
async fn an_approved_key_that_stopped_working_makes_way_for_a_new_request() {
    let mut world = World::running([all()]).await;
    store_of(&world.state).unwrap().put("sandbox.approved_key.instabox", "ibk_revoked", &SecretSource::Local).unwrap();
    // The client reads the account and tries the two changes at once, so only the first round has refusals.
    world.fake.on(ME, [refused(401, "revoked_key"), me()]);
    world.start();
    let waiting = world.until(Phase::Waiting).await;
    assert_eq!(waiting.code.as_deref(), Some("KFXR-7Q2M"));
    world.until(Phase::Connected).await;
    assert_eq!((world.key().as_deref(), world.waiting()), (Some(KEY), None));
}

#[tokio::test]
async fn a_second_start_joins_and_cancelling_stops_the_questions() {
    let mut world = World::new([pending()]).await;
    let id = world.start().id;
    world.until(Phase::Waiting).await;
    let joined = world.start();
    assert_eq!((joined.id.as_str(), joined.phase, joined.page.as_deref()), (id.as_str(), Phase::Waiting, Some(PAGE)));
    assert_eq!((world.fake.seen(ASK).len(), world.state.sandbox_connects.running()), (1, 1));

    let canceled = world.state.sandbox_connects.cancel(&id).await.unwrap();
    assert_eq!((canceled.phase, canceled.page, canceled.code), (Phase::Canceled, None, None));
    assert_eq!((world.key(), world.waiting(), world.state.sandbox_connects.running()), (None, None, 0));
    assert_eq!(world.fake.seen(POLL).len(), 0);
    // Cancelling again changes nothing, and the next start is a new request.
    assert_eq!(world.state.sandbox_connects.cancel(&id).await.unwrap().phase, Phase::Canceled);
    assert_ne!(world.start().id, id);
}

#[tokio::test]
async fn cancelling_while_the_account_is_checked_drops_the_key() {
    let mut world = World::new([all()]).await;
    world.fake.on(ME, [refused(503, "host_unavailable")]);
    world.clock.allowed.add_permits(1);
    let id = world.start().id;
    world.until(Phase::Checking).await;
    assert_eq!(world.waiting().as_deref(), Some(KEY));
    world.state.sandbox_connects.cancel(&id).await.unwrap();
    assert_eq!((world.key(), world.waiting()), (None, None));
}

#[tokio::test]
async fn a_daemon_that_stops_ends_it_and_keeps_an_approved_key() {
    let mut world = World::new([all()]).await;
    world.fake.on(ME, [refused(503, "host_unavailable")]);
    world.clock.allowed.add_permits(1);
    world.start();
    world.until(Phase::Checking).await;
    world.state.shutdown.cancel();
    world.until(Phase::Canceled).await;
    assert_eq!(world.waiting().as_deref(), Some(KEY));
}

#[tokio::test]
async fn a_pasted_key_or_a_disconnect_ends_it() {
    let mut world = World::new([pending()]).await;
    world.start();
    world.until(Phase::Waiting).await;
    let pasted = SandboxServiceConnectParams { service: "instabox".into(), api_key: OLD.into() };
    let answer = connect_of(&world.state, &world.kinds(), pasted).await.unwrap();
    assert!(answer.service.connected);
    world.until(Phase::Canceled).await;
    assert_eq!(world.key().as_deref(), Some(OLD));

    world.start();
    world.until(Phase::Waiting).await;
    assert!(
        disconnect(&world.state, SandboxServiceDisconnectParams { service: "instabox".into(), leave_boxes: false })
            .await
            .unwrap()
            .disconnected
    );
    world.until(Phase::Canceled).await;
    assert_eq!((world.key(), world.waiting()), (None, None));
}

#[tokio::test]
async fn a_page_elsewhere_is_never_told_to_a_client() {
    let mut world = World::running([]).await;
    world.fake.on(ASK, [registered("https://instabox.sh.example.com/claim?code=KFXR-7Q2M")]);
    let (kind, title, hint) = world.fails().await;
    assert_eq!((kind, title.as_str()), (ProblemKind::Internal, "Couldn't connect instabox in the browser"));
    assert_eq!(hint, "Try again, or paste an API key instead.");
    assert!(!serde_json::to_string(&world.heard).unwrap().contains("example.com"));
}

#[tokio::test]
async fn an_account_with_too_many_keys_says_what_to_remove() {
    let mut world = World::running([refusal(403, "quota_exceeded")]).await;
    let (_, title, hint) = world.fails().await;
    assert_eq!(title, "Your instabox account has too many API keys");
    assert_eq!(hint, "Remove one you don't need at instabox, then try again.");
}

#[tokio::test]
async fn only_a_service_with_such_a_page_offers_it() {
    let world = World::new([]).await;
    let listed = list_of(&world.state, &world.kinds(), SandboxServicesListParams::default()).await.unwrap().services;
    let offers = listed.iter().map(|service| (service.id.as_str(), service.connects_in_browser)).collect::<Vec<_>>();
    assert_eq!(offers, [("instabox", true), ("boat", false)]);
    let boat = SandboxConnectStartParams { service: "boat".into() };
    let refused = start_with(&world.state, world.kinds(), boat, world.clock.clone()).unwrap_err();
    assert_eq!(refused.problem().unwrap().title.as_deref(), Some("Boat needs an API key"));
}
