//! An iPhone on a cloud Mac, as a person and an agent at the home machine have it. The Mac is pretended; the box, its daemon and the
//! connection to it are those of every test here. A Mac costs $1.20 an hour, so most of this is about when one runs.

use std::sync::atomic::Ordering;

use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;

use super::*;
use crate::phones::pretend::PHONE;
use crate::sandbox::phone_host;

const HOUR: i64 = 1_200_000;

type Picture = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

impl World {
    /// The account has a saved Mac with Xcode.
    async fn with_macs() -> Self {
        let world = Self::kept().await;
        world.service.saves_mac(true);
        world
    }

    fn mac_params(&self) -> Value {
        json!({ "project_id": self.project.id, "service": fake::ID, "system": "iphone" })
    }

    async fn adds_iphone(&self) -> Uuid {
        self.call("sandboxes.create", self.mac_params()).await["box_id"].as_str().unwrap().parse().unwrap()
    }

    /// The phones of this Mac, as a client sees them.
    async fn iphones(&self, box_id: Uuid) -> Vec<Value> {
        let list = self.call("phones.list", json!({ "open": true })).await;
        let id = format!("box:{box_id}");
        list["phones"].as_array().unwrap().iter().filter(|phone| phone["id"].as_str().unwrap().starts_with(&id)).cloned().collect()
    }

    async fn iphone_is(&self, box_id: Uuid, state: &str) -> Value {
        let mut last = Vec::new();
        self.eventually(&format!("the iPhone is {state}"), async || {
            last = self.iphones(box_id).await;
            last.len() == 1 && last[0]["state"] == state
        })
        .await;
        last.remove(0)
    }

    /// One that was added and is on.
    async fn iphone(&self) -> Uuid {
        let box_id = self.adds_iphone().await;
        self.iphone_is(box_id, "on").await;
        box_id
    }

    async fn mac_stops(&self, box_id: Uuid) {
        self.eventually("the Mac is off", async || self.service.running().await == 0 && self.iphones(box_id).await[0]["state"] == "off")
            .await;
    }

    /// Time passes, and the Mac was looked at after it.
    async fn runs_on(&self, box_id: Uuid, minutes: i64) {
        let kept = self.service.calls(Op::KeepMac);
        self.pass(minutes);
        self.eventually("its service is asked to let it run", async || self.service.calls(Op::KeepMac) > kept).await;
        assert_eq!(self.row(box_id).state, SandboxBoxState::Awake);
        assert!(self.service.runs(box_id).await);
    }

