//! What instabox is asked for a Mac. One costs $1.20 an hour, so what matters here is that none can start without its own end.

use std::sync::Arc;
use std::time::Duration;

use kybern_protocol::{SandboxBoxState, SandboxSystem};
use serde_json::{Value, json};
use uuid::Uuid;

use super::fake::Fake;
use super::instabox::InstaboxKind;
use super::instabox::macs::{Snapshot, best};
use crate::sandbox::service::{BOX_LABEL, BoxSpec, MAC_GUARD, SandboxService, SandboxServiceKind, ServiceErrorKind};

const ID: &str = "m1";
const MAC: &str = "GET /v1/machines/m1";
const CREATE: &str = "POST /v1/machines";
const PATCH: &str = "PATCH /v1/machines/m1";

fn spec() -> BoxSpec {
    BoxSpec {
        id: Uuid::from_u128(7),
        name: "iphone-1".into(),
        labels: Default::default(),
        size: Some("mac-6cpu-12288mb".into()),
        system: SandboxSystem::Iphone,
        service_sign_ins: Default::default(),
        needed_sign_ins: Default::default(),
    }
}

fn mac(state: &str, more: Value) -> (u16, Value) {
    let mut body = json!({
        "id": ID, "name": "iphone-1", "state": state, "operationId": null, "metadata": { BOX_LABEL: spec().id },
        "runtime": { "ready": state == "running" }, "template": { "id": "macos" }, "guestUser": "admin",
        "spec": { "vcpus": 6, "memMiB": 12288 }, "macPerMinute": true, "maxRunMinutes": 10,
    });
    body.as_object_mut().unwrap().extend(more.as_object().cloned().unwrap());
    (200, body)
}

fn operation() -> (u16, Value) {
    (202, json!({ "id": "op1", "machineId": ID, "state": "queued", "error": null }))
}

fn refusal(status: u16, code: &str, retryable: bool) -> (u16, Value) {
    (status, json!({ "error": { "code": code, "message": "Its own words.", "retryable": retryable } }))
}

fn snapshot(name: &str, template: &str, vcpus: u32, created: &str) -> Value {
    let size = json!({ "vcpus": vcpus, "memMiB": vcpus * 2048 });
    json!({ "id": format!("sn_{name}"), "name": name, "status": "ready", "template": { "id": template }, "defaultSpec": size, "createdAt": created })
}

/// An account with a saved Mac, and nothing made yet.
async fn instabox() -> (Fake, Arc<dyn SandboxService>) {
    let fake = Fake::start().await;
    let service = InstaboxKind::at(&fake.base).connect("ibk_test0123456789abcdefghijklmnop");
    fake.on("GET /v1/me", [(200, json!({ "login": "someone", "org": { "name": "someone", "tier": "pro" } }))]);
    fake.on("GET /v1/snapshots", [(200, json!({ "snapshots": [snapshot("mac-xcode", "macos", 6, "2026-12-01T00:00:00Z")] }))]);
    fake.on("GET /v1/machines", [(200, json!({ "machines": [], "nextCursor": null }))]);
    fake.on("GET /v1/operations/op1", [(200, json!({ "id": "op1", "state": "succeeded" }))]);
    (fake, service)
}

#[tokio::test]
async fn a_mac_is_made_by_the_minute_with_its_own_end_or_not_at_all() {
    let (fake, service) = instabox().await;
    fake.on(CREATE, [operation()]);
    fake.on(MAC, [mac("creating", json!({}))]);
    let made = service.create(&spec()).await.unwrap();
    assert_eq!((made.size.as_deref(), made.work_dir.as_str()), (Some("mac-6cpu-12288mb"), "/Users/admin"));
    let body = json!({
        "name": "iphone-1", "metadata": { BOX_LABEL: spec().id }, "secrets": [], "vault": false, "snapshotId": "sn_mac-xcode",
        "vcpus": 6, "memMiB": 12288, "macPerMinute": true, "maxRunMinutes": 10, "failFast": true,
    });
    assert_eq!(fake.seen(CREATE)[0].body, body, "neither a day's minimum nor a place in the queue");

    // Something else than that is not kept, also when an earlier call made it.
    let delete = "DELETE /v1/machines/m1";
    for wrong in [json!({ "macPerMinute": false }), json!({ "maxRunMinutes": -1 }), json!({ "maxRunMinutes": null })] {
        let (fake, service) = instabox().await;
        let there = mac("running", wrong);
        fake.on(CREATE, [operation()]).on(MAC, [there.clone()]).on(delete, [operation()]);
        assert!(service.create(&spec()).await.is_err());
        fake.on("GET /v1/machines", [(200, json!({ "machines": [there.1], "nextCursor": null }))]);
        assert!(service.create(&spec()).await.is_err());
        assert_eq!(fake.changes(), [CREATE, delete, delete]);
    }
}

