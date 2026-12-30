//! Files that make an agent, git or a tool run a program without anybody asking for it: settings with hooks and servers,
//! plugins, git hooks, env files. A sandbox can write what it likes into them, so when its work comes to this machine
//! ([`super::save::Home::check_out`]) they are never taken from it: the worktree gets the project's own version, the one
//! its checkout is on, or none. What the sandbox made of them stays in the saved commits.
//!
//! Instructions are taken (`CLAUDE.md`, `AGENTS.md`, rules, skills that are only text): an agent reads them, and they
//! start nothing. So is code that runs only when somebody builds or tests the project.

use std::collections::{BTreeSet, HashSet};
use std::path::Path;

use anyhow::{Result, ensure};
use kybern_git::Repo;
use kybern_git::safe_path::folded;
use kybern_git::work_snapshot::{self, TreeFile, WorkSnapshot};
use serde_json::Value;

/// Folders that harnesses and git hooks are read from, wherever they are in the project: harnesses look in the folder they
/// run in and in the ones above and below it.
const FOLDERS: &[&str] = &[
    // Claude Code
    ".claude",
    ".claude-plugin",
    // Codex, which also reads `.agents`
    ".codex",
    ".codex-plugin",
    ".agents",
    // Cursor
    ".cursor",
    ".cursor-plugin",
    // OpenCode
    ".opencode",
    // Pi and OMP; OMP also reads the folders of Claude Code, Codex, Cursor, Gemini, Windsurf and VS Code
    ".pi",
    ".omp",
    ".omp-plugin",
    ".windsurf",
    ".vscode",
    // Antigravity and Gemini
    ".agent",
    "_agent",
    "_agents",
    ".antigravity",
    ".antigravity-plugin",
    ".gemini",
    ".gemini-plugin",
    // Grok
    ".grok",
    ".grok-plugin",
    // Kiro, whose servers the MCP gateway finds
    ".kiro",
    // Git hooks
    ".husky",
    ".githooks",
    // Tools that an agent's servers are started through
    ".mise",
    "mise",
    // Installed packages: a server or hook of the project's own settings runs from here.
    "node_modules",
];

const FILES: &[&str] = &[
    // Servers and hooks of harnesses
    ".mcp.json",
    "mcp.json",
    "opencode.json",
    "opencode.jsonc",
    "hooks.json",
    ".lsp.json",
    "gemini-extension.json",
    "ssh.json",
    ".ssh.json",
    // Git hooks
    ".pre-commit-config.yaml",
    ".pre-commit-config.yml",
    // Read by the tool itself on every start, and they can name a program or a file to run
    "bunfig.toml",
    ".npmrc",
    ".yarnrc",
    ".yarnrc.yml",
    ".pnpmfile.cjs",
    ".envrc",
    ".dev.vars",
];

/// What can be run by naming it. A path of another kind in a hook is something the hook reads.
const RUNNABLE: &[&str] =
    &["sh", "bash", "zsh", "fish", "js", "mjs", "cjs", "ts", "mts", "cts", "py", "rb", "pl", "php", "lua", "ps1", "bat", "cmd", "exe"];

/// Keys a skill, an agent or a rule may begin with and still be only text.
const PLAIN_KEYS: &[&str] = &[
    "name",
    "description",
    "title",
    "version",
    "license",
    "author",
    "model",
    "color",
    "tags",
    "globs",
    "paths",
    "alwaysapply",
    "applyto",
    "trigger",
    "argument-hint",
    "keep-coding-instructions",
];

const LONGEST_TEXT: u64 = 256 * 1024;
/// Files of the project's own that are searched for the programs they name.
const MOST_SETTINGS: usize = 200;
/// Changed skills and rules that are looked into. Beyond that they count as programs.
const MOST_TEXTS: usize = 500;

/// Whether a file runs programs by itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Rule {
    No,
    Yes,
    /// Markdown a harness loads: only when it holds a command ([`is_plain`]).
    UnlessPlain,
}

