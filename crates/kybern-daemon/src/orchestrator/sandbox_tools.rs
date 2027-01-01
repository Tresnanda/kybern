//! Kybern's tools for an agent that works in a sandbox, at its home machine.
//!
//! The box only asks. `crate::sandbox::allow` has the list of what it may ask for; here each call runs the way it does
//! for an agent on this machine, for the home thread and under its permission mode. The agent itself runs elsewhere, so a
//! "desk" stands in for its session while its turn runs: it holds the questions that the calls ask the user. A desk
//! closes with the turn, and when the box sleeps or is gone.
//!
//! Read every argument as if an attacker wrote it. Nothing here opens a path, an address or an id because the box named
//! it: paths are never opened on this machine, and ids are looked up among what the thread may use.

use anyhow::{Result, anyhow, bail, ensure};
use kybern_git::work_snapshot::{is_object_id, is_plain_branch_name};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use tokio::time::Instant;

use super::*;
use crate::previews::is_loopback_host;
use crate::sandbox::push::{self, PushOutcome, PushRequest};
use crate::state::AppState;

pub(crate) const PULL_REQUEST_TOOL: &str = "kybern_pull_request_create";

/// How long a call waits until this machine knows the turn it is from.
const TURN_KNOWN: Duration = Duration::from_secs(20);

/// One call, as the box sends it.
#[derive(Serialize, Deserialize)]
pub(crate) struct ToolCall {
    pub turn_id: TurnId,
    pub name: String,
    pub arguments: Value,
    /// A commit in the box that the call is about: what a new agent starts from, or what a pull request has.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
    /// For a group, that of each repository instead, by member path.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub commits: BTreeMap<String, String>,
}

pub(super) type Desks = std::sync::Mutex<HashMap<ThreadId, (TurnId, Arc<LiveSession>)>>;

