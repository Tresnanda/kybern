//! Agent sign-ins for sandboxes: one per agent, used by every box on every service.
//!
//! The ones a person has at a sandbox service itself come before these ([`at_service`]), unless they chose always to use
//! Kybern's for an agent. Within one box that never changes by itself: only something the user does after a refusal makes
//! its agent go on with Kybern's ([`for_box`]).
//!
//! Somebody who has both can choose one for a new sandbox (`SandboxRequest.sign_in`). It is kept with the box and with its
//! threads, comes before the setting, and the other one never takes over by itself.
//!
//! They are separate from the user's accounts. Making, using or removing one never touches a normal login, and no
//! harness folder of this machine is written.
//!
//! | Agent | What a box gets |
//! | --- | --- |
//! | Claude Code | A token made for sandboxes with `claude setup-token` ([`flow`], or pasted), or an API key. Never the normal login: each renewal of that one ends every copy of it. |
//! | Codex | The ChatGPT account of this machine, lent for a short time by the login broker. The part that renews it stays here. Or an OpenAI API key. |
//! | Grok Build, OpenCode, Pi, Oh My Pi | An API key. |
//! | Antigravity | A Google sign-in made for sandboxes with `agy login` ([`flow`]), or a Gemini API key. `agy` takes no short-lived token from outside, so the part that renews the sign-in is in the box too ([`google`]). Never the normal login or an account's. |
//!
//! * **Stored** as one sealed record per agent in the secret store (`sandbox.sign_in.<agent>`), and shared with the
//!   user's other machines ([`share`]) so any of them can own a sandbox thread.
//! * **Given** to a box by [`for_box`], and again by [`renew_for_box`] when the box asks. The box can't say which
//!   account it wants: that comes from what is stored here. [`in_box`] is the box's side: it keeps them in memory and
//!   gives each agent process its own.
//! * **Shown** to clients without anything secret ([`list`]).
//!
//! The user's GitHub login goes to boxes beside them ([`github`]).
//!
//! A Claude subscription is only ever given to Claude Code, and a Google sign-in to Antigravity: the record of another
//! agent can't hold one ([`Credential::fits`]), however it got there.

use std::collections::{HashMap, VecDeque};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

use anyhow::{Result, ensure};
use chrono::{DateTime, Utc};
use kybern_drivers::antigravity::google_login::GoogleLogin;
use kybern_drivers::claude_setup_token::{SetupToken, TOKEN_PREFIX, VALID_FOR_DAYS};
use kybern_protocol::methods::{AccountStatus, Method};
use kybern_protocol::*;
use kybern_store::SandboxBoxRow;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use uuid::Uuid;
use zeroize::Zeroizing;

use super::systems;
use crate::secret_store::{SecretSource, SecretStore};
use crate::state::AppState;

pub mod at_service;
mod flow;
pub mod github;
pub mod give;
pub mod google;
pub mod in_box;
mod keys;
pub mod share;
#[cfg(test)]
pub(super) mod tests;

pub use flow::{Flows, clean_up};

const NAME_PREFIX: &str = "sandbox.sign_in.";
/// `Problem.subject` of a sign-in for sandboxes that didn't work; the daemon words it.
const SIGN_IN_SUBJECT: &str = "sandbox_sign_in";
/// A box that asks more often than this for its login again is refused: an agent there may be trying to collect them.
const RENEWALS: usize = 6;
const RENEWAL_WINDOW: Duration = Duration::from_secs(10 * 60);

/// What this daemon keeps in memory about sandbox sign-ins.
#[derive(Default)]
pub struct SandboxSignIns {
    pub flows: Flows,
    sent: share::Sent,
    renewals: Renewals,
    keys: keys::KeyChecks,
    pub github: github::Source,
    /// One sign-in at a time comes home from a box ([`google::bring_home`]).
    bringing: tokio::sync::Mutex<()>,
    /// One change to the stored records at a time.
    write: Mutex<()>,
}

