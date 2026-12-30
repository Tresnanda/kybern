//! "Found in your agents": the MCP servers the harnesses load from their own config files (T3's
//! `AgentMcpServers`). Read only: Kybern never writes those files (D12). A value written straight into a
//! config is left behind for the user to enter again; a plain `${NAME}` reference comes along.
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use kybern_protocol::{McpFoundServer, McpFoundSource, McpTransport, McpVariable, ProviderKind};
use serde_json::Value;

use super::vars;

/// One server as one config file states it.
#[derive(Debug, Clone, PartialEq)]
pub struct Found {
    pub name: String,
    pub transport: Option<McpTransport>,
    pub unsupported: Option<String>,
    pub values_to_enter: Vec<String>,
    pub dropped: Vec<String>,
    pub disabled: bool,
    pub project: Option<String>,
}

/// The `mcpServers` keys Claude, Cursor, Kiro and Antigravity share.
const JSON_ENTRY_KEYS: &[&str] = &["type", "command", "args", "env", "url", "serverUrl", "httpUrl", "headers", "disabled", "enabled"];
const CODEX_ENTRY_KEYS: &[&str] =
    &["command", "args", "env", "env_vars", "url", "bearer_token_env_var", "http_headers", "env_http_headers", "enabled"];

/// Written values stay behind (empty, secret) for the user to enter again; a plain reference comes along.
fn variables(record: Option<&Value>, values_to_enter: &mut Vec<String>, label: impl Fn(&str) -> String) -> Vec<McpVariable> {
    let Some(record) = record.and_then(Value::as_object) else { return vec![] };
    record
        .iter()
        .filter_map(|(name, value)| {
            let value = value.as_str()?;
            if vars::is_plain_reference(value) {
                Some(McpVariable { name: name.clone(), value: value.into(), secret: false, value_redacted: false })
            } else {
                values_to_enter.push(label(name));
                Some(McpVariable { name: name.clone(), value: String::new(), secret: true, value_redacted: false })
            }
        })
        .collect()
}

/// Whether an argument, header or query parameter of this name carries a credential (`--api-key`,
/// `--token`, `access_token`, `X-Api-Key`, `Authorization`).
fn names_a_secret(name: &str) -> bool {
    let name: String = name.trim_start_matches('-').chars().filter(char::is_ascii_alphanumeric).collect::<String>().to_ascii_lowercase();
    ["key", "token", "secret", "password", "passwd", "credential", "credentials", "authorization"].iter().any(|end| name.ends_with(end))
        || matches!(name.as_str(), "auth" | "pat" | "pass" | "bearer" | "sig" | "signature")
}

/// A written credential stays behind; a plain reference (`${TOKEN}`, `Bearer ${TOKEN}`) comes along.
fn written(value: &str) -> bool {
    !value.trim().is_empty() && !vars::is_plain_reference(value.trim())
}

/// `address` with the values of its credential query parameters (`?key=…`, `&token=…`) left empty.
pub(crate) fn blank_query_secrets(address: &str, values_to_enter: &mut Vec<String>) -> String {
    let Some((base, query)) = address.split_once('?') else { return address.to_string() };
    let (query, fragment) = match query.split_once('#') {
        Some((query, fragment)) => (query, Some(fragment)),
        None => (query, None),
    };
    let pairs: Vec<String> = query
        .split('&')
        .map(|pair| match pair.split_once('=') {
            Some((name, value)) if names_a_secret(name) && written(value) => {
                values_to_enter.push(format!("{name} in the address"));
                format!("{name}=")
            }
            _ => pair.to_string(),
        })
        .collect();
    let mut out = format!("{base}?{}", pairs.join("&"));
    if let Some(fragment) = fragment {
        out.push('#');
        out.push_str(fragment);
    }
    out
}

