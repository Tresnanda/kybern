//! A Google sign-in for Antigravity made for sandboxes: `agy login --no-browser`, run for the user in a home of its own.
//!
//! It belongs to nobody's normal login. [`run`] shows the page to open, passes on the pasted code and, when Google has
//! several plans for the account, the plan the person chose, and returns what `agy` saved.
//!
//! What `agy` does, seen with the real 1.6.7 against a stand-in for Google:
//!
//! * `login` came with 1.5.28 ([`MIN_VERSION`]). It reads plain lines, so no terminal is needed.
//! * It takes the code or the whole address of the page it ended on. A code that Google refuses ends it, and the page
//!   with it: [`run`] starts it again for a new page.
//! * After the code it always asks for a plan ("Select a plan for …"), also when there is one. One is taken here; which
//!   of several pays is the person's choice.
//! * With [`FILE_STORAGE_ENV`](super::account::FILE_STORAGE_ENV) the login is in [`UNIFIED_FILE`], and the empty
//!   [`UNIFIED_MARK`] beside it has to be there too, or `agy` says that nobody is signed in. It never asks the keyring
//!   then. Everything it needs later is in that one file, the plan included.
//! * A process whose access token ended gets a new one and saves it there. When the answer has a new refresh token, that
//!   is saved as well ([`GoogleLogin::renewed_as`]). `agy login --status` renews without saving, so nothing here runs it.
//!
//! Nothing here logs, and no error carries a page, a code or a token.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use kybern_protocol::process::NoWindow;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::sync::mpsc;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;
use zeroize::Zeroize;

use super::account;
use crate::account_auth as auth;
use crate::claude_setup_token::PastedCode;
use crate::process_tree::{ProcessTree, TERMINATE_GRACE};

/// The first `agy` with `agy login`.
pub const MIN_VERSION: (u64, u64, u64) = (1, 5, 28);
/// Where `agy login` keeps the sign-in, below `.gemini/antigravity-cli`.
const UNIFIED_FILE: &str = "antigravity-oauth-token-unified";
const UNIFIED_MARK: &str = "antigravity-oauth-token-unified-session";
/// Where older ones do, and `agy acp --login`.
const FILE: &str = "antigravity-oauth-token";
/// Every file with a login of `agy` starts like this, unfinished ones included.
pub const FILE_PREFIX: &str = FILE;

const MAX_LOGIN: usize = 64 * 1024;
const MAX_TOKEN: usize = 4096;
/// Refused codes before the attempt ends.
const MAX_RETRIES: usize = 10;
/// How long `agy` may take with Google after a code or a plan.
const CHECK_LIMIT: Duration = Duration::from_secs(120);
const RENEW_LIMIT: Duration = Duration::from_secs(45);

/// Would sign `agy` in some other way. Its own `AGY_…` ones are left out too ([`environment`]).
const REMOVED: &[&str] =
    &["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS", super::KEY_LOGIN_ENV, account::HOME_ENV, "CI"];

/// What `agy` saved: a login that renews itself. `Debug` never shows it, and the memory is wiped when it is dropped.
#[derive(Clone, PartialEq, Eq)]
pub struct GoogleLogin(String);

impl GoogleLogin {
    /// The text of `agy`'s login file. `None` when it isn't one that can renew itself.
    pub fn parse(text: &str) -> Option<Self> {
        let value: Value = (text.len() <= MAX_LOGIN).then(|| serde_json::from_str(text).ok())??;
        let login = Self(value.to_string());
        login.refresh_token().is_some().then_some(login)
    }

    pub fn expose(&self) -> &str {
        &self.0
    }

    fn value(&self) -> Value {
        serde_json::from_str(&self.0).unwrap_or_default()
    }

    fn token(&self, field: &str) -> Option<String> {
        let text = self.value()["token"][field].as_str()?.to_string();
        (!text.is_empty() && text.len() <= MAX_TOKEN && text.chars().all(|c| c.is_ascii_graphic())).then_some(text)
    }

    fn refresh_token(&self) -> Option<String> {
        self.token("refresh_token")
    }

    pub fn access_token(&self) -> Option<String> {
        self.token("access_token")
    }