#[cfg(test)]
impl SandboxSignIns {
    /// Read the GitHub login from this stand-in for `gh`.
    #[cfg_attr(not(unix), allow(dead_code))]
    pub fn use_gh(&self, program: &std::path::Path) {
        *lock(&self.github.program) = Some(program.to_string_lossy().into_owned());
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

// ---- what is stored ----

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum Credential {
    /// `claude setup-token`.
    SetupToken {
        token: SecretText,
        /// Absent for one the user made earlier and pasted: nobody knows then.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expires_at: Option<DateTime<Utc>>,
    },
    ApiKey {
        variable: String,
        key: SecretText,
    },
    /// `agy login` for sandboxes: what it saved, which renews itself.
    Google {
        login: SecretText,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        email: Option<String>,
    },
    /// An account of the machine that owns the thread. `key` finds the same account on another machine.
    Account {
        key: Option<String>,
        instance: String,
    },
    /// The user took the sign-in away from an agent that would have one by itself.
    Off,
}

impl Credential {
    /// Whether `agent` may be given this at all.
    fn fits(&self, agent: ProviderKind) -> bool {
        match self {
            Self::SetupToken { token, .. } => agent == ProviderKind::ClaudeCode && token.0.starts_with(TOKEN_PREFIX),
            Self::ApiKey { variable, key } => key_variables(agent).contains(&variable.as_str()) && !is_subscription(&key.0),
            Self::Google { login, .. } => agent == ProviderKind::Antigravity && GoogleLogin::parse(&login.0).is_some(),
            Self::Account { .. } | Self::Off => agent == ProviderKind::Codex,
        }
    }
}

/// One agent's record, as it is sealed and shared.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
struct Record {
    /// Milliseconds of the change that made it. The highest wins on every machine; a removal is a record too.
    version: i64,
    #[serde(default)]
    credential: Option<Credential>,
    #[serde(default)]
    prefer: SandboxSignInPreference,
}

fn secret_name(agent: ProviderKind) -> String {
    format!("{NAME_PREFIX}{}", agent.as_str())
}

fn read(store: &SecretStore, agent: ProviderKind) -> Result<Record> {
    let Some(text) = store.get(&secret_name(agent))? else { return Ok(Record::default()) };
    // The parser's error could quote the text it stopped at.
    let mut record: Record =
        serde_json::from_str(text.expose()).map_err(|_| anyhow::anyhow!("the stored sign-in for {} is unreadable", agent.as_str()))?;
    record.credential = record.credential.filter(|credential| credential.fits(agent));
    Ok(record)
}

fn write(store: &SecretStore, agent: ProviderKind, record: &Record, source: &SecretSource) -> Result<()> {
    store.put(&secret_name(agent), &serde_json::to_string(record)?, source)
}

/// Change an agent's record here and send it to the user's other machines.
fn change(state: &AppState, agent: ProviderKind, edit: impl FnOnce(&mut Record)) -> Result<()> {
    {
        let _one = lock(&state.sandbox_sign_ins.write);
        let store = crate::secret_store::store_of(state)?;
        // One that can't be read is replaced.
        let mut record = read(&store, agent).unwrap_or_default();
        let before = record.version;
        edit(&mut record);
        ensure!(
            record.credential.as_ref().is_none_or(|credential| credential.fits(agent)),
            "{} can't use that sign-in.",
            agent.display_name()
        );
        record.version = Utc::now().timestamp_millis().max(before + 1);
        write(&store, agent, &record, &SecretSource::Local)?;
    }
    state.orchestrator.sandbox_sign_in_changed(agent);
    share::send_soon(state);
    state.sandboxes.sign_ins_changed();
    Ok(())
}

/// Keep the token of a finished `claude setup-token`.
fn keep_setup_token(state: &AppState, token: &SetupToken) -> Result<()> {
    change(state, ProviderKind::ClaudeCode, |record| {
        record.credential = Some(Credential::SetupToken {
            token: SecretText(token.expose().to_string()),
            expires_at: Some(Utc::now() + chrono::Duration::days(VALID_FOR_DAYS)),
        });
    })
}

/// Keep what a finished `agy login` saved.
fn keep_google_login(state: &AppState, login: &GoogleLogin) -> Result<()> {
    let credential = Credential::Google { login: SecretText(login.expose().to_string()), email: login.email() };
    change(state, ProviderKind::Antigravity, |record| record.credential = Some(credential))
}

// ---- agents and what they take ----

fn ensure_agent(agent: ProviderKind) -> Result<(), RpcError> {
    if SANDBOX_AGENTS.contains(&agent) {
        return Ok(());
    }
    let text = format!("{} can't run in a sandbox yet. Choose another agent.", agent.display_name());
    Err(RpcError::invalid_params(text.clone()).with_problem(&worded(
        ProblemKind::InvalidInput,
        format!("{} can't run in a sandbox yet", agent.display_name()),
        "Choose another agent.",
        text,
    )))
}

fn methods(agent: ProviderKind) -> Vec<SandboxSignInMethod> {
    match agent {
        ProviderKind::ClaudeCode => vec![SandboxSignInMethod::Browser, SandboxSignInMethod::SetupToken, SandboxSignInMethod::ApiKey],
        ProviderKind::Codex => vec![SandboxSignInMethod::Account, SandboxSignInMethod::ApiKey],
        ProviderKind::Antigravity => vec![SandboxSignInMethod::Browser, SandboxSignInMethod::ApiKey],
        ProviderKind::Cursor | ProviderKind::Opencode | ProviderKind::Pi | ProviderKind::Omp => vec![SandboxSignInMethod::ApiKey],
        // Not in `SANDBOX_AGENTS`: nothing signs them in.
        ProviderKind::Acp => vec![],
    }
}

/// The variables an API key for this agent can be for. A subscription's variable is never one of them.
fn key_variables(agent: ProviderKind) -> &'static [&'static str] {
    match agent {
        ProviderKind::ClaudeCode => &["ANTHROPIC_API_KEY"],
        ProviderKind::Codex => &["OPENAI_API_KEY"],
        ProviderKind::Opencode => &OPENCODE_KEYS,
        ProviderKind::Cursor | ProviderKind::Pi | ProviderKind::Omp | ProviderKind::Antigravity => {
            crate::provider_accounts::credential_keys(agent)
        }
        ProviderKind::Acp => &[],
    }
}

/// The makers' keys OpenCode takes, and the one of OpenCode's own service.
static OPENCODE_KEYS: std::sync::LazyLock<Vec<&'static str>> = std::sync::LazyLock::new(|| {
    let makers = crate::provider_accounts::credential_keys(ProviderKind::Opencode);
    makers.iter().copied().chain([at_service::OPENCODE_KEY]).collect()
});

