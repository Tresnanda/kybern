//! Which servers a session gets (`resolve_session_servers`, design §5), and whether a route a session was
//! given is still allowed under current settings (T3's `gatewayStillAllows`). Pure: settings, the
//! environment and the secret store come in as values and lookups.
use std::collections::BTreeMap;

use kybern_protocol::rpc::{Problem, ProblemAction, ProblemKind};
use kybern_protocol::{
    MCP_FIRST_ACCOUNT, McpGatewaySettings, McpOAuthConfig, McpProcessMode, McpSecretValue, McpSelection, McpServer, McpSharedServer,
    McpTransport, McpVariable,
};
use sha2::{Digest, Sha256};

use super::vars;

/// Who the session is for.
#[derive(Debug, Clone, Copy, Default)]
pub struct Scope<'a> {
    pub project_id: Option<&'a str>,
    pub thread_id: Option<&'a str>,
    /// A project's Coordinator: read-only, so a server reaches it only when its own thread switch turns
    /// the server on (the old opt-in allow-list, folded in by D13).
    pub coordinator: bool,
}

/// Where a secret value of a server lives in the secret store.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum SecretKey<'a> {
    Env {
        server: &'a str,
        name: &'a str,
    },
    /// `account`: an account of its own values (`McpAccount::values`); absent for the server's own values,
    /// which are its first account's.
    Header {
        server: &'a str,
        name: &'a str,
        account: Option<&'a str>,
    },
    ClientSecret {
        server: &'a str,
    },
}

impl SecretKey<'_> {
    /// The secret store name: `mcp.<server>.<kind>.<hash of the variable's name>` (store names allow only
    /// letters, digits, `.`, `_` and `-`; header names allow more).
    pub fn store_name(&self) -> String {
        let short = |name: &str| {
            let digest = Sha256::digest(name.as_bytes());
            digest.iter().take(8).map(|byte| format!("{byte:02x}")).collect::<String>()
        };
        match self {
            Self::Env { server, name } => format!("mcp.{server}.env.{}", short(name)),
            Self::Header { server, name, account } => {
                let base = format!("mcp.{server}.header.{}", short(&name.to_ascii_lowercase()));
                match account.filter(|account| *account != MCP_FIRST_ACCOUNT) {
                    Some(account) => format!("{base}.{account}"),
                    None => base,
                }
            }
            Self::ClientSecret { server } => format!("mcp.{server}.oauth.client-secret"),
        }
    }
}

/// A server as one session gets it: values expanded, secrets read.
#[derive(Debug, Clone, PartialEq)]
pub struct ResolvedServer {
    /// The name agents see.
    pub route: String,
    /// Its name in the list.
    pub server: String,
    pub transport: McpTransport,
    pub process: McpProcessMode,
    pub oauth: Option<McpOAuthConfig>,
    pub account: Option<String>,
    /// The machine whose list holds the server, when it is not this one (design §9). Its traffic goes to that
    /// machine over the network; `transport` then carries only its kind, since the host keeps the rest.
    pub host: Option<RemoteHost>,
}

/// Another machine that hosts a route's server.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct RemoteHost {
    pub machine_id: String,
    pub machine_name: String,
}

impl ResolvedServer {
    /// Changes whenever anything the route sends does, secrets included; compared, never sent.
    pub fn fingerprint(&self) -> String {
        let bytes =
            serde_json::to_vec(&(&self.route, &self.server, &self.transport, &self.process, &self.oauth, &self.account, &self.host))
                .unwrap_or_default();
        Sha256::digest(bytes).iter().map(|byte| format!("{byte:02x}")).collect()
    }
}

/// A server left out of a session, and why (design §5 step 5).
#[derive(Debug, Clone, PartialEq)]
pub struct LeftOut {
    pub server: String,
    pub problem: Problem,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Resolution {
    pub servers: Vec<ResolvedServer>,
    pub left_out: Vec<LeftOut>,
    /// Every name in the list: the harness's own server of that name is left out of Kybern sessions (D12).
    pub replaced: Vec<String>,
}

impl Resolution {
    /// Changes whenever the routes do; part of the session's identity, so a change reopens it.
    pub fn fingerprint(&self) -> String {
        if self.servers.is_empty() && self.replaced.is_empty() {
            return String::new();
        }
        let parts: Vec<String> = self.servers.iter().map(ResolvedServer::fingerprint).collect();
        let bytes = serde_json::to_vec(&(parts, &self.replaced)).unwrap_or_default();
        Sha256::digest(bytes).iter().map(|byte| format!("{byte:02x}")).collect()
    }
}

/// A server's state for a project or thread: whether sessions there get it, what the level above
/// says, and the choice made at this level.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Effective {
    pub enabled: bool,
    pub inherited: bool,
    pub selection: Option<McpSelection>,
    pub account: Option<String>,
}

fn selection<'a>(levels: &'a BTreeMap<String, BTreeMap<String, McpSelection>>, id: Option<&str>, name: &str) -> Option<&'a McpSelection> {
    levels.get(id?)?.get(name)
}

/// What `scope` says about the server `name`: the list's switch, then the project's, then the thread's.
/// A Coordinator skips the list and the project: only its own thread switch turns a server on.
pub fn effective(gateway: &McpGatewaySettings, scope: &Scope, name: &str, server: &McpServer) -> Effective {
    let project = selection(&gateway.projects, scope.project_id, name);
    let thread = selection(&gateway.threads, scope.thread_id, name);
    let listed = server.enabled;
    let in_project = if scope.coordinator { false } else { project.and_then(|choice| choice.enabled).unwrap_or(listed) };
    let (inherited, own) = match scope.thread_id {
        Some(_) => (in_project, thread),
        None => (listed, project),
    };
    let enabled = match scope.thread_id {
        Some(_) => thread.and_then(|choice| choice.enabled).unwrap_or(in_project),
        None => in_project,
    };
    let held = |account: &String| server.accounts.iter().any(|held| &held.id == account);
    // A choice naming an account that was removed falls back to the default, then the first.
    let account = thread
        .and_then(|choice| choice.account.clone())
        .filter(held)
        .or_else(|| project.and_then(|choice| choice.account.clone()).filter(held))
        .or_else(|| server.default_account.clone().filter(held))
        .or_else(|| server.accounts.first().map(|account| account.id.clone()));
    Effective { enabled, inherited, selection: own.cloned(), account }
}

