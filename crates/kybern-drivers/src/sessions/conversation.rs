//! An agent's own conversation, as files that can continue in another machine.
//!
//! Resuming needs the harness's own record of the conversation, not Kybern's transcript. [`collect`] finds the
//! files of exactly one conversation, [`restore`] puts them where the same harness looks for them elsewhere, and
//! [`allowed`] says which paths belong to a conversation, so a list of files from a machine nobody trusts can name
//! nothing else.
//!
//! | Harness | What travels | Paths are relative to |
//! | --- | --- | --- |
//! | Claude Code | `<folder>/<id>.jsonl` and its `<folder>/<id>/` (subagents, long tool results) | `projects` |
//! | Codex | `YYYY/MM/DD/rollout-…-<id>.jsonl` | `sessions` |
//! | Pi, OMP | `<folder>/…_<id>.jsonl` | `sessions` |
//! | OpenCode | `<id>.json`, written by `opencode export` and read by `opencode import` | nothing: a file of its own |
//! | Antigravity | `conversations/<id>.db`, a consistent copy of its SQLite database ([`super::agy_conversation`]) | `~/.gemini/antigravity-cli` |
//!
//! The others keep a conversation in databases shared with every other one, so they start again from a hand-off
//! note ([`can_move`]). Checked with real binaries: Codex 0.174 resumes from the rollout file alone in an empty
//! `CODEX_HOME`, and OpenCode 1.19 keeps the id across export and import.

use super::*;
use std::io::Write;
use std::process::Stdio;

/// All files of one conversation together.
pub const MAX_CONVERSATION_BYTES: u64 = 256 * 1024 * 1024;
pub const MAX_CONVERSATION_FILES: usize = 2_000;
const EXPORT_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConversationFile {
    pub path: PathBuf,
    /// Its path below the harness's session folder, `/`-separated.
    pub rel: String,
    pub size: u64,
}

/// Whether this harness can continue a conversation from its files.
pub fn can_move(kind: ProviderKind) -> bool {
    matches!(
        kind,
        ProviderKind::ClaudeCode
            | ProviderKind::Codex
            | ProviderKind::Opencode
            | ProviderKind::Pi
            | ProviderKind::Omp
            | ProviderKind::Antigravity
    )
}

/// Whether `rel` is a file of conversation `id` and of no other one.
pub fn allowed(kind: ProviderKind, id: &str, rel: &str) -> bool {
    if !is_conversation_id(id) || rel.len() > 1024 || rel.contains(['\\', ':']) || rel.chars().any(char::is_control) {
        return false;
    }
    let parts: Vec<&str> = rel.split('/').collect();
    if parts.iter().any(|part| part.is_empty() || part.starts_with('.')) {
        return false;
    }
    match (kind, parts.as_slice()) {
        (ProviderKind::ClaudeCode, [_, file]) => file.strip_suffix(".jsonl") == Some(id),
        (ProviderKind::ClaudeCode, [_, folder, inner, ..]) => {
            *folder == id && parts.len() <= 8 && matches!(*inner, "subagents" | "tool-results")
        }
        (ProviderKind::Codex, [year, month, day, file]) => {
            [(year, 4), (month, 2), (day, 2)].iter().all(|(part, len)| part.len() == *len && part.bytes().all(|b| b.is_ascii_digit()))
                && file
                    .strip_prefix("rollout-")
                    .and_then(|rest| rest.strip_suffix(".jsonl"))
                    .is_some_and(|name| ends_with_id(name, '-', id))
        }
        (ProviderKind::Pi | ProviderKind::Omp, [_, file]) => file.strip_suffix(".jsonl").is_some_and(|name| ends_with_id(name, '_', id)),
        (ProviderKind::Opencode, [file]) => file.strip_suffix(".json") == Some(id),
        (ProviderKind::Antigravity, [folder, file]) => *folder == super::agy_conversation::FOLDER && file.strip_suffix(".db") == Some(id),
        _ => false,
    }
}

