//! `mcp.icon`: a listed HTTP server's own icon for its tile in Settings → Tools (design `mcp-gateway`, D23), in
//! T3 Code's order (`McpServerIcons.ts`):
//!
//! 1. the icon `initialize` advertises (`serverInfo.icons`, MCP 2025-11-25), asked with the credentials an agent's
//!    session would carry: the one matching the reader's appearance, then the best size. Only inline `data:` images
//!    and addresses on the server's own origin are used: another host's name can resolve to a private address;
//! 2. `/favicon.ico` on the server's origin;
//! 3. `/favicon.ico` on its registrable domain (`mcp.linear.app` → `linear.app`), never a public suffix.
//!
//! Only https, or plain http to this machine; at most [`MAX_BYTES`] per image, [`LOOKUP_TIMEOUT`] for the whole
//! lookup, redirects only within the origin they came from, no third-party favicon service. Images are decoded,
//! SVG rasterised without scripts, fonts or external resources, and scaled to a 64 px PNG by
//! [`crate::link_icon::decode`], then kept under `<data dir>/cache/mcp-icons/`. Stdio servers have no address:
//! clients draw a known package's brand mark or the MCP mark. A server that is off, or with the gateway off, is
//! never contacted (T3 #49401); it shows what the cache still has.
use std::path::{Path, PathBuf};
use std::time::Duration;

use kybern_protocol::{McpIconParams, McpIconResult, McpIconTheme, McpTransport};
use reqwest::Url;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::resolve::{ResolvedServer, Scope};
use crate::link_icon;
use crate::state::AppState;

/// Largest image read, raster or SVG.
pub const MAX_BYTES: usize = link_icon::MAX_BYTES;
/// Largest `initialize` answer read.
const MAX_INITIALIZE_BYTES: usize = 256 * 1024;
/// The whole lookup, body reads included: a server that stalls shows no icon instead of a slow page.
pub const LOOKUP_TIMEOUT: Duration = Duration::from_secs(4);
const MAX_REDIRECTS: usize = 2;
/// How long a found icon and a missing one are kept (T3).
const FOUND_TTL: Duration = Duration::from_secs(6 * 60 * 60);
const MISSING_TTL: Duration = Duration::from_secs(10 * 60);
const PROTOCOL_VERSION: &str = "2025-11-25";

/// `mcp.icon`.
pub async fn icon(state: &AppState, params: McpIconParams) -> McpIconResult {
    let settings = state.settings.get();
    let gateway = &settings.mcp_gateway;
    let Some(server) = gateway.servers.get(&params.name) else { return McpIconResult::default() };
    if !matches!(server.transport, McpTransport::Http { .. }) {
        return McpIconResult::default();
    }
    let Some(route) = resolved(gateway, &params.name) else { return McpIconResult::default() };
    let McpTransport::Http { url, headers } = &route.transport else { return McpIconResult::default() };
    let Some(destination) = super::oauth::parse_credential_destination(url) else { return McpIconResult::default() };
    let theme = params.theme.unwrap_or(McpIconTheme::Light);
    // What an agent's session would send: the configured headers, and Kybern's sign-in unless a header carries one.
    let mut credentials = HeaderMap::new();
    for header in headers {
        if let (Ok(name), Ok(value)) = (HeaderName::from_bytes(header.name.as_bytes()), HeaderValue::from_str(&header.value)) {
            credentials.insert(name, value);
        }
    }
    let runtime = state.native_tools.mcp();
    let oauth = super::oauth_server(&route);
    let signed_in = oauth.as_ref().is_some_and(|server| runtime.oauth.holds_token(server));
    let file = cache_file(&state.paths.root, &destination, theme, signed_in);
    if let Some(cached) = read_cache(&file, false) {
        return cached;
    }
    if !(gateway.enabled && server.enabled) {
        return read_cache(&file, true).unwrap_or_default();
    }
    if signed_in
        && !super::has_configured_authorization(&route)
        && let Some(server) = &oauth
        && let Some(token) = runtime.oauth.access_token(server, None).await
        && let Ok(value) = HeaderValue::from_str(&format!("Bearer {token}"))
    {
        credentials.insert(reqwest::header::AUTHORIZATION, value);
    }
    let found = tokio::time::timeout(LOOKUP_TIMEOUT, look_up(&destination, &credentials, theme)).await.ok().flatten();
    let icon = match found {
        Some(bytes) => tokio::task::spawn_blocking(move || link_icon::decode(&bytes)).await.ok().flatten(),
        None => None,
    };
    write_cache(&file, icon.as_ref());
    result(icon.as_ref())
}

