//! Every login and key here is made up. No test talks to a provider: key checks go to a local server or nowhere, and
//! `claude` and `codex` are scripts.

use std::path::Path;

use kybern_protocol::methods::AccountsCreateParams;

use super::*;
use crate::network::harness::{Cluster, Node, NodeSpec, WAIT, eventually, linked};

pub(in crate::sandbox) const CODEX_REFRESH: &str = "made-up-codex-refresh";

/// A daemon whose harnesses look at an empty home, so nothing here can find a real login.
async fn node(cluster: &Cluster, name: &str) -> Node {
    let node = cluster.start(name, true).await;
    let home = node.root.join("home");
    std::fs::create_dir_all(home.join(".codex")).unwrap();
    let text = |path: &Path| path.to_string_lossy().into_owned();
    let mut settings = node.state.settings.get();
    for kind in SANDBOX_AGENTS {
        let env = &mut settings.providers.entry(kind).or_default().env;
        env.insert("HOME".into(), text(&home));
        env.insert("USERPROFILE".into(), text(&home));
        env.insert("CODEX_HOME".into(), text(&home.join(".codex")));
    }
    node.state.settings.set(settings).unwrap();
    node
}

async fn one() -> Option<(Cluster, Node)> {
    let cluster = Cluster::new(&[NodeSpec::owner("a")])?;
    let node = node(&cluster, "a").await;
    Some((cluster, node))
}

/// A call the way a client makes it. The answer goes through JSON, as it would to the client.
async fn call<M: Method>(node: &Node, params: Value) -> Result<Value, RpcError> {
    dispatch(&node.state, M::NAME, params).await
}

async fn sign_in(node: &Node, agent: ProviderKind) -> SandboxSignIn {
    list(&node.state).await.sign_ins.into_iter().find(|sign_in| sign_in.agent == agent).unwrap()
}

/// A box at `service`, made with the service's own sign-ins for `has`.
fn a_box(service: &str, has: &[ProviderKind]) -> SandboxBoxRow {
    let mut row = SandboxBoxRow::new(service, Uuid::now_v7(), "box", Utc::now());
    row.data = json!({ "service_sign_ins": has });
    row
}

pub(in crate::sandbox) fn holds(path: &Path, needle: &str) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(path) else { return Vec::new() };
    entries
        .flatten()
        .flat_map(|entry| {
            let (path, kind) = (entry.path(), entry.file_type().unwrap());
            if kind.is_dir() {
                return holds(&path, needle);
            }
            let found = kind.is_file() && std::fs::read(&path).unwrap_or_default().windows(needle.len()).any(|w| w == needle.as_bytes());
            found.then(|| path.to_string_lossy().into_owned()).into_iter().collect()
        })
        .collect()
}

pub(in crate::sandbox) fn token(marker: &str) -> String {
    format!("{TOKEN_PREFIX}01-{marker}")
}

pub(in crate::sandbox) fn keep(state: &AppState, marker: &str, expires_at: DateTime<Utc>) {
    change(state, ProviderKind::ClaudeCode, |record| {
        record.credential = Some(Credential::SetupToken { token: SecretText(token(marker)), expires_at: Some(expires_at) });
    })
    .unwrap();
}

/// What `agy login` saves. `renews` is the part that renews it.
pub(in crate::sandbox) fn google_login(renews: &str, email: &str) -> String {
    let token = json!({ "access_token": format!("ya29.{renews}"), "refresh_token": renews, "expiry": "2020-01-01T00:00:00Z" });
    json!({ "token": token, "auth_method": "consumer", "unified": true, "id_token_email": email }).to_string()
}

pub(in crate::sandbox) fn keep_google(state: &AppState, renews: &str) {
    keep_google_login(state, &GoogleLogin::parse(&google_login(renews, "person@example.com")).unwrap()).unwrap();
}

/// The part that renews the Google sign-in kept here.
pub(in crate::sandbox) fn kept_google(state: &AppState) -> Option<String> {
    match read(&crate::secret_store::store_of(state).unwrap(), ProviderKind::Antigravity).unwrap().credential {
        Some(Credential::Google { login, .. }) => GoogleLogin::parse(&login.0).map(|login| login.secrets().remove(0)),
        _ => None,
    }
}

