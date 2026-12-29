//! The MCP gateway: one list of MCP servers for every harness, with the sign-ins held by Kybern.
//!
//! Each machine keeps its own list in its `settings.json` (`Settings::mcp_gateway`). Agents reach every
//! server through the daemon's relay at `/mcp/up/<name>` with a per-session token; a server's own
//! credentials (OAuth grants, secret headers and env values) stay in the daemon's secret store.
use std::collections::BTreeMap;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::ProviderKind;

/// The longest server name (T3 Code's limit).
pub const MCP_SERVER_NAME_MAX: usize = 48;
/// The most servers one machine's list holds.
pub const MCP_MAX_SERVERS: usize = 30;
/// The prefix no server name may take: Kybern's own servers use it.
pub const MCP_RESERVED_PREFIX: &str = "kybern";
/// Where the relay serves each route: `/mcp/up/<route name>`.
pub const MCP_GATEWAY_PATH_PREFIX: &str = "/mcp/up/";

/// Whether `name` can name a gateway server: a lowercase letter, then lowercase letters, digits, `-` and
/// `_`, at most [`MCP_SERVER_NAME_MAX`] characters, not starting with `kybern`.
pub fn valid_mcp_server_name(name: &str) -> bool {
    let mut bytes = name.bytes();
    matches!(bytes.next(), Some(b'a'..=b'z'))
        && name.len() <= MCP_SERVER_NAME_MAX
        && bytes.all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'-' | b'_'))
        && !name.starts_with(MCP_RESERVED_PREFIX)
}

fn yes() -> bool {
    true
}

fn is_true(value: &bool) -> bool {
    *value
}

fn is_false(value: &bool) -> bool {
    !*value
}

/// The gateway's settings on one machine. Not shared between machines (D5).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct McpGatewaySettings {
    /// The switch at the top of Settings → Tools. Off by default.
    pub enabled: bool,
    /// This machine's servers, by name. Changed only through `mcp.servers.save` and `mcp.servers.remove`.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub servers: BTreeMap<String, McpServer>,
    /// Per-project choices, by project id, then server name.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub projects: BTreeMap<String, BTreeMap<String, McpSelection>>,
    /// Per-thread choices, by thread id, then server name. They win over the project's.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub threads: BTreeMap<String, BTreeMap<String, McpSelection>>,
    /// The Coordinator's old allow-list (`coordinator_mcp_servers`) was carried into the selections (D13).
    #[serde(skip_serializing_if = "is_false")]
    pub coordinator_folded: bool,
}

impl McpGatewaySettings {
    pub fn is_empty(&self) -> bool {
        self == &Self::default()
    }
}

/// One server in a machine's list.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct McpServer {
    pub transport: McpTransport,
    /// Off keeps the server in the list without giving it to any session.
    #[serde(default = "yes", skip_serializing_if = "is_true")]
    pub enabled: bool,
    /// "Available to my other machines" (D6). On by default.
    #[serde(default = "yes", skip_serializing_if = "is_true")]
    pub share_with_machines: bool,
    /// Whether agents in sandboxes may use it, through this machine. Left out: a server on the internet yes, a program
    /// or an address of the user's own network no, because a sandbox could reach what that server can.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub in_sandboxes: Option<bool>,
    /// Stdio servers only: one process for the project, or one per session (D4).
    #[serde(default, skip_serializing_if = "McpProcessMode::is_shared")]
    pub process: McpProcessMode,
    /// An OAuth client registered with the server by hand. Absent: discovery and dynamic registration.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub oauth: Option<McpOAuthConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_account: Option<String>,
    /// The sign-ins this server has, without their secrets (D10).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub accounts: Vec<McpAccount>,
}

/// How Kybern reaches a server.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum McpTransport {
    /// A command Kybern starts. `env` values may name variables as `${NAME}`, `${NAME:-default}` or `${env:NAME}`.
    Stdio {
        command: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        args: Vec<String>,
        /// The folder it starts in. Absent: the project's folder.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cwd: Option<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        env: Vec<McpVariable>,
    },
    /// A Streamable HTTP server.
    Http {
        url: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        headers: Vec<McpVariable>,
    },
}

impl McpTransport {
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Stdio { .. } => "stdio",
            Self::Http { .. } => "http",
        }
    }
}

