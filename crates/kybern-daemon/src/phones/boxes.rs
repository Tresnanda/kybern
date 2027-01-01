//! The phones of Android sandboxes, as their home machine tells of them. A box has one, which is on for as long as the box is awake.
//! Its picture and everything done on it pass through here to the box, and looking never wakes one.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use anyhow::{Context as _, Result, anyhow, ensure};
use kybern_protocol::methods::{Method as _, PhonesList, PhonesScreenOpen, PhonesScreenshot, PreviewOpen, PreviewOpenResult};
use kybern_protocol::{
    Phone, PhoneParams, PhoneSandbox, PhoneState, PhoneSystem, PhonesListParams, PhonesListResult, PhonesScreenOpenResult,
    PhonesScreenshotResult, PhonesState, RpcError, SandboxBoxState, SandboxSystem, ThreadId,
};
use kybern_store::SandboxBoxRow;
use serde::Serialize;
use serde_json::{Value, json};
use uuid::Uuid;

use super::lock;
use crate::previews::tickets::TicketKind;
use crate::sandbox::{names, systems};
use crate::state::AppState;

const BOX: &str = "box:";
/// How long what a box said is told again before it is asked once more.
const FRESH: Duration = Duration::from_millis(1500);

/// What the boxes said last, and their servers that a phone elsewhere looks at.
#[derive(Default)]
pub struct Boxes {
    said: Mutex<HashMap<Uuid, Said>>,
    relays: tokio::sync::Mutex<HashMap<(Uuid, u16), Relay>>,
}

/// A server of a box on a port of this machine.
struct Relay {
    port: u16,
    ticket: String,
}

struct Said {
    at: Instant,
    asking: bool,
    list: Option<PhonesListResult>,
}

pub fn id_in(phone: &str) -> Option<Uuid> {
    phone.strip_prefix(BOX)?.parse().ok()
}

/// The phone of each box. This asks the boxes again in the background.
pub fn list(state: &AppState, open: bool) -> Vec<Phone> {
    if state.box_home.is_some() {
        return Vec::new();
    }
    let boxes = state.store.sandbox_boxes().unwrap_or_default();
    let androids = boxes.into_iter().filter(|row| systems::is(row, SandboxSystem::Android) && row.closing_at.is_none());
    androids.map(|row| phone(&row, if row.state == SandboxBoxState::Awake { ask(state, row.id, open) } else { None })).collect()
}

fn phone(row: &SandboxBoxRow, said: Option<PhonesListResult>) -> Phone {
    let theirs = said.as_ref().and_then(|list| list.phones.first());
    let state = match row.state {
        SandboxBoxState::Awake | SandboxBoxState::Starting => theirs.map_or(PhoneState::Starting, |phone| phone.state),
        _ => PhoneState::Off,
    };
    Phone {
        id: format!("{BOX}{}", row.id),
        name: theirs.map_or_else(|| "Android 14".into(), |phone| phone.version.clone()),
        system: PhoneSystem::Android,
        version: theirs.map_or_else(|| "Android 14".into(), |phone| phone.version.clone()),
        // What gets ready there is no phone to look at yet.
        state: if said.as_ref().is_some_and(|list| list.state == PhonesState::Installing) { PhoneState::Starting } else { state },
        fresh: false,
        real: false,
        width: theirs.map_or(720, |phone| phone.width),
        height: theirs.map_or(1280, |phone| phone.height),
        sandbox: Some(PhoneSandbox {
            box_id: row.id,
            name: names::shown(&row.name).unwrap_or_else(|| "Android sandbox".into()),
            asleep: row.state == SandboxBoxState::Asleep,
        }),
        problem: said.as_ref().and_then(|list| list.problem.clone()).or_else(|| theirs.and_then(|phone| phone.problem.clone())),
    }
}

fn ask(state: &AppState, box_id: Uuid, open: bool) -> Option<PhonesListResult> {
    let mut boxes = lock(&state.phone_boxes.said);
    let said = boxes.entry(box_id).or_insert(Said { at: Instant::now(), asking: false, list: None });
    if !said.asking && (said.list.is_none() || said.at.elapsed() >= FRESH) {
        said.asking = true;
        let state = state.clone();
        tokio::spawn(async move {
            let list = call(&state, box_id, PhonesList::NAME, &PhonesListParams { open }).await;
            let list = list.ok().and_then(|list| serde_json::from_value(list).ok());
            lock(&state.phone_boxes.said).insert(box_id, Said { at: Instant::now(), asking: false, list });
        });
    }
    said.list.clone()
}

