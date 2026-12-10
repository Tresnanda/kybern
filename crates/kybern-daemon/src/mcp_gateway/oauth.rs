//! Kybern signs agents' MCP servers in itself and keeps the tokens in its secret store (T3's
//! `McpClientOAuth`, with #51838's `offline_access`). Only the relay reads them, to add them to the
//! upstream request; they never reach provider config, logs, transcripts or tool output.
//!
//! The flow: RFC 9728 resource metadata, then RFC 8414 / OpenID authorization server metadata; dynamic
//! client registration (RFC 7591) unless the server names a client the user registered; PKCE (S256) with a
//! loopback redirect (RFC 8252) that the daemon catches itself or the user pastes back; refresh before
//! expiry. A client secret goes only where the user's settings trust.
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use kybern_protocol::McpOAuthConfig;
use rand::RngExt;
use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

const REFRESH_MARGIN: Duration = Duration::from_secs(5 * 60);
const PENDING_TTL: Duration = Duration::from_secs(10 * 60);
const DISCOVERY_TTL: Duration = Duration::from_secs(10 * 60);
/// Metadata and token responses are small JSON; a larger body is not one Kybern will hold.
const MAX_RESPONSE_BYTES: usize = 256 * 1024;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
/// RFC 6749 token error codes; anything else an upstream sends is not shown.
const OAUTH_ERROR_CODES: &[&str] = &[
    "invalid_request",
    "invalid_client",
    "invalid_grant",
    "unauthorized_client",
    "unsupported_grant_type",
    "invalid_scope",
    "access_denied",
    "server_error",
    "temporarily_unavailable",
];

/// Safe to show: never carries a URL with a code, a token or a secret.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OAuthError {
    pub server: String,
    pub detail: String,
    /// Kybern refused where the server sends its sign-in.
    pub untrusted: bool,
    /// The authorization server refused the grant; retrying won't help.
    pub rejected: bool,
}

impl std::fmt::Display for OAuthError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.detail)
    }
}

impl std::error::Error for OAuthError {}

/// The server a sign-in is for: its name, address and the OAuth client the user configured, with any
/// client secret already read from the secret store, and which of its accounts (D10).
#[derive(Debug, Clone, PartialEq)]
pub struct OAuthServer {
    pub name: String,
    pub url: String,
    pub oauth: Option<McpOAuthConfig>,
    /// Absent: the first account, whose grant is kept where a server without accounts kept it.
    pub account: Option<String>,
}

impl OAuthServer {
    /// The same server, another of its accounts.
    pub fn for_account(&self, account: Option<&str>) -> Self {
        Self { account: account.map(str::to_string), ..self.clone() }
    }
}

/// A client the user configured in settings rather than one registered on the fly.
struct ManualClient<'a> {
    client_id: &'a str,
    secret: Option<&'a str>,
    issuer: Option<&'a str>,
    token_endpoint: Option<&'a str>,
}

impl OAuthServer {
    fn manual(&self) -> Option<ManualClient<'_>> {
        match &self.oauth {
            Some(McpOAuthConfig::Manual { client_id, client_secret, issuer, token_endpoint }) => Some(ManualClient {
                client_id: client_id.as_str(),
                secret: client_secret.as_ref().map(|secret| secret.value.as_str()).filter(|secret| !secret.is_empty()),
                issuer: issuer.as_deref(),
                token_endpoint: token_endpoint.as_deref(),
            }),
            _ => None,
        }
    }

    fn configured_secret(&self) -> Option<&str> {
        self.manual().and_then(|manual| manual.secret)
    }

    fn fail(&self, detail: impl Into<String>) -> OAuthError {
        OAuthError { server: self.name.clone(), detail: detail.into(), untrusted: false, rejected: false }
    }

    fn refuse_trust(&self) -> OAuthError {
        OAuthError {
            server: self.name.clone(),
            detail: format!(
                "{} sends its sign-in to a server it doesn't trust. Set its OAuth issuer and token endpoint to trust them.",
                self.name
            ),
            untrusted: true,
            rejected: false,
        }
    }
}

/// Where Kybern may send an upstream credential: HTTPS anywhere, plain HTTP only to this machine. A URL with
/// userinfo is refused, since it would turn into another credential.
pub fn parse_credential_destination(text: &str) -> Option<Url> {
    let url = Url::parse(text).ok()?;
    if !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    match url.scheme() {
        "https" => Some(url),
        "http" if is_loopback_host(url.host_str()?) => Some(url),
        _ => None,
    }
}

fn is_loopback_host(host: &str) -> bool {
    let host = host.trim_start_matches('[').trim_end_matches(']');
    if host == "localhost" || host.ends_with(".localhost") {
        return true;
    }
    match host.parse::<std::net::IpAddr>() {
        Ok(std::net::IpAddr::V4(ip)) => ip.is_loopback(),
        Ok(std::net::IpAddr::V6(ip)) => ip.is_loopback(),
        Err(_) => false,
    }
}

/// Equal as identifiers: RFC 8414 and 9728 compare them exactly, a trailing slash aside.
fn same_identifier(left: &str, right: &str) -> bool {
    left.trim_end_matches('/') == right.trim_end_matches('/')
}

fn origin(url: &str) -> Option<String> {
    Url::parse(url).ok().map(|url| url.origin().ascii_serialization())
}

