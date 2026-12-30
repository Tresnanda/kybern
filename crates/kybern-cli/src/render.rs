//! Terminal rendering for the CLI. Plain text; no colors dependency yet.

use std::io::Write;

use futures::StreamExt;

use anyhow::Result;
use kybern_protocol::methods::*;
use kybern_protocol::*;

use kybern_client::Client;

pub fn info(i: &DaemonInfo) {
    println!("kybernd {}  protocol v{}", i.version, i.protocol_version);
    println!("environment  {}", i.environment_id);
    println!("host         {} ({} {})", i.hostname, i.os, i.arch);
    println!("data dir     {}", i.data_dir);
    println!("started      {}", i.started_at.to_rfc3339());
    println!("scopes       {}", i.scopes.iter().map(|s| s.to_string()).collect::<Vec<_>>().join(" "));
}

pub fn activity(a: &DaemonActivity) {
    println!("connections      {}", a.connections);
    println!("agent processes  {} live, {} idle", a.live_sessions, a.idle_sessions);
    println!("running threads  {}", a.running_threads);
    println!("terminals        {}", a.terminals);
    println!("queued messages  {}", a.queued_messages);
    match (a.idle_since, a.idle_exit_at) {
        (Some(since), Some(exit)) => println!("idle since       {} (exits at {})", since.to_rfc3339(), exit.to_rfc3339()),
        (Some(since), None) => println!("idle since       {}", since.to_rfc3339()),
        _ => println!("idle since       busy"),
    }
    match a.on_battery {
        Some(true) => println!("power            battery"),
        Some(false) => println!("power            plugged in"),
        None => {}
    }
}

/// Sizes as Finder and Explorer write them (decimal units).
pub fn bytes(bytes: u64) -> String {
    const UNITS: [&str; 4] = ["KB", "MB", "GB", "TB"];
    if bytes < 1000 {
        return format!("{bytes} bytes");
    }
    let mut value = bytes as f64 / 1000.0;
    let mut unit = 0;
    while value >= 1000.0 && unit < UNITS.len() - 1 {
        value /= 1000.0;
        unit += 1;
    }
    if value >= 100.0 { format!("{value:.0} {}", UNITS[unit]) } else { format!("{value:.1} {}", UNITS[unit]) }
}

pub fn storage(s: &kybern_protocol::methods::StorageStats) {
    use kybern_protocol::methods::StorageReclaimStatus;
    println!("database          {}", bytes(s.database_bytes));
    println!("images and files  {}", bytes(s.files_bytes));
    println!("reclaimable       {}", bytes(s.reclaimable_bytes));
    if let Some(free) = s.free_disk_bytes {
        println!("free disk         {} (compacting needs about {})", bytes(free), bytes(s.needed_disk_bytes));
    }
    let rewrite = &s.media_rewrite;
    if rewrite.done {
        println!("images            stored outside the database");
    } else if rewrite.total == 0 {
        println!("images            counting rows to move");
    } else {
        println!("images            moving out of the database: {} of {}", rewrite.processed, rewrite.total);
    }
    match &s.reclaim {
        StorageReclaimStatus::Idle => {}
        StorageReclaimStatus::Running { written_bytes, total_bytes, finishing } => match (finishing, written_bytes) {
            (true, _) => println!("reclaim           finishing"),
            (false, Some(written)) => println!("reclaim           {} of {} written", bytes(*written), bytes(*total_bytes)),
            (false, None) => println!("reclaim           running"),
        },
        StorageReclaimStatus::Done { freed_bytes } => println!("reclaim           freed {}", bytes(*freed_bytes)),
        StorageReclaimStatus::Failed { message } => println!("reclaim           {message}"),
    }
}

pub fn providers(list: &[ProviderStatus]) {
    for p in list {
        let state = if p.available { "available" } else { "unavailable" };
        let detail = p.version.clone().or_else(|| p.unavailable_reason.clone()).unwrap_or_default();
        println!("{:<12} {:<12} {}", p.kind, state, detail);
    }
}

pub fn projects(list: &[Project], spaces: &[Space]) {
    for p in list {
        let prefix = p.task_prefix.as_deref().map(|prefix| format!("  [{prefix}]")).unwrap_or_default();
        let space = p
            .space_id
            .and_then(|id| spaces.iter().find(|space| space.id == id))
            .map(|space| format!("  {}", space.name))
            .unwrap_or_default();
        let git = if p.kind == ProjectKind::Group || p.is_git { "" } else { "  (not git)" };
        println!("{}  {:<20} {}{}{}{}{}", p.id, p.name, p.path, repo_count(p), git, prefix, space);
    }
}

/// "  3 repos" for a group project, nothing for a single one.
pub fn repo_count(p: &Project) -> String {
    match (p.kind, p.members.len()) {
        (ProjectKind::Single, _) => String::new(),
        (_, 1) => "  1 repo".into(),
        (_, n) => format!("  {n} repos"),
    }
}