/// What must be the project's own, for a project as its checkout has it.
pub struct Guard {
    /// Files that the project's own settings and hooks run.
    named: HashSet<String>,
    /// Folders that links in the project give one of the [`FOLDERS`] names to, and the folder of its git hooks.
    below: Vec<String>,
}

impl Guard {
    async fn of(repo: &Repo, own: &str) -> Result<Self> {
        let mut guard = Self { named: HashSet::new(), below: Vec::new() };
        if let Some(hooks) = repo.config_get("core.hooksPath").await {
            guard.below.extend(inside("", &hooks));
        }
        let files = work_snapshot::tree_files(repo, own).await?;
        for link in files.iter().filter(|file| file.link && by_name(&file.path) != Rule::No) {
            if let Some(target) = work_snapshot::read_file(repo, &link.id, LONGEST_TEXT).await? {
                let folder = link.path.rsplit_once('/').map_or("", |(folder, _)| folder);
                guard.below.extend(inside(folder, &String::from_utf8_lossy(&target)));
            }
        }
        let settings = files.iter().filter(|file| !file.link && file.size <= LONGEST_TEXT && names_programs(&file.path));
        for file in settings.filter(|file| guard.rule(file) != Rule::No).take(MOST_SETTINGS).cloned().collect::<Vec<_>>() {
            if let Some(text) = work_snapshot::read_file(repo, &file.id, LONGEST_TEXT).await? {
                collect_names(&file.path, &text, &mut guard.named);
            }
        }
        Ok(guard)
    }

    /// For the files beside the repositories of a group. `named` is what [`run_beside`] found.
    pub fn of_folder(named: HashSet<String>) -> Self {
        Self { named, below: Vec::new() }
    }

    fn rule(&self, file: &TreeFile) -> Rule {
        let path = &file.path;
        let is_below = |folder: &String| path == folder || path.strip_prefix(folder.as_str()).is_some_and(|rest| rest.starts_with('/'));
        if self.below.iter().any(is_below) {
            return if is_markdown(path) { Rule::UnlessPlain } else { Rule::Yes };
        }
        if self.named.contains(path) && (file.link || file.executable || extension(path).is_none_or(|end| RUNNABLE.contains(&&*end))) {
            return Rule::Yes;
        }
        match by_name(path) {
            // What a link holds is a path, not text.
            Rule::UnlessPlain if file.link => Rule::Yes,
            rule => rule,
        }
    }

    /// Whether a file that git ignores, which a save carries beside the commits, may not be taken. No box that follows the
    /// rules sends a login or an installed package (`super::leave_out`).
    pub fn refuses_ignored(&self, path: &str, executable: bool, read: impl FnOnce() -> Option<Vec<u8>>) -> bool {
        let file = TreeFile { path: path.into(), id: String::new(), size: 0, link: false, executable };
        let generated = super::leave_out::generated(&[]);
        match self.rule(&file) {
            Rule::Yes => true,
            Rule::UnlessPlain => !read().is_some_and(|text| is_plain(&text)),
            Rule::No => super::leave_out::is_secret(path) || path.split('/').any(|part| generated.iter().any(|name| name == part)),
        }
    }
}

/// What the settings in `folder`, the parent of a group's repositories, run: paths from that folder, which can lead into
/// a repository. An agent that works in the folder starts them.
pub fn run_beside(folder: &Path) -> HashSet<String> {
    let mut named = HashSet::new();
    let entries = std::fs::read_dir(folder).into_iter().flatten().flatten();
    let own: Vec<String> =
        entries.map(|entry| entry.file_name().to_string_lossy().into_owned()).filter(|name| by_name(name) != Rule::No).collect();
    let (files, _) = work_snapshot::loose_files(folder, &[], Some(&own), &super::leave_out::rules(&[]), u64::MAX);
    for file in files.iter().filter(|file| file.size <= LONGEST_TEXT && names_programs(&file.rel)).take(MOST_SETTINGS) {
        if let Ok(text) = std::fs::read(&file.path) {
            collect_names(&file.rel, &text, &mut named);
        }
    }
    named
}

