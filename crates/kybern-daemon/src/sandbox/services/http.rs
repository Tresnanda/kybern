//! The HTTP both sandbox services share: one JSON request with a deadline and a size limit, repeated only
//! when that is safe, and a [`Failure`] whose text never holds a key or a link token.

use std::time::Duration;

use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use reqwest::{Method, StatusCode};
use serde_json::Value;
use zeroize::Zeroizing;

/// The most a service's answer may hold. Both cap a command's output well below it.
const MAX_BODY: usize = 32 * 1024 * 1024;
/// The most of a service's own message kept for Show details.
const MAX_MESSAGE: usize = 2000;
/// A wait a service asks for is honoured here only when it is this short; a longer one is the caller's to plan.
const LONGEST_RETRY_WAIT: Duration = Duration::from_secs(5);
const ATTEMPTS: u32 = 3;

/// A service's API key. `Debug` prints nothing of it, and it is wiped when dropped.
#[derive(Clone)]
pub struct ApiKey(Zeroizing<String>);

impl ApiKey {
    /// The key as it was pasted, without the spaces and line breaks a paste brings.
    pub fn new(pasted: &str) -> Self {
        Self(Zeroizing::new(pasted.trim().to_string()))
    }

    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Debug for ApiKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("ApiKey(<redacted>)")
    }
}

/// What a service's refusal means, whichever service said it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FailureKind {
    /// The key is unknown, revoked or not a key at all.
    KeyRefused,
    KeyExpired,
    /// The key works but may not do this.
    KeyLimited,
    /// The account has no money or hours left, or a payment is missing.
    OutOfCredit,
    /// The plan doesn't include this, or allows no more of it.
    PlanLimit,
    SizeNotAllowed,
    SystemNotAllowed,
    SystemLimit,
    /// Too many starts or requests just now. It works again after `retry_after`.
    RateLimited,
    /// The service put the box to sleep by itself, and doesn't wake it before `retry_after`.
    Paused,
    /// The same, because the box ran for as long as it may at a time.
    RunLimit,
    /// The service has no machine free.
    NoCapacity,
    /// Nor will it have one for this account.
    NoPlace,
    /// The box doesn't exist any more.
    BoxGone,
    /// The service didn't answer, or failed on its side.
    Unreachable,
    /// The box is busy with another change, or not in a state that allows this one.
    Conflict,
    /// Anything else: Kybern asked for something the service won't do.
    Rejected,
}

/// A refused or failed call. `message` is the service's own text with its code and request id, for Show details.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Failure {
    pub kind: FailureKind,
    /// The service's machine-readable code, or empty when it sent none.
    pub code: String,
    pub message: String,
    pub retry_after: Option<Duration>,
    /// The service promises that nothing happened and the same call can be sent again.
    pub retryable: bool,
}

impl std::fmt::Display for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for Failure {}

impl Failure {
    pub fn new(kind: FailureKind, code: &str, message: impl Into<String>) -> Self {
        Self { kind, code: code.into(), message: message.into(), retry_after: None, retryable: false }
    }
}

/// How the two services differ on the wire.
#[derive(Debug, Clone, Copy)]
pub struct Dialect {
    /// The service's name, for messages.
    pub label: &'static str,
    /// Reads an error answer: its status and JSON body (null when it wasn't JSON).
    pub read_error: fn(StatusCode, &Value) -> Failure,
}

/// Whether a call may be sent twice.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Repeat {
    /// A read, a change that ends the same twice, or one with an idempotency key.
    Safe,
    /// Only when the service says that nothing happened.
    OnlyIfNotRun,
}

#[derive(Clone)]
pub struct Http {
    client: reqwest::Client,
    base: String,
    key: ApiKey,
    /// Off: `key` is a secret that goes in a call's body, and is only kept out of messages here.
    sends_key: bool,
    dialect: Dialect,
    /// The pause between attempts when the service names none. Zero in tests.
    pause: Duration,
}

impl std::fmt::Debug for Http {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Http").field("base", &self.base).field("service", &self.dialect.label).finish_non_exhaustive()
    }
}