/// An env value or header. A secret one is kept in the daemon's secret store: settings keep `value`
/// empty with `value_redacted`, and a client that sends it back that way keeps the stored value.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct McpVariable {
    pub name: String,
    #[serde(default)]
    pub value: String,
    /// Shown hidden and stored outside settings.json.
    #[serde(default, skip_serializing_if = "is_false")]
    pub secret: bool,
    /// The value is in the secret store; `value` is empty.
    #[serde(default, skip_serializing_if = "is_false")]
    pub value_redacted: bool,
}

/// A value that may be kept in the secret store, like [`McpVariable`]'s.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize, JsonSchema)]
pub struct McpSecretValue {
    #[serde(default)]
    pub value: String,
    #[serde(default, skip_serializing_if = "is_false")]
    pub value_redacted: bool,
}

/// How Kybern signs in to an HTTP server with OAuth (T3's `McpClientOAuth`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum McpOAuthConfig {
    /// Discovery and dynamic client registration, the same as no `oauth` at all.
    Automatic,
    /// A client the user registered with the server themselves.
    Manual {
        client_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        client_secret: Option<McpSecretValue>,
        /// Pins where the sign-in may go; a client secret is only ever sent there.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        issuer: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        token_endpoint: Option<String>,
    },
}

/// Stdio servers: one process shared by the project's sessions, or one per session (D4).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum McpProcessMode {
    #[default]
    Shared,
    PerSession,
}

impl McpProcessMode {
    pub fn is_shared(&self) -> bool {
        *self == Self::Shared
    }
}

/// The id of a server's first account. Its sign-in and secret values are kept under the names a server without
/// accounts uses, so a server signed in before accounts existed keeps its sign-in as this account.
pub const MCP_FIRST_ACCOUNT: &str = "a1";

/// One account of a server: an OAuth sign-in or a set of secret header values (D10), without its secrets.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct McpAccount {
    pub id: String,
    /// What people see; the issuer's email or name at first, renamable.
    pub label: String,
    /// What the issuer said about it (an email or a name), when it said anything.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identity: Option<String>,
    /// A set of the server's secret header values rather than a sign-in (`mcp.accounts.add`).
    #[serde(default, skip_serializing_if = "is_false")]
    pub values: bool,
}

/// A project's or thread's choice for one server.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct McpSelection {
    /// Turn the server on or off here. Absent: as the level above says.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    /// The account to use here (D10).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
    /// Use the server on this machine instead of the local one of the same name (D7).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    /// Give the agent every account or host under its own name (D7, D10).
    #[serde(skip_serializing_if = "is_false")]
    pub use_both: bool,
}

/// What a server looks like right now, for its card.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum McpServerStatus {
    /// Reachable, signed in where it needs a sign-in, or its process runs.
    Connected,
    NeedsSignIn,
    Failed,
    /// A stdio server no session uses now.
    NotRunning,
    /// Switched off in the list.
    Off,
    /// Not checked yet.
    Unknown,
}

/// A project's or thread's view of one server, for the per-project and per-thread switches.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct McpServerScope {
    /// What sessions here get.
    pub enabled: bool,
    /// What the level above says (the list for a project, the project for a thread).
    pub inherited: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selection: Option<McpSelection>,
    /// The account sessions here use: this level's choice, the level above's, the server's default, else its first.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
}

/// One server in `mcp.servers.list`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct McpServerEntry {
    pub name: String,
    /// Its settings, with secret values redacted.
    pub server: McpServer,
    pub status: McpServerStatus,
    /// Kybern holds a usable OAuth sign-in for it (its default account's).
    #[serde(default, skip_serializing_if = "is_false")]
    pub signed_in: bool,
    /// It offers an OAuth sign-in. Optional while it answers without one: only `needs_sign_in` requires it.
    #[serde(default, skip_serializing_if = "is_false")]
    pub can_sign_in: bool,
    /// Accounts whose OAuth sign-in Kybern no longer holds: each needs signing in again.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub signed_out_accounts: Vec<String>,
    /// What to fix, when it can't be used (a missing variable, a failed start).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub problem: Option<crate::rpc::Problem>,
    /// Set when the list was asked for a project or thread.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<McpServerScope>,
}

