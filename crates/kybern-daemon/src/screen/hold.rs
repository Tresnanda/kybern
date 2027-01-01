//! Making agents wait while a person has the screen, and noticing that one uses it.
//!
//! Agents reach a screen in more than one way, and each is held where it can be:
//!
//! - **Commands** (`xdotool` and the like, also as t3os's desktop tools run them): every session of the box has [`HELD`] first on
//!   its `PATH`. Such a command waits a moment and then fails with the reason, without having done anything.
//! - **instabox's computer-use tools**: they ask instabox's own lock (`instabox-desktop takeover`), which refuses all but looking.
//! - **Kybern's computer tools** aren't offered in a box.
//!
//! Not held: a program that talks to the X server or the compositor itself, and a browser that an agent drives over its debugging
//! port (Playwright, Puppeteer). Those don't use the mouse of the screen, and nothing here can tell them from the page's own code.

use std::path::{Path, PathBuf};
use std::time::Duration;

use kybern_protocol::{ThreadId, ToolCall};

use super::display::{self, Target};

/// Commands that move the mouse, press keys or type.
const HELD: [&str; 7] = ["xdotool", "ydotool", "dotool", "wtype", "xte", "wlrctl", "cliclick"];
/// A mark that nobody renews is from a daemon that is gone. instabox's lock runs out after the same time.
#[cfg(unix)]
const LASTS: u64 = 30;
/// How often to renew both.
pub const RENEW: Duration = Duration::from_secs(10);

fn dir(data: &Path) -> PathBuf {
    data.join("run/screen")
}

/// Put the folder with the commands in the session's `PATH`, before the real ones.
pub fn session_path(data: &Path, path: Option<&str>) -> Option<String> {
    let folder = dir(data).join("bin");
    std::fs::create_dir_all(&folder).ok()?;
    std::fs::create_dir_all(dir(data).join("used")).ok()?;
    #[cfg(unix)]
    for name in HELD {
        let (file, script) = (folder.join(name), script(name, &dir(data), &folder));
        if std::fs::read_to_string(&file).ok().as_deref() != Some(script.as_str()) {
            kybern_protocol::process::write_executable(&file, &script).ok()?;
        }
    }
    let rest = path.map(std::ffi::OsString::from).or_else(|| std::env::var_os("PATH")).unwrap_or_default();
    let parts = std::iter::once(folder.clone()).chain(std::env::split_paths(&rest).filter(|part| *part != folder));
    Some(std::env::join_paths(parts).ok()?.to_string_lossy().into_owned())
}

