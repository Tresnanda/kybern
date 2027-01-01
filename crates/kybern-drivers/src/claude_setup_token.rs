//! `claude setup-token`, run for the user: a Claude sign-in made for sandboxes.
//!
//! The command makes a token that lasts about a year and prints it once. It belongs to nobody's normal login, so a
//! sandbox can use it without ending any other sign-in. [`run`] starts it in a pseudo-terminal of its own (never one
//! of the daemon's terminals, which clients can list and read), reports the page to open, passes on a pasted code and
//! returns the token.
//!
//! What Claude Code 2.1 does, seen with the real program:
//!
//! * It opens a page that comes back to a loopback port on this machine ([`Progress::local_page`]), and after a few
//!   seconds prints another one that ends in a code to paste ([`Progress::page`]). The second works from any computer.
//! * A code that isn't whole is refused at once and the prompt stays. One the server refuses ends in "Press Enter to
//!   retry", which gives a new page; [`run`] presses it.
//! * It redraws only what changed, so its output is read off a [`screen::Screen`], not from the raw bytes.
//!
//! It runs with a configuration folder of its own, so the user's Claude folder and login are never read or written.
//! Nothing here logs, and no error carries a page, a code or a token.

use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use portable_pty::{CommandBuilder, PtySize, native_pty_system};
use tokio::sync::mpsc;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;
use zeroize::Zeroize;

use crate::account_auth as auth;
use crate::process_tree::ProcessTree;

mod screen;

use screen::Screen;

/// How long the token is good for, by Claude Code's own words ("1-year"). It doesn't print a date.
pub const VALID_FOR_DAYS: i64 = 365;
/// What every setup token starts with. A normal login's access token starts the same.
pub const TOKEN_PREFIX: &str = "sk-ant-oat";

/// Wide enough that neither the page nor the token wraps.
const COLUMNS: u16 = 1000;
const ROWS: u16 = 60;
const TOKEN_LENGTH: std::ops::RangeInclusive<usize> = 60..=1024;
const MAX_CODE: usize = 4096;
/// Refused codes before the attempt ends.
const MAX_RETRIES: usize = 10;
/// How long output may still come after the program ended, where the terminal itself doesn't say it is over.
const DRAIN: Duration = Duration::from_millis(500);

/// Variables that would sign the command in some other way, or make it think it runs inside another session or a CI job.
const REMOVED: &[&str] = &[
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDECODE",
    "CI",
    "NODE_OPTIONS",
    crate::login_lend::BORROW_ENV,
];

/// The token. `Debug` never shows it, and the memory is wiped when it is dropped.
pub struct SetupToken(String);

impl SetupToken {
    /// A token somebody made earlier. `None` when it can't be a whole one. Only its form is looked at: no documented call
    /// says whether a token works without using the account's plan.
    pub fn made_before(text: &str) -> Option<Self> {
        Some(Self(text.to_string())).filter(Self::is_whole)
    }

    fn is_whole(&self) -> bool {
        let Some(version) = self.0.strip_prefix(TOKEN_PREFIX).and_then(|rest| rest.split('-').next()) else { return false };
        TOKEN_LENGTH.contains(&self.0.len())
            && self.0.chars().all(is_token_char)
            && !version.is_empty()
            && version.chars().all(|c| c.is_ascii_digit())
    }

    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Debug for SetupToken {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("SetupToken(<redacted>)")
    }
}

impl Drop for SetupToken {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

/// A code the user copied from the sign-in page. `Debug` never shows it.
pub struct PastedCode(String);

impl PastedCode {
    /// `None` when it can't be a code: empty, too long, or with anything but printable characters in it (it is typed
    /// into a terminal).
    pub fn new(text: &str) -> Option<Self> {
        let text = text.trim();
        (!text.is_empty() && text.len() <= MAX_CODE && text.chars().all(|c| c.is_ascii_graphic())).then(|| Self(text.to_string()))
    }

