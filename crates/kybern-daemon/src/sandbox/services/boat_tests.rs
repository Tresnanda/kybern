use std::time::Duration;

use serde_json::{Value, json};

use kybern_protocol::{ProviderKind, SandboxBoxState};
use uuid::Uuid;

use super::boat::{BoatClient, BoatKind, Command, NewSandbox};
use super::fake::Fake;
use super::http::{ApiKey, Failure, FailureKind};
use crate::sandbox::service::{BOX_LABEL, BoxCommand, BoxSpec, SandboxServiceKind, ServiceErrorKind};

const KEY: &str = "boat_test0123456789abcdefghijklmnopWXYZ";
const ID: &str = "bx_2345abcd";

async fn boat() -> (Fake, BoatClient) {
    let fake = Fake::start().await;
    let boat = BoatClient::new(&fake.base, ApiKey::new(KEY), Duration::ZERO);
    (fake, boat)
}

/// The documented error envelope.
fn refusal(status: u16, code: &str, message: &str) -> (u16, Value) {
    let error = json!({ "code": code, "message": message, "status": status, "details": {} });
    let body = json!({
        "ok": false, "type": "sandbox.error", "status": status, "code": code, "message": message, "error": error, "requestId": "req_1",
    });
    (status, body)
}

fn sandbox(state: &str) -> (u16, Value) {
    (200, json!({ "ok": true, "type": "sandbox", "sandbox": { "id": ID, "name": "kybern-1", "state": state, "labels": {} } }))
}

fn new() -> NewSandbox {
    NewSandbox {
        name: "kybern-1".into(),
        labels: [("kybern".to_string(), "1".to_string())].into(),
        size: Some("small".into()),
        with_account_sign_ins: false,
    }
}

async fn refused(status: u16, body: Value) -> Failure {
    let (fake, boat) = boat().await;
    fake.on("GET /me", [(status, body)]);
    boat.me().await.unwrap_err()
}

#[tokio::test]
async fn refusals_become_their_own_kinds_with_boats_words() {
    let cases = [
        (401, "unauthorized", FailureKind::KeyRefused),
        (403, "api_key_expired", FailureKind::KeyExpired),
        (403, "api_key_action_forbidden", FailureKind::KeyLimited),
        (402, "billing_required", FailureKind::OutOfCredit),
        (429, "trial_compute_limit_reached", FailureKind::OutOfCredit),
        (429, "limit_reached", FailureKind::PlanLimit),
        (403, "trial_machine_class_not_allowed", FailureKind::PlanLimit),
        (403, "machine_class_plan_required", FailureKind::PlanLimit),
        (503, "no_ready_machine", FailureKind::NoCapacity),
        (404, "not_found", FailureKind::BoxGone),
        (409, "snapshot_data_expired", FailureKind::BoxGone),
        (500, "internal_error", FailureKind::Unreachable),
    ];
    for (status, code, kind) in cases {
        let (status, body) = refusal(status, code, "Boat's own words.");
        let failure = refused(status, body).await;
        assert_eq!((failure.kind, failure.code.as_str()), (kind, code));
        assert!(failure.message.contains("Boat's own words."), "{}", failure.message);
    }
    // The plan answer has its own shape: the code is the whole `error`.
    let plan = json!({ "error": "plan_required", "perk": "snapshots", "message": "Needs a bigger plan.", "requiredPlanDollars": 100 });
    let failure = refused(403, plan).await;
    assert_eq!((failure.kind, failure.code.as_str()), (FailureKind::PlanLimit, "plan_required"));
}

#[tokio::test]
async fn an_error_text_never_holds_a_key_or_a_link_token() {
    let said = format!("Bad key {KEY} for https://x.example/?_token=abc123 and boat_other0123456789abcdefghij");
    let (status, body) = refusal(401, "unauthorized", &said);
    let failure = refused(status, body).await;
    for secret in [KEY, "abc123", "boat_other0123456789"] {
        assert!(!format!("{failure} {failure:?}").contains(secret), "{failure:?}");
    }
    let nobody = BoatClient::new("http://127.0.0.1:1", ApiKey::new(KEY), Duration::ZERO);
    assert_eq!(nobody.me().await.unwrap_err().kind, FailureKind::Unreachable);
    assert!(!format!("{nobody:?}").contains(KEY));
}

