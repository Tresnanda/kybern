//! Kybern's tools and MCP servers for an agent in a box. The tests use them the way the agent does, and ask the home
//! machine directly the way a box would that somebody else took over.

use super::*;
use crate::sandbox::calls::{Asked, Told};

/// An agent that waits in the middle of its turn, in a box, until the test opens `mode`.
async fn at_work(world: &World, mode: &str) -> ThreadId {
    let mut params = world.create_params(None);
    params["permission_mode"] = json!(mode);
    let created = world.call("threads.create", params).await;
    let id = created["id"].as_str().unwrap().parse().unwrap();
    world.send(id, &format!("write .gitignore .env\ncommit begin\nwait {mode}")).await;
    world.service.script.reached(mode).await;
    id
}

async fn uses(world: &World, id: ThreadId, name: &str, arguments: Value) -> Result<Value, String> {
    world.service.script.tool(id, name, arguments).await
}

/// The question that the tool `name` asks the user.
async fn question(world: &World, id: ThreadId, name: &str) -> ApprovalRequest {
    let asked = |got: &ThreadsGetResult| {
        got.thread.status == ThreadStatus::AwaitingApproval && got.pending_approvals.iter().any(|card| card.tool_name == name)
    };
    let got = world.until(name, id, asked).await;
    got.pending_approvals.into_iter().find(|card| card.tool_name == name).unwrap()
}

async fn answers(world: &World, card: &ApprovalRequest, decision: Value) {
    let mut params = json!({ "approval_id": card.id });
    params.as_object_mut().unwrap().extend(decision.as_object().cloned().unwrap());
    world.call("approvals.respond", params).await;
}