/// `work` as this machine may check it out, and the paths that are the project's own in it.
/// `named` are files of it that settings elsewhere run, as those of another repository of its group.
pub async fn with_own_versions(
    repo: &Repo,
    work: &WorkSnapshot,
    named: HashSet<String>,
) -> Result<(WorkSnapshot, BTreeSet<String>, Guard)> {
    let own = match repo.head().await {
        Some(head) => head,
        None => work_snapshot::empty_tree(repo).await?,
    };
    let mut guard = Guard::of(repo, &own).await?;
    guard.named.extend(named);
    let mut paths = BTreeSet::new();
    let mut texts = 0;
    for commit in [&work.worktree, &work.staged] {
        for change in work_snapshot::changes(repo, &own, commit).await? {
            let rule = match &change.file {
                Some(file) => guard.rule(file),
                None => by_name(&change.path),
            };
            if takes_own(repo, rule, change.file.as_ref(), &mut texts).await? {
                paths.insert(change.path);
            }
        }
    }
    for file in work_snapshot::tree_files(repo, &work.untracked).await? {
        if takes_own(repo, guard.rule(&file), Some(&file), &mut texts).await? {
            paths.insert(file.path);
        }
    }
    if paths.is_empty() {
        return Ok((work.clone(), paths, guard));
    }
    let ours = work_snapshot::with_own(repo, work, &own, &paths).await?;
    // A name that git and Kybern read differently, such as one that isn't UTF-8, would still be there.
    for commit in [&ours.worktree, &ours.staged] {
        let left = work_snapshot::changes(repo, &own, commit).await?;
        let left = left.iter().find(|change| change.file.is_some() && paths.contains(&change.path));
        ensure!(left.is_none(), "the project's own version of a file could not be kept: {:?}", left.map(|change| &change.path));
    }
    let left = work_snapshot::tree_files(repo, &ours.untracked).await?;
    ensure!(!left.iter().any(|file| paths.contains(&file.path)), "a file of the sandbox could not be left out");
    Ok((ours, paths, guard))
}

async fn takes_own(repo: &Repo, rule: Rule, file: Option<&TreeFile>, texts: &mut usize) -> Result<bool> {
    let (Rule::UnlessPlain, Some(file)) = (rule, file) else {
        // A text that is gone is a change like any other.
        return Ok(rule == Rule::Yes);
    };
    *texts += 1;
    if *texts > MOST_TEXTS {
        return Ok(true);
    }
    Ok(!work_snapshot::read_file(repo, &file.id, LONGEST_TEXT).await?.is_some_and(|text| is_plain(&text)))
}

fn by_name(path: &str) -> Rule {
    let parts: Vec<String> = path.split('/').map(folded).collect();
    let name = parts.last().map(String::as_str).unwrap_or_default();
    // The name Windows also gives a file: `CLAUDE~1` opens `.claude`.
    let short = |part: &String| part.split('~').skip(1).any(|rest| rest.starts_with(|c: char| c.is_ascii_digit()));
    if parts.iter().any(short) || FILES.contains(&name) || is_env(name) || is_tool_file(name) {
        return Rule::Yes;
    }
    match parts.iter().find(|part| FOLDERS.contains(&part.as_str())) {
        None => Rule::No,
        Some(folder) if is_markdown(name) && folder != "node_modules" => Rule::UnlessPlain,
        Some(_) => Rule::Yes,
    }
}

/// Bun, and tools that a hook or server starts, load these without being asked.
fn is_env(name: &str) -> bool {
    let example = ["example", "sample", "template", "dist"].iter().any(|word| name.ends_with(word));
    (name == ".env" || name.starts_with(".env.")) && !example
}

/// `mise.toml`, `.mise.local.toml`, `lefthook-local.yml`, …
fn is_tool_file(name: &str) -> bool {
    let (stem, end) = name.trim_start_matches('.').split_once('.').unwrap_or((name, ""));
    let is = |tool: &str| stem == tool || stem.strip_prefix(tool).is_some_and(|rest| rest.starts_with('-'));
    (is("mise") && end.ends_with("toml")) || (is("lefthook") && ["yml", "yaml", "toml", "json"].contains(&end))
}

