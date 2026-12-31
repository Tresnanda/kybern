//! What the home machine tells a box beside a thread's messages: the sign-in of the thread's agent, the git identity
//! and the GitHub login. All of it is worked out anew each time and sent only when it changed, so what was renewed,
//! turned off or removed here counts in the box from then on.

use std::collections::{BTreeSet, HashMap};
use std::sync::Arc;

use kybern_protocol::methods::{self, Empty};
use kybern_protocol::*;
use kybern_store::SandboxBoxRow;
use serde_json::Value;
use tokio::sync::Mutex;
use uuid::Uuid;

use super::super::link::{Link, LinkError};
use super::super::service::SandboxService;
use super::{at_service, for_box, github, google, not_there, other_way, own, parse, renew_for_box, wants_missing};
use crate::state::AppState;

/// What a box was told over one connection. Its threads share it, as they share the box.
#[derive(Default)]
pub struct Told(Mutex<Facts>);

#[derive(Default)]
struct Facts {
    sign_ins: HashMap<ProviderKind, BoxAgentSignIn>,
    git: Option<BoxGitParams>,
}

impl Told {
    /// Bring the box up to date for `thread`. A returned problem means its agent can't run there until the user signs
    /// in.
    pub async fn give(&self, state: &AppState, box_id: Uuid, link: &Arc<Link>, thread: &Thread) -> Result<Option<Problem>, LinkError> {
        let local = |error: anyhow::Error| LinkError::Lost(format!("{error:#}"));
        let Some(row) = state.store.sandbox_box(box_id).map_err(local)? else { return Ok(None) };
        let mut facts = self.0.lock().await;

        let used = agents_in(state, box_id).map_err(local)?;
        let mut left: BTreeSet<_> = facts.sign_ins.keys().copied().filter(|agent| !used.contains(agent)).collect();
        // The one that is in a file there is also there after a sleep or on another connection.
        if google::given(&row).is_some() && !used.contains(&ProviderKind::Antigravity) {
            left.insert(ProviderKind::Antigravity);
        }
        for agent in left {
            link.call_typed::<BoxSignIn>(&BoxSignInParams { agent, sign_in: BoxAgentSignIn::Gone }).await?;
            facts.sign_ins.remove(&agent);
            if agent == ProviderKind::Antigravity {
                google::note_given(state, &row, &BoxAgentSignIn::Gone).map_err(local)?;
            }
        }

        let agent = thread.provider.kind;
        if agent == ProviderKind::Antigravity && !facts.sign_ins.contains_key(&agent) {
            // What it was renewed to while nobody was connected, before it is given again.
            google::bring_home(state, box_id, link).await?;
        }
        let mut problem = None;
        if used.contains(&agent) {
            let sign_in = for_box(state, agent, &row).await.unwrap_or_else(|missing| {
                problem = Some(*missing);
                BoxAgentSignIn::Gone
            });
            if problem.is_some() && wants_missing(&row, agent) {
                // What the user does to Kybern's from here on is their answer.
                at_service::note_ended(state, &row, agent, true).map_err(local)?;
            }
            goes_on_with(state, &row, agent, &sign_in).map_err(local)?;
            say_whose(state, thread, &row, &sign_in).map_err(local)?;
            if facts.sign_ins.get(&agent) != Some(&sign_in) {
                link.call_typed::<BoxSignIn>(&BoxSignInParams { agent, sign_in: sign_in.clone() }).await?;
                if agent == ProviderKind::Antigravity {
                    google::note_given(state, &row, &sign_in).map_err(local)?;
                }
                // With another sign-in the agent can have other models.
                super::super::models::ask_soon(state, link, box_id, thread.id, agent, &sign_in);
                facts.sign_ins.insert(agent, sign_in);
            }
        }

        let (mut git, missing) = github::for_box(state, thread.project_id).await;
        git.sessions = Some(sessions_mark(state, box_id).map_err(local)?);
        if facts.git.as_ref() != Some(&git) {
            link.call_typed::<BoxGit>(&git).await?;
            facts.git = Some(git);
        }
        if let Some(missing) = missing {
            say_once(state, thread.id, missing).map_err(local)?;
        }
        Ok(problem)
    }
}