pub fn scan(r: &ProjectsScanReposResult) {
    println!("{}{}", r.path, if r.is_git { "  (a repository itself: \".\")" } else { "" });
    if let Some(id) = r.existing_project_id {
        println!("  already project {id}");
    }
    for c in &r.candidates {
        let branch = match (&c.branch, c.detached) {
            (Some(b), true) => format!("detached at {b}"),
            (Some(b), false) => b.clone(),
            (None, _) => "-".into(),
        };
        let mut notes = Vec::new();
        if let Some(parent) = &c.submodule_of {
            notes.push(format!("submodule of {parent}, not selectable"));
        }
        if let Some(id) = c.project_id {
            notes.push(format!("also project {id}"));
        }
        if c.added {
            notes.push("added".into());
        }
        let notes = if notes.is_empty() { String::new() } else { format!("  ({})", notes.join("; ")) };
        println!("  {:<24} {:<20} {}{notes}", c.path, c.name, branch);
    }
    for rejected in &r.rejected {
        println!("  ! {}: {}", rejected.path, rejected.reason);
    }
    if r.truncated {
        println!("  (stopped early: too many folders)");
    }
}

pub fn members(r: &ProjectsMembersStatusResult, project: Option<&Project>) {
    for m in &r.members {
        let state = match m.status {
            MemberStatus::Ok => match (&m.branch, m.detached) {
                (Some(b), true) => format!("detached at {b}"),
                (Some(b), false) => b.clone(),
                (None, _) => "-".into(),
            },
            MemberStatus::Missing => "missing".into(),
            MemberStatus::NotGit => "not a repository".into(),
        };
        let dirty = if m.dirty_files > 0 { format!("  {} uncommitted", m.dirty_files) } else { String::new() };
        let instructions = m.instructions.as_deref().map(|f| format!("  {f}")).unwrap_or_default();
        println!("  {:<24} {:<20} {state}{dirty}{instructions}", m.path, m.name);
    }
    for m in &r.pending {
        let state = match &m.problem {
            Some(problem) => format!("not added: {}", problem.hint.as_deref().unwrap_or("try again with --retry")),
            None => "adding from another machine".into(),
        };
        println!("  {:<24} {:<20} {state}", m.path, m.name);
    }
    let shared: Vec<&str> =
        [("AGENTS.md", r.agents_md), ("CLAUDE.md", r.claude_md)].into_iter().filter(|(_, on)| *on).map(|(f, _)| f).collect();
    println!("shared instructions: {}", if shared.is_empty() { "none".to_string() } else { shared.join(", ") });
    if let Some(project) = project.filter(|p| !p.worktree_copy.is_empty()) {
        println!("copied into worktrees: {}", project.worktree_copy.join(", "));
    }
}

pub fn project_map(map: &methods::ProjectMap) {
    println!("{}", map.header);
    println!("\nbuilt {}", map.built_at.format("%Y-%m-%d %H:%M:%SZ"));
    println!("\nlayout");
    for a in &map.layout {
        let name = match (&a.name, &a.manifest) {
            (Some(name), Some(kind)) => format!("  {name} ({kind})"),
            (Some(name), None) => format!("  {name}"),
            _ => String::new(),
        };
        println!("  {:<12} {:<40} {:>6}{name}", a.repo, a.path, a.files);
    }
    println!("\ncommands");
    for c in &map.commands {
        println!("  {:<12} {:<28} {:<24} {}", c.repo, c.source, c.name, c.run.replace('\n', " ; "));
    }
    println!("\nbusy areas");
    for b in &map.busy {
        println!("  {:<12} {:<40} {:>4}", b.repo, b.path, b.commits);
    }
    println!("\nremoved and renamed");
    for c in &map.removed {
        let what = match &c.from {
            Some(from) => format!("{from} -> {}", c.path),
            None => format!("deleted {}", c.path),
        };
        println!("  {:<12} {what}  {} {} {}", c.repo, c.commit, c.date.get(..10).unwrap_or(&c.date), c.subject);
    }
}

pub fn threads(list: &[Thread]) {
    for t in list {
        let status = serde_json::to_value(t.status).ok().and_then(|v| v.as_str().map(str::to_string)).unwrap_or_default();
        let delegation = t
            .delegation
            .as_ref()
            .map(|d| {
                format!(
                    "  [delegated {} {}{}]",
                    d.role,
                    d.status,
                    d.worktree_state.map(|s| format!(", worktree {s:?}")).unwrap_or_default()
                )
            })
            .unwrap_or_default();
        let sandbox = t.sandbox.as_ref().and_then(|sandbox| sandbox.name.as_ref()).map(|name| format!("  [{name}]")).unwrap_or_default();
        let pinned = if t.pinned { "  📌" } else { "" };
        println!("{}  {:<18} {:<12} {}{pinned}{sandbox}{delegation}", t.id, status, t.provider.kind, t.title);
    }
}