    /// Whose it is, by what `agy` was told by Google.
    pub fn email(&self) -> Option<String> {
        self.value()["id_token_email"].as_str().map(str::trim).filter(|email| email.contains('@') && email.len() <= 320).map(str::to_string)
    }

    /// Tells this sign-in from every other one without saying anything of it. An access token that was renewed changes
    /// nothing.
    pub fn mark(&self) -> String {
        Sha256::digest(self.refresh_token().unwrap_or_default()).iter().map(|byte| format!("{byte:02x}")).collect()
    }

    /// What must never be shown.
    pub fn secrets(&self) -> Vec<String> {
        self.refresh_token().into_iter().chain(self.access_token()).collect()
    }

    /// This sign-in with the token that `newer` has. Nothing else of `newer` counts.
    pub fn renewed_as(&self, newer: &Self) -> Option<Self> {
        let mut value = self.value();
        value["token"] = json!({
            "access_token": newer.access_token().unwrap_or_default(),
            "token_type": "Bearer",
            "refresh_token": newer.refresh_token()?,
            "expiry": newer.value()["token"]["expiry"].as_str().filter(|text| text.len() < 64).unwrap_or(PAST),
        });
        Self::parse(&value.to_string())
    }

    fn file_name(&self) -> &'static str {
        if self.value()["unified"] == true { UNIFIED_FILE } else { FILE }
    }
}

/// An `expiry` that makes `agy` renew at once.
const PAST: &str = "2020-01-01T00:00:00Z";

impl std::fmt::Debug for GoogleLogin {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("GoogleLogin(<redacted>)")
    }
}

impl Drop for GoogleLogin {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

// ---- where agy looks for it ----

fn folder(home: &Path) -> PathBuf {
    home.join(".gemini").join("antigravity-cli")
}

/// The login file of the `agy` that uses `home`. Never the keyring.
pub fn read_from(home: &Path) -> Option<GoogleLogin> {
    [UNIFIED_FILE, FILE].iter().find_map(|name| {
        let mut text = std::fs::read_to_string(folder(home).join(name)).ok()?;
        let login = GoogleLogin::parse(&text);
        text.zeroize();
        login
    })
}

/// Write it where the `agy` that uses `home` finds it, for this user alone. A reader sees the old one or the new one.
pub fn put_into(home: &Path, login: &GoogleLogin) -> std::io::Result<()> {
    let folder = folder(home);
    std::fs::create_dir_all(&folder)?;
    let file = folder.join(login.file_name());
    let new = folder.join(format!("{FILE_PREFIX}-{}", uuid::Uuid::new_v4()));
    let written = write_private(&new, login.expose().as_bytes()).and_then(|()| std::fs::rename(&new, &file));
    if written.is_err() {
        let _ = std::fs::remove_file(&new);
        return written;
    }
    if login.file_name() == UNIFIED_FILE && !folder.join(UNIFIED_MARK).exists() {
        write_private(&folder.join(UNIFIED_MARK), b"")?;
    }
    Ok(())
}

fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    file.write_all(bytes)?;
    file.sync_all()
}

/// Remove every login file of the `agy` that uses `home`.
pub fn remove_from(home: &Path) -> std::io::Result<()> {
    let entries = match std::fs::read_dir(folder(home)) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    for entry in entries {
        let entry = entry?;
        if entry.file_name().to_string_lossy().starts_with(FILE_PREFIX) {
            std::fs::remove_file(entry.path())?;
        }
    }
    Ok(())
}

// ---- signing in ----

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Phase {
    /// No page yet.
    Starting,
    /// A page is open to finish; a code can be pasted.
    Waiting,
    /// A pasted code or a plan is being checked.
    Checking,
    /// Google has several plans for the account, and one of them has to be chosen.
    Choosing,
}

/// How far a sign-in is. The page carries one-time values: for the person signing in, never for a log.
#[derive(Clone, PartialEq, Eq)]
pub struct Progress {
    pub phase: Phase,
    /// The page that works in a browser on any computer. It ends with a code to paste.
    pub page: Option<String>,
    /// The last pasted code didn't work. `page` is a new one then: the one before is used up.
    pub code_rejected: bool,
    /// The plans to choose from, by the names Google gives them.
    pub plans: Vec<String>,
}