#[tokio::test]
async fn a_new_box_gets_none_of_the_accounts_sign_ins_unless_asked() {
    let (fake, boat) = boat().await;
    let (_, made) = sandbox("init");
    fake.on("POST /sandboxes", [(202, made)]);
    assert_eq!(boat.create(&new(), "k1").await.unwrap().id, ID);
    boat.create(&NewSandbox { with_account_sign_ins: true, ..new() }, "k2").await.unwrap();
    let sent = fake.seen("POST /sandboxes");
    assert_eq!(sent[0].body["noEnv"], true);
    assert_eq!(sent[0].body["labels"], json!({ "kybern": "1" }));
    assert_eq!(sent[1].body["noEnv"], false);
}

#[tokio::test]
async fn a_trial_is_kept_awake_for_as_long_as_it_allows() {
    let (fake, boat) = boat().await;
    let patch = format!("PATCH /sandboxes/{ID}");
    let (_, mut kept) = sandbox("ready");
    kept["sandbox"]["archiveAfter"] = json!("2026-12-29T12:00:00Z");
    fake.on(&patch, [refusal(400, "trial_auto_stop_required", "Two hours at most."), (200, kept)]);
    let until = boat.extend(ID, Duration::from_secs(86400)).await.unwrap().unwrap();
    assert_eq!(until.to_rfc3339(), "2026-12-29T12:00:00+00:00");
    let timers: Vec<_> = fake.seen(&patch).iter().map(|seen| seen.body["ttlSeconds"].clone()).collect();
    assert_eq!(timers, [json!(86400), json!(7200)]);
}

#[tokio::test]
async fn an_unclear_create_is_sent_again_with_the_same_key() {
    let (fake, boat) = boat().await;
    let (_, made) = sandbox("init");
    fake.on("POST /sandboxes", [(502, Value::Null), (202, made)]);
    boat.create(&new(), "k1").await.unwrap();
    let sent = fake.seen("POST /sandboxes");
    assert_eq!(sent.len(), 2);
    assert_eq!(sent[0].header("idempotency-key"), sent[1].header("idempotency-key"));
}

#[tokio::test]
async fn a_copy_gets_its_own_labels_and_name() {
    let (fake, boat) = boat().await;
    let copy = "bx_6789efgh";
    let fork = format!("POST /sandboxes/{ID}/fork");
    let rename = format!("PATCH /sandboxes/{copy}");
    fake.on(&fork, [(202, json!({ "ok": true, "type": "sandbox.fork", "id": copy, "sandbox": null }))]);
    fake.on(&rename, [(200, json!({ "ok": true, "sandbox": { "id": copy, "state": "init" } }))]);
    assert_eq!(boat.fork(ID, &new(), "k1").await.unwrap().id, copy);
    let sent = &fake.seen(&fork)[0].body;
    assert_eq!((&sent["noEnv"], &sent["labels"]), (&json!(true), &json!({ "kybern": "1" })));
    assert_eq!(fake.seen(&rename)[0].body, json!({ "name": "kybern-1" }));
}

#[tokio::test]
async fn waking_waits_out_a_stop_and_the_link_is_asked_for_again() {
    let (fake, boat) = boat().await;
    let (get, resume, host) =
        (format!("GET /sandboxes/{ID}"), format!("POST /sandboxes/{ID}/resume"), format!("POST /sandboxes/{ID}/host"));
    let (code, mut stopping) = refusal(409, "sandbox_stopping", "Still stopping.");
    stopping["retryAfter"] = json!(0);
    let (_, resumed) = sandbox("provisioning");
    fake.on(&get, [sandbox("archiving"), sandbox("archived"), sandbox("provisioning"), sandbox("ready")]);
    fake.on(&resume, [(code, stopping), (202, resumed)]);
    let link = |host: &str| (200, json!({ "ok": true, "url": format!("https://{host}.example/?_token=t-{host}"), "isProtected": true }));
    fake.on(&host, [link("one"), link("two")]);

    let first = boat.link(ID, 4199).await.unwrap();
    assert_eq!(boat.wake(ID).await.unwrap().state, "ready");
    let second = boat.link(ID, 4199).await.unwrap();
    assert_eq!((first.url.as_str(), first.token.as_str()), ("https://one.example", "t-one"));
    assert_eq!((second.url.as_str(), second.token.as_str()), ("https://two.example", "t-two"));
    assert_eq!(fake.seen(&host)[1].body["public"], false);
    assert!(!format!("{second:?}").contains("t-two"));
}

