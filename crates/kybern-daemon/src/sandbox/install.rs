//! What the home machine does in a box with commands of the service, when no box daemon runs there: put the daemon's
//! program in place, and before a prepared box goes to sleep, clean it and look for what it must not hold.
//!
//! What a command prints comes from the box. Nothing here runs any of it.

use std::time::Duration;

use anyhow::{Context, Result, bail};
use kybern_protocol::SandboxSystem;
use uuid::Uuid;

use super::service::{BoxCommand, CommandOutput};

/// Where releases are, and with them the daemon for every box.
const RELEASES: &str = "https://github.com/Tresnanda/kybern/releases/download";
const TARGETS: [&str; 2] = ["x86_64-unknown-linux-musl", "aarch64-unknown-linux-musl"];
/// Every Mac in the cloud has Apple's own processor.
const MAC: &str = "aarch64-apple-darwin";

/// The box daemon to install: an address and what must arrive from it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DaemonSource {
    base: String,
    /// SHA-256 of the archive for each of [`TARGETS`]; empty when there is none.
    sums: [String; 2],
    /// The same for [`MAC`].
    mac: String,
}

impl DaemonSource {
    /// What marks a box of this system that has this daemon.
    pub fn mark(&self, system: SandboxSystem) -> String {
        if !system.holds_threads() {
            return format!("{} {}", env!("CARGO_PKG_VERSION"), self.mac);
        }
        format!("{} {}", env!("CARGO_PKG_VERSION"), self.sums.join(" "))
    }

    /// The daemon of this machine's own version. `base` is another folder with the same archives, for a build that isn't
    /// released.
    pub async fn find(base: Option<&str>) -> Result<Self> {
        let base = base.map_or_else(|| format!("{RELEASES}/v{}", env!("CARGO_PKG_VERSION")), |base| base.trim_end_matches('/').to_string());
        let linux = futures::future::try_join_all(TARGETS.map(|target| published(&base, target)));
        let (sums, mac) = futures::future::try_join(linux, published(&base, MAC)).await?;
        let sums: [String; 2] = sums.try_into().unwrap_or_default();
        if sums.iter().all(String::is_empty) && mac.is_empty() {
            bail!("there is no Kybern {} to install in a sandbox", env!("CARGO_PKG_VERSION"));
        }
        Ok(Self { base, sums, mac })
    }
}

fn archive(target: &str) -> String {
    format!("kybern-{target}.tar.xz")
}

/// The published checksum, asked for by this machine: the box can't choose what it is checked against.
async fn published(base: &str, target: &str) -> Result<String> {
    let name = format!("{}.sha256", archive(target));
    let text = match base.strip_prefix("file://") {
        Some(folder) => std::fs::read_to_string(std::path::Path::new(folder).join(name)).unwrap_or_default(),
        None => {
            let client = reqwest::Client::builder().timeout(Duration::from_secs(30)).user_agent("kybern").build()?;
            let answer = client.get(format!("{base}/{name}")).send().await.context("ask for the box daemon's checksum")?;
            if answer.status() == reqwest::StatusCode::NOT_FOUND {
                return Ok(String::new());
            }
            answer.error_for_status()?.text().await?
        }
    };
    let sum = text.split_whitespace().next().unwrap_or_default().to_ascii_lowercase();
    let valid = sum.is_empty() || (sum.len() == 64 && sum.bytes().all(|byte| byte.is_ascii_hexdigit()));
    if valid { Ok(sum) } else { bail!("the box daemon's checksum can't be read") }
}

/// Download the daemon in the box, check it and put it where [`super::box_mode::program`] says. Quick when it is there.
const INSTALL: &str = r#"
set -eu
dir="$1/.kybern/bin"; base="$2"; mark="$3"
if [ -x "$dir/kybernd" ] && [ "$(cat "$dir/version" 2>/dev/null || true)" = "$mark" ]; then exit 0; fi
case "$(uname -s) $(uname -m)" in
  "Darwin arm64") target=aarch64-apple-darwin; sum="$6" ;;
  Darwin*) echo "Kybern has no daemon for this Mac" >&2; exit 3 ;;
  *) case "$(uname -m)" in
  x86_64|amd64) target=x86_64-unknown-linux-musl; sum="$4" ;;
  aarch64|arm64) target=aarch64-unknown-linux-musl; sum="$5" ;;
  *) echo "Kybern has no daemon for $(uname -m) processors" >&2; exit 3 ;;
  esac ;;
