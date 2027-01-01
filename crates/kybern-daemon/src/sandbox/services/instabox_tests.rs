use std::time::Duration;

use kybern_protocol::ProviderKind::{self, ClaudeCode, Codex, Opencode};
use kybern_protocol::SandboxSystem;
use serde_json::{Value, json};
use uuid::Uuid;

use super::fake::Fake;
use super::http::{ApiKey, Failure, FailureKind};
use super::instabox::{Command, InstaboxClient, InstaboxKind, NewMachine, Spec, machine_name};
use crate::sandbox::service::{BOX_LABEL, BoxSpec, SandboxServiceKind, ServiceErrorKind};

const KEY: &str = "ibk_test0123456789abcdefghijklmnop";
const ID: &str = "m1";

async fn instabox() -> (Fake, InstaboxClient) {
    let fake = Fake::start().await;
    let instabox = InstaboxClient::new(&fake.base, ApiKey::new(KEY), Duration::ZERO);
    (fake, instabox)
}

fn refusal(status: u16, code: &str, message: &str) -> (u16, Value) {
    (status, json!({ "error": { "code": code, "message": message, "requestId": "req_1", "retryable": false, "operationId": null } }))
}

fn machine(state: &str) -> (u16, Value) {
    let runtime = json!({ "ready": state == "running" });
    (200, json!({ "id": ID, "name": "kybern-1", "state": state, "operationId": null, "metadata": {}, "runtime": runtime }))
}

fn accepted(operation: &str, machine: &str) -> (u16, Value) {
    (202, json!({ "id": operation, "machineId": machine, "type": "start", "state": "queued", "error": null }))
}

fn succeeded() -> (u16, Value) {
    (200, json!({ "id": "op", "machineId": ID, "state": "succeeded", "error": null }))
}

fn new() -> NewMachine {
    NewMachine {
        name: "kybern-1".into(),
        metadata: [("kybern".to_string(), "1".to_string())].into(),
        spec: Some(Spec { vcpus: 2, memory_mib: 4096, disk_gib: None }),
        template: None,
        agent_logins: vec![],
    }
}

async fn refused(status: u16, body: Value) -> Failure {
    let (fake, instabox) = instabox().await;
    fake.on("GET /v1/me", [(status, body)]);
    instabox.me().await.unwrap_err()
}

#[tokio::test]
async fn refusals_become_their_own_kinds_with_instaboxs_words() {
    let cases = [
        (401, "invalid_key", FailureKind::KeyRefused),
        (401, "expired_key", FailureKind::KeyExpired),
        (403, "missing_scope", FailureKind::KeyLimited),
        (402, "credit_exhausted", FailureKind::OutOfCredit),
        (403, "card_required", FailureKind::OutOfCredit),
        (429, "quota_exceeded", FailureKind::PlanLimit),
        (403, "spec_not_allowed", FailureKind::SizeNotAllowed),
        (403, "template_not_allowed", FailureKind::SystemNotAllowed),
        (403, "template_limit", FailureKind::SystemLimit),
        (404, "not_found", FailureKind::BoxGone),
        (409, "machine_cooldown", FailureKind::RunLimit),
        (503, "host_unavailable", FailureKind::Unreachable),
    ];
    for (status, code, kind) in cases {
        let (status, body) = refusal(status, code, &format!("Its own words, not {KEY}."));
        let failure = refused(status, body).await;
        assert_eq!((failure.kind, failure.code.as_str()), (kind, code));
        assert!(failure.message.contains("Its own words") && !failure.message.contains(KEY), "{}", failure.message);
    }
}

#[tokio::test]
async fn a_new_box_gets_no_sign_ins_or_secrets() {
    let (fake, instabox) = instabox().await;
    fake.on("POST /v1/machines", [accepted("op1", ID)]);
    assert_eq!(instabox.create(&new(), "k1").await.unwrap(), ID);
    let sent = &fake.seen("POST /v1/machines")[0];
    let body = json!({
        "name": "kybern-1", "metadata": { "kybern": "1" }, "vcpus": 2, "memMiB": 4096, "secrets": [], "vault": false,
    });
    assert_eq!(sent.body, body);
    assert!(!sent.header("idempotency-key").is_empty());
}

