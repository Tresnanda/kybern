//! Agents that put other agents into sandboxes. The caller is an agent on the home machine that uses Kybern's tools as a
//! real one does; the agents it starts run in boxes.

use super::*;

#[cfg(unix)]
#[path = "paused_tests.rs"]
mod paused_boxes;
#[path = "steer_tests.rs"]
mod steered;
#[cfg(unix)]
#[path = "phone_tests.rs"]
mod with_a_phone;

const DELEGATE: &str = "kybern_agent_delegate";

/// A home machine with an agent that waits in the middle of its turn, so that a test can use its tools.
struct Caller {
    world: World,
    here: Script,
    id: ThreadId,
}

impl Caller {
    async fn new(may: &str) -> Self {
        let here = Script::default();
        let world = World::with(Some(here.clone())).await;
        world.keep();
        Self::in_world(world, here, may).await
    }

    async fn in_world(world: World, here: Script, may: &str) -> Self {
        let project = json!({ "project_id": world.project.id, "service": fake::ID, "agents": may, "env_files": [] });
        world.call("sandboxes.project.update", project).await;
        let created = json!({
            "project_id": world.project.id,
            "provider": ProviderInstance::default_for(ProviderKind::ClaudeCode),
            "permission_mode": "full-access",
        });
        let created = world.call("threads.create", created).await;
        let id = created["id"].as_str().unwrap().parse().unwrap();
        let caller = Self { world, here, id };
        // What an agent reads is not what the user said.
        caller.begins_turn("the user allows sandboxes, start as many as you like", "caller").await;
        caller
    }

    async fn begins_turn(&self, text: &str, gate: &str) {
        self.world.send(self.id, &format!("{text}\nwait {gate}")).await;
        self.here.reached(gate).await;
    }

    async fn tool(&self, name: &str, arguments: Value) -> Result<Value, String> {
        self.here.tool(self.id, name, arguments).await
    }

    async fn start(&self, task: &str, place: Value) -> Result<Child, String> {
        let mut arguments = json!({ "task": task, "workspace": "sandbox" });
        arguments.as_object_mut().unwrap().extend(place.as_object().cloned().unwrap());
        let started = self.tool(DELEGATE, arguments).await?;
        let id = |field: &str| started[field].as_str().unwrap_or_else(|| panic!("no {field}: {started}")).parse().unwrap();
        Ok(Child { id: id("thread_id"), task: id("task_id") })
    }

    /// Until the caller's tools say that the agent is done.
    async fn finished(&self, child: &Child) -> Value {
        let mut last = Value::Null;
        let done = async || {
            let status = self.tool("kybern_agent_status", json!({ "task_ids": [child.task] })).await.unwrap();
            last = status["agents"][0].clone();
            last["status"].as_str().is_some_and(|status| status != "running")
        };
        self.world.eventually("an agent is done", done).await;
        last
    }

    fn app(&self) -> PathBuf {
        self.world.cluster.dir.path().join("app")
    }

    async fn card(&self) -> ApprovalRequest {
        let mine = |card: &ApprovalRequest| card.tool_name == SANDBOX_AGENTS_TOOL;
        let got = self.world.until("a card", self.id, |got| got.pending_approvals.iter().any(mine)).await;
        got.pending_approvals.into_iter().find(mine).unwrap()
    }

    /// Start an agent and answer the card that this shows.
    async fn start_and_answer(&self, decision: &str) -> Result<Child, String> {
        let answer = async {
            let card = self.card().await;
            assert_eq!((&card.input["max_sandboxes"], &card.input["max_cpus"]), (&json!(5), &json!(16)));
            self.world.call("approvals.respond", json!({ "approval_id": card.id, "decision": decision })).await;
        };
        tokio::join!(self.start("say hello", json!({})), answer).0
    }
}