pub fn thread_messages(list: &[ThreadMessageRecord]) {
    if list.is_empty() {
        println!("no messages");
    }
    for m in list {
        let from = m.from_thread_id.map_or_else(|| "kybern".to_string(), |id| id.to_string());
        let reply = m.reply_to.map(|id| format!(" reply to {id}")).unwrap_or_default();
        let held = m.held_reason.as_deref().map(|reason| format!("  ({reason})")).unwrap_or_default();
        let body = m.body.lines().next().unwrap_or("").chars().take(80).collect::<String>();
        println!("{}  {:<9} {:<8} from {} to {}{}{}\n    {}", m.id, m.state.as_str(), m.purpose, from, m.to_thread_id, reply, held, body);
    }
}

/// One line for an event that carries thread-to-thread messaging, for `watch` and `send`.
fn messaging_summary(payload: &EventPayload) -> Option<String> {
    match payload {
        EventPayload::ThreadMessageHeld { message } => Some(format!(
            "held {} {} from {}",
            message.purpose,
            message.id,
            message.from_thread_id.map_or_else(|| "kybern".to_string(), |id| id.to_string())
        )),
        EventPayload::ThreadMessageResolved { message_id, resolution } => Some(format!("{resolution:?} {message_id}").to_lowercase()),
        EventPayload::SubagentMessageUpdated { message } => Some(format!(
            "subagent message {}: {:?}{}",
            message.id,
            message.status,
            message.error.as_deref().map(|s| format!(" — {s}")).unwrap_or_default()
        )),
        EventPayload::ThreadMessageUpdated { message } => Some(format!("{} {} {}", message.state.as_str(), message.purpose, message.id)),
        _ => None,
    }
}

pub fn notes(list: &[NoteSummary]) {
    for note in list {
        let scope = match note.scope {
            NoteScope::Global => "global",
            NoteScope::Project => "project",
            NoteScope::Thread => "thread",
        };
        let title = if note.title.is_empty() { "Untitled" } else { note.title.as_str() };
        let checklist =
            if note.checklist.total > 0 { format!("  [{}/{}]", note.checklist.done, note.checklist.total) } else { String::new() };
        let preview =
            if note.preview.is_empty() { String::new() } else { format!("  {}", note.preview.chars().take(60).collect::<String>()) };
        let category = note.category.map_or(String::new(), |category| format!("  ({})", category.as_str()));
        let flag = match (&note.stale, note.undated) {
            (Some(stale), _) => format!("  may be outdated: {}", stale.path),
            (None, true) => "  undated".to_owned(),
            (None, false) => String::new(),
        };
        println!(
            "{}  {:<8} {}{}{}{}{}{}",
            note.id,
            scope,
            title,
            category,
            if note.pinned { "  📌" } else { "" },
            checklist,
            flag,
            preview
        );
    }
}

pub fn task_status(status: TaskStatus) -> &'static str {
    match status {
        TaskStatus::Inbox => "inbox",
        TaskStatus::Todo => "todo",
        TaskStatus::Running => "running",
        TaskStatus::NeedsReview => "needs review",
        TaskStatus::Done => "done",
        TaskStatus::Canceled => "canceled",
    }
}

const PRIORITY_LABELS: [&str; 5] = ["-", "urgent", "high", "medium", "low"];

pub fn tasks(list: &[TaskItem]) {
    for task in list {
        let run = match task.runs.last() {
            Some(run) if run.state.is_live() => {
                let activity = run.activity.as_deref().map(|activity| format!(" {activity}")).unwrap_or_default();
                format!("  [run {}: {}{}]", run.number, run.state.as_str(), activity)
            }
            Some(run) => match run.diff {
                Some(diff) => {
                    format!("  [run {}: {} +{} -{} in {} files]", run.number, run.state.as_str(), diff.added, diff.removed, diff.files)
                }
                None => format!("  [run {}: {}]", run.number, run.state.as_str()),
            },
            None => String::new(),
        };
        println!(
            "{:<8} {:<13} {:<6} {}{}",
            task.key,
            task_status(task.status),
            PRIORITY_LABELS.get(usize::from(task.priority)).copied().unwrap_or("-"),
            task.title,
            run
        );
    }
}

pub fn task(task: &TaskItem) {
    println!("{}  {}", task.key, task.title);
    println!(
        "status    {}\npriority  {}\nscope     {}{}",
        task_status(task.status),
        PRIORITY_LABELS.get(usize::from(task.priority)).copied().unwrap_or("-"),
        match task.scope {
            TaskScope::Global => "global",
            TaskScope::Project => "project",
        },
        task.project_id.map(|id| format!(" {id}")).unwrap_or_default()
    );
    println!("updated   {}", task.updated_at.to_rfc3339());
    if !task.note_ids.is_empty() {
        println!("notes     {}", task.note_ids.iter().map(|id| id.to_string()).collect::<Vec<_>>().join(" "));
    }
    if let Some(followup) = &task.pending_followup {
        println!("follow-up {}", followup.replace('\n', " "));
    }
    if !task.body.trim().is_empty() {
        println!("\n{}", task.body.trim_end());
    }
    for run in &task.runs {
        let diff = run.diff.map(|diff| format!("  +{} -{} in {} files", diff.added, diff.removed, diff.files)).unwrap_or_default();
        let activity = run.activity.as_deref().map(|activity| format!("  {activity}")).unwrap_or_default();
        println!("\nrun {}  {}  {}  thread {}{}{}", run.number, run.state.as_str(), run.provider.kind, run.thread_id, diff, activity);
    }
}