/// A Claude sign-in rather than an API key.
fn is_subscription(key: &str) -> bool {
    key.starts_with("sk-ant-") && !key.starts_with("sk-ant-api")
}

// ---- what a box gets ----

fn prefers(state: &AppState, agent: ProviderKind) -> SandboxSignInPreference {
    record_of(state, agent).map(|record| record.prefer).unwrap_or_default()
}

/// The same in one box, where the user can have chosen something else when it was made.
fn prefer_in(state: &AppState, agent: ProviderKind, row: &SandboxBoxRow) -> SandboxSignInPreference {
    chosen_or(prefers(state, agent), agent, row)
}

fn chosen_or(setting: SandboxSignInPreference, agent: ProviderKind, row: &SandboxBoxRow) -> SandboxSignInPreference {
    match at_service::chosen(row, agent) {
        Some(SandboxSignInFrom::Service) => SandboxSignInPreference::Automatic,
        Some(SandboxSignInFrom::Kybern) => SandboxSignInPreference::Kybern,
        None => setting,
    }
}

fn record_of(state: &AppState, agent: ProviderKind) -> Result<Record> {
    read(&crate::secret_store::store_of(state)?, agent)
}

/// What `agent` signs in with in this box: the service's own sign-in when the box has it, else Kybern's. The error says
/// what to do, with an action that opens the sign-in.
pub async fn for_box(state: &AppState, agent: ProviderKind, row: &SandboxBoxRow) -> Result<BoxAgentSignIn, Box<Problem>> {
    resolve(state, agent, row, false).await
}

/// Whether the service's own sign-in is what `agent` uses in this box, unless Kybern's is missing now. After it was
/// refused there, anything the user did to Kybern's since then is their choice to go on with that one.
fn uses_service(record: &Record, agent: ProviderKind, row: &SandboxBoxRow) -> bool {
    has_service(record, agent, row) && !answered(record, agent, row)
}

/// The service's own was refused or missing there, and the user did something to Kybern's since.
fn answered(record: &Record, agent: ProviderKind, row: &SandboxBoxRow) -> bool {
    at_service::ended_at(row, agent).is_some_and(|ended| record.version > ended)
}

/// The user chose the service's sign-in for this box, which came without it.
fn wants_missing(row: &SandboxBoxRow, agent: ProviderKind) -> bool {
    at_service::chosen(row, agent) == Some(SandboxSignInFrom::Service)
        && at_service::in_box(row).is_none_or(|there| !there.contains(&agent))
}

/// Whether the user goes on with Kybern's after the service's own, which they had chosen, was missing.
async fn kyberns_took_over(state: &AppState, agent: ProviderKind, row: &SandboxBoxRow) -> bool {
    answered(&record_of(state, agent).unwrap_or_default(), agent, row) && own(state, agent, false).await.is_ok()
}

fn has_service(record: &Record, agent: ProviderKind, row: &SandboxBoxRow) -> bool {
    chosen_or(record.prefer, agent, row) == SandboxSignInPreference::Automatic
        && at_service::in_box(row).is_some_and(|there| there.contains(&agent))
}

/// Whether the agent of a thread in a box signs in with an API key the user gave Kybern for sandboxes.
pub fn uses_own_key(state: &AppState, thread: &Thread) -> bool {
    let agent = thread.provider.kind;
    let Ok(Some((row, _))) = state.store.sandbox_box_of(thread.id) else { return false };
    let Ok(record) = record_of(state, agent) else { return false };
    matches!(record.credential, Some(Credential::ApiKey { .. })) && !uses_service(&record, agent, &row)
}

/// A box asks for the sign-in of `asked` again, because it was refused, is about to end, or the box daemon started
/// anew. `placed` is the agent of the thread it asks for, by the home machine's own records: nothing the box says can
/// widen it, and an agent whose last thread left the box or was archived isn't renewed any more. Which account is given
/// is never the box's choice either.
pub async fn renew_for_box(
    state: &AppState,
    row: &SandboxBoxRow,
    placed: Option<ProviderKind>,
    asked: ProviderKind,
) -> Result<BoxAgentSignIn, Box<Problem>> {
    if placed != Some(asked) {
        return Err(Box::new(Problem::new(ProblemKind::Permission, "a sandbox asked for the sign-in of an agent no thread in it uses")));
    }
    if !state.sandbox_sign_ins.renewals.allow((row.id, asked), Instant::now()) {
        return Err(Box::new(Problem::new(ProblemKind::Conflict, "a sandbox asked for its sign-in again too often").with_subject("busy")));
    }
    resolve(state, asked, row, true).await
}