/// The one server as a session would get it, with its `${NAME}` references and saved values filled in.
fn resolved(gateway: &kybern_protocol::McpGatewaySettings, name: &str) -> Option<ResolvedServer> {
    let mut only = gateway.clone();
    only.enabled = true;
    only.servers = [(name.to_string(), kybern_protocol::McpServer { enabled: true, ..gateway.servers.get(name)?.clone() })].into();
    only.projects.clear();
    only.threads.clear();
    super::resolve::resolve(&only, &Scope::default(), &super::env_lookup, &super::secret_lookup).servers.into_iter().next()
}

fn result(icon: Option<&link_icon::Icon>) -> McpIconResult {
    match icon {
        Some(icon) => McpIconResult {
            icon: Some(icon.data_url()),
            luminance: Some(icon.tone.luminance),
            ink: Some(ink_name(icon.tone.ink).to_string()),
        },
        None => McpIconResult::default(),
    }
}

fn ink_name(ink: link_icon::Ink) -> &'static str {
    match ink {
        link_icon::Ink::Dark => "dark",
        link_icon::Ink::Light => "light",
        link_icon::Ink::Mixed => "mixed",
        link_icon::Ink::Color => "color",
    }
}

// ---- the cache ----

fn cache_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("cache").join("mcp-icons")
}

/// Signed in or not, and each appearance, can find a different icon: each has its own file.
fn cache_file(data_dir: &Path, url: &Url, theme: McpIconTheme, signed_in: bool) -> PathBuf {
    let key = format!("{}\n{}\n{}", url.as_str(), if signed_in { "signed-in" } else { "public" }, theme_name(theme));
    let hash: String = Sha256::digest(key.as_bytes()).iter().take(16).map(|byte| format!("{byte:02x}")).collect();
    cache_dir(data_dir).join(format!("{hash}.png"))
}

/// A cached answer still within its time (or any age, when `stale` is fine). An empty file records "none".
fn read_cache(file: &Path, stale: bool) -> Option<McpIconResult> {
    let meta = std::fs::metadata(file).ok()?;
    let age = meta.modified().ok()?.elapsed().unwrap_or_default();
    let ttl = if meta.len() == 0 { MISSING_TTL } else { FOUND_TTL };
    if !stale && age >= ttl {
        return None;
    }
    if meta.len() == 0 {
        return Some(McpIconResult::default());
    }
    let bytes = std::fs::read(file).ok()?;
    // Our own PNG, measured again so the cache holds nothing but the image.
    Some(result(link_icon::decode(&bytes).as_ref()))
}

fn write_cache(file: &Path, icon: Option<&link_icon::Icon>) {
    let write = || -> std::io::Result<()> {
        std::fs::create_dir_all(file.parent().expect("cache dir"))?;
        let temporary = file.with_extension("tmp");
        std::fs::write(&temporary, icon.map(|icon| icon.png.as_slice()).unwrap_or_default())?;
        std::fs::rename(&temporary, file)
    };
    if let Err(error) = write() {
        tracing::debug!(target: "kybern::mcp", %error, "could not cache a server icon");
    }
}

fn theme_name(theme: McpIconTheme) -> &'static str {
    match theme {
        McpIconTheme::Light => "light",
        McpIconTheme::Dark => "dark",
    }
}

