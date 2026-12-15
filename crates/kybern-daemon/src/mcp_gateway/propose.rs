//! Agents proposing a server (design `mcp-gateway` section 11, D14): what `kybern_mcp_propose` turns into a
//! card, and what Approve does to the list. Pure: the orchestrator raises the card and saves the settings
//! (`orchestrator/mcp_proposals.rs`).
//!
//! An agent names a catalog service by its id (the card then uses the catalog's verified address and words),
//! a server found in the harness configs by its name, or an address or command of its own. Credentials never
//! come from an agent: a header or env value must be a `${NAME}` reference the user sets, and an argument or
//! address that carries a written key is refused.
use std::collections::BTreeMap;

use anyhow::{Result, bail, ensure};
use kybern_protocol::{
    MCP_MAX_SERVERS, McpFoundServer, McpGatewaySettings, McpProposalCatalog, McpProposalInput, McpServer, McpTransport, McpVariable,
    valid_mcp_server_name,
};
use serde::Deserialize;

use super::catalog::{self, SignIn};
use super::{found, settings, vars};

/// The longest reason a card shows.
const REASON_MAX: usize = 280;

/// `kybern_mcp_propose`'s arguments.
#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProposeArgs {
    #[serde(default)]
    pub catalog_id: Option<String>,
    #[serde(default)]
    pub found: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub headers: Option<BTreeMap<String, String>>,
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub args: Option<Vec<String>>,
    #[serde(default)]
    pub env: Option<BTreeMap<String, String>>,
    #[serde(default)]
    pub reason: Option<String>,
}

/// What a proposal comes to before anyone is asked.
#[derive(Debug, PartialEq)]
pub enum Plan {
    /// The list already has it (the same address or command) under this name: nothing to ask.
    Listed { name: String },
    /// Ask the user with this card.
    Ask(Box<McpProposalInput>),
}

fn some_text(value: &Option<String>) -> Option<&str> {
    value.as_deref().map(str::trim).filter(|value| !value.is_empty())
}

/// A server with every setting at its default, for `transport`.
fn server_for(transport: McpTransport) -> McpServer {
    serde_json::from_value(serde_json::json!({ "transport": transport })).expect("a transport alone is a server")
}

/// Whether two servers reach the same thing: one address, or one command with the same arguments.
pub fn same_server(left: &McpTransport, right: &McpTransport) -> bool {
    match (left, right) {
        (McpTransport::Http { url: a, .. }, McpTransport::Http { url: b, .. }) => catalog::same_address(a, b),
        (McpTransport::Stdio { command: a, args: x, .. }, McpTransport::Stdio { command: b, args: y, .. }) => a == b && x == y,
        _ => false,
    }
}

/// Header or env values from an agent: each must be a `${NAME}` reference (after an auth scheme at most).
fn references_only(values: &BTreeMap<String, String>, what: &str) -> Result<Vec<McpVariable>> {
    values
        .iter()
        .map(|(name, value)| {
            let value = value.trim();
            ensure!(
                vars::is_plain_reference(value),
                "The {what} {name} has a written value. Kybern never takes a key from an agent: pass a reference such as ${{{}}} (or Bearer ${{{}}} for a header). The card asks the user for its value and keeps it in Kybern's secret store.",
                suggested_variable(name),
                suggested_variable(name)
            );
            Ok(McpVariable { name: name.trim().to_string(), value: value.to_string(), secret: false, value_redacted: false })
        })
        .collect()
}

fn suggested_variable(name: &str) -> String {
    let upper: String = name.chars().map(|ch| if ch.is_ascii_alphanumeric() { ch.to_ascii_uppercase() } else { '_' }).collect();
    if upper.chars().next().is_some_and(|ch| ch.is_ascii_alphabetic()) { upper } else { format!("MCP_{upper}") }
}

fn refuse_written(values_to_enter: &[String]) -> Result<()> {
    ensure!(
        values_to_enter.is_empty(),
        "The {} holds a written key. Kybern never takes a key from an agent: pass it as a ${{NAME}} reference in env (or in headers, for an address). The card asks the user for its value and keeps it in Kybern's secret store.",
        values_to_enter.join(", ")
    );
    Ok(())
}