/// A command's arguments with written credentials left empty, for the user to enter again: `--api-key=…`,
/// `--token …`, `Authorization: Bearer …` (mcp-remote's `--header`), and credential query parameters of an
/// address.
pub(crate) fn blank_arg_secrets(args: Vec<String>, values_to_enter: &mut Vec<String>) -> Vec<String> {
    let mut out: Vec<String> = Vec::with_capacity(args.len());
    let mut value_of: Option<String> = None;
    for arg in args {
        if let Some(flag) = value_of.take()
            && !arg.starts_with('-')
        {
            if written(&arg) {
                values_to_enter.push(format!("{flag} argument"));
                out.push(String::new());
            } else {
                out.push(arg);
            }
            continue;
        }
        if arg.starts_with('-') {
            match arg.split_once('=') {
                Some((flag, value)) if names_a_secret(flag) => {
                    if written(value) {
                        values_to_enter.push(format!("{flag} argument"));
                        out.push(format!("{flag}="));
                    } else {
                        out.push(arg);
                    }
                }
                Some(_) => out.push(arg),
                None => {
                    if names_a_secret(&arg) {
                        value_of = Some(arg.clone());
                    }
                    out.push(arg);
                }
            }
            continue;
        }
        if let Some((name, value)) = arg.split_once(':')
            && !name.contains(['/', ' '])
            && names_a_secret(name)
            && written(value)
        {
            values_to_enter.push(format!("{name} header"));
            out.push(format!("{name}: "));
            continue;
        }
        out.push(if arg.contains("://") { blank_query_secrets(&arg, values_to_enter) } else { arg });
    }
    out
}

fn strings(value: Option<&Value>) -> Vec<String> {
    value
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(|item| item.as_str().map(str::to_string)).collect())
        .unwrap_or_default()
}

fn json_entry(name: &str, entry: &Value, project: Option<&str>) -> Option<Found> {
    let entry = entry.as_object()?;
    let mut found = Found {
        name: name.to_string(),
        transport: None,
        unsupported: None,
        values_to_enter: vec![],
        dropped: entry.keys().filter(|key| !JSON_ENTRY_KEYS.contains(&key.as_str())).cloned().collect(),
        disabled: entry.get("disabled").and_then(Value::as_bool) == Some(true)
            || entry.get("enabled").and_then(Value::as_bool) == Some(false),
        project: project.map(str::to_string),
    };
    if let Some(command) = entry.get("command").and_then(Value::as_str) {
        let env = variables(entry.get("env"), &mut found.values_to_enter, str::to_string);
        let args = blank_arg_secrets(strings(entry.get("args")), &mut found.values_to_enter);
        found.transport = Some(McpTransport::Stdio { command: command.into(), args, cwd: None, env });
        return Some(found);
    }
    let url = ["url", "serverUrl", "httpUrl"].iter().find_map(|key| entry.get(*key).and_then(Value::as_str))?;
    if entry.get("type").and_then(Value::as_str) == Some("sse") {
        found.unsupported = Some("sse".into());
        return Some(found);
    }
    let url = blank_query_secrets(url, &mut found.values_to_enter);
    let headers = variables(entry.get("headers"), &mut found.values_to_enter, |header| format!("{header} header"));
    found.transport = Some(McpTransport::Http { url, headers });
    Some(found)
}

fn json_servers(servers: Option<&Value>, project: Option<&str>) -> Vec<Found> {
    servers
        .and_then(Value::as_object)
        .map(|servers| servers.iter().filter_map(|(name, entry)| json_entry(name, entry, project)).collect())
        .unwrap_or_default()
}

/// A JSON (or JSONC) file with a top-level `mcpServers`.
pub fn parse_mcp_servers_json(text: &str) -> Vec<Found> {
    kybern_drivers::coordinator_mcp::parse_json_config(text).map(|file| json_servers(file.get("mcpServers"), None)).unwrap_or_default()
}

/// Claude's `.claude.json`: user servers, then each project's own.
pub fn parse_claude_json(text: &str) -> Vec<Found> {
    let Some(file) = kybern_drivers::coordinator_mcp::parse_json_config(text) else { return vec![] };
    let mut found = json_servers(file.get("mcpServers"), None);
    if let Some(projects) = file.get("projects").and_then(Value::as_object) {
        for (folder, project) in projects {
            found.extend(json_servers(project.get("mcpServers"), Some(folder)));
        }
    }
    found
}