pub struct Call<'a> {
    pub method: Method,
    /// Below the base address, starting with `/`. Ids in it go through [`segment`].
    pub path: String,
    pub query: Vec<(&'a str, String)>,
    pub body: Option<Value>,
    pub headers: Vec<(&'static str, String)>,
    pub timeout: Duration,
    pub repeat: Repeat,
}

impl<'a> Call<'a> {
    pub fn new(method: Method, path: impl Into<String>) -> Self {
        let repeat = if method == Method::GET { Repeat::Safe } else { Repeat::OnlyIfNotRun };
        Self { method, path: path.into(), query: vec![], body: None, headers: vec![], timeout: Duration::from_secs(30), repeat }
    }

    pub fn get(path: impl Into<String>) -> Self {
        Self::new(Method::GET, path)
    }

    pub fn post(path: impl Into<String>, body: Value) -> Self {
        Self::new(Method::POST, path).json(body)
    }

    pub fn json(mut self, body: Value) -> Self {
        self.body = Some(body);
        self
    }

    pub fn query(mut self, name: &'a str, value: impl Into<String>) -> Self {
        self.query.push((name, value.into()));
        self
    }

    pub fn header(mut self, name: &'static str, value: impl Into<String>) -> Self {
        self.headers.push((name, value.into()));
        self
    }

    pub fn timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    /// The call ends the same when it is sent twice.
    pub fn repeatable(mut self) -> Self {
        self.repeat = Repeat::Safe;
        self
    }

    /// Repeatable because every send carries `key`, by which the service knows a repeat.
    pub fn idempotent(self, key: impl Into<String>) -> Self {
        self.header("idempotency-key", key).repeatable()
    }
}

/// `id` as one path segment: an id from a service or the store can't reach another address.
pub fn segment(id: &str) -> Result<&str, Failure> {
    let plain = !id.is_empty() && id.len() <= 128 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    if plain { Ok(id) } else { Err(Failure::new(FailureKind::Rejected, "", "That is not a sandbox id.")) }
}

impl Http {
    pub fn new(base: &str, key: ApiKey, dialect: Dialect, pause: Duration) -> Self {
        // Never follows a redirect: it would carry the key to an address nobody chose.
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(15))
            .user_agent(concat!("kybernd/", env!("CARGO_PKG_VERSION")))
            .build()
            .unwrap_or_default();
        Self { client, base: base.trim_end_matches('/').to_string(), key, sends_key: true, dialect, pause }
    }

    /// For calls without a key, which [`Http::clean`] keeps `secret` out of.
    pub fn without_key(&self, secret: ApiKey) -> Self {
        Self { key: secret, sends_key: false, ..self.clone() }
    }

    pub fn key(&self) -> &ApiKey {
        &self.key
    }

    pub fn pause(&self) -> Duration {
        self.pause
    }

    fn headers(&self, call: &Call<'_>) -> Result<HeaderMap, Failure> {
        let mut headers = HeaderMap::new();
        if self.sends_key {
            let mut bearer = HeaderValue::from_str(&format!("Bearer {}", self.key.expose()))
                .ok()
                .filter(|_| !self.key.expose().is_empty())
                .ok_or_else(|| Failure::new(FailureKind::KeyRefused, "", "The pasted text is not an API key."))?;
            bearer.set_sensitive(true);
            headers.insert(reqwest::header::AUTHORIZATION, bearer);
        }
        for (name, value) in &call.headers {
            let value = HeaderValue::from_str(value)
                .map_err(|_| Failure::new(FailureKind::Rejected, "", format!("The {name} header can't hold that value.")))?;
            headers.insert(HeaderName::from_static(name), value);
        }
        Ok(headers)
    }

    /// Send `call` and read its JSON answer (null for an empty one).
    pub async fn send(&self, call: Call<'_>) -> Result<Value, Failure> {
        let headers = self.headers(&call)?;
        let mut attempt = 1;
        loop {
            let failure = match self.once(&call, &headers).await {
                Ok(value) => return Ok(value),
                Err(failure) => failure,
            };
            let transient = failure.retryable || (call.repeat == Repeat::Safe && failure.kind == FailureKind::Unreachable);
            let wait = failure.retry_after.unwrap_or(self.pause * attempt);
            if !transient || attempt == ATTEMPTS || wait > LONGEST_RETRY_WAIT {
                return Err(failure);
            }
            tracing::debug!(target: "kybern::sandbox", service = self.dialect.label, code = %failure.code, attempt, "sending a request again");
            tokio::time::sleep(wait).await;
            attempt += 1;
        }
    }

    async fn once(&self, call: &Call<'_>, headers: &HeaderMap) -> Result<Value, Failure> {
        let mut request =
            self.client.request(call.method.clone(), format!("{}{}", self.base, call.path)).headers(headers.clone()).timeout(call.timeout);
        if !call.query.is_empty() {
            request = request.query(&call.query);
        }
        if let Some(body) = &call.body {
            request = request.json(body);
        }
        let mut response = request.send().await.map_err(|error| self.unreachable(error))?;
        let status = response.status();
        let retry_after = response
            .headers()
            .get(reqwest::header::RETRY_AFTER)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.trim().parse().ok())
            .map(Duration::from_secs);
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|error| self.unreachable(error))? {
            if body.len() + chunk.len() > MAX_BODY {
                return Err(Failure::new(
                    FailureKind::Rejected,
                    "",
                    format!("{} sent a longer answer than Kybern reads.", self.dialect.label),
                ));
            }
            body.extend_from_slice(&chunk);
        }
        let json: Option<Value> = if body.is_empty() { Some(Value::Null) } else { serde_json::from_slice(&body).ok() };
        if status.is_success() {
            return json.ok_or_else(|| {
                Failure::new(
                    FailureKind::Unreachable,
                    "",
                    format!("{} sent an answer that isn't JSON (HTTP {status}).", self.dialect.label),
                )
            });
        }
        Err(self.refusal(status, &json.unwrap_or(Value::Null), retry_after))
    }

    /// The failure in an error answer, or in one a service put inside a successful answer.
    pub fn refusal(&self, status: StatusCode, body: &Value, retry_after: Option<Duration>) -> Failure {
        let mut failure = (self.dialect.read_error)(status, body);
        failure.retry_after = failure.retry_after.or(retry_after);
        failure.message = self.clean(&format!("{}: {}", self.dialect.label, failure.message));
        failure
    }

    fn unreachable(&self, error: reqwest::Error) -> Failure {
        // The address is left out: a private link's holds its token.
        let error = error.without_url();
        let mut text = error.to_string();
        let mut source = std::error::Error::source(&error);
        while let Some(cause) = source {
            text = format!("{text}: {cause}");
            source = cause.source();
        }
        Failure::new(FailureKind::Unreachable, "", self.clean(&format!("{} didn't answer: {text}", self.dialect.label)))
    }

    /// `text` for a person: without this key, without anything that looks like a credential, and not endless.
    pub fn clean(&self, text: &str) -> String {
        let text = match self.key.expose() {
            "" => text.to_string(),
            key => text.replace(key, "[removed]"),
        };
        let mut text = redact(&text);
        if text.len() > MAX_MESSAGE {
            let end = (0..=MAX_MESSAGE).rev().find(|end| text.is_char_boundary(*end)).unwrap_or(0);
            text.truncate(end);
            text.push('…');
        }
        text
    }
}

/// `text` without what looks like either service's keys and link tokens.
pub fn redact(text: &str) -> String {
    const STARTS: [&str; 10] = ["_token=", "_port_auth=", "Bearer ", "boat_", "box_", "bsh_", "ibk_", "iba_", "iboa_", "ibp_"];
    // A code such as `boat_starting` shares a key's start; no key is that short.
    const SHORTEST_KEY: usize = 16;
    let secret = |c: char| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | '~' | '+' | '/' | '=' | '%');
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some((at, start)) = STARTS.iter().filter_map(|start| rest.find(start).map(|at| (at, *start))).min_by_key(|(at, _)| *at) {
        let value = at + start.len();
        let end = rest[value..].find(|c| !secret(c)).map_or(rest.len(), |len| value + len);
        let always = start.ends_with('=') || start.ends_with(' ');
        out.push_str(&rest[..value]);
        if end > value && (always || end - value >= SHORTEST_KEY) {
            out.push_str("[removed]");
        } else {
            out.push_str(&rest[value..end]);
        }
        rest = &rest[end..];
    }
    out.push_str(rest);
    out
}
