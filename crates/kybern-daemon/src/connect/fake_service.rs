//! A small service for tests that follows "Service API" in `docs/design/connect.md` over real HTTP: signatures,
//! certificates and invites are checked as the real one does. It has no GitHub and no relay. A test plays the browser
//! ([`Service::approve`]), and can make the service lie ([`Service::lie`]).

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use axum::body::Bytes;
use axum::extract::ws::{Message, WebSocketUpgrade};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get, post};
use base64::Engine;
use base64::engine::general_purpose::{STANDARD as B64, URL_SAFE_NO_PAD};
use chrono::{DateTime, Utc};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::watch;

use super::directory::cert_message;
use crate::network::{MachineKeys, keys};

struct Login {
    name: Value,
    /// The port of way `desktop`; none by link.
    port: Option<u64>,
    secret: String,
    /// Who GitHub said is at the browser.
    account: Option<String>,
    fails: Option<String>,
    /// What its socket says last. The number tells two of the same apart.
    news: watch::Sender<(u32, Option<Value>)>,
}

impl Login {
    fn say(&self, news: Value) {
        self.news.send_modify(|(count, said)| {
            *count += 1;
            *said = Some(news);
        });
    }
}

/// A computer that waits to be added, and its answer.
struct Asking {
    login: String,
    listed: Value,
    answer: Option<bool>,
}

#[derive(Default)]
struct Account {
    revision: u64,
    machines: BTreeMap<String, Value>,
    devices: BTreeMap<String, Value>,
    waiting: BTreeMap<String, Asking>,
}

type Lie = Box<dyn Fn(&mut Value) + Send>;

#[derive(Default)]
struct Books {
    logins: BTreeMap<String, Login>,
    accounts: BTreeMap<String, Account>,
    /// Invite to account and kind.
    invites: BTreeMap<String, (String, String)>,
    made: u64,
    /// Changes every directory on its way out.
    lie: Option<Lie>,
    /// Answer everything with this.
    broken: Option<(StatusCode, String)>,
    /// Seconds the service's clock is ahead.
    ahead: i64,
    /// Say `expired` without saying what time it is.
    no_date: bool,
    calls: Vec<String>,
    /// Runs before somebody who leaves has an answer, when the real service ends their link.
    leaving: Option<Box<dyn Fn() + Send>>,
}

#[derive(Clone)]
pub struct Service {
    books: Arc<Mutex<Books>>,
    pub url: String,
    /// The sockets go to the rooms of [`super::testing`], whose tickets say who comes.
    relays: bool,
}

fn refuse(status: StatusCode, code: &str) -> Response {
    (status, axum::Json(json!({ "error": { "code": code } }))).into_response()
}

fn text<'a>(value: &'a Value, field: &str) -> &'a str {
    value[field].as_str().unwrap_or_default()
}

fn join_is_sound(join: &Value) -> bool {
    let Ok(key) = B64.decode(text(join, "connect_key")) else { return false };
    let Ok(connect_key) = <[u8; 32]>::try_from(key) else { return false };
    let signed = |field: &str, message: &[u8]| {
        B64.decode(text(join, field)).is_ok_and(|sig| keys::verify_signature(text(join, "signing_key"), message, &sig).is_ok())
    };
    let (kind, id) = (text(join, "kind"), text(join, "id"));
    let proof = [b"kybern-connect-join-v1\0", kind.as_bytes(), b"\0", id.as_bytes(), b"\0", &connect_key].concat();
    signed("proof", &proof) && (kind != "machine" || signed("cert", &cert_message(id, &connect_key)))
}

impl Books {
    fn directory(&self, account: &str) -> Value {
        let books = &self.accounts[account];
        let mut directory = json!({ "revision": books.revision, "account": { "id": account, "login": "octo" },
            "machines": books.machines.values().collect::<Vec<_>>(), "devices": books.devices.values().collect::<Vec<_>>(),
            "waiting": books.waiting.values().filter(|asking| asking.answer.is_none()).map(|asking| &asking.listed).collect::<Vec<_>>() });
        if let Some(lie) = &self.lie {
            lie(&mut directory);
        }
        directory
    }