/// Whether a project or thread asked for Use both on `name` (either level).
fn use_both(gateway: &McpGatewaySettings, scope: &Scope, name: &str) -> bool {
    selection(&gateway.threads, scope.thread_id, name).is_some_and(|choice| choice.use_both)
        || selection(&gateway.projects, scope.project_id, name).is_some_and(|choice| choice.use_both)
}

/// The account whose header values a route of `account` sends: its own for an account of values, else the
/// server's own (the first account's).
fn values_account<'a>(server: &'a McpServer, account: Option<&'a str>) -> Option<&'a str> {
    let account = account?;
    server.accounts.iter().find(|held| held.id == account && held.values).map(|held| held.id.as_str())
}

/// The servers a session of `scope` gets (design §5). `env` reads the daemon's environment and
/// `secret` the secret store. Servers on other machines, several accounts and "Use both" are later steps;
/// their fields are carried but not acted on here.
pub fn resolve(
    gateway: &McpGatewaySettings,
    scope: &Scope,
    env: &dyn Fn(&str) -> Option<String>,
    secret: &dyn Fn(&SecretKey) -> Option<String>,
) -> Resolution {
    let mut resolution = Resolution::default();
    if !gateway.enabled {
        return resolution;
    }
    resolution.replaced = gateway.servers.keys().cloned().collect();
    for (name, server) in &gateway.servers {
        let effective = effective(gateway, scope, name, server);
        if !effective.enabled {
            continue;
        }
        // The chosen account under the plain name; with Use both, each other account under `<name>-<label>` (D10).
        let mut accounts = vec![(name.clone(), effective.account.clone())];
        if use_both(gateway, scope, name) {
            for account in server.accounts.iter().filter(|account| Some(&account.id) != effective.account.as_ref()) {
                let mut route = remote_route_name(name, &account.label);
                if gateway.servers.contains_key(&route) || accounts.iter().any(|(taken, _)| taken == &route) {
                    route = format!("{name}-{}", account.id);
                }
                accounts.push((route, Some(account.id.clone())));
            }
        }
        for (route, account) in accounts {
            let mut missing = Vec::new();
            let mut unsaved = Vec::new();
            let values = values_account(server, account.as_deref());
            let transport = expand_transport(name, values, &server.transport, env, secret, &mut missing, &mut unsaved);
            let oauth = server.oauth.as_ref().map(|oauth| expand_oauth(name, oauth, env, secret, &mut missing, &mut unsaved));
            if let Some(problem) = missing_problem(name, &missing, &unsaved) {
                resolution.left_out.push(LeftOut { server: route, problem });
                continue;
            }
            resolution.servers.push(ResolvedServer {
                route,
                server: name.clone(),
                transport,
                process: server.process,
                oauth,
                account,
                host: None,
            });
        }
    }
    resolution
}

/// What another machine shares, as this one last heard it (design §9).
#[derive(Debug, Clone, PartialEq)]
pub struct PeerServers {
    pub machine_id: String,
    pub machine_name: String,
    /// A session is open with it now.
    pub online: bool,
    pub servers: Vec<McpSharedServer>,
}

/// [`resolve`], plus the servers other machines share (design §5 step 2, D7, D8):
/// - a name only another machine has is routed to it; with several, one that is online, by machine name;
/// - a name this machine has too stays local, unless the project's or thread's `host` picks that machine;
/// - Use both (either level) keeps that one under the name and gives each other machine's `<name>-<machine>`;
/// - a project's or thread's switch turns the name off wherever it is hosted; a server switched off in this
///   machine's own list doesn't hide another machine's of the same name;
/// - a server whose machine is offline is left out with a `machine_offline` notice.
pub fn resolve_with_peers(
    gateway: &McpGatewaySettings,
    scope: &Scope,
    peers: &[PeerServers],
    env: &dyn Fn(&str) -> Option<String>,
    secret: &dyn Fn(&SecretKey) -> Option<String>,
) -> Resolution {
    let mut resolution = resolve(gateway, scope, env, secret);
    if !gateway.enabled || peers.is_empty() {
        return resolution;
    }
    let local = |name: &str| gateway.servers.get(name).is_some_and(|server| effective(gateway, scope, name, server).enabled);
    let remote = peer_routes(gateway, scope, peers, &local);
    resolution.servers.retain(|server| !remote.displaced.contains(&server.route));
    resolution.left_out.retain(|left| !remote.displaced.contains(&left.server));
    resolution.servers.extend(remote.routes);
    resolution.servers.sort_by(|left, right| left.route.cmp(&right.route));
    resolution.left_out.extend(remote.left_out);
    let mut replaced: std::collections::BTreeSet<String> = resolution.replaced.drain(..).collect();
    replaced.extend(peers.iter().flat_map(|peer| peer.servers.iter().map(|server| server.name.clone())));
    replaced.extend(resolution.servers.iter().map(|server| server.route.clone()));
    resolution.replaced = replaced.into_iter().collect();
    resolution
}

/// Whether `routed`, a route to another machine's server, is still what `scope` gets there: the same name to the
/// same machine. The host being offline doesn't end it; the call then fails with `machine_offline` (D8).
pub fn still_routes_remote(gateway: &McpGatewaySettings, scope: &Scope, routed: &ResolvedServer, peers: &[PeerServers]) -> bool {
    let Some(host) = &routed.host else { return false };
    if !gateway.enabled {
        return false;
    }
    let peers: Vec<PeerServers> =
        peers.iter().map(|peer| PeerServers { online: peer.online || peer.machine_id == host.machine_id, ..peer.clone() }).collect();
    let local = |name: &str| gateway.servers.get(name).is_some_and(|server| effective(gateway, scope, name, server).enabled);
    peer_routes(gateway, scope, &peers, &local).routes.iter().any(|route| {
        route.route == routed.route && route.server == routed.server && route.host.as_ref().map(|h| &h.machine_id) == Some(&host.machine_id)
    })
}

