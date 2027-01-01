//! Kybern's tools as an agent in a box sees them. This is the box's side: it shows the tools that the home machine runs
//! for it, does here what is about files of the box, and hands the rest over ([`super::sandbox_tools`] is the other end).
//! What an agent may do is decided there: an agent in the box can change everything that runs here.

use std::path::Path;

use anyhow::{Result, anyhow, ensure};
use kybern_drivers::NativeToolDefinition;
use kybern_git::Repo;
use serde_json::{Value, json};

use super::sandbox_tools::{PULL_REQUEST_TOOL, ToolCall};
use super::*;
use crate::computer::ComputerUse;
use crate::sandbox::allow::TOOLS;
use crate::sandbox::box_mode::HomeLine;
use crate::sandbox::calls::ask_home;

/// These need nothing of the home machine.
const HERE: [&str; 2] = [crate::ui_guide::TOOL, "kybern_html_preview"];

/// How long a call may take in a box: it goes to the home machine and back.
pub(crate) fn call_budget(name: &str, usual: Duration) -> Duration {
    if name == PULL_REQUEST_TOOL { Duration::from_secs(12 * 60) } else { usual + Duration::from_secs(60) }
}

/// The tools an agent in a box gets.
pub(crate) fn definitions(blocks: bool) -> Vec<NativeToolDefinition> {
    let mut tools = crate::app_tools::native_tool_definitions();
    tools.retain(|tool| HERE.contains(&tool.name.as_str()) || TOOLS.iter().any(|(name, _)| *name == tool.name));
    if blocks {
        request_tools::offer_question_ui(&mut tools);
    }
    for tool in &mut tools {
        let (description, without): (Option<&str>, &[&str]) = match tool.name.as_str() {
            "kybern_agent_capabilities" => (
                Some(
                    "List the agent harnesses you may start in your sandbox, your limits and how many agents you have running. Read-only.",
                ),
                &[],
            ),
            "kybern_agent_delegate" => (
                Some(concat!(
                    "Hand a self-contained task to another Kybern agent. It runs in your sandbox as a new child thread the user can open, in a checkout and on a branch of its own that start from your current files, uncommitted changes included. ",
                    "By default (mode \"async\") this returns at once: after delegating, end your turn instead of polling. Kybern wakes you with a message holding every finished agent's result, batched when several finish together. ",
                    "Use mode \"wait\" only for a short task whose answer you need before you can continue; it blocks up to 50 seconds (default 45), and a timeout does not stop the agent. If a call times out or errors, retry with the same request_key: the retry returns the same agent. ",
                    "The agent sees only the task text you write, not this conversation: include the goal, the files or areas involved, constraints, what to verify and what to report. Agents are one-shot: for another round, delegate again with the full brief. ",
                    "provider, model and effort default to yours. A child never gets more permissions than you have. ",
                    "Its result carries the branch, base commit, commit and diffstat. Your checkout has the branch too: if you had no uncommitted changes, merge it; otherwise apply only the agent's changes with `git diff <base>..<head> | git apply --3way`. ",
                    "Agents share your sandbox's CPU and memory, so start only as many as it can hold. For quick work on your own harness, prefer its built-in subagents."
                )),
                &["workspace", "owns", "machine", "project", "account"],
            ),
            crate::previews::agent::TOOL => (
                Some(
                    "Show a page in Kybern's Preview panel beside this chat: a dev server in your sandbox (target \"http://localhost:5173\") or an HTML file in your working folder (target \"mockups/index.html\"). Pages load their relative CSS, JS, images and fonts; use relative paths, not root-absolute ones. Returns whether the panel showed it.",
                ),
                &[],
            ),
            "kybern_notes_search" => (
                Some(
                    "Search the notes of this project by title and text, or list recent ones when query is empty. Returns ids, titles, snippets and a ready-made `markdown` link to paste into your answer; read one with kybern_note_read. Read-only.",
                ),
                &["project_id"],
            ),
            "kybern_tasks_list" => (
                Some(
                    "List the tasks of this project. Defaults to open ones (inbox, to do, running, needs review); pass status to filter (open, all, or one status), and query to match key, title, or description. Read-only.",
                ),
                &["project_id"],
            ),
            "kybern_note_create" => (None, &["scope", "project_role"]),
            "kybern_task_create" => (None, &["scope", "project_id"]),
            SECRET_REQUEST_TOOL => (None, &["mcp_server"]),
            _ => (None, &[]),
        };
        if let Some(description) = description {
            tool.description = description.into();
        }
        for (from, to) in [
            (
                " (a global note when the chat has no project, or with scope global). A project Coordinator saves the project's setup note with project_role setup.",
                ".",
            ),
            (" unless scope or project_id says otherwise", ""),
            (
                " For an MCP server in the user's gateway, pass mcp_server instead of file: the value takes the place of ${env_key} in that server's headers or env and stays in Kybern's secret store (result {status, env_key, mcp_server, replaced}).",
                "",
            ),
            (", attachments?: {question: [{kind, path}]}", ""),
            ("; the user may attach images or files to an answer", ""),
        ] {
            tool.description = tool.description.replace(from, to);
        }
        if let Some(properties) = tool.input_schema["properties"].as_object_mut() {
            properties.retain(|name, _| !without.contains(&name.as_str()));
        }
    }
    if crate::screen::display::driver().is_some() {
        tools.extend(ComputerUse::sandbox_tool_definitions());
    }
    tools.push(NativeToolDefinition {
        name: PULL_REQUEST_TOOL.into(),
        description: concat!(
            "Push your branch and open a GitHub pull request for it with the user's own login, which stays on their computer. ",
            "Use it when `gh` isn't signed in here. Commit your work first: the pull request gets your last commit. ",
            "Call it again after more commits to push them: an open pull request is kept and its text stays as it is. ",
            "The user may be asked to approve. Returns its number, url, branch and base."
        )
        .into(),
        input_schema: json!({
            "type": "object", "additionalProperties": false,
            "properties": {
                "title": {"type":"string","minLength":1,"maxLength":256},
                "body": {"type":["string","null"],"description":"Markdown."},
                "base": {"type":["string","null"],"description":"The branch to merge into. Defaults to the repository's default branch."},
                "draft": {"type":["boolean","null"]},
                "repo": {"type":["string","null"],"description":"Only in a project with several repositories: the path of the one this pull request is for."}
            },
            "required": ["title"]
        }),
    });
    tools
}

