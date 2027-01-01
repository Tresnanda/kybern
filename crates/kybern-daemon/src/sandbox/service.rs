//! What Kybern needs from a sandbox service. Each service implements [`SandboxService`] in `services/`; tests use the
//! fake one. Nothing outside an implementation knows which service it talks to: what one can't do, or does
//! differently, is a stated [`Capabilities`] value or a [`ServiceErrorKind`], never a special case at the caller.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use kybern_protocol::{
    Problem, ProblemAction, ProblemKind, ProviderKind, SandboxBoxState, SandboxSystem, SandboxSystemInfo, SecretText,
    sandbox_subjects as subjects,
};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// The label every box Kybern creates carries, with Kybern's own id of the box as its value. It says which box is meant,
/// never the name.
pub const BOX_LABEL: &str = "kybern-box";

/// How long a Mac runs at its service without hearing from Kybern. Whatever happens to this machine, none costs more.
pub const MAC_GUARD: Duration = Duration::from_secs(10 * 60);

pub type Result<T, E = ServiceError> = std::result::Result<T, E>;

/// A service Kybern knows how to talk to, before anyone connected an account.
pub trait SandboxServiceKind: Send + Sync {
    /// Stable id: stored with boxes and sent to clients (`instabox`, `boat`).
    fn id(&self) -> &'static str;
    /// The service's own spelling of its name.
    fn name(&self) -> &'static str;
    /// The service through one account. No request is made; [`SandboxService::check_account`] tells whether the key works.
    fn connect(&self, api_key: &str) -> Arc<dyn SandboxService>;
    /// Connecting without a key to copy, for a service that has a page where the person approves Kybern.
    fn browser_connect(&self) -> Option<Arc<dyn BrowserConnect>> {
        None
    }
}

/// A service that hands out a key once the person approved it in the browser.
#[async_trait]
pub trait BrowserConnect: Send + Sync {
    /// Ask for the rights Kybern needs. The person sees `name` on the page.
    async fn ask(&self, name: &str) -> Result<Box<dyn BrowserRequest>>;
}

/// One request that waits for the person. What proves that it is Kybern's stays inside.
#[async_trait]
pub trait BrowserRequest: Send + Sync {
    /// Checked to be the service's own, over https.
    fn page(&self) -> &str;
    /// The page shows the same one.
    fn code(&self) -> &str;
    /// The shortest wait between two calls of [`BrowserRequest::answer`].
    fn interval(&self) -> Duration;
    fn lasts(&self) -> Duration;
    /// What the person decided so far. When an answer with the key is lost, the next call gets it again.
    async fn answer(&self) -> Result<BrowserAnswer>;
}

#[derive(Debug, PartialEq, Eq)]
pub enum BrowserAnswer {
    Pending,
    /// Ask half as often from now on.
    SlowDown,
    Denied,
    Expired,
    Approved {
        key: SecretText,
        /// What the person took away although Kybern needs it, such as "delete machines".
        missing: Vec<&'static str>,
    },
}

/// One account at a sandbox service.
///
/// Every call is one attempt with its own time limit and may be made again: the caller decides when to retry, from
/// [`ServiceErrorKind`]. `id` is always the service's own box id ([`BoxInfo::id`]). An implementation refuses to touch
/// a box that doesn't carry [`BOX_LABEL`] with [`ServiceErrorKind::NotOurs`].
#[async_trait]
pub trait SandboxService: Send + Sync {
    fn id(&self) -> &'static str;
    fn name(&self) -> &'static str;
    fn capabilities(&self) -> Capabilities;

    /// Check the key and say whose account it is.
    async fn check_account(&self) -> Result<Account>;
    /// The sizes the account can create, with prices, and those of a Mac ([`SizeFacts::mac`]).
    async fn sizes(&self) -> Result<Vec<SizeFacts>>;
    /// The Mac that a new box with [`SandboxSystem::Iphone`] is, with its price. It fails as the create would, when the
    /// account has none to start from ([`ServiceErrorKind::NoMac`]) or may have none.
    async fn mac(&self) -> Result<SizeFacts> {
        Err(ServiceError::new(ServiceErrorKind::Unsupported, "the service has no Macs"))
    }
    /// The agents of [`Capabilities::service_sign_ins`] that the account is signed in to at the service. `None`: the
    /// service doesn't tell Kybern. Never whose they are, and never a login.
    async fn agent_sign_ins(&self) -> Result<Option<BTreeSet<ProviderKind>>>;

