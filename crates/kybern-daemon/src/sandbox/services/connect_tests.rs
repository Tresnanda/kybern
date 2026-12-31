use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;
use kybern_protocol::{
    JoinVia, ProblemKind, SandboxServiceConnectParams, SandboxServiceDisconnectParams, SandboxServicesListParams, SecretsPushState,
    ThreadId, sandbox_subjects as subjects,
};
use kybern_store::{BoxThreadRow, SandboxBoxRow};
use serde_json::{Value, json};
use uuid::Uuid;

use super::boat::BoatKind;
use super::connect::{connect_of, disconnect, list_of, open_kind, secret_name};
use super::fake::Fake;
use crate::network::harness::{Cluster, NodeSpec, WAIT, eventually, linked};
use crate::network::testutil::TempDir;
use crate::sandbox::service::{BOX_LABEL, SandboxServiceKind, ServiceErrorKind};
use crate::secret_store::store_of;
use crate::state::AppState;

const KEY: &str = "boat_SENTINEL0123456789abcdefghijklmnop";
const ID: &str = "bx_2345abcd";

fn state(dir: &TempDir) -> AppState {
    AppState::initialize_in_memory(&crate::config::Paths::resolve(Some(dir.path().join("data"))).unwrap()).unwrap()
}

/// A Boat that knows the key and says it is a trial.
async fn boat() -> (Fake, Vec<Box<dyn SandboxServiceKind>>) {
    let fake = Fake::start().await;
    fake.on("GET /me", [(200, json!({ "ok": true, "user": { "id": "u1", "login": "someone", "email": "someone@example.com" } }))]);
    fake.on("GET /limits", [(200, json!({ "ok": true, "sandboxPlanKey": "trial", "maxActiveSandboxes": 2 }))]);
    fake.on("GET /api-keys", [(200, json!({ "ok": true, "apiKeys": [] }))]);
    let kinds: Vec<Box<dyn SandboxServiceKind>> = vec![Box::new(BoatKind::at(&fake.base))];
    (fake, kinds)
}

fn refusal(status: u16, code: &str) -> (u16, Value) {
    (status, json!({ "ok": false, "status": status, "code": code, "message": format!("Not with {KEY}."), "error": { "code": code } }))
}

fn params(key: &str) -> SandboxServiceConnectParams {
    SandboxServiceConnectParams { service: "boat".into(), api_key: key.into() }
}

#[tokio::test]
async fn a_checked_key_is_kept_out_of_every_answer_and_a_refused_one_is_not_kept() {
    let dir = TempDir::new("sandbox-connect");
    let state = state(&dir);
    let (fake, kinds) = boat().await;
    let answer = connect_of(&state, &kinds, params(&format!("  {KEY}\n"))).await.unwrap();
    let account = answer.service.account.clone().unwrap();
    assert_eq!((account.label.as_str(), account.plan.as_deref()), ("someone@example.com", Some("Trial, up to 2 sandboxes at once")));
    assert!(!format!("{answer:?} {:?}", params(KEY)).contains("SENTINEL"));
    let name = secret_name("boat");
    assert_eq!(store_of(&state).unwrap().get(&name).unwrap().unwrap().expose(), KEY);

    // The next key is refused: its error is plain, holds no key, and the good key stays.
    for (status, code, subject, kind) in [
        (401, "unauthorized", subjects::KEY_REFUSED, ProblemKind::SignedOut),
        (403, "api_key_expired", subjects::KEY_EXPIRED, ProblemKind::SignedOut),
        (403, "api_key_action_forbidden", subjects::KEY_LIMITED, ProblemKind::SignedOut),
        (402, "billing_required", subjects::OUT_OF_CREDIT, ProblemKind::Permission),
    ] {
        fake.on("GET /me", [refusal(status, code)]);
        let error = connect_of(&state, &kinds, params("boat_another")).await.unwrap_err();
        let problem = error.problem().unwrap();
        assert_eq!((problem.subject.as_deref(), problem.kind), (Some(subject), kind));
        let detail = problem.detail.unwrap();
        assert!(detail.contains("Not with") && detail.contains(code), "{detail}");
        assert!(!format!("{error:?}{detail}").contains("SENTINEL"));
        assert_eq!(store_of(&state).unwrap().get(&name).unwrap().unwrap().expose(), KEY);
    }

    // A later check says that the kept key stopped working, and still whose it was.
    let listed = list_of(&state, &kinds, SandboxServicesListParams { check: true }).await.unwrap().services.remove(0);
    assert!(listed.connected);
    assert_eq!(listed.problem.unwrap().subject.as_deref(), Some(subjects::OUT_OF_CREDIT));
    assert_eq!(listed.account.unwrap().label, "someone@example.com");
}