// ---- the lookup ----

/// The first image found, in T3's order: the advertised icon, then the favicons.
async fn look_up(server: &Url, credentials: &HeaderMap, theme: McpIconTheme) -> Option<Vec<u8>> {
    if let Some(icons) = advertised(server, credentials).await {
        for source in advertised_sources(server, &icons, theme) {
            let image = match source {
                Source::Inline(bytes) => Some(bytes),
                // The credentials go only to the server's own origin, which `advertised_sources` and the
                // redirect rule keep to.
                Source::Address(address) => image(&address, credentials).await,
            };
            if image.is_some() {
                return image;
            }
        }
    }
    for candidate in favicon_candidates(server) {
        if let Some(image) = image(&candidate, &HeaderMap::new()).await {
            return Some(image);
        }
    }
    None
}

/// The client for icon requests: redirects are followed by hand ([`image`]), never by reqwest.
fn http() -> &'static reqwest::Client {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .user_agent(concat!("kybern/", env!("CARGO_PKG_VERSION")))
            .build()
            .unwrap_or_default()
    })
}

/// `serverInfo.icons` from an `initialize` that is closed again as soon as it is read.
async fn advertised(server: &Url, credentials: &HeaderMap) -> Option<Vec<Value>> {
    let body = serde_json::json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": PROTOCOL_VERSION,
            "capabilities": {},
            "clientInfo": { "name": "kybern", "version": env!("CARGO_PKG_VERSION") },
        },
    });
    let mut response = http()
        .post(server.clone())
        .headers(credentials.clone())
        .header(reqwest::header::ACCEPT, "application/json, text/event-stream")
        .json(&body)
        .send()
        .await
        .ok()?;
    let session = response.headers().get("mcp-session-id").cloned();
    let text = if response.status().is_success() { read_capped(&mut response, MAX_INITIALIZE_BYTES).await } else { None };
    if let Some(session) = session {
        let (url, credentials) = (server.clone(), credentials.clone());
        tokio::spawn(async move {
            let _ = http().delete(url).headers(credentials).header("mcp-session-id", session).send().await;
        });
    }
    let text = String::from_utf8(text?).ok()?;
    initialize_icons(&text)
}

/// The icons in an `initialize` answer, sent as JSON or as an event stream.
fn initialize_icons(text: &str) -> Option<Vec<Value>> {
    let answer = |value: Value| value.pointer("/result/serverInfo/icons").and_then(Value::as_array).cloned();
    if let Ok(value) = serde_json::from_str::<Value>(text) {
        return answer(value);
    }
    text.lines()
        .filter_map(|line| line.strip_prefix("data:"))
        .filter_map(|data| serde_json::from_str::<Value>(data.trim()).ok())
        .find_map(answer)
}

#[derive(Debug, PartialEq)]
enum Source {
    Inline(Vec<u8>),
    Address(Url),
}

/// The advertised icons worth trying, best first: the reader's appearance, then one for either, then the other;
/// within those SVG, then the smallest at least 64 px, then the largest smaller one. Inline data and the server's own
/// origin only.
fn advertised_sources(server: &Url, icons: &[Value], theme: McpIconTheme) -> Vec<Source> {
    let mut ranked: Vec<((u8, u8, u32), Source)> = icons
        .iter()
        .filter_map(|icon| {
            let src = icon.get("src")?.as_str()?;
            let source = if src.starts_with("data:") {
                Source::Inline(data_url(src)?)
            } else {
                let address = server.join(src).ok()?;
                if address.origin() != server.origin() {
                    return None;
                }
                Source::Address(address)
            };
            let theme_rank = match icon.get("theme").and_then(Value::as_str) {
                Some(named) if named == theme_name(theme) => 0,
                None => 1,
                Some(_) => 2,
            };
            let mime = icon.get("mimeType").and_then(Value::as_str).unwrap_or_default();
            let sizes: Vec<&str> = icon
                .get("sizes")
                .and_then(Value::as_array)
                .map(|sizes| sizes.iter().filter_map(Value::as_str).collect())
                .unwrap_or_default();
            let largest = sizes.iter().filter_map(|size| size.split(['x', 'X']).next()?.parse::<u32>().ok()).max();
            let size_rank = if mime.contains("svg")
                || src.starts_with("data:image/svg")
                || sizes.contains(&"any")
                || src.split(['?', '#']).next().is_some_and(|path| path.ends_with(".svg"))
            {
                (0, 0)
            } else {
                match largest {
                    Some(size) if size >= 64 => (1, size),
                    Some(size) => (2, u32::MAX - size),
                    None => (3, 0),
                }
            };
            Some(((theme_rank, size_rank.0, size_rank.1), source))
        })
        .collect();
    ranked.sort_by_key(|(rank, _)| *rank);
    ranked.into_iter().map(|(_, source)| source).collect()
}