async fn resolve(state: &AppState, agent: ProviderKind, row: &SandboxBoxRow, renewing: bool) -> Result<BoxAgentSignIn, Box<Problem>> {
    ensure_agent(agent)
        .map_err(|error| Box::new(error.problem().unwrap_or_else(|| Problem::new(ProblemKind::InvalidInput, error.message))))?;
    let record = record_of(state, agent).unwrap_or_default();
    if uses_service(&record, agent, row) {
        return Ok(BoxAgentSignIn::Service);
    }
    let missing = || not_there(state, agent, row, "the sandbox has no sign-in of the service for this agent".into());
    if wants_missing(row, agent) && !answered(&record, agent, row) {
        return Err(Box::new(missing().await));
    }
    match own(state, agent, renewing).await {
        Ok(login) => Ok(BoxAgentSignIn::Login { login }),
        Err(_) if has_service(&record, agent, row) => Ok(BoxAgentSignIn::Service),
        Err(_) if wants_missing(row, agent) => Err(Box::new(missing().await)),
        Err(missing) => Err(Box::new(missing.problem(agent, other_way(state, agent, row).as_ref()))),
    }
}

/// Why Kybern has no sign-in for an agent.
enum Missing {
    SignedOut(String),
    Ended(String),
}

impl Missing {
    fn problem(self, agent: ProviderKind, other: Option<&OtherWay>) -> Problem {
        match self {
            Self::SignedOut(detail) => signed_out(agent, detail, other),
            Self::Ended(detail) => ended(agent, detail, other),
        }
    }
}

/// The agent can use a sign-in at the sandbox service as well.
struct OtherWay {
    service: String,
    /// The box is there already, so what is changed now only reaches another one.
    too_late: bool,
    /// What keeps the service's from being used is the GitHub switch, not a missing sign-in there.
    held_back: Option<GithubSwitch>,
}

/// Which switch keeps the GitHub login out.
pub enum GithubSwitch {
    Project,
    All,
}

fn other_way(state: &AppState, agent: ProviderKind, row: &SandboxBoxRow) -> Option<OtherWay> {
    let service = state.sandboxes.service(&row.service).ok()?;
    let can = systems::takes_service_sign_ins(service.capabilities().systems, row)
        && service.capabilities().service_sign_ins.contains(&agent)
        && prefer_in(state, agent, row) == SandboxSignInPreference::Automatic;
    if !can {
        return None;
    }
    let held_back = if at_service::held_back(state, service.as_ref(), Some(row.project_id)) {
        // Signing in there would change nothing then.
        if at_service::has(state, service.as_ref(), agent) == Some(false) {
            return None;
        }
        Some(github::switch_that_is_off(state, row.project_id))
    } else {
        None
    };
    Some(OtherWay { service: service.name().into(), too_late: row.service_box_id.is_some(), held_back })
}

/// Kybern's own sign-in of `agent`.
async fn own(state: &AppState, agent: ProviderKind, renewing: bool) -> Result<SandboxAgentLogin, Missing> {
    let record = record_of(state, agent).map_err(|error| Missing::SignedOut(format!("{error:#}")))?;
    let missing = |detail: String| Err(Missing::SignedOut(detail));
    match record.credential {
        Some(Credential::SetupToken { expires_at: Some(at), .. }) if at <= Utc::now() => {
            Err(Missing::Ended(format!("the token for sandboxes ended on {}", at.format("%Y-%m-%d"))))
        }
        Some(Credential::SetupToken { token, expires_at }) => Ok(SandboxAgentLogin::Token {
            login: BorrowedLogin::Claude { access_token: token.0, expires_at_ms: expires_at.map(|at| at.timestamp_millis()) },
            expires_at,
        }),
        Some(Credential::ApiKey { variable, key }) => Ok(SandboxAgentLogin::ApiKey { variable, key }),
        Some(Credential::Google { login, .. }) => Ok(SandboxAgentLogin::Google { login }),
        Some(Credential::Off) => missing("sandboxes were told not to use this machine's account".into()),
        account @ (Some(Credential::Account { .. }) | None) if agent == ProviderKind::Codex => {
            let Some(instance) = account_here(state, account.as_ref()) else {
                return missing("the account chosen for sandboxes isn't on this machine".into());
            };
            let Some(broker) = state.orchestrator.login_broker().cloned() else {
                return missing("this daemon can't lend a sign-in".into());
            };
            match broker.login_for_box(state, agent, &instance, renewing).await {
                Ok(lent) => {
                    let expires_at = crate::network::broker::expiry_of(&lent);
                    Ok(SandboxAgentLogin::Token { login: lent, expires_at })
                }
                Err(detail) => missing(detail),
            }
        }
        _ => missing("there is no sign-in for sandboxes".into()),
    }
}

/// The account of this machine that sandboxes borrow: the chosen one, else the agent's default.
fn account_here(state: &AppState, chosen: Option<&Credential>) -> Option<String> {
    let settings = state.settings.get();
    let provider = settings.providers.get(&ProviderKind::Codex).cloned().unwrap_or_default();
    let Some(Credential::Account { key, instance }) = chosen else {
        return Some(crate::provider_accounts::resolve(&provider, None, None));
    };
    match key {
        Some(key) => crate::accounts_shared::instance_for_key(&settings, &crate::accounts_shared::terminal_emails(Some(&state.store)), key),
        None => (instance == "default" || provider.accounts.contains_key(instance)).then(|| instance.clone()),
    }
}

