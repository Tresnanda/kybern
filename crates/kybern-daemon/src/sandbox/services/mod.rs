//! The sandbox services Kybern knows, and the account connected at each.
//!
//! `boat` and `instabox` turn [`SandboxService`] into one service's own API over the shared `http`. `known` keeps
//! Kybern from touching a box its store doesn't have. `connect` holds the API keys and the methods clients call,
//! and `browser` gets a key without one to copy, from a service that has a page for it (`instabox_claim`).

mod boat;
pub mod browser;
pub mod connect;
pub(in crate::sandbox) mod http;
mod instabox;
mod instabox_claim;
mod known;

#[cfg(test)]
mod boat_tests;
#[cfg(test)]
mod browser_tests;
#[cfg(test)]
mod connect_tests;
#[cfg(test)]
mod fake;
#[cfg(test)]
mod instabox_macs_tests;
#[cfg(test)]
mod instabox_tests;
#[cfg(test)]
mod live_tests;

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::sync::Mutex;
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use kybern_protocol::{ProviderKind, SandboxBoxState};
use uuid::Uuid;

use self::http::{Failure, FailureKind};
use super::service::{BOX_LABEL, BoxCommand, BoxInfo, BoxSpec, CommandOutput, SandboxServiceKind, ServiceError, ServiceErrorKind as Kind};

/// The label of a box made with the service's own agent sign-ins. Its value names the agents, or is [`ALL_SIGN_INS`].
const SIGN_INS_LABEL: &str = "kybern-sign-ins";
/// Whatever the account has: which agents that are, only the box shows.
const ALL_SIGN_INS: &str = "all";

/// Every service, in the order clients list them.
pub fn kinds() -> Vec<Box<dyn SandboxServiceKind>> {
    vec![Box::new(boat::BoatKind::default()), Box::new(instabox::InstaboxKind::default())]
}

/// The service with this name.
pub fn named(name: &str) -> Option<Box<dyn SandboxServiceKind>> {
    kinds().into_iter().find(|kind| kind.name() == name)
}

/// The service's own spelling of its name; its id for one this version doesn't know.
pub fn name(id: &str) -> &str {
    kinds().iter().find(|kind| kind.id() == id).map_or(id, |kind| kind.name())
}

impl From<Failure> for ServiceError {
    fn from(failure: Failure) -> Self {
        let kind = match failure.kind {
            FailureKind::KeyRefused => Kind::KeyRefused,
            FailureKind::KeyExpired => Kind::KeyExpired,
            FailureKind::KeyLimited => Kind::KeyLimited,
            FailureKind::OutOfCredit => Kind::OutOfCredit,
            FailureKind::PlanLimit => Kind::PlanLimit,
            FailureKind::SizeNotAllowed => Kind::SizeNotAllowed,
            FailureKind::SystemNotAllowed => Kind::SystemNotAllowed,
            FailureKind::SystemLimit => Kind::SystemLimit,
            FailureKind::NoCapacity => Kind::NoCapacity,
            FailureKind::NoPlace => Kind::NoPlace,
            FailureKind::RateLimited => Kind::RateLimited,
            FailureKind::Paused => Kind::Paused,
            FailureKind::RunLimit => Kind::RunLimit,
            FailureKind::BoxGone => Kind::BoxGone,
            FailureKind::Unreachable => Kind::Unreachable,
            FailureKind::Conflict | FailureKind::Rejected => Kind::Other,
        };
        Self { retry_after: failure.retry_after, ..Self::new(kind, failure.message) }
    }
}

/// The boxes of one account that were seen to carry Kybern's label.
#[derive(Default)]
struct Ours(Mutex<HashSet<String>>);

impl Ours {
    fn has(&self, id: &str) -> bool {
        self.0.lock().unwrap().contains(id)
    }

