//! `kybern_ui_guide`: instructions for the parts of Kybern UI that only some replies need. The agent guide is in every
//! session's prompt, so it names the topic in one line and the text is read here when a reply calls for it.

use anyhow::{Result, bail};
use serde_json::{Value, json};

pub(crate) const TOOL: &str = "kybern_ui_guide";

/// `Frame`: what `packages/kybern-client/src/ui/frame.ts` and `frameParts.ts` accept, as a model best learns it.
const MOCKUPS: &str = include_str!("ui_guide_mockups.md");

pub(crate) fn definition() -> kybern_drivers::NativeToolDefinition {
    kybern_drivers::NativeToolDefinition {
        name: TOOL.into(),
        description: "Read how to draw a mockup of an app, a window or a screen natively in a ```ui block (`Frame`): its parts, styles, icons and sizes. Call it once before your first mockup in a conversation. Read-only.".into(),
        input_schema: json!({
            "type": "object", "additionalProperties": false,
            "properties": {"topic": {"type": "string", "enum": ["mockups"]}},
            "required": ["topic"]
        }),
    }
}

pub(crate) fn read(arguments: &Value) -> Result<Value> {
    match arguments.get("topic").and_then(Value::as_str) {
        Some("mockups") => Ok(json!({"_kybern_content": [{"type": "text", "text": MOCKUPS}]})),
        _ => bail!("Pass topic \"mockups\"."),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_mockups_topic_teaches_frame_and_stays_small() {
        let value = read(&json!({"topic": "mockups"})).unwrap();
        let text = value["_kybern_content"][0]["text"].as_str().unwrap();
        assert!(text.contains("<Frame device=\"phone\"") && text.contains("```ui"));
        assert!(text.len() < 6_000, "{} bytes", text.len());
        assert!(read(&json!({})).unwrap_err().to_string().contains("mockups"));
    }
}
