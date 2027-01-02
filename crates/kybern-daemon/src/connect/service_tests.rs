//! The channel against the service itself, on its own runtime: `services/connect/local/serve.mjs`, with a pretend GitHub.
//!
//! ```sh
//! (cd services/connect && pnpm install --frozen-lockfile)
//! cargo test -p kybern-daemon connect::service_tests -- --ignored
//! ```

use std::collections::BTreeMap;
use std::process::Stdio;
use std::sync::atomic::Ordering;

use base64::Engine;
use base64::engine::general_purpose::{STANDARD as B64, URL_SAFE_NO_PAD as B64URL};
use ed25519_dalek::{Signer, SigningKey};
use kybern_protocol::Scope;
use reqwest::{Method, header};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio_tungstenite::tungstenite::Error as SocketError;

use super::testing::{Identity, Line, Service, hex, machine, soon};
use super::tests::{Machine, call, client, event, next, say, thread};
use super::{ConnectError, LinkState, PeerId, PeerKind, Ticket, close};
use crate::network::relay;

/// Somebody on the account, with the key that signs its calls.
pub struct Member {
    service: String,
    account: String,
    id: String,
    signing: SigningKey,
}

fn http() -> reqwest::Client {
    reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).build().unwrap()
}

impl Member {
    async fn call(&self, method: Method, path: &str, body: Option<Value>) -> (u16, Value) {
        let text = body.map(|body| body.to_string()).unwrap_or_default();
        let seconds = chrono::Utc::now().timestamp();
        let hash = hex(&Sha256::digest(&text));
        let signed = self.signing.sign(format!("kybern-connect-api-v1\0{}\n{method}\n{path}\n{seconds}\n{hash}", self.service).as_bytes());
        let credential = format!("Kybern1 {}.{}.{seconds}.{}", self.account, self.id, B64URL.encode(signed.to_bytes()));
        let request = http().request(method, format!("{}{path}", self.service)).header(header::AUTHORIZATION, credential).body(text);
        let answer = soon("the service", request.send()).await.unwrap();
        (answer.status().as_u16(), answer.json().await.unwrap_or_default())
    }

    pub async fn ticket(&self, of: Value) -> Result<Ticket, ConnectError> {
        let (status, said) = self.call(Method::POST, "/v1/tickets", Some(of)).await;
        if status != 200 {
            return Err(ConnectError::new(said["error"]["code"].as_str().unwrap_or("offline")));
        }
        let text = |name: &str| said[name].as_str().unwrap().to_string();
        Ok(Ticket { url: text("url"), ticket: text("ticket"), directory: said.get("directory").cloned() })
    }
}

/// What someone sends to be added.
fn join(peer: &PeerId, signing: &SigningKey, connect_key: [u8; 32]) -> Value {
    let sign = |start: String| B64.encode(signing.sign(&[start.as_bytes(), &connect_key].concat()).to_bytes());
    let kind = if peer.kind == PeerKind::Machine { "machine" } else { "device" };
    let mut join = json!({
        "kind": kind, "id": peer.id, "name": format!("a {kind}"), "os": "linux",
        "signing_key": B64.encode(signing.verifying_key().to_bytes()), "connect_key": B64.encode(connect_key),
        "proof": sign(format!("kybern-connect-join-v1\0{kind}\0{}\0", peer.id)),
    });
    if peer.kind == PeerKind::Machine {
        join["cert"] = sign(format!("kybern-connect-key-v1\0{}\0", peer.id)).into();
    }
    join
}

/// As much of a browser as the sign-in needs: cookies, redirects, and one button. It ends with a page, or with the code it
/// would take to the computer's own app.
#[derive(Default)]
struct Browser(BTreeMap<String, String>);

impl Browser {
    async fn go(&mut self, mut method: Method, mut url: reqwest::Url, origin: &str) -> String {
        loop {
            let cookies = self.0.iter().map(|(name, value)| format!("{name}={value}")).collect::<Vec<_>>().join("; ");
            let mut request = http().request(method.clone(), url.clone()).header(header::COOKIE, cookies);
            if method == Method::POST {
                request = request.header(header::ORIGIN, origin).header("sec-fetch-site", "same-origin");
            }
            let answer = soon("the page", request.send()).await.unwrap();
            for cookie in answer.headers().get_all(header::SET_COOKIE) {
                let (name, value) = cookie.to_str().unwrap().split(';').next().unwrap().split_once('=').unwrap();
                self.0.insert(name.into(), value.into());
            }
            let Some(to) = answer.headers().get(header::LOCATION) else { return answer.text().await.unwrap() };
            url = url.join(to.to_str().unwrap()).unwrap();
            if url.path() == "/connect/back" {
                return url.query_pairs().find(|(name, _)| name == "code").unwrap().1.into_owned();
            }
            method = Method::GET;
        }
    }
}

