//! Pull request cards in the transcript (#297 §6). When a turn ends, Kybern
//! looks at the shell commands it ran, through the normalized tool-call events
//! every harness writes: a `gh pr create` that printed a pull request URL, or a
//! `git push` (or an upstream that moved to HEAD) on a branch with an open pull
//! request. Each pull request is linked once per turn with
//! `EventPayload::PullRequestLinked`; Create pull request links its own.
use super::*;
use serde_json::Value;
use std::collections::HashMap;

/// Turns whose upstream is being watched at once (`record_upstream`).
const UPSTREAM_BASELINES_KEPT: usize = 256;
/// A command's printed text read for links; `gh pr create` prints its URL last, on one short line.
const PRINTED_MAX: usize = 256 * 1024;

/// What one shell command did, as far as pull requests go.
#[derive(Debug, Default, PartialEq, Eq)]
struct Command {
    creates_pr: bool,
    pushes: bool,
}

impl Command {
    fn read(text: &str) -> Self {
        let mut out = Self::default();
        for segment in text.split([';', '&', '|', '\n', '(', ')', '`']) {
            let words: Vec<&str> = segment.split_whitespace().map(|w| w.trim_matches(['\'', '"'])).filter(|w| !w.is_empty()).collect();
            let Some((program, args)) = program_and_args(&words) else { continue };
            let program = program.rsplit('/').next().unwrap_or(program);
            match program {
                // `gh [-R owner/repo] pr create|new`
                "gh" => out.creates_pr |= matches!(subcommands(args, &["-R", "--repo"]).as_slice(), ["pr", "create" | "new", ..]),
                // `git [-C dir] [-c k=v] push`
                "git" => out.pushes |= subcommands(args, &["-C", "-c", "--git-dir", "--work-tree"]).first() == Some(&"push"),
                _ => {}
            }
        }
        out
    }
}

/// A command's program and arguments, past `VAR=x`, `sudo`, `env`, `exec` and a
/// `bash -lc` wrapper (Codex runs every command through one).
fn program_and_args<'a>(mut words: &'a [&'a str]) -> Option<(&'a str, &'a [&'a str])> {
    loop {
        let (first, rest) = words.split_first()?;
        let shell = matches!(first.rsplit('/').next(), Some("bash" | "sh" | "zsh"));
        if first.contains('=') || matches!(*first, "sudo" | "env" | "exec" | "command" | "time" | "nohup") {
            words = rest;
        } else if shell && rest.first().is_some_and(|flag| flag.starts_with('-') && flag.contains('c')) {
            words = &rest[1..];
        } else {
            return Some((first, rest));
        }
    }
}

/// The words that are not options, skipping the value of each option in `with_value`.
fn subcommands<'a>(args: &'a [&'a str], with_value: &[&str]) -> Vec<&'a str> {
    let mut out = Vec::new();
    let mut skip = false;
    for word in args {
        if std::mem::take(&mut skip) {
            continue;
        }
        if with_value.contains(word) {
            skip = true;
        } else if !word.starts_with('-') {
            out.push(*word);
        }
    }
    out
}

/// The shell command a tool call ran, in any harness's shape: `command` or
/// `cmd` as a string or argv, at the top or under `metadata`, `rawInput`,
/// `raw_input`, `raw` or `input`. Empty for tools that are not shells.
pub(super) fn command_of(input: &Value) -> String {
    let nested = ["metadata", "rawInput", "raw_input", "raw", "input"].map(|key| input.get(key));
    for source in std::iter::once(Some(input)).chain(nested).flatten() {
        match source.get("command").or_else(|| source.get("cmd")) {
            Some(Value::String(text)) if !text.trim().is_empty() => return text.clone(),
            Some(Value::Array(words)) if !words.is_empty() => {
                return words.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(" ");
            }
            _ => {}
        }
    }
    String::new()
}

/// Every string a tool result holds (plain output, stdout and stderr, content
/// blocks), then the live stream, up to `PRINTED_MAX`.
fn printed_text(output: &Value, stream: Option<&str>) -> String {
    fn walk(value: &Value, out: &mut String) {
        if out.len() >= PRINTED_MAX {
            return;
        }
        match value {
            Value::String(text) => {
                out.push_str(text);
                out.push('\n');
            }
            Value::Array(items) => items.iter().for_each(|item| walk(item, out)),
            Value::Object(fields) => fields.values().for_each(|item| walk(item, out)),
            _ => {}
        }
    }
    let mut out = String::new();
    walk(output, &mut out);
    if let Some(stream) = stream {
        out.push_str(stream);
    }
    out
}

/// The GitHub pull request URLs in `text`, each once, in order.
pub(super) fn pull_urls(text: &str) -> Vec<(String, String, u64)> {
    let mut found: Vec<(String, String, u64)> = Vec::new();
    for (at, _) in text.match_indices("https://github.com/") {
        let rest = &text[at + "https://github.com/".len()..];
        let end = rest.find(|c: char| !(c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '/'))).unwrap_or(rest.len());
        let mut parts = rest[..end].split('/');
        let (Some(owner), Some(repo), Some("pull"), Some(number)) = (parts.next(), parts.next(), parts.next(), parts.next()) else {
            continue;
        };
        let valid_name = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'));
        // `pull/new/<branch>` is git's "open a pull request" hint, not a pull request.
        let Ok(number) = number.trim_end_matches('.').parse::<u64>() else { continue };
        if !valid_name(owner) || !valid_name(repo) || number == 0 {
            continue;
        }
        let repo = repo.trim_end_matches(".git").to_owned();
        if !found.iter().any(|(o, r, n)| o == owner && *r == repo && *n == number) {
            found.push((owner.to_owned(), repo, number));
        }
    }
    found
}