    /// Somebody looks at a phone, for as long as this is open.
    async fn watches(&self, client: &Client, phone: &str) -> Picture {
        let screen = client.call_raw("phones.screen.open", json!({ "phone": phone })).await.unwrap();
        client.call_raw("phones.screen.control", json!({ "ticket": screen["ticket"] })).await.unwrap();
        let url = format!("{}{}/stream?high=1", self.home.http_url().replace("http", "ws"), screen["path"].as_str().unwrap());
        let (mut open, _) = connect_async(url).await.unwrap();
        let picture = async { while !matches!(open.next().await.unwrap().unwrap(), Message::Binary(bytes) if bytes[5] == 1) {} };
        tokio::time::timeout(WAIT, picture).await.expect("its picture comes through the home machine");
        open
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_iphone_that_a_person_adds_appears_and_its_mac_runs_for_as_long_as_they_look() {
    let world = World::with_macs().await;
    let sizes = world.call("sandboxes.sizes", json!({ "service": fake::ID, "system": "iphone" })).await;
    assert_eq!((&sizes["sizes"][0]["price_micros_per_hour"], sizes["sizes"].as_array().unwrap().len()), (&json!(HOUR), 1));
    let usual = world.call("sandboxes.sizes", json!({ "service": fake::ID })).await;
    assert!(!usual.to_string().contains("mac-"), "nobody chooses a Mac as a size");

    let waking = world.service.hold(Op::Create);
    let box_id = world.adds_iphone().await;
    waking.reached().await;
    let starting = world.iphones(box_id).await.remove(0);
    assert_eq!(
        (&starting["id"], &starting["state"], &starting["name"]),
        (&json!(format!("box:{box_id}")), &json!("starting"), &json!("iPhone"))
    );
    assert_eq!(starting["sandbox"]["price_micros_per_hour"], HOUR);
    waking.go();
    let phone = world.iphone_is(box_id, "on").await;
    assert_eq!((&phone["id"], &phone["name"]), (&json!(format!("box:{box_id}:{PHONE}")), &json!("iPhone 17 Pro")));
    let there = world.service.daemon(box_id).await.unwrap();
    assert!(there.store.projects_list().unwrap().is_empty() && !world.service.work_dir(box_id).await.join("projects").exists());
    assert_eq!((world.service.tools(box_id).await, world.service.calls(Op::Copy)), (0, 0), "nothing is brought there");

    let client = world.client().await;
    let open = world.watches(&client, phone["id"].as_str().unwrap()).await;
    world.runs_on(box_id, 20).await;
    world.runs_on(box_id, 9).await;
    drop(open);
    world.eventually("the picture is closed", async || !phone_host::is_watched(&world.home.state, box_id)).await;
    world.pass(4);
    world.mac_stops(box_id).await;
    assert_eq!(world.iphones(box_id).await[0]["name"], "iPhone 17 Pro", "the phones of one that is off are known");
    assert_eq!(world.iphones(box_id).await[0]["sandbox"]["asleep"], true);
    client.call_raw("phones.screen.open", json!({ "phone": phone["id"] })).await.expect_err("looking starts nothing");
    let wakes = world.service.calls(Op::Wake);
    assert_eq!(world.service.running().await, 0);

    world.call("phones.start", json!({ "phone": phone["id"] })).await;
    world.iphone_is(box_id, "on").await;
    assert_eq!(world.service.calls(Op::Wake), wakes + 1);
    world.call("sandboxes.delete", json!({ "box_id": box_id })).await;
    world.eventually("it is gone", async || world.iphones(box_id).await.is_empty() && world.service.list().await.unwrap().is_empty()).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_mac_that_nobody_uses_stops() {
    let world = World::with_macs().await;
    let box_id = world.iphone().await;
    // Whoever added it went away.
    world.pass(4);
    world.mac_stops(box_id).await;

    // A picture that was left open.
    let phone = format!("box:{box_id}:{PHONE}");
    world.call("phones.start", json!({ "phone": phone })).await;
    world.iphone_is(box_id, "on").await;
    let client = world.client().await;
    let mut open = world.watches(&client, &phone).await;
    world.runs_on(box_id, 25).await;
    use futures::SinkExt as _;
    let _ = open.send(Message::text(json!({ "type": "press", "button": "home" }).to_string())).await;
    world.eventually("the touch is known", async || phone_host::touched_within(&world.home.state, box_id, 1)).await;
    world.runs_on(box_id, 25).await;
    world.pass(6);
    world.mac_stops(box_id).await;

    // Its last phone is turned off.
    world.call("phones.start", json!({ "phone": phone })).await;
    world.iphone_is(box_id, "on").await;
    let _open = world.watches(&client, &phone).await;
    let stopping = world.service.hold(Op::Sleep);
    world.call("phones.stop", json!({ "phone": phone })).await;
    stopping.reached().await;
    world.eventually("its daemon is gone", async || world.home.state.sandboxes.open_link(box_id).is_none()).await;
    let phone = world.iphones(box_id).await.remove(0);
    assert_eq!((&phone["state"], &phone["sandbox"]["asleep"]), (&json!("off"), &json!(true)), "it doesn't start again");
    stopping.go();
    world.mac_stops(box_id).await;
    let spent = world.call("sandboxes.cost", json!({})).await;
    assert!(spent["sandboxes"][0]["cost"]["running_seconds"].as_i64().unwrap() > 50 * 60, "its time is counted: {spent}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_mac_that_could_not_be_had_says_so_and_none_is_left_running() {
    let world = World::with_macs().await;
    let fails = async |title: &str| {
        let box_id = world.adds_iphone().await;
        let mut phone = Value::Null;
        world
            .eventually(title, async || {
                phone = world.iphones(box_id).await.remove(0);
                phone["problem"]["title"] == title && phone["state"] == "off" && world.service.running().await == 0
            })
            .await;
        (box_id, phone)
    };
    world.service.saves_mac(false);
    let none = world.refused("sandboxes.create", world.mac_params()).await.problem().unwrap();
    assert_eq!(none.action.unwrap().id, "install_tool");
    assert_eq!(none.subject.as_deref(), Some(sandbox_subjects::NO_MAC));
    world.service.saves_mac(true);

    world.service.fail(Op::Create, ServiceErrorKind::NoCapacity);
    let (box_id, _) = fails("No Mac is free at Fake right now").await;
    assert_eq!(world.service.calls(Op::Create), 1, "it isn't asked for again by itself");
    world.call("phones.start", json!({ "phone": format!("box:{box_id}") })).await;
    world.iphone_is(box_id, "on").await;
    world.call("sandboxes.delete", json!({ "box_id": box_id })).await;
    world.eventually("it is gone", async || world.service.list().await.unwrap().is_empty()).await;

    // The service made it, and nobody here heard so.
    world.service.lose_answer(Op::Create);
    world.service.work(Op::Create);
    for _ in 0..2 {
        world.service.fail(Op::Create, ServiceErrorKind::Unreachable);
    }
    let (box_id, _) = fails("Fake can't be reached").await;
    assert!(world.row(box_id).service_box_id.is_some(), "it is known from now on");
    world.call("sandboxes.delete", json!({ "box_id": box_id })).await;
    world.eventually("it is gone", async || world.service.list().await.unwrap().is_empty()).await;

    world.service.mac_without_ios.store(true, Ordering::SeqCst);
    let (_, phone) = fails("The saved Mac has no iPhone simulators").await;
    assert_eq!(phone["problem"]["action"]["id"], "install_tool");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_mac_that_never_gets_ready_is_given_up() {
    let world = World::with_macs().await;
    world.service.breaks(Op::OpenLink, Some(ServiceErrorKind::Unreachable));
    let box_id = world.adds_iphone().await;
    world.mac_stops(box_id).await;
    world.service.breaks(Op::OpenLink, None);

    // Kybern is closed while it starts.
    let mut world = world;
    let waking = world.service.hold(Op::OpenLink);
    world.call("sandboxes.retry", json!({ "box_id": box_id })).await;
    waking.reached().await;
    world.restart_home().await;
    world.keep();
    waking.go();
    let phone = world.iphone_is(box_id, "off").await;
    assert_eq!(phone["problem"]["title"], "The iPhone didn’t start");
    world.pass(4);
    world.pass(6);
    world.mac_stops(box_id).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_monthly_limit_holds_for_macs_also_while_they_run() {
    let world = World::with_macs().await;
    let limit = async |micros: i64| {
        let mut settings = world.home.state.settings.get();
        settings.sandboxes.monthly_limit = Some(SandboxMonthlyLimit { micros, currency: "USD".into(), time_zone: Some("UTC".into()) });
        world.call("settings.update", json!({ "settings": settings })).await;
    };
    limit(HOUR / 3).await;
    let box_id = world.iphone().await;
    let client = world.client().await;
    let phone = format!("box:{box_id}:{PHONE}");
    let _open = world.watches(&client, &phone).await;
    world.runs_on(box_id, 15).await;
    world.pass(6);
    world.eventually("it says why", async || world.iphones(box_id).await[0]["problem"]["subject"] == sandbox_subjects::MONTHLY_LIMIT).await;
    world.mac_stops(box_id).await;
    let wakes = world.service.calls(Op::Wake);
    let refused = world.refused("phones.start", json!({ "phone": phone })).await.problem().unwrap();
    assert_eq!(refused.subject.as_deref(), Some(sandbox_subjects::MONTHLY_LIMIT));
    assert!(world.refused("sandboxes.create", world.mac_params()).await.problem().is_some());
    assert_eq!(world.service.calls(Op::Wake), wakes);
    limit(HOUR * 3).await;
    world.call("phones.start", json!({ "phone": phone })).await;
    world.iphone_is(box_id, "on").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn no_thread_works_on_a_mac() {
    let world = World::with_macs().await;
    let box_id = world.iphone().await;
    for sandbox in [json!({ "service": fake::ID, "box_id": box_id }), json!({ "service": fake::ID, "new": true, "system": "iphone" })] {
        let mut params = world.create_params(None);
        params["sandbox"] = sandbox;
        let refused = world.refused("threads.create", params).await.problem().unwrap();
        assert_eq!(refused.title.as_deref(), Some("No thread can work in an iPhone sandbox"));
    }
    // A thread that asks for none in particular gets one of its own.
    let id = world.thread("say hi").await;
    world.says(id, "hi").await;
    assert_ne!(world.box_of(id).await, box_id);
}

/// The owner's own case: the thread and its agent are in a Linux sandbox, and the iPhone runs on a Mac of the same home machine.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_agent_in_a_sandbox_tests_what_it_builds_on_an_iphone() {
    let world = World::with_macs().await;
    let mut settings = world.home.state.settings.get();
    settings.phones.agents = Some(true);
    world.home.state.settings.set(settings).unwrap();
    let project = json!({ "project_id": world.project.id, "service": fake::ID, "agents": "allowed", "env_files": [] });
    world.call("sandboxes.project.update", project).await;
    let mac = world.iphone().await;
    world.pass(4);
    world.mac_stops(mac).await;

    let mut params = world.create_params(None);
    (params["permission_mode"], params["sandbox"]["new"]) = (json!("full-access"), json!(true));
    let id: ThreadId = world.call("threads.create", params).await["id"].as_str().unwrap().parse().unwrap();
    world.send(id, "wait boxed").await;
    world.service.script.reached("boxed").await;
    let there = world.service.daemon(world.box_of(id).await).await.unwrap();
    let turn = there.store.latest_event_of_kinds(id, &["turn_started"]).unwrap().unwrap().turn_id;
    let ask = async |name: &str, arguments: Value| {
        let call = json!({ "turn_id": turn, "name": name, "arguments": arguments });
        let asked = serde_json::to_value(crate::sandbox::calls::Asked { call: Uuid::now_v7(), new: Some(call) }).unwrap();
        there.box_home.as_ref().unwrap().ask(id, BoxRequestKind::Tool, asked).await.unwrap()
    };
    let mut told = world.home.state.phones.subscribe_opened();
    let listed = ask("kybern_phone_list", json!({})).await.to_string();
    let phone = format!("box:{mac}:{PHONE}");
    assert!(listed.contains(&phone) && listed.contains("$1.20 an hour"), "{listed}");
    assert_eq!(world.service.running().await, 1, "looking starts nothing");

    let named = listed.split('"').find(|word| word.ends_with(&phone)).unwrap();
    let opened = ask("kybern_phone_open", json!({ "phone": named })).await.to_string();
    assert!(opened.contains("iPhone 17 Pro") && opened.contains("\"on\""), "{opened}");
    let shown = told.recv().await.unwrap();
    assert_eq!((shown.thread_id, shown.phone), (id, phone), "the panel of the thread shows it");

    let page = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = page.local_addr().unwrap().port();
    tokio::spawn(async move { axum::serve(page, axum::Router::new().fallback(|| async { "the shop in the sandbox" })).await });
    let said = ask("kybern_phone_use", json!({ "commands": [format!("open http://localhost:{port}/cart")] })).await.to_string();
    assert!(said.contains("the shop in the sandbox"), "{said}");
    let folder = there.store.thread_get(id).unwrap().unwrap().cwd;
    std::fs::write(format!("{folder}/shop.app"), "an app that was built in the sandbox").unwrap();
    let packed = std::process::Command::new("tar").args(["-czf", "shop.tar.gz", "shop.app"]).current_dir(&folder).status().unwrap();
    assert!(packed.success());
    let said = ask("kybern_phone_use", json!({ "commands": ["install shop.tar.gz"] })).await.to_string();
    assert!(said.contains("an app that was built in the sandbox"), "{said}");

    // It builds for a while, and the Mac waits. Its turn ends, and the Mac doesn't.
    world.runs_on(mac, 8).await;
    world.service.script.open("boxed");
    world.until("its turn ended", id, |got| got.thread.status == ThreadStatus::Idle).await;
    world.pass(3);
    world.eventually("the Mac is off", async || !world.service.runs(mac).await).await;
    assert!(world.row(mac).closing_at.is_none());
}

/// Nobody added one yet: the agent in its Linux sandbox asks for it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_yes_to_an_agent_starts_one_mac_once() {
    let world = World::with_macs().await;
    let mut settings = world.home.state.settings.get();
    settings.phones.agents = Some(true);
    world.home.state.settings.set(settings).unwrap();
    let mut params = world.create_params(None);
    (params["permission_mode"], params["sandbox"]["new"]) = (json!("full-access"), json!(true));
    let id: ThreadId = world.call("threads.create", params).await["id"].as_str().unwrap().parse().unwrap();
    world.send(id, "wait boxed").await;
    world.service.script.reached("boxed").await;
    let tool = |name: &'static str, arguments: Value| world.service.script.tool(id, name, arguments);
    let macs = || phone_host::all(&world.home.state.store);
    let listed = tool("kybern_phone_list", json!({})).await.unwrap();
    let entry = listed["can_add"][0].clone();
    assert_eq!(entry["name"], "an iPhone in a new fake sandbox", "{listed}");
    let open = || tool("kybern_phone_open", json!({ "phone": entry["id"] }));
    let card = |decision: &'static str| new_phones::answers(&world, id, PHONE_SANDBOX_TOOL, decision);

    // It doesn't come, and asking again and again doesn't try again and again.
    world.service.fail(Op::Create, ServiceErrorKind::NoCapacity);
    let before = world.service.calls(Op::Create);
    let (failed, input) = tokio::join!(open(), card("allow_once"));
    assert_eq!((&input["phone"], &input["price_micros_per_hour"]), (&json!("ios"), &json!(HOUR)));
    for failed in [failed, open().await, open().await] {
        assert!(failed.as_ref().unwrap_err().contains("No Mac is free at Fake right now"), "{failed:?}");
    }
    assert_eq!((world.service.calls(Op::Create), macs().len()), (before + 1, 1));
    world.call("sandboxes.delete", json!({ "box_id": macs()[0].id })).await;
    world.eventually("it is gone", async || macs().is_empty()).await;

    let (first, second, _) = tokio::join!(open(), open(), card("allow_once"));
    for done in [first, second, open().await] {
        assert_eq!(done.as_ref().unwrap()["state"], "on", "{done:?}");
    }
    let mac = macs()[0].id;
    assert_eq!((world.service.calls(Op::Create), macs().len()), (before + 2, 1));
    assert!(world.service.runs(mac).await && macs()[0].agent_created);

    // It thinks for long, and the Mac stops. The yes was to one start.
    world.pass(11);
    world.eventually("the Mac is off", async || !world.service.runs(mac).await).await;
    let wakes = world.service.calls(Op::Wake);
    let (refused, input) = tokio::join!(open(), card("deny"));
    assert!(refused.unwrap_err().contains("Don't ask again"));
    assert_eq!((&input["existing"], &input["price_micros_per_hour"]), (&json!(true), &json!(HOUR)));
    assert_eq!(world.service.calls(Op::Wake), wakes);
    world.service.script.open("boxed");
}