#[tokio::test]
async fn what_a_mac_is_refused_for_is_known_before_one_is_made() {
    let (fake, service) = instabox().await;
    let facts = service.mac().await.unwrap();
    assert_eq!((facts.cpus, facts.price_micros_per_hour, facts.mac), (6, Some(1_200_000), true));
    let refused =
        async |service: &Arc<dyn SandboxService>| (service.mac().await.unwrap_err().kind, service.create(&spec()).await.unwrap_err().kind);

    fake.on("GET /v1/snapshots", [(200, json!({ "snapshots": [snapshot("web", "ubuntu", 4, "2026-12-01T00:00:00Z")] }))]);
    assert_eq!(refused(&service).await, (ServiceErrorKind::NoMac, ServiceErrorKind::NoMac));
    // The key is from before Kybern asked for this right.
    fake.on("GET /v1/snapshots", [refusal(403, "missing_scope", false)]);
    assert_eq!(refused(&service).await, (ServiceErrorKind::KeyLimited, ServiceErrorKind::KeyLimited));
    fake.on("GET /v1/me", [(200, json!({ "login": "someone", "org": { "name": "someone", "tier": "free" } }))]);
    assert_eq!(refused(&service).await, (ServiceErrorKind::SystemNotAllowed, ServiceErrorKind::SystemNotAllowed));
    assert!(fake.changes().is_empty());

    let (fake, service) = instabox().await;
    fake.on(CREATE, [refusal(503, "no_capacity", true)]);
    assert_eq!(service.create(&spec()).await.unwrap_err().kind, ServiceErrorKind::NoCapacity);
}

#[test]
fn a_saved_mac_with_xcode_is_chosen_then_the_cheaper_then_the_newest() {
    let chosen =
        |all: &[Value]| best(all.iter().map(|one| serde_json::from_value::<Snapshot>(one.clone()).unwrap()).collect()).map(|one| one.name);
    let (old, new) = ("2026-11-01T00:00:00Z", "2026-12-01T00:00:00Z");
    let plain = snapshot("tahoe", "macos", 6, new);
    let (large, small) = (snapshot("xcode-large", "macos", 12, new), snapshot("Mac Xcode 27", "macos", 6, old));
    let (newer, linux) = (snapshot("mac-xcode27", "macos", 6, new), snapshot("xcode-server", "ubuntu", 4, new));
    let mut pending = snapshot("xcode-next", "macos", 6, new);
    pending["status"] = json!("pending");
    assert_eq!(chosen(&[plain.clone(), linux.clone()]).as_deref(), Some("tahoe"));
    assert_eq!(chosen(&[plain.clone(), large.clone()]).as_deref(), Some("xcode-large"));
    assert_eq!(chosen(&[large, small.clone(), plain]).as_deref(), Some("Mac Xcode 27"));
    assert_eq!(chosen(&[small, newer, pending.clone()]).as_deref(), Some("mac-xcode27"));
    assert_eq!(chosen(&[linux, pending]), None);
}

/// instabox calls a new one stopped until its first run, which is on its way then.
#[tokio::test]
async fn a_new_mac_is_waited_for_and_not_started_again() {
    let (fake, service) = instabox().await;
    fake.on(
        MAC,
        [mac("stopped", json!({ "operationId": "op1" })), mac("stopped", json!({ "operationId": "op1" })), mac("running", json!({}))],
    );
    assert_eq!(service.wake(ID).await.unwrap().state, SandboxBoxState::Awake);
    assert!(fake.changes().is_empty());
}

