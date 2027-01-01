//! `kybern screen-turn`: how `xdotool` and its like wait for their turn on a sandbox's screen (the daemon's `screen/hold.rs`). It
//! ends well when the command may go on, and otherwise says why it can't.

use anyhow::Result;
use serde_json::{Value, json};

pub async fn run(name: &str) -> Result<()> {
    let (Ok(url), Ok(token)) = (std::env::var("KYBERN_SCREEN_URL"), std::env::var("KYBERN_BROWSER_TOKEN")) else { return Ok(()) };
    // Which screen it is for: an agent can have another one that is only its own.
    let body = json!({ "command": name, "display": std::env::var("DISPLAY").unwrap_or_default() });
    // Without the daemon nobody else has the screen either.
    let reply = crate::requests::post(&url, &token, &body).await.unwrap_or_default();
    if let Some(why) = reply.get("message").and_then(Value::as_str) {
        eprintln!("{why}");
        std::process::exit(1);
    }
    Ok(())
}