esac
[ -n "$sum" ] || { echo "Kybern has no daemon for $target" >&2; exit 3; }
mkdir -p "$dir"
stage="$(mktemp -d "$1/.kybern/new.XXXXXX")"
trap 'rm -rf "$stage"' EXIT
if command -v curl >/dev/null 2>&1; then curl --connect-timeout 15 --max-time 480 --retry 2 -fsSL "$base/kybern-$target.tar.xz" -o "$stage/archive"
elif command -v wget >/dev/null 2>&1; then wget -q -T 60 -O "$stage/archive" "$base/kybern-$target.tar.xz"
else echo "the sandbox has neither curl nor wget" >&2; exit 5; fi
if command -v sha256sum >/dev/null 2>&1; then found="$(sha256sum "$stage/archive" | cut -d ' ' -f 1)"
else found="$(shasum -a 256 "$stage/archive" | cut -d ' ' -f 1)"; fi
[ "$found" = "$sum" ] || { echo "the downloaded daemon doesn't match its published checksum" >&2; exit 4; }
mkdir "$stage/out"
tar -xf "$stage/archive" -C "$stage/out"
program="$(find "$stage/out" -type f -name kybernd | head -n 1)"
[ -n "$program" ] || { echo "the archive has no daemon" >&2; exit 4; }
chmod 755 "$program"
mv -f "$program" "$dir/kybernd"
# The command-line tool beside it: Antigravity reaches Kybern's tools through `kybern mcp-bridge`.
cli="$(find "$stage/out" -type f -name kybern | head -n 1)"
if [ -n "$cli" ]; then chmod 755 "$cli"; mv -f "$cli" "$dir/kybern"; fi
printf '%s' "$mark" > "$dir/version"
"#;

pub fn install_command(work_dir: &str, source: &DaemonSource, system: SandboxSystem) -> BoxCommand {
    let args = [work_dir, &source.base, &source.mark(system), &source.sums[0], &source.sums[1], &source.mac];
    script(INSTALL, args, Duration::from_secs(590))
}

/// End the daemon of a prepared box and remove its data: its identity, its token, and what it wrote about the setup.
/// Then remove the env files the setup made, except one that is the same as a file in the repository.
const CLEAN: &str = r#"
set -u
work="$1"; id="$2"
# The programs of this box's daemon, by its arguments. Read from /proc: not every box has `pgrep`.
daemons() {
  for entry in /proc/[0-9]*; do
    case "$(tr '\0' ' ' < "$entry/cmdline" 2>/dev/null)" in *"--box-id $id "*) printf '%s\n' "${entry##*/}" ;; esac
  done
}
for signal in TERM KILL; do
  for one in $(daemons); do kill -s "$signal" "$one" 2>/dev/null; done
  for _ in 1 2 3 4 5 6 7 8 9 10; do [ -z "$(daemons)" ] && break 2; sleep 0.5; done
done
for entry in "$work"/.kybern/* "$work"/.kybern/.[!.]*; do
  case "${entry##*/}" in bin|skills.json|'*'|'.[!.]*') ;; *) rm -rf "$entry" ;; esac