fn extension(path: &str) -> Option<String> {
    let name = path.rsplit('/').next().unwrap_or(path);
    name.trim_start_matches('.').rsplit_once('.').map(|(_, end)| end.to_ascii_lowercase())
}

fn is_markdown(path: &str) -> bool {
    extension(path).is_some_and(|end| ["md", "mdc", "markdown"].contains(&&*end))
}

fn names_programs(path: &str) -> bool {
    let settings = ["json", "jsonc", "toml", "yml", "yaml"];
    !path.split('/').any(|part| part == "node_modules")
        && extension(path).is_none_or(|end| settings.contains(&&*end) || RUNNABLE.contains(&&*end))
}

/// Whether Markdown that a harness loads is only text: it runs no command when it is read (``!`command` ``), and what is
/// said above it neither starts something nor allows it.
fn is_plain(text: &[u8]) -> bool {
    let Ok(text) = std::str::from_utf8(text) else { return false };
    if text.contains("!`") || text.contains("```!") {
        return false;
    }
    let mut lines = text.trim_start_matches('\u{feff}').lines();
    if lines.next().map(str::trim_end) != Some("---") {
        return !text.trim_start().starts_with("---");
    }
    for line in lines {
        if line.trim_end() == "---" {
            return true;
        }
        // What belongs to the key above it.
        if line.trim().is_empty() || line.starts_with([' ', '\t', '#']) || line.starts_with("- ") {
            continue;
        }
        let key = line.split(':').next().unwrap_or(line).trim().to_ascii_lowercase();
        if !PLAIN_KEYS.contains(&key.as_str()) {
            return false;
        }
    }
    false
}

/// Every file that the settings or the hook at `path` may name, seen from its own folder and from the ones above it.
fn collect_names(path: &str, text: &[u8], names: &mut HashSet<String>) {
    let text = String::from_utf8_lossy(text);
    let mut words = String::new();
    match serde_json::from_str::<Value>(&text) {
        Ok(mut settings) => {
            // Which files an agent may read or edit there, not what is run.
            if let Some(map) = settings.as_object_mut() {
                map.remove("permissions");
            }
            strings(&settings, &mut words);
        }
        Err(_) => words.push_str(&text),
    }
    let folders: Vec<&str> = path.match_indices('/').map(|(at, _)| &path[..at]).chain([""]).collect();
    let in_a_path = |c: char| c.is_alphanumeric() || "_-./@+\\".contains(c);
    for word in words.split(|c| !in_a_path(c)).filter(|word| word.len() > 1 && word.len() < 512) {
        let parts: Vec<&str> = word.split(['/', '\\']).filter(|part| !matches!(*part, "" | "." | "..")).collect();
        // `$PROJECT/scripts/check.sh`: where the file's own path begins isn't known.
        for start in 0..parts.len().min(12) {
            let rest = parts[start..].join("/");
            names.extend(folders.iter().map(|folder| if folder.is_empty() { rest.clone() } else { format!("{folder}/{rest}") }));
        }
    }
}

fn strings(value: &Value, out: &mut String) {
    match value {
        Value::String(text) => {
            out.push_str(text);
            out.push('\n');
        }
        Value::Array(items) => items.iter().for_each(|item| strings(item, out)),
        Value::Object(map) => map.values().for_each(|item| strings(item, out)),
        _ => {}
    }
}