/// Where a client from settings may sign in: the issuer pinned in settings, else, when it has a secret,
/// only the server's own origin. Discovery alone never decides where a secret goes.
fn configured_issuer_allowed(server: &OAuthServer, issuer: &str) -> bool {
    if let Some(pinned) = server.manual().and_then(|manual| manual.issuer) {
        return same_identifier(pinned, issuer);
    }
    if server.configured_secret().is_none() {
        return true;
    }
    origin(issuer).is_some() && origin(issuer) == origin(&server.url)
}

/// A client secret from settings goes only to the issuer's own origin or the exact endpoint pinned in
/// settings. Without one, everything sent there came from that issuer, so its verified metadata is trusted.
fn token_endpoint_trusted(server: &OAuthServer, issuer: &str, endpoint: &str) -> bool {
    if let Some(pinned) = server.manual().and_then(|manual| manual.token_endpoint) {
        return Url::parse(pinned).is_ok_and(|pinned| pinned.as_str() == endpoint);
    }
    if server.configured_secret().is_none() {
        return true;
    }
    origin(endpoint).is_some() && origin(endpoint) == origin(issuer)
}

/// A grant serves the client and endpoints it was issued for: a settings change of client, issuer or
/// token endpoint retires it before anything is sent with it.
fn grant_matches(server: &OAuthServer, configured_client: bool, client_id: &str, issuer: &str, token_endpoint: &str) -> bool {
    if !token_endpoint_trusted(server, issuer, token_endpoint) {
        return false;
    }
    match server.manual() {
        None => !configured_client,
        Some(manual) => configured_client && manual.client_id == client_id && configured_issuer_allowed(server, issuer),
    }
}

#[derive(Debug, Clone, PartialEq)]
struct Discovery {
    issuer: String,
    authorization_endpoint: String,
    token_endpoint: String,
    registration_endpoint: Option<String>,
    scopes: Vec<String>,
    /// OpenID's user info, on the issuer's own origin: where an account's label comes from when the token
    /// response carries no ID token.
    userinfo_endpoint: Option<String>,
    /// The authorization server lists `offline_access` (T3 #51838, SEP-2207).
    offline_access: bool,
    basic_auth_only: bool,
}

fn discovery_from(issuer: &str, resource: Option<&Map<String, Value>>, server: Option<&Map<String, Value>>) -> Option<Discovery> {
    // The metadata must name the issuer it was fetched for (RFC 8414 §3.3).
    let named = server?.get("issuer")?.as_str()?;
    if !same_identifier(named, issuer) {
        return None;
    }
    let server = server?;
    // Codes, verifiers, secrets and refresh tokens go to these, so each must pass the same policy as the server.
    let endpoint = |key: &str| server.get(key).and_then(Value::as_str).and_then(parse_credential_destination).map(|url| url.to_string());
    let strings = |value: Option<&Value>| -> Vec<String> {
        value
            .and_then(Value::as_array)
            .map(|items| items.iter().filter_map(|item| item.as_str().map(str::to_string)).collect())
            .unwrap_or_default()
    };
    let methods = server.get("token_endpoint_auth_methods_supported");
    let basic_auth_only = match methods.and_then(Value::as_array) {
        // RFC 8414 §2: without the list, the server takes `client_secret_basic`.
        None => methods.is_none(),
        Some(list) => {
            let has = |name: &str| list.iter().any(|item| item.as_str() == Some(name));
            has("client_secret_basic") && !has("client_secret_post")
        }
    };
    Some(Discovery {
        issuer: issuer.to_string(),
        authorization_endpoint: endpoint("authorization_endpoint")?,
        token_endpoint: endpoint("token_endpoint")?,
        registration_endpoint: endpoint("registration_endpoint"),
        // The access token goes there, so only to the issuer itself.
        userinfo_endpoint: endpoint("userinfo_endpoint").filter(|url| origin(url).is_some() && origin(url) == origin(issuer)),
        scopes: strings(resource.and_then(|resource| resource.get("scopes_supported"))),
        offline_access: strings(server.get("scopes_supported")).iter().any(|scope| scope == "offline_access"),
        basic_auth_only,
    })
}

/// A grant as stored. Only a secret the server issued at registration is kept here; a configured
/// client's secret stays in settings.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredToken {
    access_token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    refresh_token: Option<String>,
    /// Epoch milliseconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    expires_at: Option<i64>,
    token_endpoint: String,
    client_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    issued_client_secret: Option<String>,
    #[serde(default)]
    configured_client: bool,
    issuer: String,
    #[serde(default)]
    basic_auth: bool,
    resource: String,
    /// The server's URL when it was signed in; a changed URL needs a new sign-in.
    url: String,
}

/// A client the server registered for Kybern on the fly (RFC 7591). Every account of the server signs in with it
/// (design §10), as long as the sign-in comes back to the same loopback address.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Registration {
    client_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    issued_client_secret: Option<String>,
    redirect_uri: String,
    issuer: String,
}

/// What the token response or the issuer's user info says about who signed in, for the account's label.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Identity {
    pub email: Option<String>,
    pub name: Option<String>,
}

impl Identity {
    fn from_claims(claims: &Map<String, Value>) -> Option<Self> {
        let text = |key: &str| {
            claims
                .get(key)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty() && value.len() <= 200)
                .map(str::to_string)
        };
        let identity = Self {
            email: text("email"),
            name: text("name").or_else(|| text("preferred_username")).or_else(|| text("login")).or_else(|| text("username")),
        };
        (identity.email.is_some() || identity.name.is_some()).then_some(identity)
    }

    /// The label an account starts with: the email, else the name.
    pub fn label(&self) -> Option<String> {
        self.email.clone().or_else(|| self.name.clone())
    }
}

