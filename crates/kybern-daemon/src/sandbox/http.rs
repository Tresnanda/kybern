//! Bytes from a box for the HTTP routes of this machine: files, pictures and previews of sandbox threads.
//!
//! None of it wakes a box. Everything goes over [`Link::http`]; a client never learns the box's address. What a page in
//! a box may do in a browser is decided here, not by what the box answers.

use axum::body::Body;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{FromRequestParts as _, Request};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use futures::stream::{SplitSink, SplitStream};
use futures::{SinkExt as _, StreamExt as _};
use kybern_protocol::ThreadId;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message as BoxMessage;

use super::link::Link;
use super::phone_host::Watching;
use crate::previews::tickets::TicketKind;
use crate::previews::{files, proxy};
use crate::state::AppState;
use crate::thread_image::{self, Image, ImageError};

const AWAY: &str = "This sandbox is asleep or can't be reached. Send a message to wake it.";

async fn link(state: &AppState, thread_id: ThreadId) -> Option<std::sync::Arc<Link>> {
    state.sandboxes.link(&state.store, thread_id, false).await.ok()
}

/// `/threads/<id>/<route>?path=<reference>` of the box daemon.
fn thread_route(thread_id: ThreadId, route: &str, reference: &str) -> String {
    let mut url = reqwest::Url::parse(&format!("http://box/threads/{thread_id}/{route}")).expect("a fixed address");
    url.query_pairs_mut().append_pair("path", reference);
    format!("{}?{}", url.path(), url.query().unwrap_or_default())
}

/// The picture `reference` names in the thread's box, kept here from then on; without the box, the copy kept earlier.
pub async fn image(state: &AppState, thread_id: ThreadId, reference: &str) -> Result<Image, ImageError> {
    let limit = crate::http::MAX_ASSET_BYTES;
    let fetched = match link(state, thread_id).await {
        Some(link) => link.fetch(&thread_route(thread_id, "image", reference), limit as u64).await.ok().flatten(),
        None => None,
    };
    let (store, reference) = (state.store.clone(), reference.to_owned());
    let read = tokio::task::spawn_blocking(move || {
        let Some(bytes) = fetched else {
            return crate::kept_images::load(&store, thread_id, &reference).ok_or(ImageError::NotFound);
        };
        let image = thread_image::from_bytes(bytes)?;
        let shown = kybern_protocol::names_a_picture(&reference);
        if store.thread_may_show_picture(thread_id, &reference, shown).unwrap_or(false)
            && let Some(key) = thread_image::image_keys(&reference).first()
            && let Err(error) = store.kept_image_put(thread_id, key, image.mime, 0, &image.bytes)
        {
            tracing::debug!(target: "kybern::images", thread = %thread_id, %error, "a picture could not be kept");
        }
        Ok(image)
    });
    read.await.unwrap_or(Err(ImageError::Unreadable))
}

/// A file of the thread's box, whole.
pub async fn fetch_file(state: &AppState, thread_id: ThreadId, path: &str, limit: u64) -> anyhow::Result<Vec<u8>> {
    let link = link(state, thread_id).await.ok_or_else(|| anyhow::anyhow!("the sandbox can't be reached"))?;
    let fetched = link.fetch(&thread_route(thread_id, "file", path), limit).await.map_err(|error| anyhow::anyhow!("{error}"))?;
    fetched.ok_or_else(|| anyhow::anyhow!("there is no such file"))
}

/// `GET /threads/{id}/file` for a sandbox thread: a download, whatever it is.
pub async fn file(state: &AppState, thread_id: ThreadId, path: &str, headers: &HeaderMap) -> Response {
    let Some(link) = link(state, thread_id).await else { return (StatusCode::SERVICE_UNAVAILABLE, AWAY).into_response() };
    let path = thread_route(thread_id, "file", path);
    let mut response = relay(&link, Method::GET, &path, pick(headers, &[header::IF_NONE_MATCH]), &[header::ETAG]).await;
    set(&mut response, header::CONTENT_TYPE, "application/octet-stream");
    set(&mut response, header::CACHE_CONTROL, "private, no-cache");
    response
}

/// The bytes of a video in a box, by range, under the type this machine checked. `None`: the ticket isn't for one.
pub async fn video(state: &AppState, ticket: &str, headers: &HeaderMap) -> Option<Response> {
    let info = state.previews.lookup(ticket)?;
    let (TicketKind::BoxVideo { mime }, Some(thread_id)) = (info.kind, info.thread_id) else { return None };
    let Some(link) = link(state, thread_id).await else { return Some((StatusCode::SERVICE_UNAVAILABLE, AWAY).into_response()) };
    let shown = [header::CONTENT_RANGE, header::ACCEPT_RANGES];
    let path = format!("/video/{ticket}/media");
    let mut response = relay(&link, Method::GET, &path, pick(headers, &[header::RANGE]), &shown).await;
    set(&mut response, header::CONTENT_TYPE, mime);
    set(&mut response, header::CACHE_CONTROL, "no-store");
    set(&mut response, header::REFERRER_POLICY, "no-referrer");
    set(&mut response, HeaderName::from_static("cross-origin-resource-policy"), "cross-origin");
    Some(response)
}