    /// Create an empty box, with the service's own agent sign-ins that [`BoxSpec::service_sign_ins`] asks for and the
    /// account has. When it has none of them, or lacks one of [`BoxSpec::needed_sign_ins`], and the service can tell,
    /// nothing is made and the answer is [`ServiceErrorKind::NoSignIns`]. The box may still be starting on return. A
    /// repeat with the same [`BoxSpec::id`] returns the box the first call made. Nothing secret goes in before
    /// [`SandboxService::wake`] answered for it: only then is it surely private and does it run commands.
    async fn create(&self, spec: &BoxSpec) -> Result<BoxInfo>;
    /// Create a box from a copy of the disk of `source`, a sleeping box. Repeats behave as for `create`.
    /// A spec that asks for [`BoxSpec::service_sign_ins`] is refused.
    ///
    /// Both fail with [`ServiceErrorKind::NameTaken`] when another box of the account has the name and the service allows
    /// it only once.
    async fn copy(&self, source: &str, spec: &BoxSpec) -> Result<BoxInfo>;
    /// What the service says about a box now. Never wakes it. A box that is gone is an answer
    /// ([`SandboxBoxState::Gone`]), not an error.
    async fn state(&self, id: &str) -> Result<BoxInfo>;
    /// Why the service itself put a box to sleep: the reason it gives, or [`ServiceErrorKind::Paused`] when it gives none.
    /// `None`: somebody asked for it, with whatever program, or the service doesn't tell who it was. Never wakes the box.
    async fn paused(&self, id: &str) -> Result<Option<ServiceError>>;
    /// Every box of the account that carries [`BOX_LABEL`], so leftovers can be found.
    async fn list(&self) -> Result<Vec<BoxInfo>>;
    /// Wake a box and wait until commands run in it. One that is awake is left as it is.
    async fn wake(&self, id: &str) -> Result<BoxInfo>;
    /// Put a box to sleep, keeping its disk. One that sleeps is left as it is.
    async fn sleep(&self, id: &str) -> Result<()>;
    /// Delete a box and its disk. One that is gone is success.
    async fn delete(&self, id: &str) -> Result<()>;

    /// Run a command in an awake box and wait for it. A command that fails is an answer ([`CommandOutput::status`]).
    async fn run(&self, id: &str, command: &BoxCommand) -> Result<CommandOutput>;
    /// The private address of a port in an awake box. Asked again after every wake, because it can change.
    async fn open_link(&self, id: &str, port: u16) -> Result<PrivateLink>;
    /// Ask the service not to put the box to sleep for this long. Returns until when it will not; the answer can be
    /// sooner than asked for ([`Capabilities::keep_awake`]).
    async fn keep_awake(&self, id: &str, wanted: Duration) -> Result<DateTime<Utc>>;
    /// Let a Mac run for [`MAC_GUARD`] from now. From its first moment the service ends one that long after it started, by
    /// itself, and nothing else puts that off. Returns when it ends now.
    async fn keep_mac(&self, _id: &str) -> Result<DateTime<Utc>> {
        Err(ServiceError::new(ServiceErrorKind::Unsupported, "the service has no Macs"))
    }
    /// Make the disk of an awake box `gb` large in all, without a restart ([`Capabilities::grow_disk`]). Never smaller.
    async fn grow_disk(&self, id: &str, gb: u32) -> Result<()>;
}

/// A disk that grows while its box runs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DiskGrowth {
    /// The largest disk Kybern asks for, in GB.
    pub most_gb: u32,
    /// What a GB more costs while it exists, in millionths of the size's currency. `None`: the service doesn't say.
    pub micros_per_gb_hour: Option<i64>,
}