#[tokio::test]
async fn a_link_anyone_could_open_is_not_used() {
    let (fake, boat) = boat().await;
    fake.on(&format!("POST /sandboxes/{ID}/host"), [(200, json!({ "ok": true, "url": "https://one.example/", "isProtected": false }))]);
    assert_eq!(boat.link(ID, 4199).await.unwrap_err().kind, FailureKind::Rejected);
}

#[tokio::test]
async fn a_stop_that_boat_gave_up_on_is_an_error() {
    let (fake, boat) = boat().await;
    let (_, mut failed) = sandbox("running");
    failed["sandbox"]["stop"] = json!({ "status": "failed", "error": "disk snapshot failed" });
    fake.on(&format!("POST /sandboxes/{ID}/stop"), [sandbox("archiving")]);
    fake.on(&format!("GET /sandboxes/{ID}"), [sandbox("archiving"), (200, failed)]);
    let failure = boat.stop(ID).await.unwrap_err();
    assert_eq!(failure.code, "stop_failed");
    assert!(failure.message.contains("disk snapshot failed"));
}

#[tokio::test]
async fn deleting_a_vanished_box_is_done_and_waking_it_is_not() {
    let (fake, boat) = boat().await;
    fake.on(&format!("DELETE /sandboxes/{ID}"), [refusal(404, "not_found", "No such sandbox.")]);
    fake.on(&format!("GET /sandboxes/{ID}"), [refusal(404, "not_found", "No such sandbox.")]);
    boat.delete(ID).await.unwrap();
    assert_eq!(fake.seen(&format!("DELETE /sandboxes/{ID}"))[0].header("x-ascii-confirm-delete"), ID);
    assert_eq!(boat.wake(ID).await.unwrap_err().kind, FailureKind::BoxGone);
}

#[tokio::test]
async fn a_command_is_not_run_twice_when_its_end_is_unclear() {
    let (fake, boat) = boat().await;
    let commands = format!("POST /sandboxes/{ID}/commands");
    fake.on(&commands, [(502, Value::Null), (200, json!({ "ok": true, "exitCode": 0, "stdout": "hi" }))]);
    let command = Command { command: "echo hi".into(), timeout: Some(Duration::from_secs(5)), ..Default::default() };
    assert_eq!(boat.command(ID, &command).await.unwrap_err().kind, FailureKind::Unreachable);
    assert_eq!(fake.seen(&commands).len(), 1);
}

#[tokio::test]
async fn a_key_with_too_few_rights_is_told_apart_before_it_is_used() {
    let (fake, boat) = boat().await;
    let key = |actions: Value| {
        let entry = json!({ "keyPrefix": "boat_test", "keyLastFour": "WXYZ", "scope": { "actions": actions } });
        (200, json!({ "ok": true, "apiKeys": [{ "keyPrefix": "boat_", "keyLastFour": "0000", "scope": { "actions": [] } }, entry] }))
    };
    fake.on("GET /api-keys", [key(json!(["sandbox.read"])), key(json!(["*"])), refusal(403, "api_key_action_forbidden", "No.")]);
    let failure = boat.check_scope().await.unwrap_err();
    assert_eq!(failure.kind, FailureKind::KeyLimited);
    assert!(failure.message.contains("sandbox.create"));
    boat.check_scope().await.unwrap();
    boat.check_scope().await.unwrap();
}

#[tokio::test]
async fn an_id_cant_reach_another_address() {
    let (fake, boat) = boat().await;
    assert_eq!(boat.delete("../me").await.unwrap_err().kind, FailureKind::Rejected);
    assert!(fake.changes().is_empty());
}

// ---- as a sandbox service ----

fn spec() -> BoxSpec {
    BoxSpec {
        id: Uuid::from_u128(7),
        name: "acme-web-1".into(),
        labels: Default::default(),
        size: Some("small".into()),
        system: Default::default(),
        service_sign_ins: Default::default(),
        needed_sign_ins: Default::default(),
    }
}

fn labelled(state: &str) -> (u16, Value) {
    let (status, mut body) = sandbox(state);
    body["sandbox"]["labels"][BOX_LABEL] = json!(spec().id);
    (status, body)
}