/// The image bytes of a `data:image/…` URL (base64 or plain), within [`MAX_BYTES`].
fn data_url(src: &str) -> Option<Vec<u8>> {
    use base64::Engine as _;
    let rest = src.strip_prefix("data:")?;
    let (meta, payload) = rest.split_once(',')?;
    if !meta.to_ascii_lowercase().starts_with("image/") || payload.len() > MAX_BYTES * 4 / 3 + 4 {
        return None;
    }
    let bytes = if meta.to_ascii_lowercase().ends_with(";base64") {
        base64::engine::general_purpose::STANDARD.decode(payload.trim()).ok()?
    } else {
        percent_decode(payload)
    };
    (!bytes.is_empty() && bytes.len() <= MAX_BYTES).then_some(bytes)
}

fn percent_decode(text: &str) -> Vec<u8> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%'
            && let Some(hex) = text.get(index + 1..index + 3)
            && let Ok(byte) = u8::from_str_radix(hex, 16)
        {
            out.push(byte);
            index += 3;
        } else {
            out.push(bytes[index]);
            index += 1;
        }
    }
    out
}

/// The server's own `/favicon.ico` (port included), then its registrable domain's on the default port.
fn favicon_candidates(server: &Url) -> Vec<Url> {
    let mut out = Vec::new();
    let Ok(own) = server.join("/favicon.ico") else { return out };
    out.push(own.clone());
    if let Some(domain) = server.host_str().and_then(registrable_domain)
        && let Ok(fallback) = Url::parse(&format!("{}://{domain}/favicon.ico", server.scheme()))
        && fallback != own
    {
        out.push(fallback);
    }
    out
}

/// Hosting suffixes under which each name belongs to someone else (the Public Suffix List's private section, the
/// ones MCP servers are usually deployed on): `foo.vercel.app` is a site of its own, `vercel.app` is not its owner.
const HOSTING_SUFFIXES: &[&str] = &[
    "vercel.app",
    "netlify.app",
    "herokuapp.com",
    "github.io",
    "workers.dev",
    "pages.dev",
    "fly.dev",
    "onrender.com",
    "up.railway.app",
    "railway.app",
    "azurewebsites.net",
    "cloudfront.net",
    "amazonaws.com",
    "appspot.com",
    "run.app",
    "web.app",
    "firebaseapp.com",
    "deno.dev",
    "ngrok.io",
    "ngrok-free.app",
    "ngrok.app",
    "trycloudflare.com",
    "modal.run",
    "replit.app",
    "repl.co",
    "glitch.me",
    "surge.sh",
    "supabase.co",
    "val.run",
    "smithery.ai",
];

/// Second-level labels that make `<label>.<country code>` a public suffix (`co.uk`, `com.au`, `ne.jp`).
const COUNTRY_SECOND_LEVELS: &[&str] = &["ac", "co", "com", "edu", "gob", "go", "gov", "mil", "ne", "net", "or", "org"];

