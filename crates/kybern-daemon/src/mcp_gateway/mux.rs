//! Several agent sessions over one stdio MCP connection (design §7, D20). The daemon is the server's only
//! client; this is the bookkeeping that makes each session see a server of its own. It does no IO: the pool
//! hands it every message in either direction and carries out what it returns.
//!
//! - **Request ids** are rewritten: the server sees the daemon's own numbers, and each answer goes back to
//!   the session that asked, under the id it chose ([`Mux::request`], answers in [`Mux::received`]).
//! - **Progress tokens** are rewritten the same way, so progress and the request's answer reach only the
//!   session that asked.
//! - **Notifications** that describe the server (`*/list_changed`, log messages) go to every attached
//!   session's stream; `resources/updated` goes to the sessions subscribed to that resource.
//! - **Requests from the server** (sampling, elicitation) go to the one session with a request in flight,
//!   on that request's stream, when it said it supports them. With none in flight, or several sessions in
//!   flight, the server gets a JSON-RPC error: the daemon can't tell who asked. `roots/list` and `ping`
//!   are answered by the daemon.
//! - **Subscriptions** are counted per session: the server sees one `resources/subscribe` per resource, and
//!   one `resources/unsubscribe` when the last session leaves it.
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};

use serde_json::{Value, json};
use tokio::sync::mpsc;
use uuid::Uuid;

/// Where messages for one request, or one session's stream, are sent.
pub type Outbox = mpsc::UnboundedSender<Value>;

/// JSON-RPC: the method isn't available (a session that didn't offer sampling or elicitation).
const METHOD_NOT_FOUND: i64 = -32601;
/// JSON-RPC: the daemon couldn't route a request from the server.
const INTERNAL_ERROR: i64 = -32603;

/// What to do with a message.
#[derive(Debug)]
pub enum Action {
    /// Write this to the server.
    ToServer(Value),
    /// Pass this to a session: a request's stream or a session's own stream.
    Deliver(Outbox, Value),
}

/// A session's request, as the server is sent it.
#[derive(Debug)]
pub enum Outgoing {
    /// Write `message` to the server. The answer arrives on `replies` last, after anything related to it
    /// (progress, a request from the server).
    Forward { upstream: i64, message: Value, replies: mpsc::UnboundedReceiver<Value> },
    /// The daemon answers itself with this `result`.
    Answer(Value),
}

/// Whether a message to a session is the answer to its request (and so the last one on that request).
pub fn is_answer(message: &Value) -> bool {
    message.get("method").is_none() && message.get("id").is_some()
}

struct Client {
    /// What the session's MCP client offered in its `initialize`.
    capabilities: Value,
    /// Its server-to-client stream (an open GET), for notifications not tied to one request.
    stream: Option<Outbox>,
}

struct Pending {
    /// `None`: the daemon's own request (its `initialize`, an unsubscribe for a session that left).
    owner: Option<Uuid>,
    client_id: Value,
    /// The token the server sees, and the session's own.
    progress: Option<(String, Value)>,
    /// A `resources/subscribe` this request started upstream, undone if the server refuses it.
    subscribe: Option<String>,
    out: Outbox,
}

/// One stdio server's sessions. Kept per pool slot, so a restarted process keeps its sessions.
pub struct Mux {
    root: PathBuf,
    next_id: i64,
    clients: HashMap<Uuid, Client>,
    /// In flight, by the id the server sees. Ordered: the oldest of a session's requests comes first.
    pending: BTreeMap<i64, Pending>,
    /// Progress tokens the server sees → the request they belong to.
    progress: HashMap<String, i64>,
    /// Requests from the server passed to a session, by their id: the session that may answer.
    asked: HashMap<String, Uuid>,
    /// Resource URI → the sessions subscribed to it. The server has one subscription per URI here.
    subscriptions: BTreeMap<String, BTreeSet<Uuid>>,
}

fn id_key(id: &Value) -> String {
    id.to_string()
}