/// The service's own agent sign-ins that a box about to be made should have, and those it is of no use without. The
/// problem: nobody signed in the agent it is made for, neither here nor there, so nothing is made that would only cost
/// money.
pub async fn ask_service(
    state: &AppState,
    service: &dyn SandboxService,
    row: &SandboxBoxRow,
) -> Result<(BTreeSet<ProviderKind>, BTreeSet<ProviderKind>), Box<Problem>> {
    let wanted = at_service::wanted(state, service, row).await;
    let mut agents = agents_in(state, row.id).unwrap_or_default();
    agents.sort();
    agents.dedup();
    // Others may work in it, whatever is missing for one of them. That one says so itself.
    if let [agent] = agents[..]
        && at_service::chosen(row, agent) == Some(SandboxSignInFrom::Service)
        && !super::kyberns_took_over(state, agent, row).await
    {
        if !wanted.contains(&agent) {
            return Err(chosen_is_missing(state, agent, row, "the service has no sign-in for this agent".into()).await);
        }
        return Ok((wanted, BTreeSet::from([agent])));
    }
    if let [agent] = agents[..]
        && service.capabilities().service_sign_ins.contains(&agent)
        && let Err(missing) = own(state, agent, false).await
    {
        if !wanted.contains(&agent) {
            return Err(Box::new(missing.problem(agent, other_way(state, agent, row).as_ref())));
        }
        return Ok((wanted, BTreeSet::from([agent])));
    }
    Ok((wanted, BTreeSet::new()))
}

/// The service has none of the sign-ins that a new box was `needed` to have.
pub async fn nobody_signed_in(state: &AppState, row: &SandboxBoxRow, needed: &BTreeSet<ProviderKind>, detail: String) -> Box<Problem> {
    let agent = needed.first().copied().unwrap_or(ProviderKind::ClaudeCode);
    if at_service::chosen(row, agent) == Some(SandboxSignInFrom::Service) {
        return chosen_is_missing(state, agent, row, detail).await;
    }
    Box::new(super::signed_out(agent, detail, other_way(state, agent, row).as_ref()))
}

/// The user chose the service's sign-in for the box that `row` asks for, and the service has none for `agent` now.
async fn chosen_is_missing(state: &AppState, agent: ProviderKind, row: &SandboxBoxRow, detail: String) -> Box<Problem> {
    if let Err(error) = at_service::note_ended(state, row, agent, true) {
        tracing::warn!(target: "kybern::sandbox", box_id = %row.id, %error, "could not keep that a sign-in at a service is missing");
    }
    Box::new(not_there(state, agent, row, detail).await)
}

/// Whether `agent` will have a sign-in in this box, or in one that is made for it as `row` says.
pub async fn could_sign_in(state: &AppState, agents: &[ProviderKind], row: &SandboxBoxRow) -> Vec<Result<(), Box<Problem>>> {
    // One that is being made was asked for with all that its service has.
    let mut there = None;
    let mut answers = Vec::with_capacity(agents.len());
    for &agent in agents {
        answers.push(could_one_sign_in(state, agent, row, &mut there).await);
    }
    answers
}

async fn could_one_sign_in(
    state: &AppState,
    agent: ProviderKind,
    row: &SandboxBoxRow,
    there: &mut Option<BTreeSet<ProviderKind>>,
) -> Result<(), Box<Problem>> {
    super::ensure_agent(agent)
        .map_err(|error| Box::new(error.problem().unwrap_or_else(|| super::signed_out(agent, error.message, None))))?;
    if at_service::in_box(row).is_some() {
        return for_box(state, agent, row).await.map(drop);
    }
    let Err(missing) = own(state, agent, false).await else { return Ok(()) };
    if there.is_none() {
        *there = Some(match state.sandboxes.service(&row.service) {
            Ok(service) => at_service::wanted(state, service.as_ref(), row).await,
            Err(_) => BTreeSet::new(),
        });
    }
    if there.as_ref().is_some_and(|there| there.contains(&agent)) {
        return Ok(());
    }
    Err(Box::new(missing.problem(agent, other_way(state, agent, row).as_ref())))
}