/// The name one owner registered: the public suffix plus one label (`mcp.axiom.co` → `axiom.co`,
/// `api.example.co.uk` → `example.co.uk`, `a.foo.vercel.app` → `foo.vercel.app`). None for an address, a name under
/// no suffix (`localhost`, `app.localhost`) or a public suffix itself (`co.uk`, `vercel.app`).
fn registrable_domain(host: &str) -> Option<String> {
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    if host.parse::<std::net::IpAddr>().is_ok() || host.starts_with('[') {
        return None;
    }
    let labels: Vec<&str> = host.split('.').collect();
    if labels.len() < 2 || labels.iter().any(|label| label.is_empty()) || labels.last() == Some(&"localhost") {
        return None;
    }
    let tld = labels[labels.len() - 1];
    if tld.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let suffix_labels =
        if let Some(suffix) = HOSTING_SUFFIXES.iter().find(|suffix| host == **suffix || host.ends_with(&format!(".{suffix}"))) {
            suffix.split('.').count()
        } else if tld.len() == 2 && labels.len() >= 2 && COUNTRY_SECOND_LEVELS.contains(&labels[labels.len() - 2]) {
            2
        } else {
            1
        };
    (labels.len() > suffix_labels).then(|| labels[labels.len() - suffix_labels - 1..].join("."))
}

/// An image at this address, following redirects only within its origin. Anything that isn't an image (or an
/// untyped `.ico`), isn't a 200, or is larger than [`MAX_BYTES`] is none.
async fn image(address: &Url, credentials: &HeaderMap) -> Option<Vec<u8>> {
    let mut url = address.clone();
    for _ in 0..=MAX_REDIRECTS {
        let mut response = http().get(url.clone()).headers(credentials.clone()).send().await.ok()?;
        let status = response.status();
        if status.is_redirection() {
            let next = response.headers().get(reqwest::header::LOCATION)?.to_str().ok().and_then(|location| url.join(location).ok())?;
            if next.origin() != url.origin() {
                return None;
            }
            url = next;
            continue;
        }
        let kind = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.split(';').next())
            .map(|value| value.trim().to_ascii_lowercase())
            .unwrap_or_default();
        // The `.ico` name stands in for a type only when the server names none of its own.
        let untyped_ico = url.path().ends_with(".ico") && (kind.is_empty() || kind == "application/octet-stream");
        if status != reqwest::StatusCode::OK || !(kind.starts_with("image/") || untyped_ico) {
            return None;
        }
        if response.content_length().is_some_and(|length| length > MAX_BYTES as u64) {
            return None;
        }
        return read_capped(&mut response, MAX_BYTES).await.filter(|bytes| !bytes.is_empty());
    }
    None
}