    /// Refuse a box whose labels don't say it is Kybern's.
    fn check(&self, id: &str, labels: &BTreeMap<String, String>) -> Result<(), ServiceError> {
        if label_of(labels).is_none() {
            self.0.lock().unwrap().remove(id);
            return Err(ServiceError::new(Kind::NotOurs, "Kybern didn't create this sandbox, so it leaves it alone."));
        }
        self.0.lock().unwrap().insert(id.to_string());
        Ok(())
    }
}

fn label_of(labels: &BTreeMap<String, String>) -> Option<Uuid> {
    labels.get(BOX_LABEL)?.parse().ok()
}

fn labels_for(spec: &BoxSpec) -> BTreeMap<String, String> {
    let mut labels = spec.labels.clone();
    labels.insert(BOX_LABEL.into(), spec.id.to_string());
    labels
}

fn sign_ins_label(agents: &BTreeSet<ProviderKind>) -> String {
    agents.iter().map(|agent| agent.as_str()).collect::<Vec<_>>().join(".")
}

/// [`BoxInfo::service_sign_ins`] from the box's labels.
fn sign_ins_of(labels: &BTreeMap<String, String>) -> Option<BTreeSet<ProviderKind>> {
    match labels.get(SIGN_INS_LABEL).map(String::as_str) {
        Some(ALL_SIGN_INS) => None,
        Some(agents) => {
            Some(ProviderKind::ALL.iter().copied().filter(|kind| agents.split('.').any(|agent| agent == kind.as_str())).collect())
        }
        None => Some(BTreeSet::new()),
    }
}

/// A box the service has no trace of.
fn gone(id: &str, work_dir: &str) -> BoxInfo {
    BoxInfo {
        running_since: None,
        id: id.into(),
        kybern_id: None,
        name: String::new(),
        state: SandboxBoxState::Gone,
        size: None,
        work_dir: work_dir.into(),
        service_sign_ins: Some(BTreeSet::new()),
    }
}

/// The plan and how many boxes it allows, such as "Trial, up to 2 sandboxes at once".
fn plan_text(plan: Option<&str>, most: Option<u32>, when: &str) -> Option<String> {
    let mut letters = plan?.chars();
    let plan = format!("{}{}", letters.next()?.to_uppercase(), letters.as_str());
    Some(match most {
        Some(1) => format!("{plan}, 1 sandbox {when}"),
        Some(most) => format!("{plan}, up to {most} sandboxes {when}"),
        None => plan,
    })
}

/// Refuse a command that is empty or that the service would end before its own time limit.
fn too_long(service: &str, command: &BoxCommand, longest: Duration) -> Result<(), ServiceError> {
    if command.argv.is_empty() {
        return Err(ServiceError::new(Kind::Other, "There is no command to run."));
    }
    if command.timeout.is_some_and(|timeout| timeout > longest) {
        let minutes = longest.as_secs() / 60;
        let message = format!("{service} runs a command for {minutes} minutes at most. Start a longer one in the background.");
        return Err(ServiceError::new(Kind::Unsupported, message));
    }
    Ok(())
}

/// A command's input as the text both services take.
struct Input {
    text: Option<String>,
    /// It is base64: the bytes weren't text.
    encoded: bool,
}

fn shell_input(service: &str, stdin: &[u8], longest: usize) -> Result<Input, ServiceError> {
    let (text, encoded) = match std::str::from_utf8(stdin) {
        Ok("") => return Ok(Input { text: None, encoded: false }),
        Ok(text) => (text.to_string(), false),
        Err(_) => (BASE64.encode(stdin), true),
    };
    if text.len() > longest {
        let message = format!("{service} gives a command {} KB of input at most.", longest / 1000);
        return Err(ServiceError::new(Kind::Unsupported, message));
    }
    Ok(Input { text: Some(text), encoded })
}

/// How a command ended: 124 for one that ran out of time, as `timeout` has it.
fn command_status(code: Option<i32>, timed_out: bool, cut: bool, stdout: String, stderr: String) -> CommandOutput {
    let status = if timed_out { 124 } else { code.unwrap_or(255) };
    CommandOutput { status, stdout: stdout.into_bytes(), stderr: stderr.into_bytes(), cut }
}
