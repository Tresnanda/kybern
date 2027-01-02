//! Calls to the service (`docs/design/connect.md`, "Service API"). Whatever it answers is untrusted: every answer has a
//! size limit, and every field that goes into a header, a terminal or a URL is checked here.

use std::sync::atomic::{AtomicI64, Ordering};
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::{STANDARD as B64, URL_SAFE_NO_PAD};
use chrono::{DateTime, Utc};
use futures::StreamExt;
use reqwest::{Method, StatusCode, Url};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::{self, Message};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

use super::{ConnectError, Ticket, directory};
use crate::network::MachineKeys;

const CALL_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_ANSWER: usize = 1024 * 1024;
const MAX_SECRET: usize = 4096;
const SIGNATURE_DOMAIN: &[u8] = b"kybern-connect-api-v1\0";
const JOIN_DOMAIN: &[u8] = b"kybern-connect-join-v1\0";

type Result<T, E = ConnectError> = std::result::Result<T, E>;

fn unexpected(what: &str) -> ConnectError {
    tracing::warn!(target: super::TARGET, what, "the service answered something unexpected");
    ConnectError::new("unexpected_answer")
}

// ---- where the service is ----

/// `address` as a base address without a trailing slash, when it is one Kybern may talk to: `https`, and `http` only on
/// this computer and only where `local` says so.
pub fn base(address: &str, local: bool) -> Option<String> {
    let url = (address.len() <= 200).then(|| Url::parse(address).ok()).flatten()?;
    let loopback = url.host_str().is_some_and(|host| matches!(host, "127.0.0.1" | "localhost" | "[::1]"));
    let scheme = url.scheme() == "https" || (url.scheme() == "http" && loopback && local);
    let plain = url.username().is_empty() && url.password().is_none() && url.query().is_none() && url.fragment().is_none();
    (scheme && plain && url.host_str().is_some()).then(|| url.as_str().trim_end_matches('/').to_string())
}

fn same_place(url: &Url, base: &str) -> bool {
    Url::parse(base).is_ok_and(|base| url.host_str() == base.host_str() && url.port_or_known_default() == base.port_or_known_default())
}

/// A page or socket the service names must be its own, as secure as the service itself.
fn own_url(text: &str, base: &str, socket: bool) -> Option<String> {
    let url = (text.len() <= 2048).then(|| Url::parse(text).ok()).flatten()?;
    let secure = base.starts_with("https://");
    let scheme = match (secure, socket) {
        (true, false) => "https",
        (false, false) => "http",
        (true, true) => "wss",
        (false, true) => "ws",
    };
    let plain = url.username().is_empty() && url.password().is_none();
    (url.scheme() == scheme && plain && same_place(&url, base)).then(|| url.to_string())
}

/// Text for a header, a path or a subprotocol.
fn token(text: String) -> Option<String> {
    let fine = |byte: u8| byte.is_ascii_alphanumeric() || b"-_.~=+/:".contains(&byte);
    (!text.is_empty() && text.len() <= MAX_SECRET && text.bytes().all(fine)).then_some(text)
}

// ---- what is sent ----

/// A machine that joins an account.
#[derive(Debug, Clone, Serialize)]
pub struct Join {
    kind: &'static str,
    id: String,
    pub name: String,
    os: &'static str,
    signing_key: String,
    connect_key: String,
    cert: String,
    proof: String,
}

impl Join {
    pub fn machine(keys: &MachineKeys, id: &str, name: &str, connect_key: &[u8; 32]) -> Self {
        let proof = [JOIN_DOMAIN, b"machine\0", id.as_bytes(), b"\0", connect_key].concat();
        Self {
            kind: "machine",
            id: id.to_string(),
            name: name.to_string(),
            os: std::env::consts::OS,
            signing_key: keys.signing_public_b64(),
            connect_key: B64.encode(connect_key),
            cert: B64.encode(keys.sign(&directory::cert_message(id, connect_key))),
            proof: B64.encode(keys.sign(&proof)),
        }
    }
}