/// Sign the first machine in, the way a person does it. Answers with the account's id.
async fn sign_in(service: &str, join: Value) -> String {
    let start = json!({ "name": join["name"], "way": "desktop", "port": 49152 });
    let login: Value = http().post(format!("{service}/v1/logins")).body(start.to_string()).send().await.unwrap().json().await.unwrap();
    let mut browser = Browser::default();
    let page = browser.go(Method::GET, login["url"].as_str().unwrap().parse().unwrap(), service).await;
    let action = page.split_once("action=\"").unwrap().1.split_once('"').unwrap().0;
    let code = browser.go(Method::POST, format!("{service}{action}").parse().unwrap(), service).await;
    let (id, secret) = (login["login_id"].as_str().unwrap(), login["secret"].as_str().unwrap());
    let finish = http().post(format!("{service}/v1/logins/{id}/finish")).bearer_auth(secret);
    let done: Value = finish.body(json!({ "code": code, "join": join }).to_string()).send().await.unwrap().json().await.unwrap();
    done["account"]["id"].as_str().unwrap().into()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs node, and `pnpm install` in services/connect"]
async fn two_daemons_and_a_phone_meet_through_the_real_service() {
    let folder = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../services/connect");
    let mut served = tokio::process::Command::new("node")
        .args(["local/serve.mjs", "--port", "0"])
        .current_dir(folder)
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut said = BufReader::new(served.stdout.take().unwrap()).lines();
    let ready: Value = loop {
        let line = soon("the service to start", said.next_line()).await.unwrap().expect("the service ended");
        if line.starts_with('{') {
            break serde_json::from_str(&line).unwrap();
        }
    };
    let service = ready["url"].as_str().unwrap().to_string();

    // Two machines and a phone on one account: the first signs in, and invites the others.
    let unused = Service::start().await;
    let (a, b) = (Machine::start_as("a", 1, &unused, false).await, Machine::start_as("b", 2, &unused, false).await);
    let me = Identity::phone("phone-1", 5);
    let keys = [31u8, 32, 33].map(|seed| SigningKey::from_bytes(&[seed; 32]));
    let account = sign_in(&service, join(&machine(&b.id()), &keys[1], b.account.public())).await;
    let member =
        |id: &str, key: &SigningKey| Member { service: service.clone(), account: account.clone(), id: id.into(), signing: key.clone() };
    let first = member(&b.id(), &keys[1]);
    for (kind, peer, key, public) in
        [("machine", machine(&a.id()), &keys[0], a.account.public()), ("device", me.peer.clone(), &keys[2], me.public())]
    {
        let (_, invited) = first.call(Method::POST, "/v1/invites", Some(json!({ "for": kind }))).await;
        let redeem = json!({ "invite": invited["invite"], "join": join(&peer, key, public) });
        let answer = http().post(format!("{service}/v1/invites/redeem")).body(redeem.to_string()).send().await.unwrap();
        assert_eq!(answer.status(), 200, "{}", answer.text().await.unwrap());
    }
    for (at, key) in [(&a, &keys[0]), (&b, &keys[1])] {
        assert!(at.account.member.set(member(&at.id(), key)).is_ok());
        at.sign_in();
        at.account.state("the link to the real service", LinkState::Online).await;
    }

    // The desktop on a uses b: a call, a stream, and a file of several relay messages both ways.
    let token = b.node.device_token(&Scope::CLIENT);
    let mut socket = client(&a, &b, &token).await.unwrap();
    assert_eq!(call(&mut socket, "daemon.info", json!({})).await["result"]["environment_id"], b.id());
    let thread = thread(&b).await;
    call(&mut socket, "events.subscribe", json!({ "thread_id": thread })).await;
    say(&b, thread, "one");
    let (seen, words) = event(&mut socket).await;
    assert_eq!(words, "one");
    let file: Vec<u8> = (0..3_000_000u32).map(|i| (i.wrapping_mul(2654435761) >> 13) as u8).collect();
    let base = format!("{}/relay/{}/http/assets", a.node.http_url(), b.id());
    let with = |request: reqwest::RequestBuilder| {
        request.bearer_auth(&token).header(relay::RELAY_AUTH_HEADER, format!("Bearer {}", a.node.state.bootstrap_token))
    };
    let sent = with(http().post(&base)).header("content-type", "application/octet-stream").body(file.clone()).send().await.unwrap();
    let id = sent.json::<Value>().await.unwrap()["id"].as_str().unwrap().to_string();
    let fetched = with(http().get(format!("{base}/{id}"))).send().await.unwrap();
    assert!(fetched.bytes().await.unwrap() == file, "every byte came back");

    // b's link is replaced while a reply runs. Nothing is lost.
    b.link.refresh();
    say(&b, thread, "two");
    let mut early = Vec::new();
    while let Some(value) = next(&mut socket).await {
        early.extend(value["params"]["event"]["seq"].as_i64());
    }
    let seen = early.into_iter().max().unwrap_or(seen);
    let mut socket = loop {
        match client(&a, &b, &token).await {
            Ok(socket) => break socket,
            Err(SocketError::Http(refused)) => assert_eq!(refused.status(), 502),
            Err(error) => panic!("{error}"),
        }
    };
    call(&mut socket, "events.subscribe", json!({ "thread_id": thread, "after_seq": seen })).await;
    say(&b, thread, "three");
    let mut words = Vec::new();
    while words.last().is_none_or(|last| last != "three") {
        words.push(event(&mut socket).await.1);
    }
    assert!(words == ["two", "three"] || words == ["three"], "{words:?}");

    // The phone comes in by its own key, and is removed.
    let phone_ticket = member("phone-1", &keys[2]).ticket(json!({ "host": b.id() })).await.unwrap();
    let mut line = Line::open(&phone_ticket).await;
    let (welcome, transport) = line.handshake(&me, (&b.id(), b.account.public()), None).await.unwrap();
    assert_eq!(welcome.error, None);
    let phone = line.phone(transport);
    assert_eq!(phone.sign_in("Pixel").await.0, 200);
    assert_eq!(phone.request("GET", "/health", None, b"").await.unwrap(), (200, b"ok".to_vec()));
    let (status, _) = first.call(Method::DELETE, "/v1/devices/phone-1", None).await;
    assert!(status < 300, "{status}");
    assert_eq!(soon("the close", phone.code).await.unwrap(), Some(close::REMOVED));
    b.account.forgets(&me.peer).await;
    assert!(a.account.tickets.load(Ordering::SeqCst) == 0, "every ticket came from the service");
    served.kill().await.unwrap();
}
