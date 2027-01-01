//! `phones.*` for clients, and the address of a picture. The phone of an Android sandbox is told by the machine that keeps the
//! sandbox, and everything about it goes on to the box ([`super::boxes`]).

use axum::extract::ws::WebSocketUpgrade;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse as _, Response};
use axum::routing::get;
use base64::Engine as _;
use kybern_protocol::methods::{
    Empty, Method as _, PhonesFix, PhonesList, PhonesScreenControl, PhonesScreenOpen, PhonesScreenshot, PhonesStart, PhonesStop,
};
use kybern_protocol::{
    PhoneParams, PhonesFixParams, PhonesFixResult, PhonesListParams, PhonesScreenControlParams, PhonesScreenOpenResult,
    PhonesScreenshotResult, Problem, RpcError,
};
use serde_json::Value;

use super::boxes;
use super::stream::{self, Wish};
use crate::previews::tickets::TicketKind;
use crate::rpc::{ok, parse};
use crate::sandbox::phone_host;
use crate::state::AppState;
use crate::ws::ConnectionCtx;

pub fn refused(problem: Box<Problem>) -> RpcError {
    crate::sandbox::refusal(&problem)
}

pub async fn answer(state: &AppState, ctx: &ConnectionCtx, method: &str, params: Value) -> Result<Value, RpcError> {
    let phones = &state.phones;
    let principal = ctx.principal.token_id;
    match method {
        PhonesList::NAME => {
            let PhonesListParams { open } = parse(params)?;
            // Whoever may only look gets nothing fetched or started.
            let open = open && ctx.principal.scopes.contains(&kybern_protocol::Scope::OrchestrationOperate);
            let mut list = phones.list(open).await;
            list.phones.extend(boxes::list(state, open));
            list.phones.extend(phone_host::list(state, open));
            ok(list)
        }
        PhonesStart::NAME => {
            let PhoneParams { phone } = parse(params)?;
            match boxes::id_in(&phone) {
                Some(box_id) if phone_host::of_phone(&state.store, &phone).is_some() => {
                    phone_host::start(state, box_id, boxes::own_in(&phone)).await?;
                }
                Some(box_id) => {
                    let state = state.clone();
                    tokio::spawn(async move { state.sandboxes.wake_box(box_id).await });
                }
                None => phones.start(&phone).await.map_err(refused)?,
            }
            ok(Empty {})
        }
        PhonesStop::NAME => {
            let PhoneParams { phone } = parse(params)?;
            if let Some(mac) = phone_host::of_phone(&state.store, &phone) {
                phone_host::stop(state, &mac, &phone).await?;
                return ok(Empty {});
            }
            if boxes::id_in(&phone).is_some() {
                return Err(RpcError::invalid_params("this phone is on for as long as its sandbox is"));
            }
            phones.stop(&phone).await.map_err(refused)?;
            ok(Empty {})
        }
        PhonesScreenOpen::NAME => {
            let PhoneParams { phone } = parse(params)?;
            let ticket = match boxes::id_in(&phone) {
                Some(box_id) => boxes::open(state, box_id, &phone, principal).await?,
                None => state.previews.mint_phone(TicketKind::Phone { phone, control: false }, principal),
            };
            ok(PhonesScreenOpenResult { path: format!("/phone/{ticket}"), ticket })
        }
        PhonesScreenControl::NAME => {
            let asked: PhonesScreenControlParams = parse(params)?;
            let Some(kind) = state.previews.allow_phone(&asked.ticket, principal) else {
                return Err(RpcError::not_found("the phone's ticket"));
            };
            if let TicketKind::BoxPhone { box_id, .. } = kind {
                boxes::call(state, box_id, PhonesScreenControl::NAME, &asked).await?;
            }
            ok(Empty {})
        }
        PhonesScreenshot::NAME => {
            let PhoneParams { phone } = parse(params)?;
            if let Some(box_id) = boxes::id_in(&phone) {
                return boxes::screenshot(state, box_id, &phone).await;
            }
            let png = phones.screenshot(&phone).await.map_err(refused)?;
            ok(PhonesScreenshotResult { png: base64::engine::general_purpose::STANDARD.encode(png) })
        }
        PhonesFix::NAME => {
            let PhonesFixParams { need } = parse(params)?;
            ok(PhonesFixResult { url: phones.fix(need).await.map_err(refused)? })
        }
        _ => Err(RpcError::method_not_found(method)),
    }
}

pub fn is_method(method: &str) -> bool {
    method.starts_with("phones.")
}

pub fn routes() -> axum::Router<AppState> {
    axum::Router::new().route("/phone/{ticket}/stream", get(picture))
}

async fn picture(
    State(state): State<AppState>,
    Path(ticket): Path<String>,
    Query(wish): Query<Wish>,
    uri: axum::http::Uri,
    socket: WebSocketUpgrade,
) -> Response {
    let Some(info) = state.previews.lookup(&ticket) else { return StatusCode::NOT_FOUND.into_response() };
    // Everything that a client sends is small.
    let socket = socket.max_message_size(512 * 1024);
    match info.kind {
        TicketKind::Phone { phone, .. } => socket.on_upgrade(move |socket| stream::serve(state, phone, ticket, wish, socket)),
        TicketKind::BoxPhone { box_id, .. } => {
            let path = uri.path_and_query().map(|path| path.as_str().to_owned()).unwrap_or_default();
            let Some(link) = state.sandboxes.open_link(box_id) else { return StatusCode::SERVICE_UNAVAILABLE.into_response() };
            let watching = phone_host::watches(&state, box_id);
            crate::sandbox::http::pass_on(state, link, ticket, path, socket, watching)
        }
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}