    pub(crate) fn text(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Debug for PastedCode {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("PastedCode(<redacted>)")
    }
}

impl Drop for PastedCode {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Phase {
    /// No page yet.
    Starting,
    /// A page is open to finish; a code can be pasted.
    Waiting,
    /// A pasted code is being checked.
    Checking,
}

/// How far a sign-in is. The pages carry one-time values: for the person signing in, never for a log.
#[derive(Clone, PartialEq, Eq)]
pub struct Progress {
    pub phase: Phase,
    /// The page that works in a browser on any computer. It ends with a code to paste.
    pub page: Option<String>,
    /// The page that finishes by itself, only in a browser on this machine.
    pub local_page: Option<String>,
    /// The last pasted code didn't work.
    pub code_rejected: bool,
}

impl std::fmt::Debug for Progress {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Progress").field("phase", &self.phase).field("code_rejected", &self.code_rejected).finish_non_exhaustive()
    }
}

/// Why there is no token. The texts are what the command last showed, without pages, codes or tokens.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum SetupTokenError {
    #[error("the sign-in was canceled")]
    Canceled,
    #[error("the sign-in was not finished in time")]
    TimedOut,
    /// The organization's or the machine's Claude settings forbid it.
    #[error("this Claude account's settings don't allow it: {0}")]
    NotAllowed(String),
    #[error("claude setup-token could not start: {0}")]
    NotStarted(String),
    #[error("claude setup-token ended without a sign-in: {0}")]
    Failed(String),
}

pub struct Options {
    /// The Claude Code program.
    pub binary: PathBuf,
    /// An empty folder of its own for this sign-in: Claude Code's configuration folder and working folder. The caller
    /// makes it and deletes it.
    pub home: PathBuf,
    /// Added to the daemon's environment (a proxy, say). Anything that signs Claude in is left out.
    pub env: BTreeMap<String, String>,
    /// Where the daemon's stand-in for the browser writes the page the command opens, when there is one.
    pub opened_file: Option<PathBuf>,
    pub time_limit: Duration,
    /// A command that shows a token and doesn't end is taken as finished after this long without output.
    pub settle: Duration,
}

enum Event {
    Output(Vec<u8>),
    OutputEnded,
    Exited,
}

/// Run the sign-in to its end. Dropping the future, `cancel` and the time limit all stop the program.
pub async fn run(
    options: Options,
    mut codes: mpsc::Receiver<PastedCode>,
    cancel: CancellationToken,
    mut on_progress: impl FnMut(Progress) + Send,
) -> Result<SetupToken, SetupTokenError> {
    let deadline = Instant::now() + options.time_limit;
    let (mut writer, mut events, _tree) = spawn(&options).map_err(|error| SetupTokenError::NotStarted(format!("{error:#}")))?;
    let mut reading = Reading::new(options.opened_file.clone());
    let mut reported: Option<Progress> = None;
    let mut last_output = Instant::now();
    let mut exited: Option<Instant> = None;
    loop {
        let progress = reading.progress();
        if reported.as_ref() != Some(&progress) {
            on_progress(progress.clone());
            reported = Some(progress);
        }
        let quiet = match exited {
            Some(at) => Some(at.max(last_output) + DRAIN),
            None => reading.token().is_some().then(|| last_output + options.settle),
        };
        tokio::select! {
            biased;
            () = cancel.cancelled() => return Err(SetupTokenError::Canceled),
            () = tokio::time::sleep_until(deadline) => return Err(SetupTokenError::TimedOut),
            event = events.recv() => match event {
                Some(Event::Output(bytes)) => {
                    last_output = Instant::now();
                    // ConPTY waits for an answer to where the cursor is.
                    if cfg!(windows) && bytes.windows(4).any(|part| part == b"\x1b[6n") {
                        let _ = send(&mut writer, b"\x1b[1;1R");
                    }
                    reading.push(&bytes);
                    if reading.take_retry()? {
                        let _ = send(&mut writer, b"\r");
                    }
                }
                Some(Event::Exited) => exited = Some(Instant::now()),
                Some(Event::OutputEnded) | None => return reading.finish(),
            },
            () = async { tokio::time::sleep_until(quiet.unwrap_or(deadline)).await }, if quiet.is_some() => return reading.finish(),
            Some(code) = codes.recv(), if reading.can_take_code() => {
                // As a paste, so nothing in it is taken as a key.
                let mut typed = format!("\x1b[200~{}\x1b[201~\r", code.0).into_bytes();
                let sent = send(&mut writer, &typed);
                typed.zeroize();
                if sent.is_ok() {
                    reading.code_sent();
                }
            }
        }
    }
}

type Writer = Box<dyn Write + Send>;

fn send(writer: &mut Writer, bytes: &[u8]) -> std::io::Result<()> {
    writer.write_all(bytes)?;
    writer.flush()
}

fn spawn(options: &Options) -> anyhow::Result<(Writer, mpsc::UnboundedReceiver<Event>, ProcessTree)> {
    let pair = native_pty_system().openpty(PtySize { rows: ROWS, cols: COLUMNS, pixel_width: 0, pixel_height: 0 })?;
    let mut command = CommandBuilder::new(&options.binary);
    command.arg("setup-token");
    command.cwd(&options.home);
    for (key, value) in options.env.iter().filter(|(key, _)| !REMOVED.contains(&key.as_str())) {
        command.env(key, value);
    }
    REMOVED.iter().for_each(|key| command.env_remove(key));
    command.env("CLAUDE_CONFIG_DIR", &options.home);
    command.env("TERM", "xterm-256color");
    let mut child = pair.slave.spawn_command(command)?;
    drop(pair.slave);
    let tree = ProcessTree::interactive(child.process_id().ok_or_else(|| anyhow::anyhow!("it has no process id"))?);
    let mut reader = pair.master.try_clone_reader()?;
    let writer = pair.master.take_writer()?;
    let (events, received) = mpsc::unbounded_channel();
    let output = events.clone();
    std::thread::Builder::new().name("setup-token-output".into()).spawn(move || {
        let mut buffer = [0u8; 8192];
        while let Ok(count @ 1..) = reader.read(&mut buffer) {
            if output.send(Event::Output(buffer[..count].to_vec())).is_err() {
                break;
            }
        }
        buffer.zeroize();
        let _ = output.send(Event::OutputEnded);
    })?;
    let master = pair.master;
    std::thread::Builder::new().name("setup-token-exit".into()).spawn(move || {
        let _ = child.wait();
        let _ = events.send(Event::Exited);
        // Kept until here: closing it earlier would hang up on the program.
        drop(master);
    })?;
    Ok((writer, received, tree))
}

/// What the command has shown so far, and what it means.
struct Reading {
    screen: Screen,
    opened_file: Option<PathBuf>,
    page: Option<String>,
    local_page: Option<String>,
    /// Pages of an attempt that was refused; they don't work any more.
    used: Vec<String>,
    code_sent: bool,
    checking: bool,
    rejected: bool,
    /// "Press Enter to retry" is on the screen and was answered.
    retrying: bool,
    retries: usize,
}

impl Reading {
    fn new(opened_file: Option<PathBuf>) -> Self {
        Self {
            screen: Screen::new(COLUMNS.into()),
            opened_file,
            page: None,
            local_page: None,
            used: Vec::new(),
            code_sent: false,
            checking: false,
            rejected: false,
            retrying: false,
            retries: 0,
        }
    }

