//! An agent of a chat outside a sandbox uses the phone of an Android sandbox. The phone is the pretended one; the box, its daemon and
//! the connection to it are those of every test here.

use super::*;
use crate::phones::pretend::Mac;

const LIST: &str = "kybern_phone_list";
const OPEN: &str = "kybern_phone_open";
const USE: &str = "kybern_phone_use";
const CLOSE: &str = "kybern_phone_close";

fn agents_may(world: &World, may: bool) {
    let mut settings = world.home.state.settings.get();
    settings.phones.agents = Some(may);
    world.home.state.settings.set(settings).unwrap();
}

/// A made sandbox of the project that runs Android, asleep and without a thread.
async fn android(world: &World, project: ProjectId, name: &str) -> Uuid {
    let made = world.call("sandboxes.create", json!({ "project_id": project, "service": fake::ID, "name": name })).await;
    let box_id: Uuid = made["box_id"].as_str().unwrap().parse().unwrap();
    let store = &world.home.state.store;
    world.eventually("it is made and sleeps", async || store.sandbox_box(box_id).unwrap().unwrap().state == SandboxBoxState::Asleep).await;
    store.sandbox_box_update(box_id, |row| systems::set(row, Some(SandboxSystem::Android))).unwrap();
    box_id
}

/// An agent at home, and the sandbox with the phone.
async fn caller(may: &str) -> (Caller, Uuid) {
    let here = Script::default();
    let world = World::with(Some(here.clone())).await;
    world.keep();
    agents_may(&world, true);
    let box_id = android(&world, world.project.id, "pocket").await;
    (Caller::in_world(world, here, may).await, box_id)
}

/// Once the box runs, any phone does for what goes through here.
async fn has_phone(world: &World, box_id: Uuid) -> Mac {
    let mut there = None;
    world
        .eventually("the box runs", async || {
            there = world.service.daemon(box_id).await;
            there.is_some()
        })
        .await;
    Mac::for_daemon(&there.unwrap().phones).await
}

async fn opens(caller: &Caller, box_id: Uuid) -> Mac {
    let (opened, mac) = tokio::join!(caller.tool(OPEN, json!({ "phone": format!("box:{box_id}") })), has_phone(&caller.world, box_id));
    let opened = opened.unwrap();
    assert_eq!(opened["state"], "on", "{opened}");
    mac
}

/// A page on this machine alone.
async fn page(says: &'static str) -> u16 {
    let page = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = page.local_addr().unwrap().port();
    tokio::spawn(async move { axum::serve(page, axum::Router::new().fallback(move || async move { says })).await });
    port
}