done
rm -f "$HOME/.bash_history" "$HOME/.zsh_history" "$HOME/.python_history" "$HOME/.node_repl_history"
shift 2
for project in "$@"; do
  cd "$work/$project" 2>/dev/null || continue
  if ! [ -e .git ]; then
    # The folder around the repositories of a group.
    for file in .env* *.env .dev.vars; do
      case "$file" in *.example|*.sample|*.template|*.dist|*.defaults) ;; *) rm -f -- "$file" 2>/dev/null ;; esac
    done
    continue
  fi
  git ls-files -z -o -- ':(glob)**/.env*' ':(glob)**/*.env' ':(glob)**/.dev.vars' 2>/dev/null | while IFS= read -r -d '' file; do
    case "$file" in node_modules/*|*/node_modules/*|vendor/*|*/vendor/*|.venv/*|*/.venv/*) continue ;; esac
    blob="$(git hash-object --no-filters -- "$file" 2>/dev/null)" || blob=none
    git ls-tree -r HEAD | cut -d ' ' -f 3 | cut -f 1 | grep -qx "$blob" || rm -f -- "$file"
  done
done
exit 0
"#;

/// `projects` are the folders with the project's repositories, below `work_dir`.
pub fn clean_command(work_dir: &str, id: Uuid, projects: &[String]) -> BoxCommand {
    let id = id.to_string();
    let args: Vec<&str> = [work_dir, &id].into_iter().chain(projects.iter().map(String::as_str)).collect();
    with_shell("bash", CLEAN, &args, Duration::from_secs(300))
}

/// Name everything in a box that a prepared one must not hold, one finding in each line. It ends with `checked`, so an
/// answer that was cut short is not a clean one.
const CHECK: &str = r#"
set -u
work="$1"; id="$2"
found() { printf '%s\n' "$1"; }
# The programs of this box's daemon, by its arguments. Read from /proc: not every box has `pgrep`.
daemons() {
  for entry in /proc/[0-9]*; do
    case "$(tr '\0' ' ' < "$entry/cmdline" 2>/dev/null)" in *"--box-id $id "*) printf '%s\n' "${entry##*/}" ;; esac
  done
}
# An extra header, a password in an address, or a helper that could print one. Helpers that look a login up are fine: where
# they look is checked below.
login_in_git() {
  git config "$@" --get-regexp '.*' 2>/dev/null | grep -viE '^credential\..*helper( *|.* (store|cache.*|.*gh auth git-credential))$' |
    grep -qiE '^credential\..*helper |\.extraheader |https?://[^/ ]*@'
}
for entry in "$work"/.kybern/* "$work"/.kybern/.[!.]*; do
  [ -e "$entry" ] || [ -L "$entry" ] || continue
  case "${entry##*/}" in bin|skills.json) ;; *) found "identity ${entry##*/}" ;; esac
done
[ -r /proc/self/cmdline ] || { echo "the running programs can't be listed" >&2; exit 1; }
[ -z "$(daemons)" ] || found "running daemon"
for home in "$HOME" "$work"; do
  [ -d "$home" ] && [ -r "$home" ] || continue
  for file in .claude/.credentials.json .codex/auth.json .config/gh/hosts.yml .git-credentials .config/git/credentials .netrc \
    .aws/credentials .config/gcloud/credentials.db .config/gcloud/application_default_credentials.json .azure/accessTokens.json \
    .kube/config .local/share/opencode/auth.json .local/share/cursor-agent/auth.json .config/cursor/auth.json .cursor/auth.json .cursor/sdk/auth.json .grok/auth.json \
    .pi/agent/auth.json .omp/agent/auth.json .config/op/config .gemini/antigravity-cli/antigravity-oauth-token \
    .gemini/antigravity-cli/antigravity-oauth-token-unified .gemini/antigravity-cli/oauth_creds.json .vault-token .pypirc .pgpass; do
    [ -s "$home/$file" ] && found "login $file"
  done
  for file in "$home"/.ssh/id_*; do
    case "$file" in *.pub|*'id_*') ;; *) found "login .ssh/${file##*/}" ;; esac
  done
  grep -qsiE '"(oauthAccount|primaryApiKey|customApiKeyResponses)"' "$home/.claude.json" && found "login .claude.json"
  grep -qsiE '_(authToken|auth|password) *=' "$home/.npmrc" && found "login .npmrc"
  grep -qsE '"auth" *: *"[^"]' "$home/.docker/config.json" && found "login .docker/config.json"
  for file in .gitconfig .config/git/config; do
    [ -f "$home/$file" ] && login_in_git --file "$home/$file" && found "login $file"
  done
  grep -qsE '(ANTHROPIC_API_KEY|CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_AUTH_TOKEN|OPENAI_API_KEY|CURSOR_API_KEY|XAI_API_KEY|GH_TOKEN|GITHUB_TOKEN)=.' \
    "$home/.profile" "$home/.bashrc" "$home/.bash_profile" "$home/.zshrc" "$home/.zshenv" "$home/.pam_environment" "$home/.env" && found "login shell profile"