#[tokio::test]
async fn a_change_waits_for_the_one_in_its_way() {
    let (fake, instabox) = instabox().await;
    let suspend = format!("POST /v1/machines/{ID}/suspend");
    let (_, mut busy) = machine("running");
    busy["operationId"] = json!("op0");
    fake.on(&format!("GET /v1/machines/{ID}"), [(200, busy)]);
    fake.on(&suspend, [refusal(409, "operation_conflict", "Busy."), accepted("op1", ID)]);
    fake.on("GET /v1/operations/op0", [succeeded()]);
    fake.on("GET /v1/operations/op1", [succeeded()]);
    instabox.suspend(ID).await.unwrap();
    let sent = fake.seen(&suspend);
    assert_eq!(fake.seen("GET /v1/operations/op0").len(), 1);
    assert_ne!(sent[0].header("idempotency-key"), sent[1].header("idempotency-key"));
}

#[tokio::test]
async fn a_paused_source_is_woken_for_the_copy_and_paused_again() {
    let (fake, instabox) = instabox().await;
    let states = ["suspended", "suspended", "running", "running"].map(machine);
    fake.on(&format!("GET /v1/machines/{ID}"), states);
    fake.on(&format!("POST /v1/machines/{ID}/resume"), [accepted("op1", ID)]);
    fake.on(&format!("POST /v1/machines/{ID}/fork"), [accepted("op2", "m2")]);
    fake.on(&format!("POST /v1/machines/{ID}/suspend"), [accepted("op3", ID)]);
    for operation in ["op1", "op2", "op3"] {
        fake.on(&format!("GET /v1/operations/{operation}"), [succeeded()]);
    }
    assert_eq!(instabox.fork(ID, &new()).await.unwrap(), "m2");
    let verbs = ["resume", "fork", "suspend"].map(|verb| format!("POST /v1/machines/{ID}/{verb}"));
    assert_eq!(fake.changes(), verbs);
    // The copy had ended before its source slept.
    assert_eq!(fake.seen("GET /v1/operations/op2").len(), 1);
}

#[tokio::test]
async fn a_box_whose_memory_is_lost_starts_from_its_files() {
    let (fake, instabox) = instabox().await;
    fake.on(&format!("GET /v1/machines/{ID}"), [machine("suspended"), machine("stopped"), machine("running")]);
    fake.on(&format!("POST /v1/machines/{ID}/resume"), [accepted("op1", ID)]);
    fake.on(&format!("POST /v1/machines/{ID}/start"), [accepted("op2", ID)]);
    let (_, error) = refusal(500, "restore_failed", "Memory lost.");
    fake.on("GET /v1/operations/op1", [(200, json!({ "id": "op1", "state": "failed", "error": error["error"] }))]);
    fake.on("GET /v1/operations/op2", [succeeded()]);
    assert_eq!(instabox.wake(ID).await.unwrap().state, "running");
}

#[tokio::test]
async fn a_disk_grows_by_a_change_of_its_own() {
    let (fake, instabox) = instabox().await;
    let patch = format!("PATCH /v1/machines/{ID}");
    fake.on(&patch, [machine("running")]);
    instabox.grow_disk(ID, 40).await.unwrap();
    instabox.grow_disk(ID, 60).await.unwrap();
    let sent = fake.seen(&patch);
    assert_eq!(sent[0].body, json!({ "persistentDiskGiB": 40 }));
    assert_ne!(sent[0].header("idempotency-key"), sent[1].header("idempotency-key"), "the same key would answer with the first change");
}

#[tokio::test]
async fn a_box_that_got_no_machine_says_so() {
    let (fake, instabox) = instabox().await;
    let (_, mut creating) = machine("creating");
    creating["operationId"] = json!("op1");
    let (_, mut error) = refusal(503, "no_capacity", "Full.");
    error["error"]["retryable"] = json!(true);
    fake.on(&format!("GET /v1/machines/{ID}"), [(200, creating)]);
    fake.on("GET /v1/operations/op1", [(200, json!({ "id": "op1", "state": "failed", "error": error["error"] }))]);
    assert_eq!(instabox.ready(ID).await.unwrap_err().kind, FailureKind::NoCapacity);
}