    fn push(&mut self, bytes: &[u8]) {
        self.screen.push(bytes);
        let opened = self.opened_file.as_deref().and_then(opened_page);
        let fresh = |page: String| (!self.used.contains(&page)).then_some(page);
        let (local, manual) = match opened.and_then(fresh) {
            Some(page) if !auth::is_manual_redirect_url(&page) => (Some(page), None),
            opened => (None, opened),
        };
        let page = printed_page(&self.screen).and_then(fresh).or(manual);
        self.local_page = local;
        self.page = page;
        let text = self.text();
        if self.checking && (text.contains("full code") || text.contains("invalid code")) {
            self.checking = false;
            self.rejected = true;
        }
    }

    /// The screen in lower case with single spaces, for finding a sentence in it.
    fn text(&self) -> String {
        self.screen.lines().join(" ").split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
    }

    /// Whether Enter has to be pressed now for another attempt. An attempt that failed before any code was pasted
    /// isn't repeated: something else is wrong.
    fn take_retry(&mut self) -> Result<bool, SetupTokenError> {
        let text = self.text();
        if !(text.contains("enter to retry") || text.contains("enter to try again")) {
            self.retrying = false;
            return Ok(false);
        }
        if self.retrying {
            return Ok(false);
        }
        if !self.code_sent || self.retries >= MAX_RETRIES {
            return Err(self.failure());
        }
        self.retrying = true;
        self.retries += 1;
        self.code_sent = false;
        self.checking = false;
        self.rejected = true;
        self.used.extend(self.page.take());
        self.used.extend(self.local_page.take());
        Ok(true)
    }