#[tokio::test]
async fn a_box_without_kyberns_label_is_never_changed() {
    let fake = Fake::start().await;
    let service = BoatKind::at(&fake.base).connect(KEY);
    fake.on(&format!("GET /sandboxes/{ID}"), [sandbox("ready")]);
    let command = BoxCommand::new(["true"]);
    let refusals = [
        service.wake(ID).await.map(drop),
        service.sleep(ID).await,
        service.delete(ID).await,
        service.copy(ID, &spec()).await.map(drop),
        service.run(ID, &command).await.map(drop),
        service.open_link(ID, 4199).await.map(drop),
        service.keep_awake(ID, Duration::from_secs(60)).await.map(drop),
    ];
    for refusal in refusals {
        assert_eq!(refusal.unwrap_err().kind, ServiceErrorKind::NotOurs);
    }
    assert!(fake.changes().is_empty(), "{:?}", fake.changes());
}

#[tokio::test]
async fn deleting_reads_the_label_again() {
    let fake = Fake::start().await;
    let service = BoatKind::at(&fake.base).connect(KEY);
    // Kybern's own when it woke, somebody else's label since.
    fake.on(&format!("GET /sandboxes/{ID}"), [labelled("ready"), labelled("ready"), sandbox("ready")]);
    service.wake(ID).await.unwrap();
    assert_eq!(service.delete(ID).await.unwrap_err().kind, ServiceErrorKind::NotOurs);
    assert!(fake.changes().is_empty());
}

#[tokio::test]
async fn a_box_is_made_once_private_labelled_and_without_sign_ins() {
    let fake = Fake::start().await;
    let service = BoatKind::at(&fake.base).connect(KEY);
    let (_, mut made) = labelled("init");
    made["sandbox"]["name"] = json!(spec().name);
    let none = json!({ "ok": true, "sandboxes": [], "pageInfo": { "hasMore": false, "nextCursor": null } });
    let one = json!({ "ok": true, "sandboxes": [made["sandbox"]], "pageInfo": { "hasMore": false, "nextCursor": null } });
    fake.on("GET /sandboxes", [(200, none), (200, one)]);
    fake.on("POST /sandboxes", [(202, made)]);
    let first = service.create(&spec()).await.unwrap();
    assert_eq!((first.kybern_id, first.state), (Some(spec().id), SandboxBoxState::Starting));
    assert_eq!(service.create(&spec()).await.unwrap(), first);
    let sent = fake.seen("POST /sandboxes");
    assert_eq!(sent.len(), 1);
    assert_eq!((&sent[0].body["noEnv"], &sent[0].body["visibility"]), (&json!(true), &json!("private")));
    assert_eq!(sent[0].body["labels"], json!({ BOX_LABEL: spec().id }));
    assert_eq!(fake.seen("GET /sandboxes")[0].query, format!("limit=200&include=awakeSince&label={BOX_LABEL}%3D{}", spec().id));
}

#[tokio::test]
async fn boxes_may_share_a_name_and_the_label_says_which_is_which() {
    let fake = Fake::start().await;
    let service = BoatKind::at(&fake.base).connect(KEY);
    let page = |boxes: Value| (200, json!({ "ok": true, "sandboxes": boxes, "pageInfo": { "hasMore": false, "nextCursor": null } }));
    let (_, mut made) = labelled("init");
    let (_, mut stranger) = sandbox("ready");
    (stranger["sandbox"]["id"], stranger["sandbox"]["name"]) = (json!("sb_other"), json!(spec().name));
    // Even if Boat's answer to a label had somebody's box of the same name in it.
    fake.on("GET /sandboxes", [page(json!([stranger["sandbox"]]))]);
    fake.on("POST /sandboxes", [(202, made.clone())]);
    let first = service.create(&spec()).await.unwrap();
    assert_eq!((first.id.as_str(), first.kybern_id), (ID, Some(spec().id)));

    // The answer to a copy was lost before it had its name.
    made["sandbox"]["name"] = json!("Box 29 December");
    fake.on("GET /sandboxes", [page(json!([made["sandbox"]]))]);
    fake.on(&format!("GET /sandboxes/{ID}"), [labelled("archived")]);
    fake.on(&format!("PATCH /sandboxes/{ID}"), [(200, made.clone())]);
    let again = service.copy(ID, &spec()).await.unwrap();
    assert_eq!((again.id.as_str(), again.name.as_str()), (ID, "acme-web-1"));
    assert_eq!(fake.changes(), ["POST /sandboxes".to_string(), format!("PATCH /sandboxes/{ID}")]);
}