#[tokio::test]
async fn every_link_has_a_new_token_and_a_public_one_is_refused() {
    let (fake, instabox) = instabox().await;
    let ports = format!("POST /v1/machines/{ID}/ports");
    let port = |access: &str, token: Value| (200, json!({ "url": "https://4199-m1.example", "access": access, "token": token }));
    fake.on(&ports, [port("private", json!("ibp_one")), port("public", Value::Null)]);
    let link = instabox.link(ID, 4199).await.unwrap();
    assert_eq!((link.url.as_str(), link.token.as_str()), ("https://4199-m1.example", "ibp_one"));
    assert_eq!(instabox.link(ID, 4199).await.unwrap_err().kind, FailureKind::Rejected);
    let sent = &fake.seen(&ports)[0].body;
    assert_eq!((&sent["access"], &sent["rotateToken"]), (&json!("private"), &json!(true)));
}

#[tokio::test]
async fn a_command_can_fail_inside_a_good_answer() {
    let (fake, instabox) = instabox().await;
    let (_, mut late) = refusal(503, "host_unavailable", "Lost it.");
    late["status"] = json!(503);
    let exec = format!("POST /v1/machines/{ID}/exec");
    fake.on(&exec, [(200, late), (200, json!({ "stdout": "hi", "stderr": "", "exitCode": 0, "timedOut": false, "truncated": false }))]);
    let command = Command { argv: vec!["echo".into(), "hi".into()], timeout: Some(Duration::from_secs(5)), ..Default::default() };
    assert_eq!(instabox.command(ID, &command).await.unwrap_err().kind, FailureKind::Unreachable);
    assert_eq!(instabox.command(ID, &command).await.unwrap().stdout, "hi");
    assert_eq!(fake.seen(&exec)[0].body["noHistory"], true);
}

#[tokio::test]
async fn deleting_confirms_the_box_and_a_vanished_one_is_done() {
    let (fake, instabox) = instabox().await;
    let delete = format!("DELETE /v1/machines/{ID}");
    fake.on(&delete, [accepted("op1", ID), refusal(404, "not_found", "Gone.")]);
    fake.on("GET /v1/operations/op1", [succeeded()]);
    instabox.delete(ID).await.unwrap();
    instabox.delete(ID).await.unwrap();
    assert_eq!(fake.seen(&delete)[0].header("x-confirm-delete"), ID);
}

#[tokio::test]
async fn a_key_that_cant_delete_is_told_apart_before_it_is_used() {
    let (fake, instabox) = instabox().await;
    let nobody = "DELETE /v1/machines/kybern_scope_check";
    fake.on(&format!("{nobody}/ports/1"), [refusal(404, "not_found", "No such machine.")]);
    fake.on(nobody, [refusal(403, "missing_scope", "Needs machines:delete."), refusal(404, "not_found", "No such machine.")]);
    let failure = instabox.check_scope().await.unwrap_err();
    assert_eq!(failure.kind, FailureKind::KeyLimited);
    assert!(failure.message.contains("machines:delete"));
    instabox.check_scope().await.unwrap();
}

#[test]
fn a_name_fits_instaboxs_rules() {
    assert_eq!(machine_name("acme-web-2"), "acme-web-2");
    assert_eq!(machine_name("Kybern: Fix the — login"), "kybern-fix-the-login");
    assert_eq!(machine_name("修复"), "kybern");
    assert_eq!(machine_name(&"a".repeat(80)).len(), 63);
}

// ---- as a sandbox service ----

fn spec() -> BoxSpec {
    BoxSpec {
        id: Uuid::from_u128(7),
        name: "acme-web-1".into(),
        labels: Default::default(),
        size: Some("2cpu-4096mb".into()),
        system: Default::default(),
        service_sign_ins: Default::default(),
        needed_sign_ins: Default::default(),
    }
}

fn labelled(state: &str) -> (u16, Value) {
    let (status, mut body) = machine(state);
    body["metadata"][BOX_LABEL] = json!(spec().id);
    (status, body)
}

