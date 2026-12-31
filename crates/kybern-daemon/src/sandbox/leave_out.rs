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
        "auth.json"
            | ".credentials.json"
            | ".claude.json"
            | ".dev.vars"
            | ".dockercfg"
            | ".vault-token"
            | "kubeconfig"
            | ".gitconfig"
            | "oauth_creds.json"
    ) || name.starts_with(".git-credentials")
        // Antigravity's Google login where no keyring is, under every name it had
        || name.starts_with(kybern_drivers::antigravity::google_login::FILE_PREFIX)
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

/// For what comes home from a box: also a large folder that an agent made there.
pub fn rules(generated: &[String]) -> Rules<'_> {
    Rules { secret: &is_secret, generated, large_folders: true }
}

/// For what goes from the user's checkout to a box.
pub fn going_out(generated: &[String]) -> Rules<'_> {
    Rules { large_folders: false, ..rules(generated) }
}

/// What the tokens GitHub hands out begin with, then Google's: one that works for an hour, and one that renews it.
const TOKENS: [&[u8]; 8] = [b"ghp_", b"gho_", b"ghu_", b"ghs_", b"ghr_", b"github_pat_", b"ya29.", b"1//0"];
const HIDDEN: &[u8] = b"***";

/// Hide GitHub's and Google's tokens and the logins in web addresses. `None` when there are none. What it writes is as valid as JSON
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
    if !matches!(text[at], b'g' | b'y' | b'1') {
        return None;
    }
    let start = TOKENS.iter().find(|prefix| text[at..].starts_with(prefix))?.len();
    let length = start + text[at + start..].iter().take_while(|byte| byte.is_ascii_alphanumeric() || b"_-.".contains(byte)).count();
    (length >= 20).then_some((at, at + length))
}

/// `text` with `instead` where a token of Google was. `None` when there is none.
pub fn hide_google_tokens(text: &str, instead: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let (mut out, mut copied, mut at) = (String::new(), 0, 0);
    while at < bytes.len() {
        match token(bytes, at).filter(|_| bytes[at] != b'g') {
            // Its ends are ASCII, so they are ends of characters too.
            Some((start, end)) => {
                out.push_str(&text[copied..start]);
                out.push_str(instead);
                (copied, at) = (end, end);
            }
            None => at += 1,
        }
    }
    (copied > 0).then(|| out + &text[copied..])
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

/// The spans [`hide_logins`] would hide in `text`.
fn login_spans(text: &[u8]) -> Vec<(usize, usize)> {
    let mut spans = Vec::new();
    let mut at = 0;
    while at < text.len() {
        match token(text, at).or_else(|| address_login(text, at)) {
            Some((start, end)) => {
                spans.push((start, end));
                at = end;
            }
            None => at += 1,
        }
    }
    spans
}

/// How far back a login can start and still reach into the next piece of a file.
const LOGIN_REACH: usize = 4096;

/// Like [`hide_logins_in`] for a file that isn't text, as a database: each byte of a login becomes `*`, so nothing
/// moves and the file still opens. `None`, and no file, when it holds none.
pub fn mask_logins_in(from: &Path, size: u64, to: &Path) -> std::io::Result<Option<u64>> {
    let mut reader = std::fs::File::open(from)?.take(size);
    let mut out: Option<std::io::BufWriter<std::fs::File>> = None;
    // What was read and not yet written: a login can run past the end of a piece.
    let mut held: Vec<u8> = Vec::new();
    let mut written = 0u64;
    let mut piece = vec![0; 1024 * 1024];
    loop {
        let read = reader.read(&mut piece)?;
        let last = read == 0;
        held.extend_from_slice(&piece[..read]);
        let mut cut = held.len();
        for (start, end) in login_spans(&held) {
            if !last && end + LOGIN_REACH > held.len() {
                cut = cut.min(start);
                break;
            }
            held[start..end].fill(b'*');
            if out.is_none() {
                out = Some(std::io::BufWriter::new(std::fs::File::create(to)?));
                // What came before had none.
                let mut before = std::fs::File::open(from)?.take(written);
                std::io::copy(&mut before, out.as_mut().expect("just made"))?;
            }
        }
        if !last {
            cut = cut.min(held.len().saturating_sub(LOGIN_REACH));
        }
        if let Some(out) = out.as_mut() {
            out.write_all(&held[..cut])?;
        }
        written += cut as u64;
        held.drain(..cut);
        if last {
            break;
        }
    }
    match out {
        Some(mut out) => {
            out.flush()?;
            Ok(Some(written))
        }
        None => Ok(None),
    }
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
            (r#"{"refresh_token":"1//0gMaDe-Up_MaDe-Up-1234","n":1//0}"#.into(), r#"{"refresh_token":"***","n":1//0}"#),
            ("Bearer ya29.a0MaDe-Up_MaDe-Up".into(), "Bearer ***"),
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
    fn logins_in_a_database_are_masked_where_they_are() {
        let dir = crate::network::testutil::TempDir::new("mask-logins");
        let token = format!("ghp_{}", "b2".repeat(18));
        // What follows a token ends it: the bytes around are made up and could carry it on.
        let planted = format!("{token} ");
        // One login at the start, one across the edge of a piece, and the rest of the bytes as they were.
        let mut bytes: Vec<u8> = (0..3 * 1024 * 1024).map(|n| (n % 251) as u8).collect();
        for at in [10, 1024 * 1024 - 7] {
            bytes[at..at + planted.len()].copy_from_slice(planted.as_bytes());
        }
        let (from, to) = (dir.path().join("a.db"), dir.path().join("b.db"));
        std::fs::write(&from, &bytes).unwrap();
        assert_eq!(mask_logins_in(&from, bytes.len() as u64, &to).unwrap(), Some(bytes.len() as u64));
        let masked = std::fs::read(&to).unwrap();
        assert_eq!(masked.len(), bytes.len());
        assert!(!masked.windows(4).any(|window| window == b"ghp_"));
        let changed = masked.iter().zip(&bytes).filter(|(a, b)| a != b).count();
        assert_eq!(changed, 2 * token.len());
        std::fs::write(&from, b"no login here").unwrap();
        assert_eq!(mask_logins_in(&from, 13, &dir.path().join("c.db")).unwrap(), None);
        assert!(!dir.path().join("c.db").exists());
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
            ".gemini/antigravity-cli/antigravity-oauth-token",
            ".gemini/antigravity-cli/antigravity-oauth-token-unified",
            ".gemini/antigravity-cli/antigravity-oauth-token-unified.17.tmp",
            ".gemini/antigravity-cli/oauth_creds.json",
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