impl std::fmt::Debug for Progress {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Progress").field("phase", &self.phase).field("code_rejected", &self.code_rejected).finish_non_exhaustive()
    }
}

/// Why there is no sign-in. The texts are what `agy` last said, without pages, codes or tokens.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum GoogleLoginError {
    #[error("the sign-in was canceled")]
    Canceled,
    #[error("the sign-in was not finished in time")]
    TimedOut,
    #[error("this Google account has no plan for Antigravity: {0}")]
    NoPlan(String),
    #[error("Google couldn't be reached: {0}")]
    Unreachable(String),
    #[error("agy login could not start: {0}")]
    NotStarted(String),
    #[error("agy login ended without a sign-in: {0}")]
    Failed(String),
}

pub struct Options {
    /// The `agy` program.
    pub binary: PathBuf,
    /// An empty folder of its own for this sign-in. The caller makes it, for this user alone, and deletes it.
    pub folder: PathBuf,
    /// Added to the daemon's environment (a proxy, say). Anything that signs `agy` in is left out.
    pub env: BTreeMap<String, String>,
    pub time_limit: Duration,
}

/// Run the sign-in to its end. `plans` takes positions in [`Progress::plans`]. `cancel` and the time limit stop the
/// program and wait for it, so nothing is written into the folder afterwards.
pub async fn run(
    options: Options,
    mut codes: mpsc::Receiver<PastedCode>,
    mut plans: mpsc::Receiver<usize>,
    cancel: CancellationToken,
    mut on_progress: impl FnMut(Progress) + Send,
) -> Result<GoogleLogin, GoogleLoginError> {
    let deadline = Instant::now() + options.time_limit;
    let stopped = async {
        tokio::select! {
            biased;
            () = cancel.cancelled() => GoogleLoginError::Canceled,
            () = tokio::time::sleep_until(deadline) => GoogleLoginError::TimedOut,
        }
    };
    tokio::pin!(stopped);
    for attempt in 0..=MAX_RETRIES {
        let home = options.folder.join(format!("home-{attempt}"));
        let ended = one_attempt(&options, &home, attempt > 0, &mut codes, &mut plans, stopped.as_mut(), &mut on_progress).await;
        let _ = std::fs::remove_dir_all(&home);
        if let Some(login) = ended? {
            return Ok(login);
        }
    }
    Err(GoogleLoginError::Failed("too many codes were refused".into()))
}