fn card_key(thread_id: ThreadId, card: &str) -> String {
    format!("home_card:{thread_id}:{card}")
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PreviewArgs {
    target: String,
    #[serde(default)]
    title: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PullRequestArgs {
    /// The repository of a group.
    #[serde(default)]
    repo: Option<String>,
    title: String,
    #[serde(default)]
    body: String,
    #[serde(default)]
    base: Option<String>,
    #[serde(default)]
    draft: bool,
}

impl Orchestrator {
    /// Run a tool for the agent of a sandbox thread. `call_id` is the box's, and new for each call.
    pub(crate) async fn tool_for_sandbox(
        &self,
        state: &AppState,
        box_id: Uuid,
        thread_id: ThreadId,
        call_id: Uuid,
        call: ToolCall,
    ) -> Result<Value> {
        let ToolCall { turn_id, name, mut arguments, commit, commits } = call;
        let (thread, live) = self.sandbox_desk(thread_id, turn_id).await?;
        ensure!(self.native_tool_restrictions(&thread)?.permits(&name), "{name} isn't available to this agent.");
        let object = arguments.as_object_mut().ok_or_else(|| anyhow!("Tool arguments must be a JSON object."))?;
        object.retain(|_, value| !value.is_null());
        ensure!(!object.contains_key("machine"), "An agent in a sandbox can't reach other machines. Leave machine out.");
        let session = live.session_instance_id;
        let operation =
            crate::app_tools::prepare_native_operation(thread_id, session, turn_id, &call_id.to_string(), &name, &mut arguments)?;
        if crate::phones::agent::is_tool(&name) {
            // What the box says about ports and files of this machine is nothing.
            crate::phones::agent::without_own(&mut arguments);
            let kept = if name == crate::phones::agent::USE {
                self.phone_needs_of_box(state, box_id, &thread, &mut arguments).await?
            } else {
                Vec::new()
            };
            let done = self.dispatch_native_tool(&thread, turn_id, &live, session, &name, arguments).await;
            // Commands that go on after the call need them.
            if !kept.is_empty() {
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_secs(600)).await;
                    drop(kept);
                });
            }
            return done;
        }
        let mut result = match name.as_str() {
            "kybern_agent_delegate" => {
                let bases = commits_of(&thread, commit, commits).ok_or_else(|| anyhow!("no commit to start from"))?;
                self.delegate_in_sandbox(&thread, turn_id, &live, arguments, bases).await?
            }
            "kybern_html_publish" => self.publish_for_sandbox(&thread, turn_id, &live, arguments).await?,
            crate::previews::agent::TOOL => self.preview_for_sandbox(&thread, arguments)?,
            SECRET_REQUEST_TOOL => self.secret_for_sandbox(&thread, turn_id, &live, arguments).await?,
            PULL_REQUEST_TOOL => {
                let commits = commits_of(&thread, commit, commits).ok_or_else(|| anyhow!("Commit your work first."))?;
                self.pull_request_for_sandbox(state, box_id, &thread, turn_id, &live, arguments, commits).await?
            }
            request_tools::ASK_TOOL => {
                let mut answer = self.dispatch_native_tool(&thread, turn_id, &live, session, &name, arguments).await?;
                // Their paths are this machine's.
                if answer.as_object_mut().and_then(|answer| answer.remove("attachments")).is_some() {
                    answer["note"] = "The user attached files, which stay on their computer. Ask for what you need as text.".into();
                }
                answer
            }
            _ => self.dispatch_native_tool(&thread, turn_id, &live, session, &name, arguments).await?,
        };
        if let (Some(id), Some(object)) = (operation, result.as_object_mut()) {
            object.insert("operation_id".into(), serde_json::to_value(id)?);
        }
        Ok(result)
    }

    // ---- the desk ----

    /// The thread, while `turn_id` is the turn that its agent works on. `None`: that turn isn't known yet.
    fn works_on(&self, thread_id: ThreadId, turn_id: TurnId) -> Result<Option<Thread>> {
        const TURNS: [&str; 3] = ["turn_started", "turn_completed", "turn_failed"];
        let last = self.inner.store.latest_event_of_kinds(thread_id, &TURNS)?;
        let ended = |event: &ThreadEvent| !matches!(event.payload, EventPayload::TurnStarted { .. });
        ensure!(!last.as_ref().is_some_and(|event| event.turn_id == Some(turn_id) && ended(event)), "This turn has ended.");
        let thread =
            self.inner.store.thread_get(thread_id)?.filter(|thread| {
                thread.sandbox.is_some() && matches!(thread.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval)
            });
        Ok(thread.filter(|_| last.is_some_and(|event| event.turn_id == Some(turn_id))))
    }

    /// The desk of a turn that runs. A call can be faster than the event that starts its turn.
    pub(super) async fn sandbox_desk(&self, thread_id: ThreadId, turn_id: TurnId) -> Result<(Thread, Arc<LiveSession>)> {
        let mut events = self.inner.events.subscribe();
        let deadline = Instant::now() + TURN_KNOWN;
        loop {
            if let Some(thread) = self.works_on(thread_id, turn_id)? {
                let live = self.open_desk(thread_id, turn_id);
                // The turn can have ended before the desk was there to be closed.
                match self.works_on(thread_id, turn_id) {
                    Ok(Some(_)) => return Ok((thread, live)),
                    Ok(None) => self.sandbox_desk_close(thread_id),
                    Err(ended) => {
                        self.sandbox_desk_close(thread_id);
                        return Err(ended);
                    }
                }
            }
            loop {
                match tokio::time::timeout_at(deadline, events.recv()).await {
                    Ok(Ok(event)) if event.thread_id != thread_id => {}
                    Ok(Ok(_) | Err(tokio::sync::broadcast::error::RecvError::Lagged(_))) => break,
                    Ok(Err(_)) | Err(_) => bail!("This turn has ended, or the user's computer doesn't know it yet."),
                }
            }
        }
    }

    fn desks(&self) -> std::sync::MutexGuard<'_, HashMap<ThreadId, (TurnId, Arc<LiveSession>)>> {
        self.inner.sandbox_desks.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn open_desk(&self, thread_id: ThreadId, turn_id: TurnId) -> Arc<LiveSession> {
        let (live, old) = {
            let mut desks = self.desks();
            match desks.get(&thread_id) {
                Some((turn, live)) if *turn == turn_id => return live.clone(),
                _ => {
                    let live = inbound::inert_session(turn_id);
                    (live.clone(), desks.insert(thread_id, (turn_id, live)))
                }
            }
        };
        if let Some(old) = old {
            self.clear_desk(thread_id, old);
        }
        live
    }

    /// The thread's turn ended, or can't go on: nobody waits for its questions any more.
    pub(crate) fn sandbox_desk_close(&self, thread_id: ThreadId) {
        let desk = self.desks().remove(&thread_id);
        if let Some(desk) = desk {
            self.clear_desk(thread_id, desk);
        }
    }

    /// Nothing of the thread runs in its box any more.
    pub(crate) fn sandbox_rests(&self, thread_id: ThreadId) {
        self.sandbox_desk_close(thread_id);
        if let Some(native) = &self.inner.native_tools {
            crate::mcp_gateway::boxed::end(native.mcp(), thread_id);
        }
    }

    fn clear_desk(&self, thread_id: ThreadId, (turn_id, live): (TurnId, Arc<LiveSession>)) {
        let this = self.clone();
        tokio::spawn(async move {
            live.mark_released();
            if let Some(turn) = live.turn.lock().await.as_mut() {
                turn.completed = true;
            }
            if let Err(error) = this.resolve_finished_requests(thread_id, turn_id, &live).await {
                tracing::warn!(%thread_id, %error, "could not close the questions of a sandbox thread's turn");
            }
        });
    }

    /// Remember that this machine asks `card` itself, for a sandbox thread.
    pub(super) fn note_home_card(&self, thread_id: ThreadId, card: ApprovalId) -> Result<()> {
        self.inner.store.meta_set(&card_key(thread_id, &card.to_string()), "1")
    }

    /// Whether this machine asked `card`. The box doesn't know such a card, and can't make another one look like it.
    pub(crate) fn is_home_card(&self, card: &ApprovalRequest) -> bool {
        sandbox_cards::is_ours(&card.tool_name)
            || self.inner.store.meta_get(&card_key(card.thread_id, &card.id.to_string())).is_ok_and(|key| key.is_some())
    }

    /// Whether a question that this machine asked for the thread's agent is open.
    pub(super) fn waits_for_home_card(&self, thread_id: ThreadId) -> Result<bool> {
        Ok(self.inner.store.approvals_pending(Some(thread_id))?.iter().any(|card| self.is_home_card(card)))
    }

    /// Who waits for the answer to a card that this machine asked for an agent in a sandbox.
    pub(super) fn sandbox_desk_of_card(&self, card: &ApprovalRequest) -> Option<Arc<LiveSession>> {
        let desk = self.desks().get(&card.thread_id).cloned();
        desk.filter(|(turn, _)| *turn == card.turn_id && self.is_home_card(card)).map(|(_, live)| live)
    }

    /// A question opened in a sandbox thread, or the last one was answered.
    pub(super) fn sandbox_waits(&self, thread_id: ThreadId, waits: bool) -> Result<()> {
        let (from, to) = match waits {
            true => (ThreadStatus::Running, ThreadStatus::AwaitingApproval),
            false if !self.inner.store.approvals_pending(Some(thread_id))?.is_empty() => return Ok(()),
            false => (ThreadStatus::AwaitingApproval, ThreadStatus::Running),
        };
        self.update_sandbox(thread_id, |thread| {
            let changed = thread.status == from;
            if changed {
                thread.status = to;
            }
            changed
        })
        .map(drop)
    }

    /// The questions that were open when this daemon stopped: the calls that waited for them are gone.
    pub(super) fn sandbox_desks_after_restart(&self) -> Result<()> {
        for (key, _) in self.inner.store.meta_list_prefix("home_card:")? {
            let card = key.rsplit(':').next().and_then(|id| id.parse().ok()).map(|id| self.inner.store.approval_get(id));
            let Some((card, false)) = card.transpose()?.flatten() else { continue };
            let decision = ApprovalDecision::Deny { reason: Some("daemon restarted".into()) };
            self.inner.store.approval_resolve(card.id, &decision)?;
            let resolved = EventPayload::ApprovalResolved { approval_id: card.id, decision, answered_by: None };
            self.emit(card.thread_id, Some(card.turn_id), resolved)?;
            self.sandbox_waits(card.thread_id, false)?;
        }
        self.inner.store.meta_delete_prefix("home_card:")
    }

    // ---- the tools that differ ----

    /// The page comes with its images in it. No path in it is opened here.
    async fn publish_for_sandbox(&self, thread: &Thread, turn_id: TurnId, live: &Arc<LiveSession>, mut arguments: Value) -> Result<Value> {
        ensure!(arguments.get("thread_id").is_none(), "HTML tools are bound to the current thread.");
        arguments["thread_id"] = json!(thread.id);
        if arguments.get("height").is_none() {
            arguments["height"] = json!(0);
        }
        let mut params: methods::HtmlPublishParams = crate::app_tools::parse(arguments)?;
        let ask = crate::visuals::answer_ask(&params)?;
        if ask.is_some() {
            self.ensure_one_visual_question(turn_id, live).await?;
        }
        let page = std::mem::take(&mut params.html);
        let send = |event: &ThreadEvent| drop(self.inner.events.send(event.clone()));
        let store = &self.inner.store;
        let event = crate::visuals::publish_from_sandbox(store, thread.id, turn_id, &page, &params.title, params.height, ask, send)?;
        drop(page);
        let EventPayload::HtmlPublished { visual } = event.payload else { unreachable!() };
        if visual.ask.is_some() {
            let wait = crate::visuals::answer_wait(params.timeout_seconds);
            return self.execute_visual_answer(thread.id, turn_id, live, visual, wait).await;
        }
        Ok(json!({ "visual": visual, "message": "The visual is published inline. Add only what the page does not already explain." }))
    }

    /// Show a page of the box beside the thread. The client opens it through this machine, which asks the box for it, so a
    /// path is one in the box. An address elsewhere would open in the user's browser, and this machine's own `localhost`
    /// isn't what a client gets for one.
    fn preview_for_sandbox(&self, thread: &Thread, arguments: Value) -> Result<Value> {
        let args: PreviewArgs = crate::app_tools::parse(arguments)?;
        let target = args.target;
        ensure!(target.len() <= 2048 && !target.chars().any(char::is_control), "Give a target of at most 2048 characters.");
        let local = reqwest::Url::parse(&target)
            .is_ok_and(|url| matches!(url.scheme(), "http" | "https") && url.host_str().is_some_and(is_loopback_host));
        ensure!(local || target.starts_with('/'), "Only pages of your sandbox can be shown. Mention the address in your reply instead.");
        let title = args.title.map(|title| title.trim().to_owned()).filter(|title| !title.is_empty());
        ensure!(title.as_ref().is_none_or(|title| title.chars().count() <= 120), "Keep the title to 120 characters or fewer.");
        if self.inner.preview_requests.receiver_count() == 0 {
            let message = "No Kybern window is connected, so nothing was shown. Mention the page in your reply instead.";
            return Ok(json!({ "status": "no_client", "target": target, "message": message }));
        }
        let shown =
            methods::PreviewOpenRequestedNotification { thread_id: thread.id, target: target.clone(), title, requested_by_agent: true };
        let _ = self.inner.preview_requests.send(shown);
        Ok(json!({ "status": "shown", "target": target, "message": "The page is open in the Preview panel." }))
    }

    /// Ask the user for a secret that the box writes into a file there. Nothing is written on this machine.
    async fn secret_for_sandbox(&self, thread: &Thread, turn_id: TurnId, live: &Arc<LiveSession>, arguments: Value) -> Result<Value> {
        let request = crate::secrets::SecretRequest::parse(arguments)?;
        ensure!(request.mcp_server.is_none(), "An agent in a sandbox can't change MCP servers. Tell the user what is missing.");
        ensure!(!request.file.chars().any(char::is_control), "file must be a short path in the workspace, such as .env.");
        let destination = secret_request::SecretDestination::Sandbox;
        let (this, live, thread_id) = (self.clone(), live.clone(), thread.id);
        tokio::spawn(async move { this.run_secret_request(thread_id, turn_id, live, request, destination).await })
            .await
            .map_err(|_| anyhow!("The secret request failed. Call kybern_request_secret again."))?
    }

    /// Open a pull request from the thread's own branch, with the user's login on this machine.
    #[allow(clippy::too_many_arguments)]
    async fn pull_request_for_sandbox(
        &self,
        state: &AppState,
        box_id: Uuid,
        thread: &Thread,
        turn_id: TurnId,
        live: &Arc<LiveSession>,
        arguments: Value,
        mut commits: BTreeMap<String, String>,
    ) -> Result<Value> {
        let args: PullRequestArgs = crate::app_tools::parse(arguments.clone())?;
        let title = args.title.trim();
        ensure!(!title.is_empty() && title.chars().count() <= 256, "Give the pull request a title of at most 256 characters.");
        ensure!(args.body.len() <= 60_000, "Keep the pull request's body under 60,000 characters.");
        let place = self.inner.store.sandbox_box_thread(box_id, thread.id)?.ok_or_else(|| anyhow!("this thread left its sandbox"))?;
        let branch = place.branch.clone().ok_or_else(|| anyhow!("this thread has no branch"))?;
        let project = self.inner.store.project_get(thread.project_id)?.ok_or_else(|| anyhow!("project not found"))?;
        let member = match (&args.repo, thread.members.is_empty()) {
            (_, true) => None,
            (Some(repo), false) => Some(repo.trim_end_matches('/').to_string()),
            (None, false) => bail!("Say in repo which repository the pull request is for: {}.", repo_names(thread)),
        };
        let commit = match &member {
            None => commits.remove(""),
            Some(member) => commits.remove(member),
        };
        let commit = commit.ok_or_else(|| anyhow!("repo must be one of the project's repositories: {}.", repo_names(thread)))?;
        let folder = &match &member {
            None => std::path::PathBuf::from(&project.path),
            Some(member) => super::group_git::member_dir(std::path::Path::new(&project.path), member),
        };
        let origin = kybern_git::Repo::new(folder).config_get("remote.origin.url").await;
        let Some(origin) = origin.filter(|origin| push::is_on_github(origin)) else {
            bail!("This project has no repository on GitHub to open a pull request in.")
        };
        let gh = state.sandbox_sign_ins.github.program();
        let base = match args.base {
            Some(base) => {
                ensure!(is_plain_branch_name(&base), "base must be a branch name.");
                base
            }
            None => crate::github::default_base_with(&gh, folder).await,
        };
        ensure!(base != branch, "base is the branch to merge into, not your own.");
        if !matches!(thread.permission_mode, PermissionMode::FullAccess | PermissionMode::Auto) {
            // The same request finds the card that is open.
            let same = serde_json::to_string(&arguments)?;
            let mut input = json!({ "title": title, "body": args.body, "branch": branch, "base": base, "draft": args.draft });
            if let Some(member) = &member {
                input["repo"] = member.clone().into();
            }
            let place = member.as_ref().map(|member| format!(" in {member}")).unwrap_or_default();
            let summary = format!("Push {branch} and open the pull request “{title}” into {base}{place}");
            let key = format!("pull_request:{same}");
            let (_, answer) = self.ask_daemon_approval(thread.id, turn_id, live, key, PULL_REQUEST_TOOL, input, summary, None).await?;
            match answer {
                DaemonAnswer::Decided(ApprovalDecision::AllowOnce | ApprovalDecision::AllowAlways) => {}
                DaemonAnswer::Decided(_) => bail!("The user declined the pull request. Don't ask again; tell them what is ready."),
                DaemonAnswer::TurnEnded => bail!("The turn ended before the user answered. Nothing was pushed."),
                DaemonAnswer::Pending => {
                    bail!(
                        "Waiting for the user to allow this pull request. Call this tool again with the same arguments after they answer."
                    )
                }
            }
        }
        let request = PushRequest { member, remote: origin, target: format!("refs/heads/{branch}"), commit: Some(commit) };
        match push::take(state, box_id, thread.id, &request).await {
            Ok(PushOutcome::Pushed(_)) => {}
            Ok(PushOutcome::Refused(why)) => bail!("The branch could not be pushed: {why}."),
            Ok(PushOutcome::MissingBase) => {
                bail!("The branch could not be pushed: it builds on commits that are missing on the user's computer.")
            }
            Err(error) => {
                // The reason can name this machine's folders.
                tracing::warn!(target: "kybern::sandbox", %box_id, error = format!("{error:#}"), "could not push for a pull request");
                bail!("The user's computer could not push the branch. Try again later, or tell the user.")
            }
        }
        let made = crate::github::pr_create_from(&gh, folder, &branch, title, &args.body, &base, args.draft).await;
        let (pr, existed) = made.map_err(|error| {
            tracing::warn!(target: "kybern::sandbox", %box_id, error = format!("{error:#}"), "could not open a pull request for a box");
            anyhow!("The branch {branch} is pushed, but GitHub didn't open the pull request: {}", github_words(&format!("{error:#}")))
        })?;
        self.link_created_pull_request(thread.id, &pr);
        Ok(json!({ "number": pr.number, "url": pr.url, "branch": branch, "base": pr.base, "draft": pr.is_draft, "existed": existed }))
    }
}