/// A preview ticket of a box: the same page, from there. `None`: the ticket isn't one.
pub async fn preview(state: &AppState, ticket: &str, folder: bool, request: Request) -> Option<Response> {
    let info = state.previews.lookup(ticket)?;
    let (TicketKind::Box { files }, Some(thread_id)) = (info.kind, info.thread_id) else { return None };
    if files != folder {
        return None;
    }
    let is_secret = |value: &str| proxy::is_kybern_credential(state, value);
    let target = request.uri().path_and_query().map(|target| target.as_str()).unwrap_or_default();
    let target = proxy::filter_query(target, &is_secret);
    let Some(link) = link(state, thread_id).await else { return Some((StatusCode::SERVICE_UNAVAILABLE, AWAY).into_response()) };
    if files {
        let policy = files::policy(state, request.headers(), ticket);
        let shown = [header::CONTENT_TYPE, header::CONTENT_RANGE, header::ACCEPT_RANGES];
        let mut response = relay(&link, Method::GET, &target, pick(request.headers(), &[header::RANGE]), &shown).await;
        files::guard(response.headers_mut(), &policy);
        return Some(response);
    }
    // `Host`, `Origin` and `Referer` are set again next to the server; the port matters only there.
    let mut headers = proxy::upstream_request_headers(request.headers(), 80, &is_secret);
    headers.remove(header::HOST);
    let cookies = headers.remove(header::COOKIE);
    let cookies = cookies.as_ref().and_then(|cookies| cookies.to_str().ok());
    if proxy::is_websocket(request.headers()) {
        return Some(websocket(link, target, headers, cookies.map(str::to_string), request).await);
    }
    let (parts, body) = request.into_parts();
    let Some(mut out) = link.http(parts.method.clone(), &target, cookies) else { return Some(StatusCode::BAD_REQUEST.into_response()) };
    out = out.headers(headers);
    if !matches!(parts.method, Method::GET | Method::HEAD) {
        out = out.body(reqwest::Body::wrap_stream(body.into_data_stream()));
    }
    let Ok(upstream) = out.send().await else { return Some((StatusCode::BAD_GATEWAY, AWAY).into_response()) };
    let mut headers = proxy::client_response_headers(upstream.headers(), 80);
    // They reach past the page, to everything on this machine's address.
    for name in ["clear-site-data", "service-worker-allowed", "strict-transport-security", "alt-svc"] {
        headers.remove(name);
    }
    let mut response = Response::new(Body::empty());
    *response.status_mut() = upstream.status();
    *response.headers_mut() = headers;
    *response.body_mut() = Body::from_stream(upstream.bytes_stream());
    Some(response)
}

async fn websocket(link: std::sync::Arc<Link>, target: String, headers: HeaderMap, cookies: Option<String>, request: Request) -> Response {
    let (mut parts, _) = request.into_parts();
    let protocols = proxy::requested_protocols(&parts.headers);
    let socket = match WebSocketUpgrade::from_request_parts(&mut parts, &()).await {
        Ok(socket) => socket,
        Err(rejection) => return rejection.into_response(),
    };
    socket.protocols(protocols.clone()).on_upgrade(move |client| async move {
        let upstream = link.websocket(&target, &headers, cookies.as_deref(), &protocols).await;
        proxy::pump(client, upstream).await;
    })
}

/// The screen of the thread's box: its stream as it comes. `path` is the one that the client asked for.
///
/// Each way runs on its own and holds one message, so a picture that takes long to leave delays no key, and nothing piles up here.
pub async fn screen(state: AppState, thread_id: ThreadId, ticket: String, path: String, socket: WebSocketUpgrade) -> Response {
    // Never wakes it. A client tells a sleeping sandbox from the thread itself.
    let Some(link) = link(&state, thread_id).await else { return (StatusCode::SERVICE_UNAVAILABLE, AWAY).into_response() };
    pass_on(state, link, ticket, path, socket, None)
}