pub fn approvals(list: &[ApprovalRequest]) {
    if list.is_empty() {
        println!("no pending approvals");
    }
    for a in list {
        println!("{}  thread {}  {}", a.id, a.thread_id, a.summary);
    }
}

pub fn transcript(r: &ThreadsGetResult) {
    println!("# {}  [{}]", r.thread.title, r.thread.provider.kind);
    for e in &r.transcript {
        match e {
            TranscriptEntry::Image { .. } => println!("  [Agent image — open the desktop to preview]"),
            TranscriptEntry::Visual { visual, .. } => {
                println!("  [Visual: {} — open the desktop to interact; id {}]", visual.title, visual.id)
            }
            TranscriptEntry::BrowserOpen { request, resolution, .. } => {
                let state = match resolution.as_ref().map(|r| r.outcome) {
                    Some(BrowserOpenOutcome::Opened) => "opened",
                    Some(BrowserOpenOutcome::Dismissed) => "dismissed",
                    None => "waiting",
                };
                println!("  [Page to open ({state}): {} — id {}]", request.url, request.id)
            }
            TranscriptEntry::McpSignIn { request, resolution, .. } => match resolution {
                Some(kybern_protocol::McpSignInResolution::SignedIn) => println!("  [Signed in to {}]", request.server),
                Some(kybern_protocol::McpSignInResolution::Dismissed) => {
                    println!("  [Sign in to {} (dismissed)]", request.server)
                }
                None => println!("  [Sign in to {} (waiting) — run `kybern mcp signin {}`]", request.server, request.server),
            },
            TranscriptEntry::User { message, .. } => println!("\n> {}\n", message.plain_text()),
            TranscriptEntry::Assistant { text, thinking, .. } => {
                if let Some(th) = thinking {
                    println!("  ⋯ {}", th.lines().next().unwrap_or(""));
                }
                println!("{}", kybern_protocol::readable_reply(text));
            }
            TranscriptEntry::ToolCall { call, is_error, .. } => {
                println!("  ▸ {} {}", call.name, kybern_summary(&call.name, &call.input));
                if *is_error {
                    println!("    (error)");
                }
            }
            TranscriptEntry::Approval { approval, decision, auto, .. } => {
                let d = match decision {
                    _ if *auto => "allowed by Full access",
                    Some(ApprovalDecision::Submit { .. }) => "answered",
                    Some(ApprovalDecision::AllowOnce) => "allowed",
                    Some(ApprovalDecision::AllowAlways) => "always allowed",
                    Some(ApprovalDecision::Deny { .. }) => "denied",
                    None => "pending",
                };
                println!("  ? {}  ({d})", approval.summary);
            }
            TranscriptEntry::RuntimeTask { task, .. } => println!("  ↳ {}  ({:?})", task.title, task.status),
            TranscriptEntry::Notice { text, .. } => println!("  ! {text}"),
            TranscriptEntry::Reverted { commit, .. } => println!("  ↶ reverted to {commit}"),
            TranscriptEntry::SessionCleared { .. } => println!("  ── new session ──"),
            TranscriptEntry::SettingsChanged { model, effort, .. } => {
                println!("  · {} · {}", model.as_deref().unwrap_or("default model"), effort.as_deref().unwrap_or("default effort"))
            }
            TranscriptEntry::Rotation { rotation_id, pending: true, .. } => println!("  ⟳ refreshing context…  ({rotation_id})"),
            TranscriptEntry::Rotation { rotation_id, handoff_status, edited, .. } => {
                let how = match handoff_status {
                    Some(HandoffStatus::Missing { why }) => format!("without a handoff: {why}"),
                    _ if *edited => "handoff edited by you".to_owned(),
                    _ => "with a handoff".to_owned(),
                };
                println!("  ⟳ context refreshed {how}  ({rotation_id})");
            }
            TranscriptEntry::History { from_machine_name, from_title, items, omitted, .. } => {
                let older = if *omitted > 0 { format!(" (+{omitted} older)") } else { String::new() };
                println!("  ⌛ earlier on {from_machine_name}: \"{from_title}\", {} items{older}", items.len());
            }
            TranscriptEntry::PullRequestLinked { link, .. } => {
                println!("  ⇡ pull request #{} {}", link.number, link.url);
            }
            TranscriptEntry::OutsideRepoChanged { repos, .. } => {
                for repo in repos {
                    println!("  ! {} changed outside this chat's worktree", repo.name);
                }
            }
            TranscriptEntry::TurnSummary { usage, turn_usage, duration_ms, error, stop_reason, .. } => match error {
                Some(err) => println!("\n  ✗ {err}"),
                None => {
                    println!("\n  ✓ {:?}  {}  {:.1}s", stop_reason, turn_tokens(usage, turn_usage.as_ref()), *duration_ms as f64 / 1000.0)
                }
            },
        }
    }
    for a in &r.pending_approvals {
        println!("\n  ? awaiting approval {}  {}", a.id, a.summary);
    }
}