fn ends_with_id(name: &str, separator: char, id: &str) -> bool {
    name == id || name.strip_suffix(id).is_some_and(|rest| rest.ends_with(separator))
}

/// Ids are made by the harness: a UUID or something like `ses_…`. Anything that could be an option or a path is not one.
fn is_conversation_id(id: &str) -> bool {
    (8..=128).contains(&id.len())
        && id.starts_with(|c: char| c.is_ascii_alphanumeric())
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

fn check_id(id: &str) -> Result<()> {
    if is_conversation_id(id) { Ok(()) } else { Err(DriverError::Protocol("The agent's conversation has no usable id.".into())) }
}

fn cannot_move(kind: ProviderKind) -> DriverError {
    DriverError::Unsupported(format!("{} conversations can't move to another machine.", kind.display_name()))
}

fn missing() -> DriverError {
    // An agent that never got to answer, or cleaned up: asking again changes nothing.
    DriverError::Unsupported("The agent's conversation file was not found.".into())
}

/// The folder a harness keeps its conversations in, for the ones that keep files.
fn files_root(kind: ProviderKind, context: &ProbeContext) -> Result<PathBuf> {
    match kind {
        ProviderKind::ClaudeCode => claude::root(context),
        ProviderKind::Codex => Ok(env(context, "CODEX_HOME")
            .map(PathBuf::from)
            .map_or_else(|| home(context).map(|home| home.join(".codex")), Ok)?
            .join("sessions")),
        ProviderKind::Pi | ProviderKind::Omp => pi::root(kind, context),
        _ => Err(cannot_move(kind)),
    }
}

/// The files of conversation `id`, its main one first. `context.cwd` is the thread's folder. OpenCode's is exported
/// into `scratch`, which the caller removes.
pub async fn collect(kind: ProviderKind, context: &ProbeContext, id: &str, scratch: &Path) -> Result<Vec<ConversationFile>> {
    check_id(id)?;
    if kind == ProviderKind::Opencode {
        return export_opencode(context, id, scratch).await;
    }
    if kind == ProviderKind::Antigravity {
        return super::agy_conversation::collect(context, id, scratch).await;
    }
    let root = files_root(kind, context)?;
    let (cwd, id) = (context.cwd.clone(), id.to_string());
    tokio::task::spawn_blocking(move || collect_files(kind, &root, cwd.as_deref(), &id)).await.map_err(|e| DriverError::Other(e.into()))?
}

fn collect_files(kind: ProviderKind, root: &Path, cwd: Option<&Path>, id: &str) -> Result<Vec<ConversationFile>> {
    let mut found: Vec<(String, PathBuf)> = jsonl_files(root)?
        .into_iter()
        .filter_map(|path| Some((relative(root, &path)?, path)))
        .filter(|(rel, _)| allowed(kind, id, rel) && !rel.contains("/subagents/"))
        .filter(|(rel, _)| kind != ProviderKind::ClaudeCode || rel.split('/').count() == 2)
        .collect();
    // Newest first already. A thread that changed folders may have left an older copy: this folder's own one wins.
    if kind == ProviderKind::ClaudeCode
        && let Some(cwd) = cwd
    {
        let folder = claude_folder(cwd);
        found.sort_by_key(|(rel, _)| !rel.starts_with(&format!("{folder}/")));
    }
    let (rel, path) = found.into_iter().next().ok_or_else(missing)?;
    let size = path.metadata()?.len();
    if size > MAX_CONVERSATION_BYTES {
        return Err(DriverError::Unsupported("The agent's conversation is too large to save.".into()));
    }
    let mut files = vec![ConversationFile { size, rel: rel.clone(), path: path.clone() }];
    if kind == ProviderKind::ClaudeCode {
        let mut beside = Vec::new();
        walk(root, &path.with_extension(""), 0, &mut |rel, path, size| {
            if allowed(kind, id, &rel) {
                beside.push(ConversationFile { path, rel, size });
            }
        });
        // The conversation resumes without these, so what does not fit is dropped, largest first.
        beside.sort_by(|a, b| a.size.cmp(&b.size).then_with(|| a.rel.cmp(&b.rel)));
        let mut total = size;
        for file in beside {
            total += file.size;
            if total > MAX_CONVERSATION_BYTES || files.len() >= MAX_CONVERSATION_FILES {
                break;
            }
            files.push(file);
        }
    }
    Ok(files)
}

/// How Claude Code names a project's folder.
fn claude_folder(cwd: &Path) -> String {
    cwd.to_string_lossy().chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect()
}

fn relative(root: &Path, path: &Path) -> Option<String> {
    Some(path.strip_prefix(root).ok()?.to_str()?.replace('\\', "/"))
}

fn walk(root: &Path, dir: &Path, depth: usize, found: &mut impl FnMut(String, PathBuf, u64)) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        // `file_type` and `metadata` of an entry never follow a link.
        let (Ok(kind), path) = (entry.file_type(), entry.path()) else { continue };
        if kind.is_dir() && depth < 5 {
            walk(root, &path, depth + 1, found);
        } else if kind.is_file()
            && let (Ok(meta), Some(rel)) = (entry.metadata(), relative(root, &path))
        {
            found(rel, path, meta.len());
        }
    }
}