#[tokio::test]
async fn a_try_that_got_no_machine_does_not_answer_for_the_next_one() {
    let fake = Fake::start().await;
    let service = BoatKind::at(&fake.base).connect(KEY);
    let none = json!({ "ok": true, "sandboxes": [], "pageInfo": { "hasMore": false, "nextCursor": null } });
    fake.on("GET /sandboxes", [(200, none)]);
    fake.on("POST /sandboxes", [labelled("cancelled"), labelled("init")]);
    assert_eq!(service.create(&spec()).await.unwrap().state, SandboxBoxState::Starting);
    let keys: Vec<_> = fake.seen("POST /sandboxes").iter().map(|seen| seen.header("idempotency-key").to_string()).collect();
    assert_eq!(keys, [spec().id.to_string(), format!("{}-2", spec().id)]);
    fake.on("POST /sandboxes", [labelled("cancelled")]);
    assert_eq!(service.create(&spec()).await.unwrap_err().kind, ServiceErrorKind::NoCapacity);
}

#[tokio::test]
async fn a_box_an_organization_shares_is_made_private_when_it_wakes() {
    let fake = Fake::start().await;
    let service = BoatKind::at(&fake.base).connect(KEY);
    let (_, mut shared) = labelled("ready");
    shared["sandbox"]["visibility"] = json!("shared");
    let unshare = format!("POST /sandboxes/{ID}/unshare");
    fake.on(&format!("GET /sandboxes/{ID}"), [(200, shared)]);
    fake.on(&unshare, [refusal(403, "forbidden", "Not yours."), (200, json!({ "ok": true }))]);
    assert!(service.wake(ID).await.is_err());
    service.wake(ID).await.unwrap();
    assert_eq!(fake.seen(&unshare).len(), 2);
}

#[tokio::test]
async fn a_vanished_box_is_an_answer_to_state_and_a_problem_to_wake() {
    let fake = Fake::start().await;
    let service = BoatKind::at(&fake.base).connect(KEY);
    fake.on(&format!("GET /sandboxes/{ID}"), [refusal(404, "not_found", "No such sandbox.")]);
    assert_eq!(service.state(ID).await.unwrap().state, SandboxBoxState::Gone);
    assert_eq!(service.wake(ID).await.unwrap_err().kind, ServiceErrorKind::BoxGone);
    service.delete(ID).await.unwrap();
}

#[tokio::test]
async fn a_commands_words_folder_and_bytes_arrive_whole() {
    let fake = Fake::start().await;
    let service = BoatKind::at(&fake.base).connect(KEY);
    let commands = format!("POST /sandboxes/{ID}/commands");
    fake.on(&format!("GET /sandboxes/{ID}"), [labelled("ready")]);
    fake.on(&commands, [(200, json!({ "ok": true, "exitCode": null, "timedOut": true, "stdout": "a", "stdoutTruncated": true }))]);
    let command = BoxCommand { cwd: Some("/home/user/it's".into()), stdin: vec![0xff, 0x00], ..BoxCommand::new(["echo", "a b", "$X"]) };
    let output = service.run(ID, &command).await.unwrap();
    assert_eq!(output.status, 124);
    assert!(output.cut);
    let sent = &fake.seen(&commands)[0].body;
    assert_eq!(sent["command"], r"cd '/home/user/it'\''s' && base64 -d | 'echo' 'a b' '$X'");
    assert_eq!(sent["stdin"], "/wA=");
    let endless = BoxCommand { timeout: Some(Duration::from_secs(3600)), ..BoxCommand::new(["sleep", "3000"]) };
    assert_eq!(service.run(ID, &endless).await.unwrap_err().kind, ServiceErrorKind::Unsupported);
}

#[tokio::test]
async fn sizes_have_the_accounts_own_price() {
    let fake = Fake::start().await;
    let service = BoatKind::at(&fake.base).connect(KEY);
    let kinds = json!([{ "type": "small", "available": true }, { "type": "default", "available": true }, { "type": "large", "available": false }, { "type": "xlarge", "available": false }]);
    fake.on("GET /limits", [(200, json!({ "ok": true, "overagePrices": { "vmHourDollars": 0.04 }, "machineTypes": kinds }))]);
    let sizes = service.sizes().await.unwrap();
    let facts: Vec<_> = sizes.iter().map(|size| (size.id.as_str(), size.price_micros_per_hour, size.default)).collect();
    assert_eq!(facts, [("small", Some(20_000), false), ("default", Some(40_000), true)]);
}

// ---- Boat's own agent sign-ins ----

