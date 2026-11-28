//! MCP Apps (SEP-1865, `io.modelcontextprotocol/ui`): what Claude Code and Codex report about app tools,
//! read the way T3 Code reads it (`packages/shared/src/mcpApp.ts`, `ClaudeAdapterV2.ts`, `CodexAdapterV2.ts`).
use serde_json::{Value, json};

pub const MCP_APP_MIME_TYPE: &str = "text/html;profile=mcp-app";
pub const MCP_APP_EXTENSION_ID: &str = "io.modelcontextprotocol/ui";
pub const MCP_APP_RESOURCE_SCHEME: &str = "ui://";
const MAX_RESOURCE_URI_LENGTH: usize = 4096;
/// Without these a Claude tool carries no `_meta.ui` and an app's call would reach the model.
pub(crate) const CLAUDE_MCP_APP_CAPABILITIES: [&str; 3] =
    ["mcp_tool_ui_meta_v1", "mcp_read_resource_v1", "mcp_call_result_not_for_model_v1"];
pub(crate) const NO_MCP_APPS: &str = "This harness can't run MCP apps.";

/// Claude Code's `system/init` lists every capability MCP Apps need.
pub(crate) fn claude_supports_mcp_apps(init: &Value) -> bool {
    let Some(capabilities) = init.get("capabilities").and_then(Value::as_array) else { return false };
    CLAUDE_MCP_APP_CAPABILITIES.iter().all(|needed| capabilities.iter().any(|c| c.as_str() == Some(needed)))
}

/// A tool's `_meta.ui.resourceUri`, or the deprecated flat `ui/resourceUri`.
pub fn tool_resource_uri(meta: &Value) -> Option<String> {
    let uri = meta.pointer("/ui/resourceUri").or_else(|| meta.get("ui/resourceUri"))?.as_str()?;
    (uri.len() <= MAX_RESOURCE_URI_LENGTH && uri.starts_with(MCP_APP_RESOURCE_SCHEME)).then(|| uri.to_owned())
}

/// The spec's default: a tool without `visibility` is visible to both the model and the app.
pub fn tool_callable_by_app(meta: &Value) -> bool {
    match meta.pointer("/ui/visibility") {
        Some(Value::Array(visibility)) => visibility.iter().any(|entry| entry.as_str() == Some("app")),
        _ => true,
    }
}

fn claude_name_part(name: &str) -> String {
    name.chars().map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' }).collect()
}

/// Claude Code's `mcp__<server>__` prefix; it also collapses and trims `_` in `claude.ai ` connector names.
pub(crate) fn claude_tool_prefix(server: &str) -> String {
    let part = claude_name_part(server);
    let part = if server.starts_with("claude.ai ") {
        let mut collapsed = String::with_capacity(part.len());
        for c in part.chars() {
            if !(c == '_' && collapsed.ends_with('_')) {
                collapsed.push(c);
            }
        }
        collapsed.trim_matches('_').to_owned()
    } else {
        part
    };
    format!("mcp__{part}__")
}

pub(crate) fn claude_tool_name(server: &str, tool: &str) -> String {
    format!("{}{}", claude_tool_prefix(server), claude_name_part(tool))
}

/// Claude routes `mcp__a__b__tool` to server `a` even when `a__b` is connected, so overlapping prefixes are ambiguous.
fn claude_prefix_overlaps(servers: &[Value], server: &str) -> bool {
    let prefix = claude_tool_prefix(server);
    servers.iter().filter_map(|status| status.get("name").and_then(Value::as_str)).any(|other| {
        other != server && {
            let other = claude_tool_prefix(other);
            other.starts_with(&prefix) || prefix.starts_with(&other)
        }
    })
}