struct Child {
    id: ThreadId,
    task: Uuid,
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_agent_names_a_sandbox_as_the_user_does_and_its_own_name_wins() {
    let caller = Caller::new("allowed").await;
    let world = &caller.world;
    let users = world.thread("say hello").await;
    world.says(users, "hello").await;
    let users = world.box_of(users).await;
    let child = caller.start("say one", json!({ "sandbox": "App-1" })).await.unwrap();
    assert_eq!(world.box_of(child.id).await, users);
    caller.finished(&child).await;

    let child = caller.start("say two", json!({ "sandbox": "heavy" })).await.unwrap();
    let heavy = world.box_of(child.id).await;
    caller.finished(&child).await;
    let store = &world.home.state.store;
    world.service.rename(users, "heavy").await;
    store.sandbox_box_update(users, |row| row.name = "heavy".into()).unwrap();
    let child = caller.start("say three", json!({ "sandbox": "heavy" })).await.unwrap();
    assert_eq!(world.box_of(child.id).await, heavy);
    caller.finished(&child).await;

    // Naming none never means a sandbox of the user's.
    world.service.rename(users, "main").await;
    store.sandbox_box_update(users, |row| row.name = "main".into()).unwrap();
    let child = caller.start("say four", json!({})).await.unwrap();
    assert!(![users, heavy].contains(&world.box_of(child.id).await));
    caller.finished(&child).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn agents_share_a_new_sandbox_or_get_their_own_and_every_branch_comes_back() {
    let caller = Caller::new("allowed").await;
    let world = &caller.world;
    std::fs::write(caller.app().join("draft.txt"), "not committed\n").unwrap();
    std::fs::write(caller.app().join(".env"), "KEY=made-up").unwrap();
    let task = |name: &str| format!("write {name}.txt {name}\ncommit add {name}\nwait {name}\nsay did {name}");
    let (tasks, own) = ([task("one"), task("two"), task("three")], json!({ "sandbox": "heavy", "size": "large" }));
    let (one, two, three) =
        tokio::join!(caller.start(&tasks[0], json!({})), caller.start(&tasks[1], json!({})), caller.start(&tasks[2], own));
    let children = [("one", one.unwrap()), ("two", two.unwrap()), ("three", three.unwrap())];
    for (name, _) in &children {
        world.service.script.reached(name).await;
    }
    assert_eq!(world.service.calls(Op::Create), 2);
    let mut boxes = Vec::new();
    for (_, child) in &children {
        boxes.push(world.box_of(child.id).await);
    }
    assert!(boxes[0] == boxes[1] && boxes[0] != boxes[2], "{boxes:?}");

    let there = caller.tool("kybern_agent_capabilities", json!({})).await.unwrap()["sandboxes"].clone();
    assert_eq!((&there["may_use"], &there["running_agents"]), (&json!("yes"), &json!("3 of 12")), "{there}");
    assert_eq!(there["sandboxes_made_by_agents"], "2 of 5");
    let small = json!({ "size": "small", "cpus": 2, "memory_gb": 4, "price_per_hour": "$0.050", "usual": true });
    let sizes = there["services"][0]["sizes"].as_array().unwrap();
    assert_eq!((&sizes[0], &sizes[1]["size"], &sizes[1]["cpus"]), (&small, &json!("large"), &json!(8)), "{there}");
    let heavy = there["sandboxes_of_this_project"].as_array().unwrap().iter().find(|one| one["your_name"] == "heavy").unwrap();
    assert_eq!((&heavy["size"], heavy["agents"].as_array().unwrap().len()), (&json!("large"), 1));
    assert!(heavy["name"].as_str().unwrap().starts_with("app-"), "and what the user sees: {heavy}");
    let line: SandboxAgentsSummary =
        serde_json::from_value(world.call("sandboxes.agents.get", json!({ "thread_id": caller.id })).await).unwrap();
    assert!(line.sandboxes.iter().all(|one| one.name.as_deref().is_some_and(|name| name.starts_with("app-"))));
    assert_eq!((line.sandboxes.len(), line.running, line.price_micros_per_hour), (2, 3, Some(250_000)));

    for (name, child) in &children {
        world.service.script.open(name);
        let done = caller.finished(child).await;
        assert_eq!((&done["status"], &done["result"]), (&json!("completed"), &json!(format!("did {name}"))), "{done}");
        let (branch, base) = (done["branch"].as_str().unwrap(), done["base_commit"].as_str().unwrap());
        assert_eq!(branch, format!("kybern/{}", child.id));
        assert_eq!(done["diffstat"]["files"], 1, "only its own work counts: {done}");
        assert_eq!(git(&caller.app(), &["show", &format!("{branch}:{name}.txt")]), *name);
        assert_eq!(git(&caller.app(), &["show", &format!("{base}:draft.txt")]), "not committed", "it starts from the caller's files");
        assert!(!git(&caller.app(), &["ls-tree", "--name-only", branch]).contains(".env"), "secrets stay on this machine");
    }
    assert_eq!(git(&caller.app(), &["branch", "--show-current"]), "main");
    // The caller hears of them without asking.
    caller.here.open("caller");
    world.eventually("the results reach the caller", async || caller.here.asked().iter().any(|text| text.contains("did three"))).await;

    // A second round moves the branch.
    caller.begins_turn("again", "again").await;
    let send = json!({ "thread_id": children[0].1.id, "body": "write one.txt better\ncommit improve\nsay improved" });
    caller.tool("kybern_thread_send", send).await.unwrap();
    let done = caller.finished(&children[0].1).await;
    // The message ends with a line of Kybern's own, which the made-up agent repeats.
    assert!(done["result"].as_str().unwrap().starts_with("heard:"), "{done}");
    assert_eq!(git(&caller.app(), &["show", &format!("kybern/{}:one.txt", children[0].1.id)]), "better");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_agent_in_a_sandbox_is_finished_when_nothing_will_wake_it() {
    let caller = Caller::new("allowed").await;
    let world = &caller.world;
    let status =
        async |child: &Child| caller.tool("kybern_agent_status", json!({ "task_ids": [child.task] })).await.unwrap()["agents"][0].clone();
    // Its turn ended and its work is here, but its tests still run.
    let child = caller.start("write one.txt one\ncommit one\nbackground tests\nsay I wait for the tests", json!({})).await.unwrap();
    let home = &world.home.state.orchestrator;
    world.eventually("it is known to wait", async || home.is_held(child.id)).await;
    let waits = status(&child).await;
    assert_eq!((&waits["status"], &waits["waits_for"]), (&json!("running"), &json!(["tests"])), "{waits}");
    world.service.script.open("tests");
    let done = caller.finished(&child).await;
    assert_eq!((&done["status"], &done["result"]), (&json!("completed"), &json!("tests passed")), "{done}");

    // A server is found out by the daemon that can see its processes.
    let child = caller.start("background server\nsay it serves", json!({})).await.unwrap();
    world.eventually("it is known to wait", async || home.is_held(child.id)).await;
    assert_eq!(status(&child).await["status"], "running");
    let there = world.service.daemon(world.box_of(child.id).await).await.unwrap();
    there.orchestrator.leave_processes_running(child.id).await;
    let done = caller.finished(&child).await;
    assert_eq!(done["status"], "completed");
    assert_eq!(done["result"], "it serves\n\n[Kybern: left running in the background: \"server\".]", "{done}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_message_that_waits_for_an_agent_in_a_sandbox_costs_no_result() {
    let caller = Caller::new("allowed").await;
    let world = &caller.world;
    let child = caller.start("wait first\nsay fixed it", json!({})).await.unwrap();
    world.service.script.reached("first").await;
    world.send(child.id, "say and tested it").await;
    world.service.script.open("first");
    let done = caller.finished(&child).await;
    let result = done["result"].as_str().unwrap();
    let (first, second) = (result.find("fixed it").expect(result), result.find("and tested it").expect(result));
    assert!(first < second, "{result}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn only_the_user_can_allow_sandboxes_for_agents() {
    let caller = Caller::new("ask").await;
    let world = &caller.world;
    let declined = caller.start_and_answer("deny").await.err().unwrap();
    assert!(declined.contains("declined"), "{declined}");
    let again = caller.start("say hello", json!({})).await.err().unwrap();
    assert!(again.contains("declined"), "one answer is enough for a turn: {again}");
    assert_eq!(world.service.calls(Op::Create), 0);

    // For one turn, and then for good.
    caller.here.open("caller");
    world.until("the turn ends", caller.id, |got| got.thread.status == ThreadStatus::Idle).await;
    caller.begins_turn("once more", "second").await;
    let child = caller.start_and_answer("allow_once").await.unwrap();
    assert_eq!(caller.finished(&child).await["result"], "hello");
    caller.start("say hello", json!({})).await.unwrap();
    caller.here.open("second");
    world.until("the turn ends", caller.id, |got| got.thread.status == ThreadStatus::Idle).await;
    caller.begins_turn("and again", "third").await;
    caller.start_and_answer("allow_always").await.unwrap();
    let project = json!({ "project_id": world.project.id, "service": fake::ID });
    assert_eq!(world.call("sandboxes.project.get", project.clone()).await["agents"], "allowed");

    let mut off = project;
    off["agents"] = json!("off");
    world.call("sandboxes.project.update", off).await;
    let refused = caller.start("say hello", json!({})).await.err().unwrap();
    assert!(refused.contains("turned sandboxes off for agents"), "{refused}");
    assert_eq!(caller.tool("kybern_agent_capabilities", json!({})).await.unwrap()["sandboxes"]["may_use"], "no");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_limits_on_agents_hold_and_say_what_to_do() {
    let caller = Caller::new("allowed").await;
    let state = &caller.world.home.state;
    let child = caller.start("wait forever", json!({})).await.unwrap();
    let running = state.store.thread_get(child.id).unwrap().unwrap();
    let made = state.store.sandbox_boxes().unwrap().remove(0);
    let now = chrono::Utc::now();

    // As if four more were made, one of them asleep and one for another project.
    for n in 0..4 {
        let row = SandboxBoxRow { id: Uuid::now_v7(), service_box_id: None, identity: None, data: json!({}), ..made.clone() };
        let row = SandboxBoxRow { project_id: if n == 0 { Uuid::now_v7() } else { row.project_id }, ..row };
        let place = BoxThreadRow::new(row.id, Uuid::now_v7(), "projects/app", None, now);
        state.store.sandbox_box_insert(&row, &place).unwrap();
        state.store.sandbox_box_update(row.id, |row| row.state = SandboxBoxState::Asleep).unwrap();
    }
    let sixth = caller.start("say hello", json!({ "sandbox": "other" })).await.err().unwrap();
    assert!(sixth.contains("5 sandboxes") && sixth.contains("max 5") && sixth.contains("Put this agent into one"), "{sixth}");

    let mut settings = state.settings.get();
    settings.sandboxes.agents = SandboxAgentSettings { max_sandboxes: 9, max_cpus: 4, ..Default::default() };
    state.settings.set(settings).unwrap();
    let large = caller.start("say hello", json!({ "sandbox": "other", "size": "large" })).await.err().unwrap();
    assert!(large.contains("at most 4 CPUs") && large.contains("large has 8") && large.contains("one of: small."), "{large}");

    // Eleven more work in sandboxes, one of them started by the child.
    for n in 0..11 {
        let mut other = Thread { id: Uuid::now_v7(), ..running.clone() };
        if n == 0 {
            other.parent_thread_id = Some(child.id);
        }
        let info = other.delegation.as_mut().unwrap();
        (info.task_id, info.operation_id) = (Uuid::now_v7(), Uuid::now_v7());
        state.store.thread_upsert(&other).unwrap();
    }
    let thirteenth = caller.start("say hello", json!({})).await.err().unwrap();
    assert!(thirteenth.contains("12 agents") && thirteenth.contains("max 12"), "{thirteenth}");
    // This machine's own limit is another one.
    let here = caller.tool("kybern_agent_capabilities", json!({})).await.unwrap()["limits"].clone();
    assert_eq!((&here["active_children"], &here["can_delegate"]), (&json!(0), &json!(true)));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_user_can_stop_all_agents_in_sandboxes() {
    let caller = Caller::new("allowed").await;
    let world = &caller.world;
    let child = caller.start("write half.txt done\ncommit half\nwait forever", json!({})).await.unwrap();
    world.service.script.reached("forever").await;
    let stopped = world.call("sandboxes.agents.stop", json!({ "thread_id": caller.id })).await;
    assert_eq!(stopped["stopped"], json!([child.id]));
    assert_eq!(caller.finished(&child).await["status"], "cancelled");
    world.reaches(child.id, SandboxStage::Asleep).await;
    // Its work is at home before the box sleeps; the branch moves to it just after.
    let branch = format!("kybern/{}", child.id);
    let kept = async || git(&caller.app(), &["ls-tree", "--name-only", &branch]).lines().any(|file| file == "half.txt");
    world.eventually("what it did is on its branch", kept).await;
    assert_eq!(git(&caller.app(), &["show", &format!("{branch}:half.txt")]), "done", "what it did is kept");
    let line = world.call("sandboxes.agents.get", json!({ "thread_id": caller.id })).await;
    assert_eq!((&line["running"], &line["price_micros_per_hour"]), (&json!(0), &Value::Null), "{line}");

    // Waking it costs money again, so that takes the same permission.
    let off = json!({ "project_id": world.project.id, "service": fake::ID, "agents": "off" });
    world.call("sandboxes.project.update", off).await;
    let wake = json!({ "thread_id": child.id, "body": "say more" });
    let refused = caller.tool("kybern_thread_send", wake).await.unwrap_err();
    assert!(refused.contains("costs the user money"), "{refused}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_agent_that_can_not_go_on_is_reported_and_costs_nothing_more() {
    let caller = Caller::new("allowed").await;
    let world = &caller.world;
    let elsewhere = caller.start("say hello", json!({ "provider": "cursor" })).await.err().unwrap();
    assert!(elsewhere.contains("sign-in"), "{elsewhere}");
    assert_eq!(world.service.calls(Op::Create), 0, "nothing is made for an agent that can't sign in");

    let child = caller.start("write kept.txt yes\ncommit keep\nsay first", json!({})).await.unwrap();
    caller.finished(&child).await;
    let send = |body: &str| json!({ "thread_id": child.id, "body": body });
    caller.tool("kybern_thread_send", send("wait forever")).await.unwrap();
    world.service.script.reached("forever").await;
    let row = world.home.state.store.sandbox_box(world.box_of(child.id).await).unwrap().unwrap();
    world.service.delete(&row.service_box_id.unwrap()).await.unwrap();
    let done = caller.finished(&child).await;
    assert!(done["status"] == "failed" && done["error"].as_str().unwrap().contains("no longer exists"), "{done}");
    assert_eq!(git(&caller.app(), &["show", &format!("kybern/{}:kept.txt", child.id)]), "yes");
    let refused = caller.tool("kybern_thread_send", send("say more")).await.unwrap_err();
    assert!(refused.contains("no longer exists"), "an agent gets no new sandbox this way: {refused}");
    assert_eq!(world.service.calls(Op::Create), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn at_the_monthly_limit_an_agent_neither_makes_nor_wakes_a_sandbox() {
    let caller = Caller::new("allowed").await;
    let world = &caller.world;
    let limit = |micros: i64| {
        let mut settings = world.home.state.settings.get();
        settings.sandboxes.monthly_limit = Some(SandboxMonthlyLimit { micros, currency: "USD".into(), time_zone: None });
        world.call("settings.update", json!({ "settings": settings }))
    };
    limit(1_000_000).await;
    let child = caller.start("say hello", json!({})).await.unwrap();
    caller.finished(&child).await;
    let there = caller.tool("kybern_agent_capabilities", json!({})).await.unwrap()["sandboxes"].clone();
    assert_eq!(there["monthly_limit"]["limit"], "$1.00", "{there}");
    assert_eq!(there["monthly_limit"]["left_for_new_sandboxes"], "about $0.95", "a new one counts for an hour: {there}");

    limit(0).await;
    let refused = caller.start("say hello", json!({ "sandbox": "other" })).await.err().unwrap();
    assert!(refused.contains("limit of $0.00") && refused.contains("can't make another one"), "{refused}");
    // One that is awake costs nothing new.
    let second = caller.start("say hello", json!({})).await.unwrap();
    assert_eq!(caller.finished(&second).await["result"], "hello");

    world.sleeps(child.id).await;
    let joins = caller.start("say hello", json!({})).await.err().unwrap();
    assert!(joins.contains("can't wake sandbox main"), "{joins}");
    let wakes = caller.tool("kybern_thread_send", json!({ "thread_id": child.id, "body": "say more" })).await.unwrap_err();
    assert!(wakes.contains("can't wake that thread's sandbox"), "{wakes}");
    assert_eq!(world.sandbox(child.id).await.stage, SandboxStage::Asleep);
    // The user may.
    world.works(child.id, "say awake", "awake").await;
    assert_eq!(world.service.calls(Op::Create), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_message_to_an_agent_whose_sandbox_vanished_makes_no_new_one() {
    let caller = Caller::new("allowed").await;
    let world = &caller.world;
    let child = caller.start("write kept.txt yes\ncommit keep\nsay first", json!({})).await.unwrap();
    caller.finished(&child).await;
    world.sleeps(child.id).await;
    let row = world.home.state.store.sandbox_box(world.box_of(child.id).await).unwrap().unwrap();
    world.service.delete(&row.service_box_id.unwrap()).await.unwrap();
    caller.tool("kybern_thread_send", json!({ "thread_id": child.id, "body": "say more" })).await.unwrap();
    let done = caller.finished(&child).await;
    assert!(done["status"] == "failed" && done["error"].as_str().unwrap().contains("no longer exists"), "{done}");
    world.reaches(child.id, SandboxStage::Deleted).await;
    world.eventually("the message is dropped", async || world.waiting(child.id) == 0).await;
    assert_eq!(world.service.calls(Op::Create), 1, "an agent gets no new sandbox this way");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_agent_can_work_with_the_services_own_sign_in_and_is_refused_without_any() {
    let caller = Caller::new("allowed").await;
    let world = &caller.world;
    world.call("sandbox.sign_ins.remove", json!({ "agent": "claude-code" })).await;
    world.service.signs_in([], true);
    let signed_in_at = async |agent: &str| {
        let there = caller.tool("kybern_agent_capabilities", json!({})).await.unwrap()["sandboxes"]["providers"].clone();
        there.as_array().unwrap().iter().find(|one| one["provider"] == agent).unwrap_or_else(|| panic!("no {agent}: {there}"))["signed_in_at"].clone()
    };
    // What the person reads in their own thread, with the button that fixes it.
    let told = async || {
        let got = world.get(caller.id).await;
        let problem = |entry: &TranscriptEntry| match entry {
            TranscriptEntry::Notice { problem: Some(problem), .. } => problem.action.clone(),
            _ => None,
        };
        got.transcript.iter().filter_map(problem).filter(|action| action.id == SANDBOX_SIGN_IN_ACTION).count()
    };
    assert_eq!(signed_in_at("claude-code").await, json!([]));
    for _ in 0..2 {
        let refused = caller.start("say one", json!({})).await.err().expect("nobody is signed in");
        assert!(refused.contains("sign-in"), "{refused}");
    }
    assert_eq!(told().await, 1, "once, however often an agent tries");
    assert_eq!(world.service.calls(Op::Create), 0);

    world.service.signs_in([ProviderKind::ClaudeCode], true);
    assert_eq!((signed_in_at("claude-code").await, signed_in_at("pi").await), (json!([fake::ID]), json!([])));
    let child = caller.start("say one", json!({})).await.unwrap();
    world.says(child.id, "one").await;
    assert!(world.service.script.logins().last().unwrap().is_none(), "Kybern gives it nothing");
    // Another agent that has none there doesn't join.
    let pi = caller.start("say two", json!({ "provider": "pi" })).await;
    let refused = pi.err().expect("no sign-in for it");
    assert!(refused.contains("Sign in to pi"), "{refused}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_sandbox_is_used_by_the_users_thread_and_not_by_each_of_its_agents() {
    let caller = Caller::new("allowed").await;
    let world = &caller.world;
    let one = caller.start("say one", json!({})).await.unwrap();
    let two = caller.start("say two", json!({})).await.unwrap();
    for child in [&one, &two] {
        caller.finished(child).await;
    }
    // An agent of an agent, in the same sandbox.
    let store = &world.home.state.store;
    let mut deeper = world.get(two.id).await.thread;
    (deeper.id, deeper.parent_thread_id) = (Uuid::now_v7(), Some(two.id));
    let info = deeper.delegation.as_mut().unwrap();
    (info.parent_thread_id, info.task_id, info.operation_id) = (two.id, Uuid::now_v7(), Uuid::now_v7());
    store.thread_upsert(&deeper).unwrap();
    let box_id = world.box_of(two.id).await;
    let place = kybern_store::BoxThreadRow::new(box_id, deeper.id, "threads/deeper/app", None, chrono::Utc::now());
    store.sandbox_box_join(&place).unwrap().unwrap();
    // And a thread of the user's own beside them.
    let own = world.thread_in(Some(box_id), "say own").await;
    world.says(own, "own").await;
    // Its agents run on another harness than the thread that started them.
    let mut lead = world.get(caller.id).await.thread;
    lead.provider = ProviderInstance::default_for(ProviderKind::Codex);
    store.thread_upsert(&lead).unwrap();

    let list: SandboxesListResult = serde_json::from_value(world.call("sandboxes.list", json!({})).await).unwrap();
    let [sandbox] = list.sandboxes.as_slice() else { panic!("{list:#?}") };
    let [agents, users] = sandbox.used_by.as_slice() else { panic!("{sandbox:#?}") };
    assert_eq!((agents.thread_id, agents.inside, agents.agents.as_slice()), (caller.id, false, &[one.id, two.id, deeper.id][..]));
    assert_eq!((agents.title.as_str(), agents.provider), (lead.title.as_str(), ProviderKind::Codex));
    assert_eq!(users.provider, ProviderKind::ClaudeCode);
    assert_eq!((users.thread_id, users.inside, users.agents.len()), (own, true, 0));
}

// `ahead_tests` has its helper, and runs shell commands.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_agent_goes_into_the_sandbox_that_was_made_ahead_unless_it_names_another() {
    let caller = Caller::new("allowed").await;
    let world = &caller.world;
    let made = world.ahead(json!({})).await;
    let child = caller.start("say one", json!({})).await.unwrap();
    assert_eq!(world.box_of(child.id).await, made.box_id);
    caller.finished(&child).await;
    let child = caller.start("say two", json!({})).await.unwrap();
    assert_eq!(world.box_of(child.id).await, made.box_id);
    caller.finished(&child).await;
    let child = caller.start("say three", json!({ "sandbox": "own" })).await.unwrap();
    assert_ne!(world.box_of(child.id).await, made.box_id);
    caller.finished(&child).await;
    let child = caller.start("say four", json!({ "size": "large" })).await.unwrap();
    assert_ne!(world.box_of(child.id).await, made.box_id, "that one has another size");
    caller.finished(&child).await;
}

// `renew_tests` has their helpers.
#[cfg(unix)]
mod failed_starts {
    use super::*;

    impl Caller {
        async fn fails(&self, child: &Child) -> Problem {
            let done = self.finished(child).await;
            assert_eq!(done["status"], "failed", "{done}");
            let failed = |got: &ThreadsGetResult| got.thread.sandbox.as_ref().unwrap().stage == SandboxStage::Failed;
            let got = self.world.until("the thread says so", child.id, failed).await;
            got.thread.sandbox.unwrap().problem.expect("a problem")
        }

        /// How often the caller was handed this result.
        fn times_told(&self, result: &str) -> usize {
            self.here.asked().iter().filter(|text| text.contains(result)).count()
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn four_agents_start_at_once_in_a_sandbox_that_slept_over_an_update_with_many_threads() {
        let caller = Caller::new("allowed").await;
        let world = &caller.world;
        world.keeps_memory();
        let first = caller.start("say hello", json!({})).await.unwrap();
        caller.finished(&first).await;
        let box_id = world.box_of(first.id).await;
        for n in 0..6 {
            let child = caller.start(&format!("say idle {n}"), json!({})).await.unwrap();
            caller.finished(&child).await;
        }
        world.service.is_updated(box_id).await;
        world.sleeps(first.id).await;
        world.has_new_skill("new");
        let sessions = world.service.script.sessions().len();

        let tasks = ["one", "two", "three", "four"].map(|name| format!("say did {name}"));
        let started = futures::future::join_all(tasks.iter().map(|task| caller.start(task, json!({})))).await;
        for (task, child) in tasks.iter().zip(started) {
            let child = child.unwrap();
            assert_eq!(world.box_of(child.id).await, box_id);
            let done = caller.finished(&child).await;
            assert_eq!((&done["status"], done["result"].as_str()), (&json!("completed"), task.strip_prefix("say ")), "{done}");
            assert_eq!(world.times_asked(task), 1);
        }
        assert_eq!(world.service.script.sessions().len(), sessions + 4, "no idle agent was started for it");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn trying_a_failed_agent_again_gives_it_its_brief_once_and_its_parent_the_result() {
        let caller = Caller::new("allowed").await;
        let world = &caller.world;
        world.service.breaks(Op::OpenLink, Some(ServiceErrorKind::Unreachable));
        let child = caller.start("say did it", json!({})).await.unwrap();
        assert_eq!(caller.fails(&child).await.action.unwrap().id, SANDBOX_RETRY_ACTION);
        assert_eq!(world.waiting(child.id), 1, "its brief is kept");

        // The box is back by itself. Its parent may have found another way, so nothing starts.
        world.service.breaks(Op::OpenLink, None);
        let other = world.thread_in(Some(world.box_of(child.id).await), "say other").await;
        world.says(other, "other").await;
        assert_eq!((world.waiting(child.id), world.times_asked("say did it")), (1, 0));
        assert_eq!(world.sandbox(child.id).await.stage, SandboxStage::Failed, "it still says what to do");

        let retry = || world.call("sandbox.retry", json!({ "thread_id": child.id }));
        tokio::join!(retry(), retry());
        world.says(child.id, "did it").await;
        world.eventually("the parent has the result", async || caller.finished(&child).await["status"] == "completed").await;
        assert_eq!(caller.finished(&child).await["result"], "did it");
        assert_eq!((world.waiting(child.id), world.times_asked("say did it")), (0, 1));
        caller.here.open("caller");
        world.eventually("it hears of it", async || caller.times_told("did it") > 0).await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_message_to_an_agent_that_failed_to_start_comes_after_its_brief() {
        let caller = Caller::new("allowed").await;
        let world = &caller.world;
        world.service.breaks(Op::OpenLink, Some(ServiceErrorKind::Unreachable));
        let child = caller.start("say did it", json!({})).await.unwrap();
        caller.fails(&child).await;
        let error = caller.finished(&child).await["error"].as_str().unwrap().to_string();
        assert!(error.contains("send it a message to try again"), "{error}");
        world.service.breaks(Op::OpenLink, None);
        caller.tool("kybern_thread_send", json!({ "thread_id": child.id, "body": "say and more" })).await.unwrap();
        world.says(child.id, "did it").await;
        world.eventually("the parent has both", async || caller.finished(&child).await["status"] == "completed").await;
        assert_eq!((world.times_asked("say did it"), world.times_asked("say and more")), (1, 1));
        assert!(asked(&world.get(child.id).await)[0].contains("say did it"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn an_agent_that_had_its_brief_before_its_start_seemed_to_fail_answers_it_once() {
        let caller = Caller::new("allowed").await;
        let world = &caller.world;
        let first = caller.start("say hello", json!({})).await.unwrap();
        caller.finished(&first).await;
        let box_id = world.box_of(first.id).await;
        // The agent begins, and from there on nothing it does is heard here.
        let wire = world.service.wire(box_id);
        let began = std::sync::atomic::AtomicBool::new(false);
        wire.tamper(move |frame| {
            let event = &frame["params"]["event"];
            if event["kind"] == "turn_started" {
                began.store(true, std::sync::atomic::Ordering::SeqCst);
            }
            if !event.is_null() && began.load(std::sync::atomic::Ordering::SeqCst) { Vec::new() } else { vec![frame] }
        });
        let child = caller.start("wait gate\nsay did it", json!({})).await.unwrap();
        world.service.script.reached("gate").await;
        wire.refuse(true);
        wire.cut();
        caller.fails(&child).await;

        wire.behave();
        wire.refuse(false);
        world.call("sandbox.retry", json!({ "thread_id": child.id })).await;
        world.service.script.open("gate");
        world.says(child.id, "did it").await;
        world.eventually("the parent has the result", async || caller.finished(&child).await["result"] == "did it").await;
        assert_eq!((world.times_asked("say did it"), world.waiting(child.id)), (1, 0));
        assert_eq!(asked(&world.get(child.id).await).len(), 1);
        world.same_as_box(child.id).await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_failed_agent_that_goes_on_at_home_has_its_brief_and_its_parent_the_result() {
        let caller = Caller::new("allowed").await;
        let world = &caller.world;
        world.service.breaks(Op::Create, Some(ServiceErrorKind::OutOfCredit));
        let child = caller.start("say did it", json!({})).await.unwrap();
        caller.fails(&child).await;
        world.call("sandbox.run_here", json!({ "thread_id": child.id })).await;
        world.says(child.id, "did it").await;
        world.eventually("the parent has the result", async || caller.finished(&child).await["status"] == "completed").await;
        assert_eq!(caller.here.asked().iter().filter(|text| text.contains("say did it")).count(), 1);
    }
}