/// Who signs a call.
pub struct Caller<'a> {
    pub base: &'a str,
    pub account: &'a str,
    pub machine_id: &'a str,
    pub keys: &'a MachineKeys,
}

// ---- what comes back ----

#[derive(Debug, Clone)]
pub struct Login {
    pub id: String,
    pub secret: String,
    pub url: String,
    pub code: String,
    pub expires_at: DateTime<Utc>,
}

/// An account this machine is on now.
#[derive(Debug, Clone, Deserialize)]
pub struct Joined {
    pub account: Value,
    pub directory: Value,
}

/// How a sign-in goes on once GitHub knows who is at the browser.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Way {
    /// The browser on this computer brings the code to this port.
    Desktop { port: u16 },
    /// The browser may be anywhere, and the code comes over the sign-in's socket.
    Link,
}

/// What the socket of a sign-in by link says.
pub enum Said {
    /// Nothing is added yet: the code goes back with the yes of the person here.
    SignedIn {
        account: Value,
        code: String,
    },
    /// Somebody allowed or refused this computer.
    Decided,
    Failed(ConnectError),
}

pub enum Finished {
    Joined(Joined),
    /// A computer of the account has to allow this one first.
    Waiting {
        code: String,
        machines: Vec<String>,
    },
}

/// The socket of a sign-in by link.
pub struct LoginSocket(WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>);

impl LoginSocket {
    /// `offline` once the socket is over.
    pub async fn next(&mut self) -> Result<Said> {
        while let Some(Ok(message)) = self.0.next().await {
            let Message::Text(text) = message else { continue };
            let Ok(mut value) = serde_json::from_str::<Value>(&text) else { return Err(unexpected("news of a sign-in")) };
            match value.get("t").and_then(Value::as_str) {
                Some("signed_in") => {
                    let code =
                        value["code"].as_str().and_then(|code| token(code.to_string())).ok_or_else(|| unexpected("a sign-in's code"))?;
                    return Ok(Said::SignedIn { account: value["account"].take(), code });
                }
                Some("decided") => return Ok(Said::Decided),
                Some("failed") => {
                    let code = error_code(&json!({ "error": value })).unwrap_or_else(|| "unexpected_answer".into());
                    return Ok(Said::Failed(ConnectError::new(code)));
                }
                _ => {}
            }
        }
        Err(ConnectError::offline())
    }
}

#[derive(Debug, Clone)]
pub struct Invite {
    pub invite: String,
    pub expires_at: DateTime<Utc>,
}

fn error_code(body: &Value) -> Option<String> {
    let code = body.get("error")?.get("code")?.as_str()?;
    (!code.is_empty() && code.len() <= 40 && code.bytes().all(|byte| byte.is_ascii_lowercase() || byte == b'_')).then(|| code.to_string())
}

fn login_code(text: &str) -> bool {
    let fine = |part: &str| part.len() == 4 && part.bytes().all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit());
    text.split_once('-').is_some_and(|(left, right)| fine(left) && fine(right))
}

pub struct Api {
    http: reqwest::Client,
    /// Seconds to add to this computer's clock when signing, learned from a refused call.
    drift: AtomicI64,
}

impl Default for Api {
    fn default() -> Self {
        let http = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).timeout(CALL_TIMEOUT).build();
        Self { http: http.unwrap_or_default(), drift: AtomicI64::new(0) }
    }
}