/// The connected server and tool behind Claude's `mcp__server__tool` name in an `mcp_status` reply (`mcpServers`).
/// An ambiguous name matches nothing, so a plain tool row is shown.
pub(crate) fn find_claude_tool(servers: &[Value], tool_name: &str) -> Option<(String, Value)> {
    let mut matches =
        servers.iter().filter(|status| status.get("status").and_then(Value::as_str) == Some("connected")).flat_map(|status| {
            let server = status.get("name").and_then(Value::as_str).unwrap_or_default();
            let prefix = claude_tool_prefix(server);
            let tools = status.get("tools").and_then(Value::as_array).cloned().unwrap_or_default();
            tools
                .into_iter()
                .filter(move |tool| {
                    tool_name.starts_with(&prefix)
                        && tool
                            .get("name")
                            .and_then(Value::as_str)
                            .is_some_and(|name| format!("{prefix}{}", claude_name_part(name)) == tool_name)
                })
                .map(move |tool| (server.to_owned(), tool))
        });
    let first = matches.next()?;
    (matches.next().is_none() && !claude_prefix_overlaps(servers, &first.0)).then_some(first)
}

/// The app tool a Claude `mcp__…` call opened: `(server, tool, resource uri)`.
pub(crate) fn claude_app_tool(servers: &[Value], tool_name: &str) -> Option<(String, String, String)> {
    let (server, tool) = find_claude_tool(servers, tool_name)?;
    let uri = tool_resource_uri(tool.get("_meta")?)?;
    Some((server, tool.get("name")?.as_str()?.to_owned(), uri))
}

/// Claude reports `annotations` as `readOnly`/`destructive`/`openWorld`; apps expect MCP's `*Hint` names.
/// Claude lists no input schema, and apps require one in `hostContext.toolInfo.tool`.
pub(crate) fn claude_tool_for_apps(tool: &Value) -> Value {
    let annotations = tool.get("annotations").cloned().unwrap_or_else(|| json!({}));
    let mut hints = serde_json::Map::new();
    for (from, to) in [("readOnly", "readOnlyHint"), ("destructive", "destructiveHint"), ("openWorld", "openWorldHint")] {
        if let Some(value) = annotations.get(from).filter(|value| value.is_boolean()) {
            hints.insert(to.into(), value.clone());
        }
    }
    let mut out =
        json!({ "name": tool.get("name").cloned().unwrap_or(Value::Null), "inputSchema": { "type": "object" }, "annotations": hints });
    for key in ["description", "_meta", "title"] {
        if let Some(value) = tool.get(key) {
            out[key] = value.clone();
        }
    }
    out
}

/// A model-turn MCP result flattens text `content` to a string; an app gets MCP's raw `CallToolResult`.
pub(crate) fn call_tool_result(value: &Value) -> Value {
    let record = value.as_object();
    let content = record.map_or(value, |record| record.get("content").unwrap_or(&Value::Null));
    let content = match content {
        Value::String(text) => json!([{ "type": "text", "text": text }]),
        Value::Array(blocks) => Value::Array(blocks.clone()),
        _ => json!([]),
    };
    let mut out = json!({ "content": content });
    if let Some(record) = record {
        if let Some(structured) = record.get("structuredContent").filter(|value| !value.is_null()) {
            out["structuredContent"] = structured.clone();
        }
        if record.get("isError").and_then(Value::as_bool) == Some(true) {
            out["isError"] = true.into();
        }
        if let Some(meta) = record.get("_meta").filter(|value| value.is_object()) {
            out["_meta"] = meta.clone();
        }
    }
    out
}

