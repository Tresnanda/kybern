//! Sign-ins on their way into boxes: the home machine has them, and real box daemons at the fake service get them.
//! Every one is made up.

use std::sync::Mutex;

use chrono::Utc;
use kybern_drivers::login_lend::RenewReason;
use kybern_protocol::process::write_executable;

use super::super::sign_in::SandboxSignIns;
use super::super::sign_in::tests::{CODEX_REFRESH, codex_login, google_login, google_says, holds, keep, keep_google, kept_google, token};
use super::*;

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

impl Log {
    /// Other tests' lines are in it too when they share the process; that hides nothing.
    fn follow() -> Self {
        static LOG: std::sync::OnceLock<Log> = std::sync::OnceLock::new();
        let follow = || {
            let log = Self::default();
            let writer = log.clone();
            let all = tracing_subscriber::fmt().with_max_level(tracing::Level::TRACE).with_ansi(false).with_writer(move || writer.clone());
            let _ = tracing::subscriber::set_global_default(all.finish());
            log
        };
        LOG.get_or_init(follow).clone()
    }

    fn text(&self) -> String {
        String::from_utf8_lossy(&self.0.lock().unwrap()).into_owned()
    }
}

fn access(login: BorrowedLogin) -> String {
    match login {
        BorrowedLogin::Claude { access_token, .. } | BorrowedLogin::Codex { access_token, .. } => access_token,
        other => panic!("{other:?}"),
    }
}

impl World {
    /// What the newest session signs in with.
    async fn newest_login(&self) -> String {
        access(self.service.script.logins().last().unwrap().as_ref().expect("a sign-in").current().await.unwrap())
    }

    fn newest_env(&self) -> std::collections::HashMap<String, String> {
        self.service.script.sessions().last().unwrap().env.clone()
    }

    /// A thread of Codex, whose account is signed in on the home machine with `login`.
    pub(super) async fn codex_in(&self, box_id: Option<Uuid>, text: &str) -> ThreadId {
        self.agent_in(ProviderKind::Codex, box_id, text).await
    }

    async fn agent_in(&self, agent: ProviderKind, box_id: Option<Uuid>, text: &str) -> ThreadId {
        let mut params = self.create_params(box_id);
        params["provider"] = json!(ProviderInstance::default_for(agent));
        if agent == ProviderKind::Antigravity {
            params["permission_mode"] = json!("full-access");
        }
        let id = self.call("threads.create", params).await["id"].as_str().unwrap().parse().unwrap();
        self.send(id, text).await;
        id
    }

    pub(super) fn codex_signs_in(&self, login: &Value) -> std::path::PathBuf {
        let folder = self.home.root.join("codex-home");
        std::fs::create_dir_all(&folder).unwrap();
        let mut settings = self.home.state.settings.get();
        let env = &mut settings.providers.entry(ProviderKind::Codex).or_default().env;
        env.insert("CODEX_HOME".into(), folder.to_string_lossy().into_owned());
        env.insert("HOME".into(), self.home.root.to_string_lossy().into_owned());
        self.home.state.settings.set(settings).unwrap();
        std::fs::write(folder.join("auth.json"), login.to_string()).unwrap();
        folder.join("auth.json")
    }

    async fn failed(&self, thread_id: ThreadId) -> Problem {
        let failed = |got: &ThreadsGetResult| got.thread.sandbox.as_ref().is_some_and(|sandbox| sandbox.stage == SandboxStage::Failed);
        let got = self.until("it says what is missing", thread_id, failed).await;
        got.thread.sandbox.unwrap().problem.expect("a problem")
    }
}

