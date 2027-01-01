//! Making agents wait for their turn on a screen ([`super::turns`]), and noticing that one uses it.
//!
//! Agents reach a screen in more than one way, and each waits where it can be made to:
//!
//! - **Kybern's tools** ([`super::tools`]) ask before every step.
//! - **Commands** (`xdotool` and the like, also as t3os's desktop tools run them): every session of the box has [`HELD`] first on
//!   its `PATH`. Such a command asks the daemon, waits a moment and then fails with the reason, without having done anything.
//! - **instabox's computer-use tools**: an agent in Kybern doesn't get them beside Kybern's. For whoever else has them, they ask
//!   instabox's own lock (`instabox-desktop takeover`), which refuses all but looking while a person has the screen.
//!
//! Not held: a program that talks to the X server or the compositor itself, one that is called by its path, and a browser that an
//! agent drives over its debugging port (Playwright, Puppeteer). The last doesn't use the mouse of the screen, and nothing here can
//! tell it from the page's own code.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

use kybern_protocol::ToolCall;

use super::display::{self, Target};

/// Commands that move the mouse, press keys or type.
const HELD: [&str; 7] = ["xdotool", "ydotool", "dotool", "wtype", "xte", "wlrctl", "cliclick"];
/// What is behind Kybern's own tools. Used directly it would go past the turns.
const BEHIND: [&str; 2] = ["cua-driver", "instabox-computer-use"];
/// Where a command asks. `KYBERN_BROWSER_TOKEN` says which session it is from.
pub const ADDRESS: &str = "KYBERN_SCREEN_URL";
/// How often to renew instabox's lock, which runs out after 30 seconds.
pub const RENEW: Duration = Duration::from_secs(10);

fn dir(data: &Path) -> PathBuf {
    data.join("run/screen")
}

/// What a session needs so that its commands wait: a folder with them before the real ones in its `PATH`, and where they ask.
/// `browser` is where the session's `kybern open-url` asks.
pub fn session_env(data: &Path, cli: &Path, browser: &str, path: Option<&str>) -> Option<BTreeMap<String, String>> {
    let folder = dir(data).join("bin");
    std::fs::create_dir_all(&folder).ok()?;
    #[cfg(unix)]
    {
        let behind = BEHIND.iter().filter(|_| super::display::driver().is_some());
        for name in HELD.iter().chain(behind) {
            let (file, script) = (folder.join(name), script(name, cli, &folder));
            if std::fs::read_to_string(&file).ok().as_deref() != Some(script.as_str()) {
                kybern_protocol::process::write_executable(&file, &script).ok()?;
            }
        }
    }
    #[cfg(not(unix))]
    let _ = cli;
    let rest = path.map(std::ffi::OsString::from).or_else(|| std::env::var_os("PATH")).unwrap_or_default();
    let parts = std::iter::once(folder.clone()).chain(std::env::split_paths(&rest).filter(|part| *part != folder));
    let path = std::env::join_paths(parts).ok()?.to_string_lossy().into_owned();
    let address = format!("{}/screen", browser.strip_suffix("/browser")?);
    Some(BTreeMap::from([("PATH".into(), path), (ADDRESS.into(), address)]))
}

/// A command that only looks (`xdotool getmouselocation`) goes on at once. One that waited does nothing in the end either: it was
/// aimed at a picture from before somebody else used the screen.
#[cfg(unix)]
fn script(name: &str, cli: &Path, folder: &Path) -> String {
    let quote = |path: &Path| path.display().to_string().replace('\'', "'\\''");
    let asks = if BEHIND.contains(&name) {
        format!(
            r#"case "${{1:-}} ${{2:-}}" in "call get_"*|"call list_"*|"describe "*|"list-tools "*|"doctor "*|"status "*|"manifest "*|"--version "*|"--help "*) exec "$real" "$@" ;; esac
echo "{name} did nothing. Use the kybern_computer tools here, which take turns with the others on this screen." >&2
exit 1"#
        )
    } else {
        format!(
            r#"case "${{1:-}}" in get*|search|version|help|-h|--help|-v|--version) exec "$real" "$@" ;; esac
'{}' screen-turn {name} || exit 1
exec "$real" "$@""#,
            quote(cli)
        )
    };
    format!(
        r#"#!/bin/sh
# Written by Kybern: {name} waits for its turn on this sandbox's screen.
own='{folder}' real=
IFS=:
for folder in $PATH; do
  if [ "$folder" != "$own" ] && [ -x "$folder/{name}" ]; then real="$folder/{name}"; break; fi
done
unset IFS
if [ -z "$real" ]; then echo "{name}: command not found" >&2; exit 127; fi
{asks}
"#,
        folder = quote(folder),
    )
}

/// Hold instabox's own tools, or keep holding them.
pub async fn keep(target: &Target) {
    if target.is_instabox()
        && let Err(error) = display::instabox("takeover", (0, 0)).await
    {
        tracing::warn!(target: "kybern::screen", %error, "instabox's own tools can't be held");
    }
}