#[tokio::test]
async fn a_box_without_kyberns_label_is_never_changed() {
    let fake = Fake::start().await;
    let service = InstaboxKind::at(&fake.base).connect(KEY);
    fake.on(&format!("GET /v1/machines/{ID}"), [machine("running")]);
    let refusals = [
        service.wake(ID).await.map(drop),
        service.sleep(ID).await,
        service.delete(ID).await,
        service.copy(ID, &spec()).await.map(drop),
        service.open_link(ID, 4199).await.map(drop),
        service.keep_awake(ID, Duration::from_secs(60)).await.map(drop),
    ];
    for refusal in refusals {
        assert_eq!(refusal.unwrap_err().kind, ServiceErrorKind::NotOurs);
    }
    assert!(fake.changes().is_empty(), "{:?}", fake.changes());
}

#[tokio::test]
async fn a_repeated_create_finds_the_first_box() {
    let fake = Fake::start().await;
    let service = InstaboxKind::at(&fake.base).connect(KEY);
    let (_, made) = labelled("creating");
    let page = |machines: Value| (200, json!({ "machines": machines, "nextCursor": null }));
    fake.on("GET /v1/machines", [page(json!([])), page(json!([made]))]);
    fake.on("POST /v1/machines", [accepted("op1", ID)]);
    fake.on(&format!("GET /v1/machines/{ID}"), [(200, made.clone())]);
    let first = service.create(&spec()).await.unwrap();
    assert_eq!(service.create(&spec()).await.unwrap(), first);
    let sent = fake.seen("POST /v1/machines");
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].body["metadata"], json!({ BOX_LABEL: spec().id }));
}

/// The box called like `spec()`, with this label.
fn called(label: Uuid) -> (u16, Value) {
    let (status, mut body) = labelled("running");
    body["name"] = json!(spec().name);
    body["metadata"][BOX_LABEL] = json!(label);
    (status, body)
}

#[tokio::test]
async fn a_name_that_another_box_has_is_told_apart_and_that_box_is_left_alone() {
    let by_name = "GET /v1/machines/acme-web-1";
    let (somebody, mine) = (called(Uuid::from_u128(8)), called(spec().id));
    // instabox documents no code for it, so what counts is who has the name.
    let no_name = refusal(400, "bad_request", "Unknown template.");
    let words = refusal(409, "conflict", "This name is already taken.");
    let hidden = refusal(404, "not_found", "No such machine.");
    let down = refusal(503, "host_unavailable", "Later.");
    let (taken, other) = (Err(ServiceErrorKind::NameTaken), Err(ServiceErrorKind::Other));
    let cases = [
        (no_name.clone(), somebody.clone(), taken),
        (words.clone(), hidden.clone(), taken),
        (no_name.clone(), hidden, other),
        // An earlier call made it, and the list doesn't have it yet.
        (words.clone(), mine, Ok(())),
        (words, down, Err(ServiceErrorKind::Unreachable)),
    ];
    for (refused, owner, expected) in cases {
        let fake = Fake::start().await;
        let service = InstaboxKind::at(&fake.base).connect(KEY);
        fake.on("GET /v1/machines", [(200, json!({ "machines": [], "nextCursor": null }))]);
        fake.on("POST /v1/machines", [refused.clone()]);
        fake.on(by_name, [owner.clone()]);
        let made = service.create(&spec()).await;
        assert_eq!(made.as_ref().map(drop).map_err(|error| error.kind), expected, "{refused:?} {owner:?}");
        assert!(made.is_err() || made.is_ok_and(|made| made.kybern_id == Some(spec().id)));
        assert_eq!(fake.changes(), ["POST /v1/machines"]);

        // The same for a copy.
        let fork = format!("POST /v1/machines/{ID}/fork");
        fake.on(&format!("GET /v1/machines/{ID}"), [labelled("stopped")]);
        fake.on(&fork, [refused]);
        assert_eq!(service.copy(ID, &spec()).await.map(drop).map_err(|error| error.kind), expected);
        assert_eq!(fake.changes(), ["POST /v1/machines", fork.as_str()]);
    }
}

