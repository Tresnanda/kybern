//! The one rule for requests about a sandbox thread: answered here, forwarded to its box, or refused.
//!
//! `rpc::dispatch` asks [`answer`] first, for every request of every client. Every method of the protocol is in one of
//! the lists below, and a test fails while one is missing. A method that is in none is refused for a sandbox thread, so
//! a new one is neither forwarded nor run on this machine by accident.
//!
//! What a box answers is untrusted: it is read as the method's own result type, and ids that work on this machine
//! (terminals, preview tickets) are checked before a client gets them.

use std::collections::HashMap;
use std::sync::{Arc, LazyLock};

use kybern_protocol::methods::*;
use kybern_protocol::*;
use serde_json::Value;
use uuid::Uuid;

use super::home_copy::their_error;
use super::life::Event;
use super::link::{Link, LinkError};
use super::place::{self, Given};
use super::{refusal, unreachable, unsupported};
use crate::previews::tickets::TicketKind;
use crate::state::AppState;
use crate::ws::ConnectionCtx;

/// Terminals of one thread this machine remembers.
const MAX_TERMINALS: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Route {
    /// This machine answers, for a sandbox thread as for any other: from the conversation it keeps, or because the
    /// request has nothing to do with where a thread runs. Never wakes a box.
    Home,
    /// The box answers, and is woken for it: somebody wants something done there.
    Box,
    /// The box answers if it is awake. Looking never wakes it.
    AwakeBox,
    /// A queued message: whoever has it changes it.
    Queue,
    /// Not possible for a sandbox thread. Doing it here would use this machine's files or accounts.
    Refuse,
}

macro_rules! forwarded {
    ($($method:ident => $route:ident),* $(,)?) => {
        const FORWARDED: &[(&str, Route)] = &[$(($method::NAME, Route::$route)),*];

        /// What the box answered, as the method's own result.
        fn check(method: &str, result: Value) -> Result<Value, RpcError> {
            match method {
                $($method::NAME => typed::<$method>(result),)*
                _ => Err(unreadable()),
            }
        }
    };
}

forwarded! {
    // The agent.
    ThreadsSteer => Box,
    ThreadsAnswer => Box,
    ThreadsCompact => Box,
    ThreadsSessionClear => Box,
    ThreadsRecoverOmpAnswer => Box,
    ThreadsInterrupt => AwakeBox,
    ThreadsRelease => AwakeBox,
    ApprovalsRespond => Box,
    TaskStop => AwakeBox,
    TaskBackground => AwakeBox,
    // Its files and changes.
    ThreadFileRead => AwakeBox,
    ThreadFilesResolve => AwakeBox,
    ThreadFileWrite => Box,
    FilesList => AwakeBox,
    FilesSearch => AwakeBox,
    ArtifactRead => AwakeBox,
    ArtifactPreview => AwakeBox,
    ThreadVideo => AwakeBox,
    SecretsTarget => Box,
    SecretsStore => Box,
    GitStatusMethod => AwakeBox,
    GitCommit => Box,
    ThreadsDiff => AwakeBox,
    ThreadsCompare => AwakeBox,
    ThreadsCommit => AwakeBox,
    ThreadsRevert => Box,
    // This machine pushes the branch and opens it.
    PrCreate => Box,
    PrCreateGroup => Box,
    // Terminals and previews.
    TerminalsCreate => Box,
    TerminalsList => AwakeBox,
    TerminalsTail => AwakeBox,
    TerminalsInput => AwakeBox,
    TerminalsResize => AwakeBox,
    TerminalsClose => AwakeBox,
    TerminalsSubscribe => AwakeBox,
    PreviewOpen => Box,
    PreviewServersList => AwakeBox,
    // Its screen. Looking at a sleeping one never wakes it: that is what `sandbox.wake` is for.
    SandboxScreenOpen => AwakeBox,
    SandboxScreenControl => AwakeBox,
    SandboxWake => Box,
}

/// A message in the queue is here until the box was given it, and there afterwards.
const QUEUE: &[&str] = &["queue.update", "queue.remove"];