    /// Finish a sign-in. By link somebody of the account has to allow it, if there is a computer.
    fn finish(&mut self, id: &str, code: &str, join: &Value) -> Result<Value, String> {
        let login = self.logins.get(id).ok_or("expired")?;
        if let Some(code) = &login.fails {
            return Err(code.clone());
        }
        let account = login.account.clone().filter(|_| code == format!("code-{id}") && login.name == join["name"]).ok_or("bad_request")?;
        let machine = text(join, "id").to_string();
        let books = self.accounts.entry(account.clone()).or_default();
        if login.port.is_some() || books.machines.contains_key(&machine) {
            return self.join(&account, join).map_err(Into::into);
        }
        if books.machines.is_empty() {
            self.join(&account, join)?;
            self.accounts.get_mut(&account).unwrap().machines.get_mut(&machine).unwrap()["unconfirmed"] = json!(true);
            return Ok(json!({ "account": { "id": account, "login": "octo" }, "directory": self.directory(&account) }));
        }
        if books.waiting.get(&machine).is_none_or(|asking| asking.login != id) {
            self.made += 1;
            let mut listed = join.clone();
            listed["code"] = json!(format!("{:04}", self.made));
            listed["asked_at"] = json!(Utc::now());
            listed["expires_at"] = json!(Utc::now() + chrono::Duration::minutes(10));
            books.waiting.insert(machine.clone(), Asking { login: id.into(), listed, answer: None });
            books.revision += 1;
        }
        let asking = &books.waiting[&machine];
        match asking.answer {
            None => {
                let machines: Vec<&Value> = books.machines.values().map(|machine| &machine["name"]).collect();
                Ok(
                    json!({ "waiting": true, "code": asking.listed["code"], "machines": machines, "expires_at": asking.listed["expires_at"] }),
                )
            }
            Some(false) => Err("refused".into()),
            Some(true) => {
                books.waiting.remove(&machine);
                self.join(&account, join).map_err(Into::into)
            }
        }
    }

    fn join(&mut self, account: &str, join: &Value) -> Result<Value, &'static str> {
        if !join_is_sound(join) {
            return Err("bad_request");
        }
        self.made += 1;
        let added = DateTime::from_timestamp(1_800_000_000 + self.made as i64, 0).unwrap().to_rfc3339();
        let most = 10;
        let books = self.accounts.entry(account.to_string()).or_default();
        let machine = text(join, "kind") == "machine";
        let list = if machine { &mut books.machines } else { &mut books.devices };
        let id = text(join, "id").to_string();
        match list.get(&id) {
            Some(held) if held["signing_key"] != join["signing_key"] => return Err("id_taken"),
            None if machine && list.len() >= most => return Err("too_many_machines"),
            _ => {}
        }
        let added = list.get(&id).map_or(json!(added), |held| held["added_at"].clone());
        let mut entry = join.clone();
        let fields = entry.as_object_mut().unwrap();
        fields.remove("proof");
        fields.remove("kind");
        fields.insert("added_at".into(), added.clone());
        fields.insert("last_active_at".into(), added);
        fields.insert("online".into(), json!(false));
        list.insert(id, entry);
        books.revision += 1;
        Ok(json!({ "account": { "id": account, "login": "octo" }, "directory": self.directory(account) }))
    }

    /// The account and id of a signed call.
    fn signed(&self, origin: &str, method: &Method, uri: &Uri, headers: &HeaderMap, body: &[u8]) -> Option<(String, String)> {
        let value = headers.get("authorization")?.to_str().ok()?.strip_prefix("Kybern1 ")?;
        let (rest, signature) = value.rsplit_once('.')?;
        let (rest, seconds) = rest.rsplit_once('.')?;
        let (account, id) = rest.split_once('.')?;
        let books = self.accounts.get(account)?;
        let caller = books.machines.get(id).or_else(|| books.devices.get(id))?;
        let hash: String = Sha256::digest(body).iter().map(|byte| format!("{byte:02x}")).collect();
        let message = format!("kybern-connect-api-v1\0{origin}\n{method}\n{}\n{seconds}\n{hash}", uri.path_and_query()?);
        keys::verify_signature(text(caller, "signing_key"), message.as_bytes(), &URL_SAFE_NO_PAD.decode(signature).ok()?).ok()?;
        Some((account.to_string(), id.to_string()))
    }
}