/// How often each box asked for each agent's sign-in again.
#[derive(Default)]
struct Renewals(Mutex<HashMap<(Uuid, ProviderKind), VecDeque<Instant>>>);

impl Renewals {
    fn allow(&self, asked: (Uuid, ProviderKind), now: Instant) -> bool {
        let mut all = lock(&self.0);
        all.retain(|_, times| times.back().is_some_and(|last| now.saturating_duration_since(*last) < RENEWAL_WINDOW));
        let times = all.entry(asked).or_default();
        while times.front().is_some_and(|first| now.saturating_duration_since(*first) >= RENEWAL_WINDOW) {
            times.pop_front();
        }
        if times.len() >= RENEWALS {
            return false;
        }
        times.push_back(now);
        true
    }
}

// ---- problems ----

fn worded(kind: ProblemKind, title: impl Into<String>, hint: impl Into<String>, detail: impl Into<String>) -> Problem {
    Problem::new(kind, detail).with_subject(SIGN_IN_SUBJECT).with_copy(title, hint)
}

fn sign_in_action(agent: ProviderKind) -> ProblemAction {
    ProblemAction::new(SANDBOX_SIGN_IN_ACTION, "Sign in").with_params(json!({ "agent": agent.as_str() }))
}

/// The hint: signing in with Kybern (`here`), and what else would help at the service itself.
fn or_there(agent: ProviderKind, here: &str, other: &OtherWay) -> String {
    let name = agent.display_name();
    let OtherWay { service, too_late, held_back } = other;
    if let Some(switch) = held_back {
        let (off, allow) = match switch {
            GithubSwitch::Project => ("off for this project", "allow GitHub for this project"),
            GithubSwitch::All => ("off for sandboxes", "turn it on in Settings → Sandboxes"),
        };
        let then = if *too_late { " and start a new sandbox" } else { "" };
        return format!("Sign-ins at {service} come with your GitHub login there, which is {off}. {here}, or {allow}{then}.");
    }
    match too_late {
        true => format!("{here}, or connect {name} at {service} and start a new sandbox."),
        false => format!("{here}, or connect {name} at {service}. Then try again."),
    }
}

fn signed_out(agent: ProviderKind, detail: impl Into<String>, other: Option<&OtherWay>) -> Problem {
    let name = agent.display_name();
    let hint = match other {
        Some(other) => or_there(agent, "Sign in once for every sandbox", other),
        None => "Sign in once, and every sandbox uses it.".into(),
    };
    Problem::new(ProblemKind::SignedOut, detail)
        .with_subject(sandbox_subjects::AGENT_SIGNED_OUT)
        .with_copy(format!("Sign in to {name} for sandboxes"), hint)
        .with_action(sign_in_action(agent))
}

fn ended(agent: ProviderKind, detail: impl Into<String>, other: Option<&OtherWay>) -> Problem {
    let name = agent.display_name();
    let hint = match other {
        Some(other) => format!("{} Your work is safe.", or_there(agent, "Sign in again", other)),
        None => "Sign in again to continue; the work in the sandbox is safe.".into(),
    };
    Problem::new(ProblemKind::SignedOut, detail)
        .with_subject(sandbox_subjects::AGENT_SIGNED_OUT)
        .with_copy(format!("{name}'s sign-in for sandboxes has ended"), hint)
        .with_action(sign_in_action(agent))
}

/// The service's own sign-in was refused in a box. `ours`: Kybern has one that can take over, once the user says so with
/// `sandbox.sign_ins.prefer`; `params.prefer` of the action says that this is the button's meaning.
fn ended_at_service(agent: ProviderKind, service: &str, ours: bool, detail: impl Into<String>) -> Problem {
    let name = agent.display_name();
    let (hint, label) = match ours {
        true => {
            (format!("Go on with Kybern's sign-in, or sign in again at {service} and send your message again."), "Use Kybern's sign-in")
        }
        false => (format!("Sign in to {name}, or sign in again at {service}. Then send your message again."), "Sign in"),
    };
    let mut params = json!({ "agent": agent.as_str(), "service_ended": service });
    if ours {
        params["prefer"] = json!(SandboxSignInPreference::Kybern);
    }
    Problem::new(ProblemKind::SignedOut, detail)
        .with_subject(sandbox_subjects::AGENT_SIGNED_OUT)
        .with_copy(format!("{name}'s sign-in at {service} has ended"), hint)
        .with_action(ProblemAction::new(SANDBOX_SIGN_IN_ACTION, label).with_params(params))
}

