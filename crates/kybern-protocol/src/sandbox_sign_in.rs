//! Agent sign-ins for sandboxes: one per agent, used by every sandbox on every service, beside the ones people have at
//! a sandbox service itself. A service's own is used first ([`SandboxSignInPreference`]).
//!
//! They are kept apart from the accounts of [`crate::ProviderSettings`]: nothing here signs a normal account in or out.
//! A client sees which agent is signed in, when that ends if it is known, and where it came from. Tokens and keys only
//! ever travel towards the daemon ([`SecretText`]) and from the home machine to a box ([`SandboxAgentLogin`]).

use chrono::{DateTime, Utc};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::methods::{Empty, Method};
use crate::rpc::Problem;
use crate::{BorrowedLogin, ProjectId, ProviderKind, ProviderModel, Scope};

/// The agents a sandbox can run, in the order they are offered.
pub const SANDBOX_AGENTS: [ProviderKind; 7] = [
    ProviderKind::ClaudeCode,
    ProviderKind::Codex,
    ProviderKind::Cursor,
    ProviderKind::Opencode,
    ProviderKind::Pi,
    ProviderKind::Omp,
    ProviderKind::Antigravity,
];

/// `ProblemAction.id`: open the sandbox sign-in of the agent in `params.agent`.
pub const SANDBOX_SIGN_IN_ACTION: &str = "sandbox_sign_in";

/// Text that must not be shown: `Debug` prints nothing of it.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(transparent)]
pub struct SecretText(pub String);

impl std::fmt::Debug for SecretText {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("SecretText(<redacted>)")
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SandboxSignInStatus {
    SignedIn,
    /// It was signed in and that ended.
    Expired,
    SignedOut,
}

/// Where a sandbox sign-in comes from.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SandboxSignInSource {
    /// Made for sandboxes in the browser: `claude setup-token`, or a Google sign-in for Antigravity.
    Browser {
        /// The email address of the Google account.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        account: Option<String>,
    },
    /// A token the user made with `claude setup-token` before and pasted. Only its form was checked, and nobody knows when
    /// it ends, so `expires_at` is absent: a turn that is refused is what tells.
    SetupToken,
    /// An API key, given to the agent in this environment variable.
    ApiKey { variable: String },
    /// An account signed in on this machine (`default` is the terminal login). Sandboxes borrow it for a short time.
    Account { account: String },
}

/// How an agent can be signed in for sandboxes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SandboxSignInMethod {
    Browser,
    /// Paste a token that `claude setup-token` printed (`sandbox.sign_ins.set_key`).
    SetupToken,
    ApiKey,
    Account,
}

/// Which sign-in an agent uses in sandboxes.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SandboxSignInPreference {
    /// The sandbox service's own where it has one, else Kybern's.
    #[default]
    Automatic,
    /// Always Kybern's, also where the service has one.
    Kybern,
}

/// One of the two sign-ins an agent can have in a sandbox. It names the source and never carries anything secret.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SandboxSignInFrom {
    /// The one the user has at the sandbox service.
    Service,
    /// The one Kybern keeps for sandboxes.
    Kybern,
}

/// Whose sign-in an agent uses in a new sandbox.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SandboxSignInThrough {
    /// The one the user has at the sandbox service.
    Service,
    /// The one of this [`SandboxSignIn`].
    Kybern,
    /// Neither has one.
    Nobody,
}

/// One agent at one connected sandbox service.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxServiceSignIn {
    /// The service's id.
    pub service: String,
    /// What a new sandbox there uses, as far as it is known. By the GitHub switch for all sandboxes: a project with its own
    /// can differ where the service's sign-ins bring a GitHub login (`SandboxServiceInfo.sign_ins_bring_others`).
    pub through: SandboxSignInThrough,
    /// Whether the service has a sign-in for this agent. Absent: it doesn't tell, so the next new sandbox finds out. Don't
    /// stop a thread for a missing sign-in then.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service_has: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxSignIn {
    pub agent: ProviderKind,
    /// Of Kybern's own sign-in. `services` says what each service has.
    pub status: SandboxSignInStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<SandboxSignInSource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<DateTime<Utc>>,
    /// What this agent offers, the best one first.
    pub methods: Vec<SandboxSignInMethod>,
    /// The variables an API key can be for, when `methods` has `api_key`. The first is the usual one.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub key_variables: Vec<String>,
    #[serde(default)]
    pub prefer: SandboxSignInPreference,
    /// Every connected sandbox service that can run this agent.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub services: Vec<SandboxServiceSignIn>,
    /// The models the agent's driver offered in the last sandbox that said, with the sign-in it has now; the same shape
    /// as `ProviderStatus::models`. Absent until a sandbox reported them: asking never wakes or makes one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub models: Option<Vec<ProviderModel>>,
    /// The id in `models` that the agent uses when none is chosen.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_model: Option<String>,
    /// The same by sign-in, for a client that offers both ([`crate::SandboxRequest::sign_in`]). Only while Kybern and a
    /// service each have one: two accounts can have different models.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub models_by: Vec<SandboxSignInModels>,
}

