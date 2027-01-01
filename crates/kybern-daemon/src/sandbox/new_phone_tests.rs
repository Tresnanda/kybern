//! A sandbox that an agent asks for because of the phone in it.

use super::*;
use crate::phones::pretend::Mac;

const ANDROID: &[SandboxSystemInfo] = &[SandboxSystemInfo {
    system: SandboxSystem::Android,
    in_chats: false,
    min_cpus: Some(4),
    min_memory_mb: Some(8192),
    without_service_sign_ins: false,
}];
const NEW: &str = "new:fake:android";

/// The service has Android, and the person said what they said about phones.
fn ready(world: &World, agents: Option<bool>) {
    world.service.set_capabilities(|can| can.systems = ANDROID);
    let settings = world.home.state.settings.get();
    world.home.state.settings.set(Settings { phones: PhoneSettings { agents }, ..settings }).unwrap();
    tokio::spawn(crate::phones::run(world.home.state.clone()));
}

/// An agent in the middle of its turn, in Full access: on the home machine, or in a box.
async fn at_work(world: &World, in_box: bool) -> ThreadId {
    let mut params = world.create_params(None);
    params["permission_mode"] = json!("full-access");
    if !in_box {
        params.as_object_mut().unwrap().remove("sandbox");
    }
    let id = world.call("threads.create", params).await["id"].as_str().unwrap().parse().unwrap();
    world.send(id, "wait turn").await;
    agent(world, in_box).reached("turn").await;
    id
}

fn agent(world: &World, in_box: bool) -> &Script {
    if in_box { &world.service.script } else { world.here.as_ref().unwrap() }
}

pub(super) async fn answers(world: &World, id: ThreadId, tool: &str, decision: &str) -> Value {
    let got = world.until(tool, id, |got| got.pending_approvals.iter().any(|card| card.tool_name == tool)).await;
    let card = got.pending_approvals.into_iter().find(|card| card.tool_name == tool).unwrap();
    world.call("approvals.respond", json!({ "approval_id": card.id, "decision": decision })).await;
    card.input
}

fn made(world: &World) -> Vec<SandboxBoxRow> {
    let boxes = world.home.state.store.sandbox_boxes().unwrap();
    boxes.into_iter().filter(|row| systems::is(row, SandboxSystem::Android) && row.deleted_at.is_none()).collect()
}

