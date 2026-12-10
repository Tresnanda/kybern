//! The daemon's own MCP client of a session's routes, for harnesses that take one tool list instead of
//! separate servers (Pi and OMP through the extension, Antigravity through its one `kybern` entry, Cursor
//! through `customTools`). It talks to the relay over loopback with the session's token, so every relay
//! check (switch, settings, sign-in cards) applies the same way.
use std::collections::BTreeMap;
use std::sync::Mutex;
use std::time::Duration;

use kybern_drivers::NativeToolDefinition;
use serde_json::{Value, json};

/// How long listing one server's tools may take at session start.
const LIST_TIMEOUT: Duration = Duration::from_secs(10);
/// How long one tool call may take.
pub const CALL_TIMEOUT: Duration = Duration::from_secs(10 * 60);
/// Tool names harnesses accept: 64 characters at most.
const MAX_TOOL_NAME: usize = 64;

/// One route as the client reaches it.
#[derive(Clone)]
pub struct Route {
    pub name: String,
    pub url: String,
    pub authorization: String,
}

fn http() -> &'static reqwest::Client {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    CLIENT.get_or_init(|| reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).build().unwrap_or_default())
}

/// The MCP session the relay issued for each route URL, kept across calls.
fn sessions() -> &'static Mutex<BTreeMap<String, String>> {
    static SESSIONS: std::sync::OnceLock<Mutex<BTreeMap<String, String>>> = std::sync::OnceLock::new();
    SESSIONS.get_or_init(Default::default)
}

/// The JSON-RPC response to `id` in a reply body, plain JSON or an event stream.
fn response_for(body: &str, content_type: &str, id: i64) -> Option<Value> {
    let matches = |value: &Value| value.get("id").and_then(Value::as_i64) == Some(id);
    if content_type.starts_with("text/event-stream") {
        for event in body.replace("\r\n", "\n").split("\n\n") {
            let data: String =
                event.lines().filter_map(|line| line.strip_prefix("data:")).map(|rest| rest.trim_start()).collect::<Vec<_>>().join("\n");
            if let Ok(value) = serde_json::from_str::<Value>(&data)
                && matches(&value)
            {
                return Some(value);
            }
        }
        None
    } else {
        serde_json::from_str::<Value>(body).ok().filter(matches)
    }
}

async fn post(route: &Route, message: &Value, session: Option<&str>) -> Result<(Option<String>, String, String), String> {
    let mut request = http()
        .post(&route.url)
        .bearer_auth(&route.authorization)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .header(reqwest::header::ACCEPT, "application/json, text/event-stream")
        .header("mcp-protocol-version", "2025-06-18")
        .body(message.to_string());
    if let Some(session) = session {
        request = request.header("mcp-session-id", session);
    }
    let response = request.send().await.map_err(|_| format!("{} couldn't be reached through Kybern.", route.name))?;
    let status = response.status();
    let issued = response.headers().get("mcp-session-id").and_then(|value| value.to_str().ok()).map(str::to_string);
    let content_type =
        response.headers().get(reqwest::header::CONTENT_TYPE).and_then(|value| value.to_str().ok()).unwrap_or("").to_ascii_lowercase();
    let body = response.text().await.unwrap_or_default();
    if status == reqwest::StatusCode::UNAUTHORIZED {
        return Err(format!("Sign in to {} in Kybern, then try again.", route.name));
    }
    if status == reqwest::StatusCode::NOT_FOUND && session.is_some() {
        return Err("expired".into());
    }
    if !status.is_success() {
        let message =
            serde_json::from_str::<Value>(&body).ok().and_then(|value| value.get("message").and_then(Value::as_str).map(str::to_string));
        return Err(message.unwrap_or_else(|| format!("{} refused the request (HTTP {}).", route.name, status.as_u16())));
    }
    Ok((issued, content_type, body))
}

/// Sessions belong to the session token that opened them.
fn session_key(route: &Route) -> String {
    format!("{}\0{}", route.url, crate::auth::hash(&route.authorization))
}

/// The session token ended: forget the MCP sessions it opened.
pub fn forget(authorization: &str) {
    let suffix = format!("\0{}", crate::auth::hash(authorization));
    sessions().lock().unwrap().retain(|key, _| !key.ends_with(&suffix));
}

/// Open an MCP session with the route (or reuse one) and send `method`.
async fn request(route: &Route, method: &str, params: Value) -> Result<Value, String> {
    let key = session_key(route);
    for attempt in 0..2 {
        let session = sessions().lock().unwrap().get(&key).cloned();
        let session = match session {
            Some(session) => Some(session),
            None => {
                let initialize = json!({ "jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {
                    "protocolVersion": "2025-06-18",
                    "capabilities": {},
                    "clientInfo": { "name": "kybern", "version": env!("CARGO_PKG_VERSION") },
                }});
                let (issued, content_type, body) = post(route, &initialize, None).await?;
                let answer = response_for(&body, &content_type, 0).ok_or_else(|| format!("{} didn't start.", route.name))?;
                if let Some(error) = answer.get("error") {
                    return Err(error.get("message").and_then(Value::as_str).unwrap_or("The server didn't start.").to_string());
                }
                let _ = post(route, &json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }), issued.as_deref()).await;
                if let Some(issued) = &issued {
                    sessions().lock().unwrap().insert(key.clone(), issued.clone());
                }
                issued
            }
        };
        let message = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
        match post(route, &message, session.as_deref()).await {
            Ok((_, content_type, body)) => {
                return response_for(&body, &content_type, 1).ok_or_else(|| format!("{} gave no answer.", route.name));
            }
            Err(error) if error == "expired" && attempt == 0 => {
                sessions().lock().unwrap().remove(&key);
            }
            Err(error) => return Err(error),
        }
    }
    Err(format!("{} gave no answer.", route.name))
}