/// A box, and the thread that is in it.
fn a_box(state: &AppState) -> (SandboxBoxRow, ThreadId) {
    let row = SandboxBoxRow { service_box_id: Some(ID.into()), ..SandboxBoxRow::new("boat", Uuid::now_v7(), "kybern", Utc::now()) };
    let place = BoxThreadRow::new(row.id, Uuid::now_v7(), "projects/app", None, Utc::now());
    state.store.sandbox_box_insert(&row, &place).unwrap();
    (row, place.thread_id)
}

#[tokio::test]
async fn disconnecting_names_the_threads_that_still_have_a_box() {
    let dir = TempDir::new("sandbox-disconnect");
    let state = state(&dir);
    let (_fake, kinds) = boat().await;
    connect_of(&state, &kinds, params(KEY)).await.unwrap();
    let (_, thread_id) = a_box(&state);
    let mut ask = SandboxServiceDisconnectParams { service: "boat".into(), leave_boxes: false };
    let kept = disconnect(&state, ask.clone()).await.unwrap();
    assert_eq!((kept.disconnected, kept.threads), (false, vec![thread_id]));
    assert!(open_kind(&state.store, &state.paths.root, kinds[0].as_ref()).is_ok());
    ask.leave_boxes = true;
    assert!(disconnect(&state, ask).await.unwrap().disconnected);
    let refused = open_kind(&state.store, &state.paths.root, kinds[0].as_ref()).err().unwrap();
    assert_eq!(refused.kind, ServiceErrorKind::NotConnected);
}

#[tokio::test]
async fn boxes_left_at_a_service_are_named_until_their_own_account_is_back() {
    let dir = TempDir::new("sandbox-left");
    let state = state(&dir);
    let (fake, kinds) = boat().await;
    connect_of(&state, &kinds, params(KEY)).await.unwrap();
    let (row, _) = a_box(&state);
    state.store.sandbox_box_update(row.id, |row| row.data["account"] = json!("someone@example.com")).unwrap();
    let listed = async || list_of(&state, &kinds, SandboxServicesListParams::default()).await.unwrap().services.remove(0);
    assert!(listed().await.problem.is_none());

    assert!(disconnect(&state, SandboxServiceDisconnectParams { service: "boat".into(), leave_boxes: true }).await.unwrap().disconnected);
    let left = listed().await.problem.unwrap();
    assert_eq!(left.subject.as_deref(), Some(subjects::NOT_CONNECTED));
    assert!(left.title.unwrap().starts_with("1 sandbox is still at"));

    // Another account's key would only say that the box doesn't exist.
    fake.on("GET /me", [(200, json!({ "ok": true, "user": { "id": "u2", "login": "other", "email": "other@example.com" } }))]);
    connect_of(&state, &kinds, params("boat_another")).await.unwrap();
    assert!(listed().await.problem.unwrap().hint.unwrap().contains("someone@example.com"));

    fake.on("GET /me", [(200, json!({ "ok": true, "user": { "id": "u1", "login": "someone", "email": "someone@example.com" } }))]);
    connect_of(&state, &kinds, params(KEY)).await.unwrap();
    assert!(listed().await.problem.is_none());
    assert_eq!(state.store.sandbox_boxes().unwrap().len(), 1);
}