/// What a service can do, for callers that must act on the difference.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Capabilities {
    /// [`SandboxService::copy`] works. Without it every box is created empty and set up.
    pub copy: bool,
    /// [`SandboxService::sleep`] and `wake` work. Without them a box is awake until it is deleted.
    pub sleep: bool,
    /// The longest time one [`SandboxService::keep_awake`] call can add. `None`: it can't be asked.
    pub keep_awake: Option<Duration>,
    /// Programs always survive a sleep. When false they may be gone, so the box daemon is started again if needed.
    pub programs_survive_sleep: bool,
    /// The private address never changes. When false it is asked for again after each wake.
    pub link_survives_sleep: bool,
    /// The agents people can sign in to at the service itself, so that a new box has them already.
    pub service_sign_ins: &'static [ProviderKind],
    /// A box gets exactly the ones it was asked for with. When false it gets every one the account has, with whatever
    /// else the account gives its boxes.
    pub names_sign_ins: bool,
    /// A box with the service's agent sign-ins also has the account's other logins, the one for GitHub among them. So a
    /// project whose sandboxes get no GitHub login can use none of them.
    pub sign_ins_bring_others: bool,
    /// The folder in a box with the programs this service asks whether the box is busy, before it puts it to sleep by
    /// itself ([`super::probe`]). `None`: it doesn't ask, and without the home machine a box stays awake only for as long
    /// as the last [`SandboxService::keep_awake`] said.
    pub activity_probe: Option<&'static str>,
    /// [`SandboxService::grow_disk`] works. `None`: a box keeps the disk it was made with.
    pub grow_disk: Option<DiskGrowth>,
    /// What a new box can run ([`BoxSpec::system`]), the usual system first. Empty: there is one.
    pub systems: &'static [SandboxSystemInfo],
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Account {
    /// What a person knows the account by: an email address or a workspace name.
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan: Option<String>,
}

/// A size of box and what it costs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SizeFacts {
    /// What [`BoxSpec::size`] takes.
    pub id: String,
    pub cpus: u32,
    pub memory_mb: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disk_gb: Option<u32>,
    /// While awake, in millionths of `currency` per hour. `None`: the service doesn't say.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub price_micros_per_hour: Option<i64>,
    /// ISO 4217 code of the price.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub currency: Option<String>,
    /// The size used when none is asked for.
    pub default: bool,
    /// Only a Mac has it ([`SandboxSystem::Iphone`]), so nobody chooses it.
    #[serde(default)]
    pub mac: bool,
}

/// The box to create.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BoxSpec {
    /// Kybern's id: the value of [`BOX_LABEL`], and what makes a repeated call harmless.
    pub id: Uuid,
    /// The name shown in the service's own dashboard ([`super::names`]). A repeated call has the same one.
    pub name: String,
    /// More labels, for a person who looks there. Never secrets.
    pub labels: BTreeMap<String, String>,
    /// [`SizeFacts::id`]; `None` for the service's default.
    pub size: Option<String>,
    /// What the box runs, one of [`Capabilities::systems`]. A copy runs what its source does.
    pub system: SandboxSystem,
    /// The agents whose sign-in at the service itself the box should have. A box gets them when it is created or never,
    /// and a copy has none, so a box that should have some is created, not copied. Empty: none, whatever the account has.
    pub service_sign_ins: BTreeSet<ProviderKind>,
    /// Those of them without which the box is of no use.
    pub needed_sign_ins: BTreeSet<ProviderKind>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BoxInfo {
    /// The service's own id.
    pub id: String,
    /// The value of [`BOX_LABEL`].
    pub kybern_id: Option<Uuid>,
    pub name: String,
    pub state: SandboxBoxState,
    pub size: Option<String>,
    /// A folder on the box's lasting disk that its user can write to. The same in every box of a service, because
    /// agents look up conversations by folder. Projects and the box daemon's data live under it.
    pub work_dir: String,
    /// The service's own agent sign-ins it was made with. `None`: some, and only a look into the box tells which.
    pub service_sign_ins: Option<BTreeSet<ProviderKind>>,
    /// Since when it has been running without a break. `None`: it isn't, or the service doesn't say.
    pub running_since: Option<DateTime<Utc>>,
}

/// A command to run in a box, as the box's normal user.
#[derive(Clone, Default, PartialEq, Eq)]
pub struct BoxCommand {
    /// The program and its arguments; no shell takes part ([`BoxCommand::shell_line`] for a service that needs one).
    pub argv: Vec<String>,
    /// Absent: the user's home folder.
    pub cwd: Option<String>,
    pub env: BTreeMap<String, String>,
    /// Secrets go here, never in `argv` or `env`.
    pub stdin: Vec<u8>,
    /// Absent: the service's default.
    pub timeout: Option<Duration>,
}