/// `Ok(None)`: Google refused the code, and the page is used up.
async fn one_attempt(
    options: &Options,
    home: &Path,
    again: bool,
    codes: &mut mpsc::Receiver<PastedCode>,
    plans: &mut mpsc::Receiver<usize>,
    mut stopped: std::pin::Pin<&mut impl Future<Output = GoogleLoginError>>,
    on_progress: &mut (impl FnMut(Progress) + Send),
) -> Result<Option<GoogleLogin>, GoogleLoginError> {
    let not_started = |error: String| GoogleLoginError::NotStarted(error);
    std::fs::create_dir_all(home).map_err(|error| not_started(error.to_string()))?;
    let mut command = crate::binary::command(&options.binary).no_window();
    command.args(["login", "--no-browser"]).current_dir(home);
    environment(&mut command, &options.env, home);
    command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(false);
    #[cfg(unix)]
    command.process_group(0);
    let mut child = command.spawn().map_err(|error| not_started(error.to_string()))?;
    let tree = ProcessTree::new(child.id().ok_or_else(|| not_started("it has no process id".into()))?);
    let (mut stdin, out, err) = (child.stdin.take(), child.stdout.take(), child.stderr.take());
    let (output, mut shown) = mpsc::unbounded_channel();
    read(out, Pipe::Out, output.clone());
    read(err, Pipe::Err, output);

    let mut said = Said::default();
    let mut step = if again { Step::Again } else { Step::Page };
    let mut reported = None;
    let mut checked_by: Option<Instant> = None;
    loop {
        if step.wants_page() && said.page().is_some() {
            step = Step::Code { rejected: again };
        }
        if step == Step::CodeSent && said.asks_for_plan() {
            let offered = said.plans();
            step = match offered.len() {
                0 => return Err(GoogleLoginError::Failed("agy asked for a plan and named none".into())),
                1 => {
                    answer(&mut stdin, "1").await;
                    Step::PlanSent
                }
                _ => {
                    checked_by = None;
                    Step::Plan
                }
            };
        }
        let progress = said.progress(step);
        if reported.as_ref() != Some(&progress) {
            on_progress(progress.clone());
            reported = Some(progress);
        }
        tokio::select! {
            biased;
            why = &mut stopped => {
                drop(stdin);
                tree.terminate();
                let _ = tokio::time::timeout(TERMINATE_GRACE, child.wait()).await;
                return Err(why);
            }
            part = shown.recv() => match part {
                Some((pipe, text)) => said.add(pipe, &text),
                None => break,
            },
            Some(code) = codes.recv(), if matches!(step, Step::Code { .. }) => {
                answer(&mut stdin, code.text()).await;
                step = Step::CodeSent;
                checked_by = Some(Instant::now() + CHECK_LIMIT);
            }
            Some(at) = plans.recv(), if step == Step::Plan => {
                if at < said.plans().len() {
                    answer(&mut stdin, &(at + 1).to_string()).await;
                    step = Step::PlanSent;
                    checked_by = Some(Instant::now() + CHECK_LIMIT);
                }
            }
            () = async { tokio::time::sleep_until(checked_by.unwrap_or_else(Instant::now)).await }, if checked_by.is_some() => {
                return Err(GoogleLoginError::Failed(said.diagnostic()));
            }
        }
    }
    let ended_well = child.wait().await.is_ok_and(|status| status.success());
    if ended_well {
        return match read_from(home) {
            Some(login) => Ok(Some(login)),
            None => Err(GoogleLoginError::Failed("agy signed in and kept the login somewhere else".into())),
        };
    }
    said.why_not(step)
}

/// Where the conversation with `agy` is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Step {
    Page,
    /// Like [`Step::Page`], after a code that was refused: for the person the check of that code goes on.
    Again,
    Code {
        rejected: bool,
    },
    CodeSent,
    Plan,
    PlanSent,
}

impl Step {
    fn wants_page(self) -> bool {
        matches!(self, Self::Page | Self::Again)
    }
}

/// `agy` takes a line. When it is gone already, its output says why.
async fn answer(stdin: &mut Option<tokio::process::ChildStdin>, text: &str) {
    if let Some(stdin) = stdin {
        let mut line = format!("{text}\n").into_bytes();
        let _ = stdin.write_all(&line).await;
        let _ = stdin.flush().await;
        line.zeroize();
    }
}

#[derive(Debug, Clone, Copy)]
enum Pipe {
    Out,
    Err,
}

fn read(pipe: Option<impl tokio::io::AsyncRead + Unpin + Send + 'static>, which: Pipe, into: mpsc::UnboundedSender<(Pipe, String)>) {
    tokio::spawn(async move {
        let Some(mut pipe) = pipe else { return };
        let mut buffer = [0u8; 4096];
        while let Ok(count @ 1..) = pipe.read(&mut buffer).await {
            if into.send((which, String::from_utf8_lossy(&buffer[..count]).into_owned())).is_err() {
                break;
            }
        }
    });
}

/// The environment of an `agy` that must find no other sign-in than the one in `home`, and must keep it there.
fn environment(command: &mut Command, env: &BTreeMap<String, String>, home: &Path) {
    let foreign = |key: &str| REMOVED.contains(&key) || (key.starts_with("AGY_") && key != "AGY_CA_CERT");
    for (key, _) in std::env::vars_os() {
        if key.to_str().is_some_and(foreign) {
            command.env_remove(key);
        }
    }
    let mut own: BTreeMap<String, String> =
        env.iter().filter(|(key, _)| !foreign(key)).map(|(key, value)| (key.clone(), value.clone())).collect();
    own.insert(account::FILE_STORAGE_ENV.into(), "1".into());
    // It would go on writing after the folder is gone.
    own.insert("AGY_CLI_DISABLE_AUTO_UPDATE".into(), "1".into());
    command.envs(&own).env("HOME", home).env("USERPROFILE", home);
    crate::no_browser::quiet(command, &own);
}