/// `mcp.servers.list`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct McpServersListParams {
    /// Check each HTTP server's address and sign-in (at most every 10 s). Without it, only what is known.
    #[serde(default)]
    pub probe: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<crate::ProjectId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<crate::ThreadId>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct McpServersListResult {
    /// The switch.
    pub enabled: bool,
    pub servers: Vec<McpServerEntry>,
    /// This machine's name, for "Sign in on <machine>".
    #[serde(default)]
    pub machine_name: String,
    /// "From your other machines": what each member of the machine network shares, as last heard (D5–D9).
    /// Machines on a version without the feature share nothing and are not listed.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub peers: Vec<McpPeerServerEntry>,
}

/// One server another machine shares with this one (`peer.mcp.servers`, design §9). Only what this machine
/// shows and routes by: never an address, a header, an env value or a token (D9).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct McpSharedServer {
    pub name: String,
    /// `stdio` or `http`.
    pub transport: String,
    pub status: McpServerStatus,
    /// The labels of its accounts (D10).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub accounts: Vec<String>,
    #[serde(default, skip_serializing_if = "McpProcessMode::is_shared")]
    pub process: McpProcessMode,
}

/// A server on another machine, for Settings → Tools' "From your other machines" and the machine picker.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct McpPeerServerEntry {
    pub machine_id: crate::MachineId,
    pub machine_name: String,
    /// A session is open with the machine now. Offline machines' servers are left out of new sessions (D8).
    pub online: bool,
    pub server: McpSharedServer,
    /// The name agents get for it in the project or thread the list was asked for (`github`, or
    /// `github-<machine>` with Use both); absent when they don't get it there, or no scope was asked for.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub route: Option<String>,
    /// This machine's list has a server of the same name: it wins unless a project's or thread's `host`
    /// picks this machine (D7).
    #[serde(default, skip_serializing_if = "is_false")]
    pub also_local: bool,
}

/// `peer.mcp.servers`: what this machine shares with the one asking.
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct PeerMcpServersResult {
    pub servers: Vec<McpSharedServer>,
}

/// `peer.mcp.open`: one MCP request of another machine's agent session for a server this machine shares.
/// The request body follows as stream data (`peer.mcp.data`), ended by an empty text frame; the answer comes
/// back the same way: a text frame with the head (`{"status":200,"headers":[[k,v]]}`), then the body, which
/// stays open for an event stream.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PeerMcpOpenParams {
    pub stream_id: u64,
    /// The server's name in this machine's list.
    pub server: String,
    /// `POST`, `GET` or `DELETE`.
    pub method: String,
    /// The MCP request headers (`accept`, `content-type`, `last-event-id`, `mcp-*`); anything else is dropped.
    #[serde(default)]
    pub headers: Vec<(String, String)>,
    /// The calling machine's agent session: MCP sessions and processes on this machine belong to it alone.
    pub session: String,
}

/// `peer.mcp.release`: the calling machine's agent session ended; what it held here stops.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PeerMcpReleaseParams {
    pub session: String,
}

/// `mcp.servers.save`: add a server, or replace one (`previous_name` renames it).
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct McpServerSaveParams {
    pub name: String,
    pub server: McpServer,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_name: Option<String>,
}

/// `mcp.servers.remove`, `mcp.signout`, `mcp.check`.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct McpServerNameParams {
    pub name: String,
}

/// `mcp.signin`: start a sign-in, or finish one with the address the browser ended on.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct McpSignInParams {
    pub name: String,
    /// Sign this account in again. Absent: the server's default account (its first, for a server without one).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
    /// Add an account: the same sign-in, kept next to the others (D10).
    #[serde(default, skip_serializing_if = "is_false")]
    pub add_account: bool,
    /// The address the browser went to after approving, pasted back (RFC 8252 loopback redirect).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub callback: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct McpSignInResult {
    /// The page to approve on; absent once signed in.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub authorization_url: Option<String>,
    /// For `mcp.signin.handoff` from a computer whose browser is not on this machine.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub login_id: Option<String>,
    /// This daemon waits for the browser on its own loopback port too, so a browser on this machine
    /// finishes the sign-in without pasting anything.
    #[serde(default)]
    pub listening: bool,
    pub signed_in: bool,
    /// The account this sign-in is for.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
}