fn is_awake(world: &World, box_id: Uuid) -> bool {
    world.home.state.store.sandbox_box(box_id).unwrap().unwrap().state == SandboxBoxState::Awake
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_agent_outside_uses_the_phone_of_a_sandbox_with_what_is_on_its_own_machine() {
    let (caller, box_id) = caller("allowed").await;
    let world = &caller.world;
    let wakes = world.service.calls(Op::Wake);
    let mut told = world.home.state.phones.subscribe_opened();
    let listed = caller.tool(LIST, json!({})).await.unwrap()["phones"][0].clone();
    assert_eq!((&listed["id"], &listed["machine"], &listed["state"]), (&json!(format!("box:{box_id}")), &json!("pocket"), &json!("off")));
    assert!(listed["asleep"].as_str().unwrap().contains("costs"), "{listed}");
    assert_eq!(world.service.calls(Op::Wake), wakes, "listing wakes nothing");
    let early = caller.tool(USE, json!({ "phone": listed["id"], "commands": ["snapshot -i"] })).await.unwrap_err();
    assert!(early.contains(OPEN), "{early}");

    let _mac = opens(&caller, box_id).await;
    let shown = told.try_recv().unwrap();
    assert_eq!((shown.thread_id, shown.machine_id, shown.phone), (caller.id, None, format!("box:{box_id}")));
    assert_eq!(caller.tool(LIST, json!({})).await.unwrap()["phones"][0]["state"], "on");

    // Its page, twice, so that a second connection comes too, and its file.
    let port = page("the shop at home").await;
    for _ in 0..2 {
        let said = caller.tool(USE, json!({ "commands": [format!("open http://localhost:{port}/cart")] })).await.unwrap();
        assert!(said.as_str().unwrap().contains("the shop at home"), "{said}");
    }
    std::fs::write(caller.app().join("shop.apk"), "an app that was built at home").unwrap();
    let said = caller.tool(USE, json!({ "commands": ["install shop.apk"] })).await.unwrap();
    assert_eq!(said, "an app that was built at home");
    let missing = caller.tool(USE, json!({ "commands": ["install gone.apk"] })).await.unwrap_err();
    assert!(missing.contains("There is no file"), "{missing}");
    let picture = caller.here.content(caller.id, USE, json!({ "commands": ["screenshot"] })).await.unwrap();
    assert_eq!(picture[0]["type"], "image", "{picture:?}");

    // Nothing of Kybern's own is behind a port of the box.
    let own = world.home.state.port.load(std::sync::atomic::Ordering::Relaxed);
    let refused = caller.tool(USE, json!({ "commands": [format!("open http://localhost:{own}/")] })).await.unwrap_err();
    assert!(refused.contains("belongs to Kybern"), "{refused}");

    let closed = caller.tool(CLOSE, json!({ "turn_off": true })).await.unwrap();
    assert!(closed["note"].as_str().unwrap().contains("sandbox"), "{closed}");
    assert!(caller.tool(USE, json!({ "phone": listed["id"], "commands": ["snapshot -i"] })).await.is_err(), "it let go");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn what_the_phone_reaches_ends_with_the_agents_use_of_it() {
    let (caller, box_id) = caller("allowed").await;
    let world = &caller.world;
    let _mac = opens(&caller, box_id).await;
    // Larger than one message, and several at once, as the parts of a page are.
    let whole = "the shop at home ".repeat(20_000);
    let port = page(whole.clone().leak()).await;
    caller.tool(USE, json!({ "commands": [format!("open http://localhost:{port}/")] })).await.unwrap();
    let state = &world.home.state;
    let link = state.sandboxes.open_link(box_id).unwrap();
    // The same one again: where it is in the box.
    let there = crate::phones::boxes::way(state, &link, (caller.id, box_id), port).await.unwrap();
    let ask = || reqwest::Client::builder().no_proxy().build().unwrap().get(format!("http://127.0.0.1:{there}/")).send();
    for answer in futures::future::join_all((0..12).map(|_| ask())).await {
        assert!(answer.unwrap().text().await.unwrap() == whole);
    }
    caller.tool(CLOSE, json!({})).await.unwrap();
    world.eventually("the port in the box is closed", async || ask().await.is_err()).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_sandbox_stays_awake_for_an_agent_at_its_phone_and_sleeps_after_it() {
    let (caller, box_id) = caller("allowed").await;
    let world = &caller.world;
    let _mac = opens(&caller, box_id).await;
    let there = world.service.daemon(box_id).await.unwrap();
    assert!(there.phones.has_guest(), "the service hears that the box is busy");
    for _ in 0..3 {
        world.pass(4);
        caller.tool(USE, json!({ "commands": ["snapshot -i"] })).await.unwrap();
    }
    caller.tool(CLOSE, json!({})).await.unwrap();
    assert!(!there.phones.has_guest() && is_awake(world, box_id));
    world.pass(6);
    world.eventually("it sleeps again", async || !is_awake(world, box_id)).await;
    let wakes = world.service.calls(Op::Wake);
    assert_eq!(caller.tool(LIST, json!({})).await.unwrap()["phones"][0]["state"], "off");
    assert_eq!(world.service.calls(Op::Wake), wakes);

    // A person wakes it from the Phone panel, and it counts that they are there, also without a thread in it.
    world.call("phones.start", json!({ "phone": format!("box:{box_id}") })).await;
    world.eventually("it is awake", async || is_awake(world, box_id) && world.home.state.sandboxes.open_link(box_id).is_some()).await;
    world.service.visited(box_id, Some(0)).await;
    // The first half minute is Kybern's own.
    world.pass(1);
    let since = world.home.state.sandboxes.now();
    let noted = || world.home.state.store.sandbox_box(box_id).unwrap().unwrap().data["life"]["visited_at"].clone();
    world
        .eventually("their visit is noted", async || {
            world.pass(0);
            serde_json::from_value::<chrono::DateTime<chrono::Utc>>(noted()).is_ok_and(|at| at + chrono::Duration::minutes(1) > since)
        })
        .await;
}

/// Answer the card about phones in sandboxes, and what it said.
async fn answers(caller: &Caller, decision: &str) -> Value {
    let mine = |card: &ApprovalRequest| card.tool_name == PHONE_SANDBOX_TOOL;
    let got = caller.world.until("a card", caller.id, |got| got.pending_approvals.iter().any(mine)).await;
    let card = got.pending_approvals.into_iter().find(mine).unwrap();
    caller.world.call("approvals.respond", json!({ "approval_id": card.id, "decision": decision })).await;
    card.input
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_chat_is_asked_once_whether_it_may_wake_the_phones_of_sandboxes() {
    let (caller, box_id) = caller("ask").await;
    let (_mac, asked) = tokio::join!(opens(&caller, box_id), answers(&caller, "allow_once"));
    assert_eq!((&asked["existing"], &asked["phone"], &asked["service"]), (&json!(true), &json!("android"), &json!(fake::ID)));
    assert!(asked["price_micros_per_hour"].as_i64().is_some_and(|price| price > 0), "{asked}");
    caller.tool(CLOSE, json!({})).await.unwrap();
    caller.here.open("caller");
    caller.world.until("the turn ends", caller.id, |got| got.thread.status == ThreadStatus::Idle).await;
    caller.begins_turn("now the other page", "later").await;
    // A card would hold this up.
    let again = caller.tool(OPEN, json!({ "phone": format!("box:{box_id}") })).await.unwrap();
    assert_eq!(again["state"], "on", "{again}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_phone_of_a_sandbox_follows_the_rules_for_sandboxes_and_for_phones() {
    let (caller, box_id) = caller("ask").await;
    let world = &caller.world;
    let wakes = world.service.calls(Op::Wake);
    let open = || caller.tool(OPEN, json!({ "phone": format!("box:{box_id}") }));
    let (declined, _) = tokio::join!(open(), answers(&caller, "deny"));
    let declined = declined.unwrap_err();
    assert!(declined.contains("doesn't want") && declined.contains("another phone"), "{declined}");
    assert_eq!(world.service.calls(Op::Wake), wakes, "nothing woke it");

    let nothing = async || assert_eq!(caller.tool(LIST, json!({})).await.unwrap()["phones"], json!([]));
    let may = async |may: &str| {
        let project = json!({ "project_id": world.project.id, "service": fake::ID, "agents": may });
        world.call("sandboxes.project.update", project).await;
    };
    may("off").await;
    nothing().await;
    assert!(open().await.unwrap_err().contains("There is no phone"));
    may("allowed").await;
    agents_may(world, false);
    assert!(caller.tool(LIST, json!({})).await.unwrap_err().contains("Agents may not use phones"), "it says why there is none");
    assert!(open().await.unwrap_err().contains("Agents may not use phones"));
    agents_may(world, true);

    // Another project's sandbox is as far away as for the agents that this one starts.
    let other = world.cluster.dir.path().join("other");
    repository(&other);
    let other = world.call("projects.add", json!({ "path": other })).await;
    let other: ProjectId = other.get("project").unwrap_or(&other)["id"].as_str().unwrap().parse().unwrap();
    setup::decide(&world.home.state.store, other, SandboxSetupState::Declined, Vec::new()).unwrap();
    let theirs = android(world, other, "theirs").await;
    let wakes = world.service.calls(Op::Wake);
    let listed = caller.tool(LIST, json!({})).await.unwrap()["phones"].clone();
    assert_eq!((listed.as_array().unwrap().len(), &listed[0]["id"]), (1, &json!(format!("box:{box_id}"))));
    assert!(caller.tool(OPEN, json!({ "phone": format!("box:{theirs}") })).await.unwrap_err().contains("There is no phone"));
    assert_eq!(world.service.calls(Op::Wake), wakes);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_agent_in_a_sandbox_gets_no_phone_of_another_one() {
    let world = World::kept().await;
    agents_may(&world, true);
    let box_id = android(&world, world.project.id, "pocket").await;
    let mut params = world.create_params(None);
    (params["permission_mode"], params["sandbox"]["new"]) = (json!("full-access"), json!(true));
    let created = world.call("threads.create", params).await;
    let id: ThreadId = created["id"].as_str().unwrap().parse().unwrap();
    world.send(id, "wait boxed").await;
    world.service.script.reached("boxed").await;
    let there = world.service.daemon(world.box_of(id).await).await.unwrap();
    let turn = there.store.latest_event_of_kinds(id, &["turn_started"]).unwrap().unwrap().turn_id;
    // What a box that somebody else took over would ask for.
    let ask = async |name: &str, arguments: Value| {
        let call = json!({ "turn_id": turn, "name": name, "arguments": arguments });
        let asked = serde_json::to_value(crate::sandbox::calls::Asked { call: Uuid::now_v7(), new: Some(call) }).unwrap();
        there.box_home.as_ref().unwrap().ask(id, BoxRequestKind::Tool, asked).await.unwrap().to_string()
    };
    assert!(!ask(LIST, json!({})).await.contains("box:"));
    for name in [OPEN, USE] {
        let refused = ask(name, json!({ "phone": format!("box:{box_id}"), "commands": ["snapshot -i"] })).await;
        assert!(refused.contains("another sandbox"), "{refused}");
    }
}