/// A live picture as it comes from a box, for as long as its ticket lasts.
pub fn pass_on(
    state: AppState,
    link: std::sync::Arc<Link>,
    ticket: String,
    path: String,
    socket: WebSocketUpgrade,
    watching: Option<Watching>,
) -> Response {
    socket.on_upgrade(move |client| async move {
        let Some(upstream) = link.websocket(&path, &HeaderMap::new(), None, &[]).await else { return };
        let (up_tx, up_rx) = upstream.split();
        let (down_tx, down_rx) = client.split();
        // Whoever may no longer look here stops seeing it, also when the box doesn't know yet.
        let allowed = async {
            let mut every = tokio::time::interval(std::time::Duration::from_secs(2));
            while state.previews.lookup(&ticket).is_some() {
                every.tick().await;
            }
        };
        tokio::select! {
            () = to_box(down_rx, up_tx, watching) => {}
            () = to_client(up_rx, down_tx) => {}
            () = allowed => {}
            () = link.closed() => {}
        }
    })
}

async fn to_box<S: AsyncRead + AsyncWrite + Unpin>(
    mut from: SplitStream<WebSocket>,
    mut to: SplitSink<WebSocketStream<S>, BoxMessage>,
    watching: Option<Watching>,
) {
    while let Some(Ok(message)) = from.next().await {
        if let Some(watching) = watching.as_ref().filter(|_| crate::phones::stream::is_touch(&message)) {
            watching.touches();
        }
        let message = match message {
            Message::Text(text) => BoxMessage::text(text.as_str()),
            Message::Binary(bytes) => BoxMessage::Binary(bytes),
            Message::Ping(_) | Message::Pong(_) => continue,
            Message::Close(_) => break,
        };
        if to.send(message).await.is_err() {
            break;
        }
    }
    let _ = to.close().await;
}

async fn to_client<S: AsyncRead + AsyncWrite + Unpin>(mut from: SplitStream<WebSocketStream<S>>, mut to: SplitSink<WebSocket, Message>) {
    while let Some(Ok(message)) = from.next().await {
        let message = match message {
            BoxMessage::Text(text) => Message::text(text.as_str()),
            BoxMessage::Binary(bytes) => Message::Binary(bytes),
            BoxMessage::Close(_) => break,
            _ => continue,
        };
        if to.send(message).await.is_err() {
            break;
        }
    }
    let _ = to.close().await;
}

/// A file dropped on that screen, as it comes in.
pub async fn screen_file(state: &AppState, thread_id: ThreadId, path: &str, body: Body) -> Response {
    let Some(link) = link(state, thread_id).await else { return (StatusCode::SERVICE_UNAVAILABLE, AWAY).into_response() };
    let Some(request) = link.http(Method::POST, path, None) else { return StatusCode::BAD_REQUEST.into_response() };
    let Ok(answer) = request.body(reqwest::Body::wrap_stream(body.into_data_stream())).send().await else {
        return (StatusCode::BAD_GATEWAY, AWAY).into_response();
    };
    let status = answer.status();
    if !status.is_success() {
        return status.into_response();
    }
    match answer.json::<serde_json::Value>().await {
        Ok(kept) => axum::Json(kept).into_response(),
        Err(_) => StatusCode::BAD_GATEWAY.into_response(),
    }
}

fn pick(headers: &HeaderMap, names: &[HeaderName]) -> HeaderMap {
    names.iter().filter_map(|name| Some((name.clone(), headers.get(name)?.clone()))).collect()
}

fn set(response: &mut Response, name: HeaderName, value: &'static str) {
    response.headers_mut().insert(name, HeaderValue::from_static(value));
}

/// Pass a body on, with only the headers named in `shown`.
async fn relay(link: &Link, method: Method, path: &str, headers: HeaderMap, shown: &[HeaderName]) -> Response {
    let Some(request) = link.http(method, path, None) else { return StatusCode::BAD_REQUEST.into_response() };
    let Ok(upstream) = request.headers(headers).send().await else { return (StatusCode::BAD_GATEWAY, AWAY).into_response() };
    let mut response = Response::new(Body::empty());
    // Never a redirect, and never a status that means something about this machine's own sign-in.
    *response.status_mut() = match upstream.status() {
        status if status.is_success() || status == StatusCode::NOT_MODIFIED => status,
        StatusCode::PAYLOAD_TOO_LARGE => StatusCode::PAYLOAD_TOO_LARGE,
        StatusCode::RANGE_NOT_SATISFIABLE => StatusCode::RANGE_NOT_SATISFIABLE,
        _ => return (StatusCode::NOT_FOUND, "Not found").into_response(),
    };
    *response.headers_mut() = pick(upstream.headers(), shown);
    if let Some(length) = upstream.content_length() {
        response.headers_mut().insert(header::CONTENT_LENGTH, length.into());
    }
    set(&mut response, header::X_CONTENT_TYPE_OPTIONS, "nosniff");
    *response.body_mut() = Body::from_stream(upstream.bytes_stream());
    response
}