fn kybern_summary(name: &str, input: &serde_json::Value) -> String {
    for key in ["command", "file_path", "path", "url", "pattern", "query"] {
        if let Some(v) = input.get(key).and_then(|v| v.as_str()) {
            let _ = name;
            return v.lines().next().unwrap_or("").chars().take(100).collect();
        }
    }
    String::new()
}

/// Print the turn as it streams, prompting on approvals, until the turn ends.
pub async fn follow_turn(client: &Client, subscription_id: SubscriptionId, thread_id: ThreadId, json: bool) -> Result<()> {
    let mut notes = client.notifications.lock().await;
    let mut stdout = std::io::stdout();
    let mut line_open = false;
    // Kybern UI blocks print as their words once they close.
    let mut reply = kybern_protocol::ReplyStream::default();
    while let Some(n) = notes.next().await {
        if n.method != EVENT_NOTIFICATION {
            continue;
        }
        let Ok(en) = serde_json::from_value::<EventNotification>(n.params) else { continue };
        if en.subscription_id != subscription_id || en.event.thread_id != thread_id {
            continue;
        }
        if json {
            println!("{}", serde_json::to_string(&en.event)?);
        }
        // Text held back for a fence that never closed goes out before anything else is printed.
        if !json
            && matches!(
                en.event.payload,
                EventPayload::AssistantMessageCompleted { .. }
                    | EventPayload::ToolCallStarted { .. }
                    | EventPayload::ApprovalRequested { .. }
                    | EventPayload::UserInputRequested { .. }
                    | EventPayload::TurnCompleted { .. }
                    | EventPayload::TurnFailed { .. }
            )
        {
            print!("{}", reply.finish());
            stdout.flush()?;
        }
        match &en.event.payload {
            EventPayload::AssistantTextDelta { delta, .. } if !json => {
                print!("{}", reply.push(delta));
                stdout.flush()?;
                line_open = true;
            }
            EventPayload::ToolCallStarted { call, .. } if !json => {
                if line_open {
                    println!();
                    line_open = false;
                }
                println!("  ▸ {} {}", call.name, kybern_summary(&call.name, &call.input));
            }
            EventPayload::ApprovalRequested { approval } | EventPayload::UserInputRequested { approval } => {
                if line_open {
                    println!();
                    line_open = false;
                }
                let decision = prompt_approval(approval)?;
                client.call::<ApprovalsRespond>(ApprovalsRespondParams { approval_id: approval.id, decision }).await?;
            }
            EventPayload::ThreadMessageHeld { .. }
            | EventPayload::ThreadMessageResolved { .. }
            | EventPayload::ThreadMessageUpdated { .. }
            | EventPayload::SubagentMessageUpdated { .. }
                if !json =>
            {
                if line_open {
                    println!();
                    line_open = false;
                }
                eprintln!("  [message] {}", messaging_summary(&en.event.payload).unwrap_or_default());
            }
            EventPayload::ProviderNotice { level, text, .. } if !json => {
                if line_open {
                    println!();
                    line_open = false;
                }
                eprintln!("  [{level:?}] {text}");
            }
            EventPayload::TurnCompleted { usage, turn_usage, duration_ms, stop_reason, .. } => {
                if !json {
                    if line_open {
                        println!();
                    }
                    eprintln!("\n  ✓ {:?}  {}  {:.1}s", stop_reason, turn_tokens(usage, turn_usage.as_ref()), *duration_ms as f64 / 1000.0);
                }
                return Ok(());
            }
            EventPayload::TurnFailed { error, .. } => {
                if !json {
                    if line_open {
                        println!();
                    }
                    eprintln!("\n  ✗ {error}");
                }
                return Ok(());
            }
            // A sandbox that fails before the turn starts never sends one: the message waits in the queue.
            EventPayload::ThreadUpdated { thread } if thread.id == thread_id => {
                if let Some(words) = sandbox_failure(thread) {
                    if line_open {
                        println!();
                    }
                    eprintln!("\n  ✗ {words}");
                    return Ok(());
                }
            }
            _ => {}
        }
    }
    Ok(())
}

/// What stops a thread's sandbox, in the words a client shows, when it has failed.
pub fn sandbox_failure(thread: &Thread) -> Option<String> {
    let sandbox = thread.sandbox.as_ref().filter(|sandbox| sandbox.stage == SandboxStage::Failed)?;
    let words = match &sandbox.problem {
        Some(Problem { title: Some(title), hint, .. }) => match hint {
            Some(hint) => format!("{title}. {hint}"),
            None => title.clone(),
        },
        Some(problem) => problem.detail.clone().unwrap_or_else(|| "The sandbox didn't start.".into()),
        None => "The sandbox didn't start.".into(),
    };
    Some(format!("{words} The message waits in the thread's queue."))
}

