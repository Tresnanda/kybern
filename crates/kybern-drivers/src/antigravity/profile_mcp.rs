//! The MCP servers an `agy` profile already loads on its own, as T3 Code reads them
//! (`readAntigravityProfileMcpNames` in `apps/server/src/provider/acp/AntigravityAcpSupport.ts`): the
//! enabled entries of `<profile>/config/mcp_config.json`, and those of every loaded plugin's
//! `mcp_config.json` as `<plugin>_<server>`, the name agy reports them by. A session server with one of
//! these names is left out: agy would keep a second copy as `<name>_<hash>` next to the profile's.

use std::path::Path;

use serde_json::Value;

/// Where agy looks for a plugin's manifest, first match wins (T3 Code, `ANTIGRAVITY_PLUGIN_MANIFEST_PATHS`).
const PLUGIN_MANIFESTS: [&[&str]; 3] = [&[".antigravity-plugin", "plugin.json"], &[".gemini-plugin", "plugin.json"], &["plugin.json"]];

/// Every server name the profile at `profile` (a `.gemini` folder) loads itself. Unreadable files add nothing.
pub(crate) fn profile_mcp_names(profile: &Path) -> Vec<String> {
    let config = profile.join("config");
    let mut names = enabled_names(&config.join("mcp_config.json"));
    let plugins_dir = config.join("plugins");
    let Ok(entries) = std::fs::read_dir(&plugins_dir) else { return names };
    let mut plugins: Vec<String> = entries.flatten().filter_map(|entry| entry.file_name().into_string().ok()).collect();
    if plugins.is_empty() {
        return names;
    }
    plugins.sort();
    let preferences = read_json(&config.join("config.json")).and_then(|config| plugin_preferences(&config));
    for plugin in plugins {
        let dir = plugins_dir.join(&plugin);
        let enabled = preferences.as_ref().and_then(|preferences| preferences.get(&plugin)).and_then(|enabled| *enabled);
        if !plugin_loaded(&dir, enabled) {
            continue;
        }
        names.extend(enabled_names(&dir.join("mcp_config.json")).into_iter().map(|name| format!("{plugin}_{name}")));
    }
    names
}

fn read_json(path: &Path) -> Option<Value> {
    serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()
}

/// The servers of one `mcp_config.json` that aren't `"disabled": true`. A file that doesn't have the
/// shape (`mcpServers` of objects whose `disabled` is a boolean when present) counts as none.
fn enabled_names(path: &Path) -> Vec<String> {
    let Some(servers) = read_json(path).and_then(|config| config.get("mcpServers").and_then(Value::as_object).cloned()) else {
        return Vec::new();
    };
    let mut names = Vec::new();
    for (name, server) in servers {
        let Some(server) = server.as_object() else { return Vec::new() };
        match server.get("disabled") {
            None => names.push(name),
            Some(Value::Bool(false)) => names.push(name),
            Some(Value::Bool(true)) => {}
            Some(_) => return Vec::new(),
        }
    }
    names
}

/// `config.json`'s `plugins`: each plugin's `enabled`, when it says.
fn plugin_preferences(config: &Value) -> Option<std::collections::HashMap<String, Option<bool>>> {
    let Some(plugins) = config.get("plugins") else { return Some(Default::default()) };
    let mut preferences = std::collections::HashMap::new();
    for (name, plugin) in plugins.as_object()? {
        let enabled = match plugin.as_object()?.get("enabled") {
            None => None,
            Some(Value::Bool(enabled)) => Some(*enabled),
            Some(_) => return None,
        };
        preferences.insert(name.clone(), enabled);
    }
    Some(preferences)
}

/// agy skips a plugin without a manifest, with one that doesn't parse, or with `"disabled": true`
/// unless `config.json` enables it.
fn plugin_loaded(dir: &Path, enabled: Option<bool>) -> bool {
    if enabled == Some(false) {
        return false;
    }
    for segments in PLUGIN_MANIFESTS {
        let path = segments.iter().fold(dir.to_path_buf(), |path, segment| path.join(segment));
        let Ok(raw) = std::fs::read_to_string(&path) else { continue };
        let Ok(manifest) = serde_json::from_str::<Value>(raw.trim_start_matches('\u{feff}')) else { return false };
        return match manifest.get("disabled") {
            None | Some(Value::Bool(false)) => manifest.is_object(),
            Some(Value::Bool(true)) => manifest.is_object() && enabled == Some(true),
            Some(_) => false,
        };
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(path: &Path, text: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    #[test]
    fn the_profile_and_its_loaded_plugins_name_their_servers_as_agy_does() {
        let profile = tempfile::tempdir().unwrap();
        let config = profile.path().join("config");
        write(
            &config.join("mcp_config.json"),
            r#"{"mcpServers":{"kybern":{"command":"kybern"},"docs":{"serverUrl":"https://x"},"off":{"disabled":true}}}"#,
        );
        write(&config.join("config.json"), r#"{"plugins":{"enabled-by-config":{"enabled":true},"turned-off":{"enabled":false}}}"#);
        write(&config.join("plugins/tracker/.antigravity-plugin/plugin.json"), "\u{feff}{}");
        write(&config.join("plugins/tracker/mcp_config.json"), r#"{"mcpServers":{"issues":{},"old":{"disabled":true}}}"#);
        write(&config.join("plugins/enabled-by-config/plugin.json"), r#"{"disabled":true}"#);
        write(&config.join("plugins/enabled-by-config/mcp_config.json"), r#"{"mcpServers":{"a":{}}}"#);
        write(&config.join("plugins/disabled/plugin.json"), r#"{"disabled":true}"#);
        write(&config.join("plugins/disabled/mcp_config.json"), r#"{"mcpServers":{"b":{}}}"#);
        write(&config.join("plugins/turned-off/plugin.json"), "{}");
        write(&config.join("plugins/turned-off/mcp_config.json"), r#"{"mcpServers":{"c":{}}}"#);
        write(&config.join("plugins/no-manifest/mcp_config.json"), r#"{"mcpServers":{"d":{}}}"#);
        let mut names = profile_mcp_names(profile.path());
        names.sort();
        assert_eq!(names, ["docs", "enabled-by-config_a", "kybern", "tracker_issues"]);
    }

    #[test]
    fn a_missing_or_malformed_config_names_nothing() {
        let profile = tempfile::tempdir().unwrap();
        assert!(profile_mcp_names(profile.path()).is_empty());
        write(&profile.path().join("config/mcp_config.json"), r#"{"mcpServers":{"a":{},"b":{"disabled":"yes"}}}"#);
        assert!(profile_mcp_names(profile.path()).is_empty(), "a file agy's schema rejects counts as none, as in T3 Code");
    }
}