#[tokio::test]
async fn a_box_with_the_accounts_sign_ins_says_so_and_is_never_a_copy() {
    let fake = Fake::start().await;
    let service = BoatKind::at(&fake.base).connect(KEY);
    let (_, mut made) = labelled("init");
    made["sandbox"]["labels"]["kybern-sign-ins"] = json!("all");
    let none = json!({ "ok": true, "sandboxes": [], "pageInfo": { "hasMore": false, "nextCursor": null } });
    fake.on("GET /sandboxes", [(200, none)]);
    fake.on("POST /sandboxes", [(202, made)]);
    let spec = BoxSpec { service_sign_ins: [ProviderKind::ClaudeCode].into(), ..spec() };
    let made = service.create(&spec).await.unwrap();
    assert_eq!(made.service_sign_ins, None, "which ones only the box shows");
    let sent = &fake.seen("POST /sandboxes")[0].body;
    assert_eq!((&sent["noEnv"], &sent["labels"]["kybern-sign-ins"]), (&json!(false), &json!("all")));
    // `noEnv` is one switch for the sign-ins, the other variables and the GitHub login.
    assert!(service.capabilities().sign_ins_bring_others);
}

#[tokio::test]
async fn the_accounts_sign_ins_are_read_by_kind_only() {
    let fake = Fake::start().await;
    let service = BoatKind::at(&fake.base).connect(KEY);
    let profile = |default: bool, connected: Value| json!({ "id": "p", "isDefault": default, "connected": connected });
    let profiles = |profiles: Value| (200, json!({ "ok": true, "profiles": profiles }));
    fake.on(
        "GET /credential-profiles",
        [
            profiles(json!([profile(true, json!(["claude-subscription", "github"])), profile(false, json!(["chatgpt-subscription"]))])),
            profiles(json!([])),
            // The person's and the organization's own, and Boat doesn't say which one counts.
            profiles(json!([profile(true, json!(["openai-api-key"])), profile(true, json!([]))])),
            refusal(403, "api_key_action_forbidden", "Needs account.admin."),
            refusal(500, "internal_error", "Broken."),
        ],
    );
    assert_eq!(service.agent_sign_ins().await.unwrap(), Some([ProviderKind::ClaudeCode].into()));
    assert_eq!(service.agent_sign_ins().await.unwrap(), Some(Default::default()));
    assert_eq!(service.agent_sign_ins().await.unwrap(), None);
    assert_eq!(service.agent_sign_ins().await.unwrap(), None, "this key may not see them");
    assert!(service.agent_sign_ins().await.is_err());
}

#[tokio::test]
async fn a_box_that_is_up_says_since_when() {
    let fake = Fake::start().await;
    let service = BoatKind::at(&fake.base).connect(KEY);
    let since = "2026-12-30T07:49:02Z";
    let known = |state: &str, since: Value| {
        let (status, mut answer) = labelled(state);
        answer["sandbox"]["awakeSince"] = since;
        (status, answer)
    };
    fake.on(&format!("GET /sandboxes/{ID}"), [known("ready", json!(since)), known("archived", Value::Null), labelled("ready")]);
    assert_eq!(service.state(ID).await.unwrap().running_since, Some(since.parse().unwrap()));
    assert_eq!(service.state(ID).await.unwrap().running_since, None);
    assert_eq!(service.state(ID).await.unwrap().running_since, None);
    assert_eq!(fake.seen(&format!("GET /sandboxes/{ID}"))[0].query, "include=awakeSince");
}

#[tokio::test]
async fn only_a_stop_by_its_timer_is_known_to_be_boats_own() {
    let fake = Fake::start().await;
    let service = BoatKind::at(&fake.base).connect(KEY);
    let stops = |state: &str, at: &str| {
        let (status, mut answer) = labelled(state);
        answer["sandbox"]["archiveAfter"] = json!(at);
        (status, answer)
    };
    let (past, coming) = ("2020-01-01T00:00:00Z", "2999-01-01T00:00:00Z");
    fake.on(
        &format!("GET /sandboxes/{ID}"),
        [stops("archived", past), stops("archived", coming), stops("ready", past), labelled("archived")],
    );
    assert_eq!(service.paused(ID).await.unwrap().map(|why| why.kind), Some(ServiceErrorKind::Paused));
    for _ in 0..3 {
        assert_eq!(service.paused(ID).await.unwrap(), None);
    }
}