const REFUSED: &[&str] = &[
    // It would read or change folders of this machine, or act with its accounts.
    "threads.fork_note",
    "threads.fork_to_machine",
    "threads.move_to_machine",
    "threads.move_abandon",
    "threads.worktree.inspect",
    "threads.worktree.remove",
    "threads.files.outside",
    "threads.switch_continue",
    "threads.account_wait.continue",
    "threads.permissions.apply",
    "requests.act",
    "requests.login.handoff",
    "integrations.login",
    // The project's own checkout on this machine. The thread's files are asked for with `threads.files.*`.
    "files.read",
    "files.write",
    "github.pr.action",
    // An agent there shows a page with its tool, which embeds what the page needs. Apps of MCP servers aren't shown.
    "threads.visuals.publish",
    "threads.visuals.preview",
    "threads.mcp_apps.frame",
    "threads.mcp_apps.tool",
    "threads.mcp_apps.call",
    "threads.mcp_apps.read",
    "threads.mcp_apps.context",
    // The agents an agent starts have no thread of their own here.
    "subagents.send",
    "subagents.send_to_parent",
];

const HOME: &[&str] = &[
    // The conversation: from the copy kept here.
    "threads.list",
    "threads.get",
    "threads.read",
    "threads.find",
    "threads.search",
    "threads.tool_output",
    "threads.checkpoints",
    "threads.artifacts.list",
    "threads.visuals.read",
    "threads.visuals.frame",
    "threads.visuals.revoke",
    "threads.visuals.snapshot",
    "subagents.messages",
    "events.subscribe",
    "events.follow",
    "events.unsubscribe",
    "events.range",
    "approvals.list",
    "tasks.list",
    "queue.list",
    "requests.progress",
    // A page that a program in the box wants to open: the row is here, and so is what checks its way back.
    "threads.browser.resolve",
    "threads.browser.callback",
    "browser.handoff",
    "computer.frame",
    // What belongs to this machine: the thread's title, choices, notes, archive state, and its next message, which
    // waits here for the box.
    "threads.create",
    "threads.send",
    "queue.add",
    "threads.update",
    "threads.target.get",
    "threads.target.set",
    "threads.archive",
    "threads.unarchive",
    "threads.regenerateTitle",
    "threads.notes.get",
    "threads.notes.set",
    "threads.messages.list",
    "threads.messages.deliver",
    "threads.messages.dismiss",
    "cleanup.thread",
    "cleanup.thread.stop",
    "previews.close",
    "terminals.unsubscribe",
    "phones.list",
    "phones.start",
    "phones.stop",
    "phones.screen.open",
    "phones.screen.control",
    "phones.screenshot",
    "phones.fix",
    "sandboxes.project.get",
    "sandboxes.project.update",
    "sandboxes.sizes",
    "sandboxes.agents.get",
    "sandboxes.agents.stop",
    "sandbox.get",
    "sandbox.sleep",
    "sandbox.delete",
    "sandbox.check_out",
    "sandbox.retry",
    "sandbox.run_here",
    "sandboxes.cost",
    "sandboxes.list",
    "sandboxes.prepared.delete",
    "sandboxes.create",
    "sandboxes.ahead",
    "sandboxes.retry",
    "sandboxes.delete",
    "sandboxes.rename",
    // Not about a thread's box at all.
    "daemon.info",
    "daemon.shutdown",
    "daemon.activity",
    "storage.stats",
    "storage.reclaim",
    "sessions.list",
    "sessions.resume",
    "sessions.scan_projects",
    "sessions.scan_get",
    "sessions.scan_cancel",
    "sessions.import_all",
    "sessions.import_get",
    "sessions.import_cancel",
    "providers.list",
    "providers.accounts.create",
    "providers.accounts.sign_in",
    "providers.accounts.usage",
    "providers.accounts.list",
    "providers.accounts.login.start",
    "providers.accounts.login.get",
    "providers.accounts.login.input",
    "providers.accounts.login.cancel",
    "providers.accounts.login.finish",
    "providers.accounts.login.handoff",
    "providers.accounts.login.handoff.cancel",
    "providers.accounts.update",
    "providers.accounts.sign_out",
    "providers.accounts.remove",
    "providers.accounts.catalog",
    "accounts.offers",
    "harness_updates.check",
    "harness_updates.list",
    "harness_updates.run",
    "harness_updates.run_all",
    "daemon_update.status",
    "daemon_update.check",
    "daemon_update.run",
    "app_updater.attach",
    "app_updater.report",
    "projects.list",
    "projects.logos",
    "projects.logos.find",
    "projects.logos.set",
    "projects.browse",
    "projects.add",
    "projects.update",
    "projects.members.retry",
    "projects.remove",
    "projects.scan_repos",
    "projects.members.status",
    "projects.map",
    "projects.instructions.create",
    "projects.provision_plan",
    "projects.provision",
    "projects.provision.status",
    "spaces.list",
    "spaces.create",
    "spaces.update",
    "spaces.delete",
    "spaces.reorder",
    "spaces.place",
    "delegations.worktree_remove",
    "delegations.remote_list",
    "coordinator.get",
    "coordinator.open",
    "coordinator.setup",
    "coordinator.switch_harness",
    "coordinator.refresh_context",
    "coordinator.edit_handoff",
    "tasks.items.list",
    "tasks.items.get",
    "tasks.items.create",
    "tasks.items.update",
    "tasks.items.delete",
    "tasks.items.restore",
    "tasks.items.send",
    "tasks.items.send_batch",
    "tasks.items.followup",
    "settings.get",
    "settings.update",
    "settings.network_view",
    "settings.share",
    "computer.status",
    "computer.setup",
    "computer.notes.list",
    "computer.notes.set",
    "cursor.status",
    "cursor.setup",
    "acp.registry.list",
    "acp.registry.icons",
    "acp.agents.list",
    "acp.agents.install",
    "acp.agents.add_local",
    "acp.agents.update",
    "acp.agents.set_secret",
    "acp.agents.remove",
    "secrets.push",
    "sandbox.sign_ins.list",
    "sandbox.sign_ins.start",
    "sandbox.sign_ins.get",
    "sandbox.sign_ins.submit_code",
    "sandbox.sign_ins.choose_plan",
    "sandbox.sign_ins.cancel",
    "sandbox.sign_ins.set_key",
    "sandbox.sign_ins.use_account",
    "sandbox.sign_ins.prefer",
    "sandbox.sign_ins.remove",
    "sandbox.github.get",
    "sandbox.github.set",
    "sandbox.github.set_token",
    "sandbox.github.remove_token",
    "sandboxes.services.list",
    "sandboxes.services.connect",
    "sandboxes.services.disconnect",
    "sandboxes.connect.start",
    "sandboxes.connect.get",
    "sandboxes.connect.cancel",
    "usage.summary",
    "usage.limits",
    "access.pairing.create",
    "access.exposure.get",
    "access.exposure.set",
    "access.tokens.list",
    "access.tokens.revoke",
    "git.branches",
    "github.pr.list",
    "github.pr.detail",
    "github.pr.page",
    "github.issue.list",
    "github.issue.detail",
    "github.issue.comment",
    "github.actions.runs",
    "github.actions.run",
    "github.actions.log",
    "github.actions.workflows",
    "github.actions.workflow",
    "github.actions.action",
    "github.actions.dispatch",
    "github.starred",
    "github.star",
    "files.send",
    "skills.list",
    "skills.inventory",
    "skills.network_view",
    "skills.copy",
    "plugins.inventory",
    "plugins.network_view",
    "plugins.copy",
    "integrations.list",
    "integrations.change",
    "mcp.servers.list",
    "mcp.servers.save",
    "mcp.servers.remove",
    "mcp.found",
    "mcp.signin",
    "mcp.signin.handoff",
    "mcp.signin.dismiss",
    "mcp.accounts.add",
    "mcp.accounts.update",
    "mcp.accounts.remove",
    "mcp.signout",
    "mcp.check",
    "mcp.icon",
    "previews.server.open",
    "previews.probe",
    "cleanup.worktrees",
    "cleanup.worktree.usage",
    "cleanup.worktree.clean",
    "notes.list",
    "notes.get",
    "notes.create",
    "notes.update",
    "notes.pin",
    "notes.move",
    "notes.delete",
    "notes.restore",
    "notes.purge",
    "notes.search",
    "notes.tidy_offer",
    "notes.tidy_snooze",
    "notes.tidy_start",
    "schedules.list",
    "schedules.get",
    "schedules.create",
    "schedules.update",
    "schedules.set_enabled",
    "schedules.delete",
    "schedules.run",
    "schedules.preview",
    "schedules.move",
    "network.cached_lists",
    "network.status",
    "network.set_enabled",
    "network.add",
    "network.code.create",
    "network.join",
    "network.remove",
    "network.pause",
    "network.rename",
    "network.merge",
    "network.rejoin",
    "network.client_grant",
    "network.relay_page.open",
    "network.relay_page.close",
    "network.routes",
    "network.allow.set",
    "network.update_all",
    "network.doctor",
    "network.follow_updates.set",
    "network.keep_reachable.set",
    "machines.info",
    "connect.status",
    "connect.sign_in",
    "connect.sign_in.answer",
    "connect.sign_in.cancel",
    "connect.sign_out",
    "connect.invite",
    "connect.remove",
    "connect.decide",
    "connect.set",
    "connect.account.delete",
    "outbox.list",
    "outbox.retry",
    "outbox.cancel",
    "outbox.enqueue",
    "login.broker.status",
    "login.broker.bind",
    "login.broker.set",
    "ports.forward",
    "ports.list",
    "ports.stop",
    "ports.keep",
    "clipboard.set",
    "clipboard.get",
    "clipboard.status",
];