impl Orchestrator {
    /// Run a tool for an agent of this box.
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn tool_from_box(
        &self,
        home: &HomeLine,
        thread_id: ThreadId,
        live: &Arc<LiveSession>,
        turn_id: TurnId,
        call_id: &str,
        name: &str,
        mut arguments: Value,
    ) -> Result<Value> {
        let thread = self.inner.store.thread_get(thread_id)?.ok_or_else(|| anyhow!("native tool caller thread no longer exists"))?;
        let session = live.session_instance_id;
        if ComputerUse::is_tool(name) {
            let does = ComputerUse::does(name, &arguments);
            let turn = self
                .inner
                .screens
                .computer_call(&self.inner.store, thread_id, thread.provider_session_id.as_deref(), call_id, does)
                .await?;
            return self.computer_call(&thread, turn_id, live, session, name, arguments, Some(turn)).await;
        }
        if crate::phones::agent::is_tool(name) {
            return self.phone_from_box(home, &thread, turn_id, live, name, arguments).await;
        }
        if HERE.contains(&name) {
            return self.dispatch_native_tool(&thread, turn_id, live, session, name, arguments).await;
        }
        // The call's id comes from here, so that a repeated request finds what the first one did.
        crate::app_tools::prepare_native_operation(thread_id, session, turn_id, call_id, name, &mut arguments)?;
        let size = serde_json::to_vec(&arguments)?.len();
        ensure!(size <= crate::app_tools::argument_limit(name), "The tool's arguments are too large.");
        let cwd = Path::new(&thread.cwd);
        let (mut commit, mut commits) = (None, std::collections::BTreeMap::new());
        let repos = if super::group_git::is_group(&thread) { super::group_git::targets(&thread) } else { Vec::new() };
        match name {
            "kybern_html_publish" => {
                let page = arguments.get("html").and_then(Value::as_str).ok_or_else(|| anyhow!("html is required"))?;
                arguments["html"] = crate::visuals::embed(page).await?.into();
            }
            crate::previews::agent::TOOL => arguments["target"] = self.preview_target(&thread, &arguments)?.into(),
            SECRET_REQUEST_TOOL => return self.secret_from_home(home, &thread, turn_id, arguments).await,
            "kybern_agent_delegate" if !repos.is_empty() => {
                for target in &repos {
                    let base = crate::sandbox::project_files::base_commit(&target.git()).await;
                    commits.insert(target.repo_path().to_string(), base.map_err(|error| anyhow!("{}: {error}", target.name))?);
                }
            }
            PULL_REQUEST_TOOL if !repos.is_empty() => {
                for target in &repos {
                    if let Ok(head) = target.git().rev_parse("HEAD").await {
                        commits.insert(target.repo_path().to_string(), head);
                    }
                }
            }
            "kybern_agent_delegate" => {
                commit = Some(crate::sandbox::project_files::base_commit(&Repo::new(cwd)).await?);
            }
            PULL_REQUEST_TOOL => {
                let repo = Repo::new(cwd);
                commit = Some(repo.rev_parse("HEAD").await.map_err(|_| anyhow!("Commit your work first."))?);
            }
            _ => {}
        }
        let call = ToolCall { turn_id, name: name.to_owned(), arguments, commit, commits };
        ask_home(home, thread_id, BoxRequestKind::Tool, call).await.map_err(|why| anyhow!(why))
    }

