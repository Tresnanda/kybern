//! Several accounts on one server (design `mcp-gateway` §10, D10), end to end on one daemon: a fake issuer signs two
//! people in, a sign-in saved before accounts becomes the first account, and each thread's choice sends that
//! account's token to the server. The upstream records what it was sent; every wait is on a condition.
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};

use axum::Router;
use axum::extract::{Form, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::routing::{any, get, post};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use kybern_protocol::{McpProcessMode, McpSelection, McpServer, McpSignInParams, McpTransport};
use serde_json::{Value, json};
use uuid::Uuid;

use super::harness::{Cluster, Node, NodeSpec};
use crate::mcp_gateway::Binding;
use crate::mcp_gateway::peers::peer_inputs;
use crate::mcp_gateway::resolve::{Scope, resolve_with_peers};

const ANA: &str = "ana@example.test";
const BO: &str = "bo@example.test";

#[derive(Default)]
struct Issuer {
    base: String,
    registered: Mutex<u32>,
    /// The `Authorization` header of each MCP request.
    seen: Mutex<Vec<String>>,
}

/// One origin that is both the MCP server and its authorization server. A code `as-<email>` signs that person in;
/// their token is `tok-<email>`, named again by the user info.
async fn fake_issuer() -> Arc<Issuer> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let issuer = Arc::new(Issuer { base, ..Default::default() });
    let app = Router::new()
        .route(
            "/.well-known/oauth-protected-resource/mcp",
            get(|State(issuer): State<Arc<Issuer>>| async move {
                axum::Json(json!({"resource": format!("{}/mcp", issuer.base), "authorization_servers": [issuer.base]}))
            }),
        )
        .route(
            "/.well-known/oauth-authorization-server",
            get(|State(issuer): State<Arc<Issuer>>| async move {
                axum::Json(json!({
                    "issuer": issuer.base,
                    "authorization_endpoint": format!("{}/authorize", issuer.base),
                    "token_endpoint": format!("{}/token", issuer.base),
                    "registration_endpoint": format!("{}/register", issuer.base),
                    "userinfo_endpoint": format!("{}/userinfo", issuer.base),
                    "token_endpoint_auth_methods_supported": ["none"],
                }))
            }),
        )
        .route(
            "/register",
            post(|State(issuer): State<Arc<Issuer>>| async move {
                *issuer.registered.lock().unwrap() += 1;
                axum::Json(json!({"client_id": "kybern-client"}))
            }),
        )
        .route(
            "/token",
            post(|Form(form): Form<HashMap<String, String>>| async move {
                let email = form.get("code").and_then(|code| code.strip_prefix("as-")).unwrap_or("nobody").to_string();
                let claims = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&json!({"email": email})).unwrap());
                // Ana's sign-in predates labels: no ID token, so her label comes from the user info.
                let id_token = (email != ANA).then(|| format!("e30.{claims}.sig"));
                axum::Json(json!({"access_token": format!("tok-{email}"), "token_type": "Bearer", "id_token": id_token}))
            }),
        )
        .route(
            "/userinfo",
            get(|headers: HeaderMap| async move {
                let token = headers.get("authorization").and_then(|value| value.to_str().ok()).unwrap_or_default();
                axum::Json(json!({"email": token.trim_start_matches("Bearer tok-")}))
            }),
        )
        .route(
            "/mcp",
            any(|State(issuer): State<Arc<Issuer>>, headers: HeaderMap, body: axum::body::Bytes| async move {
                let Some(authorization) = headers.get("authorization").and_then(|value| value.to_str().ok()) else {
                    return StatusCode::UNAUTHORIZED.into_response();
                };
                issuer.seen.lock().unwrap().push(authorization.to_string());
                let message: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
                axum::Json(json!({"jsonrpc": "2.0", "id": message["id"], "result": {"as": authorization}})).into_response()
            }),
        )
        .with_state(issuer.clone());
    tokio::spawn(async move { axum::serve(listener, app).await });
    issuer
}