/// Google says that every token is `email`'s.
#[cfg(unix)]
pub(in crate::sandbox) async fn google_says(state: &AppState, email: &'static str) {
    let app =
        axum::Router::new().route("/oauth2/v2/userinfo", axum::routing::get(move || async move { axum::Json(json!({ "email": email })) }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    *lock(&state.sandbox_sign_ins.keys.instead) = Some(format!("http://{}", listener.local_addr().unwrap()));
    tokio::spawn(async move { axum::serve(listener, app).await });
}

pub(in crate::sandbox) fn codex_login(marker: &str, lifetime: chrono::Duration) -> (String, Value) {
    use base64::Engine;
    let part = |value: &Value| base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(value.to_string());
    let jwt = |claims: Value| format!("{}.{}.sig", part(&json!({"alg": "none"})), part(&claims));
    let access = jwt(json!({ "exp": (Utc::now() + lifetime).timestamp(), "marker": marker }));
    let id = jwt(json!({ "email": "person@example.com", "https://api.openai.com/auth": { "chatgpt_plan_type": "pro" } }));
    let tokens = json!({ "id_token": id, "access_token": access, "refresh_token": CODEX_REFRESH, "account_id": "acct-9" });
    (access, json!({ "auth_mode": "chatgpt", "tokens": tokens }))
}

fn given_codex(login: SandboxAgentLogin) -> String {
    let wire = serde_json::to_string(&login).unwrap();
    assert!(!wire.contains(CODEX_REFRESH), "the box got the part that renews the login");
    let SandboxAgentLogin::Token { login: BorrowedLogin::Codex { access_token, account_id, id_token, .. }, expires_at } = login else {
        panic!("not a Codex login")
    };
    assert_eq!(account_id, "acct-9");
    assert!(id_token.is_none(), "a box has no use for who the user is");
    assert!(expires_at.is_some_and(|at| at > Utc::now()));
    access_token
}

fn asks_to_sign_in(problem: &Problem, agent: ProviderKind) {
    assert_eq!(problem.kind, ProblemKind::SignedOut);
    assert_eq!(problem.subject.as_deref(), Some(sandbox_subjects::AGENT_SIGNED_OUT));
    let action = problem.action.as_ref().expect("a button that fixes it");
    assert_eq!(action.id, SANDBOX_SIGN_IN_ACTION);
    assert_eq!(action.params.as_ref().unwrap()["agent"], agent.as_str());
}

// ---- Claude, in the browser ----

#[cfg(unix)]
mod browser {
    use super::*;
    use kybern_protocol::process::write_executable;

    /// `claude setup-token` with only what the flow needs; what it draws is tested with the driver.
    const FAKE_CLAUDE: &str = r##"#!/bin/sh
[ "$1" = setup-token ] || exit 9
echo "$CLAUDE_CONFIG_DIR" > "$FAKE_OUT/config-dir"
stty raw -echo
printf 'Page\r\n\033]8;id=1;https://claude.ai/oauth/authorize?state=MADE-UP-STATE\007https://claude.ai/oauth/authorize?state=MADE-UP-STATE\033]8;;\007\r\n\r\nPaste code here if prompted\r\n > '
dd bs=1 count=1 >/dev/null 2>&1
printf '\033[2J\033[HYour OAuth token (valid for 1 year):\r\n\r\n  %s\r\n\r\nStore this token securely.\r\n' "$(cat "$FAKE_OUT/token")"
exec sleep 600
"##;

    fn fake_claude(node: &Node) -> std::path::PathBuf {
        let out = node.root.parent().unwrap().join("fake-claude");
        std::fs::create_dir_all(&out).unwrap();
        std::fs::write(out.join("token"), made()).unwrap();
        write_executable(&out.join("claude"), FAKE_CLAUDE).unwrap();
        let mut settings = node.state.settings.get();
        let provider = settings.providers.entry(ProviderKind::ClaudeCode).or_default();
        provider.binary = Some(out.join("claude").to_string_lossy().into_owned());
        provider.env.insert("FAKE_OUT".into(), out.to_string_lossy().into_owned());
        node.state.settings.set(settings).unwrap();
        out
    }

    fn made() -> String {
        token(&"MaDe_".repeat(19))
    }

    async fn until(changes: &mut tokio::sync::broadcast::Receiver<SandboxSignInFlow>, phase: SandboxSignInPhase) -> SandboxSignInFlow {
        loop {
            let view = changes.recv().await.unwrap();
            assert!(view.phase == phase || view.phase != SandboxSignInPhase::Failed, "{view:?}");
            if view.phase == phase {
                return view;
            }
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn the_token_is_kept_sealed_and_shown_to_nobody() {
        let Some((_cluster, a)) = one().await else { return };
        let out = fake_claude(&a);
        // The user's normal login, which must stay as it is.
        let normal = a.root.join("home/.claude");
        std::fs::create_dir_all(&normal).unwrap();
        std::fs::write(normal.join(".credentials.json"), "the normal login").unwrap();

        let mut changes = a.state.sandbox_sign_ins.flows.subscribe();
        let first = call::<SandboxSignInStart>(&a, json!({ "agent": "claude-code" })).await.unwrap();
        let waiting = until(&mut changes, SandboxSignInPhase::Waiting).await;
        assert_eq!(waiting.page.as_deref(), Some("https://claude.ai/oauth/authorize?state=MADE-UP-STATE"));
        let again = call::<SandboxSignInStart>(&a, json!({ "agent": "claude-code" })).await.unwrap();
        assert_eq!(again["id"], first["id"], "a second start joins the one that runs");
        assert_eq!(a.state.sandbox_sign_ins.flows.running(), 1);

        let sent = call::<SandboxSignInSubmitCode>(&a, json!({ "id": first["id"], "code": "MADE-UP-CODE#state" })).await.unwrap();
        let done = until(&mut changes, SandboxSignInPhase::SignedIn).await;
        assert_eq!((done.page, done.problem), (None, None));

        let listed = call::<SandboxSignInsList>(&a, Value::Null).await.unwrap();
        let claude = sign_in(&a, ProviderKind::ClaudeCode).await;
        assert_eq!((claude.status, claude.source), (SandboxSignInStatus::SignedIn, Some(SandboxSignInSource::Browser { account: None })));
        assert!(claude.expires_at.is_some_and(|at| at > Utc::now() + chrono::Duration::days(360)));
        let given = for_box(&a.state, ProviderKind::ClaudeCode, &a_box("any", &[])).await.unwrap();
        let BoxAgentSignIn::Login { login: SandboxAgentLogin::Token { login: BorrowedLogin::Claude { access_token, .. }, .. } } = &given
        else {
            panic!("{given:?}")
        };
        assert_eq!(*access_token, made());

        // Nothing readable is left of the token, the code or the page.
        let answers = format!("{sent}{listed}{given:?}{:?}", read(&store_of(&a), ProviderKind::ClaudeCode).unwrap());
        let config_dir = std::fs::read_to_string(out.join("config-dir")).unwrap();
        eventually("the folder of the sign-in is deleted", WAIT, || !Path::new(config_dir.trim()).exists()).await;
        assert!(config_dir.starts_with(&*a.root.to_string_lossy()), "it ran in a folder of its own");
        for secret in [made().as_str(), "MADE-UP-CODE"] {
            assert!(!answers.contains(secret));
            assert_eq!(holds(&a.root, secret), Vec::<String>::new());
        }
        assert_eq!(std::fs::read_to_string(normal.join(".credentials.json")).unwrap(), "the normal login");
        assert_eq!(std::fs::read_dir(&normal).unwrap().count(), 1);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_canceled_sign_in_keeps_nothing() {
        let Some((_cluster, a)) = one().await else { return };
        fake_claude(&a);
        let mut changes = a.state.sandbox_sign_ins.flows.subscribe();
        let first = call::<SandboxSignInStart>(&a, json!({ "agent": "claude-code" })).await.unwrap();
        until(&mut changes, SandboxSignInPhase::Waiting).await;
        let canceled = call::<SandboxSignInCancel>(&a, json!({ "id": first["id"] })).await.unwrap();
        assert_eq!(canceled["phase"], "canceled");
        assert_eq!(a.state.sandbox_sign_ins.flows.running(), 0);
        assert_eq!(sign_in(&a, ProviderKind::ClaudeCode).await.status, SandboxSignInStatus::SignedOut);
        let late = call::<SandboxSignInSubmitCode>(&a, json!({ "id": first["id"], "code": "a#b" })).await.unwrap_err();
        assert_eq!(late.problem().unwrap().title.as_deref(), Some("This sign-in has ended"));
    }

    // ---- Antigravity, with Google ----

    const RENEWS: &str = "1//0MADE-UP-RENEWS";

    /// `agy login --no-browser` with only what the flow needs; the rest of it is tested with the driver. The code `many`
    /// is an account with two plans.
    const FAKE_AGY: &str = r##"#!/bin/sh
[ "$1" = --version ] && { cat "$(dirname "$0")/version"; exit 0; }
[ "$1 $2" = "login --no-browser" ] || exit 9
echo "$HOME" >> "$FAKE_OUT/homes"
printf 'Sign in:\n\n  https://accounts.google.com/o/oauth2/auth?state=%s\n\nPaste the authorization code:\n' "$(wc -l < "$FAKE_OUT/homes" | tr -d ' ')"
read -r code || exit 1
case "$code" in good) ;; many) ;; *) echo 'Error: token exchange failed: oauth2: "invalid_grant" "Bad Request"' >&2; exit 1 ;; esac
printf '\nSelect a plan for person@example.com:\n  1. Google AI Pro\n'
if [ "$code" = many ]; then printf '  2. Gemini Enterprise\nEnter plan number (1-2, or q to cancel): '; else printf 'Enter plan number (1-1, or q to cancel): '; fi
read -r plan || exit 1
dir="$HOME/.gemini/antigravity-cli"
mkdir -p "$dir"
cp "$FAKE_OUT/login" "$dir/antigravity-oauth-token-unified"
: > "$dir/antigravity-oauth-token-unified-session"
echo "$plan" > "$FAKE_OUT/plan"
"##;

    fn fake_agy(node: &Node) -> std::path::PathBuf {
        let out = node.root.parent().unwrap().join("fake-agy");
        std::fs::create_dir_all(&out).unwrap();
        std::fs::write(out.join("version"), "1.6.7\n").unwrap();
        std::fs::write(out.join("login"), google_login(RENEWS, "person@example.com")).unwrap();
        write_executable(&out.join("agy"), FAKE_AGY).unwrap();
        let mut settings = node.state.settings.get();
        let provider = settings.providers.entry(ProviderKind::Antigravity).or_default();
        provider.binary = Some(out.join("agy").to_string_lossy().into_owned());
        provider.env.insert("FAKE_OUT".into(), out.to_string_lossy().into_owned());
        node.state.settings.set(settings).unwrap();
        out
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_google_sign_in_is_kept_sealed_beside_the_normal_one() {
        let Some((_cluster, a)) = one().await else { return };
        let out = fake_agy(&a);
        fake_claude(&a);
        let normal = a.root.join("home/.gemini/antigravity-cli");
        std::fs::create_dir_all(&normal).unwrap();
        std::fs::write(normal.join("antigravity-oauth-token-unified"), "the normal login").unwrap();

        let mut changes = a.state.sandbox_sign_ins.flows.subscribe();
        let start = json!({ "agent": "antigravity" });
        let first = call::<SandboxSignInStart>(&a, start.clone()).await.unwrap();
        let waiting = until(&mut changes, SandboxSignInPhase::Waiting).await;
        assert_eq!(call::<SandboxSignInStart>(&a, start).await.unwrap()["id"], first["id"]);
        let code = |code: &str| call::<SandboxSignInSubmitCode>(&a, json!({ "id": first["id"], "code": code }));

        // A refused code ends its page: Google takes no second one for it.
        code("MADE-UP-WRONG").await.unwrap();
        let again = until(&mut changes, SandboxSignInPhase::Waiting).await;
        assert!(again.code_rejected && again.page.is_some() && again.page != waiting.page, "{again:?}");

        // Claude Code's can run at the same time.
        let claude = call::<SandboxSignInStart>(&a, json!({ "agent": "claude-code" })).await.unwrap();
        assert_eq!(a.state.sandbox_sign_ins.flows.running(), 2);
        call::<SandboxSignInCancel>(&a, json!({ "id": claude["id"] })).await.unwrap();

        code("many").await.unwrap();
        let choosing = until(&mut changes, SandboxSignInPhase::Choosing).await;
        assert_eq!(choosing.plans, ["Google AI Pro", "Gemini Enterprise"]);
        assert!(call::<SandboxSignInChoosePlan>(&a, json!({ "id": first["id"], "plan": 2 })).await.is_err());
        call::<SandboxSignInChoosePlan>(&a, json!({ "id": first["id"], "plan": 1 })).await.unwrap();
        let done = until(&mut changes, SandboxSignInPhase::SignedIn).await;
        assert!(done.page.is_none() && done.plans.is_empty());
        assert_eq!(std::fs::read_to_string(out.join("plan")).unwrap(), "2\n");

        let listed = call::<SandboxSignInsList>(&a, Value::Null).await.unwrap();
        let view = sign_in(&a, ProviderKind::Antigravity).await;
        let source = SandboxSignInSource::Browser { account: Some("person@example.com".into()) };
        assert_eq!((view.status, view.source, view.expires_at), (SandboxSignInStatus::SignedIn, Some(source), None));
        let given = for_box(&a.state, ProviderKind::Antigravity, &a_box("any", &[])).await.unwrap();
        let BoxAgentSignIn::Login { login: SandboxAgentLogin::Google { login } } = &given else { panic!("{given:?}") };
        assert_eq!(login.0, google_login(RENEWS, "person@example.com"));

        let answers = format!("{listed}{given:?}{:?}", read(&store_of(&a), ProviderKind::Antigravity).unwrap());
        let homes = std::fs::read_to_string(out.join("homes")).unwrap();
        assert_eq!(homes.lines().count(), 2);
        for home in homes.lines() {
            assert!(home.starts_with(&*a.root.to_string_lossy()), "it ran in a home of its own: {home}");
            eventually("the home of the sign-in is deleted", WAIT, || !Path::new(home).exists()).await;
        }
        for secret in [RENEWS, "MADE-UP-WRONG"] {
            assert!(!answers.contains(secret));
            assert_eq!(holds(&a.root, secret), Vec::<String>::new());
        }

        // Signing out for sandboxes leaves the normal login alone, and so did all of the above.
        call::<SandboxSignInRemove>(&a, json!({ "agent": "antigravity" })).await.unwrap();
        assert_eq!(sign_in(&a, ProviderKind::Antigravity).await.status, SandboxSignInStatus::SignedOut);
        assert_eq!(std::fs::read_to_string(normal.join("antigravity-oauth-token-unified")).unwrap(), "the normal login");
        assert_eq!(std::fs::read_dir(&normal).unwrap().count(), 1);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_missing_or_too_old_agy_comes_with_the_button_that_fixes_it() {
        let Some((_cluster, a)) = one().await else { return };
        let out = fake_agy(&a);
        std::fs::write(out.join("version"), "1.5.27\n").unwrap();
        let mut changes = a.state.sandbox_sign_ins.flows.subscribe();
        let start = || call::<SandboxSignInStart>(&a, json!({ "agent": "antigravity" }));
        start().await.unwrap();
        let failed = loop {
            let view = changes.recv().await.unwrap();
            if view.phase == SandboxSignInPhase::Failed {
                break view.problem.unwrap();
            }
        };
        assert_eq!((failed.kind, failed.action.unwrap().id.as_str()), (ProblemKind::UpdateNeeded, "update_agent"));
        assert!(!out.join("homes").exists(), "it wasn't tried");

        let mut settings = a.state.settings.get();
        settings.providers.get_mut(&ProviderKind::Antigravity).unwrap().binary = Some(out.join("gone").to_string_lossy().into_owned());
        a.state.settings.set(settings).unwrap();
        let missing = start().await.unwrap_err().problem().unwrap();
        assert_eq!((missing.kind, missing.action.unwrap().id.as_str()), (ProblemKind::ToolMissing, "install_tool"));
        assert_eq!(a.state.sandbox_sign_ins.flows.running(), 0);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn what_a_stopped_daemon_left_of_a_sign_in_is_gone_before_the_next_one() {
        let Some((_cluster, a)) = one().await else { return };
        fake_agy(&a);
        let mut changes = a.state.sandbox_sign_ins.flows.subscribe();
        let first = call::<SandboxSignInStart>(&a, json!({ "agent": "antigravity" })).await.unwrap();
        until(&mut changes, SandboxSignInPhase::Waiting).await;
        call::<SandboxSignInCancel>(&a, json!({ "id": first["id"] })).await.unwrap();
        let run = a.root.join("run");
        assert_eq!(std::fs::read_dir(run.join("sandbox-sign-in")).unwrap().count(), 0, "a canceled one leaves nothing");

        for folder in ["sandbox-sign-in/one/home", "sandbox-renewal/two/home"] {
            std::fs::create_dir_all(run.join(folder)).unwrap();
            std::fs::write(run.join(folder).join("login"), RENEWS).unwrap();
        }
        clean_up(&a.state);
        assert_eq!(holds(&a.root, RENEWS), Vec::<String>::new());
    }
}

// ---- what fits which agent ----

#[test]
fn oh_my_pi_runs_in_sandboxes_with_an_api_key_of_its_own() {
    assert!(SANDBOX_AGENTS.contains(&ProviderKind::Omp));
    for agent in SANDBOX_AGENTS {
        assert!(!methods(agent).is_empty(), "{agent:?}");
        assert!(!methods(agent).contains(&SandboxSignInMethod::ApiKey) || !key_variables(agent).is_empty(), "{agent:?}");
        assert!(crate::sandbox::agent_apps::installer(agent).is_some(), "{agent:?}");
    }
    assert_eq!(methods(ProviderKind::Omp), [SandboxSignInMethod::ApiKey]);
    let key = Credential::ApiKey { variable: "OPENROUTER_API_KEY".into(), key: SecretText("sk-or-v1-made-up".into()) };
    assert!(key.fits(ProviderKind::Omp));
    // A service that signs pi or OpenCode in has no sign-in for Oh My Pi.
    for kind in crate::sandbox::services::kinds() {
        assert!(!kind.connect("key").capabilities().service_sign_ins.contains(&ProviderKind::Omp), "{}", kind.name());
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_claude_subscription_goes_to_claude_code_only() {
    let Some((_cluster, a)) = one().await else { return };
    for agent in [ProviderKind::Cursor, ProviderKind::Opencode, ProviderKind::Pi, ProviderKind::Omp] {
        for variable in key_variables(agent) {
            let params = json!({ "agent": agent, "variable": variable, "key": token("subscription") });
            let refused = call::<SandboxSignInSetKey>(&a, params).await.unwrap_err().problem().unwrap();
            assert_eq!(refused.title.as_deref(), Some("Claude subscriptions only work in Claude Code"), "{agent:?} {variable}");
        }
        assert!(!key_variables(agent).iter().any(|variable| variable.contains("OAUTH")), "{agent:?}");
        assert!(!methods(agent).contains(&SandboxSignInMethod::Browser), "{agent:?}");
        assert!(call::<SandboxSignInStart>(&a, json!({ "agent": agent })).await.is_err());
        // One that got into the store some other way isn't used either.
        let credential = Some(Credential::SetupToken { token: SecretText(token("x")), expires_at: None });
        assert!(change(&a.state, agent, |record| record.credential = credential.clone()).is_err());
        write(&store_of(&a), agent, &Record { version: 1, credential, prefer: Default::default() }, &SecretSource::Local).unwrap();
        asks_to_sign_in(&for_box(&a.state, agent, &a_box("any", &[])).await.unwrap_err(), agent);
    }
    // Codex takes neither, and Claude Code itself takes a real API key.
    assert!(call::<SandboxSignInSetKey>(&a, json!({ "agent": "codex", "key": token("subscription") })).await.is_err());
    call::<SandboxSignInSetKey>(&a, json!({ "agent": "claude-code", "key": "sk-ant-api03-made-up" })).await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_normal_claude_login_is_never_lent_to_a_box() {
    let Some((_cluster, a)) = one().await else { return };
    let folder = a.root.join("home/.claude");
    std::fs::create_dir_all(&folder).unwrap();
    let login = json!({ "claudeAiOauth": { "accessToken": token("normal"), "refreshToken": "r", "expiresAt": 32503680000000i64 } });
    std::fs::write(folder.join(".credentials.json"), login.to_string()).unwrap();
    let broker = a.state.orchestrator.login_broker().unwrap();
    assert!(broker.login_for_box(&a.state, ProviderKind::ClaudeCode, "default", false).await.is_err());
    asks_to_sign_in(&for_box(&a.state, ProviderKind::ClaudeCode, &a_box("any", &[])).await.unwrap_err(), ProviderKind::ClaudeCode);
    let refused = call::<SandboxSignInUseAccount>(&a, json!({ "agent": "claude-code", "account": "default" })).await.unwrap_err();
    assert!(refused.problem().unwrap().hint.unwrap().contains("your normal sign-in stays as it is"));
}

// ---- ended, missing, and the service's own sign-in ----

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_ended_or_missing_sign_in_says_what_to_do() {
    let Some((_cluster, a)) = one().await else { return };
    let agent = ProviderKind::ClaudeCode;
    let (with, without) = (a_box("boat", &[agent]), a_box("boat", &[]));
    let missing = for_box(&a.state, agent, &without).await.unwrap_err();
    asks_to_sign_in(&missing, agent);
    assert_eq!(missing.title.as_deref(), Some("Sign in to Claude Code for sandboxes"));

    // One that ended is reported, and doesn't matter where the service has its own.
    keep(&a.state, "old", Utc::now() - chrono::Duration::minutes(1));
    assert_eq!(sign_in(&a, agent).await.status, SandboxSignInStatus::Expired);
    let ended = for_box(&a.state, agent, &without).await.unwrap_err();
    asks_to_sign_in(&ended, agent);
    assert!(!format!("{ended:?}").contains(&token("old")));
    assert_eq!(for_box(&a.state, agent, &with).await.unwrap(), BoxAgentSignIn::Service);

    // The user's choice of Kybern's counts everywhere.
    let chosen = call::<SandboxSignInPrefer>(&a, json!({ "agent": agent, "prefer": "kybern" })).await.unwrap();
    assert_eq!(chosen["prefer"], "kybern");
    asks_to_sign_in(&for_box(&a.state, agent, &with).await.unwrap_err(), agent);
    call::<SandboxSignInPrefer>(&a, json!({ "agent": agent, "prefer": "automatic" })).await.unwrap();
    assert_eq!(for_box(&a.state, agent, &with).await.unwrap(), BoxAgentSignIn::Service);

    // And one the provider refused in the middle of a turn points at the same fix.
    let refused = Problem::new(ProblemKind::SignedOut, "401 Invalid bearer token");
    asks_to_sign_in(&turn_problem(agent, Some(&refused), "401").unwrap(), agent);
    let offline = Problem::new(ProblemKind::Offline, "no route");
    assert!(turn_problem(agent, Some(&offline), "no route").is_none());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_setup_token_made_earlier_can_be_pasted_as_people_copy_it() {
    let Some((_cluster, a)) = one().await else { return };
    let made = token(&"PaStEd_".repeat(12));
    let paste = |text: String| call::<SandboxSignInSetKey>(&a, json!({ "agent": "claude-code", "key": text }));
    let (start, end) = made.split_at(70);
    let pasted = [
        made.clone(),
        format!("  {made}\n"),
        // Wrapped by a terminal, with the margin it was printed with.
        format!("  {start}\r\n  {end}\r\n\r\n  Store this token securely.\n"),
        format!("export CLAUDE_CODE_OAUTH_TOKEN={made}"),
        format!("export CLAUDE_CODE_OAUTH_TOKEN=\"{start}\n{end}\";"),
        format!("$env:CLAUDE_CODE_OAUTH_TOKEN = '{made}'"),
    ];
    for text in pasted {
        call::<SandboxSignInRemove>(&a, json!({ "agent": "claude-code" })).await.unwrap();
        let saved = paste(text.clone()).await.unwrap_or_else(|error| panic!("{text:?}: {error:?}"));
        assert_eq!((&saved["status"], &saved["source"]), (&json!("signed_in"), &json!({ "kind": "setup_token" })), "{text:?}");
        assert!(saved["expires_at"].is_null(), "nobody knows when it ends: {saved}");
        assert!(!saved.to_string().contains(&made));
        let login = BorrowedLogin::Claude { access_token: made.clone(), expires_at_ms: None };
        let given = SandboxAgentLogin::Token { login, expires_at: None };
        assert_eq!(for_box(&a.state, ProviderKind::ClaudeCode, &a_box("any", &[])).await.unwrap(), BoxAgentSignIn::Login { login: given });
    }
    assert_eq!(holds(&a.root, &made), Vec::<String>::new());

    // Half of one, and another agent's box: refused, without saying it again.
    let half = paste(start[..40].into()).await.unwrap_err();
    assert_eq!(half.problem().unwrap().title.as_deref(), Some("That isn't the whole Claude token"));
    let params = json!({ "agent": "pi", "key": format!("export CLAUDE_CODE_OAUTH_TOKEN={made}") });
    let elsewhere = call::<SandboxSignInSetKey>(&a, params).await.unwrap_err();
    assert_eq!(elsewhere.problem().unwrap().title.as_deref(), Some("Claude subscriptions only work in Claude Code"));
    for refused in [half, elsewhere] {
        assert!(!serde_json::to_string(&refused).unwrap().contains(&start[..40]));
    }

    let key = paste("export ANTHROPIC_API_KEY=sk-ant-api03-made-up".into()).await.unwrap();
    assert_eq!(key["source"], json!({ "kind": "api_key", "variable": "ANTHROPIC_API_KEY" }));
}

// ---- Codex ----

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn codex_is_lent_without_what_renews_it_and_only_for_a_thread_in_the_box() {
    let Some((_cluster, a)) = one().await else { return };
    let auth = a.root.join("home/.codex/auth.json");
    asks_to_sign_in(&for_box(&a.state, ProviderKind::Codex, &a_box("any", &[])).await.unwrap_err(), ProviderKind::Codex);
    let (first, login) = codex_login("first", chrono::Duration::days(9));
    std::fs::write(&auth, login.to_string()).unwrap();
    let BoxAgentSignIn::Login { login: given } = for_box(&a.state, ProviderKind::Codex, &a_box("any", &[])).await.unwrap() else {
        panic!()
    };
    assert_eq!(given_codex(given), first);
    assert_eq!(std::fs::read_to_string(&auth).unwrap(), login.to_string(), "the normal login is only read");

    // Codex renewed the login at home; the box asks again and gets the new one.
    let (second, login) = codex_login("second", chrono::Duration::days(9));
    std::fs::write(&auth, login.to_string()).unwrap();
    let there = a_box("any", &[]);
    let placed = Some(ProviderKind::Codex);
    keep(&a.state, "claude", Utc::now() + chrono::Duration::days(9));
    let other = renew_for_box(&a.state, &there, placed, ProviderKind::ClaudeCode).await.unwrap_err();
    assert_eq!(other.kind, ProblemKind::Permission, "the thread that asks doesn't use Claude");
    let left = renew_for_box(&a.state, &there, None, ProviderKind::Codex).await.unwrap_err();
    assert_eq!(left.kind, ProblemKind::Permission, "the last Codex thread left the box");
    let BoxAgentSignIn::Login { login: given } = renew_for_box(&a.state, &there, placed, ProviderKind::Codex).await.unwrap() else {
        panic!()
    };
    assert_eq!(given_codex(given), second);

    // Taking the sign-in away keeps the account and stops the lending.
    call::<SandboxSignInRemove>(&a, json!({ "agent": "codex" })).await.unwrap();
    asks_to_sign_in(&renew_for_box(&a.state, &there, placed, ProviderKind::Codex).await.unwrap_err(), ProviderKind::Codex);
    assert!(auth.exists());
    call::<SandboxSignInUseAccount>(&a, json!({ "agent": "codex" })).await.unwrap();
    assert!(for_box(&a.state, ProviderKind::Codex, &a_box("any", &[])).await.is_ok());
    assert_eq!(holds(&a.root, CODEX_REFRESH), vec![auth.to_string_lossy().into_owned()]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn codex_can_use_another_account_of_this_machine() {
    let Some((_cluster, a)) = one().await else { return };
    let create = AccountsCreateParams { kind: ProviderKind::Codex, name: "Work".into(), directory: None };
    let account = crate::provider_accounts::create(&a.state, create).unwrap().instance;
    let folder = a.state.settings.get().providers[&ProviderKind::Codex].accounts[&account].directory.clone();
    let (work, login) = codex_login("work", chrono::Duration::days(9));
    std::fs::write(Path::new(&folder).join("auth.json"), login.to_string()).unwrap();
    assert!(call::<SandboxSignInUseAccount>(&a, json!({ "agent": "codex", "account": "nobody" })).await.is_err());
    call::<SandboxSignInUseAccount>(&a, json!({ "agent": "codex", "account": account })).await.unwrap();
    let BoxAgentSignIn::Login { login: given } = for_box(&a.state, ProviderKind::Codex, &a_box("any", &[])).await.unwrap() else {
        panic!()
    };
    assert_eq!(given_codex(given), work);
}

#[test]
fn a_box_that_keeps_asking_is_refused_for_a_while() {
    let (renewals, start) = (Renewals::default(), Instant::now());
    let asked = (Uuid::now_v7(), ProviderKind::Codex);
    let at = |minutes: u64| start + Duration::from_secs(60 * minutes);
    for minute in 0..RENEWALS as u64 {
        assert!(renewals.allow(asked, at(minute)));
    }
    assert!(!renewals.allow(asked, at(9)));
    assert!(renewals.allow((Uuid::now_v7(), asked.1), at(9)), "one box can't use up another's");
    assert!(renewals.allow((asked.0, ProviderKind::ClaudeCode), at(9)), "nor one agent another's");
    assert!(renewals.allow(asked, at(10)), "the first one is ten minutes old");
    assert!(!renewals.allow(asked, at(10)));
}

// ---- in the box ----

fn login(marker: &str, expires_at: DateTime<Utc>) -> BoxAgentSignIn {
    let login =
        BorrowedLogin::Codex { access_token: format!("made-up-{marker}"), account_id: "acct-9".into(), plan_type: None, id_token: None };
    BoxAgentSignIn::Login { login: SandboxAgentLogin::Token { login, expires_at: Some(expires_at) } }
}

fn access(login: BorrowedLogin) -> String {
    let BorrowedLogin::Codex { access_token, .. } = login else { panic!() };
    access_token
}

/// A box whose home machine answers with `made-up-1`, `made-up-2` and so on.
fn in_a_box() -> (std::sync::Arc<in_box::BoxLogins>, std::sync::Arc<std::sync::atomic::AtomicUsize>) {
    let asked = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let count = asked.clone();
    let logins = in_box::BoxLogins::new(Box::new(move |_, agent| {
        let next = 1 + count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Box::pin(async move {
            match agent {
                ProviderKind::Codex => Ok(login(&next.to_string(), Utc::now() + chrono::Duration::days(1))),
                agent => Err(RpcError::new(codes::NOT_AVAILABLE, "no").with_problem(&signed_out(agent, "no", None))),
            }
        })
    }));
    (logins, asked)
}

#[tokio::test]
async fn each_agent_process_in_a_shared_box_gets_only_its_own_sign_in() {
    let (logins, asked) = in_a_box();
    let key = SandboxAgentLogin::ApiKey { variable: "OPENROUTER_API_KEY".into(), key: SecretText("made-up-key".into()) };
    logins.give(ProviderKind::Opencode, BoxAgentSignIn::Login { login: key });
    logins.give(ProviderKind::Codex, login("codex", Utc::now() + chrono::Duration::days(1)));
    logins.give(ProviderKind::Pi, BoxAgentSignIn::Service);

    let mut env = std::collections::BTreeMap::from([("ANTHROPIC_API_KEY".to_string(), "the service's own".to_string())]);
    assert_eq!(logins.into_session(ThreadId::now_v7(), ProviderKind::Opencode, &mut env).await.unwrap(), None);
    assert_eq!((env["OPENROUTER_API_KEY"].as_str(), env["ANTHROPIC_API_KEY"].as_str()), ("made-up-key", ""));
    assert!(!format!("{env:?}").contains("made-up-codex"));

    let mut env = Default::default();
    let handle = logins.into_session(ThreadId::now_v7(), ProviderKind::Codex, &mut env).await.unwrap().unwrap();
    assert!(!format!("{env:?}").contains("made-up"), "the driver takes the token by its handle: {env:?}");
    let source = kybern_drivers::login_lend::lookup(&handle).unwrap();
    assert_eq!(access(source.current().await.unwrap()), "made-up-codex");
    kybern_drivers::login_lend::unregister(&handle);

    let mut env = std::collections::BTreeMap::new();
    assert_eq!(logins.into_session(ThreadId::now_v7(), ProviderKind::Pi, &mut env).await.unwrap(), None);
    assert!(env.is_empty(), "the service's own sign-in is left alone");
    assert_eq!(asked.load(std::sync::atomic::Ordering::SeqCst), 0);

    // One it never got is asked for, and the home machine's problem reaches the thread.
    let error = logins.into_session(ThreadId::now_v7(), ProviderKind::Cursor, &mut env).await.unwrap_err();
    asks_to_sign_in(&crate::problem::typed(&error).unwrap(), ProviderKind::Cursor);
}

#[test]
fn a_google_sign_in_fits_only_antigravity_and_no_account_of_this_machine_does() {
    let google = |login: String| Credential::Google { login: SecretText(login), email: None };
    for agent in SANDBOX_AGENTS {
        assert_eq!(google(google_login("1//0", "a@b.example")).fits(agent), agent == ProviderKind::Antigravity, "{agent:?}");
    }
    assert!(!google("{}".into()).fits(ProviderKind::Antigravity));
    assert!(!Credential::Account { key: None, instance: "default".into() }.fits(ProviderKind::Antigravity));
    assert_eq!(super::methods(ProviderKind::Antigravity), [SandboxSignInMethod::Browser, SandboxSignInMethod::ApiKey]);
}

#[tokio::test]
async fn antigravity_in_a_box_uses_the_google_sign_in_or_the_key_and_never_both() {
    use kybern_drivers::antigravity::{API_KEY_ENV, KEY_LOGIN_ENV, account::FILE_STORAGE_ENV, google_login as agy};
    let home = crate::network::testutil::TempDir::new("box-google");
    let google = |renews: &str| BoxAgentSignIn::Login {
        login: SandboxAgentLogin::Google { login: SecretText(google_login(renews, "person@example.com")) },
    };
    let there = || agy::read_from(home.path()).map(|login| login.secrets().remove(0));
    let (logins, _) = in_a_box();
    let start = async || {
        let mut env = std::collections::BTreeMap::from([("HOME".to_string(), home.path().to_string_lossy().into_owned())]);
        assert_eq!(logins.into_session(ThreadId::now_v7(), ProviderKind::Antigravity, &mut env).await.unwrap(), None);
        env
    };

    logins.give(ProviderKind::Antigravity, google("1//0one"));
    let env = start().await;
    assert_eq!((env[FILE_STORAGE_ENV].as_str(), env[API_KEY_ENV].as_str()), ("1", ""));
    assert!(!kybern_drivers::antigravity::key_login(&env) && !format!("{env:?}").contains("1//0one"));
    assert_eq!(there().as_deref(), Some("1//0one"));

    // What agy renewed it to stays for the next session, until home says something else.
    agy::put_into(home.path(), &GoogleLogin::parse(&google_login("1//0its-own", "person@example.com")).unwrap()).unwrap();
    start().await;
    assert_eq!(there().as_deref(), Some("1//0its-own"));
    logins.give(ProviderKind::Antigravity, google("1//0two"));
    start().await;
    assert_eq!(there().as_deref(), Some("1//0two"));

    let key = SandboxAgentLogin::ApiKey { variable: API_KEY_ENV.into(), key: SecretText("made-up-key".into()) };
    logins.give(ProviderKind::Antigravity, BoxAgentSignIn::Login { login: key });
    let env = start().await;
    assert_eq!((env[API_KEY_ENV].as_str(), env[KEY_LOGIN_ENV].as_str()), ("made-up-key", "1"));
    assert!(kybern_drivers::antigravity::key_login(&env) && !env.contains_key(FILE_STORAGE_ENV));
    assert!(!logins.has_google());
}

/// Codex reads no variable: the driver signs it in, and what Codex runs must not find the key.
#[tokio::test]
async fn codex_gets_an_api_key_through_its_driver_and_opencode_its_own_services() {
    use kybern_drivers::codex::KEY_LOGIN_ENV;
    let (logins, _) = in_a_box();
    let key = |variable: &str| BoxAgentSignIn::Login {
        login: SandboxAgentLogin::ApiKey { variable: variable.into(), key: SecretText("made-up-key".into()) },
    };
    logins.give(ProviderKind::Codex, key("OPENAI_API_KEY"));
    let mut env = Default::default();
    assert_eq!(logins.into_session(ThreadId::now_v7(), ProviderKind::Codex, &mut env).await.unwrap(), None);
    assert_eq!((env[KEY_LOGIN_ENV].as_str(), env["OPENAI_API_KEY"].as_str()), ("made-up-key", ""));

    logins.give(ProviderKind::Opencode, key("OPENCODE_API_KEY"));
    let mut env = Default::default();
    assert_eq!(logins.into_session(ThreadId::now_v7(), ProviderKind::Opencode, &mut env).await.unwrap(), None);
    assert_eq!((env["OPENCODE_API_KEY"].as_str(), env["OPENAI_API_KEY"].as_str()), ("made-up-key", ""));
}

#[tokio::test]
async fn threads_that_share_a_refused_login_ask_for_a_new_one_once() {
    use kybern_drivers::login_lend::{RenewReason, lookup, unregister};
    let (logins, asked) = in_a_box();
    let asked = || asked.load(std::sync::atomic::Ordering::SeqCst);
    // The box daemon started anew, so it has nothing.
    let first = logins.into_session(ThreadId::now_v7(), ProviderKind::Codex, &mut Default::default()).await.unwrap().unwrap();
    let second = logins.into_session(ThreadId::now_v7(), ProviderKind::Codex, &mut Default::default()).await.unwrap().unwrap();
    assert_eq!(asked(), 1);
    let sources = [lookup(&first).unwrap(), lookup(&second).unwrap()];
    for source in &sources {
        assert_eq!(access(source.current().await.unwrap()), "made-up-1");
    }
    for source in &sources {
        assert_eq!(access(source.renew(RenewReason::Unauthorized).await.unwrap()), "made-up-2");
    }
    assert_eq!(asked(), 2);
    assert_eq!(access(sources[0].renew(RenewReason::Unauthorized).await.unwrap()), "made-up-3", "that one was refused too");

    // About to end: a session doesn't start on it.
    logins.give(ProviderKind::Codex, login("old", Utc::now() + chrono::Duration::minutes(1)));
    unregister(&logins.into_session(ThreadId::now_v7(), ProviderKind::Codex, &mut Default::default()).await.unwrap().unwrap());
    assert_eq!(access(sources[0].current().await.unwrap()), "made-up-4");

    // The last thread that used it left.
    assert!(logins.give(ProviderKind::Codex, BoxAgentSignIn::Gone));
    assert!(sources[0].current().await.is_err());
    [first, second].iter().for_each(|handle| unregister(handle));
}

#[test]
fn a_sign_in_an_agent_prints_is_left_out_of_the_conversation() {
    let (logins, _) = in_a_box();
    let said = |text: &str| EventPayload::ProviderNotice {
        level: NoticeLevel::Info,
        text: "env".into(),
        data: Some(json!({ "output": [text] })),
        problem: None,
    };
    let printed = "PATH=/bin CODEX=made-up-codex HOME=/";
    let shown = |logins: &in_box::BoxLogins, text: &str| serde_json::to_string(&logins.without_secrets(said(text))).unwrap();
    assert!(shown(&logins, printed).contains("made-up-codex"), "nothing to hide yet");
    logins.give(ProviderKind::Codex, login("codex", Utc::now()));
    logins.give(ProviderKind::Codex, login("newer", Utc::now()));
    for text in [printed, "made-up-newer"] {
        let shown = shown(&logins, text);
        assert!(!shown.contains("made-up-") && shown.contains("sign-in removed by Kybern"), "{shown}");
    }
    assert!(shown(&logins, printed).contains("PATH=/bin"));

    // Google's access token is a new one each hour, which nobody told Kybern.
    let google = "cat: 1//0MaDe-Up_MaDe-Up-1234 and ya29.a0MaDe-Up_MaDe-Up-later, done";
    assert!(shown(&logins, google).contains("ya29."), "no such sign-in here");
    let login = SandboxAgentLogin::Google { login: SecretText(google_login("1//0MaDe-Up_MaDe-Up-1234", "a@b.example")) };
    logins.give(ProviderKind::Antigravity, BoxAgentSignIn::Login { login });
    let shown = shown(&logins, google);
    assert!(!shown.contains("MaDe-Up") && shown.contains(", done"), "{shown}");
}

// ---- API keys ----

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_key_is_checked_kept_and_given_without_showing_it() {
    use axum::http::{HeaderMap, StatusCode};
    let Some((_cluster, a)) = one().await else { return };
    let answer = |headers: HeaderMap| async move {
        let sent = |name: &str| headers.get(name).and_then(|value| value.to_str().ok()).unwrap_or_default().to_string();
        if [sent("authorization"), sent("x-api-key"), sent("x-goog-api-key")].iter().any(|key| key.ends_with("made-up-good")) {
            StatusCode::OK
        } else {
            StatusCode::UNAUTHORIZED
        }
    };
    let app = axum::Router::new().fallback(answer);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    *lock(&a.state.sandbox_sign_ins.keys.instead) = Some(format!("http://{}", listener.local_addr().unwrap()));
    tokio::spawn(async move { axum::serve(listener, app).await });

    let refused = call::<SandboxSignInSetKey>(&a, json!({ "agent": "cursor", "key": "made-up-bad" })).await.unwrap_err();
    assert_eq!(refused.problem().unwrap().title.as_deref(), Some("That key was refused"));
    assert!(!serde_json::to_string(&refused).unwrap().contains("made-up-bad"));
    assert_eq!(sign_in(&a, ProviderKind::Cursor).await.status, SandboxSignInStatus::SignedOut);

    let refused = call::<SandboxSignInSetKey>(&a, json!({ "agent": "antigravity", "key": "made-up-bad" })).await.unwrap_err();
    assert_eq!(refused.problem().unwrap().title.as_deref(), Some("That key was refused"), "Google's header is checked too");
    for (agent, variable) in [
        ("cursor", "CURSOR_API_KEY"),
        ("opencode", "OPENROUTER_API_KEY"),
        ("opencode", "OPENCODE_API_KEY"),
        ("pi", "ANTHROPIC_API_KEY"),
        ("antigravity", "GEMINI_API_KEY"),
        ("codex", "OPENAI_API_KEY"),
    ] {
        let params = json!({ "agent": agent, "variable": variable, "key": " made-up-good\n" });
        let saved = call::<SandboxSignInSetKey>(&a, params).await.unwrap();
        assert_eq!(saved["source"], json!({ "kind": "api_key", "variable": variable }));
        assert!(!saved.to_string().contains("made-up-good"));
        let kind: ProviderKind = serde_json::from_value(json!(agent)).unwrap();
        let key = SecretText("made-up-good".into());
        assert_eq!(
            for_box(&a.state, kind, &a_box("any", &[])).await.unwrap(),
            BoxAgentSignIn::Login { login: SandboxAgentLogin::ApiKey { variable: variable.into(), key } }
        );
    }
    assert_eq!(holds(&a.root, "made-up-good"), Vec::<String>::new());

    // A provider that can't be reached has no say, and a call that can't be read doesn't repeat what was in it.
    *lock(&a.state.sandbox_sign_ins.keys.instead) = None;
    assert!(call::<SandboxSignInSetKey>(&a, json!({ "agent": "cursor", "key": "made-up-offline" })).await.is_ok());
    let odd = call::<SandboxSignInSetKey>(&a, json!({ "agent": "made-up-secret", "key": ["made-up-secret"] })).await.unwrap_err();
    assert!(!serde_json::to_string(&odd).unwrap().contains("made-up-secret"));
}

// ---- the user's other machines ----

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_users_machines_share_the_sign_ins_and_the_newest_change_wins() {
    let Some(cluster) = Cluster::new(&[NodeSpec::owner("a"), NodeSpec::owner("b")]) else { return };
    let (a, b) = (node(&cluster, "a").await, node(&cluster, "b").await);
    // Before the machines know each other, so this is what a machine that joins late gets.
    keep(&a.state, "one", Utc::now() + chrono::Duration::days(30));
    cluster.form(&a, &[&b], JoinVia::Auto).await;
    eventually("linked", WAIT, || linked(&a, &b)).await;
    let has = |node: &Node, marker: Option<&str>| {
        let here = read(&store_of(node), ProviderKind::ClaudeCode).unwrap().credential;
        match (here, marker) {
            (Some(Credential::SetupToken { token: here, .. }), Some(marker)) => here.0 == token(marker),
            (here, marker) => here.is_none() && marker.is_none(),
        }
    };
    eventually("b has it", WAIT, || has(&b, Some("one"))).await;
    keep(&b.state, "two", Utc::now() + chrono::Duration::days(30));
    eventually("a has b's newer one", WAIT, || has(&a, Some("two"))).await;
    call::<SandboxSignInRemove>(&a, json!({ "agent": "claude-code" })).await.unwrap();
    eventually("the removal reaches b", WAIT, || has(&b, None)).await;
    for node in [&a, &b] {
        assert_eq!(holds(&node.root, &token("")), Vec::<String>::new(), "sealed on both");
    }
}

/// An older Kybern doesn't know a Google sign-in. It keeps what it has, goes on, and catches up after its update.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_older_machine_is_not_sent_a_google_sign_in() {
    let Some(cluster) = Cluster::new(&[NodeSpec::owner("a"), NodeSpec::owner("b"), NodeSpec::owner("c")]) else { return };
    let (a, b, c) = (node(&cluster, "a").await, node(&cluster, "b").await, node(&cluster, "c").await);
    b.state.network.withhold_feature(features::SANDBOX_GOOGLE_SIGN_IN_V1);
    cluster.form(&a, &[&b, &c], JoinVia::Auto).await;
    eventually("linked", WAIT, || linked(&a, &b) && linked(&a, &c)).await;
    let key = |node: &Node| match read(&store_of(node), ProviderKind::Antigravity).unwrap().credential {
        Some(Credential::ApiKey { key, .. }) => Some(key.0),
        _ => None,
    };
    call::<SandboxSignInSetKey>(&a, json!({ "agent": "antigravity", "key": "made-up-key" })).await.unwrap();
    eventually("both have the key", WAIT, || key(&b).is_some() && key(&c).is_some()).await;

    keep_google(&a.state, "1//0shared");
    keep(&a.state, "after", Utc::now() + chrono::Duration::days(30));
    eventually("the current one has it", WAIT, || kept_google(&c.state).as_deref() == Some("1//0shared")).await;
    let claude = |node: &Node| read(&store_of(node), ProviderKind::ClaudeCode).unwrap().credential.is_some();
    eventually("the older one has what was kept after it", WAIT, || claude(&b)).await;
    assert_eq!(key(&b).as_deref(), Some("made-up-key"));
    for node in [&a, &b, &c] {
        assert_eq!(holds(&node.root, "1//0shared"), Vec::<String>::new());
    }
}

fn store_of(node: &Node) -> SecretStore {
    crate::secret_store::store_of(&node.state).unwrap()
}

// ---- the user's GitHub login ----

#[cfg(unix)]
mod github_login {
    use super::*;
    use kybern_protocol::process::write_executable;

    const TOKEN: &str = "made-up-gh-login-token";
    const PASTED: &str = "made-up-pasted-github-token";

    /// `gh auth token` that knows one host.
    fn fake_gh(node: &Node, host: &str) {
        let path = node.root.parent().unwrap().join("fake-gh");
        let script = format!(
            "#!/bin/sh\n[ \"$1 $2 $3 $4\" = \"auth token --hostname {host}\" ] && echo {TOKEN} && exit 0\necho 'no oauth token found' >&2\nexit 1\n"
        );
        write_executable(&path, &script).unwrap();
        *lock(&node.state.sandbox_sign_ins.github.program) = Some(path.to_string_lossy().into_owned());
    }

    async fn project(node: &Node, origin: &str) -> ProjectId {
        let folder = node.root.join(format!("project-{}", Uuid::now_v7()));
        std::fs::create_dir_all(&folder).unwrap();
        let repo = kybern_git::Repo::new(&folder);
        for args in [["init", "-q", "."].as_slice(), &["config", "user.name", "A Person"], &["config", "user.email", "person@example.com"]]
        {
            repo.output(args).await.unwrap();
        }
        repo.output(&["remote", "add", "origin", origin]).await.unwrap();
        node.state.orchestrator.add_project(folder.to_string_lossy().into_owned(), None, None).unwrap().id
    }

    async fn gets(node: &Node, project: ProjectId) -> Option<(String, String)> {
        github::for_box(&node.state, project).await.0.github.map(|github| (github.host, github.token.0))
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_box_gets_the_login_for_its_projects_host_while_the_switch_is_on() {
        let Some((_cluster, a)) = one().await else { return };
        fake_gh(&a, "github.com");
        let ours = project(&a, "git@github.com:someone/thing.git").await;
        let elsewhere = project(&a, "https://gitlab.example.com/someone/thing.git").await;
        let login = Some(("github.com".to_string(), TOKEN.to_string()));
        assert_eq!(gets(&a, ours).await, login, "on by itself, because there is a login");
        let (git, problem) = github::for_box(&a.state, elsewhere).await;
        assert_eq!((git.github, problem), (None, None));
        assert_eq!((git.author_name.as_deref(), git.author_email.as_deref()), (Some("A Person"), Some("person@example.com")));

        // One switch for all, and one per project that wins.
        call::<SandboxGithubSet>(&a, json!({ "enabled": false })).await.unwrap();
        assert_eq!(gets(&a, ours).await, None);
        let view = call::<SandboxGithubSet>(&a, json!({ "project_id": ours, "enabled": true })).await.unwrap();
        assert_eq!(view, json!({ "enabled": true, "setting": false, "project_setting": true, "host": "github.com", "source": "gh" }));
        assert_eq!(gets(&a, ours).await, login);
        call::<SandboxGithubSet>(&a, json!({ "project_id": ours })).await.unwrap();
        assert_eq!(gets(&a, ours).await, None);
        call::<SandboxGithubSet>(&a, json!({})).await.unwrap();

        // A pasted token is used first, sealed, and gone when it is removed. The CLI's own login is stored nowhere.
        let pasted = call::<SandboxGithubSetToken>(&a, json!({ "token": PASTED })).await.unwrap();
        assert_eq!(pasted["source"], "token");
        assert_eq!(gets(&a, ours).await.unwrap().1, PASTED);
        assert!(!pasted.to_string().contains(PASTED));
        call::<SandboxGithubRemoveToken>(&a, json!({})).await.unwrap();
        assert_eq!(gets(&a, ours).await, login);
        for token in [PASTED, TOKEN] {
            assert_eq!(holds(&a.root, token), Vec::<String>::new());
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_missing_or_refused_login_says_what_to_do_and_a_box_starts_without_it() {
        let Some((_cluster, a)) = one().await else { return };
        let ours = project(&a, "https://github.com/someone/thing").await;
        let view = |view: Value| serde_json::from_value::<SandboxGithub>(view).unwrap();
        let no_gh = view(call::<SandboxGithubGet>(&a, json!({})).await.unwrap());
        assert!(!no_gh.enabled);
        assert_eq!(no_gh.problem.unwrap().action.unwrap().id, "install_tool");
        fake_gh(&a, "somewhere.else");
        let signed_out = view(call::<SandboxGithubGet>(&a, json!({ "project_id": ours })).await.unwrap()).problem.unwrap();
        assert_eq!((signed_out.kind, signed_out.action.unwrap().id.as_str()), (ProblemKind::SignedOut, "sign_in"));

        // Somebody who never touched the switch isn't told; one who turned it on is.
        let (git, problem) = github::for_box(&a.state, ours).await;
        assert!(git.github.is_none() && problem.is_none() && git.author_name.is_some());
        call::<SandboxGithubSet>(&a, json!({ "enabled": true })).await.unwrap();
        let (git, problem) = github::for_box(&a.state, ours).await;
        assert!(git.github.is_none() && problem.is_some());

        // GitHub no longer takes it.
        fake_gh(&a, "github.com");
        let app = axum::Router::new().fallback(|| async { axum::http::StatusCode::UNAUTHORIZED });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        *lock(&a.state.sandbox_sign_ins.keys.instead) = Some(format!("http://{}", listener.local_addr().unwrap()));
        tokio::spawn(async move { axum::serve(listener, app).await });
        let refused = view(call::<SandboxGithubGet>(&a, json!({ "check": true })).await.unwrap()).problem.unwrap();
        assert_eq!(refused.title.as_deref(), Some("GitHub refused the login for sandboxes"));
        let refused = call::<SandboxGithubSetToken>(&a, json!({ "token": PASTED })).await.unwrap_err();
        assert!(!serde_json::to_string(&refused).unwrap().contains(PASTED));
    }

    /// What git itself makes of the environment, with a home of its own and no helper of this computer.
    fn git(env: &std::collections::BTreeMap<String, String>, home: &Path, args: &[&str], input: &str) -> std::process::Output {
        use std::io::Write;
        let mut child = std::process::Command::new("git")
            .args(args)
            .current_dir(home)
            .env_remove("GIT_ASKPASS")
            .env_remove("SSH_ASKPASS")
            .envs([("GIT_CONFIG_NOSYSTEM", "1"), ("GIT_CONFIG_GLOBAL", "/dev/null"), ("GIT_TERMINAL_PROMPT", "0")])
            .env("HOME", home)
            .envs(env)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        child.stdin.take().unwrap().write_all(input.as_bytes()).unwrap();
        child.wait_with_output().unwrap()
    }

    #[test]
    fn git_in_a_box_uses_the_login_for_its_own_host_only() {
        let home = crate::network::testutil::TempDir::new("box-git");
        let (logins, _) = in_a_box();
        let github = Some(BoxGithubLogin { host: "github.com".into(), token: SecretText(TOKEN.into()) });
        let sent = BoxGitParams {
            author_name: Some("A Person".into()),
            author_email: Some("person@example.com".into()),
            github,
            ..Default::default()
        };
        assert!(logins.give_git(sent.clone()));
        assert!(!logins.give_git(sent));
        // Settings the agent's environment already has stay.
        let mut env = std::collections::BTreeMap::from(
            [("GIT_CONFIG_COUNT", "1"), ("GIT_CONFIG_KEY_0", "pull.ff"), ("GIT_CONFIG_VALUE_0", "only")]
                .map(|(k, v)| (k.to_string(), v.to_string())),
        );
        logins.add_git(&mut env);
        let with_token: Vec<_> = env.iter().filter(|(_, value)| value.contains(TOKEN)).map(|(key, _)| key.as_str()).collect();
        assert_eq!(with_token, ["GH_TOKEN"], "nowhere else, so not in a git setting either");

        let ask = |host: &str| git(&env, home.path(), &["credential", "fill"], &format!("protocol=https\nhost={host}\n\n"));
        let ours = String::from_utf8(ask("github.com").stdout).unwrap();
        assert!(ours.contains("username=x-access-token") && ours.contains(&format!("password={TOKEN}")), "{ours}");
        for other in ["gitlab.example.com", "github.com.example.com"] {
            let other = ask(other);
            assert!(!other.status.success() && !String::from_utf8_lossy(&other.stdout).contains(TOKEN));
        }
        let text = |args: &[&str]| String::from_utf8(git(&env, home.path(), args, "").stdout).unwrap().trim().to_string();
        assert_eq!(text(&["ls-remote", "--get-url", "git@github.com:someone/thing.git"]), "https://github.com/someone/thing.git");
        assert_eq!((text(&["config", "user.email"]), text(&["config", "pull.ff"])), ("person@example.com".into(), "only".into()));
        assert_eq!(std::fs::read_dir(home.path()).unwrap().count(), 0, "git wrote nothing");

        let printed =
            EventPayload::ProviderNotice { level: NoticeLevel::Info, text: format!("GH_TOKEN={TOKEN}"), data: None, problem: None };
        assert!(!serde_json::to_string(&logins.without_secrets(printed)).unwrap().contains(TOKEN));

        // Turned off at home: what starts from now on has none.
        assert!(logins.give_git(BoxGitParams::default()));
        let mut env = Default::default();
        logins.add_git(&mut env);
        assert!(env.is_empty());
    }
}