static ROUTES: LazyLock<HashMap<&'static str, Route>> = LazyLock::new(|| {
    let plain = [(HOME, Route::Home), (QUEUE, Route::Queue), (REFUSED, Route::Refuse)];
    let plain = plain.into_iter().flat_map(|(methods, route)| methods.iter().map(move |method| (*method, route)));
    FORWARDED.iter().copied().chain(plain).collect()
});

/// How `method` is answered for a sandbox thread; `None` for one that nobody decided on.
pub fn route_of(method: &str) -> Option<Route> {
    // One machine asks another these; what they do to a thread goes through the orchestrator.
    if method.starts_with("peer.") {
        return Some(Route::Home);
    }
    // Between a home machine and a box: no client of this machine has a use for them.
    if method.starts_with("box.") {
        return Some(Route::Refuse);
    }
    ROUTES.get(method).copied()
}

/// The answer to a request this machine doesn't handle itself, or `None` to let the ordinary handler answer.
pub async fn answer(state: &AppState, ctx: &ConnectionCtx, method: &str, params: &Value) -> Option<Result<Value, RpcError>> {
    if state.box_home.is_some() {
        let refused = || Err(RpcError::new(codes::FORBIDDEN, "a daemon in a sandbox only works on its threads"));
        return (!super::box_mode::allows(method)).then(refused);
    }
    if method.starts_with("box.") {
        return Some(Err(RpcError::method_not_found(method)));
    }
    let route = route_of(method);
    if route == Some(Route::Home) || (matches!(method, ApprovalsRespond::NAME | RequestsAct::NAME) && is_own_card(state, params)) {
        return None;
    }
    let thread_id = subject(state, params)?;
    let thread = match state.store.thread_get(thread_id) {
        Ok(Some(thread)) if thread.sandbox.is_some() => thread,
        Ok(_) => return None,
        Err(error) => return Some(Err(RpcError::internal(error))),
    };
    let refuse = || Err(refusal(&unsupported(format!("{method} isn't possible for a thread in a sandbox"))));
    Some(match route {
        Some(Route::Box) if thread.status == ThreadStatus::Archived => {
            let problem =
                unsupported("the thread is archived").with_copy("This thread is archived", "Unarchive it to use its sandbox again.");
            Err(refusal(&problem))
        }
        Some(Route::Box) => forward(state, ctx, thread_id, method, params.clone(), true).await,
        Some(Route::AwakeBox) => forward(state, ctx, thread_id, method, params.clone(), false).await,
        Some(Route::Queue) => queued(state, thread_id, method, params.clone()).await,
        Some(Route::Refuse) | None => refuse(),
        Some(Route::Home) => return None,
    })
}