/// Whether a thread of `params` can work in the box it wants to join. Before the thread is made, so that nothing the user
/// wrote is lost.
pub async fn may_join(state: &AppState, params: &methods::ThreadsCreateParams) -> Result<(), Box<Problem>> {
    let Some(box_id) = params.sandbox.as_ref().and_then(|sandbox| sandbox.box_id) else { return Ok(()) };
    let Ok(Some(row)) = state.store.sandbox_box(box_id) else { return Ok(()) };
    // Anything else that is wrong is said where the thread is made.
    let open = state.settings.get().sandboxes.enabled
        && row.closing_at.is_none()
        && row.deleted_at.is_none()
        && Some(row.project_id) == params.project_id;
    // One that is still being made can yet turn out to have it.
    if !open || at_service::in_box(&row).is_none() {
        return Ok(());
    }
    for_box(state, params.provider.kind, &row).await.map(drop)
}

/// The user answered the end of the service's sign-in with Kybern's: that is what they chose from now on, for this box and
/// for the ones its threads get later.
fn goes_on_with(state: &AppState, row: &SandboxBoxRow, agent: ProviderKind, sign_in: &BoxAgentSignIn) -> anyhow::Result<()> {
    let now = SandboxSignInFrom::Kybern;
    if !matches!(sign_in, BoxAgentSignIn::Login { .. }) || at_service::chosen(row, agent).is_none_or(|before| before == now) {
        return Ok(());
    }
    state.store.sandbox_box_update(row.id, |row| at_service::choose(row, agent, now))?;
    for place in state.store.sandbox_box_threads(row.id)? {
        state.orchestrator.update_sandbox(place.thread_id, |thread| {
            let Some(sandbox) = thread.sandbox.as_mut().filter(|_| thread.provider.kind == agent) else { return false };
            sandbox.sign_in = Some(now);
            true
        })?;
    }
    Ok(())
}

/// The thread's next box can sign its agent in another way than the last one did. That is another account and another
/// bill, so the thread says it.
fn say_whose(state: &AppState, thread: &Thread, row: &SandboxBoxRow, sign_in: &BoxAgentSignIn) -> anyhow::Result<()> {
    let now = match sign_in {
        BoxAgentSignIn::Service => row.service.as_str(),
        BoxAgentSignIn::Login { .. } => "",
        BoxAgentSignIn::Gone => return Ok(()),
    };
    let key = format!("sandbox_signed_in_by:{}", thread.id);
    let before = state.store.meta_get(&key)?;
    if before.as_deref() == Some(now) {
        return Ok(());
    }
    state.store.meta_set(&key, now)?;
    if before.is_some() {
        let agent = thread.provider.kind.display_name();
        let text = match state.sandboxes.service(now) {
            Ok(service) if !now.is_empty() => format!("{agent} now uses your sign-in at {}.", service.name()),
            _ => format!("{agent} now uses the sign-in for sandboxes in Kybern."),
        };
        state.orchestrator.sandbox_notice(thread.id, text, None);
    }
    Ok(())
}

/// Changes when the sessions of a box would start with other settings of this machine than before.
fn sessions_mark(state: &AppState, box_id: Uuid) -> anyhow::Result<String> {
    let mut marks = BTreeSet::new();
    for place in state.store.sandbox_box_threads(box_id)? {
        if let Some(thread) = state.store.thread_get(place.thread_id)?.filter(|thread| thread.status != ThreadStatus::Archived) {
            // An account that is gone has nothing to start with.
            marks.extend(state.orchestrator.sandbox_settings_mark(&thread).ok());
        }
    }
    Ok(marks.into_iter().collect::<Vec<_>>().join(","))
}