/// A TOML item as JSON, for the same handling as the JSON configs.
fn toml_value(item: &toml_edit::Item) -> Value {
    match item {
        toml_edit::Item::Value(value) => toml_plain(value),
        toml_edit::Item::Table(table) => Value::Object(table.iter().map(|(key, item)| (key.to_string(), toml_value(item))).collect()),
        toml_edit::Item::ArrayOfTables(tables) => {
            Value::Array(tables.iter().map(|table| toml_value(&toml_edit::Item::Table(table.clone()))).collect())
        }
        toml_edit::Item::None => Value::Null,
    }
}

fn toml_plain(value: &toml_edit::Value) -> Value {
    match value {
        toml_edit::Value::String(text) => Value::String(text.value().clone()),
        toml_edit::Value::Integer(number) => Value::from(*number.value()),
        toml_edit::Value::Float(number) => serde_json::Number::from_f64(*number.value()).map(Value::Number).unwrap_or(Value::Null),
        toml_edit::Value::Boolean(flag) => Value::Bool(*flag.value()),
        toml_edit::Value::Datetime(date) => Value::String(date.value().to_string()),
        toml_edit::Value::Array(items) => Value::Array(items.iter().map(toml_plain).collect()),
        toml_edit::Value::InlineTable(table) => {
            Value::Object(table.iter().map(|(key, value)| (key.to_string(), toml_plain(value))).collect())
        }
    }
}

/// One entry per name, the first winning: a value written out beats one passed through.
fn first_by_name(entries: Vec<McpVariable>, key: impl Fn(&str) -> String) -> Vec<McpVariable> {
    let mut seen = Vec::new();
    entries
        .into_iter()
        .filter(|entry| {
            let name = key(&entry.name);
            if seen.contains(&name) {
                return false;
            }
            seen.push(name);
            true
        })
        .collect()
}

/// Codex's `config.toml` `[mcp_servers.<name>]` tables.
pub fn parse_codex_toml(text: &str) -> Vec<Found> {
    let Ok(document) = text.parse::<toml_edit::DocumentMut>() else { return vec![] };
    let Some(servers) = document.get("mcp_servers") else { return vec![] };
    let Value::Object(servers) = toml_value(servers) else { return vec![] };
    let plain = |name: &str| McpVariable { name: name.into(), value: format!("${{{name}:-}}"), secret: false, value_redacted: false };
    servers
        .iter()
        .filter_map(|(name, entry)| {
            let entry = entry.as_object()?;
            let mut found = Found {
                name: name.clone(),
                transport: None,
                unsupported: None,
                values_to_enter: vec![],
                dropped: entry.keys().filter(|key| !CODEX_ENTRY_KEYS.contains(&key.as_str())).cloned().collect(),
                disabled: entry.get("enabled").and_then(Value::as_bool) == Some(false),
                project: None,
            };
            // Names Codex passes through from its own environment, skipping unset ones: an empty default keeps
            // the whole server from being left out over one of them.
            let passed: Vec<McpVariable> = strings(entry.get("env_vars")).iter().map(|variable| plain(variable)).collect();
            if let Some(command) = entry.get("command").and_then(Value::as_str) {
                let mut env = variables(entry.get("env"), &mut found.values_to_enter, str::to_string);
                env.extend(passed);
                let env = first_by_name(env, str::to_string);
                let args = blank_arg_secrets(strings(entry.get("args")), &mut found.values_to_enter);
                found.transport = Some(McpTransport::Stdio { command: command.into(), args, cwd: None, env });
                return Some(found);
            }
            let url = blank_query_secrets(entry.get("url").and_then(Value::as_str)?, &mut found.values_to_enter);
            let mut headers = variables(entry.get("http_headers"), &mut found.values_to_enter, |header| format!("{header} header"));
            if let Some(bearer) = entry.get("bearer_token_env_var").and_then(Value::as_str) {
                headers.push(McpVariable {
                    name: "Authorization".into(),
                    value: format!("Bearer ${{{bearer}}}"),
                    secret: false,
                    value_redacted: false,
                });
            }
            if let Some(map) = entry.get("env_http_headers").and_then(Value::as_object) {
                for (header, variable) in map {
                    if let Some(variable) = variable.as_str() {
                        headers.push(McpVariable {
                            name: header.clone(),
                            value: format!("${{{variable}:-}}"),
                            secret: false,
                            value_redacted: false,
                        });
                    }
                }
            }
            let headers = first_by_name(headers, |header| header.to_ascii_lowercase());
            found.transport = Some(McpTransport::Http { url, headers });
            Some(found)
        })
        .collect()
}