/// A route name for `name` on `machine`, for Use both: `github-mac-mini`.
pub fn remote_route_name(name: &str, machine: &str) -> String {
    let mut slug = String::new();
    for character in machine.chars().flat_map(char::to_lowercase) {
        if character.is_ascii_lowercase() || character.is_ascii_digit() {
            slug.push(character);
        } else if !slug.ends_with('-') && !slug.is_empty() {
            slug.push('-');
        }
    }
    let slug: String = slug.trim_end_matches('-').chars().take(16).collect();
    let slug = slug.trim_end_matches('-');
    if slug.is_empty() { format!("{name}-machine") } else { format!("{name}-{slug}") }
}

#[derive(Default)]
struct PeerRoutes {
    routes: Vec<ResolvedServer>,
    left_out: Vec<LeftOut>,
    /// Local routes a project's or thread's `host` replaced with another machine's.
    displaced: Vec<String>,
}

/// What a project and thread say about the name `name` beyond the switch: the machine picked, and Use both.
fn name_choice<'a>(gateway: &'a McpGatewaySettings, scope: &Scope, name: &str) -> (bool, Option<&'a str>, bool) {
    let project = selection(&gateway.projects, scope.project_id, name);
    let thread = selection(&gateway.threads, scope.thread_id, name);
    let enabled = if scope.coordinator {
        thread.and_then(|choice| choice.enabled) == Some(true)
    } else {
        thread.and_then(|choice| choice.enabled).or_else(|| project.and_then(|choice| choice.enabled)).unwrap_or(true)
    };
    // The machine and Use both are one choice: a thread that makes it replaces the project's whole.
    let places = |choice: &&McpSelection| choice.host.is_some() || choice.use_both;
    let level = thread.filter(places).or_else(|| project.filter(places));
    let host = level.and_then(|choice| choice.host.as_deref());
    let both = level.is_some_and(|choice| choice.use_both);
    (enabled, host, both)
}

fn offline_problem(server: &str, host: &str, local: bool) -> Problem {
    let hint = if local {
        format!("Wake {host}, or use this machine's {server} in this thread.")
    } else {
        format!("Wake {host}, or carry on without {server}.")
    };
    Problem::new(ProblemKind::MachineOffline, format!("{host} is offline, so its {server} server was left out of this session."))
        .with_subject(host)
        .with_copy(format!("{host} is offline"), hint)
}

fn peer_routes(gateway: &McpGatewaySettings, scope: &Scope, peers: &[PeerServers], local: &dyn Fn(&str) -> bool) -> PeerRoutes {
    let mut out = PeerRoutes::default();
    let mut names: BTreeMap<&str, Vec<(&PeerServers, &McpSharedServer)>> = BTreeMap::new();
    for peer in peers {
        for server in &peer.servers {
            names.entry(server.name.as_str()).or_default().push((peer, server));
        }
    }
    let taken = |route: &str, out: &PeerRoutes| gateway.servers.contains_key(route) || out.routes.iter().any(|r| r.route == route);
    for (name, mut offers) in names {
        let (enabled, host, both) = name_choice(gateway, scope, name);
        if !enabled {
            continue;
        }
        // Online machines first, then by name, so the choice is the same every time.
        offers.sort_by(|(left, _), (right, _)| {
            (!left.online, &left.machine_name, &left.machine_id).cmp(&(!right.online, &right.machine_name, &right.machine_id))
        });
        let picked = host.and_then(|host| offers.iter().position(|(peer, _)| peer.machine_id == host));
        let has_local = local(name);
        // Which offer takes the plain name, if any.
        let primary = match picked {
            Some(index) => Some(index),
            None if has_local => None,
            None => Some(0),
        };
        if primary.is_some() && has_local {
            out.displaced.push(name.to_string());
        }
        for (index, (peer, server)) in offers.iter().enumerate() {
            let route = if Some(index) == primary {
                name.to_string()
            } else if both {
                let route = remote_route_name(name, &peer.machine_name);
                if taken(&route, &out) {
                    continue;
                }
                route
            } else {
                continue;
            };
            if !peer.online {
                out.left_out.push(LeftOut { server: route, problem: offline_problem(name, &peer.machine_name, has_local) });
                continue;
            }
            let transport = match server.transport.as_str() {
                "stdio" => McpTransport::Stdio { command: String::new(), args: vec![], cwd: None, env: vec![] },
                _ => McpTransport::Http { url: String::new(), headers: vec![] },
            };
            out.routes.push(ResolvedServer {
                route,
                server: name.to_string(),
                transport,
                process: server.process,
                oauth: None,
                account: None,
                host: Some(RemoteHost { machine_id: peer.machine_id.clone(), machine_name: peer.machine_name.clone() }),
            });
        }
    }
    out
}

/// Whether current settings still give `scope` the route a session was given, configured exactly as it
/// was then (T3's `gatewayStillAllows`): a rotated secret or a changed address ends the route.
pub fn still_allows(
    gateway: &McpGatewaySettings,
    scope: &Scope,
    routed: &ResolvedServer,
    _env: &dyn Fn(&str) -> Option<String>,
    secret: &dyn Fn(&SecretKey) -> Option<String>,
) -> bool {
    if !gateway.enabled {
        return false;
    }
    let Some(server) = gateway.servers.get(&routed.server) else { return false };
    if !effective(gateway, scope, &routed.server, server).enabled {
        return false;
    }
    // A removed account's route ends with it.
    if let Some(account) = &routed.account
        && !server.accounts.is_empty()
        && !server.accounts.iter().any(|held| &held.id == account)
    {
        return false;
    }
    // Settings keep references; the route keeps what the session expanded. Secrets are compared as stored.
    let values = values_account(server, routed.account.as_deref());
    let template = template_transport(&routed.server, values, &server.transport, secret);
    let Some(template) = template else { return false };
    if !expands_to_transport(&template, &routed.transport) {
        return false;
    }
    let oauth = server.oauth.as_ref().map(|oauth| template_oauth(&routed.server, oauth, secret));
    match (oauth, &routed.oauth) {
        (None, None) => {}
        (Some(Some(left)), Some(right)) if oauth_expands_to(&left, right) => {}
        _ => return false,
    }
    server.process == routed.process
}