/// The service's sign-in was chosen for this box and isn't there. Kybern's doesn't take its place unasked.
async fn not_there(state: &AppState, agent: ProviderKind, row: &SandboxBoxRow, detail: String) -> Problem {
    let service = state.sandboxes.service(&row.service).map_or_else(|_| row.service.clone(), |service| service.name().into());
    let ours = own(state, agent, false).await.is_ok();
    let problem = ended_at_service(agent, &service, ours, detail.as_str());
    let here = if ours { "Go on with Kybern's sign-in" } else { "Sign in here" };
    match other_way(state, agent, row) {
        Some(other) if other.held_back.is_some() => {
            problem.with_copy(format!("{} can't use its sign-in at {service}", agent.display_name()), or_there(agent, here, &other))
        }
        // A sandbox gets them when it is made or never.
        _ if row.service_box_id.is_some() => {
            let title = problem.title.clone().unwrap_or_default();
            problem.with_copy(title, format!("{here}, or sign in again at {service} and start a new sandbox."))
        }
        _ => problem,
    }
}

/// A turn of `agent` in this box ended: with `failed`, or well. When its sign-in was refused and that was the service's
/// own, the problem becomes one that says so. When it worked, an earlier refusal is over.
pub async fn turn_ended(state: &AppState, row: &SandboxBoxRow, agent: ProviderKind, failed: Option<&mut Problem>) -> Result<()> {
    if !uses_service(&record_of(state, agent).unwrap_or_default(), agent, row) {
        return Ok(());
    }
    at_service::note_ended(state, row, agent, failed.is_some())?;
    if let Some(problem) = failed {
        let service = state.sandboxes.service(&row.service).map_or_else(|_| row.service.clone(), |service| service.name().into());
        let ours = own(state, agent, false).await.is_ok();
        *problem = ended_at_service(agent, &service, ours, problem.detail.clone().unwrap_or_default());
    }
    Ok(())
}

/// The problem of a turn that failed in a box, when it failed because the agent's sign-in was refused: the fix is the
/// sign-in for sandboxes, not the agent's normal one. `None` leaves the turn's own problem.
pub fn turn_problem(agent: ProviderKind, problem: Option<&Problem>, error: &str) -> Option<Problem> {
    let signed_out = match problem {
        Some(problem) => problem.kind == ProblemKind::SignedOut,
        None => kybern_drivers::failure::classify(agent, error).is_some_and(|problem| problem.kind == ProblemKind::SignedOut),
    };
    signed_out.then(|| ended(agent, problem.and_then(|problem| problem.detail.clone()).unwrap_or_else(|| error.to_string()), None))
}

// ---- what clients see ----

pub async fn list(state: &AppState) -> SandboxSignInsResult {
    let mut sign_ins = Vec::with_capacity(SANDBOX_AGENTS.len());
    for agent in SANDBOX_AGENTS {
        sign_ins.push(view(state, agent).await);
    }
    SandboxSignInsResult { sign_ins }
}

async fn view(state: &AppState, agent: ProviderKind) -> SandboxSignIn {
    let record = crate::secret_store::store_of(state).and_then(|store| read(&store, agent)).unwrap_or_else(|error| {
        tracing::warn!(target: "kybern::sandbox", agent = agent.as_str(), %error, "could not read a sign-in for sandboxes");
        Record::default()
    });
    let mut sign_in = SandboxSignIn {
        agent,
        status: SandboxSignInStatus::SignedOut,
        source: None,
        expires_at: None,
        methods: methods(agent),
        key_variables: key_variables(agent).iter().map(|variable| variable.to_string()).collect(),
        prefer: record.prefer,
        services: Vec::new(),
        models: None,
        default_model: None,
        models_by: Vec::new(),
    };
    match &record.credential {
        Some(Credential::SetupToken { expires_at, .. }) => {
            let over = expires_at.is_some_and(|at| at <= Utc::now());
            sign_in.status = if over { SandboxSignInStatus::Expired } else { SandboxSignInStatus::SignedIn };
            // Kybern knows when one that it made itself ends.
            sign_in.source = Some(match expires_at {
                Some(_) => SandboxSignInSource::Browser { account: None },
                None => SandboxSignInSource::SetupToken,
            });
            sign_in.expires_at = *expires_at;
        }
        Some(Credential::ApiKey { variable, .. }) => {
            sign_in.status = SandboxSignInStatus::SignedIn;
            sign_in.source = Some(SandboxSignInSource::ApiKey { variable: variable.clone() });
        }
        Some(Credential::Google { email, .. }) => {
            sign_in.status = SandboxSignInStatus::SignedIn;
            sign_in.source = Some(SandboxSignInSource::Browser { account: email.clone() });
        }
        chosen @ (Some(Credential::Account { .. }) | None) if agent == ProviderKind::Codex => {
            if let Some(account) = account_here(state, chosen.as_ref()) {
                if account_signed_in(state, agent, &account).await {
                    sign_in.status = SandboxSignInStatus::SignedIn;
                }
                // A chosen account that is signed out is still the one to sign in.
                if chosen.is_some() || sign_in.status == SandboxSignInStatus::SignedIn {
                    sign_in.source = Some(SandboxSignInSource::Account { account });
                }
            }
        }
        _ => {}
    }
    sign_in.services = at_service::at_services(state, agent, sign_in.status == SandboxSignInStatus::SignedIn);
    if let Some(known) = super::models::known(state, agent, record.version) {
        (sign_in.models, sign_in.default_model) = (Some(known.models), known.default_model);
    }
    if sign_in.status == SandboxSignInStatus::SignedIn {
        let there: Vec<_> = sign_in.services.iter().filter(|at| at.service_has == Some(true)).map(|at| at.service.as_str()).collect();
        if !there.is_empty() {
            sign_in.models_by = super::models::by_sign_in(state, agent, record.version, &there);
        }
    }
    sign_in
}