impl Api {
    /// One request: the answer's JSON, or the error the service names.
    async fn send(&self, request: reqwest::RequestBuilder) -> Result<Value> {
        let response = request.send().await.map_err(|error| {
            tracing::debug!(target: super::TARGET, error = %error.without_url(), "the service can't be reached");
            ConnectError::offline()
        })?;
        let status = response.status();
        let date = response.headers().get("date").and_then(|value| value.to_str().ok());
        let date = date.and_then(|text| DateTime::parse_from_rfc2822(text).ok()).map(|date| date.timestamp());
        let mut bytes = Vec::new();
        let mut stream = response.bytes_stream();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|_| ConnectError::offline())?;
            if bytes.len() + chunk.len() > MAX_ANSWER {
                return Err(unexpected("an answer that is too large"));
            }
            bytes.extend_from_slice(&chunk);
        }
        let body = if bytes.is_empty() { Value::Null } else { serde_json::from_slice(&bytes).unwrap_or(Value::Null) };
        if status.is_success() {
            return Ok(body);
        }
        match error_code(&body) {
            // The signature is from another time than the service's.
            Some(code) if code == "expired" && status == StatusCode::UNAUTHORIZED => {
                if let Some(date) = date {
                    self.drift.store(date - Utc::now().timestamp(), Ordering::Relaxed);
                }
                Err(ConnectError::new("clock"))
            }
            Some(code) => Err(ConnectError::new(code)),
            // A proxy's or a broken service's own page.
            None if status.is_server_error() || status == StatusCode::TOO_MANY_REQUESTS => Err(ConnectError::offline()),
            None => Err(unexpected("an error without a code")),
        }
    }

    /// A signed call. One that is refused for its time is signed once more with the service's.
    async fn signed(&self, caller: &Caller<'_>, method: Method, path: &str, body: Option<Value>) -> Result<Value> {
        let url = Url::parse(&format!("{}{path}", caller.base)).map_err(|_| unexpected("an address that isn't one"))?;
        let body = body.map(|body| body.to_string()).unwrap_or_default();
        let before = self.drift.load(Ordering::Relaxed);
        match self.signed_once(caller, &method, &url, &body, before).await {
            Err(error) if error.code == "clock" => {
                let now = self.drift.load(Ordering::Relaxed);
                if now == before {
                    return Err(error);
                }
                tracing::warn!(target: super::TARGET, seconds = now, "this computer's clock is off; signing with the service's");
                self.signed_once(caller, &method, &url, &body, now).await
            }
            other => other,
        }
    }

    async fn signed_once(&self, caller: &Caller<'_>, method: &Method, url: &Url, body: &str, drift: i64) -> Result<Value> {
        let seconds = Utc::now().timestamp() + drift;
        let hash: String = Sha256::digest(body.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect();
        let path = match url.query() {
            Some(query) => format!("{}?{query}", url.path()),
            None => url.path().to_string(),
        };
        let origin = url.origin().ascii_serialization();
        let message = [SIGNATURE_DOMAIN, format!("{origin}\n{method}\n{path}\n{seconds}\n{hash}").as_bytes()].concat();
        let signature = URL_SAFE_NO_PAD.encode(caller.keys.sign(&message));
        let mut request = self
            .http
            .request(method.clone(), url.clone())
            .header("authorization", format!("Kybern1 {}.{}.{seconds}.{signature}", caller.account, caller.machine_id));
        if !body.is_empty() {
            request = request.header("content-type", "application/json").body(body.to_string());
        }
        self.send(request).await
    }

    // ---- signing in ----

    pub async fn login(&self, base: &str, name: &str, way: Way) -> Result<Login> {
        #[derive(Deserialize)]
        struct Answer {
            login_id: String,
            secret: String,
            url: String,
            code: String,
            expires_at: DateTime<Utc>,
        }
        let body = match way {
            Way::Desktop { port } => json!({ "name": name, "way": "desktop", "port": port }),
            Way::Link => json!({ "name": name, "way": "link" }),
        };
        let answer: Answer = read(self.send(self.http.post(format!("{base}/v1/logins")).json(&body)).await?)?;
        let wrong = || unexpected("a sign-in");
        Ok(Login {
            id: token(answer.login_id).filter(|id| !id.contains(['/', '.', '=', '+', ':'])).ok_or_else(wrong)?,
            secret: token(answer.secret).ok_or_else(wrong)?,
            url: own_url(&answer.url, base, false).ok_or_else(wrong)?,
            code: login_code(&answer.code).then_some(answer.code).ok_or_else(wrong)?,
            expires_at: answer.expires_at,
        })
    }

    /// Listen for what happens to a sign-in by link.
    pub async fn wait(&self, base: &str, login: &Login) -> Result<LoginSocket> {
        let address = format!("{}/v1/logins/{}/wait", base.replacen("http", "ws", 1), login.id);
        let mut request = address.into_client_request().map_err(|_| unexpected("an address that isn't one"))?;
        let bearer = format!("Bearer {}", login.secret).parse().map_err(|_| unexpected("a sign-in"))?;
        request.headers_mut().insert("authorization", bearer);
        let limits = tungstenite::protocol::WebSocketConfig::default().max_message_size(Some(MAX_ANSWER)).max_frame_size(Some(MAX_ANSWER));
        let connecting = tokio_tungstenite::connect_async_with_config(request, Some(limits), true);
        match tokio::time::timeout(CALL_TIMEOUT, connecting).await {
            Ok(Ok((socket, _))) => Ok(LoginSocket(socket)),
            Ok(Err(tungstenite::Error::Http(response))) => {
                let body = response.body().as_deref().and_then(|body| serde_json::from_slice(body).ok()).unwrap_or(Value::Null);
                Err(error_code(&body).map(ConnectError::new).unwrap_or_else(ConnectError::offline))
            }
            _ => Err(ConnectError::offline()),
        }
    }

    /// Join with the code GitHub's answer made. It may be asked again with the same one.
    pub async fn finish(&self, base: &str, login: &Login, code: &str, join: &Join) -> Result<Finished> {
        #[derive(Deserialize)]
        struct Waiting {
            code: String,
            machines: Vec<String>,
        }
        let request = self.http.post(format!("{base}/v1/logins/{}/finish", login.id)).bearer_auth(&login.secret);
        let body = self.send(request.json(&json!({ "code": code, "join": join }))).await?;
        if body.get("waiting") != Some(&json!(true)) {
            return read(body).map(Finished::Joined);
        }
        let Waiting { code, machines } = read(body)?;
        if code.len() != 4 || !code.bytes().all(|byte| byte.is_ascii_digit()) {
            return Err(unexpected("a code to compare"));
        }
        let machines = machines.iter().take(32).map(|name| directory::clean_name(name, "Computer")).collect();
        Ok(Finished::Waiting { code, machines })
    }

    pub async fn cancel_login(&self, base: &str, login: &Login) -> Result<()> {
        self.send(self.http.delete(format!("{base}/v1/logins/{}", login.id)).bearer_auth(&login.secret)).await.map(|_| ())
    }

    pub async fn redeem(&self, base: &str, invite: &str, join: &Join) -> Result<Joined> {
        let body = json!({ "invite": invite, "join": join });
        read(self.send(self.http.post(format!("{base}/v1/invites/redeem")).json(&body)).await?)
    }

    // ---- signed in ----

    pub async fn directory(&self, caller: &Caller<'_>) -> Result<Value> {
        self.signed(caller, Method::GET, "/v1/directory", None).await
    }

    pub async fn invite(&self, caller: &Caller<'_>, kind: &str) -> Result<Invite> {
        #[derive(Deserialize)]
        struct Answer {
            invite: String,
            expires_at: DateTime<Utc>,
        }
        let answer: Answer = read(self.signed(caller, Method::POST, "/v1/invites", Some(json!({ "for": kind }))).await?)?;
        Ok(Invite { invite: token(answer.invite).ok_or_else(|| unexpected("an invite"))?, expires_at: answer.expires_at })
    }

    /// A ticket for this machine's own link, or to reach `host`.
    pub async fn ticket(&self, caller: &Caller<'_>, host: Option<&str>) -> Result<Ticket> {
        #[derive(Deserialize)]
        struct Answer {
            url: String,
            ticket: String,
            #[serde(default)]
            directory: Option<Value>,
        }
        let wanted = match host {
            Some(host) => json!({ "host": host }),
            None => json!({ "link": true }),
        };
        let answer: Answer = read(self.signed(caller, Method::POST, "/v1/tickets", Some(wanted)).await?)?;
        let wrong = || unexpected("a ticket");
        Ok(Ticket {
            url: own_url(&answer.url, caller.base, true).ok_or_else(wrong)?,
            ticket: token(answer.ticket).filter(|ticket| !ticket.contains([':', '/', '=', '+'])).ok_or_else(wrong)?,
            directory: answer.directory.filter(Value::is_object),
        })
    }

    pub async fn rename(&self, caller: &Caller<'_>, name: &str) -> Result<()> {
        self.signed(caller, Method::PATCH, "/v1/self", Some(json!({ "name": name }))).await.map(|_| ())
    }

    /// Take a machine (`machines`) or a device (`devices`) off the account.
    pub async fn remove(&self, caller: &Caller<'_>, list: &str, id: &str) -> Result<()> {
        self.signed(caller, Method::DELETE, &format!("/v1/{list}/{id}"), None).await.map(|_| ())
    }

    /// Answer for a computer that waits to be added.
    pub async fn decide(&self, caller: &Caller<'_>, id: &str, code: &str, allow: bool) -> Result<()> {
        let body = json!({ "code": code, "allow": allow });
        self.signed(caller, Method::POST, &format!("/v1/waiting/{id}"), Some(body)).await.map(|_| ())
    }

    /// Somebody allowed an entry of `list` here that nobody had vouched for: the other computers needn't ask about it.
    pub async fn confirm(&self, caller: &Caller<'_>, list: &str, id: &str) -> Result<()> {
        self.signed(caller, Method::POST, &format!("/v1/{list}/{id}/confirm"), None).await.map(|_| ())
    }

    pub async fn delete_account(&self, caller: &Caller<'_>) -> Result<()> {
        self.signed(caller, Method::DELETE, "/v1/account", None).await.map(|_| ())
    }
}