/// What `agy login` said so far.
#[derive(Default)]
struct Said {
    out: String,
    err: String,
}

impl Said {
    fn add(&mut self, pipe: Pipe, text: &str) {
        let into = match pipe {
            Pipe::Out => &mut self.out,
            Pipe::Err => &mut self.err,
        };
        // Nothing it says is near this long.
        if into.len() < MAX_LOGIN {
            into.push_str(text);
        }
    }

    /// The page, once its line is whole. Nothing but Google's own is ever handed to a browser.
    fn page(&self) -> Option<String> {
        let whole = &self.out[..self.out.rfind('\n')?];
        auth::extract_https_urls(whole)
            .into_iter()
            .find(|url| auth::url_host(url).as_deref() == Some("accounts.google.com") && url.chars().all(|c| c.is_ascii_graphic()))
    }

    fn asks_for_plan(&self) -> bool {
        self.out.contains("Enter plan number")
    }

    /// The lines like `  2. Google AI Pro` below "Select a plan".
    fn plans(&self) -> Vec<String> {
        let Some(from) = self.out.find("Select a plan") else { return Vec::new() };
        let mut plans = Vec::new();
        for line in self.out[from..].lines().skip(1) {
            let Some(name) = line.trim_start().strip_prefix(&format!("{}. ", plans.len() + 1)) else { continue };
            plans.push(name.chars().filter(|c| !c.is_control()).take(120).collect::<String>().trim().to_string());
        }
        plans
    }

    fn progress(&self, step: Step) -> Progress {
        let (phase, code_rejected) = match step {
            Step::Page => (Phase::Starting, false),
            Step::Code { rejected } => (Phase::Waiting, rejected),
            Step::Again | Step::CodeSent | Step::PlanSent => (Phase::Checking, false),
            Step::Plan => (Phase::Choosing, false),
        };
        let page = matches!(step, Step::Code { .. }).then(|| self.page()).flatten();
        Progress { phase, page, code_rejected, plans: if step == Step::Plan { self.plans() } else { Vec::new() } }
    }

    fn why_not(&self, step: Step) -> Result<Option<GoogleLogin>, GoogleLoginError> {
        let text = format!("{}\n{}", self.out, self.err).to_lowercase();
        let has = |needles: &[&str]| needles.iter().any(|needle| text.contains(needle));
        if step == Step::CodeSent && has(&["\"invalid_grant\"", "\"invalid_request\"", "state mismatch", "no authorization code"]) {
            return Ok(None);
        }
        let detail = self.diagnostic();
        Err(if has(&["no plan found"]) {
            GoogleLoginError::NoPlan(detail)
        } else if has(&["network error", "dial tcp", "no such host", "connection refused", "i/o timeout", "tls handshake"]) {
            GoogleLoginError::Unreachable(detail)
        } else {
            GoogleLoginError::Failed(detail)
        })
    }

    /// The last lines, for Show details.
    fn diagnostic(&self) -> String {
        let lines: Vec<String> = self.out.lines().chain(self.err.lines()).map(str::to_string).collect();
        crate::claude_setup_token::diagnostic(&lines)
    }
}

// ---- renewing ----

/// `login` as `agy` renews it now, in the empty private `home`: proof that Google still takes it, with a fresh access
/// token that can say whose it is. `None` when it is refused or nobody answered.
pub async fn renewed(binary: &Path, env: &BTreeMap<String, String>, home: &Path, login: &GoogleLogin) -> Option<GoogleLogin> {
    let mut old = login.value();
    old["token"]["expiry"] = PAST.into();
    let old = GoogleLogin::parse(&old.to_string())?;
    put_into(home, &old).ok()?;
    let mut command = crate::binary::command(binary).no_window();
    command.arg("models").current_dir(home);
    environment(&mut command, env, home);
    let ran = crate::process_tree::output_within(&mut command, RENEW_LIMIT, |_, _| false).await;
    let new = read_from(home);
    let _ = remove_from(home);
    ran.ok()?;
    new.filter(|new| new.access_token() != old.access_token())
}

#[cfg(test)]
#[path = "google_login_tests.rs"]
mod tests;