/// Put conversation `id` where the harness resumes it from. `dir` holds `files`, named as [`collect`] named them. A
/// conversation that is already there and further along is kept, and one that is not a continuation of the other is
/// never replaced.
pub async fn restore(kind: ProviderKind, context: &ProbeContext, id: &str, dir: &Path, files: &[String]) -> Result<()> {
    check_id(id)?;
    if !can_move(kind) {
        return Err(cannot_move(kind));
    }
    if let Some(other) = files.iter().find(|rel| !allowed(kind, id, rel)) {
        return Err(DriverError::Protocol(format!("{other:?} is not part of this conversation.")));
    }
    let Some(main) = files.iter().find(|rel| kind != ProviderKind::ClaudeCode || rel.split('/').count() == 2).cloned() else {
        return Err(missing());
    };
    if kind == ProviderKind::Opencode {
        return import_opencode(context, id, &dir.join(&main)).await;
    }
    if kind == ProviderKind::Antigravity {
        return super::agy_conversation::restore(context, id, &dir.join(&main)).await;
    }
    let root = files_root(kind, context)?;
    let (dir, files) = (dir.to_path_buf(), files.to_vec());
    tokio::task::spawn_blocking(move || {
        for rel in &files {
            let placed = place(&dir.join(rel), &root.join(rel))?;
            // Only the conversation itself has to be right; a subagent's record is beside the point.
            if !placed && *rel == main {
                return Err(DriverError::Protocol("Another conversation is stored under the same name, so it was not replaced.".into()));
            }
        }
        Ok(())
    })
    .await
    .map_err(|e| DriverError::Other(e.into()))?
}