async fn start_login(State(service): State<Service>, body: Bytes) -> Response {
    let mut books = service.books.lock().unwrap();
    if let Some((status, code)) = &books.broken {
        return refuse(*status, code);
    }
    let asked: Value = serde_json::from_slice(&body).unwrap_or_default();
    let port = match text(&asked, "way") {
        "desktop" => asked["port"].as_u64(),
        "link" => None,
        _ => return refuse(StatusCode::BAD_REQUEST, "bad_request"),
    };
    books.made += 1;
    let (id, secret) = (format!("login{}", books.made), format!("secret{}", books.made));
    let answer = json!({ "login_id": id, "secret": secret, "url": format!("{}/login/{id}", service.url), "code": "AB12-CD34",
        "expires_at": Utc::now() + chrono::Duration::minutes(10) });
    let news = watch::channel((0, None)).0;
    books.logins.insert(id, Login { name: asked["name"].clone(), port, secret, account: None, fails: None, news });
    axum::Json(answer).into_response()
}

fn login_of<'a>(books: &'a Books, id: &str, headers: &HeaderMap) -> Option<&'a Login> {
    let login = books.logins.get(id)?;
    let secret = headers.get("authorization")?.to_str().ok()?.strip_prefix("Bearer ")?;
    (secret == login.secret).then_some(login)
}

async fn wait_login(State(service): State<Service>, Path(id): Path<String>, headers: HeaderMap, socket: WebSocketUpgrade) -> Response {
    let Some(mut news) = login_of(&service.books.lock().unwrap(), &id, &headers).map(|login| login.news.subscribe()) else {
        return refuse(StatusCode::NOT_FOUND, "not_found");
    };
    news.mark_changed();
    socket.on_upgrade(move |mut socket| async move {
        loop {
            let over = news.changed().await.is_err();
            let said = if over { Some(json!({ "t": "failed", "code": "expired" })) } else { news.borrow_and_update().1.clone() };
            let gone = match said {
                Some(said) => socket.send(Message::Text(said.to_string().into())).await.is_err(),
                None => false,
            };
            if gone || over {
                break;
            }
        }
    })
}