/// A config file to read, and the agent it belongs to.
struct ConfigFile {
    agent: &'static str,
    provider: Option<ProviderKind>,
    path: PathBuf,
    parse: fn(&str) -> Vec<Found>,
}

/// Every file a harness keeps its MCP servers in, from the environment Kybern runs in, plus each project's
/// `.mcp.json` (Claude's project servers).
fn config_files(
    env: &dyn Fn(&str) -> Option<String>,
    home: &Path,
    projects: &[(String, PathBuf)],
    accounts: &[(ProviderKind, PathBuf)],
) -> Vec<ConfigFile> {
    let dir = |variable: &str, fallback: &str| {
        env(variable)
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(fallback))
    };
    let mut files = vec![
        ConfigFile {
            agent: "Claude",
            provider: Some(ProviderKind::ClaudeCode),
            path: dir("CLAUDE_CONFIG_DIR", "").join(".claude.json"),
            parse: parse_claude_json,
        },
        ConfigFile {
            agent: "Codex",
            provider: Some(ProviderKind::Codex),
            path: dir("CODEX_HOME", ".codex").join("config.toml"),
            parse: parse_codex_toml,
        },
        ConfigFile {
            // Grok Build reads this file as well, from when it was Cursor; the editor still writes it.
            agent: "Cursor",
            provider: Some(ProviderKind::Cursor),
            path: dir("CURSOR_CONFIG_DIR", ".cursor").join("mcp.json"),
            parse: parse_mcp_servers_json,
        },
        ConfigFile { agent: "Kiro", provider: None, path: home.join(".kiro/settings/mcp.json"), parse: parse_mcp_servers_json },
        ConfigFile {
            agent: "Antigravity",
            provider: Some(ProviderKind::Antigravity),
            path: home.join(".gemini/antigravity/mcp_config.json"),
            parse: parse_mcp_servers_json,
        },
    ];
    // Each account Kybern signs a harness into keeps its own config, beside the machine's login: Claude's
    // `CLAUDE_CONFIG_DIR`, Codex's `CODEX_HOME`, Antigravity's home.
    for (kind, dir) in accounts {
        let file = |agent, path: PathBuf, parse| ConfigFile { agent, provider: Some(*kind), path, parse };
        let file = match kind {
            ProviderKind::ClaudeCode => file("Claude", dir.join(".claude.json"), parse_claude_json as fn(&str) -> Vec<Found>),
            ProviderKind::Codex => file("Codex", dir.join("config.toml"), parse_codex_toml),
            ProviderKind::Antigravity => file("Antigravity", dir.join(".gemini/antigravity/mcp_config.json"), parse_mcp_servers_json),
            _ => continue,
        };
        if files.iter().all(|known| known.path != file.path) {
            files.push(file);
        }
    }
    for (_, root) in projects {
        files.push(ConfigFile {
            agent: "Claude",
            provider: Some(ProviderKind::ClaudeCode),
            path: root.join(".mcp.json"),
            parse: parse_project_mcp_json,
        });
    }
    files
}

fn parse_project_mcp_json(text: &str) -> Vec<Found> {
    parse_mcp_servers_json(text)
}