/// Whether an answer is to a card of this machine itself, which no box knows.
fn is_own_card(state: &AppState, params: &Value) -> bool {
    let card = params.get("approval_id").and_then(Value::as_str).and_then(|id| id.parse().ok());
    let card = card.and_then(|id| state.store.approval_get(id).ok().flatten());
    card.is_some_and(|(card, _)| state.orchestrator.is_home_card(&card))
}

/// The thread a request is about: named, or the one its approval or terminal belongs to.
fn subject(state: &AppState, params: &Value) -> Option<ThreadId> {
    let id = |key: &str| params.get(key)?.as_str()?.parse::<Uuid>().ok();
    if let Some(thread_id) = id("thread_id") {
        return Some(thread_id);
    }
    if let Some(approval) = id("approval_id") {
        return Some(state.store.approval_get(approval).ok()??.0.thread_id);
    }
    state.sandboxes.terminal(id("terminal_id")?)
}

async fn forward(
    state: &AppState,
    ctx: &ConnectionCtx,
    thread_id: ThreadId,
    method: &str,
    mut params: Value,
    wake: bool,
) -> Result<Value, RpcError> {
    if method == ThreadsInterrupt::NAME {
        // The agents that this one started stop with it, also when its box doesn't answer.
        state.orchestrator.delegation_stop_descendants(thread_id).await;
    }
    if wake {
        state.orchestrator.sandbox_revive(thread_id).map_err(crate::rpc::bad)?;
        state.sandboxes.tell_box_of(thread_id, Event::Needed(thread_id));
    }
    let link = state.sandboxes.link(&state.store, thread_id, wake).await.map_err(|problem| refusal(&problem))?;
    if method == TerminalsSubscribe::NAME {
        return follow_terminal(ctx, &link, parse(params)?).await;
    }
    match method {
        PrCreate::NAME => return crate::rpc::ok(super::pull_request::create(state, &link, thread_id, parse(params)?).await?),
        PrCreateGroup::NAME => {
            return crate::rpc::ok(super::pull_request::create_group(state, &link, thread_id, parse(params)?).await?);
        }
        ArtifactPreview::NAME => {
            // The page is shown from this machine, as one of its own is.
            let file = check(ArtifactRead::NAME, link.call(ArtifactRead::NAME, params).await.map_err(answer_of)?)?;
            let ticket = crate::artifacts::issue_file(parse(file)?).map_err(crate::rpc::bad)?;
            return crate::rpc::ok(ArtifactPreviewResult { ticket });
        }
        GitStatusMethod::NAME => {
            let asked = parse(params)?;
            let status = link.call_typed::<GitStatusMethod>(&asked);
            let (status, mut open) = tokio::join!(status, super::pull_request::open_of(state, thread_id));
            let mut status = status.map_err(answer_of)?;
            status.pull_request = open.get("").or_else(|| open.get(&status.repos.first()?.repo)).cloned();
            for member in &mut status.repos {
                member.git.pull_request = open.remove(&member.repo);
            }
            return crate::rpc::ok(status);
        }
        ThreadsSteer::NAME => {
            let mut message: QueuedMessage = parse(params)?;
            state.orchestrator.ensure_attachments_here(&message.message).map_err(crate::rpc::bad)?;
            // Asked again for one that waits in the queue here: it keeps its turn, and whoever has it stays the same.
            if state.store.queue_is_pending(message.id).map_err(RpcError::internal)? {
                return crate::rpc::ok(state.orchestrator.steer(message).await.map_err(crate::rpc::bad)?);
            }
            // It can end up in the queue there.
            place::mark(state, message.id, Given::Theirs).map_err(RpcError::internal)?;
            place::give_files(state, &link, &mut message).await.map_err(answer_of)?;
            params = serde_json::to_value(message).map_err(RpcError::internal)?;
        }
        TerminalsCreate::NAME => {
            let mut terminal: TerminalsCreateParams = parse(params)?;
            let id = *terminal.terminal_id.get_or_insert_with(Uuid::now_v7);
            if state.terminals.get(id).is_some() {
                return Err(RpcError::new(codes::CONFLICT, "this terminal exists already"));
            }
            params = serde_json::to_value(terminal).map_err(RpcError::internal)?;
        }
        PreviewOpen::NAME => {
            let mut preview: PreviewOpenParams = parse(params)?;
            // A server there can only be seen through the box daemon, by a client on this machine too.
            preview.proxy = true;
            params = serde_json::to_value(preview).map_err(RpcError::internal)?;
        }
        _ => {}
    }
    let asked = params.clone();
    let answer = link.call(method, params).await;
    // The user changed something there themselves, which no turn of an agent saves.
    if matches!(
        method,
        ThreadFileWrite::NAME | GitCommit::NAME | ThreadsRevert::NAME | ThreadsCommit::NAME | TerminalsClose::NAME | SecretsStore::NAME
    ) {
        state.sandboxes.tell_box_of(thread_id, Event::Changed(thread_id));
    }
    let result = check(method, answer.map_err(answer_of)?)?;
    accept(state, ctx, thread_id, method, &asked, result)
}