#[tokio::test]
async fn a_repeated_create_has_the_same_key_and_another_name_another_one() {
    let fake = Fake::start().await;
    let service = InstaboxKind::at(&fake.base).connect(KEY);
    fake.on("GET /v1/machines", [(200, json!({ "machines": [], "nextCursor": null }))]);
    fake.on("POST /v1/machines", [accepted("op1", ID)]);
    fake.on(&format!("GET /v1/machines/{ID}"), [labelled("creating")]);
    for name in ["acme-web-1", "acme-web-1", "acme-web-2"] {
        service.create(&BoxSpec { name: name.into(), ..spec() }).await.unwrap();
    }
    let sent = fake.seen("POST /v1/machines");
    let keys: Vec<_> = sent.iter().map(|seen| seen.header("idempotency-key")).collect();
    assert_eq!((keys[0] == keys[1], keys[1] == keys[2]), (true, false));
    assert_eq!(sent[2].body["name"], "acme-web-2");
}

#[tokio::test]
async fn a_box_is_made_from_the_template_of_its_system_and_the_usual_one_names_none() {
    let fake = Fake::start().await;
    let service = InstaboxKind::at(&fake.base).connect(KEY);
    fake.on("GET /v1/machines", [(200, json!({ "machines": [], "nextCursor": null }))]);
    fake.on("POST /v1/machines", [accepted("op1", ID)]);
    fake.on(&format!("GET /v1/machines/{ID}"), [labelled("creating")]);
    for system in SandboxSystem::ALL.into_iter().filter(|system| system.holds_threads()) {
        service.create(&BoxSpec { system, ..spec() }).await.unwrap();
    }
    let templates: Vec<_> = fake.seen("POST /v1/machines").iter().map(|seen| seen.body["templateId"].clone()).collect();
    assert_eq!(templates, [Value::Null, json!("omarchy"), json!("t3os"), json!("android")]);
    let offered: Vec<_> = service.capabilities().systems.iter().map(|one| (one.system, one.in_chats)).collect();
    assert_eq!(offered[3], (SandboxSystem::Android, false), "a chat never offers a phone");
}

/// It says itself whether waiting helps.
#[tokio::test]
async fn no_capacity_for_good_is_not_waited_for() {
    for (retryable, kind) in [(true, FailureKind::NoCapacity), (false, FailureKind::NoPlace)] {
        let (status, mut body) = refusal(503, "no_capacity", "No host has room.");
        body["error"]["retryable"] = json!(retryable);
        assert_eq!(refused(status, body).await.kind, kind);
    }
}

#[tokio::test]
async fn keeping_awake_asks_for_an_hour_at_most_and_says_until_when() {
    let fake = Fake::start().await;
    let service = InstaboxKind::at(&fake.base).connect(KEY);
    let lease = format!("PUT /v1/machines/{ID}/activity-leases/kybern");
    fake.on(&format!("GET /v1/machines/{ID}"), [labelled("running")]);
    fake.on(&lease, [(200, json!({ "id": "kybern", "machineId": ID, "expiresAt": "2026-12-29T12:00:00Z" }))]);
    let until = service.keep_awake(ID, Duration::from_secs(6 * 3600)).await.unwrap();
    assert_eq!(until.to_rfc3339(), "2026-12-29T12:00:00+00:00");
    assert_eq!(fake.seen(&lease)[0].body["ttlSeconds"], 3600);
}

// ---- instabox's own agent sign-ins ----

fn signed_in(wanted: &[ProviderKind], needed: &[ProviderKind]) -> BoxSpec {
    BoxSpec { service_sign_ins: wanted.iter().copied().collect(), needed_sign_ins: needed.iter().copied().collect(), ..spec() }
}

async fn asked_for(fake: &Fake) -> Vec<Value> {
    fake.seen("POST /v1/machines").iter().map(|seen| seen.body["agentLogins"].clone()).collect()
}

/// A person with no boxes yet; a create is answered with `answers` in turn.
async fn person(answers: impl IntoIterator<Item = (u16, Value)>) -> (Fake, std::sync::Arc<dyn crate::sandbox::service::SandboxService>) {
    let fake = Fake::start().await;
    let service = InstaboxKind::at(&fake.base).connect(KEY);
    fake.on("GET /v1/machines", [(200, json!({ "machines": [], "nextCursor": null }))]);
    fake.on("POST /v1/machines", answers);
    let (_, mut made) = labelled("creating");
    made["metadata"]["kybern-sign-ins"] = json!("claude-code.opencode");
    fake.on(&format!("GET /v1/machines/{ID}"), [(200, made)]);
    (fake, service)
}