/// Two files name the same server when everything Kybern would save matches.
fn same_server_key(found: &Found) -> String {
    let exact = |text: &str| format!("{}:{text}", text.len());
    let mut parts = vec![exact(&found.name)];
    match &found.transport {
        None => parts.push(exact(found.unsupported.as_deref().unwrap_or(""))),
        Some(McpTransport::Stdio { command, args, env, .. }) => {
            parts.push(exact("stdio"));
            parts.push(exact(command));
            parts.extend(args.iter().map(|arg| exact(arg)));
            parts.extend(env.iter().flat_map(|variable| [exact(&variable.name), exact(&variable.value)]));
        }
        Some(McpTransport::Http { url, headers }) => {
            parts.push(exact("http"));
            parts.push(exact(url));
            parts.extend(headers.iter().flat_map(|variable| [exact(&variable.name), exact(&variable.value)]));
        }
    }
    parts.concat()
}

fn tilde(home: &Path, path: &Path) -> String {
    match path.strip_prefix(home) {
        Ok(rest) if rest.as_os_str().is_empty() => "~".into(),
        Ok(rest) => format!("~/{}", rest.display()),
        Err(_) => path.display().to_string(),
    }
}

/// The folders of the accounts Kybern signs harnesses into, whose configs can name servers too.
pub fn account_dirs(settings: &kybern_protocol::Settings) -> Vec<(ProviderKind, PathBuf)> {
    [ProviderKind::ClaudeCode, ProviderKind::Codex, ProviderKind::Antigravity]
        .into_iter()
        .flat_map(|kind| {
            settings
                .providers
                .get(&kind)
                .into_iter()
                .flat_map(|provider| provider.accounts.values())
                .filter(|account| !account.directory.trim().is_empty())
                .map(move |account| (kind, PathBuf::from(&account.directory)))
        })
        .collect()
}