fn variable_value<'a>(
    server: &'a str,
    variable: &'a McpVariable,
    key: impl Fn(&'a str, &'a str) -> SecretKey<'a>,
    secret: &dyn Fn(&SecretKey) -> Option<String>,
    unsaved: &mut Vec<String>,
) -> String {
    if variable.value_redacted {
        match secret(&key(server, &variable.name)) {
            Some(value) => value,
            None => {
                unsaved.push(variable.name.clone());
                String::new()
            }
        }
    } else {
        variable.value.clone()
    }
}

fn expand_transport(
    server: &str,
    account: Option<&str>,
    transport: &McpTransport,
    env: &dyn Fn(&str) -> Option<String>,
    secret: &dyn Fn(&SecretKey) -> Option<String>,
    missing: &mut Vec<String>,
    unsaved: &mut Vec<String>,
) -> McpTransport {
    let mut expand = |value: &str| vars::expand(value, env, missing);
    match transport {
        McpTransport::Stdio { command, args, cwd, env: variables } => {
            let command = expand(command);
            let args = args.iter().map(|arg| expand(arg)).collect();
            let cwd = cwd.as_deref().map(&mut expand);
            let mut out = Vec::new();
            for variable in variables {
                let raw = variable_value(server, variable, |server, name| SecretKey::Env { server, name }, secret, unsaved);
                out.push(McpVariable {
                    name: variable.name.clone(),
                    value: vars::expand(&raw, env, missing),
                    secret: variable.secret,
                    value_redacted: false,
                });
            }
            McpTransport::Stdio { command, args, cwd, env: out }
        }
        McpTransport::Http { url, headers } => {
            let url = expand(url);
            let mut out = Vec::new();
            for header in headers {
                let raw = variable_value(server, header, |server, name| SecretKey::Header { server, name, account }, secret, unsaved);
                out.push(McpVariable {
                    name: header.name.clone(),
                    value: vars::expand(&raw, env, missing),
                    secret: header.secret,
                    value_redacted: false,
                });
            }
            McpTransport::Http { url, headers: out }
        }
    }
}

fn expand_oauth(
    server: &str,
    oauth: &McpOAuthConfig,
    env: &dyn Fn(&str) -> Option<String>,
    secret: &dyn Fn(&SecretKey) -> Option<String>,
    missing: &mut Vec<String>,
    unsaved: &mut Vec<String>,
) -> McpOAuthConfig {
    match oauth {
        McpOAuthConfig::Automatic => McpOAuthConfig::Automatic,
        McpOAuthConfig::Manual { client_id, client_secret, issuer, token_endpoint } => {
            let client_secret = client_secret.as_ref().map(|value| {
                let raw = if value.value_redacted {
                    secret(&SecretKey::ClientSecret { server }).unwrap_or_else(|| {
                        unsaved.push("OAuth client secret".into());
                        String::new()
                    })
                } else {
                    value.value.clone()
                };
                McpSecretValue { value: vars::expand(&raw, env, missing), value_redacted: false }
            });
            McpOAuthConfig::Manual {
                client_id: vars::expand(client_id, env, missing),
                client_secret,
                issuer: issuer.clone(),
                token_endpoint: token_endpoint.clone(),
            }
        }
    }
}

fn missing_problem(server: &str, missing: &[String], unsaved: &[String]) -> Option<Problem> {
    if !missing.is_empty() {
        let list = missing.join(", ");
        let detail = format!("{server} names environment variables that aren't set: {list}.");
        return Some(
            Problem::new(ProblemKind::McpMissingVariable, detail)
                .with_subject(server)
                .with_copy(format!("{server} needs {list}"), format!("Set {list} where Kybern runs, then start a new session."))
                .with_action(
                    ProblemAction::new("open_tools_settings", "Open Settings").with_params(serde_json::json!({ "server": server })),
                ),
        );
    }
    if !unsaved.is_empty() {
        let list = unsaved.join(", ");
        let detail = format!("{server}'s saved values are missing from the secret store: {list}.");
        return Some(
            Problem::new(ProblemKind::McpMissingVariable, detail)
                .with_subject(server)
                .with_copy(format!("Enter {list} for {server} again"), "Edit the server in Settings → Tools and enter the value again.")
                .with_action(
                    ProblemAction::new("open_tools_settings", "Open Settings").with_params(serde_json::json!({ "server": server })),
                ),
        );
    }
    None
}

/// The transport as settings say, secrets read from the store but references kept.
fn template_transport(
    server: &str,
    account: Option<&str>,
    transport: &McpTransport,
    secret: &dyn Fn(&SecretKey) -> Option<String>,
) -> Option<McpTransport> {
    let read = |variable: &McpVariable, key: SecretKey| -> Option<McpVariable> {
        let value = if variable.value_redacted { secret(&key)? } else { variable.value.clone() };
        Some(McpVariable { name: variable.name.clone(), value, secret: variable.secret, value_redacted: false })
    };
    Some(match transport {
        McpTransport::Stdio { command, args, cwd, env } => McpTransport::Stdio {
            command: command.clone(),
            args: args.clone(),
            cwd: cwd.clone(),
            env: env.iter().map(|variable| read(variable, SecretKey::Env { server, name: &variable.name })).collect::<Option<_>>()?,
        },
        McpTransport::Http { url, headers } => McpTransport::Http {
            url: url.clone(),
            headers: headers
                .iter()
                .map(|header| read(header, SecretKey::Header { server, name: &header.name, account }))
                .collect::<Option<_>>()?,
        },
    })
}