/// The version of `agent`'s record here, which changes with every change to its sign-in or preference.
pub(super) fn version_of(state: &AppState, agent: ProviderKind) -> i64 {
    record_of(state, agent).map(|record| record.version).unwrap_or_default()
}

/// Whether an account of this machine can be lent: signed in with a subscription here, or borrowed from another machine.
async fn account_signed_in(state: &AppState, agent: ProviderKind, account: &str) -> bool {
    if let Some(view) = state.orchestrator.login_broker().and_then(|broker| broker.account_view(agent, account)) {
        return view.state == BrokerLoginState::Borrowing;
    }
    let instance = ProviderInstance { kind: agent, instance: account.to_string() };
    let (status, identity) = state.account_identities.probe(state, &instance, false).await;
    status == AccountStatus::SignedIn && identity.is_some_and(|identity| identity.plan.as_deref() != Some("API key"))
}

// ---- the methods ----

/// Answer a `sandbox.sign_ins.*` or `sandbox.github.*` call.
pub async fn dispatch(state: &AppState, method: &str, params: Value) -> Result<Value, RpcError> {
    match method {
        SandboxSignInsList::NAME => answer::<SandboxSignInsList>(list(state).await),
        SandboxSignInStart::NAME => {
            let params = parse::<SandboxSignInStart>(params)?;
            ensure_agent(params.agent)?;
            answer::<SandboxSignInStart>(flow::start(state, params.agent)?)
        }
        SandboxSignInGet::NAME => answer::<SandboxSignInGet>(state.sandbox_sign_ins.flows.get(&parse::<SandboxSignInGet>(params)?.id)?),
        SandboxSignInSubmitCode::NAME => {
            let params = parse::<SandboxSignInSubmitCode>(params)?;
            answer::<SandboxSignInSubmitCode>(state.sandbox_sign_ins.flows.submit(&params.id, &params.code)?)
        }
        SandboxSignInChoosePlan::NAME => {
            let params = parse::<SandboxSignInChoosePlan>(params)?;
            answer::<SandboxSignInChoosePlan>(state.sandbox_sign_ins.flows.choose_plan(&params.id, params.plan)?)
        }
        SandboxSignInCancel::NAME => {
            answer::<SandboxSignInCancel>(state.sandbox_sign_ins.flows.cancel(&parse::<SandboxSignInCancel>(params)?.id).await?)
        }
        SandboxSignInSetKey::NAME => answer::<SandboxSignInSetKey>(set_key(state, parse::<SandboxSignInSetKey>(params)?).await?),
        SandboxSignInUseAccount::NAME => {
            answer::<SandboxSignInUseAccount>(use_account(state, parse::<SandboxSignInUseAccount>(params)?).await?)
        }
        SandboxSignInPrefer::NAME => {
            let params = parse::<SandboxSignInPrefer>(params)?;
            ensure_agent(params.agent)?;
            change(state, params.agent, |record| record.prefer = params.prefer).map_err(not_saved)?;
            answer::<SandboxSignInPrefer>(view(state, params.agent).await)
        }
        SandboxSignInRemove::NAME => {
            let agent = parse::<SandboxSignInRemove>(params)?.agent;
            ensure_agent(agent)?;
            // Codex would go on with this machine's account, so taking its sign-in away has to be remembered.
            let left = (agent == ProviderKind::Codex).then_some(Credential::Off);
            change(state, agent, |record| record.credential = left).map_err(not_saved)?;
            answer::<SandboxSignInRemove>(view(state, agent).await)
        }
        _ => github::dispatch(state, method, params).await,
    }
}

/// Parameters can hold a key or a code, and a parser's error can quote them, so only what was expected is said.
fn parse<M: Method>(params: Value) -> Result<M::Params, RpcError> {
    let params = if params.is_null() { json!({}) } else { params };
    serde_json::from_value(params).map_err(|_| RpcError::invalid_params(format!("{} was called with the wrong parameters.", M::NAME)))
}

fn answer<M: Method>(result: M::Result) -> Result<Value, RpcError> {
    serde_json::to_value(result).map_err(RpcError::internal)
}

fn not_saved(error: anyhow::Error) -> RpcError {
    let detail = format!("{error:#}");
    RpcError::new(codes::NOT_AVAILABLE, "Kybern couldn't save the sign-in for sandboxes.").with_problem(
        &worded(ProblemKind::Internal, "Couldn't save the sign-in", "Nothing changed. Try again.", detail)
            .with_action(ProblemAction::retry("Try again")),
    )
}

fn refused_key(title: String, hint: &str) -> RpcError {
    RpcError::invalid_params(format!("{title}. {hint}")).with_problem(&worded(ProblemKind::InvalidInput, title.clone(), hint, title))
}