fn error(id: &Value, code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

fn file_uri(path: &Path) -> String {
    let text = path.to_string_lossy().replace('\\', "/");
    if text.starts_with('/') { format!("file://{text}") } else { format!("file:///{text}") }
}

impl Mux {
    pub fn new(root: &Path) -> Self {
        Self {
            root: root.to_path_buf(),
            next_id: 1,
            clients: HashMap::new(),
            pending: BTreeMap::new(),
            progress: HashMap::new(),
            asked: HashMap::new(),
            subscriptions: BTreeMap::new(),
        }
    }

    /// A session uses the server. `capabilities` come from its `initialize`; a session that never sent
    /// one (it reconnected to a daemon that restarted) offers none.
    pub fn attach(&mut self, session: Uuid, capabilities: Option<Value>) {
        let client = self.clients.entry(session).or_insert_with(|| Client { capabilities: json!({}), stream: None });
        if let Some(capabilities) = capabilities {
            client.capabilities = capabilities;
        }
    }

    /// Sessions attached now.
    pub fn attached(&self) -> usize {
        self.clients.len()
    }

    /// Whether a session's request is in flight. The daemon's own (an unsubscribe a server never answers)
    /// don't keep a process running.
    pub fn busy(&self) -> bool {
        self.pending.values().any(|pending| pending.owner.is_some())
    }

    /// The session's server-to-client stream. A newer one replaces the older, which ends.
    pub fn open_stream(&mut self, session: Uuid) -> mpsc::UnboundedReceiver<Value> {
        let (sender, receiver) = mpsc::unbounded_channel();
        self.attach(session, None);
        if let Some(client) = self.clients.get_mut(&session) {
            client.stream = Some(sender);
        }
        receiver
    }

    /// The session left: its requests are cancelled, the server's requests to it refused, and the
    /// resources only it watched unsubscribed. Returns what to write to the server, or `None` when the
    /// session wasn't attached.
    pub fn detach(&mut self, session: Uuid) -> Option<Vec<Value>> {
        let mut out = Vec::new();
        self.clients.remove(&session)?;
        let owned: Vec<i64> = self.pending.iter().filter(|(_, pending)| pending.owner == Some(session)).map(|(id, _)| *id).collect();
        for upstream in owned {
            out.extend(self.abandon(upstream));
        }
        let asked: Vec<String> = self.asked.iter().filter(|(_, owner)| **owner == session).map(|(id, _)| id.clone()).collect();
        for key in asked {
            self.asked.remove(&key);
            if let Ok(id) = serde_json::from_str::<Value>(&key) {
                out.push(error(&id, INTERNAL_ERROR, "The agent session that was asked has ended."));
            }
        }
        let left: Vec<String> = self
            .subscriptions
            .iter_mut()
            .filter_map(|(uri, sessions)| (sessions.remove(&session) && sessions.is_empty()).then(|| uri.clone()))
            .collect();
        for uri in left {
            self.subscriptions.remove(&uri);
            let (_, message, _) = self.daemon_request("resources/unsubscribe", Some(json!({ "uri": uri })));
            out.push(message);
        }
        Some(out)
    }

    /// A request of the daemon's own. Its answer arrives on the receiver.
    pub fn daemon_request(&mut self, method: &str, params: Option<Value>) -> (i64, Value, mpsc::UnboundedReceiver<Value>) {
        let upstream = self.next_id();
        let (out, replies) = mpsc::unbounded_channel();
        self.pending.insert(upstream, Pending { owner: None, client_id: json!(upstream), progress: None, subscribe: None, out });
        let mut message = json!({ "jsonrpc": "2.0", "id": upstream, "method": method });
        if let Some(params) = params {
            message["params"] = params;
        }
        (upstream, message, replies)
    }

    fn next_id(&mut self) -> i64 {
        let id = self.next_id;
        self.next_id += 1;
        id
    }

    /// A session's request, with its id and progress token rewritten for the server.
    pub fn request(&mut self, session: Uuid, client_id: Value, method: &str, params: Option<Value>) -> Outgoing {
        self.attach(session, None);
        let uri = || params.as_ref().and_then(|params| params.get("uri")).and_then(Value::as_str).map(str::to_string);
        let mut subscribe = None;
        match method {
            "resources/subscribe" => {
                if let Some(uri) = uri() {
                    let sessions = self.subscriptions.entry(uri.clone()).or_default();
                    let upstream_already = !sessions.is_empty();
                    sessions.insert(session);
                    if upstream_already {
                        return Outgoing::Answer(json!({}));
                    }
                    subscribe = Some(uri);
                }
            }
            "resources/unsubscribe" => {
                if let Some(uri) = uri() {
                    let Some(sessions) = self.subscriptions.get_mut(&uri) else { return Outgoing::Answer(json!({})) };
                    if !sessions.remove(&session) || !sessions.is_empty() {
                        return Outgoing::Answer(json!({}));
                    }
                    self.subscriptions.remove(&uri);
                }
            }
            _ => {}
        }
        let upstream = self.next_id();
        let mut params = params;
        let mut progress = None;
        if let Some(meta) = params.as_mut().and_then(|params| params.get_mut("_meta")).and_then(Value::as_object_mut)
            && let Some(token) = meta.get("progressToken").cloned()
        {
            let ours = format!("kybern-{upstream}");
            meta.insert("progressToken".into(), json!(ours));
            self.progress.insert(ours.clone(), upstream);
            progress = Some((ours, token));
        }
        let (out, replies) = mpsc::unbounded_channel();
        self.pending.insert(upstream, Pending { owner: Some(session), client_id, progress, subscribe, out });
        let mut message = json!({ "jsonrpc": "2.0", "id": upstream, "method": method });
        if let Some(params) = params {
            message["params"] = params;
        }
        Outgoing::Forward { upstream, message, replies }
    }

    /// The session cancelled one of its requests: the cancel the server is sent, if it is still in flight.
    pub fn cancel(&mut self, session: Uuid, client_id: &Value, reason: Option<&Value>) -> Option<Value> {
        let upstream = self.pending.iter().find(|(_, pending)| pending.owner == Some(session) && &pending.client_id == client_id)?.0;
        let mut message = self.abandon(*upstream)?;
        if let Some(reason) = reason {
            message["params"]["reason"] = reason.clone();
        }
        Some(message)
    }

    /// Nobody waits for this request any more (the session hung up, the route ended): the cancel to send,
    /// when it was still in flight.
    pub fn abandon(&mut self, upstream: i64) -> Option<Value> {
        let pending = self.pending.remove(&upstream)?;
        if let Some((token, _)) = &pending.progress {
            self.progress.remove(token);
        }
        if let (Some(uri), Some(owner)) = (&pending.subscribe, pending.owner) {
            self.unsubscribed(uri, owner);
        }
        Some(json!({ "jsonrpc": "2.0", "method": "notifications/cancelled", "params": { "requestId": upstream } }))
    }

    fn unsubscribed(&mut self, uri: &str, session: Uuid) {
        if let Some(sessions) = self.subscriptions.get_mut(uri) {
            sessions.remove(&session);
            if sessions.is_empty() {
                self.subscriptions.remove(uri);
            }
        }
    }

    /// A session answered a request from the server. Passed on only when it went to that session.
    pub fn answer_from_client(&mut self, session: Uuid, message: Value) -> Option<Value> {
        let key = id_key(message.get("id")?);
        (self.asked.get(&key) == Some(&session)).then(|| {
            self.asked.remove(&key);
            message
        })
    }

    /// The process ended: what was in flight fails (its senders drop), and its subscriptions are gone.
    /// The sessions and their streams stay for the next process.
    pub fn process_ended(&mut self) {
        self.pending.clear();
        self.progress.clear();
        self.asked.clear();
        self.subscriptions.clear();
    }

    /// A message from the server.
    pub fn received(&mut self, mut message: Value) -> Vec<Action> {
        let id = message.get("id").filter(|id| !id.is_null()).cloned();
        let method = message.get("method").and_then(Value::as_str).map(str::to_string);
        match (id, method) {
            (Some(id), None) => {
                let Some(upstream) = id.as_i64() else { return vec![] };
                let Some(pending) = self.pending.remove(&upstream) else { return vec![] };
                if let Some((token, _)) = &pending.progress {
                    self.progress.remove(token);
                }
                if let (Some(uri), Some(owner)) = (&pending.subscribe, pending.owner)
                    && message.get("error").is_some()
                {
                    self.unsubscribed(uri, owner);
                }
                message["id"] = pending.client_id;
                vec![Action::Deliver(pending.out, message)]
            }
            (Some(id), Some(method)) => vec![self.server_request(id, &method, message)],
            (None, Some(method)) => self.notification(&method, message),
            (None, None) => vec![],
        }
    }

    fn server_request(&mut self, id: Value, method: &str, message: Value) -> Action {
        match method {
            "roots/list" => {
                let name = self.root.file_name().and_then(|name| name.to_str()).unwrap_or("project");
                return Action::ToServer(json!({ "jsonrpc": "2.0", "id": id, "result": {
                    "roots": [{ "uri": file_uri(&self.root), "name": name }]
                }}));
            }
            "ping" => return Action::ToServer(json!({ "jsonrpc": "2.0", "id": id, "result": {} })),
            _ => {}
        }
        let owners: BTreeSet<Uuid> = self.pending.values().filter_map(|pending| pending.owner).collect();
        let mut owners = owners.into_iter();
        let (Some(session), None) = (owners.next(), owners.next()) else {
            let message = if self.pending.values().any(|pending| pending.owner.is_some()) {
                "Several agent sessions are using this server at once, so Kybern can't tell which one this request is for."
            } else {
                "No agent request is in flight, so Kybern has no session to pass this request to."
            };
            return Action::ToServer(error(&id, INTERNAL_ERROR, message));
        };
        let capability = match method {
            "sampling/createMessage" => Some("sampling"),
            "elicitation/create" => Some("elicitation"),
            _ => None,
        };
        let offered = capability.is_some_and(|capability| {
            self.clients.get(&session).is_some_and(|client| client.capabilities.get(capability).is_some_and(|value| !value.is_null()))
        });
        if !offered {
            return Action::ToServer(error(&id, METHOD_NOT_FOUND, "The agent session doesn't support this request."));
        }
        // The oldest request of that session: its stream is open, and the server asks on its behalf.
        let Some(out) = self.pending.values().find(|pending| pending.owner == Some(session)).map(|pending| pending.out.clone()) else {
            return Action::ToServer(error(&id, INTERNAL_ERROR, "No agent request is in flight."));
        };
        self.asked.insert(id_key(&id), session);
        Action::Deliver(out, message)
    }

    fn notification(&mut self, method: &str, mut message: Value) -> Vec<Action> {
        match method {
            "notifications/progress" => {
                let token = message.pointer("/params/progressToken").and_then(Value::as_str).unwrap_or_default();
                let Some(pending) = self.progress.get(token).and_then(|upstream| self.pending.get(upstream)) else { return vec![] };
                let Some((_, theirs)) = &pending.progress else { return vec![] };
                message["params"]["progressToken"] = theirs.clone();
                vec![Action::Deliver(pending.out.clone(), message)]
            }
            "notifications/cancelled" => {
                // The server withdrew a request it passed to a session.
                let Some(id) = message.pointer("/params/requestId") else { return vec![] };
                let Some(session) = self.asked.remove(&id_key(id)) else { return vec![] };
                let out = self
                    .pending
                    .values()
                    .find(|pending| pending.owner == Some(session))
                    .map(|pending| pending.out.clone())
                    .or_else(|| self.clients.get(&session).and_then(|client| client.stream.clone()));
                out.map(|out| vec![Action::Deliver(out, message)]).unwrap_or_default()
            }
            "notifications/resources/updated" => {
                let uri = message.pointer("/params/uri").and_then(Value::as_str).unwrap_or_default();
                let Some(sessions) = self.subscriptions.get(uri) else { return vec![] };
                sessions
                    .iter()
                    .filter_map(|session| self.clients.get(session)?.stream.clone())
                    .map(|stream| Action::Deliver(stream, message.clone()))
                    .collect()
            }
            _ if method.ends_with("/list_changed") || method == "notifications/message" => self
                .clients
                .values()
                .filter_map(|client| client.stream.clone())
                .map(|stream| Action::Deliver(stream, message.clone()))
                .collect(),
            _ => vec![],
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mux() -> Mux {
        Mux::new(Path::new("/work/project"))
    }

    fn forward(outgoing: Outgoing) -> (i64, Value, mpsc::UnboundedReceiver<Value>) {
        match outgoing {
            Outgoing::Forward { upstream, message, replies } => (upstream, message, replies),
            Outgoing::Answer(answer) => panic!("answered by the daemon: {answer}"),
        }
    }

    fn deliver(actions: Vec<Action>) -> Vec<(Outbox, Value)> {
        actions
            .into_iter()
            .map(|action| match action {
                Action::Deliver(out, message) => (out, message),
                Action::ToServer(message) => panic!("sent to the server: {message}"),
            })
            .collect()
    }

    fn to_server(actions: Vec<Action>) -> Value {
        match actions.as_slice() {
            [Action::ToServer(message)] => message.clone(),
            _ => panic!("expected one message to the server: {actions:?}"),
        }
    }

    fn send(actions: Vec<Action>) {
        for (out, message) in deliver(actions) {
            out.send(message).unwrap();
        }
    }

    /// Two sessions may pick the same id: the server sees two, and each answer goes back to its own session
    /// under the id it chose.
    #[test]
    fn each_session_gets_its_own_answer_under_its_own_id() {
        let mut mux = mux();
        let (a, b) = (Uuid::new_v4(), Uuid::new_v4());
        let (up_a, sent_a, mut replies_a) = forward(mux.request(a, json!(1), "tools/call", Some(json!({ "name": "x" }))));
        let (up_b, sent_b, mut replies_b) = forward(mux.request(b, json!(1), "tools/call", Some(json!({ "name": "y" }))));
        assert_ne!(up_a, up_b);
        assert_eq!(sent_a["id"], up_a);
        assert_eq!(sent_b["params"]["name"], "y");
        // Answered out of order.
        send(mux.received(json!({ "jsonrpc": "2.0", "id": up_b, "result": { "who": "b" } })));
        send(mux.received(json!({ "jsonrpc": "2.0", "id": up_a, "result": { "who": "a" } })));
        let answer_a = replies_a.try_recv().unwrap();
        let answer_b = replies_b.try_recv().unwrap();
        assert_eq!((answer_a["id"].clone(), answer_a["result"]["who"].clone()), (json!(1), json!("a")));
        assert_eq!((answer_b["id"].clone(), answer_b["result"]["who"].clone()), (json!(1), json!("b")));
        assert!(is_answer(&answer_a));
        assert!(!mux.busy());
        // A late or unknown answer reaches nobody.
        assert!(mux.received(json!({ "jsonrpc": "2.0", "id": up_a, "result": {} })).is_empty());
    }

    /// A string id stays a string for the session.
    #[test]
    fn string_ids_come_back_unchanged() {
        let mut mux = mux();
        let session = Uuid::new_v4();
        let (upstream, _, mut replies) = forward(mux.request(session, json!("req-7"), "tools/list", None));
        send(mux.received(json!({ "jsonrpc": "2.0", "id": upstream, "result": { "tools": [] } })));
        assert_eq!(replies.try_recv().unwrap()["id"], "req-7");
    }

    #[test]
    fn progress_reaches_only_the_session_that_asked_under_its_own_token() {
        let mut mux = mux();
        let (a, b) = (Uuid::new_v4(), Uuid::new_v4());
        let params = || Some(json!({ "name": "slow", "_meta": { "progressToken": 5 } }));
        let (up_a, sent_a, mut replies_a) = forward(mux.request(a, json!(1), "tools/call", params()));
        let (_, sent_b, mut replies_b) = forward(mux.request(b, json!(1), "tools/call", params()));
        let token_a = sent_a["params"]["_meta"]["progressToken"].clone();
        assert_ne!(token_a, sent_b["params"]["_meta"]["progressToken"], "the server tells them apart");
        send(mux.received(
            json!({ "jsonrpc": "2.0", "method": "notifications/progress", "params": { "progressToken": token_a, "progress": 1 } }),
        ));
        let progress = replies_a.try_recv().unwrap();
        assert_eq!(progress["params"]["progressToken"], 5);
        assert!(!is_answer(&progress));
        assert!(replies_b.try_recv().is_err());
        // After the answer, the token is spent.
        send(mux.received(json!({ "jsonrpc": "2.0", "id": up_a, "result": {} })));
        assert!(
            mux.received(json!({ "jsonrpc": "2.0", "method": "notifications/progress", "params": { "progressToken": token_a } }))
                .is_empty()
        );
    }

    #[test]
    fn a_cancel_names_the_servers_id_and_only_the_owners_request() {
        let mut mux = mux();
        let (a, b) = (Uuid::new_v4(), Uuid::new_v4());
        let (up_a, _, mut replies_a) = forward(mux.request(a, json!(3), "tools/call", None));
        assert!(mux.cancel(b, &json!(3), None).is_none(), "another session can't cancel it");
        let cancel = mux.cancel(a, &json!(3), Some(&json!("user"))).unwrap();
        assert_eq!(cancel["params"]["requestId"], up_a);
        assert_eq!(cancel["params"]["reason"], "user");
        assert!(replies_a.try_recv().is_err(), "no answer comes");
        assert!(!mux.busy());
    }

    /// `tools/list_changed` and the other list changes reach every attached session with a stream open.
    #[test]
    fn list_changes_fan_out_to_every_session() {
        let mut mux = mux();
        let (a, b, c) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        let mut stream_a = mux.open_stream(a);
        let mut stream_b = mux.open_stream(b);
        mux.attach(c, None);
        let actions = mux.received(json!({ "jsonrpc": "2.0", "method": "notifications/tools/list_changed" }));
        assert_eq!(actions.len(), 2, "c has no stream open");
        send(actions);
        assert_eq!(stream_a.try_recv().unwrap()["method"], "notifications/tools/list_changed");
        assert_eq!(stream_b.try_recv().unwrap()["method"], "notifications/tools/list_changed");
        assert!(mux.detach(b).is_some());
        assert!(mux.detach(b).is_none(), "already gone");
        assert_eq!(mux.received(json!({ "jsonrpc": "2.0", "method": "notifications/prompts/list_changed" })).len(), 1);
        assert!(mux.received(json!({ "jsonrpc": "2.0", "method": "notifications/unknown" })).is_empty());
    }

    /// Elicitation reaches the one session with a request in flight, on that request's stream, and only its
    /// answer goes back to the server.
    #[test]
    fn a_server_request_reaches_only_the_session_that_caused_it() {
        let mut mux = mux();
        let (a, b) = (Uuid::new_v4(), Uuid::new_v4());
        mux.attach(a, Some(json!({ "elicitation": {} })));
        mux.attach(b, Some(json!({ "elicitation": {} })));
        let mut stream_b = mux.open_stream(b);
        let (_, _, mut replies_a) = forward(mux.request(a, json!(1), "tools/call", None));
        let ask = json!({ "jsonrpc": "2.0", "id": 90, "method": "elicitation/create", "params": { "message": "Which?" } });
        send(mux.received(ask));
        assert_eq!(replies_a.try_recv().unwrap()["method"], "elicitation/create");
        assert!(stream_b.try_recv().is_err());
        let answer = json!({ "jsonrpc": "2.0", "id": 90, "result": { "action": "accept" } });
        assert!(mux.answer_from_client(b, answer.clone()).is_none(), "b wasn't asked");
        assert_eq!(mux.answer_from_client(a, answer.clone()).unwrap(), answer);
        assert!(mux.answer_from_client(a, answer).is_none(), "answered once");
    }

    #[test]
    fn a_server_request_is_refused_with_none_or_several_sessions_in_flight_or_without_the_capability() {
        let mut mux = mux();
        let (a, b) = (Uuid::new_v4(), Uuid::new_v4());
        mux.attach(a, Some(json!({ "sampling": {} })));
        mux.attach(b, Some(json!({ "sampling": {} })));
        let ask = |id: i64| json!({ "jsonrpc": "2.0", "id": id, "method": "sampling/createMessage", "params": {} });
        let refused = to_server(mux.received(ask(1)));
        assert_eq!((refused["id"].clone(), refused["error"]["code"].clone()), (json!(1), json!(INTERNAL_ERROR)));
        assert!(refused["error"]["message"].as_str().unwrap().contains("No agent request"));
        let (_, _, _replies_a) = forward(mux.request(a, json!(1), "tools/call", None));
        let (_, _, _replies_b) = forward(mux.request(b, json!(1), "tools/call", None));
        let refused = to_server(mux.received(ask(2)));
        assert!(refused["error"]["message"].as_str().unwrap().contains("Several"), "{refused}");
        // One session in flight, but it never offered elicitation.
        let mut mux = super::Mux::new(Path::new("/p"));
        let (_, _, _replies) = forward(mux.request(a, json!(1), "tools/call", None));
        let refused = to_server(mux.received(json!({ "jsonrpc": "2.0", "id": 3, "method": "elicitation/create" })));
        assert_eq!(refused["error"]["code"], METHOD_NOT_FOUND);
    }

    #[test]
    fn the_daemon_answers_roots_and_ping_itself() {
        let mut mux = mux();
        let roots = to_server(mux.received(json!({ "jsonrpc": "2.0", "id": "r", "method": "roots/list" })));
        assert_eq!(roots["result"]["roots"][0]["uri"], "file:///work/project");
        assert_eq!(roots["result"]["roots"][0]["name"], "project");
        let pong = to_server(mux.received(json!({ "jsonrpc": "2.0", "id": 4, "method": "ping" })));
        assert_eq!(pong["result"], json!({}));
    }

    /// The server sees one subscription per resource, held while any session wants it.
    #[test]
    fn subscriptions_are_counted_per_session() {
        let mut mux = mux();
        let (a, b) = (Uuid::new_v4(), Uuid::new_v4());
        let mut stream_a = mux.open_stream(a);
        let mut stream_b = mux.open_stream(b);
        let uri = json!({ "uri": "mem://notes" });
        let (up, sent, _replies) = forward(mux.request(a, json!(1), "resources/subscribe", Some(uri.clone())));
        assert_eq!(sent["method"], "resources/subscribe");
        send(mux.received(json!({ "jsonrpc": "2.0", "id": up, "result": {} })));
        assert!(
            matches!(mux.request(b, json!(1), "resources/subscribe", Some(uri.clone())), Outgoing::Answer(_)),
            "already subscribed upstream"
        );
        send(mux.received(json!({ "jsonrpc": "2.0", "method": "notifications/resources/updated", "params": { "uri": "mem://notes" } })));
        assert!(stream_a.try_recv().is_ok() && stream_b.try_recv().is_ok());
        // The first leaves: the server keeps its subscription for b.
        assert!(matches!(mux.request(a, json!(2), "resources/unsubscribe", Some(uri.clone())), Outgoing::Answer(_)));
        send(mux.received(json!({ "jsonrpc": "2.0", "method": "notifications/resources/updated", "params": { "uri": "mem://notes" } })));
        assert!(stream_a.try_recv().is_err() && stream_b.try_recv().is_ok());
        // The last one leaving (here by ending its session) unsubscribes upstream.
        let sent = mux.detach(b).unwrap();
        assert_eq!(sent.len(), 1);
        assert_eq!((sent[0]["method"].clone(), sent[0]["params"]["uri"].clone()), (json!("resources/unsubscribe"), json!("mem://notes")));
    }

    #[test]
    fn a_refused_subscribe_is_not_counted() {
        let mut mux = mux();
        let (a, b) = (Uuid::new_v4(), Uuid::new_v4());
        let uri = json!({ "uri": "mem://x" });
        let (up, _, _replies) = forward(mux.request(a, json!(1), "resources/subscribe", Some(uri.clone())));
        send(mux.received(json!({ "jsonrpc": "2.0", "id": up, "error": { "code": -32602, "message": "no" } })));
        assert!(matches!(mux.request(b, json!(1), "resources/subscribe", Some(uri)), Outgoing::Forward { .. }), "b asks the server again");
    }

    /// A session that leaves cancels what it had in flight and refuses what the server asked it.
    #[test]
    fn detaching_cancels_in_flight_requests_and_refuses_open_asks() {
        let mut mux = mux();
        let a = Uuid::new_v4();
        mux.attach(a, Some(json!({ "elicitation": {} })));
        let (up, _, mut replies) = forward(mux.request(a, json!(1), "tools/call", None));
        send(mux.received(json!({ "jsonrpc": "2.0", "id": 77, "method": "elicitation/create" })));
        assert!(replies.try_recv().is_ok());
        let sent = mux.detach(a).unwrap();
        assert!(sent.iter().any(|message| message["method"] == "notifications/cancelled" && message["params"]["requestId"] == up));
        assert!(sent.iter().any(|message| message["id"] == 77 && message["error"].is_object()));
        assert_eq!(mux.attached(), 0);
        assert!(!mux.busy());
    }

    #[test]
    fn a_process_ending_fails_what_was_in_flight_but_keeps_the_sessions() {
        let mut mux = mux();
        let a = Uuid::new_v4();
        let _stream = mux.open_stream(a);
        let (_, _, mut replies) = forward(mux.request(a, json!(1), "tools/call", None));
        mux.process_ended();
        assert!(matches!(replies.try_recv(), Err(mpsc::error::TryRecvError::Disconnected)));
        assert_eq!(mux.attached(), 1);
    }
}