async fn finish_login(State(service): State<Service>, Path(id): Path<String>, headers: HeaderMap, body: Bytes) -> Response {
    let mut books = service.books.lock().unwrap();
    books.calls.push("finish".into());
    if let Some((status, code)) = &books.broken {
        return refuse(*status, code);
    }
    if login_of(&books, &id, &headers).is_none() {
        return refuse(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    let body: Value = serde_json::from_slice(&body).unwrap_or_default();
    match books.finish(&id, text(&body, "code"), &body["join"]) {
        Ok(answer) if answer["waiting"] == json!(true) => (StatusCode::ACCEPTED, axum::Json(answer)).into_response(),
        Ok(joined) => axum::Json(joined).into_response(),
        Err(code) => refuse(StatusCode::CONFLICT, &code),
    }
}

async fn cancel_login(State(service): State<Service>, Path(id): Path<String>, headers: HeaderMap) -> Response {
    let mut books = service.books.lock().unwrap();
    if login_of(&books, &id, &headers).is_none() {
        return refuse(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    // Whoever waits hears that it ended.
    books.logins.remove(&id);
    for account in books.accounts.values_mut() {
        account.waiting.retain(|_, asking| asking.login != id);
    }
    axum::Json(json!({})).into_response()
}

async fn redeem(State(service): State<Service>, body: Bytes) -> Response {
    let mut books = service.books.lock().unwrap();
    let body: Value = serde_json::from_slice(&body).unwrap_or_default();
    let Some((account, kind)) = books.invites.remove(text(&body, "invite")) else { return refuse(StatusCode::CONFLICT, "used") };
    if kind != text(&body["join"], "kind") {
        return refuse(StatusCode::BAD_REQUEST, "bad_request");
    }
    match books.join(&account, &body["join"]) {
        Ok(joined) => axum::Json(joined).into_response(),
        Err(code) => refuse(StatusCode::CONFLICT, code),
    }
}

/// Every signed call.
async fn signed(State(service): State<Service>, method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> Response {
    let mut books = service.books.lock().unwrap();
    books.calls.push(format!("{method} {}", uri.path()));
    if let Some((status, code)) = &books.broken {
        return refuse(*status, code);
    }
    let now = Utc::now() + chrono::Duration::seconds(books.ahead);
    let seconds = headers.get("authorization").and_then(|value| value.to_str().ok()?.rsplit('.').nth(1)?.parse::<i64>().ok());
    if seconds.is_some_and(|seconds| (now.timestamp() - seconds).abs() > 60) {
        let date = if books.no_date { String::new() } else { now.to_rfc2822() };
        return ([("date", date)], refuse(StatusCode::UNAUTHORIZED, "expired")).into_response();
    }
    let Some((account, caller)) = books.signed(&service.url, &method, &uri, &headers, &body) else {
        return refuse(StatusCode::UNAUTHORIZED, "unauthorized");
    };
    let body: Value = serde_json::from_slice(&body).unwrap_or_default();
    let path: Vec<&str> = uri.path().trim_start_matches("/v1/").split('/').collect();
    match (method.as_str(), path.as_slice()) {
        ("POST", ["invites"]) => {
            books.made += 1;
            let invite = format!("invite{}", books.made);
            books.invites.insert(invite.clone(), (account, text(&body, "for").to_string()));
            axum::Json(json!({ "invite": invite, "expires_at": Utc::now() + chrono::Duration::minutes(5) })).into_response()
        }
        ("GET", ["directory"]) => axum::Json(books.directory(&account)).into_response(),
        ("POST", ["tickets"]) => {
            let ticket = match body["host"].as_str() {
                _ if !service.relays => "payload.mac".to_string(),
                Some(host) => format!("peer~{host}~machine~{caller}"),
                None => format!("link~{caller}"),
            };
            let mut answer = json!({ "url": format!("{}/v1/relay", service.url.replacen("http", "ws", 1)), "ticket": ticket });
            if body["link"] == json!(true) {
                answer["directory"] = books.directory(&account);
            }
            axum::Json(answer).into_response()
        }
        ("PATCH", ["self"]) => {
            let books = books.accounts.get_mut(&account).unwrap();
            books.machines.get_mut(&caller).unwrap()["name"] = body["name"].clone();
            books.revision += 1;
            StatusCode::NO_CONTENT.into_response()
        }
        ("POST", ["waiting", id]) => {
            let (allow, id) = (body["allow"] == json!(true), id.to_string());
            let Books { accounts, logins, .. } = &mut *books;
            let books = accounts.get_mut(&account).unwrap();
            let open = |asking: &&mut Asking| asking.answer.is_none() && asking.listed["code"] == body["code"];
            let Some(asking) = books.waiting.get_mut(&id).filter(open) else { return refuse(StatusCode::NOT_FOUND, "not_found") };
            asking.answer = Some(allow);
            books.revision += 1;
            if let Some(login) = logins.get(&asking.login) {
                login.say(json!({ "t": "decided" }));
            }
            axum::Json(json!({})).into_response()
        }
        ("POST", [list, id, "confirm"]) => {
            let books = books.accounts.get_mut(&account).unwrap();
            let list = if *list == "machines" { &mut books.machines } else { &mut books.devices };
            let Some(entry) = list.get_mut(*id) else { return refuse(StatusCode::NOT_FOUND, "not_found") };
            entry.as_object_mut().unwrap().remove("unconfirmed");
            books.revision += 1;
            axum::Json(json!({})).into_response()
        }
        ("DELETE", ["account"]) => {
            if let Some(leaving) = &books.leaving {
                leaving();
            }
            books.accounts.remove(&account);
            StatusCode::NO_CONTENT.into_response()
        }
        ("DELETE", [list, id]) => {
            if let Some(leaving) = books.leaving.as_ref().filter(|_| *id == caller) {
                leaving();
            }
            let books = books.accounts.get_mut(&account).unwrap();
            let list = if *list == "machines" { &mut books.machines } else { &mut books.devices };
            if list.remove(*id).is_none() {
                return refuse(StatusCode::NOT_FOUND, "not_found");
            }
            books.revision += 1;
            StatusCode::NO_CONTENT.into_response()
        }
        _ => refuse(StatusCode::NOT_FOUND, "not_found"),
    }
}

/// A browser opens an address on its own computer: the status, and where it is sent on to.
pub async fn visit(address: &str) -> Result<(u16, String), reqwest::Error> {
    let http = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).build().unwrap();
    let answer = http.get(address).send().await?;
    let to = answer.headers().get("location").map(|to| to.to_str().unwrap().to_string()).unwrap_or_default();
    Ok((answer.status().as_u16(), to))
}

/// A phone of the account, with the keys it would have.
pub struct Phone {
    pub id: String,
    pub keys: MachineKeys,
    pub connect_key: [u8; 32],
}

impl Phone {
    pub fn new(id: &str) -> Self {
        let keys = MachineKeys::generate();
        // Any 32 bytes do where nothing makes a channel.
        let connect_key = MachineKeys::generate().sealing_public();
        Self { id: id.into(), keys, connect_key }
    }

    /// A phone that can open a channel, with the private key for it.
    pub fn with_key(id: &str, key: &[u8; 32]) -> Self {
        Self { connect_key: super::noise::public_key(key), ..Self::new(id) }
    }

    fn join(&self) -> Value {
        let proof = [b"kybern-connect-join-v1\0device\0", self.id.as_bytes(), b"\0", &self.connect_key].concat();
        json!({ "kind": "device", "id": self.id, "name": format!("Phone {}", self.id), "os": "android",
            "signing_key": self.keys.signing_public_b64(), "connect_key": B64.encode(self.connect_key), "proof": B64.encode(self.keys.sign(&proof)) })
    }
}

pub const ACCOUNT: &str = "4242";

impl Service {
    pub async fn start() -> Self {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        Self { books: Default::default(), url, relays: false }.serve(listener)
    }

    /// The same service with its rooms, at one address as the real one.
    pub async fn with_rooms(rooms: &super::testing::Service) -> Self {
        let front = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let calls = listener.local_addr().unwrap().to_string();
        let sockets = rooms.url.trim_start_matches("ws://").split('/').next().unwrap().to_string();
        let url = format!("http://{}", front.local_addr().unwrap());
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = front.accept().await {
                let (calls, sockets) = (calls.clone(), sockets.clone());
                tokio::spawn(async move {
                    let mut start = [0u8; 13];
                    while stream.peek(&mut start).await.is_ok_and(|read| read > 0 && read < start.len()) {
                        tokio::task::yield_now().await;
                    }
                    let to = if &start == b"GET /v1/relay" { sockets } else { calls };
                    if let Ok(mut behind) = tokio::net::TcpStream::connect(to).await {
                        let _ = tokio::io::copy_bidirectional(&mut stream, &mut behind).await;
                    }
                });
            }
        });
        Self { books: Default::default(), url, relays: true }.serve(listener)
    }

    fn serve(self, listener: tokio::net::TcpListener) -> Self {
        let service = self;
        let app = axum::Router::new()
            .route("/v1/logins", post(start_login))
            .route("/v1/logins/{id}", axum::routing::delete(cancel_login))
            .route("/v1/logins/{id}/wait", get(wait_login))
            .route("/v1/logins/{id}/finish", post(finish_login))
            .route("/v1/invites/redeem", post(redeem))
            .route("/v1/{*path}", any(signed))
            .with_state(service.clone());
        tokio::spawn(async move { axum::serve(listener, app).await });
        service
    }

    /// The person is done with GitHub, in a browser on the computer that signs in: every open sign-in hears who it was, over its
    /// socket by link, and else from the browser. Answers with the addresses that one left for.
    pub async fn approve(&self, account: &str) -> Vec<String> {
        let mut back = Vec::new();
        for (id, login) in self.books.lock().unwrap().logins.iter_mut().filter(|(_, login)| login.account.is_none()) {
            login.account = Some(account.into());
            match login.port {
                Some(port) => back.push(format!("http://127.0.0.1:{port}/connect/back?login={id}&code=code-{id}")),
                None => login.say(json!({ "t": "signed_in", "account": { "id": account, "login": "octo" }, "code": format!("code-{id}") })),
            }
        }
        for address in &back {
            let _ = visit(address).await;
        }
        back
    }

    /// Nobody vouched for this entry.
    pub fn mark_unconfirmed(&self, id: &str) {
        let mut books = self.books.lock().unwrap();
        let books = books.accounts.get_mut(ACCOUNT).unwrap();
        let entry = books.machines.get_mut(id).or_else(|| books.devices.get_mut(id)).unwrap();
        entry["unconfirmed"] = json!(true);
        books.revision += 1;
    }

    /// Where the newest sign-in of this computer's own browser ends.
    pub fn port(&self) -> u64 {
        self.books.lock().unwrap().logins.values().filter_map(|login| login.port).next_back().unwrap()
    }

    /// Every sign-in by link is told to ask what was decided.
    pub fn ring(&self) {
        self.books.lock().unwrap().logins.values().for_each(|login| login.say(json!({ "t": "decided" })));
    }

    /// Every sign-in ends with this.
    pub fn fail_logins(&self, code: &str) {
        for login in self.books.lock().unwrap().logins.values_mut() {
            login.fails = Some(code.into());
        }
    }

    /// A phone signs in with GitHub by itself.
    pub fn add_phone(&self, phone: &Phone) {
        self.books.lock().unwrap().join(ACCOUNT, &phone.join()).unwrap();
    }

    /// Another computer signs in by itself.
    pub fn add_machine(&self, id: &str, keys: &MachineKeys, connect_key: &[u8; 32]) {
        let join = serde_json::to_value(super::api::Join::machine(keys, id, id, connect_key)).unwrap();
        self.books.lock().unwrap().join(ACCOUNT, &join).unwrap();
    }

    /// A phone uses the service's half of a link.
    pub fn redeem_phone(&self, invite: &str, phone: &Phone) -> Result<(), &'static str> {
        let mut books = self.books.lock().unwrap();
        let (account, kind) = books.invites.remove(invite).ok_or("used")?;
        assert_eq!(kind, "device");
        books.join(&account, &phone.join()).map(|_| ())
    }

    /// Somebody takes an entry off the account from elsewhere.
    pub fn drop_entry(&self, id: &str) {
        let mut books = self.books.lock().unwrap();
        let books = books.accounts.get_mut(ACCOUNT).unwrap();
        assert!(books.machines.remove(id).is_some() || books.devices.remove(id).is_some());
        books.revision += 1;
    }

    pub fn directory(&self) -> Value {
        self.books.lock().unwrap().directory(ACCOUNT)
    }

    pub fn lists_machine(&self, id: &str) -> bool {
        self.books.lock().unwrap().accounts.get(ACCOUNT).is_some_and(|books| books.machines.contains_key(id))
    }

    /// Change every directory from now on, as a service that was taken over could.
    pub fn lie(&self, lie: impl Fn(&mut Value) + Send + 'static) {
        self.books.lock().unwrap().lie = Some(Box::new(lie));
    }

    pub fn break_with(&self, answer: Option<(StatusCode, &str)>) {
        self.books.lock().unwrap().broken = answer.map(|(status, code)| (status, code.to_string()));
    }

    /// The service's clock is this far ahead, and says so unless `silent`.
    pub fn set_ahead(&self, seconds: i64, silent: bool) {
        let mut books = self.books.lock().unwrap();
        (books.ahead, books.no_date) = (seconds, silent);
    }

    /// A machine has its link now. Nobody is told.
    pub fn set_online(&self, id: &str) {
        self.books.lock().unwrap().accounts.get_mut(ACCOUNT).unwrap().machines.get_mut(id).unwrap()["online"] = json!(true);
    }

    pub fn when_leaving(&self, run: impl Fn() + Send + 'static) {
        self.books.lock().unwrap().leaving = Some(Box::new(run));
    }

    pub fn calls(&self, call: &str) -> usize {
        self.books.lock().unwrap().calls.iter().filter(|made| *made == call).count()
    }
}