/// The claims of an ID token, read without checking its signature: it came straight from the token endpoint
/// over the connection Kybern opened, and only names the account.
fn id_token_claims(token: &str) -> Option<Map<String, Value>> {
    let payload = token.split('.').nth(1)?;
    let bytes = URL_SAFE_NO_PAD.decode(payload.trim_end_matches('=')).ok()?;
    serde_json::from_slice::<Value>(&bytes).ok()?.as_object().cloned()
}

/// A token endpoint's answer.
struct Granted {
    access: String,
    refresh: Option<String>,
    expires: Option<i64>,
    identity: Option<Identity>,
}

struct Pending {
    started: Instant,
    configured_client: bool,
    state: String,
    verifier: String,
    redirect_uri: String,
    client_id: String,
    issued_client_secret: Option<String>,
    discovery: Discovery,
    url: String,
}

/// Where grants are kept: the daemon's secret store, or memory in tests.
pub trait TokenStore: Send + Sync {
    fn get(&self, name: &str) -> Option<String>;
    fn set(&self, name: &str, value: &str) -> anyhow::Result<()>;
    fn remove(&self, name: &str) -> anyhow::Result<()>;
    /// The daemon's own secret store, once it is open (several daemons share a process in tests).
    fn attach(&self, _store: crate::secret_store::SecretStore) {}
}

/// The daemon's secret store: the one this daemon opened at start ([`OAuthClient::attach_store`]), else the
/// process's current one.
#[derive(Default)]
pub struct SecretTokens(std::sync::OnceLock<crate::secret_store::SecretStore>);

impl SecretTokens {
    fn store(&self) -> Option<crate::secret_store::SecretStore> {
        self.0.get().cloned().or_else(crate::secret_store::current)
    }
}

impl TokenStore for SecretTokens {
    fn get(&self, name: &str) -> Option<String> {
        self.store()?.get(name).ok().flatten().map(|value| value.expose().to_string())
    }
    fn set(&self, name: &str, value: &str) -> anyhow::Result<()> {
        self.store().ok_or_else(|| anyhow::anyhow!("The secret store isn't available"))?.put(
            name,
            value,
            &crate::secret_store::SecretSource::Local,
        )
    }
    fn remove(&self, name: &str) -> anyhow::Result<()> {
        if let Some(store) = self.store() {
            store.delete(name)?;
        }
        Ok(())
    }
    fn attach(&self, store: crate::secret_store::SecretStore) {
        let _ = self.0.set(store);
    }
}

/// Memory, for tests.
#[cfg(test)]
#[derive(Default)]
pub struct MemoryTokens(pub Mutex<HashMap<String, String>>);

#[cfg(test)]
impl TokenStore for MemoryTokens {
    fn get(&self, name: &str) -> Option<String> {
        self.0.lock().unwrap().get(name).cloned()
    }
    fn set(&self, name: &str, value: &str) -> anyhow::Result<()> {
        self.0.lock().unwrap().insert(name.into(), value.into());
        Ok(())
    }
    fn remove(&self, name: &str) -> anyhow::Result<()> {
        self.0.lock().unwrap().remove(name);
        Ok(())
    }
}

/// What `status` finds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OAuthStatus {
    SignedIn,
    /// It refused an `initialize` without a sign-in, and offers an OAuth sign-in Kybern doesn't hold.
    SignedOut,
    /// It answered without a sign-in. One it offers anyway is optional ([`OAuthClient::offered_sign_in`]).
    Anonymous,
    /// It refused an `initialize` and offers no OAuth sign-in: it wants a key of its own.
    Refused,
    Unreachable,
}

/// A sign-in started: the page to approve on, and the `state` the redirect must carry.
#[derive(Debug, Clone)]
pub struct Started {
    pub authorization_url: String,
    pub state: String,
}

pub struct OAuthClient {
    http: reqwest::Client,
    store: Arc<dyn TokenStore>,
    pending: Mutex<HashMap<String, Arc<Pending>>>,
    discovered: Mutex<HashMap<String, (Instant, Option<Discovery>)>>,
    /// Per server, so one slow sign-in server never holds another's requests.
    locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// Grants a refresh rotated that couldn't be saved yet; they stay authoritative until saved.
    unsaved: Mutex<HashMap<String, StoredToken>>,
    /// Sign-outs per server, so a start that began before one never publishes its attempt.
    sign_outs: Mutex<HashMap<String, u64>>,
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn random_text(bytes: usize) -> String {
    let mut buffer = vec![0u8; bytes];
    rand::rng().fill(&mut buffer[..]);
    URL_SAFE_NO_PAD.encode(buffer)
}

impl OAuthClient {
    pub fn new(store: Arc<dyn TokenStore>) -> Self {
        let http = reqwest::Client::builder()
            // A redirect would carry a code, a token or a secret to an address nobody configured.
            .redirect(reqwest::redirect::Policy::none())
            .timeout(REQUEST_TIMEOUT)
            .build()
            .unwrap_or_default();
        Self {
            http,
            store,
            pending: Mutex::default(),
            discovered: Mutex::default(),
            locks: Mutex::default(),
            unsaved: Mutex::default(),
            sign_outs: Mutex::default(),
        }
    }

    /// Keep grants in this daemon's own secret store.
    pub fn attach_store(&self, store: crate::secret_store::SecretStore) {
        self.store.attach(store);
    }