/// The flattened name of a route's tool: `<route>__<tool>`, in the characters harnesses take.
pub fn flattened_name(route: &str, tool: &str) -> Option<String> {
    let clean: String = tool.chars().map(|ch| if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' { ch } else { '_' }).collect();
    let route: String = route.replace('-', "_");
    let name = format!("{route}__{clean}");
    (name.len() <= MAX_TOOL_NAME).then_some(name)
}

/// Every tool of every route, flattened, with the map back to `(route, tool)`. A route that can't list its
/// tools (not signed in, failed to start) is skipped; the relay already posted what to do.
pub async fn flattened_tools(routes: &[Route]) -> (Vec<NativeToolDefinition>, BTreeMap<String, (String, String)>) {
    let mut definitions = Vec::new();
    let mut map = BTreeMap::new();
    let listed = futures::future::join_all(routes.iter().map(|route| async move {
        let mut tools = Vec::new();
        let mut cursor: Option<String> = None;
        for _ in 0..10 {
            let params = cursor.as_ref().map(|cursor| json!({ "cursor": cursor })).unwrap_or_else(|| json!({}));
            let Ok(Ok(answer)) = tokio::time::timeout(LIST_TIMEOUT, request(route, "tools/list", params)).await else { break };
            let Some(result) = answer.get("result") else { break };
            tools.extend(result.get("tools").and_then(Value::as_array).cloned().unwrap_or_default());
            cursor = result.get("nextCursor").and_then(Value::as_str).map(str::to_string);
            if cursor.is_none() {
                break;
            }
        }
        (route.name.clone(), tools)
    }))
    .await;
    for (route, tools) in listed {
        for tool in tools {
            let Some(name) = tool.get("name").and_then(Value::as_str) else { continue };
            let Some(flat) = flattened_name(&route, name) else { continue };
            if map.contains_key(&flat) {
                continue;
            }
            let schema =
                tool.get("inputSchema").filter(|schema| schema.is_object()).cloned().unwrap_or_else(|| json!({ "type": "object" }));
            let description = tool.get("description").and_then(Value::as_str).unwrap_or("");
            definitions.push(NativeToolDefinition {
                name: flat.clone(),
                description: format!("{description}\n\n(MCP server {route} through Kybern.)").trim().to_string(),
                input_schema: schema,
            });
            map.insert(flat, (route.clone(), name.to_string()));
        }
    }
    (definitions, map)
}

/// Call `tool` on `route`. The server's `CallToolResult` as it sent it, or an error to show the agent.
pub async fn call_tool(route: &Route, tool: &str, arguments: Value) -> Result<Value, String> {
    let answer = tokio::time::timeout(CALL_TIMEOUT, request(route, "tools/call", json!({ "name": tool, "arguments": arguments })))
        .await
        .map_err(|_| format!("{} took too long to answer.", route.name))??;
    if let Some(error) = answer.get("error") {
        return Err(error.get("message").and_then(Value::as_str).unwrap_or("The server refused the call.").to_string());
    }
    Ok(answer.get("result").cloned().unwrap_or_else(|| json!({ "content": [] })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_ended_token_forgets_its_sessions() {
        let route = |authorization: &str| Route {
            name: "x".into(),
            url: "http://127.0.0.1:9/mcp/up/x".into(),
            authorization: authorization.into(),
        };
        let (ended, live) = (route("ended-token-for-forget"), route("live-token-for-forget"));
        sessions().lock().unwrap().insert(session_key(&ended), "a".into());
        sessions().lock().unwrap().insert(session_key(&live), "b".into());
        forget(&ended.authorization);
        let held = sessions().lock().unwrap().clone();
        assert!(!held.contains_key(&session_key(&ended)) && held.contains_key(&session_key(&live)));
        forget(&live.authorization);
    }

    #[test]
    fn flattened_names_fit_what_harnesses_take() {
        assert_eq!(flattened_name("github", "create_issue").as_deref(), Some("github__create_issue"));
        assert_eq!(flattened_name("my-docs", "search.v2").as_deref(), Some("my_docs__search_v2"));
        assert!(flattened_name("x", &"t".repeat(70)).is_none());
    }

    #[test]
    fn answers_come_from_json_or_an_event_stream() {
        let json = r#"{"jsonrpc":"2.0","id":1,"result":{"tools":[]}}"#;
        assert!(response_for(json, "application/json", 1).is_some());
        let stream = "event: message\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\"}\n\nevent: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}\n\n";
        assert_eq!(response_for(stream, "text/event-stream", 1).unwrap()["id"], 1);
        assert!(response_for(json, "application/json", 2).is_none());
    }
}