/// Whether `target` now holds `source`, or something that continues it.
fn place(source: &Path, target: &Path) -> Result<bool> {
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)?;
    }
    match std::fs::symlink_metadata(target) {
        Ok(meta) if !meta.is_file() => return Ok(false),
        Ok(meta) => {
            let common = meta.len().min(source.metadata()?.len());
            if !same_start(source, target, common)? {
                return Ok(false);
            }
            if meta.len() >= source.metadata()?.len() {
                return Ok(true);
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    // Beside it first, then renamed: the harness never reads half a conversation.
    let partial = target.with_file_name(format!(".kybern-{}", Uuid::new_v4().simple()));
    let written = (|| {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let mut out = options.open(&partial)?;
        std::io::copy(&mut std::fs::File::open(source)?, &mut out)?;
        out.flush()?;
        out.sync_all()?;
        std::fs::rename(&partial, target)
    })();
    if written.is_err() {
        let _ = std::fs::remove_file(&partial);
    }
    written?;
    Ok(true)
}

fn same_start(a: &Path, b: &Path, len: u64) -> Result<bool> {
    let mut a = BufReader::new(std::fs::File::open(a)?).take(len);
    let mut b = BufReader::new(std::fs::File::open(b)?).take(len);
    let (mut left, mut right) = (vec![0; 64 * 1024], vec![0; 64 * 1024]);
    loop {
        let read = a.read(&mut left)?;
        if read == 0 {
            return Ok(true);
        }
        b.read_exact(&mut right[..read])?;
        if left[..read] != right[..read] {
            return Ok(false);
        }
    }
}

async fn export_opencode(context: &ProbeContext, id: &str, scratch: &Path) -> Result<Vec<ConversationFile>> {
    let rel = format!("{id}.json");
    let path = scratch.join(&rel);
    // Straight to a file: a pipe would hold the whole conversation in memory.
    let out = std::fs::File::create(&path)?;
    let mut cmd = command(ProviderKind::Opencode, context)?;
    cmd.args(["export", id]).stdin(Stdio::null()).stdout(out).stderr(Stdio::null());
    run_opencode(cmd).await?;
    let size = path.metadata()?.len();
    if size > MAX_CONVERSATION_BYTES {
        return Err(DriverError::Unsupported("The agent's conversation is too large to save.".into()));
    }
    check_opencode(&path, id).await?;
    Ok(vec![ConversationFile { path, rel, size }])
}

async fn import_opencode(context: &ProbeContext, id: &str, file: &Path) -> Result<()> {
    // The id inside decides which conversation an import writes, whatever the file is called.
    check_opencode(file, id).await?;
    let mut cmd = command(ProviderKind::Opencode, context)?;
    cmd.arg("import").arg(file).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    run_opencode(cmd).await
}

async fn run_opencode(mut cmd: Command) -> Result<()> {
    let status = tokio::time::timeout(EXPORT_TIMEOUT, cmd.status())
        .await
        .map_err(|_| DriverError::Protocol("OpenCode took too long to save its conversation.".into()))??;
    if status.success() { Ok(()) } else { Err(DriverError::Protocol("OpenCode could not save or read its conversation.".into())) }
}

async fn check_opencode(file: &Path, id: &str) -> Result<()> {
    #[derive(serde::Deserialize)]
    struct Info {
        id: String,
    }
    #[derive(serde::Deserialize)]
    struct Part {
        #[serde(rename = "sessionID")]
        session_id: String,
    }
    #[derive(serde::Deserialize)]
    struct Message {
        info: Part,
        #[serde(default)]
        parts: Vec<Part>,
    }
    #[derive(serde::Deserialize)]
    struct Export {
        info: Info,
        #[serde(default)]
        messages: Vec<Message>,
    }
    let file = file.to_path_buf();
    let export: Export = tokio::task::spawn_blocking(move || -> anyhow::Result<Export> {
        Ok(serde_json::from_reader(BufReader::new(std::fs::File::open(file)?).take(MAX_CONVERSATION_BYTES))?)
    })
    .await
    .map_err(|e| DriverError::Other(e.into()))?
    .map_err(|_| DriverError::Protocol("OpenCode's saved conversation can't be read.".into()))?;
    let own = export.info.id == id
        && export.messages.iter().all(|message| message.info.session_id == id && message.parts.iter().all(|part| part.session_id == id));
    if own { Ok(()) } else { Err(DriverError::Protocol("OpenCode's saved conversation is a different one.".into())) }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "0a1b2c3d-0000-4000-8000-000000000001";
    const OTHER: &str = "0a1b2c3d-0000-4000-8000-000000000002";

    fn context(home: &Path, cwd: &Path) -> ProbeContext {
        let env = [("HOME", home.join("home")), ("CLAUDE_CONFIG_DIR", home.join("claude")), ("CODEX_HOME", home.join("codex"))];
        ProbeContext {
            binary: None,
            cwd: Some(cwd.into()),
            env: env.into_iter().map(|(key, value)| (key.to_string(), value.to_string_lossy().into_owned())).collect(),
        }
    }

    fn write(path: PathBuf, contents: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, contents).unwrap();
    }

    #[test]
    fn only_this_conversations_files_are_allowed() {
        use ProviderKind::*;
        let claude = format!("-work-app/{ID}.jsonl");
        let codex = format!("2026/12/29/rollout-2026-12-29T08-11-30-{ID}.jsonl");
        let pi = format!("--work-app--/2026-12-29T08-11-30-000Z_{ID}.jsonl");
        for (kind, rel) in [
            (ClaudeCode, claude.clone()),
            (ClaudeCode, format!("-work-app/{ID}/subagents/agent-1.jsonl")),
            (ClaudeCode, format!("-work-app/{ID}/tool-results/x.txt")),
            (Codex, codex.clone()),
            (Pi, pi.clone()),
            (Omp, pi.clone()),
            (Antigravity, format!("conversations/{ID}.db")),
        ] {
            assert!(allowed(kind, ID, &rel), "{rel}");
            assert!(!allowed(kind, OTHER, &rel), "{rel} is another conversation's");
        }
        for (kind, rel) in [
            (ClaudeCode, format!("../{ID}.jsonl")),
            (ClaudeCode, format!("-work-app/{ID}/../{OTHER}.jsonl")),
            (ClaudeCode, format!("-work-app/{ID}/settings.json")),
            (ClaudeCode, format!("/{ID}.jsonl")),
            (ClaudeCode, "-work-app/memory/MEMORY.md".into()),
            (Codex, format!("2026/12/29/x/rollout-{ID}.jsonl")),
            (Codex, format!("2026/12/29/rollout-x{ID}.jsonl")),
            (Codex, "../auth.json".into()),
            (Pi, format!("a/x{ID}.jsonl")),
            (Opencode, format!("a/{ID}.json")),
            (Antigravity, format!("{ID}.db")),
            (Antigravity, format!("brain/{ID}.db")),
            (Antigravity, format!("conversations/{ID}.db-wal")),
            (Antigravity, "conversation_summaries.db".into()),
            (Antigravity, "antigravity-oauth-token".into()),
            (Cursor, claude),
        ] {
            assert!(!allowed(kind, ID, &rel), "{rel}");
        }
        assert!(!allowed(Opencode, "--help-me", "--help-me.json"));
        assert!(!allowed(Opencode, "../../../x", "../../../x.json"));
    }

    #[tokio::test]
    async fn a_conversation_moves_to_an_empty_machine_with_its_subagents_and_nothing_else() {
        let dir = tempfile::tempdir().unwrap();
        let cwd = Path::new("/work/app");
        let (one, two) = (context(&dir.path().join("one"), cwd), context(&dir.path().join("two"), cwd));
        let claude = dir.path().join("one/claude/projects");
        write(claude.join(format!("-work-app/{ID}.jsonl")), "current\n");
        write(claude.join(format!("-old-place/{ID}.jsonl")), "an older copy\n");
        write(claude.join(format!("-work-app/{ID}/subagents/agent-1.jsonl")), "child\n");
        write(claude.join(format!("-work-app/{OTHER}.jsonl")), "another\n");
        write(dir.path().join("one/claude/.credentials.json"), "login");
        write(dir.path().join(format!("one/codex/sessions/2026/12/29/rollout-2026-12-29T08-11-30-{ID}.jsonl")), "codex\n");
        write(dir.path().join(format!("one/home/.pi/agent/sessions/--work-app--/2026_{ID}.jsonl")), "pi\n");
        write(dir.path().join(format!("one/home/.omp/agent/sessions/--work-app--/2026_{ID}.jsonl")), "omp\n");
        for (kind, count, main) in [
            (ProviderKind::ClaudeCode, 2, format!("two/claude/projects/-work-app/{ID}.jsonl")),
            (ProviderKind::Codex, 1, format!("two/codex/sessions/2026/12/29/rollout-2026-12-29T08-11-30-{ID}.jsonl")),
            (ProviderKind::Pi, 1, format!("two/home/.pi/agent/sessions/--work-app--/2026_{ID}.jsonl")),
            (ProviderKind::Omp, 1, format!("two/home/.omp/agent/sessions/--work-app--/2026_{ID}.jsonl")),
        ] {
            let files = collect(kind, &one, ID, dir.path()).await.unwrap();
            assert_eq!(files.len(), count, "{files:?}");
            let saved = dir.path().join(format!("saved-{count}-{kind:?}"));
            for file in &files {
                write(saved.join(&file.rel), &std::fs::read_to_string(&file.path).unwrap());
            }
            let names: Vec<String> = files.iter().map(|file| file.rel.clone()).collect();
            restore(kind, &two, ID, &saved, &names).await.unwrap();
            assert_eq!(std::fs::read(dir.path().join(main)).unwrap(), std::fs::read(&files[0].path).unwrap());
        }
        assert!(collect(ProviderKind::ClaudeCode, &one, "0a1b2c3d-0000-4000-8000-00000000000f", dir.path()).await.is_err());
        assert!(matches!(collect(ProviderKind::Cursor, &one, ID, dir.path()).await, Err(DriverError::Unsupported(_))));
    }

    #[tokio::test]
    async fn restoring_keeps_a_newer_conversation_and_never_replaces_a_different_one() {
        let dir = tempfile::tempdir().unwrap();
        let context = context(dir.path(), Path::new("/work/app"));
        let rel = format!("-work-app/{ID}.jsonl");
        let target = dir.path().join("claude/projects").join(&rel);
        let saved = dir.path().join("saved");
        write(saved.join(&rel), "one\ntwo\n");
        let names = [rel];
        for (there, after, ok) in
            [("one\n", "one\ntwo\n", true), ("one\ntwo\nthree\n", "one\ntwo\nthree\n", true), ("other\n", "other\n", false)]
        {
            write(target.clone(), there);
            assert_eq!(restore(ProviderKind::ClaudeCode, &context, ID, &saved, &names).await.is_ok(), ok, "{there:?}");
            assert_eq!(std::fs::read_to_string(&target).unwrap(), after);
        }
        let stray = [names[0].clone(), "-work-app/memory/MEMORY.md".to_string()];
        assert!(restore(ProviderKind::ClaudeCode, &context, ID, &saved, &stray).await.is_err());
    }

    #[tokio::test]
    async fn an_opencode_export_that_holds_another_conversation_is_not_imported() {
        let dir = tempfile::tempdir().unwrap();
        let id = "ses_d3f24ecfeffeK6En6BMM1D7yAG";
        let message = |session: &str| json!({"info": {"sessionID": id}, "parts": [{"sessionID": session}]});
        for (what, export) in [
            ("its own id", json!({"info": {"id": "ses_other"}, "messages": []})),
            ("a part's id", json!({"info": {"id": id}, "messages": [message(id), message("ses_other")]})),
            ("no id", json!({})),
        ] {
            write(dir.path().join(format!("{id}.json")), &export.to_string());
            // Refused before OpenCode is even looked for.
            let result = restore(ProviderKind::Opencode, &context(dir.path(), dir.path()), id, dir.path(), &[format!("{id}.json")]).await;
            assert!(matches!(&result, Err(DriverError::Protocol(why)) if why.contains("saved conversation")), "{what}: {result:?}");
        }
    }
}
