//! A local HTTP server that plays a service from recorded answers.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};

use axum::Router;
use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use serde_json::Value;

#[derive(Debug, Clone)]
pub struct Seen {
    /// `POST /sandboxes`, without the query.
    pub call: String,
    pub query: String,
    pub headers: HeaderMap,
    pub body: Value,
}

impl Seen {
    pub fn header(&self, name: &str) -> &str {
        self.headers.get(name).and_then(|value| value.to_str().ok()).unwrap_or_default()
    }
}

#[derive(Default)]
struct Script {
    answers: HashMap<String, VecDeque<(u16, Value)>>,
    seen: Vec<Seen>,
}

#[derive(Clone)]
pub struct Fake {
    pub base: String,
    script: Arc<Mutex<Script>>,
    _stop: Arc<tokio_util::sync::DropGuard>,
}

impl Fake {
    pub async fn start() -> Self {
        let script = Arc::new(Mutex::new(Script::default()));
        let app = Router::new().fallback(answer).with_state(script.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let stop = tokio_util::sync::CancellationToken::new();
        let stopped = stop.clone();
        tokio::spawn(async move {
            tokio::select! {
                _ = axum::serve(listener, app) => {}
                _ = stopped.cancelled() => {}
            }
        });
        Self { base, script, _stop: Arc::new(stop.drop_guard()) }
    }

    /// Answer `call` with these in turn; the last one stays.
    pub fn on(&self, call: &str, answers: impl IntoIterator<Item = (u16, Value)>) -> &Self {
        self.script.lock().unwrap().answers.insert(call.into(), answers.into_iter().collect());
        self
    }

    pub fn seen(&self, call: &str) -> Vec<Seen> {
        self.script.lock().unwrap().seen.iter().filter(|seen| seen.call == call).cloned().collect()
    }

    /// Every call that would change something, in order.
    pub fn changes(&self) -> Vec<String> {
        self.script.lock().unwrap().seen.iter().map(|seen| seen.call.clone()).filter(|call| !call.starts_with("GET ")).collect()
    }
}

async fn answer(State(script): State<Arc<Mutex<Script>>>, method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> Response {
    let call = format!("{method} {}", uri.path());
    // As instabox does for every change of a machine.
    let needs_key = method == Method::PATCH && uri.path().starts_with("/v1/machines/");
    let keyless = needs_key && !headers.contains_key("idempotency-key");
    let mut script = script.lock().unwrap();
    script.seen.push(Seen {
        call: call.clone(),
        query: uri.query().unwrap_or_default().to_string(),
        headers,
        body: serde_json::from_slice(&body).unwrap_or(Value::Null),
    });
    if keyless {
        let error = serde_json::json!({ "code": "bad_request", "message": "Idempotency-Key header is required" });
        return (StatusCode::BAD_REQUEST, serde_json::json!({ "error": error }).to_string()).into_response();
    }
    let Some(answers) = script.answers.get_mut(&call) else {
        // No service says this, so a call a test didn't expect can't pass for one of its refusals.
        return (StatusCode::IM_A_TEAPOT, format!("no recorded answer for {call}")).into_response();
    };
    let (status, body) = if answers.len() > 1 { answers.pop_front().unwrap() } else { answers[0].clone() };
    (StatusCode::from_u16(status).unwrap(), body.to_string()).into_response()
}