/// What an agent offered in a sandbox with one of its sign-ins.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxSignInModels {
    /// With the sign-in at this service. Absent: with Kybern's.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service: Option<String>,
    pub models: Vec<ProviderModel>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_model: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxSignInsResult {
    pub sign_ins: Vec<SandboxSignIn>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SandboxSignInPhase {
    Starting,
    /// A page is ready to open.
    Waiting,
    /// A pasted code or a plan is being checked.
    Checking,
    /// The account has several plans, and `plans` says which: go on with `choose_plan`.
    Choosing,
    SignedIn,
    /// `problem` says why.
    Failed,
    Canceled,
}

/// One browser sign-in while it runs, and for a few minutes after.
#[derive(Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxSignInFlow {
    pub id: String,
    pub agent: ProviderKind,
    pub phase: SandboxSignInPhase,
    /// The page for a browser on any computer. It ends with a code to send back with `submit_code`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page: Option<String>,
    /// The page that finishes by itself. It only works in a browser on the machine this daemon runs on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_page: Option<String>,
    /// The last code didn't work; another one is awaited. `page` can be a new one then, and only its code works.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub code_rejected: bool,
    /// While `phase` is `choosing`: the plans, as their maker names them.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub plans: Vec<String>,
    /// The sign-in is given up then.
    pub expires_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub problem: Option<Problem>,
}