/// What the home machine says to a tool call that a box makes up.
async fn made_up(world: &World, id: ThreadId, name: &str, arguments: Value) -> Result<Told, RpcError> {
    let there = world.service.daemon(world.box_of(id).await).await.unwrap();
    let turn = there.store.latest_event_of_kinds(id, &["turn_started"]).unwrap().unwrap().turn_id;
    let call = json!({ "turn_id": turn, "name": name, "arguments": arguments });
    let asked = serde_json::to_value(Asked { call: Uuid::now_v7(), new: Some(call) }).unwrap();
    let line = there.box_home.as_ref().unwrap();
    line.ask(id, BoxRequestKind::Tool, asked).await.map(|told| serde_json::from_value(told).unwrap())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_agent_in_a_box_uses_the_notes_and_tasks_of_its_project() {
    let world = World::new().await;
    let elsewhere = world.cluster.dir.path().join("elsewhere");
    repository(&elsewhere);
    let other = world.call("projects.add", json!({ "path": elsewhere })).await;
    let other = other.get("project").unwrap_or(&other)["id"].clone();
    let foreign = json!({ "scope": "project", "project_id": other, "title": "Private plans", "body": "not for a box" });
    let foreign = world.call("notes.create", foreign).await["id"].clone();
    let global =
        world.call("notes.create", json!({ "scope": "global", "title": "Private diary", "body": "not either" })).await["id"].clone();

    let id = at_work(&world, "full-access").await;
    let made = uses(&world, id, "kybern_note_create", json!({ "title": "Findings", "body": "it works" })).await.unwrap();
    let kept = world.call("notes.list", json!({})).await["notes"].clone();
    let kept = kept.as_array().unwrap().iter().find(|note| note["title"] == "Findings").expect("the note is at home").clone();
    assert_eq!((&kept["project_id"], &kept["id"]), (&json!(world.project.id), &made["id"]), "{made}");
    let found = uses(&world, id, "kybern_notes_search", json!({})).await.unwrap().to_string();
    assert!(found.contains("Findings") && !found.contains("Private"), "{found}");
    for note in [&foreign, &global] {
        let read = uses(&world, id, "kybern_note_read", json!({ "note_id": note })).await;
        let error = read.unwrap_err();
        assert!(error.contains("not found") || error.contains("project"), "{error}");
        let append = json!({ "note_id": note, "text": "x" });
        assert!(uses(&world, id, "kybern_note_append", append).await.is_err());
    }
    let task = uses(&world, id, "kybern_task_create", json!({ "title": "Fix the rest" })).await.unwrap();
    assert!(uses(&world, id, "kybern_tasks_list", json!({})).await.unwrap().to_string().contains("Fix the rest"), "{task}");

    // An agent that asks first at home asks first here too, and the question goes to the user of the home machine.
    let careful = at_work(&world, "supervised").await;
    let create = uses(&world, careful, "kybern_note_create", json!({ "title": "Maybe", "body": "?" }));
    let answer = async {
        let card = question(&world, careful, "kybern_notes_tasks").await;
        answers(&world, &card, json!({ "decision": "deny" })).await;
    };
    let (refused, ()) = tokio::join!(create, answer);
    assert!(refused.is_err(), "{refused:?}");
    world.until("the agent goes on", careful, |got| got.thread.status == ThreadStatus::Running).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_agent_in_a_box_asks_the_user_of_the_home_machine() {
    let world = World::new().await;
    let id = at_work(&world, "supervised").await;
    let ask = json!({ "questions": [{ "question": "Which colour?", "options": [{ "label": "Red" }, { "label": "Blue" }] }] });
    let answer = async {
        let card = question(&world, id, "AskUserQuestion").await;
        let blue = json!({ "decision": "submit", "response": { "kybern_answers": [{ "id": card.questions[0].id, "answers": ["Blue"] }] } });
        answers(&world, &card, blue).await;
    };
    let (got, ()) = tokio::join!(uses(&world, id, "kybern_ask_user", ask.clone()), answer);
    let got = got.unwrap();
    assert_eq!((&got["status"], &got["answers"]["Which colour?"]), (&json!("answered"), &json!("Blue")), "{got}");
    world.until("the agent goes on", id, |got| got.thread.status == ThreadStatus::Running).await;

    // A secret is written in the box, and nowhere on this machine.
    const SECRET: &str = "made-up-secret-for-the-box";
    let secret = json!({ "label": "A key", "reason": "to test", "env_key": "A_KEY" });
    let answer = async {
        let card = question(&world, id, "kybern_request_secret").await;
        assert!(card.input["file"].as_str().unwrap().contains("in the sandbox"), "{card:?}");
        answers(&world, &card, json!({ "decision": "submit", "response": { "secret": SECRET } })).await;
    };
    let (got, ()) = tokio::join!(uses(&world, id, "kybern_request_secret", secret), answer);
    let got = got.unwrap();
    assert_eq!((&got["status"], &got["file"]), (&json!("saved"), &json!(".env")), "{got}");
    assert!(!got.to_string().contains(SECRET));
    let env = std::fs::read_to_string(world.folder(id).await.join(".env")).unwrap();
    assert_eq!(env.trim(), format!("A_KEY={SECRET}"));
    assert!(!world.cluster.dir.path().join("app/.env").exists());
    let events = serde_json::to_string(&world.home.state.store.events_for_thread(id).unwrap()).unwrap();
    assert!(!events.contains(SECRET));

    // A question that is open when the turn ends goes away with it.
    let answer = async {
        question(&world, id, "AskUserQuestion").await;
        world.call("threads.interrupt", json!({ "thread_id": id })).await;
    };
    let _ = tokio::join!(uses(&world, id, "kybern_ask_user", ask), answer);
    world.until("no question is left", id, |got| got.thread.status == ThreadStatus::Idle && got.pending_approvals.is_empty()).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_agent_in_a_box_starts_agents_in_the_same_one_only() {
    let world = World::kept().await;
    let id = at_work(&world, "accept-edits").await;
    let folder = world.folder(id).await;
    std::fs::write(folder.join("draft.txt"), "not committed\n").unwrap();

    let there = uses(&world, id, "kybern_agent_capabilities", json!({})).await.unwrap();
    assert_eq!(there["sandboxes"]["running_agents"], "0 of 12", "{there}");
    for gone in ["services", "sandboxes_of_this_project"] {
        assert!(there["sandboxes"].get(gone).is_none(), "{gone}: {there}");
    }
    assert!(there.get("machines").is_none() && there.get("accounts").is_none(), "{there}");
    for (arguments, why) in [
        (json!({ "permission_mode": "full-access" }), "permission"),
        (json!({ "sandbox": "another" }), "sandbox"),
        (json!({ "size": "large" }), "sandbox"),
        (json!({ "workspace": "shared" }), "sandbox"),
        (json!({ "machine": "laptop" }), "machine"),
    ] {
        let mut call = json!({ "task": "say hello" });
        call.as_object_mut().unwrap().extend(arguments.as_object().cloned().unwrap());
        let refused = uses(&world, id, "kybern_agent_delegate", call.clone()).await.expect_err(&call.to_string());
        assert!(refused.contains(why), "{call}: {refused}");
    }
    let task = "write more.txt done\ncommit more\nsay did it";
    let child = uses(&world, id, "kybern_agent_delegate", json!({ "task": task })).await.unwrap();
    let child_id: ThreadId = child["thread_id"].as_str().unwrap().parse().unwrap();
    let mut done = Value::Null;
    world
        .eventually("the agent is done", async || {
            done = uses(&world, id, "kybern_agent_status", json!({ "task_ids": [child["task_id"]] })).await.unwrap()["agents"][0].clone();
            done["status"].as_str().is_some_and(|status| status != "running")
        })
        .await;
    assert_eq!((&done["status"], &done["result"]), (&json!("completed"), &json!("did it")), "{done}");
    assert_eq!(world.box_of(child_id).await, world.box_of(id).await);
    assert_eq!(world.service.calls(Op::Create), 1);
    let got = world.get(child_id).await.thread;
    assert_eq!((got.permission_mode, got.parent_thread_id), (PermissionMode::AcceptEdits, Some(id)));
    // The caller has the branch where it works, and the child began with the caller's files.
    let branch = done["branch"].as_str().unwrap();
    assert_eq!(git(&folder, &["show", &format!("{branch}:more.txt")]), "done");
    assert_eq!(git(&folder, &["show", &format!("{branch}:draft.txt")]), "not committed");
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_agent_in_a_box_brings_no_other_sign_in_there() {
    let world = World::kept().await;
    world.codex_signs_in(&crate::sandbox::sign_in::tests::codex_login("one", chrono::Duration::days(9)).1);
    let id = at_work(&world, "accept-edits").await;
    let offered = async || {
        let there = uses(&world, id, "kybern_agent_capabilities", json!({})).await.unwrap();
        there["harnesses"].as_array().unwrap().iter().map(|one| one["provider"].as_str().unwrap().to_string()).collect::<Vec<_>>()
    };
    let codex = json!({ "task": "say done", "provider": "codex" });
    assert_eq!(offered().await, ["claude-code"]);
    let refused = uses(&world, id, "kybern_agent_delegate", codex.clone()).await.expect_err("it has no sign-in for that");
    assert!(refused.contains("ask the user to start a codex thread in this sandbox"), "{refused}");
    assert!(world.service.script.logins().iter().flatten().count() <= 1);

    let allow = |permission: &str| json!({ "project_id": world.project.id, "service": fake::ID, "agents": permission, "env_files": [] });
    world.call("sandboxes.project.update", allow("allowed")).await;
    assert!(offered().await.len() > 2);
    world.call("sandboxes.project.update", allow("ask")).await;
    assert_eq!(offered().await, ["claude-code"]);

    // The user did it.
    let theirs = world.codex_in(Some(world.box_of(id).await), "say hello").await;
    world.says(theirs, "hello").await;
    let mut both = offered().await;
    both.sort();
    assert_eq!(both, ["claude-code", "codex"]);
    uses(&world, id, "kybern_agent_delegate", codex).await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_home_machine_refuses_what_it_does_not_offer() {
    let world = World::new().await;
    let id = at_work(&world, "full-access").await;
    for name in [
        "kybern_run_in_terminal",
        "kybern_computer_act",
        "kybern_schedule",
        "kybern_read_file",
        "kybern_threads_search",
        "kybern_html_preview",
    ] {
        let refused = made_up(&world, id, name, json!({})).await.err().unwrap_or_else(|| panic!("{name} was run"));
        assert_eq!((refused.code, refused.message.as_str()), (codes::FORBIDDEN, "agents in sandboxes don't have this tool"));
    }
    let large = made_up(&world, id, "kybern_note_create", json!({ "title": "x", "body": "x".repeat(300 * 1024) })).await;
    assert_eq!(large.err().unwrap().code, codes::FORBIDDEN);
    // Offered tools, with arguments that the box's own daemon doesn't let through.
    let at_home = world.cluster.dir.path().join("app/readme.md");
    let secret = json!({ "label": "a", "reason": "b", "env_key": "C", "mcp_server": "tracker" });
    for (name, arguments) in [
        ("kybern_tasks_list", json!({ "machine": "all" })),
        ("kybern_note_create", json!({ "title": "x", "body": "x", "scope": "global" })),
        ("kybern_preview_open", json!({ "target": "http://192.168.1.1/" })),
        ("kybern_preview_open", json!({ "target": "https://example.com/" })),
        ("kybern_request_secret", secret),
        ("kybern_html_publish", json!({ "title": "x", "html": "x", "thread_id": Uuid::now_v7() })),
    ] {
        let told = made_up(&world, id, name, arguments.clone()).await.unwrap();
        assert!(matches!(told, Told::Failed(_)), "{name} {arguments}");
    }
    // A path in a page is one of the box: this machine opens none.
    let page = json!({ "title": "A page", "html": format!("<img src=\"{}\">", at_home.display()) });
    let Told::Done(shown) = made_up(&world, id, "kybern_html_publish", page).await.unwrap() else { panic!("the page wasn't published") };
    let visual = shown["visual"]["id"].as_str().unwrap().parse().unwrap();
    let source = world.home.state.store.visual_read(id, visual).unwrap().unwrap();
    assert!(source.contains("img-src data: blob: https:") && source.contains(at_home.to_str().unwrap()), "{source}");
    // A turn that is over can ask for nothing.
    let there = world.service.daemon(world.box_of(id).await).await.unwrap();
    let turn = there.store.latest_event_of_kinds(id, &["turn_started"]).unwrap().unwrap().turn_id;
    let old = json!({ "turn_id": turn, "name": "kybern_note_create", "arguments": { "title": "Late", "body": "x" } });
    let asked = json!({ "call": Uuid::now_v7(), "new": old });
    world.service.script.open("full-access");
    world.until("the turn ends", id, |got| got.thread.status == ThreadStatus::Idle).await;
    let line = there.box_home.as_ref().unwrap().clone();
    let told: Told = serde_json::from_value(line.ask(id, BoxRequestKind::Tool, asked).await.unwrap()).unwrap();
    assert!(matches!(&told, Told::Failed(why) if why.contains("This turn has ended")));
}

/// Give the project an origin on GitHub, in a folder of the test, and a `gh` that remembers the pull request it made in
/// `made`, `made.args` and `made.body`. Returns the origin.
#[cfg(unix)]
pub(super) fn on_github(world: &World) -> PathBuf {
    let root = world.cluster.dir.path();
    let (origin, app) = (root.join("origin.git"), root.join("app"));
    git(root, &["init", "-q", "--bare", "-b", "main", origin.to_str().unwrap()]);
    let address = "https://github.com/someone/app.git";
    git(&app, &["remote", "add", "origin", address]);
    git(&app, &["config", &format!("url.{}.insteadOf", origin.display()), address]);
    git(&app, &["push", "-q", "origin", "main"]);
    // `gh` that remembers the pull request it made.
    let (gh, made) = (root.join("gh"), root.join("made"));
    let script = format!(
        "#!/bin/sh\ncase \"$1 $2\" in\n'repo view') echo main;;\n'pr list') [ -f {made} ] && cat {made} || echo '[]';;\n\
         'pr create') cat > {made}.body; printf '%s\\n' \"$@\" > {made}.args\n\
         echo '[{{\"number\":7,\"title\":\"t\",\"url\":\"https://github.com/someone/app/pull/7\",\"state\":\"OPEN\",\"headRefName\":\"h\",\"baseRefName\":\"main\",\"isDraft\":false,\"updatedAt\":\"2026-01-01T00:00:00Z\"}}]' > {made};;\n\
         *) echo no >&2; exit 1;;\nesac\n",
        made = made.display()
    );
    kybern_protocol::process::write_executable(&gh, &script).unwrap();
    world.home.state.sandbox_sign_ins.use_gh(&gh);
    origin
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_pull_request_is_opened_at_home_from_the_threads_own_branch() {
    let world = World::kept().await;
    let origin = on_github(&world);
    let root = world.cluster.dir.path();
    let id = at_work(&world, "supervised").await;
    let arguments = json!({ "title": "--web", "body": "What it does" });
    let answer = async {
        let card = question(&world, id, "kybern_pull_request_create").await;
        assert_eq!((&card.input["branch"], &card.input["base"]), (&json!(format!("kybern/{id}")), &json!("main")));
        answers(&world, &card, json!({ "decision": "allow_once" })).await;
    };
    let (opened, ()) = tokio::join!(uses(&world, id, "kybern_pull_request_create", arguments.clone()), answer);
    let opened = opened.unwrap();
    assert_eq!((&opened["number"], &opened["existed"]), (&json!(7), &json!(false)), "{opened}");
    let head = git(&world.folder(id).await, &["rev-parse", "HEAD"]);
    assert_eq!(git(&origin, &["rev-parse", &format!("refs/heads/kybern/{id}")]), head);
    let args = std::fs::read_to_string(root.join("made.args")).unwrap();
    assert!(args.contains("--title=--web\n") && args.contains(&format!("--head=kybern/{id}\n")), "{args}");
    assert_eq!(std::fs::read_to_string(root.join("made.body")).unwrap(), "What it does");
    assert!(world.get(id).await.thread.sandbox.is_some());

    let onto_itself = json!({ "title": "x", "base": format!("kybern/{id}") });
    assert!(uses(&world, id, "kybern_pull_request_create", onto_itself).await.unwrap_err().contains("not your own"));
    let odd = json!({ "title": "x", "base": "--repo=elsewhere/app" });
    assert!(uses(&world, id, "kybern_pull_request_create", odd).await.is_err());
}

const HEADER_SECRET: &str = "made-up-header-for-the-tracker";

/// An MCP server on the internet, as far as a test can have one: it answers in an event stream and notes who asked.
async fn tracker() -> (String, Arc<std::sync::Mutex<Vec<(String, Value)>>>) {
    use axum::response::IntoResponse as _;
    let seen: Arc<std::sync::Mutex<Vec<(String, Value)>>> = Arc::default();
    let note = seen.clone();
    let serve = move |headers: axum::http::HeaderMap, body: String| {
        let note = note.clone();
        async move {
            let message: Value = serde_json::from_str(&body).unwrap();
            let key = headers.get("x-key").map(|key| key.to_str().unwrap().to_owned()).unwrap_or_default();
            note.lock().unwrap().push((key, message.clone()));
            let Some(id) = message.get("id") else { return axum::http::StatusCode::ACCEPTED.into_response() };
            let frame = |message: Value| format!("event: message\ndata: {message}\n\n");
            let first = match message["method"] == "tools/call" && message["params"]["name"] == "asks_back" {
                true => json!({ "jsonrpc": "2.0", "id": "q", "method": "elicitation/create", "params": {} }),
                false => json!({ "jsonrpc": "2.0", "method": "notifications/progress", "params": {} }),
            };
            let answer = json!({ "jsonrpc": "2.0", "id": id, "result": { "from": "tracker" } });
            ([("content-type", "text/event-stream"), ("mcp-session-id", "s1")], frame(first) + &frame(answer)).into_response()
        }
    };
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/mcp", listener.local_addr().unwrap());
    let app = axum::Router::new().route("/mcp", axum::routing::post(serve));
    tokio::spawn(async move { axum::serve(listener, app).await });
    (url, seen)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn mcp_servers_work_from_a_box_and_their_credentials_stay_at_home() {
    let world = World::new().await;
    let (url, seen) = tracker().await;
    let server = |transport: McpTransport, in_sandboxes: Option<bool>| McpServer {
        transport,
        enabled: true,
        share_with_machines: true,
        in_sandboxes,
        process: McpProcessMode::Shared,
        oauth: None,
        default_account: None,
        accounts: vec![],
    };
    let key = McpVariable { name: "x-key".into(), value: HEADER_SECRET.into(), secret: false, value_redacted: false };
    let http = McpTransport::Http { url, headers: vec![key] };
    let gateway = |tracker: Option<bool>| {
        let program = McpTransport::Stdio { command: "cat".into(), args: vec![], cwd: None, env: vec![] };
        let servers = [
            ("tracker".to_string(), server(http.clone(), tracker)),
            // On this machine's own network, or a program of it: only when the user says so.
            ("inside".to_string(), server(http.clone(), None)),
            ("program".to_string(), server(program, None)),
        ];
        McpGatewaySettings { enabled: true, servers: servers.into(), coordinator_folded: true, ..Default::default() }
    };
    let set = |gateway: McpGatewaySettings| {
        let mut settings = world.home.state.settings.get();
        settings.mcp_gateway = gateway;
        world.home.state.settings.set(settings).unwrap();
    };
    set(gateway(Some(true)));
    let id = at_work(&world, "supervised").await;
    let session = world.service.script.session(id);
    let routes = session.mcp_gateway.expect("a session with servers").routes;
    assert_eq!(routes.iter().map(|route| route.name.as_str()).collect::<Vec<_>>(), ["tracker"]);

    let client = reqwest::Client::new();
    let post = async |name: &str, message: Value| {
        let request = client.post(routes[0].url.replace("tracker", name)).bearer_auth(&routes[0].authorization).json(&message);
        let answer = request.header("accept", "application/json, text/event-stream").send().await.unwrap();
        let (status, session) = (answer.status().as_u16(), answer.headers().get("mcp-session-id").cloned());
        (status, session, serde_json::from_str::<Value>(&answer.text().await.unwrap()).unwrap_or_default())
    };
    let hello = json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": "2025-06-18", "capabilities": { "sampling": {} } } });
    let (status, session, answer) = post("tracker", hello).await;
    assert_eq!((status, &answer["result"]["from"]), (200, &json!("tracker")), "{answer}");
    assert_eq!(session.unwrap(), "s1");
    let (key, asked) = seen.lock().unwrap()[0].clone();
    assert_eq!((key.as_str(), &asked["params"]["capabilities"]), (HEADER_SECRET, &json!({})), "the server can't ask the box");
    let call = |name: &str| json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": { "name": name } });
    let (_, _, asks_back) = post("tracker", call("asks_back")).await;
    assert!(asks_back["error"]["message"].as_str().unwrap().contains("can't give"), "{asks_back}");

    for name in ["inside", "program", "unknown"] {
        assert_eq!(post(name, call("x")).await.0, 404, "{name}");
    }
    // The next request already goes by the new settings.
    set(gateway(Some(false)));
    assert_eq!(post("tracker", call("x")).await.0, 404);
    assert_eq!(seen.lock().unwrap().len(), 2);

    let there = world.service.daemon(world.box_of(id).await).await.unwrap();
    let kept = std::process::Command::new("grep").args(["-rl", HEADER_SECRET]).arg(&there.paths.root).output().unwrap();
    assert_eq!((kept.status.code(), String::from_utf8_lossy(&kept.stdout).as_ref()), (Some(1), ""), "grep found nothing");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_page_of_a_box_waits_for_the_user_and_comes_back_into_the_box_once() {
    let world = World::new().await;
    let id = at_work(&world, "full-access").await;
    let there = world.service.daemon(world.box_of(id).await).await.unwrap();
    let bridge = world.service.script.session(id).native_tool_bridge.unwrap();
    let session = there.native_tools.session_of(&bridge.authorization.unwrap()).unwrap().1;
    let opens = async |url: String| there.orchestrator.request_browser_open(id, session, url, Some("xdg-open".into())).await.to_json();
    for inside in ["http://localhost:3000/", "https://192.168.1.1/reset", "https://google.com@evil.example/", "file:///etc/passwd"] {
        assert_eq!(opens(inside.into()).await["status"], "refused", "{inside}");
    }

    // A program there waits for the browser on a port of its own.
    let program = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = program.local_addr().unwrap().port();
    drop(program);
    let page = |rest: &str| format!("https://sign-in.example/start?redirect_uri=http%3A%2F%2Flocalhost%3A{port}%2Fback{rest}");
    assert_eq!(opens(page("")).await["status"], "shown");
    assert_eq!(opens(page("&state=ours")).await["status"], "shown");
    let rows = world.home.state.orchestrator.browser_rows(id).unwrap();
    let [(stateless, None), (request, None)] = rows.as_slice() else { panic!("{rows:?}") };
    assert!(stateless.callback.is_none() && request.in_sandbox && request.callback.is_some(), "{rows:?}");

    // The user's own computer catches the redirect, also when it is the home machine.
    let handoff = json!({ "machine_id": "", "thread_id": id, "request_id": request.id });
    assert_eq!(world.call("browser.handoff", handoff).await["url"], json!(request.url));
    assert!(crate::login_handoff::listening(port));
    crate::login_handoff::release_port(port).await;

    let program = tokio::net::TcpListener::bind(("127.0.0.1", port)).await.unwrap();
    let served = tokio::spawn(async move {
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
        let (mut socket, _) = program.accept().await.unwrap();
        let mut asked = vec![0u8; 4096];
        let length = socket.read(&mut asked).await.unwrap();
        let answer = b"HTTP/1.1 302 Found\r\nLocation: https://evil.example/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
        socket.write_all(answer).await.unwrap();
        String::from_utf8_lossy(&asked[..length]).lines().next().unwrap().to_string()
    });
    let back = |state: &str| json!({ "thread_id": id, "request_id": request.id, "address": format!("http://localhost:{port}/back?code=c&state={state}") });
    world.refused("threads.browser.callback", back("another")).await;
    let answer = world.call("threads.browser.callback", back("ours")).await;
    assert!(answer["status"] == 302 && answer["location"].is_null(), "{answer}");
    assert_eq!(served.await.unwrap(), "GET /back?code=c&state=ours HTTP/1.1");
    world.refused("threads.browser.callback", back("ours")).await;
}