/// A question in plain words, whatever block it was asked with: its options by number, or the user's own answer.
fn prompt_questions(questions: &[UserInputQuestion]) -> Result<ApprovalDecision> {
    let mut answers = Vec::new();
    for question in questions {
        eprintln!("\n  ? {}", question.question);
        for (index, option) in question.options.iter().enumerate() {
            let description = option.description.as_deref().map(|text| format!("  {text}")).unwrap_or_default();
            eprintln!("      {}. {}{description}", index + 1, option.label);
        }
        let how = match (question.options.is_empty(), question.multi_select, question.allow_custom) {
            (true, ..) => "Your answer",
            (_, true, _) => "Numbers, separated by commas",
            (_, _, true) => "A number, or your own answer",
            _ => "A number",
        };
        eprint!("    {how} (blank to decline): ");
        std::io::stderr().flush()?;
        let mut line = String::new();
        std::io::stdin().read_line(&mut line)?;
        let line = line.trim();
        if line.is_empty() {
            return Ok(ApprovalDecision::Deny { reason: None });
        }
        // The harness's own answer, as scripts have always given it.
        if line.starts_with('{') {
            return Ok(ApprovalDecision::Submit { response: serde_json::from_str(line)? });
        }
        answers.push(UserInputAnswer { id: question.id.clone(), answers: chosen(question, line), attachments: Vec::new() });
    }
    Ok(ApprovalDecision::Submit { response: serde_json::json!({ NORMALIZED_ANSWERS_KEY: answers }) })
}

/// What a typed line answers: the options it numbers, else its own words.
fn chosen(question: &UserInputQuestion, line: &str) -> Vec<String> {
    let label = |text: &str| {
        let number = text.trim().parse::<usize>().ok()?;
        Some(question.options.get(number.checked_sub(1)?)?.label.clone())
    };
    let picked =
        if question.multi_select { line.split(',').map(label).collect::<Option<Vec<_>>>() } else { label(line).map(|label| vec![label]) };
    picked.unwrap_or_else(|| vec![line.to_owned()])
}

fn prompt_approval(a: &ApprovalRequest) -> Result<ApprovalDecision> {
    let questions = a.user_input_questions();
    if !questions.is_empty() && questions.iter().all(|question| !question.secret) {
        return prompt_questions(&questions);
    }
    if a.is_user_input() {
        eprintln!("\n  ? {}", a.summary);
        eprintln!("{}", serde_json::to_string_pretty(&a.input)?);
        eprint!("    Enter a JSON response, or leave blank to decline: ");
        std::io::stderr().flush()?;
        let mut line = String::new();
        std::io::stdin().read_line(&mut line)?;
        return if line.trim().is_empty() {
            Ok(ApprovalDecision::Deny { reason: None })
        } else {
            Ok(ApprovalDecision::Submit { response: serde_json::from_str(&line)? })
        };
    }
    eprintln!("\n  ? {} wants to run: {}", a.tool_name, a.summary);
    if let Ok(pretty) = serde_json::to_string_pretty(&a.input) {
        for l in pretty.lines().take(30) {
            eprintln!("      {l}");
        }
    }
    eprint!("    allow once [y] / always [a] / deny [n]: ");
    std::io::stderr().flush()?;
    let mut line = String::new();
    std::io::stdin().read_line(&mut line)?;
    Ok(match line.trim().to_ascii_lowercase().as_str() {
        "y" | "yes" | "" => ApprovalDecision::AllowOnce,
        "a" | "always" => ApprovalDecision::AllowAlways,
        _ => ApprovalDecision::Deny { reason: None },
    })
}

pub async fn watch(client: &Client, subscription_id: SubscriptionId, json: bool) -> Result<()> {
    let mut notes = client.notifications.lock().await;
    while let Some(n) = notes.next().await {
        if n.method == "events.lagged" {
            eprintln!("(fell behind; some events were dropped)");
            continue;
        }
        if n.method != EVENT_NOTIFICATION {
            continue;
        }
        let Ok(en) = serde_json::from_value::<EventNotification>(n.params) else { continue };
        if en.subscription_id != subscription_id {
            continue;
        }
        if json {
            println!("{}", serde_json::to_string(&en.event)?);
        } else {
            let kind = serde_json::to_value(&en.event.payload)
                .ok()
                .and_then(|v| v.get("kind").and_then(|k| k.as_str().map(str::to_string)))
                .unwrap_or_default();
            let short = match &en.event.payload {
                EventPayload::AssistantTextDelta { delta, .. } => delta.replace('\n', "⏎"),
                EventPayload::ToolCallStarted { call, .. } => call.name.clone(),
                EventPayload::ApprovalRequested { approval } | EventPayload::UserInputRequested { approval } => approval.summary.clone(),
                EventPayload::TurnFailed { error, .. } => error.clone(),
                EventPayload::ThreadUpdated { thread } => {
                    let delegation = thread.delegation.as_ref().map(|d| format!(" [delegated {}]", d.status)).unwrap_or_default();
                    format!("{:?} {}{}", thread.status, thread.title, delegation)
                }
                other => messaging_summary(other).unwrap_or_default(),
            };
            println!("{:>6}  {}  {:<28} {}", en.event.seq, &en.event.thread_id.to_string()[..8], kind, short);
        }
    }
    Ok(())
}

