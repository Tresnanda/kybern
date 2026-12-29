//! What a save never carries: logins and env files by name, installed packages and build output by folder, and the
//! logins an agent's conversation shows, as when it printed the address of a remote.

use std::io::{BufRead, BufReader, Read, Write};
use std::path::Path;

use kybern_git::work_snapshot::Rules;
use kybern_protocol::DEFAULT_BUILD_OUTPUT_FOLDERS;

/// Folders of packages, caches and generated files besides [`DEFAULT_BUILD_OUTPUT_FOLDERS`]. Like those, they only
/// count when git ignores them.
const MORE_GENERATED: &[&str] = &[
    "venv",
    "env",
    "vendor",
    "Pods",
    "out",
    "coverage",
    ".cache",
    ".terraform",
    ".direnv",
    ".pnpm-store",
    ".yarn",
    ".expo",
    ".kotlin",
    ".dart_tool",
    ".output",
    ".vercel",
    ".eggs",
    "bower_components",
];

/// Source code is work, whatever it is about: `secrets.rs` and `credentials.ts` hold no login.
const SOURCE: &[&str] = &[
    "rs", "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "go", "java", "kt", "swift", "rb", "php", "c", "cc", "cpp", "h", "hpp", "cs", "ex",
    "exs", "scala", "dart", "lua", "vue", "svelte", "css", "scss", "html", "md", "mdx", "sql", "tf", "proto", "graphql", "snap",
];

/// Whether the file at `path` (relative to the project) may hold a login, a key or environment values.
pub fn is_secret(path: &str) -> bool {
    let parts: Vec<&str> = path.split('/').collect();
    if crate::files::refusal(&parts).is_some() {
        return true;
    }
    let name = parts.last().map(|name| name.to_ascii_lowercase()).unwrap_or_default();
    if matches!(
        name.as_str(),
        "auth.json" | ".credentials.json" | ".claude.json" | ".dev.vars" | ".dockercfg" | ".vault-token" | "kubeconfig" | ".gitconfig"
    ) || name.starts_with(".git-credentials")
        || parts.windows(2).any(|pair| matches!(pair, [".config", "gh" | "git"] | ["gh", "hosts.yml" | "config.yml"]))
        || (name == "config.json" && parts.contains(&".docker"))
        || parts.iter().any(|part| matches!(*part, ".kube" | ".gcloud" | ".azure"))
    {
        return true;
    }
    let source = name.rsplit_once('.').is_some_and(|(_, extension)| SOURCE.contains(&extension));
    !source && crate::network::skill_sync::looks_secret(&parts)
}

/// The folder names whose ignored contents stay behind: the project's own list, the default one and the usual rest.
pub fn generated(project: &[String]) -> Vec<String> {
    project.iter().cloned().chain(DEFAULT_BUILD_OUTPUT_FOLDERS.iter().chain(MORE_GENERATED).map(|name| name.to_string())).collect()
}

pub fn rules(generated: &[String]) -> Rules<'_> {
    Rules { secret: &is_secret, generated }
}

/// What the tokens GitHub hands out begin with.
const TOKENS: [&[u8]; 6] = [b"ghp_", b"gho_", b"ghu_", b"ghs_", b"ghr_", b"github_pat_"];
const HIDDEN: &[u8] = b"***";

/// Hide GitHub tokens and the logins in web addresses. `None` when there are none. What it writes is as valid as JSON
/// as the text was.
pub fn hide_logins(text: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    let mut copied = 0;
    let mut at = 0;
    while at < text.len() {
        let found = token(text, at).or_else(|| address_login(text, at));
        let Some((start, end)) = found else {
            at += 1;
            continue;
        };
        out.extend_from_slice(&text[copied..start]);
        out.extend_from_slice(HIDDEN);
        (copied, at) = (end, end);
    }
    (copied > 0).then(|| {
        out.extend_from_slice(&text[copied..]);
        out
    })
}

fn token(text: &[u8], at: usize) -> Option<(usize, usize)> {
    if text[at] != b'g' || !TOKENS.iter().any(|prefix| text[at..].starts_with(prefix)) {
        return None;
    }
    let length = text[at..].iter().take_while(|byte| byte.is_ascii_alphanumeric() || b"_-.".contains(byte)).count();
    (length >= 20).then_some((at, at + length))
}