    fn can_take_code(&self) -> bool {
        self.page.is_some()
    }

    fn code_sent(&mut self) {
        self.code_sent = true;
        self.checking = true;
        self.rejected = false;
    }

    fn progress(&self) -> Progress {
        let phase = match (self.checking, self.page.is_some() || self.local_page.is_some()) {
            (true, _) => Phase::Checking,
            (false, true) => Phase::Waiting,
            (false, false) => Phase::Starting,
        };
        Progress { phase, page: self.page.clone(), local_page: self.local_page.clone(), code_rejected: self.rejected }
    }

    fn token(&self) -> Option<SetupToken> {
        token_in(&self.screen.lines())
    }

    fn finish(self) -> Result<SetupToken, SetupTokenError> {
        self.token().ok_or_else(|| self.failure())
    }

    fn failure(&self) -> SetupTokenError {
        let detail = diagnostic(&self.screen.lines());
        if self.text().contains("does not permit") { SetupTokenError::NotAllowed(detail) } else { SetupTokenError::Failed(detail) }
    }
}

/// A page of Anthropic's own; nothing else is ever handed to a browser.
fn is_sign_in_page(url: &str) -> bool {
    url.starts_with("https://")
        && url.chars().all(|c| c.is_ascii_graphic())
        && auth::url_host(url).is_some_and(|host| {
            ["claude.ai", "claude.com", "anthropic.com"]
                .iter()
                .any(|known| host == *known || host.strip_suffix(known).is_some_and(|rest| rest.ends_with('.')))
        })
}

/// The page on the screen: a hyperlink's target, which is always whole, or an address in the text once something is
/// shown below it (until then more of it may still come).
fn printed_page(screen: &Screen) -> Option<String> {
    if let Some(link) = screen.links().iter().rev().find(|link| is_sign_in_page(link)) {
        return Some(link.clone());
    }
    let lines = screen.lines();
    let (at, page) = lines
        .iter()
        .enumerate()
        .rev()
        .find_map(|(at, line)| auth::extract_https_urls(line).into_iter().find(|url| is_sign_in_page(url)).map(|url| (at, url)))?;
    lines[at + 1..].iter().any(|line| !line.is_empty()).then_some(page)
}

/// The last page the command opened, from the file its stand-in browser writes.
fn opened_page(file: &Path) -> Option<String> {
    let text = std::fs::read_to_string(file).ok()?;
    let whole = &text[..text.rfind('\n')?];
    whole.lines().rev().map(str::trim).find(|line| is_sign_in_page(line)).map(str::to_string)
}

fn is_token_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '-' | '_')
}