fn link(owner: String, repo: String, number: u64, reason: PullRequestLinkReason) -> PullRequestLink {
    let url = format!("https://github.com/{owner}/{repo}/pull/{number}");
    PullRequestLink { owner, repo, number, url, reason }
}

/// The open pull request whose head is `cwd`'s current branch, from `gh`.
async fn open_pull_for_branch(gh: &str, cwd: &Path) -> Option<PullRequestLink> {
    let branch = crate::github::run(cwd, "git", &["rev-parse", "--abbrev-ref", "HEAD"]).await.ok()?;
    if branch.is_empty() || branch == "HEAD" {
        return None;
    }
    let out = crate::github::run(cwd, gh, &["pr", "list", "--head", &branch, "--state", "open", "--limit", "1", "--json", "number,url"])
        .await
        .map_err(|error| tracing::debug!(%error, "no open pull request read for the pushed branch"))
        .ok()?;
    let rows: Value = serde_json::from_str(&out).ok()?;
    let url = rows.get(0)?.get("url")?.as_str()?;
    let (owner, repo, number) = pull_urls(url).into_iter().next()?;
    Some(link(owner, repo, number, PullRequestLinkReason::Pushed))
}

async fn upstream_and_head(cwd: &Path) -> (Option<String>, Option<String>) {
    let (upstream, head) = tokio::join!(
        crate::github::run(cwd, "git", &["rev-parse", "--verify", "-q", "@{upstream}"]),
        crate::github::run(cwd, "git", &["rev-parse", "--verify", "-q", "HEAD"]),
    );
    (upstream.ok().filter(|s| !s.is_empty()), head.ok().filter(|s| !s.is_empty()))
}

impl Orchestrator {
    /// Note the branch's upstream when a turn starts, so its end can tell a push
    /// made by a script (not a `git push` the agent typed) from no push.
    pub(super) async fn record_upstream(&self, thread: &Thread, turn_id: TurnId) {
        let (upstream, _) = upstream_and_head(Path::new(&thread.cwd)).await;
        let mut all = self.inner.upstream_baselines.lock().unwrap_or_else(|p| p.into_inner());
        all.insert(turn_id, upstream);
        while all.len() > UPSTREAM_BASELINES_KEPT {
            let Some(oldest) = all.keys().min().copied() else { break };
            all.remove(&oldest);
        }
    }