/// A command line as one readable string: arguments with spaces or quotes are quoted.
pub fn command_line(command: &str, args: &[String]) -> String {
    std::iter::once(command)
        .chain(args.iter().map(String::as_str))
        .map(|part| {
            if part.is_empty() || part.contains(|ch: char| ch.is_whitespace() || ch == '"' || ch == '\'') {
                format!("'{}'", part.replace('\'', "'\\''"))
            } else {
                part.to_string()
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

/// The full address, or the command line.
pub fn target(transport: &McpTransport) -> String {
    match transport {
        McpTransport::Http { url, .. } => url.clone(),
        McpTransport::Stdio { command, args, .. } => command_line(command, args),
    }
}

/// The variables a server reads from the environment.
fn variables(transport: &McpTransport) -> Vec<String> {
    let values: Vec<&str> = match transport {
        McpTransport::Http { url, headers } => std::iter::once(url.as_str()).chain(headers.iter().map(|h| h.value.as_str())).collect(),
        McpTransport::Stdio { command, args, env, .. } => std::iter::once(command.as_str())
            .chain(args.iter().map(String::as_str))
            .chain(env.iter().map(|variable| variable.value.as_str()))
            .collect(),
    };
    let mut names: Vec<String> = Vec::new();
    for name in values.into_iter().flat_map(vars::reference_names) {
        if !names.contains(&name) {
            names.push(name);
        }
    }
    names
}

/// The variables the user can type a value for: references in a header or env value. The value takes the
/// reference's place, kept in the secret store. A reference in the address, command or arguments is read from
/// the environment Kybern runs in only (an argument is never secret).
pub fn fillable(transport: &McpTransport) -> Vec<String> {
    let values = match transport {
        McpTransport::Http { headers, .. } => headers,
        McpTransport::Stdio { env, .. } => env,
    };
    let mut names: Vec<String> = Vec::new();
    for name in values.iter().filter(|variable| !variable.value_redacted).flat_map(|variable| vars::reference_names(&variable.value)) {
        if !names.contains(&name) {
            names.push(name);
        }
    }
    names
}

/// The variables a listed server reads that the environment doesn't set: `fillable` ones the user can still
/// give with `kybern_request_secret`, and the rest, which only the environment Kybern runs in can set.
pub fn unset(transport: &McpTransport, lookup: &dyn Fn(&str) -> Option<String>) -> (Vec<String>, Vec<String>) {
    let fillable = fillable(transport);
    variables(transport).into_iter().filter(|name| lookup(name).is_none()).partition(|name| fillable.contains(name))
}

/// Put `value` in place of every `${name}` in `server`'s header or env values and keep those values secret. The
/// caller saves the server, which moves them to the secret store. Fails when no header or env value names it.
pub fn fill_secret(server_name: &str, server: &mut McpServer, name: &str, value: &str) -> Result<()> {
    let value = value.trim();
    ensure!(!value.is_empty(), "The value is empty. Nothing was saved.");
    // Saved values are expanded like any other, so a `${` in one would be read as a variable.
    ensure!(!value.contains("${"), "The value holds ${{, which Kybern would read as a variable. Nothing was saved.");
    let values = match &mut server.transport {
        McpTransport::Http { headers, .. } => headers,
        McpTransport::Stdio { env, .. } => env,
    };
    let mut filled = false;
    for variable in values.iter_mut().filter(|variable| !variable.value_redacted) {
        if let Some(next) = vars::fill(&variable.value, name, value) {
            variable.value = next;
            variable.secret = true;
            filled = true;
        }
    }
    if !filled {
        let names = fillable(&server.transport);
        if names.is_empty() {
            bail!("{server_name} has no header or env value that reads ${{{name}}}. Ask the user to change it in Settings → Tools.");
        }
        bail!("{server_name} has no header or env value that reads ${{{name}}}. It reads {}.", names.join(", "));
    }
    Ok(())
}

fn catalog_card(entry: &catalog::Entry) -> McpProposalCatalog {
    McpProposalCatalog {
        id: entry.id.into(),
        name: entry.name.into(),
        description: entry.description.into(),
        auth: entry.auth.as_str().into(),
    }
}

/// Turn the agent's arguments into a card, or find the server already listed. `found` lists the servers in
/// the harness configs; it is read only for a `found` proposal.
pub fn plan(args: ProposeArgs, gateway: &McpGatewaySettings, found: impl FnOnce() -> Vec<McpFoundServer>) -> Result<Plan> {
    let reason = some_text(&args.reason).map(|reason| {
        let reason = reason.lines().map(str::trim).filter(|line| !line.is_empty()).collect::<Vec<_>>().join(" ");
        if reason.chars().count() > REASON_MAX {
            format!("{}…", reason.chars().take(REASON_MAX - 1).collect::<String>().trim_end())
        } else {
            reason
        }
    });
    let Some(reason) = reason else { bail!("Pass reason: one line on why the user needs this server.") };
    let sources = [
        some_text(&args.catalog_id).is_some(),
        some_text(&args.found).is_some(),
        some_text(&args.url).is_some(),
        some_text(&args.command).is_some(),
    ];
    ensure!(
        sources.iter().filter(|given| **given).count() == 1,
        "Pass one of catalog_id (a service from the catalog), found (a server from kybern_mcp_found), url or command."
    );
    let own_settings = args.headers.is_some() || args.env.is_some() || args.args.is_some();
    let mut name = some_text(&args.name).map(str::to_string);
    let mut card_catalog = None;
    let mut found_in = None;
    let transport = if let Some(id) = some_text(&args.catalog_id) {
        ensure!(!own_settings, "With catalog_id, pass only name and reason: the catalog has the address.");
        let Some(entry) = catalog::find(id) else {
            let ids: Vec<&str> = catalog::CATALOG.iter().map(|entry| entry.id).collect();
            bail!(
                "The catalog has no service called {id}. Its ids: {}. For another service, pass its official url instead.",
                ids.join(", ")
            );
        };
        card_catalog = Some(entry);
        McpTransport::Http { url: entry.url.into(), headers: vec![] }
    } else if let Some(wanted) = some_text(&args.found) {
        ensure!(!own_settings, "With found, pass only name and reason: the server comes as the config states it.");
        let listed = found();
        let Some(server) = listed.into_iter().find(|server| server.name == wanted) else {
            bail!("No agent config names a server {wanted}. kybern_mcp_found lists them.");
        };
        if let Some(why) = &server.unsupported {
            bail!("{wanted} can't be added: {}.", if why == "sse" { "it only speaks the old SSE transport" } else { why.as_str() });
        }
        ensure!(
            server.values_to_enter.is_empty(),
            "{wanted} needs values the user types ({}). Ask them to add it from Settings → Tools, under Found in your agents.",
            server.values_to_enter.join(", ")
        );
        let Some(transport) = server.transport else { bail!("{wanted} can't be added.") };
        let agents: Vec<&str> = server.sources.iter().map(|source| source.agent.as_str()).collect();
        found_in = (!agents.is_empty()).then(|| {
            let mut unique: Vec<&str> = Vec::new();
            for agent in agents {
                if !unique.contains(&agent) {
                    unique.push(agent);
                }
            }
            unique.join(", ")
        });
        name.get_or_insert(server.name);
        transport
    } else if let Some(url) = some_text(&args.url) {
        ensure!(args.env.is_none() && args.args.is_none(), "env and args go with command. For an address, pass url and headers.");
        let mut written = Vec::new();
        found::blank_query_secrets(url, &mut written);
        refuse_written(&written)?;
        let headers = references_only(args.headers.as_ref().unwrap_or(&BTreeMap::new()), "header")?;
        // An address the catalog knows gets the catalog's words and logo.
        card_catalog = catalog::CATALOG.iter().find(|entry| catalog::same_address(entry.url, url));
        McpTransport::Http { url: url.to_string(), headers }
    } else {
        let command = some_text(&args.command).unwrap_or_default().to_string();
        ensure!(args.headers.is_none(), "headers go with url. For a command, pass args and env.");
        let given = args.args.clone().unwrap_or_default();
        let mut written = Vec::new();
        found::blank_arg_secrets(given.clone(), &mut written);
        refuse_written(&written)?;
        let env = references_only(args.env.as_ref().unwrap_or(&BTreeMap::new()), "variable")?;
        McpTransport::Stdio { command, args: given, cwd: None, env }
    };
    if let Some(entry) = card_catalog {
        name.get_or_insert_with(|| entry.id.to_string());
    }
    let Some(mut name) = name else { bail!("Pass name: what the server is called in the list, such as acme.") };
    ensure!(
        valid_mcp_server_name(&name),
        "{name} can't name a server: start with a lowercase letter, then use lowercase letters, digits, - and _, up to 48 characters, not starting with kybern."
    );
    if let Some((listed, _)) = gateway.servers.iter().find(|(_, server)| same_server(&server.transport, &transport)) {
        return Ok(Plan::Listed { name: listed.clone() });
    }
    if gateway.servers.contains_key(&name) {
        match card_catalog {
            // As Settings → Tools names a second one: the id with the first free number.
            Some(entry) if name == entry.id => {
                name = (2..)
                    .map(|n| format!("{}-{n}", entry.id))
                    .find(|candidate| !gateway.servers.contains_key(candidate))
                    .expect("a free name");
            }
            _ => bail!("A server named {name} is already in the list. Pass another name."),
        }
    }
    ensure!(
        gateway.servers.len() < MCP_MAX_SERVERS,
        "The list already has {MCP_MAX_SERVERS} servers, the most this machine keeps. Ask the user to remove one in Settings → Tools first."
    );
    let server = settings::with_defaults(server_for(transport), true);
    settings::check_server(&name, &server)?;
    let sign_in = card_catalog.is_some_and(|entry| entry.auth == SignIn::OAuth);
    Ok(Plan::Ask(Box::new(McpProposalInput {
        target: target(&server.transport),
        variables: variables(&server.transport),
        name,
        server,
        reason,
        catalog: card_catalog.map(catalog_card),
        found_in,
        sign_in,
    })))
}

/// What Approve did to the list.
#[derive(Debug, PartialEq, Eq)]
pub enum Added {
    /// Saved now.
    New,
    /// It was there already with the same address or command (saved by the client with a token, or meanwhile).
    AlreadyListed,
}

/// Approve: add the proposed server to this machine's list and turn it on for `thread`.
pub fn add(gateway: &mut McpGatewaySettings, thread: &str, proposal: &McpProposalInput) -> Result<Added> {
    let added = match gateway.servers.get(&proposal.name) {
        Some(listed) if same_server(&listed.transport, &proposal.server.transport) => Added::AlreadyListed,
        Some(_) => bail!("A different server named {} was added to the list meanwhile. Nothing was changed.", proposal.name),
        None => {
            // A token service is added only by the client, with the token the person pasted.
            if proposal.catalog.as_ref().is_some_and(|entry| entry.auth == SignIn::Token.as_str()) {
                bail!(
                    "{} signs in with a personal access token, which only the user can paste. Ask them to add it in Settings → Tools.",
                    proposal.catalog.as_ref().map(|entry| entry.name.as_str()).unwrap_or(&proposal.name)
                );
            }
            settings::check_server(&proposal.name, &proposal.server)?;
            gateway.servers.insert(proposal.name.clone(), proposal.server.clone());
            settings::check_count(gateway)?;
            Added::New
        }
    };
    let choice = gateway.threads.entry(thread.to_string()).or_default().entry(proposal.name.clone()).or_default();
    choice.enabled = Some(true);
    Ok(added)
}

/// The servers the harness configs name, as Settings → Tools lists them under Found in your agents.
pub fn found_here(store: &kybern_store::Store, settings: &kybern_protocol::Settings) -> Vec<McpFoundServer> {
    let gateway = &settings.mcp_gateway;
    let projects: Vec<(String, std::path::PathBuf)> = store
        .projects_list()
        .unwrap_or_default()
        .into_iter()
        .map(|project| (project.id.to_string(), std::path::PathBuf::from(project.path)))
        .collect();
    let home = directories::BaseDirs::new().map(|dirs| dirs.home_dir().to_path_buf()).unwrap_or_default();
    let listed = |name: &str| gateway.servers.contains_key(name);
    found::list(&super::env_lookup, &home, &projects, &found::account_dirs(settings), &listed)
}

/// A found server for an agent: where it is configured, what it reaches, and the names (never the values) of
/// what it reads.
pub fn found_row(server: &McpFoundServer) -> serde_json::Value {
    let (kind, address, command, args, names) = match &server.transport {
        Some(McpTransport::Http { url, headers }) => {
            ("http", Some(url.clone()), None, None, headers.iter().map(|header| format!("{} header", header.name)).collect::<Vec<_>>())
        }
        Some(McpTransport::Stdio { command, args, env, .. }) => {
            ("stdio", None, Some(command.clone()), Some(args.clone()), env.iter().map(|variable| variable.name.clone()).collect())
        }
        None => ("unknown", None, None, None, vec![]),
    };
    let mut row = serde_json::json!({
        "name": server.name,
        "kind": kind,
        "found_in": server.sources.iter().map(|source| format!("{} ({})", source.agent, source.file)).collect::<Vec<_>>(),
        "in_gateway": server.added,
    });
    if let Some(address) = address {
        row["address"] = address.into();
    }
    if let Some(command) = command {
        row["command"] = command.into();
        row["args"] = args.unwrap_or_default().into();
    }
    if !names.is_empty() {
        row["reads"] = names.into();
    }
    if let Some(why) = &server.unsupported {
        row["unsupported"] = why.clone().into();
    }
    if !server.values_to_enter.is_empty() {
        row["user_enters"] = server.values_to_enter.clone().into();
    }
    row
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn args(value: serde_json::Value) -> ProposeArgs {
        serde_json::from_value(value).unwrap()
    }

    fn ask(plan: Plan) -> McpProposalInput {
        match plan {
            Plan::Ask(input) => *input,
            other => panic!("expected a card, got {other:?}"),
        }
    }

    fn nothing_found() -> Vec<McpFoundServer> {
        panic!("only a found proposal reads the harness configs")
    }

    #[test]
    fn a_catalog_id_takes_the_catalogs_verified_address_and_words() {
        let gateway = McpGatewaySettings::default();
        let card =
            ask(plan(args(json!({"catalog_id": "sentry", "reason": "Read the errors behind issue 12"})), &gateway, nothing_found).unwrap());
        assert_eq!(card.name, "sentry");
        assert_eq!(card.target, "https://mcp.sentry.dev/mcp");
        assert_eq!(card.server.transport, McpTransport::Http { url: "https://mcp.sentry.dev/mcp".into(), headers: vec![] });
        let catalog = card.catalog.unwrap();
        assert_eq!(
            (catalog.name.as_str(), catalog.description.as_str(), catalog.auth.as_str()),
            ("Sentry", "Investigate errors and releases", "oauth")
        );
        assert!(card.sign_in, "an OAuth service signs in once it is added");

        // The agent can't steer a catalog id to another address.
        let steered = plan(args(json!({"catalog_id": "sentry", "reason": "r", "headers": {"X": "${X}"}})), &gateway, nothing_found);
        assert!(steered.unwrap_err().to_string().contains("only name and reason"));
        assert!(
            plan(args(json!({"catalog_id": "acme", "reason": "r"})), &gateway, nothing_found).unwrap_err().to_string().contains("linear")
        );
        // An address the catalog knows reads as the catalog's entry.
        let by_url = ask(plan(args(json!({"url": "https://mcp.linear.app/mcp", "reason": "r"})), &gateway, nothing_found).unwrap());
        assert_eq!((by_url.name.as_str(), by_url.catalog.unwrap().id.as_str()), ("linear", "linear"));
    }

    #[test]
    fn written_secrets_are_refused_and_references_kept() {
        let gateway = McpGatewaySettings::default();
        let refused = [
            json!({"name": "acme", "url": "https://mcp.acme.test/mcp", "headers": {"Authorization": "Bearer sk-live-123"}, "reason": "r"}),
            json!({"name": "acme", "url": "https://mcp.acme.test/mcp", "headers": {"X-Api-Key": "${KEY:-sk-live-123}"}, "reason": "r"}),
            json!({"name": "acme", "url": "https://mcp.acme.test/mcp?api_key=sk-live-123", "reason": "r"}),
            json!({"name": "acme", "command": "npx", "args": ["-y", "acme-mcp", "--api-key", "sk-live-123"], "reason": "r"}),
            json!({"name": "acme", "command": "npx", "args": ["acme-mcp", "--token=sk-live-123"], "reason": "r"}),
            json!({"name": "acme", "command": "npx", "args": ["acme-mcp"], "env": {"ACME_TOKEN": "sk-live-123"}, "reason": "r"}),
        ];
        for value in refused {
            let error = plan(args(value.clone()), &gateway, nothing_found).unwrap_err().to_string();
            assert!(error.contains("never takes a key from an agent"), "{value}: {error}");
        }
        let card = ask(
            plan(
                args(json!({"name": "acme", "command": "npx", "args": ["-y", "acme-mcp", "--token", "${ACME_TOKEN}"], "env": {"ACME_REGION": "${env:ACME_REGION}"}, "reason": "r"})),
                &gateway,
                nothing_found,
            )
            .unwrap(),
        );
        assert_eq!(card.target, "npx -y acme-mcp --token ${ACME_TOKEN}");
        assert_eq!(card.variables, vec!["ACME_TOKEN".to_string(), "ACME_REGION".to_string()]);
        assert!(!card.sign_in);
        let http = ask(
            plan(args(json!({"name": "acme", "url": "https://mcp.acme.test/mcp", "headers": {"Authorization": "Bearer ${ACME_TOKEN}"}, "reason": "r"})), &gateway, nothing_found)
                .unwrap(),
        );
        assert_eq!(http.variables, vec!["ACME_TOKEN".to_string()]);
    }

    #[test]
    fn a_typed_value_takes_the_references_place_and_is_kept_secret() {
        let gateway = McpGatewaySettings::default();
        let mut card = ask(
            plan(
                args(json!({"name": "kdi", "url": "https://kdi.test/mcp", "headers": {"Authorization": "Bearer ${KDI_TOKEN}", "X-Team": "${TEAM}"}, "reason": "r"})),
                &gateway,
                nothing_found,
            )
            .unwrap(),
        );
        assert_eq!(fillable(&card.server.transport), vec!["KDI_TOKEN".to_string(), "TEAM".to_string()]);
        fill_secret("kdi", &mut card.server, "KDI_TOKEN", " kdi_abc ").unwrap();
        let McpTransport::Http { headers, .. } = &card.server.transport else { panic!("an address") };
        assert_eq!(
            headers[0],
            McpVariable { name: "Authorization".into(), value: "Bearer kdi_abc".into(), secret: true, value_redacted: false }
        );
        assert_eq!((headers[1].value.as_str(), headers[1].secret), ("${TEAM}", false), "another reference stays as it was");
        let error = fill_secret("kdi", &mut card.server, "NOPE", "x").unwrap_err().to_string();
        assert!(error.contains("no header or env value that reads ${NOPE}") && error.contains("It reads TEAM"), "{error}");
        assert!(fill_secret("kdi", &mut card.server, "TEAM", "a${B}").unwrap_err().to_string().contains("read as a variable"));
        assert!(fill_secret("kdi", &mut card.server, "TEAM", "  ").is_err());

        // An argument is never secret: its reference is read from the environment only.
        let stdio = ask(
            plan(
                args(json!({"name": "acme", "command": "npx", "args": ["acme-mcp", "--token", "${ARG_TOKEN}"], "env": {"ACME_KEY": "${ACME_KEY}", "REGION": "${SET}"}, "reason": "r"})),
                &gateway,
                nothing_found,
            )
            .unwrap(),
        );
        assert_eq!(fillable(&stdio.server.transport), vec!["ACME_KEY".to_string(), "SET".to_string()]);
        let lookup = |name: &str| (name == "SET").then(String::new);
        assert_eq!(unset(&stdio.server.transport, &lookup), (vec!["ACME_KEY".to_string()], vec!["ARG_TOKEN".to_string()]));
    }

    #[test]
    fn a_server_already_listed_needs_no_card_and_a_taken_name_gets_a_number() {
        let mut gateway = McpGatewaySettings::default();
        gateway
            .servers
            .insert("errors".into(), server_for(McpTransport::Http { url: "https://mcp.sentry.dev/mcp/".into(), headers: vec![] }));
        let listed = plan(args(json!({"catalog_id": "sentry", "reason": "r"})), &gateway, nothing_found).unwrap();
        assert_eq!(listed, Plan::Listed { name: "errors".into() });
        gateway.servers.insert(
            "linear".into(),
            server_for(McpTransport::Stdio { command: "linear-mcp".into(), args: vec![], cwd: None, env: vec![] }),
        );
        assert_eq!(ask(plan(args(json!({"catalog_id": "linear", "reason": "r"})), &gateway, nothing_found).unwrap()).name, "linear-2");
        let taken = plan(args(json!({"name": "linear", "url": "https://mcp.acme.test/mcp", "reason": "r"})), &gateway, nothing_found);
        assert!(taken.unwrap_err().to_string().contains("already in the list"));
    }

    #[test]
    fn approving_adds_the_server_and_turns_it_on_for_the_thread() {
        let mut gateway = McpGatewaySettings::default();
        let card = ask(plan(args(json!({"catalog_id": "linear", "reason": "Track the bugs"})), &gateway, nothing_found).unwrap());
        assert_eq!(add(&mut gateway, "thread-1", &card).unwrap(), Added::New);
        assert_eq!(gateway.servers["linear"].transport, card.server.transport);
        assert_eq!(gateway.threads["thread-1"]["linear"].enabled, Some(true));
        // Approving the same card again changes nothing.
        assert_eq!(add(&mut gateway, "thread-1", &card).unwrap(), Added::AlreadyListed);
        assert_eq!(gateway.servers.len(), 1);

        // GitHub's token is pasted by the user: an Allow without it adds nothing; once the client saved it, the Allow
        // turns it on for the thread.
        let github = ask(plan(args(json!({"catalog_id": "github", "reason": "Open the pull request"})), &gateway, nothing_found).unwrap());
        assert!(!github.sign_in);
        assert!(add(&mut gateway, "thread-1", &github).unwrap_err().to_string().contains("personal access token"));
        assert!(!gateway.servers.contains_key("github"));
        let mut saved = github.server.clone();
        if let McpTransport::Http { headers, .. } = &mut saved.transport {
            headers.push(McpVariable { name: "Authorization".into(), value: String::new(), secret: true, value_redacted: true });
        }
        gateway.servers.insert("github".into(), saved);
        assert_eq!(add(&mut gateway, "thread-1", &github).unwrap(), Added::AlreadyListed);
        assert_eq!(gateway.threads["thread-1"]["github"].enabled, Some(true));
    }

    #[test]
    fn a_found_server_comes_as_its_config_states_it_unless_it_needs_typed_values() {
        let gateway = McpGatewaySettings::default();
        let found = |values_to_enter: Vec<String>| {
            move || {
                vec![McpFoundServer {
                    name: "playwright".into(),
                    transport: Some(McpTransport::Stdio {
                        command: "npx".into(),
                        args: vec!["@playwright/mcp@latest".into()],
                        cwd: None,
                        env: vec![],
                    }),
                    unsupported: None,
                    values_to_enter,
                    dropped: vec![],
                    sources: vec![kybern_protocol::McpFoundSource {
                        agent: "Claude".into(),
                        provider: None,
                        file: "~/.claude.json".into(),
                        project: None,
                        disabled: false,
                    }],
                    added: false,
                }]
            }
        };
        let card = ask(plan(args(json!({"found": "playwright", "reason": "Check the page"})), &gateway, found(vec![])).unwrap());
        assert_eq!(
            (card.name.as_str(), card.target.as_str(), card.found_in.as_deref()),
            ("playwright", "npx @playwright/mcp@latest", Some("Claude"))
        );
        assert_eq!(card.server.process, kybern_protocol::McpProcessMode::PerSession, "a browser server starts one per session");
        let typed = plan(args(json!({"found": "playwright", "reason": "r"})), &gateway, found(vec!["API_KEY".into()]));
        assert!(typed.unwrap_err().to_string().contains("Settings → Tools"));
        assert!(plan(args(json!({"found": "nope", "reason": "r"})), &gateway, found(vec![])).is_err());
    }

    #[test]
    fn a_proposal_needs_one_source_and_a_reason() {
        let gateway = McpGatewaySettings::default();
        assert!(plan(args(json!({"catalog_id": "linear"})), &gateway, nothing_found).unwrap_err().to_string().contains("reason"));
        assert!(plan(args(json!({"reason": "r"})), &gateway, nothing_found).is_err());
        assert!(plan(args(json!({"catalog_id": "linear", "url": "https://x.test", "reason": "r"})), &gateway, nothing_found).is_err());
        assert!(
            plan(args(json!({"url": "https://x.test/mcp", "reason": "r"})), &gateway, nothing_found)
                .unwrap_err()
                .to_string()
                .contains("Pass name")
        );
        assert!(plan(args(json!({"name": "Bad Name", "url": "https://x.test/mcp", "reason": "r"})), &gateway, nothing_found).is_err());
    }
}