/// Check what works on this machine beyond the answer itself.
fn accept(
    state: &AppState,
    ctx: &ConnectionCtx,
    thread_id: ThreadId,
    method: &str,
    asked: &Value,
    result: Value,
) -> Result<Value, RpcError> {
    match method {
        TerminalsCreate::NAME => {
            let terminal: TerminalInfo = parse(result)?;
            if terminal.thread_id != Some(thread_id) || asked.get("terminal_id") != Some(&Value::from(terminal.id.to_string())) {
                return Err(unreadable());
            }
            state.sandboxes.add_terminals(thread_id, [terminal.id]);
            crate::rpc::ok(terminal)
        }
        TerminalsList::NAME => {
            let mut list: TerminalsListResult = parse(result)?;
            list.terminals.retain(|terminal| terminal.thread_id == Some(thread_id) && state.terminals.get(terminal.id).is_none());
            list.terminals.truncate(MAX_TERMINALS);
            state.sandboxes.add_terminals(thread_id, list.terminals.iter().map(|terminal| terminal.id));
            crate::rpc::ok(list)
        }
        PreviewOpen::NAME => {
            let mut preview: PreviewOpenResult = parse(result)?;
            let Some(ticket) = preview.ticket.take() else {
                preview.path = None;
                return crate::rpc::ok(preview);
            };
            let path = preview.path.as_deref().unwrap_or_default();
            let kind = match (path.strip_prefix("/preview-files/"), path.strip_prefix("/preview-proxy/")) {
                (Some(rest), _) if in_ticket(rest, &ticket) => TicketKind::Box { files: true },
                (_, Some(rest)) if in_ticket(rest, &ticket) => TicketKind::Box { files: false },
                _ => return Err(unreadable()),
            };
            // The same ticket on both sides: pages name their own address. A ticket of this machine can't be replaced.
            if !state.previews.adopt(&ticket, kind, thread_id, Some(ctx.principal.token_id)) {
                return Err(unreadable());
            }
            preview.ticket = Some(ticket);
            crate::rpc::ok(preview)
        }
        SandboxScreenOpen::NAME => {
            let mut screen: SandboxScreenOpenResult = parse(result)?;
            let kind = TicketKind::BoxScreen { control: false };
            if !state.previews.adopt(&screen.ticket, kind, thread_id, Some(ctx.principal.token_id)) {
                return Err(unreadable());
            }
            screen.path = format!("/screen/{}", screen.ticket);
            crate::rpc::ok(screen)
        }
        SandboxScreenControl::NAME => {
            let SandboxScreenControlParams { ticket, .. } = parse(asked.clone())?;
            if !state.previews.allow_control(&ticket, thread_id, ctx.principal.token_id) {
                return Err(RpcError::not_found("the screen's ticket"));
            }
            Ok(result)
        }
        ThreadVideo::NAME => {
            let mut video: ThreadVideoResult = parse(result)?;
            let mime = crate::thread_video::known_mime(&video.mime).ok_or_else(unreadable)?;
            let play = asked.get("play").and_then(Value::as_bool).unwrap_or(false);
            video.ticket = video.ticket.filter(|_| play);
            if let Some(ticket) = &video.ticket
                && !state.previews.adopt(ticket, TicketKind::BoxVideo { mime }, thread_id, Some(ctx.principal.token_id))
            {
                return Err(unreadable());
            }
            crate::rpc::ok(video)
        }
        SecretsStore::NAME => {
            // The person is told where the key went, so that is what they asked for.
            let mut stored: SecretsStoreResult = parse(result)?;
            let SecretsStoreParams { env_key, file, .. } = parse(asked.clone())?;
            stored.env_key = env_key;
            stored.file = file.unwrap_or(stored.file);
            crate::rpc::ok(stored)
        }
        TaskStop::NAME | TaskBackground::NAME => {
            let mut task: RuntimeTask = parse(result)?;
            let here = state.store.runtime_tasks_for_thread(thread_id).map_err(RpcError::internal)?;
            // Its place in the transcript is this machine's.
            let here = here.into_iter().find(|here| here.id == task.id).ok_or_else(unreadable)?;
            (task.thread_id, task.started_seq, task.updated_seq) = (thread_id, here.started_seq, here.updated_seq);
            crate::rpc::ok(task)
        }
        _ => Ok(result),
    }
}