fn template_oauth(server: &str, oauth: &McpOAuthConfig, secret: &dyn Fn(&SecretKey) -> Option<String>) -> Option<McpOAuthConfig> {
    Some(match oauth {
        McpOAuthConfig::Automatic => McpOAuthConfig::Automatic,
        McpOAuthConfig::Manual { client_id, client_secret, issuer, token_endpoint } => McpOAuthConfig::Manual {
            client_id: client_id.clone(),
            client_secret: match client_secret {
                Some(value) if value.value_redacted => {
                    Some(McpSecretValue { value: secret(&SecretKey::ClientSecret { server })?, value_redacted: false })
                }
                other => other.clone(),
            },
            issuer: issuer.clone(),
            token_endpoint: token_endpoint.clone(),
        },
    })
}

fn variables_expand_to(template: &[McpVariable], routed: &[McpVariable]) -> bool {
    template.len() == routed.len()
        && template.iter().zip(routed).all(|(left, right)| left.name == right.name && vars::fills_template(&left.value, &right.value))
}

fn expands_to_transport(template: &McpTransport, routed: &McpTransport) -> bool {
    match (template, routed) {
        (
            McpTransport::Stdio { command, args, cwd, env },
            McpTransport::Stdio { command: routed_command, args: routed_args, cwd: routed_cwd, env: routed_env },
        ) => {
            vars::fills_template(command, routed_command)
                && args.len() == routed_args.len()
                && args.iter().zip(routed_args).all(|(left, right)| vars::fills_template(left, right))
                && match (cwd, routed_cwd) {
                    (None, None) => true,
                    (Some(left), Some(right)) => vars::fills_template(left, right),
                    _ => false,
                }
                && variables_expand_to(env, routed_env)
        }
        (McpTransport::Http { url, headers }, McpTransport::Http { url: routed_url, headers: routed_headers }) => {
            vars::fills_template(url, routed_url) && variables_expand_to(headers, routed_headers)
        }
        _ => false,
    }
}