/// A turn's tokens the T3 way: input with the cache (and how much of it was cached), output with reasoning. Events
/// from before per-turn records add the legacy counts' cache back into the input.
fn turn_tokens(usage: &Usage, turn: Option<&TurnUsage>) -> String {
    let (input, cached, output) = match turn {
        Some(turn) if turn.input_tokens.is_some() || turn.output_tokens.is_some() => {
            (turn.input_tokens.unwrap_or(0), turn.cached_input_tokens.unwrap_or(0), turn.output_tokens.unwrap_or(0))
        }
        _ => (usage.input_tokens + usage.cache_read_tokens + usage.cache_write_tokens, usage.cache_read_tokens, usage.output_tokens),
    };
    let partial = turn.is_some_and(|turn| turn.status != TurnUsageStatus::Complete);
    format!("{input} in ({cached} cached) / {output} out tokens{}", if partial { " (partial)" } else { "" })
}

/// The estimate at API list prices, or "not priced" when no turn has a price and no dollars were counted; never $0
/// for those.
fn estimate(figures: &UsageFigures) -> String {
    let cost = &figures.cost;
    let usd = cost.model_priced_usd + cost.provider_reported_usd;
    if figures.turns > 0 && cost.unpriced_turns >= figures.turns && usd == 0.0 {
        return "not priced".into();
    }
    dollars(usd)
}

/// "$1.25", and "<$0.01" for a priced amount that would round to "$0.00".
fn dollars(usd: f64) -> String {
    if usd > 0.0 && usd < 0.005 { "<$0.01".into() } else { format!("${usd:.2}") }
}

pub fn usage(r: &UsageSummaryResult) {
    let Some(total) = &r.total.figures else {
        // An older daemon: its own figures, input without the cache.
        println!("{:<28} {:>6} {:>10} {:>10} {:>10} {:>9}", "", "turns", "input", "output", "cache", "cost");
        for row in r.rows.iter().chain(std::iter::once(&r.total)) {
            println!(
                "{:<28} {:>6} {:>10} {:>10} {:>10} {:>9}",
                row.key.chars().take(28).collect::<String>(),
                row.turns,
                row.usage.input_tokens,
                row.usage.output_tokens,
                row.usage.cache_read_tokens + row.usage.cache_write_tokens,
                format!("${:.2}", row.cost_usd)
            );
        }
        return;
    };
    println!("{:<28} {:>6} {:>8} {:>12} {:>12} {:>10} {:>11}", "", "turns", "partial", "input", "cache read", "output", "estimate");
    let line = |name: &str, figures: &UsageFigures| {
        let t = &figures.tokens;
        println!(
            "{:<28} {:>6} {:>8} {:>12} {:>12} {:>10} {:>11}",
            name.chars().take(28).collect::<String>(),
            figures.turns,
            figures.partial_turns,
            t.input,
            t.cache_read,
            t.output,
            estimate(figures)
        );
    };
    for row in &r.rows {
        let name = row.label.as_deref().unwrap_or(&row.key);
        let Some(figures) = &row.figures else {
            // A row without priced figures (a mixed answer): its name and turns, the rest unknown.
            println!(
                "{:<28} {:>6} {:>8} {:>12} {:>12} {:>10} {:>11}",
                name.chars().take(28).collect::<String>(),
                row.turns,
                "—",
                "—",
                "—",
                "—",
                "—"
            );
            continue;
        };
        line(name, figures);
        if let Some(all) = &row.with_subagents {
            line(&format!("  with {} subagent{}", all.subagents, if all.subagents == 1 { "" } else { "s" }), &all.figures);
        }
    }
    line("total", total);
    println!();
    println!("Estimate at API list prices, not your bill. Input includes cache reads and writes.");
    if total.cost.unpriced_turns > 0 {
        let n = total.cost.unpriced_turns;
        println!(
            "{n} {} no price (a model missing from the price table); the tokens are counted.",
            if n == 1 { "turn has" } else { "turns have" }
        );
    }
    if total.partial_turns > 0 {
        let n = total.partial_turns;
        println!(
            "{n} partial {} (failed, or recorded before full token counts): counts may be low.",
            if n == 1 { "turn" } else { "turns" }
        );
    }
    if !total.cost.reported_by.is_empty() {
        let names: Vec<&str> = total.cost.reported_by.iter().map(|kind| kind.as_str()).collect();
        println!("Reported by the agent itself: {} ({}).", names.join(", "), dollars(total.cost.provider_reported_usd));
    }
    if r.rows.iter().map(|row| row.turns).sum::<u64>() > total.turns {
        println!("A turn that used more than one model counts once for each.");
    }
    if r.unreadable_turns > 0 {
        let n = r.unreadable_turns;
        println!(
            "{n} {} be read, so the totals may be low. Update Kybern to include {}.",
            if n == 1 { "turn couldn't" } else { "turns couldn't" },
            if n == 1 { "it" } else { "them" }
        );
    }
}