done
shift 2
for name in "$@"; do
  project="$work/$name"
  [ -d "$project" ] || continue
  cd "$project" || { echo "the project can't be read" >&2; exit 1; }
  if ! [ -e "$project/.git" ]; then
    for file in .env* *.env .dev.vars; do
      case "$file" in *.example|*.sample|*.template|*.dist|*.defaults) continue ;; esac
      if [ -f "$file" ] || [ -L "$file" ]; then found "env ${file}"; fi
    done
    continue
  fi
  login_in_git --local && found "login git config"
  git ls-files -z -o -- ':(glob)**/.env*' ':(glob)**/*.env' ':(glob)**/.dev.vars' | while IFS= read -r -d '' file; do
    case "$file" in
      node_modules/*|*/node_modules/*|vendor/*|*/vendor/*|.venv/*|*/.venv/*|*.example|*.sample|*.template|*.dist|*.defaults) continue ;;
    esac
    [ -f "$file" ] || [ -L "$file" ] || continue
    blob="$(git hash-object --no-filters -- "$file" 2>/dev/null)" || blob=none
    git ls-tree -r HEAD | cut -d ' ' -f 3 | cut -f 1 | grep -qx "$blob" || found "env ${file}"
  done
done
echo checked
"#;

pub fn check_command(work_dir: &str, id: Uuid, projects: &[String]) -> BoxCommand {
    let id = id.to_string();
    let args: Vec<&str> = [work_dir, &id].into_iter().chain(projects.iter().map(String::as_str)).collect();
    with_shell("bash", CHECK, &args, Duration::from_secs(300))
}

/// Why the box can't become a prepared one, from what [`check_command`] printed.
pub fn check_result(output: &CommandOutput) -> Result<(), String> {
    let text = String::from_utf8_lossy(&output.stdout);
    let mut findings: Vec<&str> = text.lines().map(str::trim).filter(|line| !line.is_empty()).collect();
    if output.status != 0 || output.cut || findings.pop() != Some("checked") {
        return Err(format!("the check before sleeping didn't finish (exit {}): {}", output.status, tail(&output.stderr)));
    }
    if findings.is_empty() {
        return Ok(());
    }
    let more = findings.len().saturating_sub(10);
    let shown: Vec<String> = findings.iter().take(10).map(|line| line.chars().filter(|c| !c.is_control()).take(200).collect()).collect();
    let more = if more > 0 { format!(", and {more} more") } else { String::new() };
    Err(format!("it holds what only a thread's own sandbox may have: {}{more}", shown.join(", ")))
}

/// The end of what a command printed about its failure.
pub fn tail(bytes: &[u8]) -> String {
    String::from_utf8_lossy(&bytes[bytes.len().saturating_sub(2000)..]).trim().to_string()
}

fn script<const N: usize>(text: &str, args: [&str; N], timeout: Duration) -> BoxCommand {
    with_shell("sh", text, &args, timeout)
}

fn with_shell(shell: &str, text: &str, args: &[&str], timeout: Duration) -> BoxCommand {
    let mut command = BoxCommand::new([shell, "-c", text, "kybern"].into_iter().chain(args.iter().copied()));
    command.timeout = Some(timeout);
    command
}

#[cfg(all(test, target_os = "linux"))]
#[path = "install_tests.rs"]
mod tests;