/// `mcp.accounts.add`: another set of a server's secret header values, as an account of its own (D10).
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct McpAccountAddParams {
    pub name: String,
    pub label: String,
    /// A value for each of the server's secret headers, by header name.
    pub values: Vec<McpVariable>,
}

/// `mcp.accounts.update`: rename an account, or make it the server's default.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct McpAccountUpdateParams {
    pub name: String,
    pub account: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub make_default: bool,
}

/// `mcp.accounts.remove`: forget an account's sign-in or values; projects and threads that chose it use the default.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct McpAccountRemoveParams {
    pub name: String,
    pub account: String,
}

/// `mcp.signin.handoff`, sent to the daemon on the computer with the browser: catch the redirect of
/// `login_id` (from `mcp.signin` on `machine_id`) and hand it to that machine.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct McpSignInHandoffParams {
    pub machine_id: crate::MachineId,
    pub login_id: String,
}

/// `peer.mcp.signin.peek` and `peer.mcp.signin.callback` name a sign-in by its id.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PeerMcpSignInPeekParams {
    pub login_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct PeerMcpSignInCallbackParams {
    pub login_id: String,
    pub path_and_query: String,
}

/// Where a found server came from.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct McpFoundSource {
    /// The agent's name as people know it ("Claude", "Codex", "Kiro").
    pub agent: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<ProviderKind>,
    /// The file, with the home folder as `~`.
    pub file: String,
    /// The one project folder it applies to, when the file scopes it to one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub disabled: bool,
}

/// A server one of the harness configs names (`mcp.found`). Read only: Kybern never writes those files.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct McpFoundServer {
    pub name: String,
    /// What Add would save. Values written straight into the agent's config are left empty, marked secret.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transport: Option<McpTransport>,
    /// Why it can't be added (`sse`: servers that only speak the old SSE transport).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unsupported: Option<String>,
    /// Env values and headers the form asks for again.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub values_to_enter: Vec<String>,
    /// Settings of the agent's entry Kybern doesn't carry over.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub dropped: Vec<String>,
    pub sources: Vec<McpFoundSource>,
    /// The gateway's list already has a server of this name.
    #[serde(default)]
    pub added: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct McpFoundResult {
    pub servers: Vec<McpFoundServer>,
}

/// A thread's Sign in card: a server the thread's sessions need Kybern to sign in to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct McpSignInRequest {
    pub id: uuid::Uuid,
    pub server: String,
    /// The machine whose list holds the server, when it is in a machine network.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_id: Option<crate::MachineId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_name: Option<String>,
    /// The server's address when the card was shown, so the card can draw its catalog tile and name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

/// How a Sign in card ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum McpSignInResolution {
    SignedIn,
    Dismissed,
}

/// `mcp.signin.dismiss`: close a thread's Sign in card without signing in.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct McpSignInDismissParams {
    pub thread_id: crate::ThreadId,
    pub request_id: uuid::Uuid,
}

/// `mcp.icon`: a listed server's own icon, for its tile in Settings → Tools.
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct McpIconParams {
    pub name: String,
    /// The reader's appearance: a server that advertises a light and a dark icon gets the matching one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub theme: Option<McpIconTheme>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum McpIconTheme {
    Light,
    Dark,
}

/// The icon as a PNG of at most 64 px (a data URL), or none: a stdio server, a server that shows none,
/// or one that is off (it is never contacted).
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct McpIconResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    /// The relative luminance of its visible pixels, alpha-weighted (0 black, 1 white).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub luminance: Option<f64>,
    /// `dark`, `light`, `mixed` or `color`: which backgrounds it is hard to see on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ink: Option<String>,
}

// ---- agents proposing a server (`kybern_mcp_propose`, design `mcp-gateway` section 11, D14) ----