    /// After a turn: link each pull request it created or pushed to, once.
    /// `gh` is the GitHub CLI to ask about a pushed branch; without it (or
    /// signed out) only links printed by `gh pr create` are recorded.
    pub(super) async fn link_turn_pull_requests(&self, thread: &Thread, turn_id: TurnId, gh: &str) {
        let baseline = self.inner.upstream_baselines.lock().unwrap_or_else(|p| p.into_inner()).remove(&turn_id);
        let (calls, mut linked) = match self.inner.store.turn_tool_calls_and_links(thread.id, turn_id) {
            Ok(found) => found,
            Err(error) => return tracing::warn!(thread_id = %thread.id, %error, "could not read the turn's tool calls"),
        };
        let mut created = Vec::new();
        let mut pushed = false;
        for (seq, call) in calls {
            let command = Command::read(&command_of(&call.input));
            if command == Command::default() {
                continue;
            }
            let Ok(Some(result)) = self.inner.store.tool_call_result_through(thread.id, &call.id, Some(seq), EventSeq::MAX, true) else {
                continue;
            };
            if result.is_error {
                continue;
            }
            pushed |= command.pushes;
            if command.creates_pr {
                created.extend(pull_urls(&printed_text(&result.output, result.stream.as_deref())));
            }
        }
        let mut links: Vec<PullRequestLink> =
            created.into_iter().map(|(owner, repo, number)| link(owner, repo, number, PullRequestLinkReason::Created)).collect();
        // Group threads run git in each member; only their `gh pr create` links are read.
        if !group_git::is_group(thread) {
            let cwd = Path::new(&thread.cwd);
            let moved = match baseline {
                Some(before) => {
                    let (after, head) = upstream_and_head(cwd).await;
                    after.is_some() && after != before && after == head
                }
                None => false,
            };
            if (pushed || moved)
                && let Some(pull) = open_pull_for_branch(gh, cwd).await
            {
                links.push(pull);
            }
        }
        for link in links {
            self.record_pull_link(thread.id, turn_id, link, &mut linked);
        }
    }

    /// Kybern's own Create pull request: link it to the thread's latest turn.
    pub(crate) fn link_created_pull_request(&self, thread_id: ThreadId, pr: &methods::PullRequest) {
        let Some((owner, repo, number)) = pull_urls(&pr.url).into_iter().next() else { return };
        let Ok(Some(turn_id)) = self.inner.store.latest_turn_id(thread_id) else { return };
        let Ok((_, mut linked)) = self.inner.store.turn_tool_calls_and_links(thread_id, turn_id) else { return };
        self.record_pull_link(thread_id, turn_id, link(owner, repo, number, PullRequestLinkReason::Created), &mut linked);
    }

    /// One event per pull request per turn: a push after `gh pr create` keeps the "created" link.
    fn record_pull_link(&self, thread_id: ThreadId, turn_id: TurnId, link: PullRequestLink, linked: &mut Vec<PullRequestLink>) {
        let key = |l: &PullRequestLink| (l.owner.to_ascii_lowercase(), l.repo.to_ascii_lowercase(), l.number);
        if linked.iter().any(|known| key(known) == key(&link)) {
            return;
        }
        match self.emit(thread_id, Some(turn_id), EventPayload::PullRequestLinked { link: link.clone() }) {
            Ok(_) => linked.push(link),
            Err(error) => tracing::warn!(%thread_id, %error, "could not link the pull request"),
        }
    }
}

/// Each turn's upstream when it started (`record_upstream`).
pub(super) type UpstreamBaselines = std::sync::Mutex<HashMap<TurnId, Option<String>>>;

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_create_and_push_in_every_shell_shape() {
        let cases = [
            (json!({"command": "git add -A && git commit -m x && git push -u origin feat"}), false, true),
            (json!({"cmd": ["bash", "-lc", "gh pr create --fill --base main"]}), true, false),
            (json!({"rawInput": {"command": "cd api; /opt/homebrew/bin/gh -R acme/api pr create -t 'Fix'"}}), true, false),
            (json!({"command": "gh pr view 12 && git -C web push"}), false, true),
            (json!({"command": "echo 'gh pr create is how' > notes.md"}), false, false),
            (json!({"command": "git commit -m 'push the fix' && GH_PAGER= gh pr list"}), false, false),
            (json!({"file_path": "src/main.rs"}), false, false),
        ];
        for (input, creates_pr, pushes) in cases {
            assert_eq!(Command::read(&command_of(&input)), Command { creates_pr, pushes }, "{input}");
        }
    }

    #[test]
    fn finds_pull_request_urls_but_not_the_new_pull_request_hint() {
        let printed = "remote: Create a pull request for 'feat' on GitHub by visiting:\nremote:   https://github.com/acme/app/pull/new/feat\n\
                       https://github.com/acme/app/pull/42\nSee https://github.com/acme/app/pull/42.";
        assert_eq!(pull_urls(printed), vec![("acme".to_owned(), "app".to_owned(), 42)]);
    }
}