fn oauth_expands_to(template: &McpOAuthConfig, routed: &McpOAuthConfig) -> bool {
    match (template, routed) {
        (McpOAuthConfig::Automatic, McpOAuthConfig::Automatic) => true,
        (
            McpOAuthConfig::Manual { client_id, client_secret, issuer, token_endpoint },
            McpOAuthConfig::Manual { client_id: id, client_secret: secret, issuer: routed_issuer, token_endpoint: endpoint },
        ) => {
            vars::fills_template(client_id, id)
                && issuer == routed_issuer
                && token_endpoint == endpoint
                && match (client_secret, secret) {
                    (None, None) => true,
                    (Some(left), Some(right)) => vars::fills_template(&left.value, &right.value),
                    _ => false,
                }
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use kybern_protocol::McpProcessMode;

    fn http(url: &str, headers: Vec<McpVariable>) -> McpServer {
        McpServer {
            transport: McpTransport::Http { url: url.into(), headers },
            enabled: true,
            share_with_machines: true,
            in_sandboxes: None,
            process: McpProcessMode::Shared,
            oauth: None,
            default_account: None,
            accounts: vec![],
        }
    }

    fn stdio(command: &str, env: Vec<McpVariable>) -> McpServer {
        McpServer { transport: McpTransport::Stdio { command: command.into(), args: vec![], cwd: None, env }, ..http("https://x", vec![]) }
    }

    fn var(name: &str, value: &str) -> McpVariable {
        McpVariable { name: name.into(), value: value.into(), secret: false, value_redacted: false }
    }

    fn saved(name: &str) -> McpVariable {
        McpVariable { name: name.into(), value: String::new(), secret: true, value_redacted: true }
    }

    fn gateway(servers: Vec<(&str, McpServer)>) -> McpGatewaySettings {
        McpGatewaySettings {
            enabled: true,
            servers: servers.into_iter().map(|(name, server)| (name.to_string(), server)).collect(),
            ..Default::default()
        }
    }

    fn env(name: &str) -> Option<String> {
        (name == "TOKEN").then(|| "t0k".to_string())
    }

    fn secrets(key: &SecretKey) -> Option<String> {
        (key == &SecretKey::Header { server: "linear", name: "X-Api-Key", account: None }).then(|| "stored".to_string())
    }

    fn names(resolution: &Resolution) -> Vec<&str> {
        resolution.servers.iter().map(|server| server.route.as_str()).collect()
    }

    #[test]
    fn off_means_nothing_and_on_means_every_enabled_server() {
        let mut settings =
            gateway(vec![("github", http("https://gh", vec![])), ("off", McpServer { enabled: false, ..http("https://o", vec![]) })]);
        let thread = Scope { project_id: Some("p"), thread_id: Some("t"), coordinator: false };
        assert_eq!(names(&resolve(&settings, &thread, &env, &secrets)), vec!["github"]);
        assert_eq!(resolve(&settings, &thread, &env, &secrets).replaced, vec!["github", "off"]);
        settings.enabled = false;
        assert_eq!(resolve(&settings, &thread, &env, &secrets), Resolution::default());
    }

    #[test]
    fn the_thread_wins_over_the_project_which_wins_over_the_list() {
        let mut settings =
            gateway(vec![("github", http("https://gh", vec![])), ("off", McpServer { enabled: false, ..http("https://o", vec![]) })]);
        let on = |enabled| McpSelection { enabled: Some(enabled), ..Default::default() };
        settings.projects.insert("p".into(), [("github".to_string(), on(false)), ("off".to_string(), on(true))].into());
        let thread = Scope { project_id: Some("p"), thread_id: Some("t"), coordinator: false };
        assert_eq!(names(&resolve(&settings, &thread, &env, &secrets)), vec!["off"]);
        settings.threads.insert("t".into(), [("github".to_string(), on(true))].into());
        assert_eq!(names(&resolve(&settings, &thread, &env, &secrets)), vec!["github", "off"]);
        let other = Scope { project_id: Some("q"), thread_id: Some("u"), coordinator: false };
        assert_eq!(names(&resolve(&settings, &other, &env, &secrets)), vec!["github"]);
        let effective = effective(&settings, &thread, "github", &settings.servers["github"]);
        assert!(effective.enabled && !effective.inherited);
    }

    #[test]
    fn a_coordinator_gets_only_what_its_own_switch_turns_on() {
        let mut settings = gateway(vec![("github", http("https://gh", vec![])), ("memory", stdio("mem", vec![]))]);
        let lead = Scope { project_id: Some("p"), thread_id: Some("lead"), coordinator: true };
        assert!(resolve(&settings, &lead, &env, &secrets).servers.is_empty());
        settings.threads.insert("lead".into(), [("memory".to_string(), McpSelection { enabled: Some(true), ..Default::default() })].into());
        assert_eq!(names(&resolve(&settings, &lead, &env, &secrets)), vec!["memory"]);
    }

    #[test]
    fn values_expand_and_secrets_are_read_but_a_missing_variable_leaves_the_server_out() {
        let settings = gateway(vec![
            ("linear", http("https://linear/${TOKEN}", vec![var("Authorization", "Bearer ${TOKEN}"), saved("X-Api-Key")])),
            ("broken", stdio("run", vec![var("KEY", "${UNSET}")])),
            ("lost", http("https://lost", vec![saved("X-Api-Key")])),
        ]);
        let resolution = resolve(&settings, &Scope::default(), &env, &secrets);
        assert_eq!(names(&resolution), vec!["linear"]);
        let McpTransport::Http { url, headers } = &resolution.servers[0].transport else { panic!() };
        assert_eq!(url, "https://linear/t0k");
        assert_eq!(headers[0].value, "Bearer t0k");
        assert_eq!(headers[1].value, "stored");
        let left: Vec<_> = resolution.left_out.iter().map(|left| (left.server.as_str(), left.problem.kind)).collect();
        assert_eq!(left, vec![("broken", ProblemKind::McpMissingVariable), ("lost", ProblemKind::McpMissingVariable)]);
        assert!(resolution.left_out[0].problem.detail.as_deref().unwrap().contains("UNSET"));
    }

    fn account(id: &str, label: &str) -> kybern_protocol::McpAccount {
        kybern_protocol::McpAccount { id: id.into(), label: label.into(), identity: None, values: false }
    }

    #[test]
    fn the_account_comes_from_the_thread_then_the_project_then_the_default() {
        let accounts = vec![account("home", "Home"), account("work", "Work"), account("side", "Side")];
        let mut settings =
            gateway(vec![("linear", McpServer { default_account: Some("work".into()), accounts, ..http("https://l", vec![]) })]);
        let scope = Scope { project_id: Some("p"), thread_id: Some("t"), coordinator: false };
        assert_eq!(resolve(&settings, &scope, &env, &secrets).servers[0].account.as_deref(), Some("work"));
        settings
            .projects
            .insert("p".into(), [("linear".to_string(), McpSelection { account: Some("home".into()), ..Default::default() })].into());
        assert_eq!(resolve(&settings, &scope, &env, &secrets).servers[0].account.as_deref(), Some("home"));
        settings
            .threads
            .insert("t".into(), [("linear".to_string(), McpSelection { account: Some("side".into()), ..Default::default() })].into());
        assert_eq!(resolve(&settings, &scope, &env, &secrets).servers[0].account.as_deref(), Some("side"));
        // A choice naming a removed account falls back to the default, then to the first account.
        settings.servers.get_mut("linear").unwrap().accounts.retain(|account| account.id != "side" && account.id != "home");
        assert_eq!(resolve(&settings, &scope, &env, &secrets).servers[0].account.as_deref(), Some("work"));
        let server = settings.servers.get_mut("linear").unwrap();
        server.default_account = Some("gone".into());
        server.accounts.insert(0, account("a1", "First"));
        assert_eq!(resolve(&settings, &scope, &env, &secrets).servers[0].account.as_deref(), Some("a1"));
        // No accounts at all: none named, so the server's own sign-in and values.
        settings.servers.get_mut("linear").unwrap().accounts.clear();
        assert_eq!(resolve(&settings, &scope, &env, &secrets).servers[0].account, None);
    }

    #[test]
    fn use_both_gives_each_account_its_own_name_with_its_own_values() {
        let accounts = vec![account("a1", "ana@example.test"), kybern_protocol::McpAccount { values: true, ..account("a2", "Work") }];
        let mut settings = gateway(vec![(
            "linear",
            McpServer { default_account: Some("a2".into()), accounts, ..http("https://l", vec![saved("X-Api-Key")]) },
        )]);
        let values = |key: &SecretKey| match key {
            SecretKey::Header { server: "linear", account: None, .. } => Some("first".to_string()),
            SecretKey::Header { server: "linear", account: Some("a2"), .. } => Some("work".to_string()),
            _ => None,
        };
        let header = |route: &ResolvedServer| match &route.transport {
            McpTransport::Http { headers, .. } => headers[0].value.clone(),
            McpTransport::Stdio { .. } => unreachable!(),
        };
        let scope = Scope { project_id: Some("p"), thread_id: Some("t"), coordinator: false };
        // The default account's values under the one name: agents never see which.
        let resolution = resolve(&settings, &scope, &env, &values);
        assert_eq!(names(&resolution), vec!["linear"]);
        assert_eq!((resolution.servers[0].account.as_deref(), header(&resolution.servers[0]).as_str()), (Some("a2"), "work"));
        // The thread picks the first account: the first account's values (the server's own).
        let pick = McpSelection { account: Some("a1".into()), ..Default::default() };
        settings.threads.insert("t".into(), [("linear".to_string(), pick)].into());
        let resolution = resolve(&settings, &scope, &env, &values);
        assert_eq!(header(&resolution.servers[0]), "first");
        // Use both: the chosen one keeps the name, the other gets `<name>-<label>`.
        settings.threads.get_mut("t").unwrap().get_mut("linear").unwrap().use_both = true;
        let resolution = resolve(&settings, &scope, &env, &values);
        assert_eq!(names(&resolution), vec!["linear", "linear-work"]);
        assert_eq!(resolution.servers.iter().map(header).collect::<Vec<_>>(), vec!["first", "work"]);
        assert!(resolution.servers.iter().all(|route| still_allows(&settings, &scope, route, &env, &values)));
        // Removing an account ends its route.
        let routed = resolution.servers[1].clone();
        settings.servers.get_mut("linear").unwrap().accounts.retain(|account| account.id != "a2");
        assert!(!still_allows(&settings, &scope, &routed, &env, &values));
        // An account of values whose value is gone is left out on its own.
        let only_first = |key: &SecretKey| matches!(key, SecretKey::Header { account: None, .. }).then(|| "first".to_string());
        settings.servers.get_mut("linear").unwrap().accounts.push(kybern_protocol::McpAccount { values: true, ..account("a3", "Lost") });
        let resolution = resolve(&settings, &scope, &env, &only_first);
        assert_eq!(names(&resolution), vec!["linear"]);
        assert_eq!(resolution.left_out.iter().map(|left| left.server.as_str()).collect::<Vec<_>>(), vec!["linear-lost"]);
    }

    #[test]
    fn a_route_outlives_nothing_that_changes_what_it_sends() {
        let settings =
            gateway(vec![("linear", http("https://linear/mcp", vec![var("Authorization", "Bearer ${TOKEN}"), saved("X-Api-Key")]))]);
        let scope = Scope { project_id: Some("p"), thread_id: Some("t"), coordinator: false };
        let routed = resolve(&settings, &scope, &env, &secrets).servers.remove(0);
        assert!(still_allows(&settings, &scope, &routed, &env, &secrets));
        // A rotated secret ends it.
        let rotated = |key: &SecretKey| secrets(key).map(|_| "rotated".to_string());
        assert!(!still_allows(&settings, &scope, &routed, &env, &rotated));
        // A new address ends it.
        let moved =
            gateway(vec![("linear", http("https://elsewhere/mcp", vec![var("Authorization", "Bearer ${TOKEN}"), saved("X-Api-Key")]))]);
        assert!(!still_allows(&moved, &scope, &routed, &env, &secrets));
        // Switching it off for the thread, or the whole gateway, ends it.
        let mut off = settings.clone();
        off.threads.insert("t".into(), [("linear".to_string(), McpSelection { enabled: Some(false), ..Default::default() })].into());
        assert!(!still_allows(&off, &scope, &routed, &env, &secrets));
        let mut disabled = settings.clone();
        disabled.enabled = false;
        assert!(!still_allows(&disabled, &scope, &routed, &env, &secrets));
        // Another thread's switch doesn't.
        let mut elsewhere = settings.clone();
        elsewhere.threads.insert("u".into(), [("linear".to_string(), McpSelection { enabled: Some(false), ..Default::default() })].into());
        assert!(still_allows(&elsewhere, &scope, &routed, &env, &secrets));
    }

    fn shared(name: &str, transport: &str) -> McpSharedServer {
        McpSharedServer {
            name: name.into(),
            transport: transport.into(),
            status: kybern_protocol::McpServerStatus::Connected,
            accounts: vec![],
            process: McpProcessMode::Shared,
        }
    }

    fn peer(id: &str, name: &str, online: bool, servers: Vec<McpSharedServer>) -> PeerServers {
        PeerServers { machine_id: id.into(), machine_name: name.into(), online, servers }
    }

    /// `(route, host machine id)` of each route.
    fn routes(resolution: &Resolution) -> Vec<(&str, Option<&str>)> {
        resolution.servers.iter().map(|server| (server.route.as_str(), server.host.as_ref().map(|host| host.machine_id.as_str()))).collect()
    }

    fn choose(settings: &mut McpGatewaySettings, thread: &str, name: &str, choice: McpSelection) {
        settings.threads.entry(thread.into()).or_default().insert(name.into(), choice);
    }

    #[test]
    fn a_server_only_another_machine_has_is_routed_there_and_a_local_one_wins_a_shared_name() {
        let settings = gateway(vec![("github", http("https://gh", vec![]))]);
        let scope = Scope { project_id: Some("p"), thread_id: Some("t"), coordinator: false };
        let mac = peer("m1", "Mac", true, vec![shared("github", "http"), shared("memory", "stdio")]);
        let resolution = resolve_with_peers(&settings, &scope, &[mac], &env, &secrets);
        assert_eq!(routes(&resolution), vec![("github", None), ("memory", Some("m1"))]);
        assert_eq!(resolution.replaced, vec!["github", "memory"], "the harness's own copies of both names are left out");
        let memory = &resolution.servers[1];
        assert!(matches!(memory.transport, McpTransport::Stdio { ref command, .. } if command.is_empty()), "only the kind crosses");
        // Two other machines with it and none here: the one online first, then by name, every time.
        let both =
            [peer("m2", "b-box", false, vec![shared("memory", "stdio")]), peer("m1", "z-box", true, vec![shared("memory", "stdio")])];
        assert_eq!(routes(&resolve_with_peers(&settings, &scope, &both, &env, &secrets))[1], ("memory", Some("m1")));
    }

    #[test]
    fn a_threads_host_picks_another_machine_and_use_both_names_each() {
        let mut settings = gateway(vec![("github", http("https://gh", vec![]))]);
        let scope = Scope { project_id: Some("p"), thread_id: Some("t"), coordinator: false };
        let peers = [peer("m1", "Mac mini", true, vec![shared("github", "http")]), peer("m2", "VPS", true, vec![shared("github", "http")])];
        choose(&mut settings, "t", "github", McpSelection { host: Some("m2".into()), ..Default::default() });
        assert_eq!(routes(&resolve_with_peers(&settings, &scope, &peers, &env, &secrets)), vec![("github", Some("m2"))]);
        // Another thread of the project still gets this machine's.
        let other = Scope { thread_id: Some("u"), ..scope };
        assert_eq!(routes(&resolve_with_peers(&settings, &other, &peers, &env, &secrets)), vec![("github", None)]);
        // Use both: this machine's keeps the name, each other machine's gets its own.
        choose(&mut settings, "t", "github", McpSelection { use_both: true, ..Default::default() });
        assert_eq!(
            routes(&resolve_with_peers(&settings, &scope, &peers, &env, &secrets)),
            vec![("github", None), ("github-mac-mini", Some("m1")), ("github-vps", Some("m2"))]
        );
        // Use both with a host picked: the picked one takes the name.
        choose(&mut settings, "t", "github", McpSelection { host: Some("m1".into()), use_both: true, ..Default::default() });
        assert_eq!(
            routes(&resolve_with_peers(&settings, &scope, &peers, &env, &secrets)),
            vec![("github", Some("m1")), ("github-vps", Some("m2"))]
        );
        // The project picks a machine and the thread asks for Use both: the thread's choice replaces the project's.
        settings
            .projects
            .insert("p".into(), [("github".to_string(), McpSelection { host: Some("m2".into()), ..Default::default() })].into());
        choose(&mut settings, "t", "github", McpSelection { use_both: true, ..Default::default() });
        assert_eq!(
            routes(&resolve_with_peers(&settings, &scope, &peers, &env, &secrets)),
            vec![("github", None), ("github-mac-mini", Some("m1")), ("github-vps", Some("m2"))]
        );
        assert_eq!(routes(&resolve_with_peers(&settings, &other, &peers, &env, &secrets)), vec![("github", Some("m2"))]);
        assert_eq!(remote_route_name("github", "  Treshnanda's MacBook Pro (2) "), "github-treshnanda-s-mac");
    }

    #[test]
    fn an_offline_machines_servers_are_left_out_with_a_notice_that_says_what_to_do() {
        let mut settings = gateway(vec![("github", http("https://gh", vec![]))]);
        let scope = Scope { project_id: Some("p"), thread_id: Some("t"), coordinator: false };
        let mac = [peer("m1", "Mac", false, vec![shared("linear", "http"), shared("github", "http")])];
        let resolution = resolve_with_peers(&settings, &scope, &mac, &env, &secrets);
        assert_eq!(routes(&resolution), vec![("github", None)]);
        let left: Vec<_> = resolution.left_out.iter().map(|left| (left.server.as_str(), left.problem.kind)).collect();
        assert_eq!(left, vec![("linear", ProblemKind::MachineOffline)]);
        assert_eq!(resolution.left_out[0].problem.subject.as_deref(), Some("Mac"));
        assert_eq!(resolution.left_out[0].problem.hint.as_deref(), Some("Wake Mac, or carry on without linear."));
        // Picked on purpose: this machine's github is not used instead, and the notice names it.
        choose(&mut settings, "t", "github", McpSelection { host: Some("m1".into()), ..Default::default() });
        let resolution = resolve_with_peers(&settings, &scope, &mac, &env, &secrets);
        assert!(resolution.servers.is_empty());
        assert_eq!(resolution.left_out[0].problem.hint.as_deref(), Some("Wake Mac, or use this machine's github in this thread."));
    }

    #[test]
    fn a_switch_turns_the_name_off_wherever_it_is_and_coordinators_still_opt_in() {
        let mut settings = gateway(vec![("github", McpServer { enabled: false, ..http("https://gh", vec![]) })]);
        let scope = Scope { project_id: Some("p"), thread_id: Some("t"), coordinator: false };
        let mac = [peer("m1", "Mac", true, vec![shared("github", "http"), shared("memory", "stdio")])];
        // Switched off in this machine's list only: the other machine's of the same name fills in.
        assert_eq!(
            routes(&resolve_with_peers(&settings, &scope, &mac, &env, &secrets)),
            vec![("github", Some("m1")), ("memory", Some("m1"))]
        );
        choose(&mut settings, "t", "github", McpSelection { enabled: Some(false), ..Default::default() });
        assert_eq!(routes(&resolve_with_peers(&settings, &scope, &mac, &env, &secrets)), vec![("memory", Some("m1"))]);
        let lead = Scope { project_id: Some("p"), thread_id: Some("lead"), coordinator: true };
        assert!(resolve_with_peers(&settings, &lead, &mac, &env, &secrets).servers.is_empty());
        choose(&mut settings, "lead", "memory", McpSelection { enabled: Some(true), ..Default::default() });
        assert_eq!(routes(&resolve_with_peers(&settings, &lead, &mac, &env, &secrets)), vec![("memory", Some("m1"))]);
        settings.enabled = false;
        assert_eq!(resolve_with_peers(&settings, &scope, &mac, &env, &secrets), Resolution::default());
    }

    #[test]
    fn a_remote_route_lasts_while_the_same_machine_gives_it_even_offline() {
        let mut settings = gateway(vec![]);
        let scope = Scope { project_id: Some("p"), thread_id: Some("t"), coordinator: false };
        let mut mac = [peer("m1", "Mac", true, vec![shared("linear", "http")])];
        let routed = resolve_with_peers(&settings, &scope, &mac, &env, &secrets).servers.remove(0);
        assert!(still_routes_remote(&settings, &scope, &routed, &mac));
        mac[0].online = false;
        assert!(still_routes_remote(&settings, &scope, &routed, &mac), "a call then answers machine_offline");
        mac[0].online = true;
        // This machine gets a linear of its own: it wins, so the route to the Mac ends.
        settings.servers.insert("linear".into(), http("https://linear", vec![]));
        assert!(!still_routes_remote(&settings, &scope, &routed, &mac));
        settings.servers.clear();
        // The Mac stops sharing it.
        mac[0].servers.clear();
        assert!(!still_routes_remote(&settings, &scope, &routed, &mac));
    }

    #[test]
    fn secret_names_fit_the_store() {
        let name = SecretKey::Header { server: "github", name: "X-Weird Header!", account: None }.store_name();
        assert!(name.starts_with("mcp.github.header.") && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-')));
        assert_eq!(
            SecretKey::Header { server: "a", name: "Authorization", account: None }.store_name(),
            SecretKey::Header { server: "a", name: "authorization", account: Some(MCP_FIRST_ACCOUNT) }.store_name()
        );
    }
}