/// Ask an awake box. One that is asleep stays asleep.
pub async fn call(state: &AppState, box_id: Uuid, method: &str, params: &impl Serialize) -> Result<Value, RpcError> {
    let link = state.sandboxes.open_link(box_id).ok_or_else(|| crate::sandbox::refusal(&crate::sandbox::asleep()))?;
    let params = serde_json::to_value(params).map_err(RpcError::internal)?;
    link.call(method, params).await.map_err(crate::sandbox::forward::answer_of)
}

async fn theirs(state: &AppState, box_id: Uuid) -> Result<PhoneParams, RpcError> {
    let list = call(state, box_id, PhonesList::NAME, &PhonesListParams { open: true }).await?;
    let list: PhonesListResult = serde_json::from_value(list).map_err(RpcError::internal)?;
    let phone = list.phones.into_iter().next().ok_or_else(|| RpcError::not_found("the sandbox's phone"))?;
    Ok(PhoneParams { phone: phone.id })
}

/// A ticket for the picture, which works on both sides.
pub async fn open(state: &AppState, box_id: Uuid, principal: Uuid) -> Result<String, RpcError> {
    let phone = theirs(state, box_id).await?;
    let opened = call(state, box_id, PhonesScreenOpen::NAME, &phone).await?;
    let opened: PhonesScreenOpenResult = serde_json::from_value(opened).map_err(RpcError::internal)?;
    if !state.previews.adopt_phone(&opened.ticket, TicketKind::BoxPhone { box_id, control: false }, principal) {
        return Err(RpcError::internal("the sandbox's answer can't be used"));
    }
    Ok(opened.ticket)
}

pub async fn screenshot(state: &AppState, box_id: Uuid) -> Result<Value, RpcError> {
    let phone = theirs(state, box_id).await?;
    let taken = call(state, box_id, PhonesScreenshot::NAME, &phone).await?;
    let taken: PhonesScreenshotResult = serde_json::from_value(taken).map_err(RpcError::internal)?;
    crate::rpc::ok(taken)
}

/// A port of this machine on which `port` of the box answers, for a phone that isn't in it. It lasts as long as the preview that it is,
/// so archiving the thread ends it.
pub async fn relay(state: &AppState, box_id: Uuid, thread_id: ThreadId, port: u16) -> Result<u16> {
    let mut relays = state.phone_boxes.relays.lock().await;
    relays.retain(|_, relay| state.previews.peek(&relay.ticket).is_some());
    if let Some(relay) = relays.get(&(box_id, port)) {
        return Ok(relay.port);
    }
    let asked = json!({ "thread_id": thread_id, "target": format!("http://localhost:{port}"), "proxy": true });
    let opened =
        call(state, box_id, PreviewOpen::NAME, &asked).await.map_err(|error| anyhow!("port {port} can't be reached: {}", error.message))?;
    let opened: PreviewOpenResult = serde_json::from_value(opened)?;
    let ticket = opened.ticket.context("the sandbox doesn't show this port")?;
    ensure!(state.previews.adopt(&ticket, TicketKind::Box { files: false }, thread_id, None), "the sandbox's answer can't be used");
    let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).await?;
    let here = listener.local_addr()?.port();
    let app = axum::Router::new().fallback({
        let (state, ticket) = (state.clone(), ticket.clone());
        move |request| pass(state.clone(), ticket.clone(), request)
    });
    let (state, still) = (state.clone(), ticket.clone());
    tokio::spawn(async move {
        let over = async move {
            while state.previews.peek(&still).is_some() && !state.shutdown.is_cancelled() {
                tokio::time::sleep(Duration::from_secs(5)).await;
            }
        };
        let _ = axum::serve(listener, app).with_graceful_shutdown(over).await;
    });
    relays.insert((box_id, port), Relay { port: here, ticket });
    Ok(here)
}

/// What the phone asks of `/` is at the ticket's address.
async fn pass(state: AppState, ticket: String, mut request: axum::extract::Request) -> axum::response::Response {
    use axum::response::IntoResponse as _;
    let path = request.uri().path_and_query().map_or("/", |path| path.as_str());
    let Ok(uri) = format!("/preview-proxy/{ticket}{path}").parse() else { return axum::http::StatusCode::BAD_REQUEST.into_response() };
    *request.uri_mut() = uri;
    let answer = crate::sandbox::http::preview(&state, &ticket, false, request).await;
    answer.unwrap_or_else(|| axum::http::StatusCode::GONE.into_response())
}