/// Approve on the page as the browser would, as `email`: the address the browser ends on.
fn approved(page: &str, email: &str) -> String {
    let page = reqwest::Url::parse(page).unwrap();
    let query: HashMap<String, String> = page.query_pairs().into_owned().collect();
    format!("{}?code=as-{email}&state={}", query["redirect_uri"], query["state"])
}

async fn sign_in(node: &Node, add_account: bool, email: &str) -> String {
    let params = McpSignInParams { name: "tracker".into(), callback: None, account: None, add_account };
    let started = crate::mcp_gateway::rpc::sign_in(&node.state, params).await.unwrap();
    let callback = approved(&started.authorization_url.unwrap(), email);
    let params = McpSignInParams { name: "tracker".into(), callback: Some(callback), account: None, add_account: false };
    crate::mcp_gateway::rpc::sign_in(&node.state, params).await.unwrap().account.unwrap()
}

fn choose(node: &Node, thread: &str, choice: McpSelection) {
    node.state
        .settings
        .update(|settings| {
            let mut next = settings.clone();
            next.mcp_gateway.threads.entry(thread.into()).or_default().insert("tracker".into(), choice);
            Some((next, ()))
        })
        .unwrap();
}

async fn relay_on(node: &Node) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    node.state.native_tools.set_endpoint(addr);
    let app = Router::new().merge(crate::mcp_gateway::relay::routes()).with_state(node.state.clone());
    tokio::spawn(async move { axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>()).await });
    format!("http://{addr}")
}

/// A session of `thread` as a session start binds it: its token and route names.
fn start_session(node: &Node, thread: Uuid) -> (String, Vec<String>) {
    let session = Uuid::new_v4();
    let bridge = node.state.native_tools.register(thread, session, vec![], kybern_drivers::NativeToolRestrictions::default()).unwrap();
    let token = bridge.authorization.unwrap();
    let runtime = node.state.native_tools.mcp();
    let key = thread.to_string();
    let scope = Scope { project_id: Some("p"), thread_id: Some(&key), coordinator: false };
    let settings = node.state.settings.get();
    let resolution = resolve_with_peers(
        &settings.mcp_gateway,
        &scope,
        &peer_inputs(&runtime),
        &crate::mcp_gateway::env_lookup,
        &crate::mcp_gateway::secret_lookup,
    );
    let routes = resolution.servers.iter().map(|server| server.route.clone()).collect();
    runtime.bind(Binding {
        thread_id: thread,
        thread_key: key,
        session,
        project_id: Some("p".into()),
        coordinator: false,
        root: std::env::temp_dir(),
        routes: resolution.servers.iter().map(|server| (server.route.clone(), server.clone())).collect(),
        revoked: tokio_util::sync::CancellationToken::new(),
        upstream_sessions: Mutex::default(),
        flattened: Mutex::default(),
        token: token.clone(),
        peer: None,
    });
    (token, routes)
}