impl BoxCommand {
    pub fn new<S: Into<String>>(argv: impl IntoIterator<Item = S>) -> Self {
        Self { argv: argv.into_iter().map(Into::into).collect(), ..Self::default() }
    }

    /// `argv` as one line for `sh -c`, every word quoted.
    pub fn shell_line(&self) -> String {
        self.argv.iter().map(|word| format!("'{}'", word.replace('\'', r"'\''"))).collect::<Vec<_>>().join(" ")
    }
}

impl fmt::Debug for BoxCommand {
    /// Without the input and the environment's values, which can be secret.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("BoxCommand")
            .field("argv", &self.argv)
            .field("cwd", &self.cwd)
            .field("env", &self.env.keys().collect::<Vec<_>>())
            .field("stdin_bytes", &self.stdin.len())
            .field("timeout", &self.timeout)
            .finish()
    }
}

/// How a command ended. It comes from the box, so it is untrusted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommandOutput {
    /// The exit code; a signal or a timeout is not zero.
    pub status: i32,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    /// The service left out a part of the output, so it must not be read as whole.
    pub cut: bool,
}

/// A private address of one port in a box: only a request that carries what is in here gets through.
#[derive(Clone, PartialEq, Eq)]
pub struct PrivateLink {
    /// `https://…` or `http://…`, without a trailing slash.
    pub url: String,
    /// Sent with every request, WebSocket handshakes included. Both tested services take their link token this way.
    pub cookies: Vec<(String, String)>,
    pub headers: Vec<(String, String)>,
}

impl fmt::Debug for PrivateLink {
    /// Names only: the values open the box, and the address can carry a token too.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let names = |pairs: &[(String, String)]| pairs.iter().map(|(name, _)| name.clone()).collect::<Vec<_>>();
        f.debug_struct("PrivateLink")
            .field("cookies", &names(&self.cookies))
            .field("headers", &names(&self.headers))
            .finish_non_exhaustive()
    }
}

/// Why a service refused or failed, for the caller to act on.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ServiceErrorKind {
    /// No account is connected.
    NotConnected,
    /// The key is unknown, revoked, or no key at all.
    KeyRefused,
    KeyExpired,
    /// The key works, but not for this.
    KeyLimited,
    OutOfCredit,
    PlanLimit,
    /// The plan doesn't include the size.
    SizeNotAllowed,
    /// The plan doesn't include the system.
    SystemNotAllowed,
    /// The account has as many boxes with this system as it may.
    SystemLimit,
    /// No machine free; the same call can work in a moment.
    NoCapacity,
    /// The account has nothing saved that a Mac with Xcode can start from.
    NoMac,
    /// The service has nowhere to run boxes of this account, and says that asking again won't help.
    NoPlace,
    /// Too many calls just now; the same one works after [`ServiceError::retry_after`].
    RateLimited,
    /// The service put the box to sleep by itself and gives no reason that Kybern knows.
    Paused,
    /// The box ran for as long as it may at a time, and rests until [`ServiceError::retry_after`].
    RunLimit,
    BoxGone,
    /// The box exists but wasn't created by Kybern.
    NotOurs,
    /// Another box of the account is called like the new one. The same call with another name works.
    NameTaken,
    /// The service can't do this ([`Capabilities`]).
    Unsupported,
    /// The account has no sign-in at the service for the agents that a new box should have. Nothing was made.
    NoSignIns,
    /// No answer, a timeout, or a failure on the service's side.
    Unreachable,
    /// Anything else the service said.
    Other,
}