/// A Claude token or key out of what a person pasted: from a wrapped terminal, with spaces, or the whole line that sets a
/// variable to it, as `export CLAUDE_CODE_OAUTH_TOKEN=…`. `None`: there is none in it.
fn claude_credential(pasted: &str) -> Option<Zeroizing<String>> {
    let from = &pasted[pasted.find("sk-ant-")?..];
    // What Claude Code prints under a token comes after an empty line.
    let lines = from.lines().map(str::trim).take_while(|line| !line.is_empty());
    let mut found: Zeroizing<String> = Zeroizing::new(String::with_capacity(from.len()));
    found.extend(lines.flat_map(str::chars).filter(|c| !c.is_whitespace()));
    let end = found.trim_end_matches(['"', '\'', ';']).len();
    found.truncate(end);
    Some(found)
}

async fn set_key(state: &AppState, params: SandboxSignInKeyParams) -> Result<SandboxSignIn, RpcError> {
    let agent = params.agent;
    ensure_agent(agent)?;
    let name = agent.display_name();
    let variables = key_variables(agent);
    let Some(usual) = variables.first() else {
        return Err(refused_key(format!("{name} doesn't take an API key in sandboxes"), "Sign in to it another way."));
    };
    // A setup token is known by its own form, whichever kind of key it was pasted as.
    let pasted = (agent == ProviderKind::ClaudeCode).then(|| claude_credential(&params.key.0)).flatten();
    let pasted = pasted.unwrap_or_else(|| Zeroizing::new(params.key.0.trim().to_string()));
    if agent == ProviderKind::ClaudeCode && pasted.starts_with(TOKEN_PREFIX) {
        let Some(token) = SetupToken::made_before(&pasted) else {
            return Err(refused_key(
                "That isn't the whole Claude token".into(),
                "Copy all of it from where claude setup-token printed it, and paste it again.",
            ));
        };
        let credential = Credential::SetupToken { token: SecretText(token.expose().to_string()), expires_at: None };
        change(state, agent, |record| record.credential = Some(credential)).map_err(not_saved)?;
        return Ok(view(state, agent).await);
    }
    let variable = match agent {
        // Its two kinds of key look different, and people paste either.
        ProviderKind::Cursor => kybern_drivers::grok::key_variable(&pasted),
        _ => params.variable.as_deref().unwrap_or(usual),
    };
    let Some(variable) = variables.iter().find(|known| **known == variable) else {
        return Err(refused_key(format!("{name} doesn't use that kind of key"), "Choose another provider for the key."));
    };
    let key = pasted.as_str();
    // The whole line that sets a variable hides what is in it from a check of how it starts.
    if is_subscription(key) || (agent != ProviderKind::ClaudeCode && key.contains(TOKEN_PREFIX)) {
        return Err(if agent == ProviderKind::ClaudeCode {
            refused_key(
                "That part of a Claude sign-in doesn't work here".into(),
                "Paste the token that claude setup-token prints, or sign in with Claude.",
            )
        } else {
            refused_key(
                "Claude subscriptions only work in Claude Code".into(),
                &format!("Use an API key from the Claude Console for {name}."),
            )
        });
    }
    if key.is_empty() || key.len() > 4096 || !key.chars().all(|c| c.is_ascii_graphic()) {
        return Err(refused_key("That doesn't look like an API key".into(), "Copy the whole key and paste it again."));
    }
    // A key for another address than the maker's means nothing to the maker.
    let elsewhere = state.orchestrator.sandbox_address(agent).is_some();
    if !elsewhere && state.sandbox_sign_ins.keys.refused(variable, key).await {
        return Err(refused_key("That key was refused".into(), "Check that it is still active, or make a new one."));
    }
    let credential = Credential::ApiKey { variable: variable.to_string(), key: SecretText(key.to_string()) };
    change(state, agent, |record| record.credential = Some(credential)).map_err(not_saved)?;
    Ok(view(state, agent).await)
}

async fn use_account(state: &AppState, params: SandboxSignInAccountParams) -> Result<SandboxSignIn, RpcError> {
    let agent = params.agent;
    ensure_agent(agent)?;
    if agent != ProviderKind::Codex {
        let hint = match agent {
            ProviderKind::ClaudeCode | ProviderKind::Antigravity => "Sign in for sandboxes instead, so your normal sign-in stays as it is.",
            _ => "Add an API key instead.",
        };
        return Err(refused_key(format!("Sandboxes can't use an account of {}", agent.display_name()), hint));
    }
    let credential = match params.account {
        None => None,
        Some(instance) => {
            let settings = state.settings.get();
            let known =
                instance == "default" || settings.providers.get(&agent).is_some_and(|provider| provider.accounts.contains_key(&instance));
            if !known {
                return Err(RpcError::not_found("account"));
            }
            let terminal = crate::accounts_shared::terminal_emails(Some(&state.store));
            let key = crate::accounts_shared::key_of_instance(&settings, &terminal, agent, &instance);
            Some(Credential::Account { key, instance })
        }
    };
    change(state, agent, |record| record.credential = credential).map_err(not_saved)?;
    Ok(view(state, agent).await)
}