/// The agents of the threads that work in a box, by this machine's own records. An archived thread doesn't.
fn agents_in(state: &AppState, box_id: Uuid) -> anyhow::Result<Vec<ProviderKind>> {
    let mut agents = Vec::new();
    for place in state.store.sandbox_box_threads(box_id)? {
        if let Some(thread) = state.store.thread_get(place.thread_id)?.filter(|thread| thread.status != ThreadStatus::Archived) {
            agents.push(thread.provider.kind);
        }
    }
    Ok(agents)
}

/// The thread goes on without a GitHub login, so its user hears of it once and not after every sleep of the box.
fn say_once(state: &AppState, thread_id: ThreadId, missing: Problem) -> anyhow::Result<()> {
    let said = format!("sandbox_github_missing:{thread_id}");
    if state.store.meta_get(&said)?.is_none() {
        state.store.meta_set(&said, "said")?;
        let text = "This sandbox has no GitHub login, so git push and gh don't work in it.";
        state.orchestrator.sandbox_notice(thread_id, text.into(), Some(missing));
    }
    Ok(())
}

/// Answer a box that asks for a sign-in again. `thread_id` is a thread of that box, which was checked before.
pub async fn renew(state: &AppState, box_id: Uuid, thread_id: ThreadId, asked: BoxRenewSignIn) -> Result<BoxAgentSignIn, RpcError> {
    let row = state.store.sandbox_box(box_id).map_err(RpcError::internal)?.ok_or_else(|| RpcError::not_found("sandbox"))?;
    let thread = state.store.thread_get(thread_id).map_err(RpcError::internal)?;
    let agent = thread.filter(|thread| thread.status != ThreadStatus::Archived).map(|thread| thread.provider.kind);
    renew_for_box(state, &row, agent, asked.agent).await.map_err(|problem| super::super::refusal(&problem))
}

// ---- in the box ----

/// `box.sign_in`. A session on an earlier sign-in ends when it is idle; the next message starts it on the new one.
pub async fn take_sign_in(state: &AppState, params: Value) -> Result<Empty, RpcError> {
    let params = parse::<BoxSignIn>(params)?;
    let logins = state.orchestrator.box_logins().ok_or_else(|| RpcError::method_not_found("box.sign_in"))?;
    let changed = logins.give(params.agent, params.sign_in);
    if changed {
        state.orchestrator.end_login_sessions(params.agent, "default", true).await;
    }
    // After the sessions, which could save it once more.
    if params.agent == ProviderKind::Antigravity && !logins.has_google() {
        google::forget(state);
    }
    Ok(Empty {})
}

/// `box.git`. The project pushes by the way that goes with the login, and idle sessions end: a login that was turned off is then in no agent's environment that starts later.
pub async fn take_git(state: &AppState, params: Value) -> Result<Empty, RpcError> {
    let params = parse::<BoxGit>(params)?;
    let logins = state.orchestrator.box_logins().ok_or_else(|| RpcError::method_not_found("box.git"))?;
    let (through_home, members) = (params.push_through_home, params.members_through_home.clone());
    let changed = logins.give_git(params);
    // Even when nothing changed since: the thread that opened last may have set the other way.
    for project in state.store.projects_list().map_err(RpcError::internal)? {
        let folder = std::path::Path::new(&project.path);
        if project.members.is_empty() {
            if folder.is_dir() {
                super::super::box_push::set_up(state, folder, None, through_home).await.map_err(RpcError::internal)?;
            }
            continue;
        }
        for member in &project.members {
            let folder = crate::orchestrator::group_git::member_dir(folder, &member.path);
            if folder.join(".git").exists() {
                let through_home = members.contains(&member.path);
                super::super::box_push::set_up(state, &folder, Some(&member.path), through_home).await.map_err(RpcError::internal)?;
            }
        }
    }
    if changed {
        for agent in SANDBOX_AGENTS {
            state.orchestrator.end_login_sessions(agent, "default", true).await;
        }
    }
    Ok(Empty {})
}