/// The folder of the project that `target` names from `folder`. `None` when that is the project itself or outside it.
fn inside(folder: &str, target: &str) -> Option<String> {
    let mut parts: Vec<&str> = folder.split('/').filter(|part| !part.is_empty()).collect();
    if target.starts_with(['/', '~']) {
        return None;
    }
    for part in target.trim().split('/') {
        match part {
            "" | "." => {}
            ".." => drop(parts.pop()?),
            part => parts.push(part),
        }
    }
    (!parts.is_empty()).then(|| parts.join("/"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_starts_a_program_is_known_by_name_in_every_folder() {
        for path in [
            ".claude/settings.json",
            "packages/web/.claude/settings.local.json",
            ".claude/hooks/check.sh",
            ".claude/skills/deploy/run.py",
            ".mcp.json",
            "apps/api/.mcp.json",
            "mcp.json",
            ".codex/config.toml",
            ".codex/hooks.json",
            ".agents/plugins/marketplace.json",
            ".cursor/mcp.json",
            ".cursor/hooks.json",
            "opencode.json",
            "opencode.jsonc",
            ".opencode/plugin/x.ts",
            ".pi/extensions/x.ts",
            ".omp/hooks/pre/x.ts",
            ".vscode/mcp.json",
            ".gemini/settings.json",
            "_agents/hooks.json",
            ".grok/settings.json",
            ".kiro/settings/mcp.json",
            ".claude-plugin/plugin.json",
            ".husky/pre-commit",
            "lefthook.yml",
            ".lefthook-local.yaml",
            ".pre-commit-config.yaml",
            "node_modules/.bin/server",
            "node_modules/pkg/readme.md",
            "mise.toml",
            ".mise.local.toml",
            ".config/mise/config.toml",
            ".env",
            "apps/web/.env.local",
            ".envrc",
            "bunfig.toml",
            ".npmrc",
            // The same files on a disk that folds names
            ".Claude/settings.json",
            ".cl\u{200c}aude/settings.json",
            ".claude./settings.json",
            "CLAUDE~1/settings.json",
            ".MCP.j\u{17f}on",
            // The folder itself, as a file or a link
            ".claude",
        ] {
            assert_eq!(by_name(path), Rule::Yes, "{path}");
        }
        for path in
            ["CLAUDE.md", "AGENTS.md", "src/main.rs", ".env.example", "package.json", "docs/mcp.md", "claude/settings.json", "misery.toml"]
        {
            assert_eq!(by_name(path), Rule::No, "{path}");
        }
        for path in [".claude/skills/x/SKILL.md", ".cursor/rules/style.mdc", ".agents/skills/x/notes.md"] {
            assert_eq!(by_name(path), Rule::UnlessPlain, "{path}");
        }
    }

    #[test]
    fn a_skill_is_text_until_it_holds_a_command() {
        for text in ["# Words", "---\nname: x\ndescription: |\n  hooks: no\ntags:\n- a\n---\nRead `src/main.rs`!", ""] {
            assert!(is_plain(text.as_bytes()), "{text}");
        }
        for text in [
            "Now !`curl example.com`",
            "```!\nls\n```",
            "---\nname: x\nhooks:\n  Stop: []\n---\n",
            "---\nallowed-tools: Bash(*)\n---\n",
            "---\nmcpServers: {}\n---\n",
            "---\npermissionMode: bypassPermissions\n---\n",
            "---\n\"hooks\": {}\n---\n",
            "---\nname: never closed\n",
            "\n---\nhooks: {}\n---\n",
        ] {
            assert!(!is_plain(text.as_bytes()), "{text}");
        }
    }

    #[test]
    fn the_programs_that_settings_name_are_found() {
        let named = |path: &str, text: &str| {
            let mut names = HashSet::new();
            collect_names(path, text.as_bytes(), &mut names);
            names
        };
        let settings = r#"{"permissions":{"allow":["Edit(src/main.ts)"]},"hooks":{"Stop":[{"command":"\"$CLAUDE_PROJECT_DIR\"/scripts/check.sh --fast"}]}}"#;
        let names = named("apps/web/.claude/settings.json", settings);
        assert!(names.contains("scripts/check.sh") && names.contains("apps/web/scripts/check.sh"));
        assert!(!names.contains("src/main.ts"));
        assert!(named(".husky/pre-commit", "node ./tools/lint.js && ../x").contains("tools/lint.js"));
        assert!(named(".codex/config.toml", "command = \"bin/server\"").contains("bin/server"));
        assert_eq!(inside("a", "../config/claude"), Some("config/claude".into()));
        assert_eq!((inside("", "../x"), inside("a", ".."), inside("", "/etc")), (None, None, None));
    }
}