fn read<T: DeserializeOwned>(body: Value) -> Result<T> {
    serde_json::from_value(body).map_err(|_| unexpected("an answer of another shape"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_secure_addresses_are_talked_to() {
        assert_eq!(base("https://connect.example.com/", false).as_deref(), Some("https://connect.example.com"));
        assert_eq!(base("http://127.0.0.1:8787", true).as_deref(), Some("http://127.0.0.1:8787"));
        for address in [
            "http://127.0.0.1:8787",
            "http://connect.example.com",
            "https://user:pass@example.com",
            "https://example.com/?x=1",
            "https://example.com/#x",
            "file:///etc/passwd",
            "connect.example.com",
            "",
        ] {
            assert_eq!(base(address, false), None, "{address}");
        }
        assert_eq!(base("http://example.com", true), None, "http is for this computer alone");
    }

    #[test]
    fn pages_and_sockets_are_the_services_own() {
        let base = "https://connect.example.com";
        assert!(own_url("https://connect.example.com/login/1", base, false).is_some());
        assert!(own_url("wss://connect.example.com/v1/relay", base, true).is_some());
        for (url, socket) in [
            ("https://evil.example.com/login/1", false),
            ("http://connect.example.com/login/1", false),
            ("javascript:alert(1)", false),
            ("https://connect.example.com:8443/login/1", false),
            ("ws://connect.example.com/v1/relay", true),
            ("https://connect.example.com/v1/relay", true),
        ] {
            assert_eq!(own_url(url, base, socket), None, "{url}");
        }
    }

    #[test]
    fn codes_and_tokens_cannot_carry_anything_else() {
        assert!(login_code("AB12-CD34"));
        for code in ["ab12-CD34", "AB12CD34", "AB12-CD3\u{1b}", "AB12-CD345", ""] {
            assert!(!login_code(code), "{code:?}");
        }
        assert!(token("abc.DEF_-".into()).is_some());
        for text in ["", "a b", "a\r\nx: y", "a,b"] {
            assert_eq!(token(text.into()), None, "{text:?}");
        }
        assert_eq!(error_code(&json!({ "error": { "code": "used" } })).as_deref(), Some("used"));
        assert_eq!(error_code(&json!({ "error": { "code": "<b>no</b>" } })), None);
    }
}