/// Codex reports an app on the `mcpToolCall` item: `mcpAppUi`, or the older `mcpAppResourceUri` and `appContext`.
pub(crate) fn codex_resource_uri(item: &Value) -> Option<String> {
    let uri = item
        .pointer("/mcpAppUi/resourceUri")
        .and_then(Value::as_str)
        .or_else(|| item.get("mcpAppResourceUri").and_then(Value::as_str))
        .or_else(|| item.pointer("/appContext/resourceUri").and_then(Value::as_str))?;
    (uri.len() <= MAX_RESOURCE_URI_LENGTH && uri.starts_with(MCP_APP_RESOURCE_SCHEME)).then(|| uri.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn status() -> Vec<Value> {
        // Claude Code 2.1.332's `mcp_status` reply, trimmed.
        serde_json::from_value(json!([{"name":"counter","status":"connected","tools":[
            {"name":"show_counter","annotations":{"readOnly":true},"_meta":{"ui":{"resourceUri":"ui://counter/app"}}},
            {"name":"increment","annotations":{},"_meta":{"ui":{"visibility":["app"]}}},
            {"name":"model_only","annotations":{"readOnly":true},"_meta":{"ui":{"visibility":["model"]}}}
        ]},{"name":"pending","status":"pending","tools":[{"name":"show","_meta":{"ui":{"resourceUri":"ui://pending/app"}}}]}]))
        .unwrap()
    }

    #[test]
    fn claude_app_tools_come_from_mcp_status_ui_meta() {
        let servers = status();
        assert_eq!(
            claude_app_tool(&servers, "mcp__counter__show_counter"),
            Some(("counter".into(), "show_counter".into(), "ui://counter/app".into()))
        );
        assert_eq!(claude_app_tool(&servers, "mcp__counter__increment"), None, "a tool without a resource is a plain row");
        assert_eq!(claude_app_tool(&servers, "mcp__pending__show"), None, "only connected servers");
        assert_eq!(claude_app_tool(&servers, "Bash"), None);
        let init = json!({"capabilities":["mcp_tool_ui_meta_v1","mcp_read_resource_v1","mcp_call_result_not_for_model_v1","mcp_call_check_permissions_v1"]});
        assert!(claude_supports_mcp_apps(&init));
        assert!(!claude_supports_mcp_apps(&json!({"capabilities":["mcp_tool_ui_meta_v1"]})), "an older Claude shows plain tool rows");
        assert!(!claude_supports_mcp_apps(&json!({})));
    }

    #[test]
    fn claude_names_that_overlap_another_server_match_nothing() {
        let servers: Vec<Value> = serde_json::from_value(json!([
            {"name":"a","status":"connected","tools":[{"name":"b__show","_meta":{"ui":{"resourceUri":"ui://a/x"}}}]},
            {"name":"a__b","status":"connected","tools":[{"name":"show","_meta":{"ui":{"resourceUri":"ui://ab/x"}}}]}
        ]))
        .unwrap();
        assert_eq!(claude_app_tool(&servers, "mcp__a__b__show"), None);
        assert_eq!(claude_tool_name("claude.ai My  Server", "do.it"), "mcp__claude_ai_My_Server__do_it");
    }

    #[test]
    fn claude_tools_and_results_reach_apps_in_mcp_shape() {
        let tool = claude_tool_for_apps(&status()[0]["tools"][0]);
        assert_eq!(tool["annotations"], json!({"readOnlyHint": true}));
        assert_eq!(tool["inputSchema"], json!({"type":"object"}));
        assert_eq!(tool["_meta"]["ui"]["resourceUri"], "ui://counter/app");
        assert_eq!(call_tool_result(&json!("plain")), json!({"content":[{"type":"text","text":"plain"}]}));
        assert_eq!(
            call_tool_result(&json!({"content":[{"type":"text","text":"x"}],"structuredContent":{"count":2},"_meta":null})),
            json!({"content":[{"type":"text","text":"x"}],"structuredContent":{"count":2}})
        );
    }

    #[test]
    fn visibility_defaults_to_the_app_and_model() {
        assert!(tool_callable_by_app(&json!({})));
        assert!(tool_callable_by_app(&json!({"ui":{"visibility":["model","app"]}})));
        assert!(!tool_callable_by_app(&json!({"ui":{"visibility":["model"]}})));
        assert!(!tool_callable_by_app(&json!({"ui":{"visibility":[]}})));
    }

    #[test]
    fn codex_items_name_their_app_in_any_of_three_fields() {
        assert_eq!(
            codex_resource_uri(&json!({"mcpAppUi":{"resourceUri":"ui://a/b","preferredModelDisplayMode":"inline"}})).as_deref(),
            Some("ui://a/b")
        );
        assert_eq!(codex_resource_uri(&json!({"mcpAppResourceUri":"ui://legacy"})).as_deref(), Some("ui://legacy"));
        assert_eq!(codex_resource_uri(&json!({"appContext":{"resourceUri":"ui://older"}})).as_deref(), Some("ui://older"));
        assert_eq!(codex_resource_uri(&json!({"mcpAppUi":{"resourceUri":"https://not-an-app"}})), None);
        assert_eq!(codex_resource_uri(&json!({"mcpAppUi":null})), None);
        assert_eq!(tool_resource_uri(&json!({"ui/resourceUri":"ui://flat"})).as_deref(), Some("ui://flat"));
    }
}