fn in_ticket(path: &str, ticket: &str) -> bool {
    path.strip_prefix(ticket).is_some_and(|rest| rest.starts_with('/')) && !path.contains(['?', '#', '\\']) && !path.contains("..")
}

/// A terminal's output comes on a connection of its own, for as long as this client follows it.
async fn follow_terminal(ctx: &ConnectionCtx, link: &Arc<Link>, params: TerminalsSubscribeParams) -> Result<Value, RpcError> {
    let (terminal, output) = link.for_terminal().await.map_err(|reason| refusal(&unreachable(reason)))?;
    terminal.call_typed::<TerminalsSubscribe>(&params).await.map_err(answer_of)?;
    ctx.follow_box_terminal(params.terminal_id, terminal, output).await;
    crate::rpc::ok(Empty {})
}

/// `queue.update` and `queue.remove`.
async fn queued(state: &AppState, thread_id: ThreadId, method: &str, params: Value) -> Result<Value, RpcError> {
    let id = params.get("id").and_then(Value::as_str).and_then(|id| id.parse::<MessageId>().ok());
    let id = id.ok_or_else(|| RpcError::invalid_params("id is required"))?;
    let place = state.sandboxes.place(thread_id).ok_or_else(|| refusal(&super::box_gone()))?;
    // Not while it is on its way to the box.
    let _delivery = place.delivery.lock().await;
    if matches!(place::given(&state.store, id).map_err(RpcError::internal)?, Given::Offered | Given::Theirs) {
        let link = state.sandboxes.link(&state.store, thread_id, true).await.map_err(|problem| refusal(&problem))?;
        let mut edited = None;
        let params = match method {
            QueueUpdate::NAME => {
                let mut message: QueuedMessage = parse(params)?;
                edited = Some(message.clone());
                state.orchestrator.ensure_attachments_here(&message.message).map_err(crate::rpc::bad)?;
                place::give_files(state, &link, &mut message).await.map_err(answer_of)?;
                serde_json::to_value(message).map_err(RpcError::internal)?
            }
            _ => params,
        };
        link.call(method, params).await.map_err(answer_of)?;
        // Its event removes the message here, but no box changes the text of one: that is written from what was typed here.
        // It can have started in the meantime.
        if let Some(message) = edited
            && let Err(error) = state.orchestrator.update_queued(message)
        {
            tracing::debug!(target: "kybern::sandbox", %thread_id, %error, "an edited message is no longer in the queue");
        }
        return crate::rpc::ok(Empty {});
    }
    match method {
        QueueUpdate::NAME => {
            state.orchestrator.update_queued(parse(params)?).map_err(crate::rpc::bad)?;
            // One that the box refused may go now.
            place::mark(state, id, Given::No).map_err(RpcError::internal)?;
            state.sandboxes.message_waits(thread_id);
        }
        _ => state.orchestrator.remove_queued(thread_id, id).map_err(crate::rpc::bad)?,
    }
    crate::rpc::ok(Empty {})
}