/// A command that only looks (`xdotool getmouselocation`) goes on at once. One that waited does nothing in the end either: it was
/// aimed at a picture from before the person used the screen.
#[cfg(unix)]
fn script(name: &str, run: &Path, folder: &Path) -> String {
    let quote = |path: &Path| path.display().to_string().replace('\'', "'\\''");
    format!(
        r#"#!/bin/sh
# Written by Kybern: {name} waits while a person uses this sandbox's screen.
run='{run}' own='{folder}' real=
IFS=:
for folder in $PATH; do
  if [ "$folder" != "$own" ] && [ -x "$folder/{name}" ]; then real="$folder/{name}"; break; fi
done
unset IFS
if [ -z "$real" ]; then echo "{name}: command not found" >&2; exit 127; fi
case "${{1:-}}" in get*|search|version|help|-h|--help|-v|--version) exec "$real" "$@" ;; esac
screen=${{DISPLAY#*:}} screen=":${{screen%%.*}}"
[ -n "${{DISPLAY:-}}" ] || screen=wayland
[ -z "${{KYBERN_THREAD_ID:-}}" ] || echo "$screen" 2>/dev/null >"$run/used/$KYBERN_THREAD_ID"
held() {{ {{ read -r at <"$run/held$screen"; }} 2>/dev/null && [ $(($(date +%s) - at)) -le {LASTS} ]; }}
if held; then
  n=0
  while held; do
    n=$((n + 1))
    if [ $n -gt 20 ]; then
      echo "A person is using this screen now, so {name} did nothing. Go on with something else, or wait and try again." >&2
      exit 1
    fi
    sleep 1
  done
  echo "A person used this screen while {name} waited, so it did nothing. Look at the screen again before you go on." >&2
  exit 1
fi
exec "$real" "$@"
"#,
        run = quote(run),
        folder = quote(folder),
    )
}

/// Hold the screen, or keep holding it.
pub async fn keep(data: &Path, target: &Target) {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs();
    let _ = std::fs::create_dir_all(dir(data));
    let _ = std::fs::write(mark(data, target), format!("{now}\n"));
    if target.is_instabox()
        && let Err(error) = display::instabox("takeover", (0, 0)).await
    {
        tracing::warn!(target: "kybern::screen", %error, "instabox's own tools can't be held");
    }
}

pub async fn release(data: &Path, target: &Target) {
    let _ = std::fs::remove_file(mark(data, target));
    if target.is_instabox() {
        let _ = display::instabox("handback", (0, 0)).await;
    }
}

fn mark(data: &Path, target: &Target) -> PathBuf {
    dir(data).join(format!("held{}", target.key()))
}

/// The threads whose commands used a screen since the last look.
pub fn used(data: &Path) -> Vec<ThreadId> {
    let Ok(folder) = std::fs::read_dir(dir(data).join("used")) else { return Vec::new() };
    let taken = folder.flatten().filter(|entry| std::fs::remove_file(entry.path()).is_ok());
    taken.filter_map(|entry| entry.file_name().to_str()?.parse().ok()).collect()
}

/// Whether a tool call looks at the screen or does something on it. Looking counts: the next step is aimed at what it saw.
pub fn uses_screen(call: &ToolCall) -> bool {
    let name = call.name.to_ascii_lowercase();
    // `mcp__desktop__click` in Claude Code, `mcp:desktop/click` in Codex, `desktop_click` in OpenCode. "desktop" is t3os's server.
    let server = name.strip_prefix("mcp__").or_else(|| name.strip_prefix("mcp:")).unwrap_or(&name);
    if ["computer-use", "computer_use", "kybern_computer_"].iter().any(|tools| server.starts_with(tools))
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
    words.split(|c| !is_word(c)).any(|word| HELD.contains(&word) || matches!(word, "scrot" | "grim" | "hyprctl"))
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
        for name in ["mcp__computer-use__click", "mcp:computer-use/screenshot", "computer-use_click", "mcp__desktop__type_text"] {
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

    /// The real script with a stand-in for the real command: what an agent's `xdotool` does while a person has the screen.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_command_does_nothing_while_a_person_has_the_screen() {
        let data = std::env::temp_dir().join(format!("kybern-hold-{}", uuid::Uuid::now_v7()));
        let real = data.join("real");
        std::fs::create_dir_all(&real).unwrap();
        let did = data.join("did");
        kybern_protocol::process::write_executable(&real.join("xdotool"), format!("#!/bin/sh\necho \"$@\" >>'{}'\n", did.display()))
            .unwrap();
        let path = session_path(&data, Some(&format!("{}:/usr/bin:/bin", real.display()))).unwrap();
        let thread = ThreadId::now_v7();
        let xdotool = |args: &'static [&'static str]| {
            let mut command = tokio::process::Command::new(dir(&data).join("bin/xdotool"));
            command.args(args).env_clear().env("PATH", &path).env("DISPLAY", ":77").env("KYBERN_THREAD_ID", thread.to_string());
            command
        };
        let done = || std::fs::read_to_string(&did).unwrap_or_default();
        assert!(xdotool(&["key", "a"]).status().await.unwrap().success());
        assert_eq!((done().as_str(), used(&data)), ("key a\n", vec![thread]), "a free screen, and it was noticed");

        let target = Target::X11 { display: ":77".into() };
        keep(&data, &target).await;
        assert!(xdotool(&["getmouselocation"]).status().await.unwrap().success(), "looking is always fine");
        let waiting = xdotool(&["click", "1"]).stderr(std::process::Stdio::piped()).spawn().unwrap();
        tokio::time::sleep(Duration::from_millis(300)).await;
        release(&data, &target).await;
        let waited = waiting.wait_with_output().await.unwrap();
        assert!(!waited.status.success() && String::from_utf8_lossy(&waited.stderr).contains("Look at the screen again"));
        assert_eq!(done(), "key a\ngetmouselocation\n", "the click was never done");

        std::fs::write(mark(&data, &target), "1000\n").unwrap();
        assert!(xdotool(&["key", "b"]).status().await.unwrap().success(), "a mark of a daemon that is gone holds nothing");
        std::fs::remove_dir_all(data).unwrap();
    }
}