/// The token on the screen. One that fills its line goes on in the next when that line is nothing but token.
fn token_in(lines: &[String]) -> Option<SetupToken> {
    lines.iter().enumerate().find_map(|(at, line)| {
        let start = line.find(TOKEN_PREFIX)?;
        let end = line[start..].find(|c| !is_token_char(c)).map_or(line.len(), |length| start + length);
        let mut token = line[start..end].to_string();
        if end == line.len() {
            for next in &lines[at + 1..] {
                let next = next.trim();
                if next.is_empty() || !next.chars().all(is_token_char) {
                    break;
                }
                token.push_str(next);
            }
        }
        Some(SetupToken(token)).filter(SetupToken::is_whole)
    })
}

/// The last lines shown, for Show details. A line with an address or anything like a token in it is left out whole.
pub(crate) fn diagnostic(lines: &[String]) -> String {
    let mut kept: Vec<String> = lines
        .iter()
        .map(|line| line.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|line| line.chars().filter(|c| c.is_alphabetic()).count() >= 3 && !line.contains("://") && !line.contains("sk-ant"))
        .map(|line| auth::redact(&line).chars().take(300).collect())
        .collect();
    let shown = kept.split_off(kept.len().saturating_sub(4)).join("\n");
    if shown.is_empty() { "it showed nothing".into() } else { shown }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn token(tail: char) -> String {
        format!("{TOKEN_PREFIX}01-{}", tail.to_string().repeat(95))
    }

    fn lines(text: &str) -> Vec<String> {
        text.lines().map(str::to_string).collect()
    }

    #[test]
    fn a_token_is_read_whole_even_when_it_wraps() {
        let token = token('x');
        let shown = format!("Your OAuth token (valid for 1 year):\n\n {token}\n\nStore this token securely.\n");
        assert_eq!(token_in(&lines(&shown)).unwrap().expose(), token);
        let (head, tail) = token.split_at(70);
        assert_eq!(token_in(&lines(&format!(" {head}\n {tail}\n\nStore\n"))).unwrap().expose(), token);
        for not in ["export CLAUDE_CODE_OAUTH_TOKEN=<token>", "sk-ant-oat01-short", &token.replace("oat01", "oatxx")] {
            assert!(token_in(&lines(not)).is_none(), "{not}");
        }
    }

    #[test]
    fn only_anthropic_pages_are_handed_to_a_browser() {
        for page in ["https://claude.ai/oauth/authorize?x", "https://claude.com/cai/oauth?x=1", "https://console.anthropic.com/a"] {
            assert!(is_sign_in_page(page), "{page}");
        }
        for page in ["http://claude.ai/a", "https://notclaude.ai/a", "https://claude.ai.example.com/a", "https://a@example.com/claude.ai"] {
            assert!(!is_sign_in_page(page), "{page}");
        }
    }

    #[test]
    fn a_printed_address_counts_once_something_follows_it() {
        let mut screen = Screen::new(1000);
        screen.push(b"visit: https://claude.ai/oauth/authorize?code=tr");
        assert_eq!(printed_page(&screen), None);
        screen.push(b"ue&state=s\r\nPaste code here > ");
        assert_eq!(printed_page(&screen).as_deref(), Some("https://claude.ai/oauth/authorize?code=true&state=s"));
    }

    #[test]
    fn debug_and_diagnostics_show_no_secret() {
        let secret = token('z');
        assert!(!format!("{:?}", SetupToken(secret.clone())).contains("zzz"));
        assert!(!format!("{:?}", PastedCode::new("abc#def").unwrap()).contains("abc"));
        let shown =
            diagnostic(&lines(&format!("OAuth error: no\nsee https://claude.ai/x?state=st\n{secret}\n{}\nPress Enter", "q".repeat(60))));
        assert_eq!(shown, "OAuth error: no\n[redacted]\nPress Enter");
        assert!(PastedCode::new("a\x1b[201~b").is_none() && PastedCode::new("  ").is_none());
    }
}