#[tokio::test]
async fn a_labelled_box_this_store_never_had_is_not_touched() {
    let dir = TempDir::new("sandbox-known");
    let state = state(&dir);
    let (fake, kinds) = boat().await;
    connect_of(&state, &kinds, params(KEY)).await.unwrap();
    let service = open_kind(&state.store, &state.paths.root, kinds[0].as_ref()).unwrap();
    let labelled =
        |id: Uuid| (200, json!({ "ok": true, "sandbox": { "id": ID, "name": "kybern", "state": "ready", "labels": { BOX_LABEL: id } } }));
    let (get, delete) = (format!("GET /sandboxes/{ID}"), format!("DELETE /sandboxes/{ID}"));
    fake.on(&delete, [(202, json!({ "ok": true }))]);

    // Another machine's box: it has the label, and this store has no row for it.
    fake.on(&get, [labelled(Uuid::from_u128(9))]);
    assert_eq!(service.delete(ID).await.unwrap_err().kind, ServiceErrorKind::NotOurs);
    assert_eq!(service.wake(ID).await.unwrap_err().kind, ServiceErrorKind::NotOurs);
    assert_eq!(service.grow_disk(ID, 40).await.unwrap_err().kind, ServiceErrorKind::NotOurs);
    // A row that names the box, and a label that names another row.
    let (row, _) = a_box(&state);
    assert_eq!(service.delete(ID).await.unwrap_err().kind, ServiceErrorKind::NotOurs);
    assert!(fake.changes().is_empty(), "{:?}", fake.changes());

    fake.on(&get, [labelled(row.id)]);
    service.delete(ID).await.unwrap();
    assert_eq!(fake.changes(), std::slice::from_ref(&delete));

    // Deleted here, and still there: it is this store's as before. Another box with a copy of its label isn't.
    state.store.sandbox_box_update(row.id, |row| row.deleted_at = Some(Utc::now())).unwrap();
    service.delete(ID).await.unwrap();
    assert_eq!(fake.changes(), [delete.clone(), delete.clone()]);
    state.store.sandbox_box_update(row.id, |row| row.service_box_id = Some("bx_another".into())).unwrap();
    assert_eq!(service.delete(ID).await.unwrap_err().kind, ServiceErrorKind::NotOurs);
    assert_eq!(fake.changes().len(), 2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_key_reaches_the_persons_other_machine() {
    let Some(cluster) = Cluster::new(&[NodeSpec::owner("a"), NodeSpec::owner("b")]) else { return };
    let (a, b) = (cluster.start("a", true).await, cluster.start("b", true).await);
    cluster.form(&a, &[&b], JoinVia::Auto).await;
    eventually("both are linked", WAIT, || linked(&a, &b)).await;
    let (fake, kinds) = boat().await;
    let kinds: Arc<Vec<Box<dyn SandboxServiceKind>>> = Arc::new(kinds);
    let base = fake.base.clone();
    b.state.sandboxes.use_kinds(Arc::new(move || vec![Box::new(BoatKind::at(&base)) as Box<dyn SandboxServiceKind>]));
    assert!(b.state.sandboxes.connected().is_empty());
    let answer = tokio::time::timeout(Duration::from_secs(30), connect_of(&a.state, &kinds, params(KEY))).await.unwrap().unwrap();
    assert_eq!(answer.machines.iter().map(|machine| machine.state).collect::<Vec<_>>(), [SecretsPushState::Delivered]);

    // It counts there at once, for agents as for the list, before anybody checked the key there.
    assert_eq!(b.state.sandboxes.connected(), ["boat"]);
    let there = list_of(&b.state, &kinds, SandboxServicesListParams::default()).await.unwrap().services.remove(0);
    assert!(there.connected);
    // And whose key it is becomes known without anyone opening a page.
    let account = || b.state.store.sandbox_service("boat").unwrap().and_then(|row| row.account);
    eventually("the pushed key is checked", WAIT, || account().is_some()).await;
    let there = list_of(&b.state, &kinds, SandboxServicesListParams::default()).await.unwrap().services.remove(0);
    assert_eq!(there.account.unwrap().label, "someone@example.com");

    // A removed key stops counting, though the store still knows the account.
    store_of(&b.state).unwrap().delete(&secret_name("boat")).unwrap();
    assert!(b.state.sandboxes.connected().is_empty());
    assert!(!list_of(&b.state, &kinds, SandboxServicesListParams::default()).await.unwrap().services[0].connected);
}

#[test]
fn a_key_that_stopped_working_is_fixed_the_way_the_service_was_connected() {
    use crate::sandbox::service::{ServiceError, ServiceErrorKind as K};
    for kind in [K::KeyRefused, K::KeyExpired, K::KeyLimited] {
        let error = ServiceError::new(kind, "401");
        let fix = |service: &str| {
            let problem = error.problem(service);
            let action = problem.action.clone().unwrap();
            (problem, action.label, action.params.unwrap()["service"].clone())
        };
        assert_eq!((fix("Boat").1.as_str(), fix("Boat").2), ("Add a new key", json!("boat")));
        let (problem, label, service) = fix("instabox");
        assert_eq!((label.as_str(), service), ("Connect again", json!("instabox")));
        // Whoever approved Kybern in the browser never saw a key.
        assert!(!format!("{:?}{:?}", problem.title, problem.hint).contains("key"));
        assert!(error.problem_of_pasted_key("instabox").title.unwrap().contains("key"));
    }
}