    /// Find the page before the user's computer is asked to show it: it can't look for files here.
    fn preview_target(&self, thread: &Thread, arguments: &Value) -> Result<String> {
        use kybern_protocol::methods::PreviewTargetInfo;
        let target = arguments.get("target").and_then(Value::as_str).ok_or_else(|| anyhow!("target is required"))?;
        let roots = crate::previews::thread_roots(&self.inner.store, thread);
        let policy = crate::previews::GrantPolicy::new(&self.inner.paths.root);
        let found = crate::previews::resolve(target.trim(), &roots, &[], false, &policy).map_err(|error| anyhow!("{}", error.message))?;
        ensure!(found.needs_permission.is_none(), "Only files in your working folder can be shown. Put the page there.");
        match found.info {
            PreviewTargetInfo::File { path, .. } => Ok(path),
            PreviewTargetInfo::Server { url, .. } => Ok(url),
            PreviewTargetInfo::External { .. } => {
                Err(anyhow!("Only pages of your sandbox can be shown. Mention the address in your reply instead."))
            }
        }
    }

    /// The user answers at home, and the value is written here.
    async fn secret_from_home(&self, home: &HomeLine, thread: &Thread, turn_id: TurnId, arguments: Value) -> Result<Value> {
        let request = crate::secrets::SecretRequest::parse(arguments.clone())?;
        let target = crate::secrets::resolve_target(Path::new(&thread.cwd), &request.file, &request.env_key).await?;
        let call = ToolCall { turn_id, name: SECRET_REQUEST_TOOL.into(), arguments, commit: None, commits: Default::default() };
        let mut answer = ask_home(home, thread.id, BoxRequestKind::Tool, call).await.map_err(|why| anyhow!(why))?;
        let Some(Value::String(secret)) = answer.as_object_mut().and_then(|answer| answer.remove("secret")) else { return Ok(answer) };
        let (path, key) = (target.path.clone(), request.env_key.clone());
        let replaced = tokio::task::spawn_blocking(move || crate::secrets::write_env_value(&path, &key, &secret))
            .await
            .map_err(|_| anyhow!("Kybern could not save the secret. Nothing was written; call kybern_request_secret again."))?
            .map_err(|error| anyhow!("Kybern could not save the secret to {}: {error:#}. The value was discarded.", target.display))?;
        Ok(json!({ "status": "saved", "env_key": request.env_key, "file": target.display, "replaced": replaced }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_box_gets_only_what_its_home_machine_runs_for_it() {
        let tools = definitions(true);
        let names: Vec<&str> = tools.iter().map(|tool| tool.name.as_str()).collect();
        let phone_tools = crate::phones::agent::definitions();
        let phones: Vec<&str> = phone_tools.iter().map(|tool| tool.name.as_str()).collect();
        for (name, _) in TOOLS.iter().filter(|(name, _)| !phones.contains(name)) {
            assert!(names.contains(name), "{name} is allowed but not offered");
        }
        assert_eq!(names.len(), TOOLS.len() - phones.len() + HERE.len(), "{names:?}");
        for tool in &tools {
            for gone in ["machine", "scope", "project_id", "mcp_server", "workspace", "account", "service"] {
                assert!(tool.input_schema["properties"].get(gone).is_none(), "{} takes {gone}", tool.name);
            }
            for gone in ["another machine", "project_id", "mcp_server", "with scope", "unless scope", "attach images", "Coordinator saves"]
            {
                assert!(!tool.description.contains(gone), "{} speaks of {gone}: {}", tool.name, tool.description);
            }
        }
    }
}