#[tokio::test]
async fn a_new_box_is_signed_in_to_the_named_agents_the_person_has() {
    // Codex isn't connected, which instabox doesn't say.
    let no = || refusal(400, "bad_request", "That agent isn't connected.");
    let (fake, service) = person([no(), no(), accepted("op1", ID)]).await;
    let made = service.create(&signed_in(&[Codex, Opencode, ClaudeCode], &[])).await.unwrap();
    assert_eq!(made.service_sign_ins, Some([ClaudeCode, Opencode].into()), "from its label, also after a lost answer");
    assert_eq!(asked_for(&fake).await, [json!(["claude", "codex", "opencode"]), json!(["claude", "codex"]), json!(["claude", "opencode"])]);
    let sent = fake.seen("POST /v1/machines");
    assert_eq!(sent[2].body["metadata"], json!({ BOX_LABEL: spec().id, "kybern-sign-ins": "claude-code.opencode" }));
    assert_eq!((&sent[2].body["secrets"], &sent[2].body["vault"]), (&json!([]), &json!(false)));
    let keys: std::collections::BTreeSet<_> = sent.iter().map(|seen| seen.header("idempotency-key").to_string()).collect();
    assert_eq!(keys.len(), 3, "instabox repeats a refusal for its key");
}

#[tokio::test]
async fn nothing_is_made_without_a_sign_in_that_is_needed() {
    let (fake, service) = person([refusal(400, "bad_request", "That agent isn't connected.")]).await;
    let refused = service.create(&signed_in(&[ClaudeCode, Codex], &[ClaudeCode])).await.unwrap_err();
    assert_eq!(refused.kind, ServiceErrorKind::NoSignIns);
    assert_eq!(asked_for(&fake).await, [json!(["claude", "codex"]), json!(["claude"])], "never without Claude");
    // A key that acts for nobody is told so once.
    let (fake, service) = person([refusal(403, "permission_denied", "Not with this key.")]).await;
    assert_eq!(service.create(&signed_in(&[ClaudeCode, Codex], &[])).await.unwrap_err().kind, ServiceErrorKind::NoSignIns);
    assert_eq!(asked_for(&fake).await.len(), 1);
    // What has nothing to do with sign-ins isn't tried again as if it had.
    let (fake, service) = person([refusal(402, "credit_exhausted", "No credit.")]).await;
    assert_eq!(service.create(&signed_in(&[ClaudeCode, Codex], &[])).await.unwrap_err().kind, ServiceErrorKind::OutOfCredit);
    assert_eq!(asked_for(&fake).await.len(), 1);
}

#[tokio::test]
async fn a_name_that_is_taken_is_no_missing_sign_in() {
    let (somebody, mine) = (called(Uuid::from_u128(8)), called(spec().id));
    for (owner, expected) in [(somebody, Err(ServiceErrorKind::NameTaken)), (mine, Ok(()))] {
        let (fake, service) = person([refusal(400, "bad_request", "Pick another name.")]).await;
        fake.on("GET /v1/machines/acme-web-1", [owner]);
        let made = service.create(&signed_in(&[ClaudeCode, Codex], &[])).await;
        assert_eq!(made.map(drop).map_err(|error| error.kind), expected);
        assert_eq!(asked_for(&fake).await.len(), 1, "fewer agents don't free the name");
    }
}