/// The commits a call is about, by member path, with an empty one for a project of one repository. `None`: they are not
/// what this thread has.
fn commits_of(thread: &Thread, commit: Option<String>, commits: BTreeMap<String, String>) -> Option<BTreeMap<String, String>> {
    let commits = match thread.members.is_empty() {
        true => BTreeMap::from([(String::new(), commit?)]),
        false => commits,
    };
    let known =
        |path: &String| path.is_empty() || thread.members.iter().any(|member| member.path == *path && member.included && !member.missing);
    (!commits.is_empty() && commits.iter().all(|(path, commit)| known(path) && is_object_id(commit))).then_some(commits)
}

fn repo_names(thread: &Thread) -> String {
    let there = thread.members.iter().filter(|member| member.included && !member.missing);
    there.map(|member| member.path.as_str()).collect::<Vec<_>>().join(", ")
}

/// What of an error of `gh` an agent in a box may read: GitHub's own answer, not this machine's.
fn github_words(error: &str) -> &'static str {
    let has = |text: &str| error.contains(text);
    if has("No commits between") {
        "there are no commits that the base branch doesn't have. Commit your work first."
    } else if has("gh auth") || has("authentication") || has("not logged") {
        "the GitHub CLI on the user's computer isn't signed in. Tell the user to run gh auth login there."
    } else if has("Base ref must be a branch") || has("base") {
        "the base branch doesn't exist there."
    } else {
        "it gave no reason that helps here. Tell the user, who can open it from the branch."
    }
}