fn asks_for_sign_in(problem: &Problem, agent: &str) {
    assert_eq!((problem.kind, problem.subject.as_deref()), (ProblemKind::SignedOut, Some(sandbox_subjects::AGENT_SIGNED_OUT)));
    let action = problem.action.as_ref().expect("a button that fixes it");
    assert_eq!((action.id.as_str(), &action.params.as_ref().unwrap()["agent"]), (SANDBOX_SIGN_IN_ACTION, &json!(agent)));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn one_claude_sign_in_works_in_every_box_and_is_written_nowhere() {
    let log = Log::follow();
    let world = World::new().await;
    let secret = token("world");
    let mut boxes = Vec::new();
    for _ in 0..2 {
        let id = world.thread("leak\nsay done").await;
        world.says(id, "done").await;
        assert_eq!(world.newest_login().await, secret);
        boxes.push((id, world.box_of(id).await));
    }
    assert_ne!(boxes[0].1, boxes[1].1);

    // After a sleep the box daemon starts with nothing and gets it again.
    world.sleeps(boxes[0].0).await;
    world.send(boxes[0].0, "leak\nsay awake").await;
    let got = world.says(boxes[0].0, "awake").await;
    assert_eq!(world.newest_login().await, secret);

    // The agent showed it, and the conversation has everything but that.
    let hidden = "it is [sign-in removed by Kybern]";
    assert_eq!(said(&got), [hidden, "done", hidden, "awake"]);
    for (id, box_id) in &boxes {
        let there = world.service.daemon(*box_id).await;
        for state in [Some(&world.home.state), there.as_ref()].into_iter().flatten() {
            let events = serde_json::to_string(&state.store.events_for_thread(*id).unwrap()).unwrap();
            assert!(events.contains("removed by Kybern") && !events.contains(&secret));
        }
        let files = world.service.work_dir(*box_id).await;
        assert!(!holds(&files, "removed by Kybern").is_empty(), "the search reads the box's own store");
        assert_eq!(holds(&files, &secret), Vec::<String>::new());
    }
    for session in world.service.script.sessions() {
        assert!(!format!("{session:?}").contains(&secret), "a session's own settings only name it");
    }
    assert_eq!(holds(world.cluster.dir.path(), &secret), Vec::<String>::new());
    assert!(log.text().contains("kybern"));
    assert!(!log.text().contains(&secret));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn codex_in_a_box_gets_a_new_login_from_home_without_what_renews_it() {
    let world = World::new().await;
    let (first, login) = codex_login("first", chrono::Duration::days(9));
    world.codex_signs_in(&login);
    let id = world.codex_in(None, "say one").await;
    world.says(id, "one").await;
    assert_eq!(world.newest_login().await, first);

    // It was renewed at home meanwhile, and the box's copy is refused.
    let (second, login) = codex_login("second", chrono::Duration::days(9));
    let auth = world.codex_signs_in(&login);
    world.send(id, "renew\nsay two").await;
    world.says(id, "two").await;
    assert_eq!(world.newest_login().await, second);
    assert_eq!(std::fs::read_to_string(&auth).unwrap(), login.to_string(), "the normal login is only read");
    let box_id = world.box_of(id).await;
    let files = world.service.work_dir(box_id).await;
    for secret in [CODEX_REFRESH, first.as_str(), second.as_str()] {
        assert_eq!(holds(&files, secret), Vec::<String>::new());
    }

    // A thread of another agent in that box can't ask for it.
    let claude = world.thread_in(Some(box_id), "say three").await;
    world.says(claude, "three").await;
    let there = world.service.daemon(box_id).await.unwrap();
    let line = there.box_home.clone().unwrap();
    let codex = json!({ "agent": "codex" });
    assert_eq!(line.ask(claude, BoxRequestKind::RenewSignIn, codex.clone()).await.unwrap_err().code, codes::FORBIDDEN);
    let answer = line.ask(id, BoxRequestKind::RenewSignIn, codex.clone()).await.unwrap();
    assert!(answer.to_string().contains(&second) && !answer.to_string().contains(CODEX_REFRESH));

    // When the last Codex thread leaves, the box forgets it and gets it no more, while the other thread goes on.
    world.call("threads.archive", json!({ "thread_id": id })).await;
    let running = world.service.script.logins()[0].clone().unwrap();
    let deadline = tokio::time::Instant::now() + WAIT;
    while running.current().await.is_ok() {
        assert!(tokio::time::Instant::now() < deadline, "the box still has the sign-in");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(running.renew(RenewReason::Unauthorized).await.is_err());
    assert_eq!(line.ask(id, BoxRequestKind::RenewSignIn, codex).await.unwrap_err().code, codes::FORBIDDEN);
    world.send(claude, "say four").await;
    world.says(claude, "four").await;
}

// ---- Antigravity, with Google ----

/// What `agy models` leaves: a new access token for the same sign-in.
const RENEWING_AGY: &str = r#"#!/bin/sh
[ "$1" = models ] || exit 9
cd "$HOME/.gemini/antigravity-cli" && sed -i.bak 's/"access_token":"[^"]*"/"access_token":"ya29.at-home"/' antigravity-oauth-token-unified
"#;

impl World {
    async fn google_file(&self, box_id: Uuid) -> std::path::PathBuf {
        self.service.work_dir(box_id).await.join("home/.gemini/antigravity-cli/antigravity-oauth-token-unified")
    }

    /// `agy` of the home machine, in a home that isn't the one of whoever runs the tests.
    fn agy_at_home(&self) {
        let agy = self.cluster.dir.path().join("agy");
        write_executable(&agy, RENEWING_AGY).unwrap();
        let mut settings = self.home.state.settings.get();
        let provider = settings.providers.entry(ProviderKind::Antigravity).or_default();
        provider.binary = Some(agy.to_string_lossy().into_owned());
        provider.env.insert("HOME".into(), self.home.root.to_string_lossy().into_owned());
        self.home.state.settings.set(settings).unwrap();
    }

    /// `agy` in the box renewed its sign-in to `login`.
    async fn renewed_in(&self, box_id: Uuid, login: &str) {
        std::fs::write(self.google_file(box_id).await, login).unwrap();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_google_sign_in_is_in_one_file_of_the_box_until_its_last_antigravity_thread_leaves() {
    use std::os::unix::fs::PermissionsExt;
    const RENEWS: &str = "1//0MaDe-Up_the-one-in-the-box";
    let log = Log::follow();
    let world = World::new().await;
    world.agy_at_home();
    keep_google(&world.home.state, RENEWS);
    let first = world.agent_in(Antigravity, None, "say one").await;
    world.says(first, "one").await;
    let env = world.newest_env();
    assert_eq!(env["AGY_CLI_FORCE_FILE_TOKEN_STORAGE"], "1");
    assert!(env.get("GEMINI_API_KEY").is_none_or(String::is_empty) && !env.contains_key("KYBERN_ANTIGRAVITY_KEY_LOGIN"));
    let box_id = world.box_of(first).await;
    let file = world.google_file(box_id).await;
    assert_eq!(std::fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600);
    let files = world.service.work_dir(box_id).await;
    assert_eq!(holds(&files, RENEWS), [file.to_string_lossy()], "nowhere else in the box");

    // Another thread uses the same file, which an agent there can read. It doesn't come into the conversation.
    let second = world.agent_in(Antigravity, Some(box_id), "say two").await;
    world.says(second, "two").await;
    let claude = world.thread_in(Some(box_id), &format!("runs cat login => {RENEWS} ya29.a0MaDe-Up_MaDe-Up-later\nsay three")).await;
    world.says(claude, "three").await;
    let there = world.service.daemon(box_id).await.unwrap();
    for state in [&there, &world.home.state] {
        let events: Vec<_> = state.store.events_for_thread(claude).unwrap();
        let outputs: Vec<_> = events.iter().filter(|event| event.payload.kind() == "tool_call_completed").collect();
        let shown = serde_json::to_string(&outputs).unwrap();
        assert!(shown.contains("removed by Kybern") && !shown.contains("MaDe-Up"), "{shown}");
    }

    world.call("threads.archive", json!({ "thread_id": first })).await;
    world.send(second, "say four").await;
    world.says(second, "four").await;
    assert!(file.exists(), "one thread still uses it");
    // Also when the box slept in between and its daemon knows nothing any more.
    world.sleeps(second).await;
    world.call("threads.archive", json!({ "thread_id": second })).await;
    world.send(claude, "say five").await;
    world.says(claude, "five").await;
    eventually("the sign-in left the box", WAIT, || !file.exists()).await;
    let folder = file.parent().unwrap();
    assert_eq!(std::fs::read_dir(folder).unwrap().count(), 0, "and all that belongs to it");
    assert_eq!(kept_google(&world.home.state).as_deref(), Some(RENEWS), "the one at home stays");
    assert!(!log.text().contains(RENEWS));
    assert_eq!(holds(&world.home.root, "ya29.1//0MaDe-Up"), Vec::<String>::new());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn switching_antigravity_to_a_key_takes_the_google_sign_in_out_of_the_box() {
    let world = World::new().await;
    keep_google(&world.home.state, "1//0one");
    let id = world.agent_in(Antigravity, None, "say one").await;
    world.says(id, "one").await;
    let file = world.google_file(world.box_of(id).await).await;
    assert!(file.exists());
    world.call("sandbox.sign_ins.set_key", json!({ "agent": "antigravity", "key": "made-up-key" })).await;
    world.send(id, "say two").await;
    world.says(id, "two").await;
    let env = world.newest_env();
    assert_eq!((env["GEMINI_API_KEY"].as_str(), env["KYBERN_ANTIGRAVITY_KEY_LOGIN"].as_str()), ("made-up-key", "1"));
    assert!(!file.exists());

    keep_google(&world.home.state, "1//0two");
    world.send(id, "say three").await;
    world.says(id, "three").await;
    assert!(std::fs::read_to_string(&file).unwrap().contains("1//0two"));
    assert!(!world.newest_env().contains_key("KYBERN_ANTIGRAVITY_KEY_LOGIN"));

    // Signed out at home, the thread says what is missing and the file goes.
    world.sign_out(Antigravity).await;
    world.send(id, "say four").await;
    asks_for_sign_in(&world.failed(id).await, "antigravity");
    assert!(!file.exists());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_sign_in_renewed_in_a_box_comes_home_when_google_says_it_is_the_same_account() {
    let world = World::new().await;
    world.agy_at_home();
    google_says(&world.home.state, "person@example.com").await;
    keep_google(&world.home.state, "1//0one");
    let id = world.agent_in(Antigravity, None, "say one").await;
    world.says(id, "one").await;
    let box_id = world.box_of(id).await;

    // Renewed as always, which changes nothing at home: the next session goes on with what is there.
    let hourly = google_login("1//0one", "person@example.com").replace("ya29.1//0one", "ya29.an-hour-later");
    world.renewed_in(box_id, &hourly).await;
    world.send(id, "say two").await;
    world.says(id, "two").await;
    assert_eq!(std::fs::read_to_string(world.google_file(box_id).await).unwrap(), hourly);

    // With another part that renews it: home and the next box have that one.
    world.renewed_in(box_id, &google_login("1//0two", "whatever the box says")).await;
    world.send(id, "say three").await;
    world.says(id, "three").await;
    eventually("it came home", WAIT, || kept_google(&world.home.state).as_deref() == Some("1//0two")).await;
    let view = world.agent(Antigravity).await;
    assert_eq!(view.source, Some(SandboxSignInSource::Browser { account: Some("person@example.com".into()) }));
    let next = world.agent_in(Antigravity, None, "say four").await;
    world.says(next, "four").await;
    let file = world.google_file(world.box_of(next).await).await;
    assert!(std::fs::read_to_string(file).unwrap().contains("1//0two"));

    // One that was renewed while nobody was connected comes before the older one is given again.
    world.renewed_in(box_id, &google_login("1//0three", "person@example.com")).await;
    world.sleeps(id).await;
    world.send(id, "say five").await;
    world.says(id, "five").await;
    assert_eq!(kept_google(&world.home.state).as_deref(), Some("1//0three"));
    assert_eq!(holds(&world.home.root, "1//0"), Vec::<String>::new());
}

/// A box that brings somebody else's account in would read what every other box does with it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_box_can_not_bring_another_account_home() {
    let log = Log::follow();
    let world = World::new().await;
    world.agy_at_home();
    google_says(&world.home.state, "somebody.else@example.com").await;
    keep_google(&world.home.state, "1//0one");
    let id = world.agent_in(Antigravity, None, "say one").await;
    world.says(id, "one").await;
    world.renewed_in(world.box_of(id).await, &google_login("1//0foreign", "person@example.com")).await;
    world.send(id, "say two").await;
    world.says(id, "two").await;
    eventually("it was looked at", WAIT, || log.text().contains("isn't the same account's")).await;
    assert_eq!(kept_google(&world.home.state).as_deref(), Some("1//0one"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_thread_waits_for_a_missing_or_ended_sign_in_and_goes_on_with_a_new_one() {
    let world = World::new().await;
    world.call("sandbox.sign_ins.remove", json!({ "agent": "claude-code" })).await;
    let id = world.thread("write notes.txt hello\nsay one").await;
    let missing = world.failed(id).await;
    asks_for_sign_in(&missing, "claude-code");
    assert_eq!(world.service.script.asked(), Vec::<String>::new(), "the message stays here");
    // The box itself runs.
    let file = world.call("threads.files.read", json!({ "thread_id": id, "path": "readme.md" })).await;
    assert_eq!(file["content"], "hello\n");
    keep(&world.home.state, "new", Utc::now() + chrono::Duration::days(9));
    world.says(id, "one").await;
    assert_eq!(world.newest_login().await, token("new"));

    keep(&world.home.state, "old", Utc::now() - chrono::Duration::days(1));
    world.send(id, "say two").await;
    let ended = world.failed(id).await;
    asks_for_sign_in(&ended, "claude-code");
    assert_ne!(ended.title, missing.title);
    keep(&world.home.state, "newer", Utc::now() + chrono::Duration::days(9));
    world.says(id, "two").await;
    // The session on the earlier one ended.
    assert_eq!(world.newest_login().await, token("newer"));

    // One that the provider refuses is mended the same way, not with the agent's normal sign-in.
    world.send(id, "fail Failed to authenticate: OAuth token revoked").await;
    let refused = |got: &ThreadsGetResult| {
        let events = world.home.state.store.events_for_thread(got.thread.id).unwrap();
        events.into_iter().rev().find_map(|event| match event.payload {
            EventPayload::TurnFailed { problem, .. } => problem,
            _ => None,
        })
    };
    let got = world.until("the turn fails", id, |got| refused(got).is_some()).await;
    asks_for_sign_in(&refused(&got).unwrap(), "claude-code");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_github_login_reaches_agents_and_terminals_in_memory_only() {
    const LOGIN: &str = "made-up-gh-login-token";
    let world = World::new().await;
    let app = world.cluster.dir.path().join("app");
    git(&app, &["remote", "add", "origin", "https://github.com/someone/app.git"]);
    git(&app, &["config", "user.email", "person@example.com"]);
    let notices = |id| {
        let events = world.home.state.store.events_for_thread(id).unwrap();
        let ours = events.into_iter().filter_map(|event| match event.payload {
            EventPayload::ProviderNotice { problem: Some(problem), .. } => problem.subject,
            _ => None,
        });
        ours.filter(|subject| subject == "sandbox_github").count()
    };

    // Wanted and missing: said once, and the agent works.
    world.call("sandbox.github.set", json!({ "enabled": true })).await;
    let id = world.thread("say one").await;
    world.says(id, "one").await;
    assert!(!world.newest_env().contains_key("GH_TOKEN"));
    world.sleeps(id).await;
    world.send(id, "say two").await;
    world.says(id, "two").await;
    assert_eq!(notices(id), 1);

    // There from the next session on.
    let gh = world.cluster.dir.path().join("fake-gh");
    let sign_ins: &SandboxSignIns = &world.home.state.sandbox_sign_ins;
    sign_ins.use_gh(&gh);
    let script = "#!/bin/sh\nprintf 'made-up-gh-%s\\n' login-token\n";
    write_executable(&gh, script).unwrap();
    world.home.state.sandboxes.sign_ins_changed();
    let there = world.service.daemon(world.box_of(id).await).await.unwrap();
    let logins = there.orchestrator.box_logins().unwrap().clone();
    let has = || {
        let mut env = Default::default();
        logins.add_git(&mut env);
        env.get("GH_TOKEN").map(String::as_str) == Some(LOGIN)
    };
    eventually("the box has the login", WAIT, has).await;
    world.send(id, "say three").await;
    world.says(id, "three").await;
    let env = world.newest_env();
    assert_eq!(env["GH_TOKEN"], LOGIN);
    assert!(env.values().any(|value| value == "person@example.com"));

    let client = world.client().await;
    let create =
        json!({ "thread_id": id, "command": ["/bin/sh", "-c", "test \"$GH_TOKEN\" = made-up-gh-\"\"login-token && echo same > told.txt"] });
    client.call_raw("terminals.create", create).await.unwrap();
    let told = world.service.work_dir(world.box_of(id).await).await.join("projects/app/told.txt");
    eventually("a terminal has it", WAIT, || told.exists()).await;

    // Turned off, what starts later doesn't get it.
    world.call("sandbox.github.set", json!({ "project_id": world.project.id, "enabled": false })).await;
    eventually("the box lost the login", WAIT, || !has()).await;
    world.send(id, "say four").await;
    world.says(id, "four").await;
    assert!(!world.newest_env().contains_key("GH_TOKEN"));
    assert_eq!(holds(world.cluster.dir.path(), LOGIN), Vec::<String>::new());
    assert_eq!(holds(&world.service.work_dir(world.box_of(id).await).await, LOGIN), Vec::<String>::new());
}

/// While the box stays connected: the switch, and `gh` on the home machine, change who pushes.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn pushes_follow_the_github_login() {
    let world = World::kept().await;
    let root = world.cluster.dir.path().to_path_buf();
    let origin = "https://github.com/someone/app.git";
    for folder in [root.join("app"), world.service.image().join("projects/app")] {
        git(&folder, &["remote", "add", "origin", origin]);
    }
    let (gh, logins) = (root.join("fake-gh"), root.join("gh"));
    std::fs::create_dir_all(&logins).unwrap();
    let script = format!("#!/bin/sh\ncat '{}' 2>/dev/null\n", logins.join("hosts.yml").display());
    write_executable(&gh, script).unwrap();
    std::fs::write(logins.join("hosts.yml"), "made-up-gh-login-token\n").unwrap();
    let sign_ins = &world.home.state.sandbox_sign_ins;
    sign_ins.use_gh(&gh);
    *sign_ins.github.folder.lock().unwrap() = Some(logins.clone());
    // The mark of what is there now.
    world.pass(0);

    let id = world.thread("say one").await;
    world.says(id, "one").await;
    let project = world.service.work_dir(world.box_of(id).await).await.join("projects/app");
    let url = || git(&project, &["remote", "get-url", "--push", "origin"]);
    let connected = world.service.calls(Op::OpenLink);
    assert_eq!(url(), origin, "the box pushes by itself");

    world.call("sandbox.github.set", json!({ "project_id": world.project.id, "enabled": false })).await;
    eventually("pushes go through the home machine", WAIT, || url() != origin).await;
    world.call("sandbox.github.set", json!({ "project_id": world.project.id, "enabled": true })).await;
    eventually("the box pushes by itself again", WAIT, || url() == origin).await;

    std::fs::remove_file(logins.join("hosts.yml")).unwrap();
    world.pass(0);
    eventually("signed out of gh", WAIT, || url() != origin).await;
    std::fs::write(logins.join("hosts.yml"), "made-up-gh-login-token\n").unwrap();
    world.pass(0);
    eventually("signed in to gh", WAIT, || url() == origin).await;
    assert_eq!(world.service.calls(Op::OpenLink), connected, "all on one connection");
}

// ---- the service's own sign-ins ----

use ProviderKind::{Antigravity, ClaudeCode, Codex};

impl World {
    /// Whether the newest session was left to what its box has.
    fn newest_is_the_services(&self) -> bool {
        self.service.script.logins().last().unwrap().is_none()
    }

    async fn agent(&self, agent: ProviderKind) -> SandboxSignIn {
        let listed: SandboxSignInsResult = serde_json::from_value(self.call("sandbox.sign_ins.list", json!({})).await).unwrap();
        listed.sign_ins.into_iter().find(|sign_in| sign_in.agent == agent).unwrap()
    }

    async fn through(&self, agent: ProviderKind) -> (SandboxSignInThrough, Option<bool>) {
        let here = self.agent(agent).await.services.into_iter().find(|there| there.service == fake::ID).expect("a connected service");
        (here.through, here.service_has)
    }

    async fn prefer(&self, agent: ProviderKind, prefer: &str) {
        self.call("sandbox.sign_ins.prefer", json!({ "agent": agent, "prefer": prefer })).await;
    }

    async fn sign_out(&self, agent: ProviderKind) {
        self.call("sandbox.sign_ins.remove", json!({ "agent": agent })).await;
    }

    /// The service was asked again, as after its key was checked.
    async fn asks_again(&self) {
        sign_in::at_service::refresh(&self.home.state, self.service.as_ref()).await;
    }

    fn told(&self, id: ThreadId) -> Vec<String> {
        let events = self.home.state.store.events_for_thread(id).unwrap().into_iter();
        let text = |event: ThreadEvent| match event.payload {
            EventPayload::ProviderNotice { text, .. } if text.contains("now uses") => Some(text),
            _ => None,
        };
        events.filter_map(text).collect()
    }

    async fn turn_failed(&self, id: ThreadId, message: &str) -> Problem {
        let failures = || {
            let events = self.home.state.store.events_for_thread(id).unwrap().into_iter();
            let problems = events.filter_map(|event| match event.payload {
                EventPayload::TurnFailed { problem, .. } => Some(problem.expect("a problem")),
                _ => None,
            });
            problems.collect::<Vec<_>>()
        };
        let before = failures().len();
        self.send(id, message).await;
        self.until("the turn fails", id, |got| failures().len() > before && got.thread.status == ThreadStatus::Failed).await;
        failures().pop().unwrap()
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_services_sign_ins_come_first_and_a_box_has_every_one_of_them() {
    let world = World::new().await;
    world.service.signs_in([ClaudeCode, Codex], true);
    let claude = world.thread("say one").await;
    world.says(claude, "one").await;
    assert!(world.newest_is_the_services(), "though Kybern has one too");
    let shared = world.box_of(claude).await;
    assert_eq!(world.service.sign_ins(shared).await, [ClaudeCode, Codex].into(), "not only the first thread's agent");
    assert_eq!(world.through(ClaudeCode).await, (SandboxSignInThrough::Service, Some(true)));
    assert!(world.sandbox(claude).await.slow_start);

    // Another agent joins, for which there is nothing here.
    world.codex_signs_in(&json!({}));
    let codex = world.codex_in(Some(shared), "say two").await;
    world.says(codex, "two").await;
    assert!(world.newest_is_the_services());

    // The user's choice of Kybern's counts in the box that runs and in the next one.
    world.prefer(ClaudeCode, "kybern").await;
    assert_eq!(world.through(ClaudeCode).await, (SandboxSignInThrough::Kybern, Some(true)));
    world.send(claude, "say three").await;
    world.says(claude, "three").await;
    assert_eq!(world.newest_login().await, token("world"));
    assert_eq!(world.told(claude), ["Claude Code now uses the sign-in for sandboxes in Kybern."]);
    let next = world.thread("say four").await;
    world.says(next, "four").await;
    assert_eq!(world.newest_login().await, token("world"));
    assert_eq!(world.service.sign_ins(world.box_of(next).await).await, [Codex].into());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_none_the_service_no_longer_stands_by_is_forgotten_at_once() {
    let world = World::new().await;
    // What 0.36.0-dev.1 kept for a key it took for a workspace's.
    world.service.signs_in([], true);
    world.asks_again().await;
    assert_eq!(world.through(ClaudeCode).await.1, Some(false));
    // Now the service says it can't tell, and the person has Claude Code there.
    world.service.signs_in([ClaudeCode], false);
    world.asks_again().await;
    assert_eq!(world.through(ClaudeCode).await.1, None, "not after a day");
    let id = world.thread("say one").await;
    world.says(id, "one").await;
    assert!(world.newest_is_the_services());
    assert_eq!(world.service.sign_ins(world.box_of(id).await).await, [ClaudeCode].into());
    assert_eq!(world.through(ClaudeCode).await, (SandboxSignInThrough::Service, Some(true)));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_service_that_cannot_say_what_it_has_is_tried_and_kyberns_fills_in() {
    let world = World::new().await;
    world.service.signs_in([Codex], false);
    assert_eq!(world.through(ClaudeCode).await, (SandboxSignInThrough::Kybern, None));
    let id = world.thread("say one").await;
    world.says(id, "one").await;
    let made = world.box_of(id).await;
    assert_eq!(world.service.spec(made).await.service_sign_ins, [ClaudeCode, Codex].into());
    assert_eq!(world.service.sign_ins(made).await, [Codex].into());
    assert_eq!(world.newest_login().await, token("world"));
    assert_eq!(world.through(ClaudeCode).await, (SandboxSignInThrough::Kybern, Some(false)), "the box showed it");
    assert_eq!(world.through(Codex).await, (SandboxSignInThrough::Service, Some(true)));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_box_that_gets_whatever_the_account_has_is_looked_into() {
    let world = World::new().await;
    world.service.signs_in([ClaudeCode], false);
    world.service.set_capabilities(|can| can.names_sign_ins = false);
    let id = world.thread("say one").await;
    world.says(id, "one").await;
    assert!(world.newest_is_the_services());
    assert_eq!(world.through(ClaudeCode).await, (SandboxSignInThrough::Service, Some(true)));

    // It ended there meanwhile, so Kybern's is used, and what the box showed keeps the next one from trying again.
    world.service.signs_in([], false);
    world.service.set_capabilities(|can| can.names_sign_ins = false);
    for (text, tried) in [("two", true), ("three", false)] {
        let id = world.thread(&format!("say {text}")).await;
        world.says(id, text).await;
        assert_eq!(world.newest_login().await, token("world"));
        assert_eq!(!world.service.spec(world.box_of(id).await).await.service_sign_ins.is_empty(), tried);
    }
    // For a day: somebody may have connected it since.
    world.home.state.sandboxes.pass(chrono::Duration::days(2));
    assert_eq!(world.through(ClaudeCode).await, (SandboxSignInThrough::Kybern, None));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_agent_joins_a_box_without_its_sign_in_only_with_kyberns() {
    let world = World::new().await;
    world.service.signs_in([ClaudeCode], true);
    world.codex_signs_in(&json!({}));
    let first = world.thread("say one").await;
    world.says(first, "one").await;
    let shared = world.box_of(first).await;
    let threads = async || world.call("threads.list", json!({})).await["threads"].as_array().unwrap().len();
    let before = threads().await;
    let mut params = world.create_params(Some(shared));
    params["provider"] = json!(ProviderInstance::default_for(Codex));
    let refused = world.refused("threads.create", params).await.problem().unwrap();
    asks_for_sign_in(&refused, "codex");
    let hint = refused.hint.unwrap();
    assert!(hint.contains("start a new sandbox") && hint.contains(world.service.name()), "{hint}");
    assert_eq!(threads().await, before, "no thread that can't work");

    let (login, file) = codex_login("home", chrono::Duration::days(9));
    world.codex_signs_in(&file);
    let codex = world.codex_in(Some(shared), "say two").await;
    world.says(codex, "two").await;
    assert_eq!(world.newest_login().await, login);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn nothing_is_made_for_an_agent_nobody_signed_in_until_somebody_does() {
    let world = World::new().await;
    world.sign_out(ClaudeCode).await;
    world.service.signs_in([], true);
    let told = world.thread("say one").await;
    let problem = world.failed(told).await;
    asks_for_sign_in(&problem, "claude-code");
    assert!(problem.hint.as_ref().unwrap().contains(&format!("connect Claude Code at {}", world.service.name())), "{problem:?}");
    assert_eq!(world.through(ClaudeCode).await, (SandboxSignInThrough::Nobody, Some(false)));
    assert_eq!(world.service.calls(Op::Create), 0);
    world.service.signs_in([ClaudeCode], true);
    world.asks_again().await;
    world.says(told, "one").await;
    assert!(world.newest_is_the_services());

    // One that can't say it refuses to make the box, and a sign-in here helps as well.
    world.service.signs_in([Codex], false);
    let tried = world.thread("say two").await;
    asks_for_sign_in(&world.failed(tried).await, "claude-code");
    keep(&world.home.state, "new", Utc::now() + chrono::Duration::days(9));
    world.says(tried, "two").await;
    assert_eq!(world.newest_login().await, token("new"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_sign_in_that_ended_at_the_service_is_only_replaced_when_the_user_says_so() {
    const REFUSED: &str = "fail Failed to authenticate: OAuth token revoked";
    let world = World::new().await;
    world.service.signs_in([ClaudeCode], true);
    let id = world.thread("say one").await;
    world.says(id, "one").await;
    let ended = world.turn_failed(id, REFUSED).await;
    asks_for_sign_in(&ended, "claude-code");
    assert_eq!(ended.title.unwrap(), format!("Claude Code's sign-in at {} has ended", world.service.name()));
    assert_eq!(ended.action.unwrap().params.unwrap()["prefer"], "kybern", "Kybern has one that can take over");
    world.send(id, "say two").await;
    world.says(id, "two").await;
    assert!(world.newest_is_the_services(), "it was mended there");

    // With none here, a new one is the user's answer.
    world.sign_out(ClaudeCode).await;
    let ended = world.turn_failed(id, REFUSED).await;
    assert!(ended.action.unwrap().params.unwrap().get("prefer").is_none());
    keep(&world.home.state, "mine", Utc::now() + chrono::Duration::days(9));
    world.send(id, "say three").await;
    world.says(id, "three").await;
    assert_eq!(world.newest_login().await, token("mine"));
    assert_eq!(world.told(id), ["Claude Code now uses the sign-in for sandboxes in Kybern."]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_restored_thread_says_when_another_sign_in_takes_over() {
    let world = World::new().await;
    tokio::spawn(keep::run(world.home.state.clone()));
    world.service.signs_in([ClaudeCode], true);
    let id = world.thread("say one").await;
    world.says(id, "one").await;
    let first = world.box_of(id).await;
    world.call("sandbox.delete", json!({ "thread_id": id, "threads": [id] })).await;
    let gone = |got: &ThreadsGetResult| got.thread.sandbox.as_ref().unwrap().box_id != Some(first);
    world.until("the box is deleted", id, gone).await;
    world.service.signs_in([], true);
    world.send(id, "say two").await;
    world.says(id, "two").await;
    assert_ne!(world.box_of(id).await, first);
    assert_eq!(world.newest_login().await, token("world"));
    assert_eq!(world.told(id), ["Claude Code now uses the sign-in for sandboxes in Kybern."]);
}

impl World {
    /// The account's sign-ins come with everything else it has, the GitHub login among it, or not at all.
    fn service_is_all_or_nothing(&self) {
        self.service.set_capabilities(|can| (can.names_sign_ins, can.sign_ins_bring_others) = (false, true));
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn github_turned_off_keeps_out_sign_ins_that_would_bring_it() {
    let world = World::new().await;
    world.service.signs_in([ClaudeCode], true);
    world.service_is_all_or_nothing();
    let project = world.project.id;
    world.asks_again().await;
    assert_eq!(world.through(ClaudeCode).await, (SandboxSignInThrough::Service, Some(true)));

    world.call("sandbox.github.set", json!({ "enabled": false })).await;
    assert_eq!(world.through(ClaudeCode).await, (SandboxSignInThrough::Kybern, Some(true)));
    let id = world.thread("say one").await;
    world.says(id, "one").await;
    assert_eq!(world.newest_login().await, token("world"));
    assert_eq!(world.service.sign_ins(world.box_of(id).await).await, Default::default());

    // The project's own switch wins, both ways.
    world.call("sandbox.github.set", json!({ "project_id": project, "enabled": true })).await;
    let id = world.thread("say two").await;
    world.says(id, "two").await;
    assert!(world.newest_is_the_services());
    world.call("sandbox.github.set", json!({ "enabled": true })).await;
    world.call("sandbox.github.set", json!({ "project_id": project, "enabled": false })).await;

    // Nothing here either: no box, and the words name what would help.
    world.sign_out(ClaudeCode).await;
    let made = world.service.calls(Op::Create);
    let id = world.thread("say three").await;
    let problem = world.failed(id).await;
    asks_for_sign_in(&problem, "claude-code");
    let hint = problem.hint.unwrap();
    assert!(hint.contains("Sign in once") && hint.contains("allow GitHub for this project") && !hint.contains("connect"), "{hint}");
    assert_eq!(world.service.calls(Op::Create), made);
    world.call("sandbox.github.set", json!({ "project_id": project, "enabled": true })).await;
    world.says(id, "three").await;
    assert!(world.newest_is_the_services());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_agent_on_kyberns_uses_that_one_also_beside_its_own_at_the_service() {
    let world = World::new().await;
    world.service.signs_in([ClaudeCode, Codex], true);
    world.service_is_all_or_nothing();
    world.prefer(ClaudeCode, "kybern").await;
    let id = world.thread("say one").await;
    world.says(id, "one").await;
    let there = world.service.sign_ins(world.box_of(id).await).await;
    assert_eq!(there, [ClaudeCode, Codex].into(), "Codex's can't come alone, which the design says too");
    assert_eq!(world.newest_login().await, token("world"));
    // Without any on automatic, the box gets none.
    world.prefer(Codex, "kybern").await;
    let id = world.thread("say two").await;
    world.says(id, "two").await;
    assert_eq!(world.service.sign_ins(world.box_of(id).await).await, Default::default());
}

// ---- one of two, chosen for a new sandbox ----

impl World {
    /// A thread in a new sandbox whose agent was started with the sign-in the user chose.
    async fn chosen(&self, from: SandboxSignInFrom, text: &str) -> ThreadId {
        let mut params = self.create_params(None);
        params["sandbox"]["sign_in"] = json!(from);
        let id = self.call("threads.create", params).await["id"].as_str().unwrap().parse().unwrap();
        self.send(id, text).await;
        id
    }

    async fn choice(&self, id: ThreadId) -> Option<SandboxSignInFrom> {
        self.sandbox(id).await.sign_in
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_new_sandbox_uses_the_chosen_sign_in_and_keeps_it() {
    use SandboxSignInFrom::{Kybern, Service};
    let mut world = World::new().await;
    world.service.signs_in([ClaudeCode, Codex], true);
    let kyberns = world.chosen(Kybern, "say one").await;
    world.says(kyberns, "one").await;
    assert_eq!(world.newest_login().await, token("world"), "though the settings would use the service's");
    let made = world.box_of(kyberns).await;
    assert_eq!(world.service.sign_ins(made).await, [Codex].into(), "the others have what the settings say");
    assert_eq!(world.choice(kyberns).await, Some(Kybern));

    world.prefer(ClaudeCode, "kybern").await;
    let services = world.chosen(Service, "say two").await;
    world.says(services, "two").await;
    assert!(world.newest_is_the_services(), "though the settings would use Kybern's");
    assert_eq!(world.choice(services).await, Some(Service));

    // Another thread that starts now is not concerned.
    let other = world.thread("say three").await;
    world.says(other, "three").await;
    assert_eq!((world.newest_login().await, world.choice(other).await), (token("world"), None));

    // Whatever the settings say later, after a sleep and a restart of the home machine, and for who joins.
    world.prefer(ClaudeCode, "automatic").await;
    world.sleeps(kyberns).await;
    world.sleeps(services).await;
    world.restart_home().await;
    world.prefer(ClaudeCode, "kybern").await;
    world.send(services, "say four").await;
    world.says(services, "four").await;
    assert!(world.newest_is_the_services());
    let joined = world.thread_in(Some(world.box_of(services).await), "say five").await;
    world.says(joined, "five").await;
    assert!(world.newest_is_the_services());
    assert_eq!(world.choice(joined).await, Some(Service));

    world.prefer(ClaudeCode, "automatic").await;
    world.send(kyberns, "say six").await;
    world.says(kyberns, "six").await;
    assert_eq!(world.newest_login().await, token("world"));
    let joined = world.thread_in(Some(made), "say seven").await;
    world.says(joined, "seven").await;
    assert_eq!((world.newest_login().await, world.choice(joined).await), (token("world"), Some(Kybern)));
    assert!([kyberns, services, joined].iter().all(|id| world.told(*id).is_empty()), "nothing took over");

    let mut params = world.create_params(Some(made));
    params["sandbox"]["sign_in"] = json!(Service);
    let refused = world.refused("threads.create", params).await.problem().unwrap();
    assert_eq!(refused.title.as_deref(), Some("This sandbox already has its sign-in"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn each_of_two_sign_ins_has_the_models_it_reported() {
    let world = World::new().await;
    world.service.signs_in([ClaudeCode], true);
    world.asks_again().await;
    let state = &world.home.state;
    let version = sign_in::version_of(state, ClaudeCode);
    for (id, at_service) in [("opus", true), ("sonnet", false)] {
        let said = serde_json::from_value(json!({ "models": [{ "id": id, "display_name": id, "is_default": true }] })).unwrap();
        super::super::models::keep(state, ClaudeCode, fake::ID, at_service, version, said).unwrap();
    }
    let lists = |entry: SandboxSignIn| -> Vec<_> {
        entry.models_by.into_iter().map(|by| (by.service, by.models[0].id.clone(), by.default_model.unwrap())).collect()
    };
    let both = [(None, "sonnet".into(), "sonnet".into()), (Some(fake::ID.into()), "opus".into(), "opus".into())];
    assert_eq!(lists(world.agent(ClaudeCode).await), both);
    // With one sign-in there is nothing to tell apart.
    world.service.signs_in([], true);
    world.asks_again().await;
    assert_eq!(lists(world.agent(ClaudeCode).await), []);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_chosen_sign_in_that_ended_is_not_replaced_unasked() {
    const REFUSED: &str = "fail Failed to authenticate: OAuth token revoked";
    let world = World::new().await;
    world.service.signs_in([ClaudeCode], true);
    let id = world.chosen(SandboxSignInFrom::Service, "say one").await;
    world.says(id, "one").await;
    let ended = world.turn_failed(id, REFUSED).await;
    assert_eq!(ended.title.unwrap(), format!("Claude Code's sign-in at {} has ended", world.service.name()));
    assert_eq!(ended.action.unwrap().params.unwrap()["prefer"], "kybern");
    let ended = world.turn_failed(id, REFUSED).await;
    assert!(ended.title.is_some() && world.newest_is_the_services());
    // The button, and from then on it is what they chose.
    world.prefer(ClaudeCode, "kybern").await;
    world.send(id, "say two").await;
    world.says(id, "two").await;
    assert_eq!(world.newest_login().await, token("world"));
    assert_eq!(world.told(id), ["Claude Code now uses the sign-in for sandboxes in Kybern."]);
    assert_eq!(world.choice(id).await, Some(SandboxSignInFrom::Kybern));

    // The other way round: the service's stays out of it.
    world.prefer(ClaudeCode, "automatic").await;
    let id = world.chosen(SandboxSignInFrom::Kybern, "say three").await;
    world.says(id, "three").await;
    world.sign_out(ClaudeCode).await;
    world.send(id, "say four").await;
    asks_for_sign_in(&world.failed(id).await, "claude-code");
    keep(&world.home.state, "new", Utc::now() + chrono::Duration::days(9));
    world.says(id, "four").await;
    assert_eq!(world.newest_login().await, token("new"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_chosen_sign_in_the_service_does_not_have_makes_no_sandbox() {
    let world = World::new().await;
    for told in [true, false] {
        world.prefer(ClaudeCode, "automatic").await;
        world.service.signs_in([Codex], told);
        world.asks_again().await;
        let made = world.service.calls(Op::Create);
        let id = world.chosen(SandboxSignInFrom::Service, "say one").await;
        let problem = world.failed(id).await;
        asks_for_sign_in(&problem, "claude-code");
        assert_eq!(problem.title.unwrap(), format!("Claude Code's sign-in at {} has ended", world.service.name()));
        assert_eq!(problem.action.unwrap().params.unwrap()["prefer"], "kybern");
        assert!(!told || world.service.calls(Op::Create) == made, "only a service that can't say is tried");
        world.prefer(ClaudeCode, "kybern").await;
        world.says(id, "one").await;
        assert_eq!(world.newest_login().await, token("world"));
        assert_eq!(world.choice(id).await, Some(SandboxSignInFrom::Kybern));
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_choice_goes_with_the_thread_into_its_next_sandbox() {
    let world = World::new().await;
    tokio::spawn(keep::run(world.home.state.clone()));
    world.service.signs_in([ClaudeCode], true);
    let id = world.chosen(SandboxSignInFrom::Kybern, "say one").await;
    world.says(id, "one").await;
    let first = world.box_of(id).await;
    world.call("sandbox.delete", json!({ "thread_id": id, "threads": [id] })).await;
    let gone = |got: &ThreadsGetResult| got.thread.sandbox.as_ref().unwrap().box_id != Some(first);
    world.until("the box is deleted", id, gone).await;
    world.send(id, "say two").await;
    world.says(id, "two").await;
    assert_ne!(world.box_of(id).await, first);
    assert_eq!(world.newest_login().await, token("world"));
    assert_eq!(world.choice(id).await, Some(SandboxSignInFrom::Kybern));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_chosen_sign_in_that_would_bring_github_waits_for_the_switch() {
    let world = World::new().await;
    world.service.signs_in([ClaudeCode], true);
    world.service_is_all_or_nothing();
    world.call("sandbox.github.set", json!({ "enabled": false })).await;
    let id = world.chosen(SandboxSignInFrom::Service, "say one").await;
    let problem = world.failed(id).await;
    assert_eq!(problem.title.unwrap(), format!("Claude Code can't use its sign-in at {}", world.service.name()));
    let hint = problem.hint.unwrap();
    assert!(hint.contains("Go on with Kybern's sign-in") && hint.contains("turn it on in Settings"), "{hint}");
    assert_eq!(world.service.calls(Op::Create), 0);
    world.call("sandbox.github.set", json!({ "enabled": true })).await;
    world.says(id, "one").await;
    assert!(world.newest_is_the_services());
}
