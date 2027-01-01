//! What a box may ask its home machine for: the whole list. A task that opens a kind changes its arm here, and checks
//! there what the box asks for.
//!
//! The box is what is trusted or not, never one thread in it: its threads can read each other's files, so any of them
//! can ask in another's name. `request.thread_id` is a thread the home machine placed in that box, which was checked
//! before; whatever else `params` names has to belong to that thread too.

use kybern_protocol::*;
use serde::de::DeserializeOwned;
use serde_json::Value;
use uuid::Uuid;

use super::calls::{Asked, Kind, Told};
use crate::mcp_gateway::boxed;
use crate::orchestrator::browser_open::OpenPage;
use crate::orchestrator::sandbox_tools::ToolCall;
use crate::state::AppState;

/// Kybern's tools that an agent in a box may use, with what a call counts as. The box shows its agents this list, and
/// the home machine refuses every other name.
pub const TOOLS: &[(&str, Kind)] = &[
    ("kybern_notes_search", Kind::Any),
    ("kybern_note_read", Kind::Any),
    ("kybern_note_create", Kind::Write),
    ("kybern_note_append", Kind::Write),
    ("kybern_note_update", Kind::Write),
    ("kybern_tasks_list", Kind::Any),
    ("kybern_task_read", Kind::Any),
    ("kybern_task_create", Kind::Write),
    ("kybern_task_update", Kind::Write),
    ("kybern_task_claim", Kind::Write),
    ("kybern_ask_user", Kind::Question),
    ("kybern_request_secret", Kind::Question),
    ("kybern_html_publish", Kind::Page),
    ("kybern_preview_open", Kind::Page),
    ("kybern_pull_request_create", Kind::Write),
    ("kybern_agent_capabilities", Kind::Any),
    ("kybern_agent_delegate", Kind::Write),
    ("kybern_agent_status", Kind::Any),
    ("kybern_agent_wait", Kind::Any),
    ("kybern_agent_cancel", Kind::Any),
    ("kybern_pending_questions", Kind::Any),
    ("kybern_answer_question", Kind::Any),
    ("kybern_phone_list", Kind::Any),
    ("kybern_phone_open", Kind::Any),
    ("kybern_phone_use", Kind::Any),
    ("kybern_phone_close", Kind::Any),
];

/// A published page has its pictures in it.
const MAX_PAGE_BYTES: usize = 27 * 1024 * 1024;
const MAX_TOOL_BYTES: usize = 256 * 1024;

/// Answer a request of `box_id`.
pub async fn answer(state: &AppState, box_id: Uuid, request: BoxRequest) -> Result<Value, RpcError> {
    let thread_id = request.thread_id;
    let refused = |why: &str| {
        tracing::warn!(target: "kybern::sandbox", %box_id, %thread_id, kind = ?request.kind, why, "refused a request from a box");
        Err(RpcError::new(codes::FORBIDDEN, why))
    };
    let place = state.store.sandbox_box_thread(box_id, thread_id).map_err(RpcError::internal)?;
    if place.is_none_or(|place| place.left_at.is_some()) {
        return refused("this thread isn't in this sandbox");
    }
    if matches!(request.kind, BoxRequestKind::Tool | BoxRequestKind::Mcp | BoxRequestKind::OpenPage) {
        let thread = state.store.thread_get(thread_id).map_err(RpcError::internal)?;
        if thread.is_none_or(|thread| thread.status == ThreadStatus::Archived) {
            return refused("this thread is archived");
        }
    }
    match request.kind {
        BoxRequestKind::Tool => {
            let asked: Asked<ToolCall> = read(request.params)?;
            if let Some(call) = &asked.new {
                let Some((name, kind)) = TOOLS.iter().find(|(name, _)| *name == call.name) else {
                    return refused("agents in sandboxes don't have this tool");
                };
                let most = if *name == "kybern_html_publish" { MAX_PAGE_BYTES } else { MAX_TOOL_BYTES };
                if json_size(&call.arguments) > most {
                    return refused("the tool's arguments are too large");
                }
                count(state, box_id, *kind)?;
            }
            let (state, call_id) = (state.clone(), asked.call);
            let run = |call: ToolCall| -> Result<_, RpcError> {
                let state = state.clone();
                Ok(Box::pin(async move {
                    let done = state.orchestrator.tool_for_sandbox(&state, box_id, thread_id, call_id, call).await;
                    done.map_err(|error| error.to_string().chars().take(4000).collect::<String>())
                }) as futures::future::BoxFuture<'static, _>)
            };
            told(state.sandboxes.calls.answer(box_id, thread_id, asked, run).await)
        }
        BoxRequestKind::Mcp => {
            let asked: Asked<boxed::Request> = read(request.params)?;
            if let Some(new) = &asked.new {
                if new.size() > crate::mcp_gateway::relay::MAX_REQUEST_BYTES {
                    return refused("the request is too large");
                }
                count(state, box_id, Kind::Any)?;
            }
            let state = state.clone();
            let run = |new: boxed::Request| -> Result<_, RpcError> {
                let state = state.clone();
                Ok(Box::pin(async move { boxed::answer(&state, thread_id, new).await }) as futures::future::BoxFuture<'static, _>)
            };
            told(state.sandboxes.calls.answer(box_id, thread_id, asked, run).await)
        }
        BoxRequestKind::OpenPage => {
            count(state, box_id, Kind::Question)?;
            let page: OpenPage = read(request.params)?;
            Ok(state.orchestrator.show_page_of_sandbox(thread_id, page).await.to_json())
        }
        BoxRequestKind::Push => super::push::answer(state, box_id, &request).await,
        BoxRequestKind::RenewSignIn => {
            let asked = serde_json::from_value(request.params).map_err(|_| RpcError::invalid_params("which agent?"))?;
            let sign_in = super::sign_in::give::renew(state, box_id, thread_id, asked).await?;
            serde_json::to_value(sign_in).map_err(RpcError::internal)
        }
    }
}

fn read<T: DeserializeOwned>(params: Value) -> Result<T, RpcError> {
    serde_json::from_value(params).map_err(|_| RpcError::invalid_params("this request can't be read"))
}

fn told(told: Result<Told, RpcError>) -> Result<Value, RpcError> {
    serde_json::to_value(told?).map_err(RpcError::internal)
}

fn count(state: &AppState, box_id: Uuid, kind: Kind) -> Result<(), RpcError> {
    state.sandboxes.calls.count(box_id, Kind::Any)?;
    if kind == Kind::Any { Ok(()) } else { state.sandboxes.calls.count(box_id, kind) }
}

/// The length of `value` as JSON, without writing it.
pub fn json_size(value: &impl serde::Serialize) -> usize {
    struct Count(usize);
    impl std::io::Write for Count {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0 += bytes.len();
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let mut count = Count(0);
    serde_json::to_writer(&mut count, value).map_or(usize::MAX, |()| count.0)
}