/// The pages carry one-time values, so they stay out of `Debug`.
impl std::fmt::Debug for SandboxSignInFlow {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SandboxSignInFlow")
            .field("id", &self.id)
            .field("agent", &self.agent)
            .field("phase", &self.phase)
            .field("code_rejected", &self.code_rejected)
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxSignInAgentParams {
    pub agent: ProviderKind,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxSignInFlowParams {
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxSignInCodeParams {
    pub id: String,
    pub code: SecretText,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxSignInPlanParams {
    pub id: String,
    /// Its place in `SandboxSignInFlow.plans`, from 0.
    pub plan: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxSignInKeyParams {
    pub agent: ProviderKind,
    /// One of the agent's `key_variables`; the first when it is left out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub variable: Option<String>,
    /// As it was pasted. For Claude Code also a token of `claude setup-token`: what it is, is seen from the text, and
    /// line breaks, spaces and the `export …=` before it are taken off.
    pub key: SecretText,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxSignInAccountParams {
    pub agent: ProviderKind,
    /// An account of this machine (`default` is the terminal login). Left out: whichever is the agent's default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxSignInPreferParams {
    pub agent: ProviderKind,
    pub prefer: SandboxSignInPreference,
}

macro_rules! sign_in_method {
    ($ty:ident, $name:literal, $scope:expr, $params:ty, $result:ty) => {
        pub struct $ty;
        impl Method for $ty {
            const NAME: &'static str = $name;
            const SCOPE: Option<Scope> = $scope;
            type Params = $params;
            type Result = $result;
        }
    };
}

sign_in_method!(SandboxSignInsList, "sandbox.sign_ins.list", Some(Scope::OrchestrationRead), Empty, SandboxSignInsResult);
// These store a credential on the daemon's machine, so paired devices can't call them, as with the accounts.
sign_in_method!(SandboxSignInStart, "sandbox.sign_ins.start", Some(Scope::AccountsWrite), SandboxSignInAgentParams, SandboxSignInFlow);
sign_in_method!(SandboxSignInGet, "sandbox.sign_ins.get", Some(Scope::AccountsWrite), SandboxSignInFlowParams, SandboxSignInFlow);
sign_in_method!(
    SandboxSignInSubmitCode,
    "sandbox.sign_ins.submit_code",
    Some(Scope::AccountsWrite),
    SandboxSignInCodeParams,
    SandboxSignInFlow
);
sign_in_method!(
    SandboxSignInChoosePlan,
    "sandbox.sign_ins.choose_plan",
    Some(Scope::AccountsWrite),
    SandboxSignInPlanParams,
    SandboxSignInFlow
);
sign_in_method!(SandboxSignInCancel, "sandbox.sign_ins.cancel", Some(Scope::AccountsWrite), SandboxSignInFlowParams, SandboxSignInFlow);
sign_in_method!(SandboxSignInSetKey, "sandbox.sign_ins.set_key", Some(Scope::AccountsWrite), SandboxSignInKeyParams, SandboxSignIn);
sign_in_method!(
    SandboxSignInUseAccount,
    "sandbox.sign_ins.use_account",
    Some(Scope::AccountsWrite),
    SandboxSignInAccountParams,
    SandboxSignIn
);
sign_in_method!(SandboxSignInPrefer, "sandbox.sign_ins.prefer", Some(Scope::AccountsWrite), SandboxSignInPreferParams, SandboxSignIn);
sign_in_method!(SandboxSignInRemove, "sandbox.sign_ins.remove", Some(Scope::AccountsWrite), SandboxSignInAgentParams, SandboxSignIn);

/// A [`SandboxSignInFlow`] moved on. Sent to clients that may start one.
pub const SANDBOX_SIGN_IN_CHANGED_NOTIFICATION: &str = "sandbox.sign_ins.changed";

// ---- the user's GitHub login ----

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SandboxGithubSource {
    /// The GitHub CLI's own login on this machine, read when it is needed.
    Gh,
    /// A token pasted for sandboxes, which can be limited to some repositories. It is used before the CLI's.
    Token,
}

/// Whether sandboxes get the user's GitHub login, so `git push` and `gh` work in them.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxGithub {
    /// What a sandbox gets if it starts now: the switch is on and there is a login.
    pub enabled: bool,
    /// The switch for all sandboxes. Absent: on when there is a login.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub setting: Option<bool>,
    /// The asked project's own switch, which wins.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_setting: Option<bool>,
    /// The GitHub host the login is for. Absent: the asked project's origin isn't on GitHub.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<SandboxGithubSource>,
    /// Why there is no login, or that GitHub refused it. A sandbox starts without one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub problem: Option<Problem>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxGithubGetParams {
    /// Answer for this project: its origin's host and its own switch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<ProjectId>,
    /// Ask GitHub whether it still takes the login.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub check: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxGithubSetParams {
    /// Only for this project. Left out: for all sandboxes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<ProjectId>,
    /// Absent: a project follows the switch for all, and that one is on when there is a login.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxGithubTokenParams {
    /// A token for github.com.
    pub token: SecretText,
}

sign_in_method!(SandboxGithubGet, "sandbox.github.get", Some(Scope::OrchestrationRead), SandboxGithubGetParams, SandboxGithub);
sign_in_method!(SandboxGithubSet, "sandbox.github.set", Some(Scope::AccountsWrite), SandboxGithubSetParams, SandboxGithub);
sign_in_method!(SandboxGithubSetToken, "sandbox.github.set_token", Some(Scope::AccountsWrite), SandboxGithubTokenParams, SandboxGithub);
sign_in_method!(SandboxGithubRemoveToken, "sandbox.github.remove_token", Some(Scope::AccountsWrite), Empty, SandboxGithub);

// ---- between the home machine and a box ----

/// `box.sign_in`: what `agent` runs with in this box from now on. Several threads can share a box, so it can hold the
/// sign-ins of several agents; each agent process gets its own and no other. Everything in one box can still read
/// everything else there: the box is the boundary, not the thread.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct BoxSignInParams {
    pub agent: ProviderKind,
    pub sign_in: BoxAgentSignIn,
}

/// `BoxRequest.params` when a box asks for a sign-in again (`renew_sign_in`). The answer is a [`BoxAgentSignIn`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct BoxRenewSignIn {
    pub agent: ProviderKind,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum BoxAgentSignIn {
    Login {
        login: SandboxAgentLogin,
    },
    /// The sandbox service's own sign-in, which is in the box already.
    Service,
    /// No thread in the box uses this agent any more, or its sign-in was taken away.
    Gone,
}

/// `box.git`: what git and `gh` in this box work with. It replaces what was sent before.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct BoxGitParams {
    /// Who commits are by, from the home machine's git configuration of the project.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author_email: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub github: Option<BoxGithubLogin>,
    /// The box has no login for the project's origin, so its pushes there are made by the home machine.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub push_through_home: bool,
    /// The same for the repositories of a group, by member path: those named here push through the home machine.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub members_through_home: Vec<String>,
    /// Changes when the home machine's settings for new sessions did. As with a changed login, idle sessions end, and
    /// the next message starts them anew.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sessions: Option<String>,
}

/// The user's GitHub login, for one host.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct BoxGithubLogin {
    /// `github.com`, or the host of a GitHub Enterprise server.
    pub host: String,
    pub token: SecretText,
}

sign_in_method!(BoxGit, "box.git", Some(Scope::OrchestrationOperate), BoxGitParams, Empty);

sign_in_method!(BoxSignIn, "box.sign_in", Some(Scope::OrchestrationOperate), BoxSignInParams, Empty);

/// `box.sign_in_now`: whether an agent's sign-in that renews itself in the box is still the one `known` stands for.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct BoxSignInNowParams {
    pub agent: ProviderKind,
    /// A digest of the part that renews it.
    pub known: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct BoxSignInNowResult {
    /// What the agent has now, when that is another one. The home machine trusts nothing in it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub login: Option<SecretText>,
}

sign_in_method!(BoxSignInNow, "box.sign_in_now", Some(Scope::OrchestrationOperate), BoxSignInNowParams, BoxSignInNowResult);

/// What the home machine gives a box for its agent. It stays in the box daemon's memory and goes into the agent
/// process's environment or over the agent's own connection. Only [`Self::Google`] is written to a file.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SandboxAgentLogin {
    /// An access token without the part that renews it.
    Token {
        login: BorrowedLogin,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        expires_at: Option<DateTime<Utc>>,
    },
    ApiKey {
        variable: String,
        key: SecretText,
    },
    /// A Google sign-in made for sandboxes, as Antigravity keeps it. It renews itself, so it is in the agent's own file in
    /// the box for as long as a thread there uses the agent.
    Google {
        login: SecretText,
    },
}

impl std::fmt::Debug for SandboxAgentLogin {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Token { login, .. } => write!(f, "SandboxAgentLogin::Token({login:?})"),
            Self::ApiKey { variable, .. } => write!(f, "SandboxAgentLogin::ApiKey({variable})"),
            Self::Google { .. } => f.write_str("SandboxAgentLogin::Google"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn debug_shows_no_secret() {
        let shown = [
            format!("{:?}", SandboxSignInKeyParams { agent: ProviderKind::Cursor, variable: None, key: SecretText("SENTINEL".into()) }),
            format!("{:?}", SandboxSignInCodeParams { id: "1".into(), code: SecretText("SENTINEL".into()) }),
            format!("{:?}", SandboxAgentLogin::ApiKey { variable: "CURSOR_API_KEY".into(), key: SecretText("SENTINEL".into()) }),
            format!("{:?}", SandboxAgentLogin::Google { login: SecretText("SENTINEL".into()) }),
            format!("{:?}", BoxSignInNowResult { login: Some(SecretText("SENTINEL".into())) }),
            format!(
                "{:?}",
                SandboxAgentLogin::Token {
                    login: BorrowedLogin::Claude { access_token: "SENTINEL".into(), expires_at_ms: None },
                    expires_at: None
                }
            ),
            format!(
                "{:?}",
                SandboxSignInFlow {
                    id: "1".into(),
                    agent: ProviderKind::ClaudeCode,
                    phase: SandboxSignInPhase::Waiting,
                    page: Some("https://claude.ai/SENTINEL".into()),
                    local_page: Some("https://claude.ai/SENTINEL".into()),
                    code_rejected: false,
                    plans: vec![],
                    expires_at: Utc::now(),
                    problem: None,
                }
            ),
        ];
        assert!(shown.iter().all(|text| !text.contains("SENTINEL")), "{shown:?}");
    }
}