impl ServiceErrorKind {
    /// Whether the same call can work soon without the person doing anything.
    pub fn passes(self) -> bool {
        matches!(self, Self::NoCapacity | Self::RateLimited | Self::Paused | Self::RunLimit | Self::Unreachable)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServiceError {
    pub kind: ServiceErrorKind,
    /// The service's own words, for Show details. Never a key, a token or a link.
    pub message: String,
    /// The wait the service asked for.
    pub retry_after: Option<Duration>,
    /// What the box it is about runs, when that isn't the usual system: another one may work.
    pub system: Option<SandboxSystem>,
}

impl ServiceError {
    pub fn new(kind: ServiceErrorKind, message: impl Into<String>) -> Self {
        Self { kind, message: message.into(), retry_after: None, system: None }
    }

    pub fn about(self, system: SandboxSystem) -> Self {
        Self { system: system.unusual(), ..self }
    }

    /// The problem a person sees. `service` is the service's name.
    pub fn problem(&self, service: &str) -> Problem {
        let kind = super::services::named(service);
        let id = kind.as_ref().map(|kind| kind.id());
        let words = kind.filter(|kind| kind.browser_connect().is_some()).and_then(|_| self.approved_again(service));
        self.worded(service, words, id)
    }

    /// The same about a key the person just pasted, which is what they can change.
    pub fn problem_of_pasted_key(&self, service: &str) -> Problem {
        self.worded(service, None, None)
    }

    /// The words for a service that a person connects by approving Kybern: they never saw a key.
    fn approved_again(&self, service: &str) -> Option<(String, String)> {
        let again = "Connect it again in Settings → Sandboxes.";
        let (title, hint) = match self.kind {
            ServiceErrorKind::NotConnected => {
                return Some((format!("Connect {service} to use its sandboxes"), "Approve Kybern there once.".into()));
            }
            ServiceErrorKind::KeyRefused => (format!("{service} no longer accepts Kybern's connection"), again),
            ServiceErrorKind::KeyExpired => (format!("Kybern's connection to {service} has expired"), again),
            ServiceErrorKind::KeyLimited => {
                (format!("Kybern needs more access at {service}"), "Connect again and leave every permission on the page ticked.")
            }
            _ => return None,
        };
        Some((title, hint.into()))
    }

    fn worded(&self, service: &str, approve: Option<(String, String)>, id: Option<&str>) -> Problem {
        use ServiceErrorKind as K;
        let new_key = "Add a new key in Settings → Sandboxes.".to_string();
        let system = self.system.map_or("this system", SandboxSystem::name);
        let (kind, subject, title, hint) = match self.kind {
            K::NotConnected => (
                ProblemKind::SignedOut,
                subjects::NOT_CONNECTED,
                format!("Connect {service} to use its sandboxes"),
                "Add an API key in Settings → Sandboxes.".to_string(),
            ),
            K::KeyRefused => (ProblemKind::SignedOut, subjects::KEY_REFUSED, format!("{service} refused the API key"), new_key),
            K::KeyExpired => (ProblemKind::SignedOut, subjects::KEY_EXPIRED, format!("Your {service} API key has expired"), new_key),
            K::KeyLimited => (
                ProblemKind::SignedOut,
                subjects::KEY_LIMITED,
                format!("Your {service} API key can't do everything Kybern needs"),
                "Add a key with full access in Settings → Sandboxes.".to_string(),
            ),
            K::OutOfCredit => (
                ProblemKind::Permission,
                subjects::OUT_OF_CREDIT,
                format!("Your {service} account is out of credit"),
                format!("Add credit at {service}, then try again."),
            ),
            K::PlanLimit => (
                ProblemKind::Permission,
                subjects::PLAN_LIMIT,
                format!("Your {service} plan doesn't allow this"),
                format!("Delete a sandbox you don't need or change your plan at {service}, then try again."),
            ),
            K::SizeNotAllowed => (
                ProblemKind::Permission,
                subjects::PLAN_LIMIT,
                format!("Your {service} plan doesn't include this size"),
                format!("Choose another size, or change your plan at {service}."),
            ),
            K::SystemNotAllowed if self.system == Some(SandboxSystem::Iphone) => (
                ProblemKind::Permission,
                subjects::PLAN_LIMIT,
                format!("Your {service} plan doesn't include Macs"),
                format!("Change your plan at {service}, then try again."),
            ),
            K::SystemNotAllowed => (
                ProblemKind::Permission,
                subjects::PLAN_LIMIT,
                format!("Your {service} plan doesn't include {system}"),
                format!("Choose another system, or change your plan at {service}."),
            ),
            K::SystemLimit => (
                ProblemKind::Permission,
                subjects::PLAN_LIMIT,
                format!("{service} allows no more {system} sandboxes"),
                "Delete one you don't need, or choose another system.".to_string(),
            ),
            K::NoCapacity if self.system == Some(SandboxSystem::Iphone) => (
                ProblemKind::Offline,
                subjects::NO_CAPACITY,
                format!("No Mac is free at {service} right now"),
                "Try again in a few minutes.".to_string(),
            ),
            K::NoMac => (
                ProblemKind::NotFound,
                subjects::NO_MAC,
                format!("Save a Mac with Xcode at {service} first"),
                "Kybern starts iPhones from it.".to_string(),
            ),
            K::NoCapacity => match self.system {
                None => (
                    ProblemKind::Offline,
                    subjects::NO_CAPACITY,
                    format!("{service} has no free sandbox right now"),
                    "Try again in a few minutes.".to_string(),
                ),
                Some(_) => (
                    ProblemKind::Offline,
                    subjects::NO_CAPACITY,
                    format!("{service} can't start {system} right now"),
                    "Try again in a few minutes, or choose another system.".to_string(),
                ),
            },
            K::NoPlace => (
                ProblemKind::Permission,
                subjects::PLAN_LIMIT,
                format!("{service} can't run sandboxes for your account"),
                format!("Trying again won't help. Contact {service} support with the details."),
            ),
            K::RateLimited => (
                ProblemKind::Offline,
                subjects::RATE_LIMITED,
                format!("{service} is limiting requests right now"),
                "Wait a few minutes, then try again.".to_string(),
            ),
            K::Paused => (ProblemKind::Offline, subjects::ASLEEP, super::paused::title(service), "Send a message to wake it.".to_string()),
            K::RunLimit => (
                ProblemKind::Offline,
                subjects::RATE_LIMITED,
                super::paused::title(service),
                "It reached its longest run time, so try again later.".to_string(),
            ),
            K::BoxGone => (
                ProblemKind::NotFound,
                subjects::BOX_GONE,
                format!("This sandbox no longer exists at {service}"),
                "The conversation is kept.".to_string(),
            ),
            K::NotOurs => (
                ProblemKind::InvalidInput,
                subjects::BOX_UNAVAILABLE,
                "Kybern can't use this sandbox".to_string(),
                "It wasn't created by Kybern on this computer, so Kybern leaves it alone.".to_string(),
            ),
            K::Unsupported => (
                ProblemKind::InvalidInput,
                subjects::UNSUPPORTED,
                format!("{service} can't do this"),
                "Start a new thread with another service.".to_string(),
            ),
            K::NoSignIns => (
                ProblemKind::SignedOut,
                subjects::AGENT_SIGNED_OUT,
                format!("{service} has no sign-in for this agent"),
                format!("Connect the agent at {service}, or sign in to it in Kybern."),
            ),
            K::Unreachable => (
                ProblemKind::Offline,
                subjects::UNREACHABLE,
                format!("{service} can't be reached"),
                "Check your connection, then try again.".to_string(),
            ),
            K::NameTaken | K::Other => (
                ProblemKind::Internal,
                subjects::NOT_READY,
                format!("{service} couldn't do this"),
                "Try again, and report the details if it keeps happening.".to_string(),
            ),
        };
        let fix = if approve.is_some() { "Connect again" } else { "Add a new key" };
        let (title, hint) = approve.unwrap_or((title, hint));
        let problem = Problem::new(kind, super::told_by_a_service(&self.message)).with_subject(subject).with_copy(title, hint);
        let action = match self.kind {
            K::NotConnected => super::settings_action(&format!("Connect {service}")),
            K::KeyRefused | K::KeyExpired | K::KeyLimited => super::settings_action(fix),
            // The client knows the page.
            K::NoMac => {
                let show = ProblemAction::new("install_tool", "Show how").with_params(serde_json::json!({ "tool": "mac-with-xcode" }));
                return problem.with_action(show);
            }
            _ => return problem,
        };
        // Clients open the sheet of this service.
        problem.with_action(match id {
            Some(id) => action.with_params(serde_json::json!({ "service": id })),
            None => action,
        })
    }
}

impl fmt::Display for ServiceError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.message)
    }
}

impl std::error::Error for ServiceError {}