/// It was made, and broke before anybody could use it.
#[tokio::test]
async fn a_mac_that_broke_is_stopped_and_started_once_more() {
    let (fake, service) = instabox().await;
    let (stop, start) = ("POST /v1/machines/m1/stop", "POST /v1/machines/m1/start");
    let broken = mac("error", json!({ "lastError": { "code": "internal", "message": "It broke." } }));
    fake.on(MAC, [broken.clone(), broken.clone(), mac("stopped", json!({})), mac("running", json!({}))]);
    fake.on(stop, [operation()]).on(PATCH, [mac("stopped", json!({}))]).on(start, [operation()]);
    assert_eq!(service.wake(ID).await.unwrap().state, SandboxBoxState::Awake);
    assert_eq!(fake.changes(), [stop, PATCH, start]);

    let (fake, service) = instabox().await;
    fake.on(MAC, [broken.clone(), broken.clone(), mac("stopped", json!({})), broken]);
    fake.on(stop, [operation()]).on(PATCH, [mac("stopped", json!({}))]).on(start, [operation()]);
    assert!(service.wake(ID).await.unwrap_err().to_string().contains("It broke."));
    assert_eq!(fake.changes(), [stop, PATCH, start], "not again and again");
}

#[tokio::test]
async fn a_mac_gets_its_own_end_again_before_every_start() {
    let (fake, service) = instabox().await;
    let start = "POST /v1/machines/m1/start";
    fake.on(MAC, [mac("stopped", json!({ "maxRunMinutes": 300 })), mac("stopped", json!({})), mac("running", json!({}))]);
    fake.on(PATCH, [mac("stopped", json!({}))]).on(start, [operation()]);
    assert_eq!(service.wake(ID).await.unwrap().state, SandboxBoxState::Awake);
    assert_eq!(fake.changes(), [PATCH, start]);
    assert_eq!(fake.seen(PATCH)[0].body, json!({ "maxRunMinutes": 10 }));
    assert_eq!(fake.seen(start)[0].body, json!({ "macPerMinute": true }));

    for answer in [refusal(500, "internal", false), mac("stopped", json!({ "maxRunMinutes": 300 }))] {
        let (fake, service) = instabox().await;
        fake.on(MAC, [mac("stopped", json!({}))]).on(PATCH, [answer]);
        assert!(service.wake(ID).await.is_err());
        assert!(fake.seen(start).is_empty(), "it isn't started without one");
    }
}

#[tokio::test]
async fn a_mac_is_stopped_and_only_put_off_from_now() {
    let (fake, service) = instabox().await;
    let stop = "POST /v1/machines/m1/stop";
    fake.on(MAC, [mac("running", json!({}))]).on(stop, [operation()]).on(PATCH, [mac("stopped", json!({}))]);
    service.sleep(ID).await.unwrap();
    assert_eq!(fake.changes(), [stop, PATCH], "instabox can't pause one");

    // It counts from the start of the run, so what it gets grows with that.
    let since = chrono::Utc::now() - chrono::Duration::minutes(50);
    for (most, sent) in [(10, 61), (60, 61), (75, 75)] {
        let (fake, service) = instabox().await;
        let there = mac("running", json!({ "runStartedAt": since, "maxRunMinutes": most }));
        fake.on(MAC, [there.clone()]).on(PATCH, [there]);
        let until = service.keep_mac(ID).await.unwrap();
        assert_eq!(fake.seen(PATCH)[0].body, json!({ "maxRunMinutes": sent }));
        assert!(until - chrono::Utc::now() >= chrono::Duration::from_std(MAC_GUARD).unwrap() - chrono::Duration::seconds(5));
    }
    let (fake, service) = instabox().await;
    fake.on(MAC, [mac("stopped", json!({ "runStartedAt": since }))]);
    assert!(service.keep_mac(ID).await.is_err() && fake.changes().is_empty());
    assert!(service.keep_awake(ID, Duration::from_secs(60)).await.is_err() && fake.seen(PATCH).is_empty());
}