#[tokio::test]
async fn only_a_shared_workspaces_key_says_which_sign_ins_there_are() {
    let fake = Fake::start().await;
    let service = InstaboxKind::at(&fake.base).connect(KEY);
    let org = |kind: &str, personal: bool| json!({ "id": "org_1", "name": "Personal", "tier": "pro", "kind": kind, "personal": personal });
    fake.on(
        "GET /v1/me",
        [
            // A key approved in the browser: made in the person's own org, which it names.
            (200, json!({ "login": "someone", "orgId": "org_1", "org": org("personal", true) })),
            // A key of a workspace to share acts for nobody.
            (200, json!({ "login": "team", "orgId": "org_2", "org": org("workspace", false) })),
            // An older server without `org`: whatever `orgId` is, it doesn't tell.
            (200, json!({ "login": "someone", "orgId": "org_1" })),
            (200, json!({ "login": "someone" })),
        ],
    );
    assert_eq!(service.agent_sign_ins().await.unwrap(), None, "a personal key");
    assert_eq!(service.agent_sign_ins().await.unwrap(), Some(Default::default()), "a workspace key");
    assert_eq!(service.agent_sign_ins().await.unwrap(), None, "an older server with orgId");
    assert_eq!(service.agent_sign_ins().await.unwrap(), None, "an older server");
}

#[tokio::test]
async fn a_box_that_runs_says_since_when_and_one_that_was_paused_does_not() {
    let fake = Fake::start().await;
    let service = InstaboxKind::at(&fake.base).connect(KEY);
    let since = "2026-12-30T07:49:02Z";
    let known = |state: &str| {
        let (status, mut answer) = labelled(state);
        answer["runStartedAt"] = json!(since);
        (status, answer)
    };
    fake.on(&format!("GET /v1/machines/{ID}"), [known("running"), known("suspended"), labelled("running")]);
    assert_eq!(service.state(ID).await.unwrap().running_since, Some(since.parse().unwrap()));
    assert_eq!(service.state(ID).await.unwrap().running_since, None);
    assert_eq!(service.state(ID).await.unwrap().running_since, None);
}

#[tokio::test]
async fn a_pause_of_instaboxs_own_is_told_apart_from_one_that_was_asked_for() {
    use ServiceErrorKind as K;
    let paused = async |state: &str, auto: Option<&str>, logs: (u16, Value)| {
        let fake = Fake::start().await;
        let (status, mut answer) = labelled(state);
        answer["autoSuspendedAt"] = json!(auto);
        fake.on(&format!("GET /v1/machines/{ID}"), [(status, answer)]);
        fake.on(&format!("GET /v1/machines/{ID}/logs"), [logs]);
        let why = InstaboxKind::at(&fake.base).connect(KEY).paused(ID).await;
        assert!(fake.changes().is_empty());
        why.map(|why| why.map(|why| why.kind)).map_err(|error| error.kind)
    };
    let did = |kind: &str, state: &str, trigger: Option<&str>| {
        let mut operation = json!({ "id": "op", "machineId": ID, "type": kind, "state": state, "error": null });
        if let Some(trigger) = trigger {
            operation["trigger"] = json!(trigger);
        }
        operation
    };
    let logs = |operations: &[Value]| (200, json!({ "console": "", "cursor": "0", "state": "suspended", "operations": operations }));
    let began = did("resume", "succeeded", None);
    for (trigger, kind) in [
        ("downgrade", K::PlanLimit),
        ("early_allowance_ended", K::PlanLimit),
        ("credit", K::OutOfCredit),
        ("max_run", K::RunLimit),
        ("idle", K::Paused),
        ("something_new", K::Paused),
    ] {
        let why = paused("suspended", None, logs(&[began.clone(), did("suspend", "succeeded", Some(trigger))])).await;
        assert_eq!(why, Ok(Some(kind)), "{trigger}");
    }
    // A client asked for the last one, which another machine's Kybern is too.
    let earlier = did("suspend", "succeeded", Some("downgrade"));
    let asked = [earlier.clone(), began.clone(), did("suspend", "succeeded", None)];
    assert_eq!(paused("suspended", None, logs(&asked)).await, Ok(None));
    // A try to wake it that failed changed nothing.
    assert_eq!(paused("suspended", None, logs(&[earlier.clone(), did("resume", "failed", None)])).await, Ok(Some(K::PlanLimit)));
    // It doesn't sleep.
    assert_eq!(paused("running", None, logs(&[earlier])).await, Ok(None));
    // Without the operations only its own mark counts.
    let broken = || refusal(500, "internal", "Sorry.");
    assert_eq!(paused("suspended", None, broken()).await, Err(K::Unreachable));
    assert_eq!(paused("suspended", Some("2026-12-30T07:49:02Z"), broken()).await, Ok(Some(K::Paused)));
}