pub async fn release(target: &Target) {
    if target.is_instabox() {
        let _ = display::instabox("handback", (0, 0)).await;
    }
}

/// Whether a tool call looks at the screen or does something on it. Looking counts: the next step is aimed at what it saw.
pub fn uses_screen(call: &ToolCall) -> bool {
    let name = call.name.to_ascii_lowercase();
    // `mcp__desktop__click` in Claude Code, `mcp:desktop/click` in Codex, `desktop_click` in OpenCode. "desktop" is t3os's server.
    let server = name.strip_prefix("mcp__").or_else(|| name.strip_prefix("mcp:")).unwrap_or(&name);
    if ["computer-use", "computer_use"].iter().any(|tools| server.starts_with(tools))
        || server.contains("kybern_computer_")
        || ["desktop__", "desktop/", "desktop_"].iter().any(|tools| server.starts_with(tools))
    {
        return true;
    }
    let command = ["command", "cmd"].iter().find_map(|key| call.input.get(key));
    let words = match command {
        Some(serde_json::Value::String(command)) => command.clone(),
        Some(serde_json::Value::Array(words)) => words.iter().filter_map(|word| word.as_str()).collect::<Vec<_>>().join(" "),
        _ => return false,
    };
    let is_word = |c: char| c.is_ascii_alphanumeric() || matches!(c, '-' | '_');
    words.split(|c| !is_word(c)).any(|word| HELD.contains(&word) || BEHIND.contains(&word) || matches!(word, "scrot" | "grim" | "hyprctl"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn call(name: &str, input: serde_json::Value) -> ToolCall {
        ToolCall { id: "1".into(), name: name.into(), input, parent_id: None }
    }

    #[test]
    fn tools_that_use_the_screen_are_told_from_the_rest() {
        for name in [
            "mcp__kybern__kybern_computer_observe",
            "kybern_computer_act",
            "mcp__computer-use__click",
            "mcp:computer-use/screenshot",
            "computer-use_click",
            "mcp__desktop__type_text",
        ] {
            assert!(uses_screen(&call(name, json!({}))), "{name}");
        }
        assert!(uses_screen(&call("Bash", json!({ "command": "sleep 1 && DISPLAY=:1 xdotool key Return" }))));
        assert!(uses_screen(&call("shell", json!({ "command": ["bash", "-lc", "grim /tmp/a.png"] }))));
        for (name, input) in [
            ("Bash", json!({ "command": "cat docs/desktop.md" })),
            ("Read", json!({ "file_path": "xdotool.rs" })),
            ("mcp__playwright__browser_click", json!({})),
        ] {
            assert!(!uses_screen(&call(name, input)), "{name}");
        }
    }

    /// The real scripts, with stand-ins for `kybern` and the real commands.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_command_does_nothing_without_its_turn() {
        let data = std::env::temp_dir().join(format!("kybern-hold-{}", uuid::Uuid::now_v7()));
        let real = data.join("real");
        std::fs::create_dir_all(&real).unwrap();
        let (did, mine, cli) = (data.join("did"), data.join("mine"), data.join("kybern"));
        let write = |path: &Path, text: String| kybern_protocol::process::write_executable(path, text).unwrap();
        for name in ["xdotool", "cua-driver"] {
            write(&real.join(name), format!("#!/bin/sh\necho \"$@\" >>'{}'\n", did.display()));
        }
        write(&cli, format!("#!/bin/sh\n[ \"$*\" = 'screen-turn xdotool' ] && [ -e '{}' ]\n", mine.display()));
        let path = format!("{}:/usr/bin:/bin", real.display());
        let env = session_env(&data, &cli, "http://127.0.0.1:1/native-tools/browser", Some(&path)).unwrap();
        assert_eq!(env[ADDRESS], "http://127.0.0.1:1/native-tools/screen");
        // Tests have no screen, so this one isn't written for them.
        write(&dir(&data).join("bin/cua-driver"), script("cua-driver", &cli, &dir(&data).join("bin")));
        let run = |name: &'static str, args: &'static [&'static str]| {
            let mut command = tokio::process::Command::new(dir(&data).join("bin").join(name));
            command.args(args).env_clear().envs(&env).stderr(std::process::Stdio::null());
            async move { command.status().await.unwrap().success() }
        };
        assert!(run("xdotool", &["getmouselocation"]).await, "looking is always fine");
        assert!(!run("xdotool", &["click", "1"]).await, "somebody else has the screen");
        std::fs::write(&mine, "").unwrap();
        assert!(run("xdotool", &["key", "a"]).await);
        assert!(run("cua-driver", &["call", "get_desktop_state"]).await);
        for args in [&["call", "click"][..], &["mcp"], &["serve"]] {
            assert!(!run("cua-driver", args).await, "{args:?} goes past the turns");
        }
        assert_eq!(std::fs::read_to_string(&did).unwrap(), "getmouselocation\nkey a\ncall get_desktop_state\n");
        std::fs::remove_dir_all(data).unwrap();
    }
}