/// The new box gets a phone, as its system would bring one.
async fn phone_comes(world: &World) -> Mac {
    let mut there = None;
    world
        .eventually("a box for the phone runs", async || {
            if let Some(row) = made(world).first() {
                there = world.service.daemon(row.id).await;
            }
            there.is_some()
        })
        .await;
    Mac::for_daemon(&there.unwrap().phones).await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_agent_gets_a_phone_in_a_new_sandbox_after_the_user_said_yes_to_it() {
    let world = World::with(Some(Script::default())).await;
    world.keep();
    ready(&world, Some(true));
    // That agents may use sandboxes for this project says nothing about one that nobody asked for.
    let project = json!({ "project_id": world.project.id, "service": fake::ID, "agents": "allowed" });
    world.call("sandboxes.project.update", project).await;
    std::fs::write(world.cluster.dir.path().join("app/.env"), "KEY=made-up").unwrap();
    let id = at_work(&world, false).await;
    let tool = |name: &'static str, arguments: Value| agent(&world, false).tool(id, name, arguments);
    let mut opened = world.home.state.phones.subscribe_opened();
    let list = tool("kybern_phone_list", json!({})).await.unwrap();
    assert_eq!(list["can_add"][0]["id"], NEW, "{list}");

    let open = || tool("kybern_phone_open", json!({ "phone": NEW }));
    let (first, second, input, _phone) =
        tokio::join!(open(), open(), answers(&world, id, PHONE_SANDBOX_TOOL, "allow_once"), phone_comes(&world));
    assert_eq!((&input["phone"], &input["service"]), (&json!("android"), &json!(fake::ID)), "{input}");
    assert_eq!(input["price_micros_per_hour"], 200_000, "of the smallest size that Android runs on");
    let boxes = made(&world);
    let (one, shown) = (boxes.len(), format!("box:{}", boxes[0].id));
    assert_eq!((one, world.service.calls(Op::Create)), (1, 1), "two calls at once make one sandbox");
    assert!(boxes[0].agent_created, "it counts for the limits of agents");
    for done in [first, second] {
        assert_eq!(done.as_ref().unwrap()["state"], "on", "{done:?}");
    }
    assert_eq!(opened.recv().await.unwrap().phone, shown, "it can be watched beside the chat");

    // Once more finds the same one, without a question, and it is used and listed like any other.
    assert_eq!(open().await.unwrap()["state"], "on");
    let said = tool("kybern_phone_use", json!({ "commands": ["snapshot -i"] })).await.unwrap();
    assert!(said.as_str().unwrap().contains("snapshot"), "{said}");
    assert_eq!(tool("kybern_phone_list", json!({})).await.unwrap()["phones"][0]["id"], shown.as_str());
    assert_eq!(made(&world).len(), 1);

    // A yes was for that one.
    world.call("sandboxes.delete", json!({ "box_id": boxes[0].id })).await;
    world.eventually("it is deleted", async || made(&world).is_empty()).await;
    let (refused, _) = tokio::join!(open(), answers(&world, id, PHONE_SANDBOX_TOOL, "deny"));
    assert!(refused.unwrap_err().contains("doesn't want this sandbox"));
    assert_eq!(world.service.calls(Op::Create), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_agent_in_a_sandbox_asks_for_phones_and_its_home_machine_makes_the_new_one() {
    let world = World::new().await;
    ready(&world, None);
    let id = at_work(&world, true).await;
    let tool = |name: &'static str, arguments: Value| agent(&world, true).tool(id, name, arguments);
    let (list, input) = tokio::join!(tool("kybern_phone_list", json!({})), answers(&world, id, PHONES_AGENTS_TOOL, "allow_always"));
    assert_eq!(input, json!({}));
    let entry = list.as_ref().unwrap()["can_add"][0]["id"].as_str().unwrap_or_else(|| panic!("{list:?}")).to_owned();
    assert_eq!(world.home.state.settings.get().phones.agents, Some(true));

    let (done, _, _phone) = tokio::join!(
        tool("kybern_phone_open", json!({ "phone": entry })),
        answers(&world, id, PHONE_SANDBOX_TOOL, "allow_once"),
        phone_comes(&world)
    );
    assert_eq!(done.unwrap()["state"], "on");
    let said = tool("kybern_phone_use", json!({ "commands": ["snapshot -i"] })).await.unwrap();
    assert!(said.as_str().unwrap().contains("snapshot"), "{said}");
    let list = tool("kybern_phone_list", json!({})).await.unwrap();
    assert!(list["phones"][0]["id"].as_str().unwrap().ends_with(&format!("/box:{}", made(&world)[0].id)), "{list}");
    // Every other kind stays refused.
    let other = json!({ "task": "x", "workspace": "sandbox", "sandbox": "other", "system": "android" });
    assert!(tool("kybern_agent_delegate", other).await.unwrap_err().contains("You work in a sandbox yourself"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_user_is_not_asked_for_a_phone_that_the_limits_forbid() {
    let world = World::with(Some(Script::default())).await;
    ready(&world, Some(true));
    let id = at_work(&world, false).await;
    let limits = |change: fn(&mut SandboxSettings)| {
        let mut settings = world.home.state.settings.get();
        change(&mut settings.sandboxes);
        world.home.state.settings.set(settings).unwrap();
    };
    for (change, says) in [
        ((|all| all.agents.max_cpus = 2) as fn(&mut SandboxSettings), "at most 2"),
        (|all| (all.agents.max_cpus, all.agents.max_sandboxes) = (16, 0), "already have 0 sandboxes"),
    ] {
        limits(change);
        let refused = agent(&world, false).tool(id, "kybern_phone_open", json!({ "phone": NEW })).await.unwrap_err();
        assert!(refused.contains(says) && refused.contains("Ask the user"), "{refused}");
    }
    assert!(world.home.state.store.approvals_pending(None).unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_thread_can_work_in_a_sandbox_that_was_made_for_its_phone() {
    let world = World::with(Some(Script::default())).await;
    ready(&world, Some(true));
    let id = at_work(&world, false).await;
    let open = agent(&world, false).tool(id, "kybern_phone_open", json!({ "phone": NEW }));
    let (done, _, _phone) = tokio::join!(open, answers(&world, id, PHONE_SANDBOX_TOOL, "allow_once"), phone_comes(&world));
    done.unwrap();
    let joined = world.thread_in(Some(made(&world)[0].id), "say ready").await;
    world.says(joined, "ready").await;
}