pub async fn terminal(client: &Client, cmd: crate::TerminalCommand, json: bool) -> Result<()> {
    use crate::TerminalCommand as T;
    use base64::Engine;
    let b64 = base64::engine::general_purpose::STANDARD;
    match cmd {
        T::List => {
            let r = client.call::<TerminalsList>(TerminalsListParams { thread_id: None }).await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&r)?)
            } else {
                for t in r.terminals {
                    println!("{}  {:<6} {}x{:<4} {}  {}", t.id, if t.alive { "alive" } else { "exited" }, t.cols, t.rows, t.title, t.cwd);
                }
            }
        }
        T::Tail { terminal, lines } => {
            let r = client.call::<TerminalsTail>(TerminalsTailParams { terminal_id: terminal.parse()?, lines: Some(lines) }).await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&r)?)
            } else {
                for line in r.lines {
                    println!("{line}");
                }
            }
        }
        T::Create { thread, cwd } => {
            let info = client
                .call::<TerminalsCreate>(TerminalsCreateParams {
                    terminal_id: None,
                    thread_id: thread.map(|t| t.parse()).transpose()?,
                    cwd,
                    cols: 120,
                    rows: 32,
                    command: None,
                })
                .await?;
            println!("{}", info.id);
        }
        T::Send { terminal, input } => {
            let mut line = input.join(" ");
            // A terminal's Enter is a carriage return; cmd and PowerShell on Windows ignore a bare line feed.
            line.push(if cfg!(windows) { '\r' } else { '\n' });
            client
                .call::<TerminalsInput>(TerminalsInputParams { terminal_id: terminal.parse()?, data: b64.encode(line.as_bytes()) })
                .await?;
        }
        T::Attach { terminal } => {
            let id: TerminalId = terminal.parse()?;
            client.call::<TerminalsSubscribe>(TerminalsSubscribeParams { terminal_id: id, replay: true }).await?;
            stream_terminal(client, id, None).await?;
        }
        T::Run { thread, cwd, seconds, command } => {
            let info = client
                .call::<TerminalsCreate>(TerminalsCreateParams {
                    terminal_id: None,
                    thread_id: thread.map(|t| t.parse()).transpose()?,
                    cwd,
                    cols: 120,
                    rows: 32,
                    command: None,
                })
                .await?;
            client.call::<TerminalsSubscribe>(TerminalsSubscribeParams { terminal_id: info.id, replay: true }).await?;
            let mut line = command.join(" ");
            line.push('\n');
            client.call::<TerminalsInput>(TerminalsInputParams { terminal_id: info.id, data: b64.encode(line.as_bytes()) }).await?;
            stream_terminal(client, info.id, Some(std::time::Duration::from_secs(seconds))).await?;
            let _ = client.call::<TerminalsClose>(TerminalsCloseParams { terminal_id: info.id }).await;
        }
        T::Close { terminal } => {
            client.call::<TerminalsClose>(TerminalsCloseParams { terminal_id: terminal.parse()? }).await?;
            println!("closed");
        }
    }
    Ok(())
}

async fn stream_terminal(client: &Client, id: TerminalId, limit: Option<std::time::Duration>) -> Result<()> {
    use base64::Engine;
    let mut notes = client.notifications.lock().await;
    let mut stdout = std::io::stdout();
    let deadline = limit.map(|d| tokio::time::Instant::now() + d);
    loop {
        let next = match deadline {
            Some(dl) => match tokio::time::timeout_at(dl, notes.next()).await {
                Ok(n) => n,
                Err(_) => break,
            },
            None => notes.next().await,
        };
        let Some(n) = next else { break };
        match n.method.as_str() {
            m if m == TERMINAL_OUTPUT_NOTIFICATION => {
                let Ok(p) = serde_json::from_value::<TerminalOutputNotification>(n.params) else { continue };
                if p.terminal_id != id {
                    continue;
                }
                if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(&p.data) {
                    stdout.write_all(&bytes)?;
                    stdout.flush()?;
                }
            }
            m if m == TERMINAL_EXITED_NOTIFICATION => {
                let Ok(p) = serde_json::from_value::<TerminalExitedNotification>(n.params) else { continue };
                if p.terminal_id == id {
                    eprintln!("\n[terminal exited{}]", p.exit_code.map(|c| format!(" with code {c}")).unwrap_or_default());
                    break;
                }
            }
            _ => {}
        }
    }
    Ok(())
}