/// Every server the harness configs name. The same server in several files is listed once, with each
/// file it came from; a missing or unreadable file names none. `listed` are the gateway's names.
pub fn list(
    env: &dyn Fn(&str) -> Option<String>,
    home: &Path,
    projects: &[(String, PathBuf)],
    accounts: &[(ProviderKind, PathBuf)],
    listed: &dyn Fn(&str) -> bool,
) -> Vec<McpFoundServer> {
    let mut merged: Vec<(String, McpFoundServer)> = Vec::new();
    let mut index: BTreeMap<String, usize> = BTreeMap::new();
    for file in config_files(env, home, projects, accounts) {
        let Ok(metadata) = std::fs::metadata(&file.path) else { continue };
        // Configs are small; refuse a large file rather than read it.
        if metadata.len() > 2 * 1024 * 1024 {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(&file.path) else { continue };
        for found in (file.parse)(&text) {
            let project = found.project.clone().or_else(|| {
                projects.iter().find(|(_, root)| file.path.parent() == Some(root.as_path())).map(|(_, root)| root.display().to_string())
            });
            let source = McpFoundSource {
                agent: file.agent.into(),
                provider: file.provider,
                file: tilde(home, &file.path),
                project: project.map(|folder| tilde(home, Path::new(&folder))),
                disabled: found.disabled,
            };
            let key = same_server_key(&found);
            match index.get(&key) {
                Some(&at) => {
                    let server = &mut merged[at].1;
                    server.sources.push(source);
                    for setting in found.dropped {
                        if !server.dropped.contains(&setting) {
                            server.dropped.push(setting);
                        }
                    }
                }
                None => {
                    index.insert(key.clone(), merged.len());
                    merged.push((
                        key,
                        McpFoundServer {
                            added: listed(&found.name),
                            name: found.name,
                            transport: found.transport,
                            unsupported: found.unsupported,
                            values_to_enter: found.values_to_enter,
                            dropped: found.dropped,
                            sources: vec![source],
                        },
                    ));
                }
            }
        }
    }
    merged.into_iter().map(|(_, server)| server).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_json_keeps_references_and_blanks_written_values() {
        let text = r#"{
          "mcpServers": {
            "github": {"type": "http", "url": "https://api.githubcopilot.com/mcp/", "headers": {"Authorization": "Bearer ghp_literal"}},
            "memory": {"command": "npx", "args": ["-y", "@mcp/memory"], "env": {"API_KEY": "${MEMORY_KEY}", "SECRET": "${X:-sk-default}"}, "alwaysAllow": []},
            "legacy": {"type": "sse", "url": "https://old.example/sse"}
          },
          "projects": {"/work/app": {"mcpServers": {"local": {"command": "local-mcp"}}}}
        }"#;
        let found = parse_claude_json(text);
        let by_name = |name: &str| found.iter().find(|server| server.name == name).unwrap();
        let github = by_name("github");
        let Some(McpTransport::Http { headers, .. }) = &github.transport else { panic!() };
        assert_eq!(headers[0], McpVariable { name: "Authorization".into(), value: String::new(), secret: true, value_redacted: false });
        assert_eq!(github.values_to_enter, vec!["Authorization header"]);
        let memory = by_name("memory");
        let Some(McpTransport::Stdio { command, args, env, .. }) = &memory.transport else { panic!() };
        assert_eq!((command.as_str(), args.len()), ("npx", 2));
        assert_eq!(env[0].value, "${MEMORY_KEY}");
        // A default could hold the key itself.
        assert!(env[1].value.is_empty() && env[1].secret);
        assert_eq!(memory.dropped, vec!["alwaysAllow"]);
        assert_eq!(by_name("legacy").unsupported.as_deref(), Some("sse"));
        assert_eq!(by_name("local").project.as_deref(), Some("/work/app"));
    }

    /// `mcp.found` never hands back a credential written into a command line or an address; the import
    /// dialog asks for each again. References and ordinary arguments come along unchanged.
    #[test]
    fn written_credentials_in_arguments_and_addresses_stay_behind() {
        let text = r#"{
          "mcpServers": {
            "cli": {"command": "srv", "args": ["--api-key=sk-live-1", "--token", "tok-2", "--port", "8080", "--key=${KEY}", "--auth", "${AUTH}", "--verbose"]},
            "remote": {"command": "npx", "args": ["mcp-remote", "https://mcp.example.com/sse?token=abc&team=core", "--header", "Authorization: Bearer ghp_3"]},
            "web": {"url": "https://mcp.example.com/mcp?api_key=k-4&region=eu#top"}
          }
        }"#;
        let found = parse_mcp_servers_json(text);
        let by_name = |name: &str| found.iter().find(|server| server.name == name).unwrap();
        let printed = format!("{found:?}");
        for secret in ["sk-live-1", "tok-2", "abc", "ghp_3", "k-4"] {
            assert!(!printed.contains(secret), "{secret} leaked: {printed}");
        }
        let cli = by_name("cli");
        let Some(McpTransport::Stdio { args, .. }) = &cli.transport else { panic!() };
        assert_eq!(args, &["--api-key=", "--token", "", "--port", "8080", "--key=${KEY}", "--auth", "${AUTH}", "--verbose"]);
        assert_eq!(cli.values_to_enter, vec!["--api-key argument", "--token argument"]);
        let remote = by_name("remote");
        let Some(McpTransport::Stdio { args, .. }) = &remote.transport else { panic!() };
        assert_eq!(args, &["mcp-remote", "https://mcp.example.com/sse?token=&team=core", "--header", "Authorization: "]);
        assert_eq!(remote.values_to_enter, vec!["token in the address", "Authorization header"]);
        let web = by_name("web");
        let Some(McpTransport::Http { url, .. }) = &web.transport else { panic!() };
        assert_eq!(url, "https://mcp.example.com/mcp?api_key=&region=eu#top");
        assert_eq!(web.values_to_enter, vec!["api_key in the address"]);
    }

    #[test]
    fn codex_toml_maps_bearer_and_passed_through_variables() {
        let text = r#"
[mcp_servers.linear]
url = "https://mcp.linear.app/mcp"
bearer_token_env_var = "LINEAR_TOKEN"
http_headers = { "X-Team" = "literal-team" }
startup_timeout_sec = 20

[mcp_servers.files]
command = "files-mcp"
args = ["--root", "."]
env = { "A" = "written" }
env_vars = ["HOME_TOKEN"]
enabled = false
"#;
        let found = parse_codex_toml(text);
        let linear = found.iter().find(|server| server.name == "linear").unwrap();
        let Some(McpTransport::Http { headers, .. }) = &linear.transport else { panic!() };
        assert_eq!(
            headers.iter().map(|header| (header.name.as_str(), header.value.as_str())).collect::<Vec<_>>(),
            vec![("X-Team", ""), ("Authorization", "Bearer ${LINEAR_TOKEN}")]
        );
        assert_eq!(linear.dropped, vec!["startup_timeout_sec"]);
        let files = found.iter().find(|server| server.name == "files").unwrap();
        assert!(files.disabled);
        let Some(McpTransport::Stdio { env, .. }) = &files.transport else { panic!() };
        assert_eq!(env.iter().map(|variable| variable.value.as_str()).collect::<Vec<_>>(), vec!["", "${HOME_TOKEN:-}"]);
        assert!(parse_codex_toml("not = [toml").is_empty());
    }

    #[test]
    fn accounts_kybern_signs_in_are_read_beside_the_machine_login() {
        let home = crate::network::testutil::TempDir::new("mcp-found-accounts");
        let claude = home.path().join("accounts/claude-code/a");
        let codex = home.path().join("accounts/codex/b");
        std::fs::create_dir_all(&claude).unwrap();
        std::fs::create_dir_all(&codex).unwrap();
        std::fs::write(home.path().join(".claude.json"), r#"{"mcpServers":{"aws":{"command":"aws"}}}"#).unwrap();
        std::fs::write(claude.join(".claude.json"), r#"{"mcpServers":{"gsc":{"command":"gsc"}}}"#).unwrap();
        std::fs::write(codex.join("config.toml"), "[mcp_servers.docs]\nurl = \"https://docs\"\n").unwrap();
        let accounts = [(ProviderKind::ClaudeCode, claude), (ProviderKind::Codex, codex)];
        let found = list(&|_| None, home.path(), &[], &accounts, &|_| false);
        let names: Vec<_> = found.iter().map(|server| server.name.as_str()).collect();
        assert!(names.contains(&"aws") && names.contains(&"gsc") && names.contains(&"docs"), "{names:?}");
        let gsc = found.iter().find(|server| server.name == "gsc").unwrap();
        assert_eq!(gsc.sources[0].file, "~/accounts/claude-code/a/.claude.json");
        assert_eq!(gsc.sources[0].provider, Some(ProviderKind::ClaudeCode));
    }

    #[test]
    fn listing_merges_the_same_server_from_several_files() {
        let home = crate::network::testutil::TempDir::new("mcp-found");
        let codex = home.path().join("codex-home");
        std::fs::create_dir_all(&codex).unwrap();
        std::fs::create_dir_all(home.path().join(".cursor")).unwrap();
        std::fs::write(home.path().join(".claude.json"), r#"{"mcpServers":{"memory":{"command":"mem"}}}"#).unwrap();
        std::fs::write(home.path().join(".cursor/mcp.json"), r#"{"mcpServers":{"memory":{"command":"mem"},"other":{"url":"https://o"}}}"#)
            .unwrap();
        std::fs::write(codex.join("config.toml"), "[mcp_servers.memory]\ncommand = \"mem\"\n").unwrap();
        let codex_home = codex.to_string_lossy().into_owned();
        let env = move |name: &str| (name == "CODEX_HOME").then(|| codex_home.clone());
        let found = list(&env, home.path(), &[], &[], &|name| name == "other");
        assert_eq!(found.len(), 2);
        let memory = &found[0];
        assert_eq!(memory.sources.iter().map(|source| source.agent.as_str()).collect::<Vec<_>>(), vec!["Claude", "Codex", "Cursor"]);
        assert_eq!(memory.sources[0].file, "~/.claude.json");
        assert!(!memory.added && found[1].added);
    }
}