    /// Name, URL and account: two servers can share a name on different addresses, each with its own grant, and
    /// each account has its own. The grant itself records the client, issuer and token endpoint it was issued
    /// for, and a change of any retires it ([`grant_matches`]). The first account keeps the key a server had
    /// before accounts, so a grant saved then is that account's.
    fn key(server: &OAuthServer) -> String {
        let text = match server.account.as_deref().filter(|account| *account != kybern_protocol::MCP_FIRST_ACCOUNT) {
            None => format!("{}\0{}", server.name, server.url),
            Some(account) => format!("{}\0{}\0{account}", server.name, server.url),
        };
        let digest = Sha256::digest(text.as_bytes());
        format!("mcp.oauth.{}", digest.iter().take(16).map(|byte| format!("{byte:02x}")).collect::<String>())
    }

    /// Where the client registered for a server is kept: one for all its accounts.
    fn registration_key(server: &OAuthServer) -> String {
        let digest = Sha256::digest(format!("{}\0{}", server.name, server.url).as_bytes());
        format!("mcp.oauth-client.{}", digest.iter().take(16).map(|byte| format!("{byte:02x}")).collect::<String>())
    }

    fn registration(&self, server: &OAuthServer) -> Option<Registration> {
        self.store.get(&Self::registration_key(server)).and_then(|text| serde_json::from_str(&text).ok())
    }

    /// The loopback address the server's registered client was registered with: a sign-in that comes back
    /// there reuses that client instead of registering another (design §10).
    pub fn registered_redirect(&self, server: &OAuthServer) -> Option<String> {
        if server.manual().is_some() {
            return None;
        }
        self.registration(server).map(|registration| registration.redirect_uri)
    }

    fn lock_for(&self, key: &str) -> Arc<tokio::sync::Mutex<()>> {
        self.locks.lock().unwrap().entry(key.to_string()).or_default().clone()
    }

    /// Status and a JSON object body, at most [`MAX_RESPONSE_BYTES`].
    async fn send(&self, request: reqwest::RequestBuilder) -> Option<(u16, Option<Map<String, Value>>)> {
        let response = request.header(reqwest::header::ACCEPT, "application/json").send().await.ok()?;
        let status = response.status().as_u16();
        let mut body = Vec::new();
        let mut stream = response;
        while let Ok(Some(chunk)) = stream.chunk().await {
            body.extend_from_slice(&chunk);
            if body.len() > MAX_RESPONSE_BYTES {
                return Some((status, None));
            }
        }
        Some((status, serde_json::from_slice::<Value>(&body).ok().and_then(|value| value.as_object().cloned())))
    }

    async fn metadata(&self, url: &str) -> Option<Map<String, Value>> {
        match self.send(self.http.get(url)).await {
            Some((200, body)) => body,
            _ => None,
        }
    }

    /// A server may name its resource metadata only in the challenge to an unauthenticated request (RFC
    /// 9728 §5.1). Only an address on the server's own origin is followed.
    async fn challenged_metadata(&self, resource: &Url) -> Option<Map<String, Value>> {
        let response = self.http.get(resource.as_str()).send().await.ok()?;
        if response.status().as_u16() != 401 {
            return None;
        }
        let challenge = response.headers().get(reqwest::header::WWW_AUTHENTICATE)?.to_str().ok()?.to_string();
        let lower = challenge.to_ascii_lowercase();
        let at = lower.find("resource_metadata=\"")? + "resource_metadata=\"".len();
        let end = challenge[at..].find('"')? + at;
        let named = parse_credential_destination(&challenge[at..end])?;
        if named.origin() != resource.origin() {
            return None;
        }
        self.metadata(named.as_str()).await
    }

    /// RFC 9728 resource metadata, then RFC 8414 server metadata; `None` when it takes no OAuth.
    async fn discover(&self, url: &str) -> Option<Discovery> {
        if let Some((at, value)) = self.discovered.lock().unwrap().get(url)
            && at.elapsed() < DISCOVERY_TTL
        {
            return value.clone();
        }
        let value = self.discover_now(url).await;
        self.discovered.lock().unwrap().insert(url.to_string(), (Instant::now(), value.clone()));
        value
    }

    async fn discover_now(&self, url: &str) -> Option<Discovery> {
        let resource = parse_credential_destination(url)?;
        let origin = resource.origin().ascii_serialization();
        let path = if resource.path() == "/" { String::new() } else { resource.path().to_string() };
        let mut protected = self.metadata(&format!("{origin}/.well-known/oauth-protected-resource{path}")).await;
        if protected.is_none() {
            protected = self.metadata(&format!("{origin}/.well-known/oauth-protected-resource")).await;
        }
        if protected.is_none() {
            protected = self.challenged_metadata(&resource).await;
        }
        // A resource document naming another resource describes some other server (RFC 9728 §3.3).
        if let Some(named) = protected.as_ref().and_then(|document| document.get("resource")).and_then(Value::as_str)
            && !same_identifier(named, url)
        {
            return None;
        }
        let issuer_text = protected
            .as_ref()
            .and_then(|document| document.get("authorization_servers"))
            .and_then(Value::as_array)
            .and_then(|servers| servers.first())
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or(origin);
        let issuer = parse_credential_destination(&issuer_text)?;
        let issuer_origin = issuer.origin().ascii_serialization();
        let issuer_path = if issuer.path() == "/" { String::new() } else { issuer.path().to_string() };
        let mut server = self.metadata(&format!("{issuer_origin}/.well-known/oauth-authorization-server{issuer_path}")).await;
        if server.is_none() {
            server = self.metadata(&format!("{issuer_origin}/.well-known/openid-configuration{issuer_path}")).await;
        }
        if server.is_none() && !issuer_path.is_empty() {
            // OpenID Connect Discovery appends to an issuer's path instead.
            server = self.metadata(&format!("{issuer_origin}{issuer_path}/.well-known/openid-configuration")).await;
        }
        discovery_from(issuer.as_str(), protected.as_ref(), server.as_ref())
    }