/// A call through the relay: what the server says it was sent, or the relay's status.
async fn call(base: &str, token: &str, route: &str) -> Result<String, u16> {
    let response = reqwest::Client::builder()
        .no_proxy()
        .build()
        .unwrap()
        .post(format!("{base}/mcp/up/{route}"))
        .bearer_auth(token)
        .header("accept", "application/json, text/event-stream")
        .json(&json!({"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}}))
        .send()
        .await
        .unwrap();
    let status = response.status().as_u16();
    let body: Value = response.json().await.unwrap_or(Value::Null);
    body["result"]["as"].as_str().map(str::to_string).ok_or(status)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn each_thread_sends_the_token_of_the_account_it_picked() {
    let Some(cluster) = Cluster::new(&[NodeSpec::owner("a")]) else { return };
    let a = cluster.start("a", true).await;
    let issuer = fake_issuer().await;
    a.state
        .settings
        .update(|settings| {
            let mut next = settings.clone();
            next.mcp_gateway.enabled = true;
            next.mcp_gateway.coordinator_folded = true;
            next.mcp_gateway.servers.insert(
                "tracker".into(),
                McpServer {
                    transport: McpTransport::Http { url: format!("{}/mcp", issuer.base), headers: vec![] },
                    enabled: true,
                    share_with_machines: true,
                    in_sandboxes: None,
                    process: McpProcessMode::Shared,
                    oauth: None,
                    default_account: None,
                    accounts: vec![],
                },
            );
            Some((next, ()))
        })
        .unwrap();
    let server = || a.state.settings.get().mcp_gateway.servers["tracker"].clone();

    // Ana signed in before accounts: her grant sits where a server without accounts kept it, and nothing is listed.
    let target = crate::mcp_gateway::signin::oauth_target(&a.state, "tracker").unwrap();
    assert_eq!(target.account, None);
    let oauth = &a.state.native_tools.mcp().oauth;
    let started = oauth.start(&target, "http://127.0.0.1:45711/callback").await.unwrap();
    oauth.complete(&target, &approved(&started.authorization_url, ANA)).await.unwrap();
    assert!(server().accounts.is_empty());

    // Starting up lists it as the first account, named by the issuer's user info.
    crate::mcp_gateway::accounts::adopt_first(&a.state, "tracker").await;
    let first = server().accounts;
    assert_eq!((first.len(), first[0].id.as_str(), first[0].label.as_str()), (1, "a1", ANA));

    // Add account: the same sign-in, as Bo, labelled from his ID token, with the client registered for Ana.
    assert_eq!(sign_in(&a, true, BO).await, "a2");
    let accounts: Vec<(String, String)> = server().accounts.into_iter().map(|account| (account.id, account.label)).collect();
    assert_eq!(accounts, vec![("a1".into(), ANA.into()), ("a2".into(), BO.into())]);
    assert_eq!(*issuer.registered.lock().unwrap(), 1, "every account signs in with one registered client");
    // Signing in as Bo again keeps his one account.
    assert_eq!(sign_in(&a, true, BO).await, "a2");
    assert_eq!(server().accounts.len(), 2);

    let base = relay_on(&a).await;
    let (plain, picked, both) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
    choose(&a, &picked.to_string(), McpSelection { account: Some("a2".into()), ..Default::default() });
    choose(&a, &both.to_string(), McpSelection { use_both: true, ..Default::default() });

    // Agents see one name; the thread's choice decides whose token reaches the server.
    let (token, routes) = start_session(&a, plain);
    assert_eq!(routes, ["tracker"]);
    assert_eq!(call(&base, &token, "tracker").await, Ok(format!("Bearer tok-{ANA}")));
    let (token, routes) = start_session(&a, picked);
    assert_eq!(routes, ["tracker"]);
    assert_eq!(call(&base, &token, "tracker").await, Ok(format!("Bearer tok-{BO}")));
    // Use both: each account under its own name.
    let (both_token, routes) = start_session(&a, both);
    assert_eq!(routes, ["tracker", "tracker-bo-example-test"]);
    assert_eq!(call(&base, &both_token, "tracker").await, Ok(format!("Bearer tok-{ANA}")));
    assert_eq!(call(&base, &both_token, "tracker-bo-example-test").await, Ok(format!("Bearer tok-{BO}")));
    // A new default changes what threads without a choice get.
    crate::mcp_gateway::accounts::update(&a.state, "tracker", "a2", None, true).unwrap();
    let (token, _) = start_session(&a, Uuid::new_v4());
    assert_eq!(call(&base, &token, "tracker").await, Ok(format!("Bearer tok-{BO}")));

    // Removing Bo forgets his sign-in, ends his routes and hands the thread that picked him back to the default.
    let removed = kybern_protocol::McpAccountRemoveParams { name: "tracker".into(), account: "a2".into() };
    crate::mcp_gateway::rpc::accounts_remove(&a.state, removed).await.unwrap();
    assert_eq!(server().accounts.len(), 1);
    assert_eq!(server().default_account, None);
    assert!(!a.state.settings.get().mcp_gateway.threads.contains_key(&picked.to_string()), "the choice of Bo is gone");
    assert!(call(&base, &both_token, "tracker-bo-example-test").await.is_err(), "his route ended");
    let (token, _) = start_session(&a, picked);
    assert_eq!(call(&base, &token, "tracker").await, Ok(format!("Bearer tok-{ANA}")));
    assert!(issuer.seen.lock().unwrap().iter().all(|seen| seen.starts_with("Bearer tok-")));
}
