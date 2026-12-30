//! `settings.json` from when Cursor and Grok Build were two agents. Both are `cursor` now, and one document can
//! hold a `grok-build` entry beside it: what only that one had (a key, a program, a model) is taken over once. The
//! entry itself stays in the file, unread, so that an older Kybern still finds it.

use kybern_protocol::{GROK_BUILD_ALIAS, ProviderKind};
use serde_json::{Map, Value};

/// In the file once it was saved with both in one: what the user removes from Grok Build after that stays removed.
/// An older Kybern drops it when it saves, and what it saved is taken over again.
const JOINED: &str = "grok_build_joined";

/// Make `document` one with a single Grok Build. Returns its old entry, for [`keep`].
pub fn join(document: &mut Value) -> Option<Value> {
    let joined = document.get(JOINED).is_some();
    for path in ["/accounts_shared/defaults", "/compaction/auto_compact_tokens", "/coordinator_mcp_servers"] {
        rename(document.pointer_mut(path));
    }
    for project in document.pointer_mut("/accounts_shared/projects").and_then(Value::as_object_mut).into_iter().flatten() {
        rename(Some(project.1));
    }
    let providers = document.get_mut("providers")?.as_object_mut()?;
    let old = providers.remove(GROK_BUILD_ALIAS)?;
    if !joined && let Some(old) = old.as_object() {
        let one = providers.entry(ProviderKind::Cursor.as_str()).or_insert_with(|| Value::Object(Map::new()));
        if let Some(one) = one.as_object_mut() {
            fill(one, old);
        }
    }
    Some(old)
}

/// Put the old entry back into a document that is about to be saved.
pub fn keep(document: &mut Value, old: Option<&Value>) {
    let (Some(old), Some(document)) = (old, document.as_object_mut()) else { return };
    if let Some(providers) = document.get_mut("providers").and_then(Value::as_object_mut) {
        providers.insert(GROK_BUILD_ALIAS.into(), old.clone());
        document.insert(JOINED.into(), true.into());
    }
}

/// Cursor's own value counts where a map has one for each.
fn rename(map: Option<&mut Value>) {
    let Some(map) = map.and_then(Value::as_object_mut) else { return };
    if let Some(old) = map.remove(GROK_BUILD_ALIAS) {
        map.entry(ProviderKind::Cursor.as_str()).or_insert(old);
    }
}

fn fill(one: &mut Map<String, Value>, old: &Map<String, Value>) {
    for (key, value) in old {
        match (one.get_mut(key), value) {
            (None, _) => drop(one.insert(key.clone(), value.clone())),
            (Some(Value::Object(one)), Value::Object(old)) => fill(one, old),
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::network::testutil::TempDir;
    use crate::settings::SettingsStore;
    use serde_json::json;

    fn saved(path: &std::path::Path) -> Value {
        serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
    }

    #[test]
    fn a_key_of_the_old_grok_build_is_taken_over_once_and_its_entry_stays_for_an_older_kybern() {
        let dir = TempDir::new("one-grok-build");
        let path = dir.path().join("settings.json");
        let old = json!({ "binary": "/opt/grok", "env": { "XAI_API_KEY": "xai-made-up", "SAME": "grok" } });
        let document = json!({
            "default_provider": "grok-build",
            "providers": { "cursor": { "model": "composer", "env": { "SAME": "cursor" } }, "grok-build": old },
            "accounts_shared": { "defaults": { "cursor": "cursor:me@example.com", "grok-build": "default" } },
        });
        std::fs::write(&path, document.to_string()).unwrap();

        let store = SettingsStore::load(&path).unwrap();
        let settings = store.get();
        assert_eq!(settings.default_provider, ProviderKind::Cursor);
        assert_eq!(settings.accounts_shared.defaults[&ProviderKind::Cursor], "cursor:me@example.com");
        let one = &settings.providers[&ProviderKind::Cursor];
        assert_eq!((one.binary.as_deref(), one.model.as_deref()), (Some("/opt/grok"), Some("composer")));
        assert_eq!((one.env["XAI_API_KEY"].as_str(), one.env["SAME"].as_str()), ("xai-made-up", "cursor"));

        // The user removes the key: it doesn't come back from the entry an older Kybern reads.
        let mut edited = settings;
        edited.providers.get_mut(&ProviderKind::Cursor).unwrap().env.remove("XAI_API_KEY");
        store.set(edited).unwrap();
        assert_eq!(saved(&path)["providers"]["grok-build"], old);
        let again = SettingsStore::load(&path).unwrap();
        assert!(!again.get().providers[&ProviderKind::Cursor].env.contains_key("XAI_API_KEY"));
        again.set(again.get()).unwrap();
        assert_eq!(saved(&path)["providers"]["grok-build"], old);
    }
}