    fn read_stored(&self, server: &OAuthServer) -> Option<StoredToken> {
        let key = Self::key(server);
        let held = self.unsaved.lock().unwrap().get(&key).cloned();
        let stored = held.or_else(|| self.store.get(&key).and_then(|text| serde_json::from_str::<StoredToken>(&text).ok()))?;
        (stored.url == server.url
            && grant_matches(server, stored.configured_client, &stored.client_id, &stored.issuer, &stored.token_endpoint))
        .then_some(stored)
    }

    fn write_stored(&self, server: &OAuthServer, token: &StoredToken) -> anyhow::Result<()> {
        self.store.set(&Self::key(server), &serde_json::to_string(token)?)
    }

    fn forget(&self, server: &OAuthServer) {
        let key = Self::key(server);
        self.unsaved.lock().unwrap().remove(&key);
        let _ = self.store.remove(&key);
    }

    fn client_secret_of(server: &OAuthServer, token: &StoredToken) -> Option<String> {
        token
            .issued_client_secret
            .clone()
            .or_else(|| token.configured_client.then(|| server.configured_secret().map(str::to_string)).flatten())
    }

    async fn token_request(
        &self,
        server: &OAuthServer,
        endpoint: &str,
        mut form: Vec<(&'static str, String)>,
        client_id: &str,
        secret: Option<&str>,
        basic_auth_only: bool,
    ) -> Result<Granted, OAuthError> {
        form.push(("client_id", client_id.to_string()));
        let mut request = self.http.post(endpoint);
        if let Some(secret) = secret {
            if basic_auth_only {
                let user = url_encode(client_id);
                let password = url_encode(secret);
                request = request.basic_auth(user, Some(password));
            } else {
                form.push(("client_secret", secret.to_string()));
            }
        }
        let encoded = form.iter().map(|(key, value)| format!("{}={}", url_encode(key), url_encode(value))).collect::<Vec<_>>().join("&");
        let request = request.header(reqwest::header::CONTENT_TYPE, "application/x-www-form-urlencoded").body(encoded);
        let (status, body) =
            self.send(request).await.ok_or_else(|| server.fail(format!("Couldn't reach {}'s sign-in server.", server.name)))?;
        let body = body.unwrap_or_default();
        if status == 200
            && let Some(access) = body.get("access_token").and_then(Value::as_str)
        {
            let refresh = body.get("refresh_token").and_then(Value::as_str).map(str::to_string);
            let expires = body.get("expires_in").and_then(Value::as_f64).map(|seconds| now_ms() + (seconds * 1000.0) as i64);
            let identity =
                body.get("id_token").and_then(Value::as_str).and_then(id_token_claims).and_then(|claims| Identity::from_claims(&claims));
            return Ok(Granted { access: access.to_string(), refresh, expires, identity });
        }
        // The server's error code only: some descriptions echo the request.
        let code = body.get("error").and_then(Value::as_str).filter(|code| OAUTH_ERROR_CODES.contains(code)).unwrap_or("");
        let detail = if code == "invalid_client" {
            format!("{} didn't accept the client. Check its client ID and secret.", server.name)
        } else if code.is_empty() {
            format!("{} didn't accept the sign-in. Start again.", server.name)
        } else {
            format!("{} didn't accept the sign-in ({code}). Start again.", server.name)
        };
        Err(OAuthError {
            server: server.name.clone(),
            detail,
            untrusted: false,
            rejected: (status == 400 || status == 401) && code == "invalid_grant",
        })
    }

    async fn register(&self, server: &OAuthServer, endpoint: &str, redirect_uri: &str) -> Result<(String, Option<String>), OAuthError> {
        let body = serde_json::json!({
            "client_name": "Kybern",
            "redirect_uris": [redirect_uri],
            "grant_types": ["authorization_code", "refresh_token"],
            "response_types": ["code"],
            "token_endpoint_auth_method": "none",
        });
        let (_, response) = self
            .send(self.http.post(endpoint).json(&body))
            .await
            .ok_or_else(|| server.fail(format!("Couldn't reach {}'s sign-in server.", server.name)))?;
        let response = response.unwrap_or_default();
        let client_id = response
            .get("client_id")
            .and_then(Value::as_str)
            .ok_or_else(|| server.fail(format!("{} didn't register Kybern as a client.", server.name)))?;
        Ok((client_id.to_string(), response.get("client_secret").and_then(Value::as_str).map(str::to_string)))
    }

    /// Start a sign-in that comes back to `redirect_uri` (a loopback address). The page to approve on.
    pub async fn start(&self, server: &OAuthServer, redirect_uri: &str) -> Result<Started, OAuthError> {
        let key = Self::key(server);
        let sign_outs_at_start = self.sign_outs.lock().unwrap().get(&key).copied().unwrap_or(0);
        let discovery =
            self.discover(&server.url).await.ok_or_else(|| server.fail(format!("{} doesn't offer an OAuth sign-in.", server.name)))?;
        if !token_endpoint_trusted(server, &discovery.issuer, &discovery.token_endpoint) {
            return Err(server.refuse_trust());
        }
        let (client_id, issued_client_secret, configured_client) = match server.manual() {
            Some(ManualClient { client_id, .. }) => {
                if !configured_issuer_allowed(server, &discovery.issuer) {
                    return Err(server.refuse_trust());
                }
                (client_id.to_string(), None, true)
            }
            None => match (&discovery.registration_endpoint, self.registration(server)) {
                // Another account registered a client that comes back to this address: it signs in with that one.
                (Some(_), Some(registration))
                    if registration.redirect_uri == redirect_uri && same_identifier(&registration.issuer, &discovery.issuer) =>
                {
                    (registration.client_id, registration.issued_client_secret, false)
                }
                (Some(endpoint), _) => {
                    let (client_id, secret) = self.register(server, endpoint, redirect_uri).await?;
                    let registration = Registration {
                        client_id: client_id.clone(),
                        issued_client_secret: secret.clone(),
                        redirect_uri: redirect_uri.to_string(),
                        issuer: discovery.issuer.clone(),
                    };
                    if let Ok(text) = serde_json::to_string(&registration) {
                        let _ = self.store.set(&Self::registration_key(server), &text);
                    }
                    (client_id, secret, false)
                }
                (None, _) => {
                    return Err(server.fail(format!(
                        "{} needs a client you register with it. Add its client ID (and secret) to the server.",
                        server.name
                    )));
                }
            },
        };
        let verifier = random_text(32);
        let state = random_text(16);
        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
        let mut authorization = Url::parse(&discovery.authorization_endpoint).map_err(|_| server.refuse_trust())?;
        {
            let mut query = authorization.query_pairs_mut();
            query.append_pair("response_type", "code");
            query.append_pair("client_id", &client_id);
            query.append_pair("redirect_uri", redirect_uri);
            query.append_pair("state", &state);
            query.append_pair("code_challenge", &challenge);
            query.append_pair("code_challenge_method", "S256");
            query.append_pair("resource", &server.url);
            if !discovery.scopes.is_empty() {
                let mut scopes = discovery.scopes.clone();
                // Only next to scopes already requested: alone it would replace the issuer's defaults (T3 #51838).
                if discovery.offline_access && !scopes.iter().any(|scope| scope == "offline_access") {
                    scopes.push("offline_access".into());
                }
                query.append_pair("scope", &scopes.join(" "));
            }
            // Google issues a refresh token only when asked for offline access.
            if authorization_host_is_google(&discovery.authorization_endpoint) {
                query.append_pair("access_type", "offline");
                query.append_pair("prompt", "consent");
            }
        }
        // Checked and published with nothing in between, so a sign-out can't land between the two.
        let mut pending = self.pending.lock().unwrap();
        if self.sign_outs.lock().unwrap().get(&key).copied().unwrap_or(0) != sign_outs_at_start {
            return Err(server.fail(format!("Start the sign-in to {} again.", server.name)));
        }
        pending.insert(
            key,
            Arc::new(Pending {
                started: Instant::now(),
                configured_client,
                state: state.clone(),
                verifier,
                redirect_uri: redirect_uri.to_string(),
                client_id,
                issued_client_secret,
                discovery,
                url: server.url.clone(),
            }),
        );
        Ok(Started { authorization_url: authorization.to_string(), state })
    }

    /// Finish a sign-in with the address the browser went to after approving. Who signed in, when the issuer
    /// says (its ID token, else its user info).
    pub async fn complete(&self, server: &OAuthServer, callback_url: &str) -> Result<Option<Identity>, OAuthError> {
        let key = Self::key(server);
        let attempt = self.pending.lock().unwrap().get(&key).cloned();
        let stale = || server.fail(format!("Start the sign-in to {} again.", server.name));
        let Some(attempt) = attempt else { return Err(stale()) };
        if attempt.started.elapsed() > PENDING_TTL
            || attempt.url != server.url
            || !grant_matches(
                server,
                attempt.configured_client,
                &attempt.client_id,
                &attempt.discovery.issuer,
                &attempt.discovery.token_endpoint,
            )
        {
            let mut pending = self.pending.lock().unwrap();
            if pending.get(&key).is_some_and(|current| Arc::ptr_eq(current, &attempt)) {
                pending.remove(&key);
            }
            return Err(stale());
        }
        let callback =
            parse_pasted(callback_url).ok_or_else(|| server.fail("That isn't an address. Paste the whole address from your browser."))?;
        let query = |name: &str| callback.query_pairs().find(|(key, _)| key == name).map(|(_, value)| value.into_owned());
        let base = format!("{}{}", callback.origin().ascii_serialization(), callback.path());
        if !same_redirect(&base, &attempt.redirect_uri) || query("state").as_deref() != Some(attempt.state.as_str()) {
            return Err(server.fail("That address isn't from this sign-in. Paste the address your browser went to after you approved."));
        }
        let Some(code) = query("code") else {
            return Err(server.fail(if query("error").as_deref() == Some("access_denied") {
                format!("The sign-in to {} was declined.", server.name)
            } else {
                format!("{} didn't finish the sign-in. Start again.", server.name)
            }));
        };
        let secret = attempt
            .issued_client_secret
            .clone()
            .or_else(|| attempt.configured_client.then(|| server.configured_secret().map(str::to_string)).flatten());
        let Granted { access, refresh, expires, identity } = self
            .token_request(
                server,
                &attempt.discovery.token_endpoint,
                vec![
                    ("grant_type", "authorization_code".into()),
                    ("code", code),
                    ("redirect_uri", attempt.redirect_uri.clone()),
                    ("code_verifier", attempt.verifier.clone()),
                    ("resource", attempt.url.clone()),
                ],
                &attempt.client_id,
                secret.as_deref(),
                attempt.discovery.basic_auth_only,
            )
            .await?;
        let identity = match identity {
            Some(identity) => Some(identity),
            None => self.user_info(attempt.discovery.userinfo_endpoint.as_deref(), &access).await,
        };
        let grant = StoredToken {
            access_token: access,
            refresh_token: refresh,
            expires_at: expires,
            token_endpoint: attempt.discovery.token_endpoint.clone(),
            client_id: attempt.client_id.clone(),
            issued_client_secret: attempt.issued_client_secret.clone(),
            configured_client: attempt.configured_client,
            issuer: attempt.discovery.issuer.clone(),
            basic_auth: attempt.discovery.basic_auth_only,
            resource: attempt.url.clone(),
            url: attempt.url.clone(),
        };
        // Under the refresh lock: a refresh already running must not overwrite the new grant. The attempt
        // must still be the current one, or a sign-out or a newer sign-in came meanwhile.
        let lock = self.lock_for(&key);
        let _guard = lock.lock().await;
        if !self.pending.lock().unwrap().get(&key).is_some_and(|current| Arc::ptr_eq(current, &attempt)) {
            return Err(stale());
        }
        self.write_stored(server, &grant).map_err(|_| server.fail(format!("Couldn't save the sign-in to {}.", server.name)))?;
        self.unsaved.lock().unwrap().remove(&key);
        let mut pending = self.pending.lock().unwrap();
        if pending.get(&key).is_some_and(|current| Arc::ptr_eq(current, &attempt)) {
            pending.remove(&key);
        }
        Ok(identity)
    }

    /// The issuer's user info for a token (OpenID Connect Core §5.3), when it offers it.
    async fn user_info(&self, endpoint: Option<&str>, access: &str) -> Option<Identity> {
        let (status, body) = self.send(self.http.get(endpoint?).bearer_auth(access)).await?;
        (status == 200).then_some(())?;
        Identity::from_claims(&body?)
    }

    /// Who a held sign-in belongs to, asked of the issuer's user info; for a sign-in saved before accounts had
    /// labels.
    pub async fn identity(&self, server: &OAuthServer) -> Option<Identity> {
        let token = self.access_token(server, None).await?;
        let discovery = self.discover(&server.url).await?;
        self.user_info(discovery.userinfo_endpoint.as_deref(), &token).await
    }

    /// Move the grant of `from` to `to` (the same person signed in again as a new account: the account they
    /// had keeps the new grant).
    pub async fn move_grant(&self, from: &OAuthServer, to: &OAuthServer) -> anyhow::Result<()> {
        let (from_key, to_key) = (Self::key(from), Self::key(to));
        if from_key == to_key {
            return Ok(());
        }
        let lock = self.lock_for(&to_key);
        let _guard = lock.lock().await;
        let grant = self.unsaved.lock().unwrap().remove(&from_key).map(|token| serde_json::to_string(&token)).transpose()?;
        let Some(text) = grant.or_else(|| self.store.get(&from_key)) else { return Ok(()) };
        self.store.set(&to_key, &text)?;
        self.unsaved.lock().unwrap().remove(&to_key);
        self.store.remove(&from_key)?;
        Ok(())
    }

    /// Forget the client registered for the server, once no account signs in with it.
    pub fn forget_registration(&self, server: &OAuthServer) {
        let _ = self.store.remove(&Self::registration_key(server));
    }

    /// A token good for a few more minutes, refreshed when it isn't or when the upstream just refused
    /// `refused`; `None` once it can't be.
    pub async fn access_token(&self, server: &OAuthServer, refused: Option<&str>) -> Option<String> {
        let key = Self::key(server);
        let lock = self.lock_for(&key);
        let _guard = lock.lock().await;
        let token = self.read_stored(server)?;
        if self.unsaved.lock().unwrap().contains_key(&key) && self.write_stored(server, &token).is_ok() {
            self.unsaved.lock().unwrap().remove(&key);
        }
        let now = now_ms();
        let rejected = refused.is_some_and(|refused| refused == token.access_token);
        let margin = REFRESH_MARGIN.as_millis() as i64;
        if !rejected && token.expires_at.is_none_or(|expires| expires - now > margin) {
            return Some(token.access_token);
        }
        let Some(refresh_token) = token.refresh_token.clone() else {
            // A token that still works lasts until it expires; then the user signs in again.
            if !rejected && token.expires_at.is_some_and(|expires| expires > now) {
                return Some(token.access_token);
            }
            self.forget(server);
            return None;
        };
        let secret = Self::client_secret_of(server, &token);
        let refreshed = self
            .token_request(
                server,
                &token.token_endpoint,
                vec![
                    ("grant_type", "refresh_token".into()),
                    ("refresh_token", refresh_token.clone()),
                    ("resource", token.resource.clone()),
                ],
                &token.client_id,
                secret.as_deref(),
                token.basic_auth,
            )
            .await;
        match refreshed {
            Err(error) => {
                // The request took time: the old token must still be good now, not when it began.
                let usable = !rejected && token.expires_at.is_some_and(|expires| expires > now_ms());
                // Only a refused grant is forgotten; an outage keeps it for the next try.
                if error.rejected && !usable {
                    self.forget(server);
                }
                usable.then_some(token.access_token)
            }
            Ok(Granted { access, refresh, expires, .. }) => {
                // A refresh without `expires_in` leaves no expiry, not the old token's.
                let next = StoredToken {
                    access_token: access.clone(),
                    refresh_token: refresh.or(Some(refresh_token)),
                    expires_at: expires,
                    ..token
                };
                // The issuer may already have retired the old refresh token: until the new grant is saved, it
                // stays the one this daemon uses.
                if self.write_stored(server, &next).is_ok() {
                    self.unsaved.lock().unwrap().remove(&key);
                } else {
                    tracing::warn!(server = %server.name, "could not save a refreshed MCP sign-in");
                    self.unsaved.lock().unwrap().insert(key, next);
                }
                Some(access)
            }
        }
    }

    /// Whether Kybern holds a sign-in for this server at its current URL; reads only the store.
    pub fn holds_token(&self, server: &OAuthServer) -> bool {
        let Some(token) = self.read_stored(server) else { return false };
        token.refresh_token.is_some() || token.expires_at.is_none_or(|expires| expires > now_ms())
    }

    /// Whether anything answers at the server's address, whatever the status. HEAD, since a GET to an MCP
    /// endpoint may open an event stream nobody reads; even a 405 is an answer.
    pub async fn reachable(&self, url: &str) -> bool {
        self.http.head(url).send().await.is_ok()
    }

    /// Sends the server an `initialize`, with Kybern's sign-in when it holds one. As T3 Code's relay decides, only
    /// a server that refuses it (401) needs a sign-in; offering OAuth metadata alone doesn't make one required.
    pub async fn status(&self, server: &OAuthServer) -> OAuthStatus {
        let mut token = self.access_token(server, None).await;
        let mut answer = self.initialize(&server.url, token.as_deref()).await;
        if answer == Some(401)
            && let Some(used) = token.take()
        {
            // The upstream may have revoked it early: refreshed once, as the relay does.
            token = self.access_token(server, Some(&used)).await.filter(|next| *next != used);
            if token.is_some() {
                answer = self.initialize(&server.url, token.as_deref()).await;
            }
        }
        let offered = self.discover(&server.url).await.is_some();
        match answer {
            None => {
                // Asked again next time, rather than reporting a server that's back as having no sign-in.
                self.discovered.lock().unwrap().remove(&server.url);
                OAuthStatus::Unreachable
            }
            Some(401) if offered => OAuthStatus::SignedOut,
            Some(401) => OAuthStatus::Refused,
            Some(_) if token.is_some() => OAuthStatus::SignedIn,
            Some(_) => OAuthStatus::Anonymous,
        }
    }

    /// The HTTP status of an `initialize`; the upstream session it opens is closed again.
    async fn initialize(&self, url: &str, token: Option<&str>) -> Option<u16> {
        let body = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 0,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-06-18",
                "capabilities": {},
                "clientInfo": { "name": "kybern", "version": env!("CARGO_PKG_VERSION") },
            },
        });
        let with_token = |request: reqwest::RequestBuilder| match token {
            Some(token) => request.bearer_auth(token),
            None => request,
        };
        let request = self.http.post(url).header(reqwest::header::ACCEPT, "application/json, text/event-stream").json(&body);
        let response = with_token(request).send().await.ok()?;
        if let Some(session) = response.headers().get("mcp-session-id").cloned() {
            let close = with_token(self.http.delete(url).header("mcp-session-id", session));
            tokio::spawn(async move {
                let _ = close.send().await;
            });
        }
        Some(response.status().as_u16())
    }

    /// Whether the last discovery found an OAuth sign-in at this address; reads only what is cached.
    pub fn offered_sign_in(&self, url: &str) -> bool {
        self.discovered.lock().unwrap().get(url).is_some_and(|(at, value)| at.elapsed() < DISCOVERY_TTL && value.is_some())
    }

    /// Whether the server's address offers an OAuth sign-in (cached for ten minutes).
    pub async fn offers_sign_in(&self, server: &OAuthServer) -> bool {
        self.discover(&server.url).await.is_some()
    }

    /// Forget Kybern's sign-in to the server, and any sign-in still waiting for its address.
    pub async fn sign_out(&self, server: &OAuthServer) -> Result<(), OAuthError> {
        let key = Self::key(server);
        let lock = self.lock_for(&key);
        let _guard = lock.lock().await;
        *self.sign_outs.lock().unwrap().entry(key.clone()).or_default() += 1;
        self.pending.lock().unwrap().remove(&key);
        self.store.remove(&key).map_err(|_| server.fail(format!("Couldn't sign out of {}.", server.name)))?;
        self.unsaved.lock().unwrap().remove(&key);
        Ok(())
    }
}

fn authorization_host_is_google(url: &str) -> bool {
    Url::parse(url).ok().and_then(|url| url.host_str().map(|host| host == "google.com" || host.ends_with(".google.com"))).unwrap_or(false)
}

/// A pasted address may lack its scheme.
fn parse_pasted(text: &str) -> Option<Url> {
    let text = text.trim();
    Url::parse(text).ok().filter(|url| url.has_host()).or_else(|| Url::parse(&format!("http://{text}")).ok())
}

/// `localhost` and `127.0.0.1` are the same loopback redirect.
fn same_redirect(got: &str, expected: &str) -> bool {
    got == expected || got.replacen("http://localhost:", "http://127.0.0.1:", 1) == expected
}

/// `encodeURIComponent`, for HTTP Basic credentials (RFC 6749 §2.3.1).
fn url_encode(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

#[cfg(test)]
mod tests;