/// The login of an address that starts with the `://` at `at`: all of it on the web, the password elsewhere
/// (`ssh://git@…` holds none).
fn address_login(text: &[u8], at: usize) -> Option<(usize, usize)> {
    if !text[at..].starts_with(b"://") {
        return None;
    }
    let start = at + 3;
    let host = text[start..].iter().take(1000).take_while(|byte| byte.is_ascii_graphic() && !b"/\\\"'<>`".contains(byte)).count();
    let login = text[start..start + host].iter().rposition(|byte| *byte == b'@')?;
    let web = text[..at].ends_with(b"http") || text[..at].ends_with(b"https");
    let from = if web { 0 } else { text[start..start + login].iter().position(|byte| *byte == b':')? + 1 };
    let shown = &text[start + from..start + login];
    (!shown.is_empty() && shown != HIDDEN).then_some((start + from, start + login))
}

/// Write the first `size` bytes of `from` to `to` with [`hide_logins`]. `None`, and no file, when it holds none.
pub fn hide_logins_in(from: &Path, size: u64, to: &Path) -> std::io::Result<Option<u64>> {
    let lines = || std::fs::File::open(from).map(|file| BufReader::new(file.take(size)));
    let mut line = Vec::new();
    let mut reader = lines()?;
    loop {
        line.clear();
        if reader.read_until(b'\n', &mut line)? == 0 {
            return Ok(None);
        }
        if hide_logins(&line).is_some() {
            break;
        }
    }
    let (mut reader, mut out) = (lines()?, std::io::BufWriter::new(std::fs::File::create(to)?));
    let mut written = 0;
    loop {
        line.clear();
        if reader.read_until(b'\n', &mut line)? == 0 {
            break;
        }
        let shown = hide_logins(&line);
        let shown = shown.as_deref().unwrap_or(&line);
        out.write_all(shown)?;
        written += shown.len() as u64;
    }
    out.flush()?;
    Ok(Some(written))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn logins_in_a_conversation_are_hidden_and_the_rest_stays() {
        let token = format!("ghs_{}", "a1".repeat(18));
        for (text, shown) in [
            (format!(r#"{{"url":"https://x-access-token:{token}@github.com/o/r.git"}}"#), r#"{"url":"https://***@github.com/o/r.git"}"#),
            (format!(r#"{{"out":"origin\thttps://{token}@github.com/o/r\nok"}}"#), r#"{"out":"origin\thttps://***@github.com/o/r\nok"}"#),
            (format!("GH_TOKEN={token} gh pr list"), "GH_TOKEN=*** gh pr list"),
            ("postgres://app:hunter2@db/app".into(), "postgres://app:***@db/app"),
        ] {
            let hidden = hide_logins(text.as_bytes()).unwrap();
            assert_eq!(String::from_utf8(hidden.clone()).unwrap(), shown);
            assert_eq!(hide_logins(&hidden), None);
        }
        for text in ["ssh://git@github.com/o/r", "https://github.com/o/r?x=a@b", "ghp_x", "git@github.com:o/r.git", "a://"] {
            assert_eq!(hide_logins(text.as_bytes()), None, "{text}");
        }
    }

    #[test]
    fn logins_and_env_files_are_secret_and_code_about_them_is_not() {
        for secret in [
            ".env",
            "apps/web/.env.production",
            "prod.env",
            ".envrc",
            ".dev.vars",
            ".npmrc",
            ".netrc",
            ".ssh/config",
            ".aws/credentials",
            "certs/server.pem",
            "id_ed25519",
            "credentials.json",
            "service/.credentials.json",
            ".codex/auth.json",
            ".docker/config.json",
            "secrets.yaml",
            "secrets/token",
            ".gitconfig",
            ".git-credentials",
            "home/.config/gh/hosts.yml",
            "home/.config/git/config",
            "gh/hosts.yml",
            ".git/config",
        ] {
            assert!(is_secret(secret), "{secret}");
        }
        for work in [
            ".env.example",
            "src/secrets.rs",
            "app/secret_store.ts",
            "docs/secrets.md",
            "config.json",
            "src/auth.ts",
            "token.go",
            "a.key.ts",
        ] {
            assert!(!is_secret(work), "{work}");
        }
    }
}