fn parse<T: serde::de::DeserializeOwned>(value: Value) -> Result<T, RpcError> {
    crate::rpc::parse(value)
}

fn typed<M: Method>(result: Value) -> Result<Value, RpcError> {
    let result: M::Result = serde_json::from_value(result).map_err(|_| unreadable())?;
    serde_json::to_value(result).map_err(RpcError::internal)
}

pub(super) fn unreadable() -> RpcError {
    refusal(&unreachable("the sandbox gave an unreadable answer"))
}

/// A failed call to a box, for the client that asked.
pub fn answer_of(error: LinkError) -> RpcError {
    match error {
        LinkError::Lost(reason) => refusal(&unreachable(reason)),
        LinkError::Refused(error) => their_error(error),
    }
}

impl super::Sandboxes {
    /// Remember whose these terminals are: later requests name only the terminal.
    fn add_terminals(&self, thread_id: ThreadId, ids: impl IntoIterator<Item = TerminalId>) {
        let mut terminals = super::lock(&self.terminals);
        for id in ids {
            // The first thread that had it keeps it.
            if terminals.values().filter(|thread| **thread == thread_id).count() < MAX_TERMINALS {
                terminals.entry(id).or_insert(thread_id);
            }
        }
    }

    fn terminal(&self, id: TerminalId) -> Option<ThreadId> {
        super::lock(&self.terminals).get(&id).copied()
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use super::*;

    #[test]
    fn every_method_has_one_route() {
        let own = |name: &str| !name.starts_with("peer.") && !name.starts_with("box.");
        let methods: HashSet<&str> = METHODS.iter().map(|method| method.name).filter(|name| own(name)).collect();
        let listed: Vec<&str> =
            FORWARDED.iter().map(|(name, _)| *name).chain([HOME, QUEUE, REFUSED].into_iter().flatten().copied()).collect();
        let missing: Vec<_> = methods.iter().filter(|name| !listed.contains(name)).collect();
        assert!(missing.is_empty(), "decide how these are answered for a sandbox thread (sandbox/forward.rs): {missing:?}");
        let unknown: Vec<_> = listed.iter().filter(|name| !methods.contains(*name)).collect();
        assert!(unknown.is_empty(), "no such method: {unknown:?}");
        assert_eq!(listed.len(), ROUTES.len(), "a method is listed twice");
    }

    /// The table names each caller in the apps and what keeps a sandbox thread away from it. The client's tests hold it to
    /// the apps.
    #[test]
    fn the_apps_know_what_is_refused() {
        let table = include_str!("../../../../packages/kybern-client/tests/sandbox-refused.json");
        let table: serde_json::Map<String, Value> = serde_json::from_str(table).unwrap();
        let known: Vec<&str> = table.keys().map(String::as_str).collect();
        assert_eq!(known, REFUSED, "say in sandbox-refused.json how the apps keep a sandbox thread away from it");
    }
}