/// `tool_name` of the daemon-raised approval behind `kybern_mcp_propose`: an agent proposes a server for this
/// machine's gateway list. Only the user answers it, from the card, in every permission mode (Full access
/// included); no agent tool can (it is never [`crate::ApprovalRequest::agent_answerable`]).
///
/// `input` is an [`McpProposalInput`]. The answer is `AllowOnce` or `AllowAlways` (add it as proposed: the
/// server joins this machine's list and is turned on for the thread) or `Deny` (dismissed). A server whose
/// catalog entry signs in with a token (GitHub) is saved by the client with the token first, through
/// `mcp.servers.save`, so the token never travels in the answer; the Allow then finds it in the list.
pub const MCP_PROPOSAL_TOOL: &str = "kybern_mcp_proposal";

/// The `input` of an [`MCP_PROPOSAL_TOOL`] approval: exactly what Approve adds.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct McpProposalInput {
    /// The name the server gets in the list and that agents see.
    pub name: String,
    /// The server as it will be saved. Header and env values are `${NAME}` references only.
    pub server: McpServer,
    /// The full address, or the command line with its arguments.
    pub target: String,
    /// The agent's one line on why.
    pub reason: String,
    /// The catalog entry it comes from (Settings → Tools), with the catalog's own address and words.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub catalog: Option<McpProposalCatalog>,
    /// The agent whose config it was found in ("Claude"), for an import of a found server.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub found_in: Option<String>,
    /// The variables it reads from the environment Kybern runs in.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub variables: Vec<String>,
    /// Kybern expects to ask for a sign-in once it is added: a catalog service that signs in with OAuth. Approving
    /// still asks only when the server refuses an `initialize` without one.
    #[serde(default, skip_serializing_if = "is_false")]
    pub sign_in: bool,
}

/// A catalog entry as the proposal card shows it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct McpProposalCatalog {
    /// The catalog and brand id (`linear`, `sentry`, `github`).
    pub id: String,
    /// The service's name ("Linear").
    pub name: String,
    /// What agents can do with it, one line.
    pub description: String,
    /// `oauth` (Kybern signs in), `none`, or `token` (the person pastes one; GitHub).
    pub auth: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    /// D14: an agent proposes, only the user approves. No agent can answer the card for the user, and the
    /// answer carries nothing but Allow or Deny (a token is saved through `mcp.servers.save`, never here).
    #[test]
    fn a_proposal_card_takes_only_the_users_allow_or_dismiss() {
        let card = crate::ApprovalRequest {
            id: uuid::Uuid::nil(),
            thread_id: uuid::Uuid::nil(),
            turn_id: uuid::Uuid::nil(),
            tool_call_id: None,
            tool_name: MCP_PROPOSAL_TOOL.into(),
            input: serde_json::json!({"name": "sentry"}),
            summary: "Add sentry".into(),
            suggestions: vec![],
            created_at: chrono::Utc::now(),
            questions: vec![],
        }
        .with_questions();
        assert!(!card.agent_answerable(), "a delegating agent can't answer it for the user");
        assert!(card.validate_decision(&crate::ApprovalDecision::AllowOnce).is_ok());
        assert!(card.validate_decision(&crate::ApprovalDecision::Deny { reason: None }).is_ok());
        let token = crate::ApprovalDecision::Submit { response: serde_json::json!({"token": "ghp_x"}) };
        assert!(card.validate_decision(&token).is_err(), "nothing but a decision rides on the answer");
    }

    #[test]
    fn names_follow_t3s_rule_and_keep_kybern_reserved() {
        for good in ["github", "linear-2", "a_b", "x"] {
            assert!(valid_mcp_server_name(good), "{good}");
        }
        for bad in ["", "GitHub", "2fa", "-x", "kybern", "kybern-github", "a.b", "a b", &"a".repeat(49)] {
            assert!(!valid_mcp_server_name(bad), "{bad}");
        }
    }

    #[test]
    fn a_plain_server_saves_compactly() {
        let server = McpServer {
            transport: McpTransport::Http { url: "https://example.test/mcp".into(), headers: vec![] },
            enabled: true,
            share_with_machines: true,
            in_sandboxes: None,
            process: McpProcessMode::Shared,
            oauth: None,
            default_account: None,
            accounts: vec![],
        };
        let json = serde_json::to_value(&server).unwrap();
        assert_eq!(json, serde_json::json!({"transport": {"type": "http", "url": "https://example.test/mcp"}}));
        assert_eq!(serde_json::from_value::<McpServer>(json).unwrap(), server);
    }
}