/// At most `limit` bytes of a body; none past it.
async fn read_capped(response: &mut reqwest::Response, limit: usize) -> Option<Vec<u8>> {
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        bytes.extend_from_slice(&chunk);
        if bytes.len() > limit {
            return None;
        }
    }
    Some(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::collections::HashMap;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    fn url(text: &str) -> Url {
        Url::parse(text).unwrap()
    }

    #[test]
    fn the_registrable_domain_is_never_a_public_suffix() {
        assert_eq!(registrable_domain("mcp.linear.app").as_deref(), Some("linear.app"));
        assert_eq!(registrable_domain("mcp.axiom.co").as_deref(), Some("axiom.co"));
        assert_eq!(registrable_domain("a.b.example.co.uk").as_deref(), Some("example.co.uk"));
        assert_eq!(registrable_domain("api.example.com.au").as_deref(), Some("example.com.au"));
        assert_eq!(registrable_domain("x.my-tools.vercel.app").as_deref(), Some("my-tools.vercel.app"));
        assert_eq!(registrable_domain("linear.app").as_deref(), Some("linear.app"));
        for none in ["co.uk", "vercel.app", "localhost", "app.localhost", "127.0.0.1", "[::1]", "intranet"] {
            assert_eq!(registrable_domain(none), None, "{none}");
        }
    }

    #[test]
    fn favicons_come_from_the_origin_then_the_registrable_domain() {
        assert_eq!(
            favicon_candidates(&url("https://mcp.sentry.dev:8443/mcp")),
            vec![url("https://mcp.sentry.dev:8443/favicon.ico"), url("https://sentry.dev/favicon.ico")]
        );
        assert_eq!(favicon_candidates(&url("https://linear.app/mcp")), vec![url("https://linear.app/favicon.ico")]);
        assert_eq!(favicon_candidates(&url("http://127.0.0.1:9000/mcp")), vec![url("http://127.0.0.1:9000/favicon.ico")]);
    }

    #[test]
    fn advertised_icons_match_the_appearance_and_stay_on_the_servers_origin() {
        let server = url("https://mcp.example.com/mcp");
        let icons = [
            json!({ "src": "https://cdn.elsewhere.com/logo.svg", "mimeType": "image/svg+xml" }),
            json!({ "src": "/icons/small.png", "sizes": ["16x16"] }),
            json!({ "src": "/icons/dark.png", "sizes": ["128x128"], "theme": "dark" }),
            json!({ "src": "/icons/big.png", "sizes": ["128x128"] }),
            json!({ "src": "/icons/logo.svg", "mimeType": "image/svg+xml", "theme": "light" }),
            json!({ "src": "data:image/svg+xml;utf8,%3Csvg%2F%3E", "theme": "dark" }),
        ];
        let light = advertised_sources(&server, &icons, McpIconTheme::Light);
        assert_eq!(
            light,
            vec![
                Source::Address(url("https://mcp.example.com/icons/logo.svg")),
                Source::Address(url("https://mcp.example.com/icons/big.png")),
                Source::Address(url("https://mcp.example.com/icons/small.png")),
                Source::Inline(b"<svg/>".to_vec()),
                Source::Address(url("https://mcp.example.com/icons/dark.png")),
            ],
            "another host's icon is never asked for"
        );
        let dark = advertised_sources(&server, &icons, McpIconTheme::Dark);
        assert_eq!(dark[0], Source::Inline(b"<svg/>".to_vec()));
        assert_eq!(dark[1], Source::Address(url("https://mcp.example.com/icons/dark.png")));
    }

    #[test]
    fn an_initialize_answer_is_read_as_json_or_an_event_stream() {
        let answer = json!({ "jsonrpc": "2.0", "id": 1, "result": { "serverInfo": { "name": "x", "icons": [{ "src": "/a.png" }] } } });
        assert_eq!(initialize_icons(&answer.to_string()).unwrap().len(), 1);
        let stream = format!("event: message\ndata: {answer}\n\n");
        assert_eq!(initialize_icons(&stream).unwrap().len(), 1);
        assert_eq!(initialize_icons("{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"serverInfo\":{\"name\":\"x\"}}}"), None);
    }

    #[test]
    fn inline_icons_are_images_within_the_size_limit() {
        assert_eq!(data_url("data:image/png;base64,aGVsbG8="), Some(b"hello".to_vec()));
        assert_eq!(data_url("data:text/html;base64,aGVsbG8="), None);
        let huge = format!("data:image/png;base64,{}", "A".repeat(MAX_BYTES * 2));
        assert_eq!(data_url(&huge), None);
    }

    /// A rasterised SVG never runs a script and never fetches what it links to.
    #[test]
    fn svg_icons_are_drawn_without_scripts_or_external_resources() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let svg = format!(
            r##"<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 24 24">
                <script>fetch("http://127.0.0.1:{port}/script")</script>
                <style>@import url("http://127.0.0.1:{port}/style.css");</style>
                <image href="http://127.0.0.1:{port}/image.png" width="24" height="24"/>
                <use xlink:href="http://127.0.0.1:{port}/sprite.svg#mark"/>
                <rect x="4" y="4" width="16" height="16" fill="#5e6ad2"/>
            </svg>"##
        );
        let icon = link_icon::decode(svg.as_bytes()).expect("the local shapes are drawn");
        assert_eq!(icon.tone.ink, link_icon::Ink::Color);
        assert!(matches!(listener.accept(), Err(error) if error.kind() == std::io::ErrorKind::WouldBlock), "nothing was fetched");
    }

    /// Serves fixed responses by path, counting the requests each path got.
    async fn serve(routes: HashMap<&'static str, String>) -> (u16, std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let log = seen.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else { return };
                let (routes, log) = (routes.clone(), log.clone());
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 8192];
                    let read = socket.read(&mut buf).await.unwrap_or(0);
                    let request = String::from_utf8_lossy(&buf[..read]).to_string();
                    let path = request.split_whitespace().nth(1).unwrap_or("/").to_string();
                    log.lock().unwrap().push(path.clone());
                    let response = routes
                        .get(path.as_str())
                        .cloned()
                        .unwrap_or_else(|| "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".into());
                    let _ = socket.write_all(response.as_bytes()).await;
                    let _ = socket.shutdown().await;
                });
            }
        });
        (port, seen)
    }

    fn png_response(body_len: usize) -> String {
        format!(
            "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: {body_len}\r\nConnection: close\r\n\r\n{}",
            "x".repeat(body_len)
        )
    }

    #[tokio::test]
    async fn images_follow_redirects_only_within_their_origin_and_stay_small() {
        let (port, seen) = serve(HashMap::from([
            ("/same", "HTTP/1.1 302 Found\r\nLocation: /icon.png\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string()),
            (
                "/away",
                "HTTP/1.1 302 Found\r\nLocation: http://localhost:1/icon.png\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string(),
            ),
            ("/icon.png", png_response(10)),
            ("/huge.png", png_response(MAX_BYTES + 1)),
            ("/page", "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 2\r\nConnection: close\r\n\r\nhi".to_string()),
            ("/favicon.ico", "HTTP/1.1 200 OK\r\nContent-Length: 3\r\nConnection: close\r\n\r\nico".to_string()),
        ]))
        .await;
        let at = |path: &str| url(&format!("http://127.0.0.1:{port}{path}"));
        let none = HeaderMap::new();
        assert_eq!(image(&at("/same"), &none).await.map(|bytes| bytes.len()), Some(10));
        assert_eq!(image(&at("/away"), &none).await, None, "a redirect to another origin is not followed");
        assert_eq!(image(&at("/huge.png"), &none).await, None);
        assert_eq!(image(&at("/page"), &none).await, None);
        assert_eq!(image(&at("/favicon.ico"), &none).await, Some(b"ico".to_vec()), "an untyped .ico is an icon");
        assert!(!seen.lock().unwrap().iter().any(|path| path.contains("localhost")));
    }

    #[tokio::test]
    async fn the_advertised_icon_comes_before_the_favicon() {
        let answer =
            json!({ "jsonrpc": "2.0", "id": 1, "result": { "serverInfo": { "name": "x", "icons": [{ "src": "/own.png" }] } } }).to_string();
        let initialize = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{answer}",
            answer.len()
        );
        let (port, seen) =
            serve(HashMap::from([("/mcp", initialize), ("/own.png", png_response(4)), ("/favicon.ico", png_response(5))])).await;
        let server = url(&format!("http://127.0.0.1:{port}/mcp"));
        assert_eq!(look_up(&server, &HeaderMap::new(), McpIconTheme::Light).await.map(|bytes| bytes.len()), Some(4));
        assert!(!seen.lock().unwrap().iter().any(|path| path == "/favicon.ico"));

        // A server that advertises none (or can't be asked): its origin's favicon.
        let (port, _) = serve(HashMap::from([("/favicon.ico", png_response(5))])).await;
        let server = url(&format!("http://127.0.0.1:{port}/mcp"));
        assert_eq!(look_up(&server, &HeaderMap::new(), McpIconTheme::Light).await.map(|bytes| bytes.len()), Some(5));
    }
}
