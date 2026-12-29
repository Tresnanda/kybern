//! MCP servers on other machines (design `mcp-gateway` §9), between two daemons on a fake tailnet: machine `a`
//! hosts an HTTP server with a secret header and a stdio server with a secret env value; an agent session on `b`
//! calls them through `b`'s relay, and they run on `a`. Every wait is on a condition, never a fixed delay.
//! Unix only: the stdio server is a shell script, and the harness needs loopback aliases.
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};

use axum::Router;
use axum::body::{Body, Bytes};
use axum::http::{HeaderMap, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::any;
use futures::StreamExt;
use kybern_protocol::{JoinVia, McpGatewaySettings, McpProcessMode, McpSelection, McpServer, McpTransport, McpVariable};
use serde_json::{Value, json};
use uuid::Uuid;

use super::harness::{Cluster, Node, NodeSpec, WAIT, eventually, linked};
use crate::mcp_gateway::Binding;
use crate::mcp_gateway::peers::peer_inputs;
use crate::mcp_gateway::resolve::{Resolution, Scope, remote_route_name, resolve_with_peers};

const HEADER_SECRET: &str = "sk-HEADER-SECRET-a1b2";
const ENV_SECRET: &str = "sk-ENV-SECRET-c3d4";

/// A Streamable HTTP MCP server that answers every request with its own label and records what it was sent.
struct Upstream {
    url: String,
    seen: Arc<Mutex<Vec<(Method, HeaderMap)>>>,
}

async fn upstream(label: &'static str) -> Upstream {
    let seen: Arc<Mutex<Vec<(Method, HeaderMap)>>> = Arc::default();
    let record = seen.clone();
    let app = Router::new().route(
        "/mcp",
        any(move |method: Method, headers: HeaderMap, body: Bytes| {
            let record = record.clone();
            async move {
                record.lock().unwrap().push((method.clone(), headers));
                if method == Method::GET {
                    // An event stream: one event, then open until someone ends it.
                    let first = futures::stream::once(async move {
                        Ok::<_, std::io::Error>(Bytes::from(format!("data: {{\"hello\":\"{label}\"}}\n\n")))
                    });
                    let stream = first.chain(futures::stream::pending());
                    return Response::builder().header("content-type", "text/event-stream").body(Body::from_stream(stream)).unwrap();
                }
                let message: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
                match message.get("id") {
                    Some(id) => axum::Json(json!({ "jsonrpc": "2.0", "id": id, "result": { "from": label } })).into_response(),
                    None => StatusCode::ACCEPTED.into_response(),
                }
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/mcp", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await });
    Upstream { url, seen }
}

/// A stdio MCP server: answers each request with its id, and never prints its environment.
const STDIO_SERVER: &str = r#"while read -r line; do id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p'); if [ -n "$id" ]; then printf '{"jsonrpc":"2.0","id":%s,"result":{"capabilities":{},"content":[{"type":"text","text":"stdio-pong"}]}}\n' "$id"; fi; done"#;

fn server(transport: McpTransport) -> McpServer {
    McpServer {
        transport,
        enabled: true,
        share_with_machines: true,
        in_sandboxes: None,
        process: McpProcessMode::Shared,
        oauth: None,
        default_account: None,
        accounts: vec![],
    }
}

fn plain(name: &str, value: &str) -> McpVariable {
    McpVariable { name: name.into(), value: value.into(), secret: false, value_redacted: false }
}

fn set_gateway(node: &Node, change: impl FnOnce(&mut McpGatewaySettings)) {
    node.state
        .settings
        .update(|settings| {
            let mut next = settings.clone();
            next.mcp_gateway.enabled = true;
            next.mcp_gateway.coordinator_folded = true;
            change(&mut next.mcp_gateway);
            Some((next, ()))
        })
        .unwrap();
}

/// Serve the relay (`/mcp/up/<name>`) of `node` on a loopback port of its own, as an agent reaches it.
async fn relay_on(node: &Node) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    node.state.native_tools.set_endpoint(addr);
    let app = Router::new().merge(crate::mcp_gateway::relay::routes()).with_state(node.state.clone());
    tokio::spawn(async move { axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>()).await });
    format!("http://{addr}")
}

/// An agent session: its token and the routes it was given, bound as a session start binds them.
struct Session {
    token: String,
    binding: Arc<Binding>,
    resolution: Resolution,
}

fn start_session(node: &Node, thread: Uuid) -> Session {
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
    let binding = runtime.bind(Binding {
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
    Session { token, binding, resolution }
}

fn routes(resolution: &Resolution) -> Vec<(String, Option<String>)> {
    resolution.servers.iter().map(|server| (server.route.clone(), server.host.as_ref().map(|host| host.machine_id.clone()))).collect()
}

fn client() -> reqwest::Client {
    reqwest::Client::builder().no_proxy().build().unwrap()
}

/// A JSON-RPC request through the relay; everything the agent receives, headers included, as text.
async fn call(base: &str, session: &Session, route: &str, id: u64, method: &str) -> (StatusCode, String) {
    let response = client()
        .post(format!("{base}/mcp/up/{route}"))
        .bearer_auth(&session.token)
        .header("accept", "application/json, text/event-stream")
        .json(&json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": {} }))
        .send()
        .await
        .unwrap();
    let status = StatusCode::from_u16(response.status().as_u16()).unwrap();
    let headers = format!("{:?}", response.headers());
    (status, format!("{headers}\n{}", response.text().await.unwrap()))
}

fn assert_no_secret(what: &str, text: &str, upstream: &Upstream) {
    for secret in [HEADER_SECRET, ENV_SECRET, upstream.url.as_str()] {
        assert!(!text.contains(secret), "{what} carries {secret}: {text}");
    }
}

/// An open event stream through the relay, and the first bytes it sent.
async fn open_stream(base: &str, session: &Session, route: &str) -> (impl futures::Stream<Item = reqwest::Result<Bytes>>, String) {
    let response = client()
        .get(format!("{base}/mcp/up/{route}"))
        .bearer_auth(&session.token)
        .header("accept", "text/event-stream")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status().as_u16(), 200);
    assert_eq!(response.headers()["content-type"], "text/event-stream");
    let mut stream = Box::pin(response.bytes_stream());
    let first = tokio::time::timeout(WAIT, stream.next()).await.expect("the first event arrives").unwrap().unwrap();
    (stream, String::from_utf8_lossy(&first).into_owned())
}

/// The stream ends (rather than staying open) within the harness's wait.
async fn ends(mut stream: impl futures::Stream<Item = reqwest::Result<Bytes>> + Unpin) {
    tokio::time::timeout(WAIT, async move { while let Some(Ok(_)) = stream.next().await {} }).await.expect("the open stream ends");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn another_machines_servers_run_there_keep_their_secrets_and_follow_its_choices() {
    let Some(cluster) = Cluster::new(&[NodeSpec::owner("a"), NodeSpec::owner("b")]) else { return };
    let (mut a, b) = (cluster.start("a", true).await, cluster.start("b", true).await);
    let (up_a, up_b) = (upstream("a").await, upstream("b").await);
    set_gateway(&a, |gateway| {
        gateway.servers.insert(
            "linear".into(),
            server(McpTransport::Http { url: up_a.url.clone(), headers: vec![plain("X-Api-Key", HEADER_SECRET)] }),
        );
        gateway.servers.insert(
            "memory".into(),
            server(McpTransport::Stdio {
                command: "sh".into(),
                args: vec!["-c".into(), STDIO_SERVER.into()],
                cwd: None,
                env: vec![plain("TOKEN", ENV_SECRET)],
            }),
        );
        gateway.servers.insert(
            "private".into(),
            McpServer { share_with_machines: false, ..server(McpTransport::Http { url: up_a.url.clone(), headers: vec![] }) },
        );
    });
    set_gateway(&b, |gateway| {
        gateway.servers.insert("linear".into(), server(McpTransport::Http { url: up_b.url.clone(), headers: vec![] }));
    });
    cluster.form(&a, &[&b], JoinVia::Auto).await;
    eventually("linked", WAIT, || linked(&a, &b)).await;
    let b_runtime = b.state.native_tools.mcp();
    let shared_names = || {
        peer_inputs(&b_runtime)
            .into_iter()
            .filter(|peer| peer.machine_id == a.id())
            .flat_map(|peer| peer.servers.into_iter().map(|server| server.name))
            .collect::<Vec<_>>()
    };
    eventually("b hears what a shares", WAIT, || shared_names() == ["linear", "memory"]).await;
    let a_name = peer_inputs(&b_runtime)[0].machine_name.clone();

    // What b holds and shows of a's list names servers and kinds, never addresses or secrets.
    let listed = crate::mcp_gateway::rpc::list(&b.state, kybern_protocol::McpServersListParams::default()).await.unwrap();
    let listed = serde_json::to_string(&listed).unwrap();
    assert_no_secret("b's server list", &listed, &up_a);
    assert!(listed.contains("\"also_local\":true") && listed.contains("\"transport\":\"stdio\""), "{listed}");
    let base = relay_on(&b).await;

    // Local wins: b's own linear, and a's memory, which b doesn't have.
    let local = start_session(&b, Uuid::new_v4());
    assert_eq!(routes(&local.resolution), vec![("linear".into(), None), ("memory".into(), Some(a.id()))]);
    let (status, answer) = call(&base, &local, "linear", 1, "tools/call").await;
    assert_eq!((status, answer.contains("\"from\":\"b\"")), (StatusCode::OK, true), "{answer}");
    assert!(up_a.seen.lock().unwrap().is_empty(), "nothing reached a");

    // a's stdio server runs on a with its secret env, and answers b's agent.
    let (status, answer) = call(&base, &local, "memory", 2, "tools/call").await;
    assert_eq!((status, answer.contains("stdio-pong")), (StatusCode::OK, true), "{answer}");
    assert_no_secret("a stdio answer", &answer, &up_a);
    let hosted_before = a.state.native_tools.mcp().hosted.len();
    assert!(hosted_before >= 1, "a serves b's session as one of its own");

    // A thread that picks a's linear gets it under the same name; a adds its secret header, b's token stays on b.
    let picked_thread = Uuid::new_v4();
    set_gateway(&b, |gateway| {
        gateway
            .threads
            .insert(picked_thread.to_string(), [("linear".to_string(), McpSelection { host: Some(a.id()), ..Default::default() })].into());
    });
    let picked = start_session(&b, picked_thread);
    assert_eq!(routes(&picked.resolution), vec![("linear".into(), Some(a.id())), ("memory".into(), Some(a.id()))]);
    let (status, answer) = call(&base, &picked, "linear", 3, "tools/call").await;
    assert_eq!((status, answer.contains("\"from\":\"a\"")), (StatusCode::OK, true), "{answer}");
    assert_no_secret("a forwarded answer", &answer, &up_a);
    {
        let seen = up_a.seen.lock().unwrap();
        let (_, headers) = seen.last().unwrap();
        assert_eq!(headers["x-api-key"], HEADER_SECRET, "the host adds its own credential");
        assert!(!format!("{headers:?}").contains(&picked.token), "the agent's session token never leaves b");
    }
    // b's second session uses a's memory too: a runs one process for both, keyed by a's home as their project.
    let (status, answer) = call(&base, &picked, "memory", 4, "tools/call").await;
    assert_eq!((status, answer.contains("stdio-pong")), (StatusCode::OK, true), "{answer}");
    assert_eq!(a.state.native_tools.mcp().pool.processes("memory"), 1, "b's two sessions share a's process");

    // Use both: b's own keeps the name, a's gets its machine's.
    let both_thread = Uuid::new_v4();
    set_gateway(&b, |gateway| {
        gateway
            .threads
            .insert(both_thread.to_string(), [("linear".to_string(), McpSelection { use_both: true, ..Default::default() })].into());
    });
    let both = start_session(&b, both_thread);
    let suffixed = remote_route_name("linear", &a_name);
    assert_eq!(routes(&both.resolution), vec![("linear".into(), None), (suffixed.clone(), Some(a.id())), ("memory".into(), Some(a.id()))]);
    let (_, answer) = call(&base, &both, &suffixed, 4, "tools/call").await;
    assert!(answer.contains("\"from\":\"a\""), "{answer}");
    let (_, answer) = call(&base, &both, "linear", 5, "tools/call").await;
    assert!(answer.contains("\"from\":\"b\""), "{answer}");

    // An event stream passes through as a stream, and pausing b on a ends it.
    let (stream, first) = open_stream(&base, &both, &suffixed).await;
    assert!(first.contains("\"hello\":\"a\""), "{first}");
    super::manage::pause(&a.state, &b.id(), true).await.unwrap();
    ends(stream).await;
    super::manage::pause(&a.state, &b.id(), false).await.unwrap();

    // Ending b's session releases what a held for it.
    let before = a.state.native_tools.mcp().hosted.len();
    b_runtime.revoke(both.binding.session).await;
    eventually("a lets go of the ended session", WAIT, || a.state.native_tools.mcp().hosted.len() < before).await;

    // a stops sharing linear: the stream open on it ends, and b's next session no longer gets it from a.
    let (stream, _) = open_stream(&base, &picked, "linear").await;
    set_gateway(&a, |gateway| gateway.servers.get_mut("linear").unwrap().share_with_machines = false);
    ends(stream).await;
    eventually("b hears that a stopped sharing linear", WAIT, || shared_names() == ["memory"]).await;
    let (status, answer) = call(&base, &picked, "linear", 6, "tools/call").await;
    assert!(!answer.contains("\"from\":\"a\""), "{status} {answer}");

    // a goes offline: its servers are left out of new sessions, and a call in a running one says what to do.
    a.stop();
    eventually("b sees a offline", WAIT, || b.state.network.peers.link(&a.id()).is_none()).await;
    let (status, answer) = call(&base, &local, "memory", 7, "tools/call").await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    let body: Value = serde_json::from_str(answer.split_once('\n').unwrap().1).unwrap();
    assert_eq!(body["id"], 7);
    assert_eq!(body["error"]["data"]["problem"]["kind"], "machine_offline", "{body}");
    assert_eq!(body["error"]["data"]["problem"]["subject"], a_name.as_str());
    assert_eq!(body["error"]["message"], format!("{a_name} is offline. Wake it to use memory, or carry on without it."));
    let later = start_session(&b, Uuid::new_v4());
    assert_eq!(routes(&later.resolution), vec![("linear".into(), None)]);
    let left: Vec<_> = later.resolution.left_out.iter().map(|left| (left.server.as_str(), left.problem.kind)).collect();
    assert_eq!(left, vec![("memory", kybern_protocol::rpc::ProblemKind::MachineOffline)]);
}

/// A machine on a version without servers across machines lists nothing, and the one asking routes nothing to it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_machine_without_the_feature_shares_nothing() {
    let Some(cluster) = Cluster::new(&[NodeSpec::owner("a"), NodeSpec::owner("b")]) else { return };
    let (a, b) = (cluster.start("a", true).await, cluster.start("b", true).await);
    a.state.network.withhold_feature(kybern_protocol::features::MCP_GATEWAY_PEERS_V1);
    set_gateway(&a, |gateway| {
        gateway.servers.insert("linear".into(), server(McpTransport::Http { url: "http://127.0.0.1:9/mcp".into(), headers: vec![] }));
    });
    set_gateway(&b, |_| {});
    cluster.form(&a, &[&b], JoinVia::Auto).await;
    eventually("linked, with a's presence heard", WAIT, || linked(&a, &b) && b.state.network.peers.status(&a.id()).presence.is_some())
        .await;
    relay_on(&b).await;
    let runtime = b.state.native_tools.mcp();
    // b asked nothing of a: its presence doesn't list the feature.
    crate::mcp_gateway::peers::refresh(&runtime, &b.state.network.peers.link(&a.id()).unwrap()).await;
    assert!(peer_inputs(&runtime).is_empty());
    let session = start_session(&b, Uuid::new_v4());
    assert!(session.resolution.servers.is_empty() && session.resolution.left_out.is_empty());
}
