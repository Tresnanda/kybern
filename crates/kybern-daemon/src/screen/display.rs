//! Which screen a thread of this box has, and getting it to run.
//!
//! | Box | Screen |
//! | --- | --- |
//! | instabox Standard | `:1`, an Xvnc with Xfce, started by `instabox-desktop` |
//! | instabox Omarchy | Hyprland's first output, running since the box started |
//! | t3os | the screen of the agent's own session, which `t3os-space` writes down under the session's id. Before the agent opened one, and after it closed, the box's main screen (`:1` at instabox, `:99` in t3os itself) |
//! | anything else | the `DISPLAY` the box daemon was started with, if it is there. Without one the box has no screen |

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use kybern_protocol::SandboxScreen;
use kybern_protocol::process::NoWindow as _;
#[cfg(unix)]
use tokio::io::AsyncReadExt as _;
use tokio::io::AsyncWriteExt as _;

/// Shows another display, for a box daemon that is run by hand.
const OVERRIDE: &str = "KYBERN_SCREEN_DISPLAY";
/// instabox's own command for its desktop: it starts it, sizes it on Wayland and keeps who controls it.
const INSTABOX: &str = "/usr/local/bin/instabox-desktop";
const INSTABOX_WAYLAND: &str = "/etc/instabox/desktop-wayland-v1";
const T3OS: &str = "/usr/local/bin/t3os-space";
const T3OS_SESSIONS: &str = "/tmp/t3os-spaces";
/// The main screen on a t3os box, at instabox and in t3os itself.
const T3OS_MAIN: [&str; 2] = [":1", ":99"];
/// What a screen that isn't started yet gets when nobody said how large their tab is.
const USUAL: (u16, u16) = (1440, 900);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Target {
    X11 {
        display: String,
    },
    Wayland {
        /// `XDG_RUNTIME_DIR` of the compositor.
        runtime: PathBuf,
        socket: String,
        /// Names the running Hyprland, for `hyprctl`.
        signature: String,
        output: String,
    },
}

impl Target {
    /// The same for everything that shows this screen.
    pub fn key(&self) -> &str {
        match self {
            Self::X11 { display } => display,
            Self::Wayland { .. } => "wayland",
        }
    }

    /// instabox's own lock on who controls it is about this screen.
    pub fn is_instabox(&self) -> bool {
        overridden().is_none() && Path::new(INSTABOX).exists() && matches!(self.key(), ":1" | "wayland")
    }
}

fn overridden() -> Option<String> {
    std::env::var(OVERRIDE).ok().filter(|display| is_display(display))
}

fn is_display(display: &str) -> bool {
    display.strip_prefix(':').is_some_and(|number| (1..=5).contains(&number.len()) && number.bytes().all(|byte| byte.is_ascii_digit()))
}

/// An X server answers there. Its socket alone says nothing: one that was killed leaves it.
fn runs(display: &str) -> bool {
    #[cfg(unix)]
    return display
        .strip_prefix(':')
        .is_some_and(|number| std::os::unix::net::UnixStream::connect(format!("/tmp/.X11-unix/X{number}")).is_ok());
    #[cfg(not(unix))]
    {
        let _ = display;
        false
    }
}

/// Whose screen the threads of this box see, without starting anything.
pub fn kind() -> Option<SandboxScreen> {
    // The machine that runs the tests may have a screen, and it isn't theirs.
    if cfg!(test) {
        return Some(SandboxScreen::Shared);
    }
    if !cfg!(target_os = "linux") {
        return None;
    }
    if overridden().is_some() {
        return Some(SandboxScreen::Shared);
    }
    if Path::new(T3OS).exists() {
        return Some(SandboxScreen::Own);
    }
    (Path::new(INSTABOX).exists() || usual_display().is_some()).then_some(SandboxScreen::Shared)
}

fn usual_display() -> Option<String> {
    let display = std::env::var("DISPLAY").ok()?;
    let display = display.strip_suffix(".0").unwrap_or(&display).to_owned();
    (is_display(&display) && runs(&display)).then_some(display)
}

/// The screen that t3os made for an agent session, while it has one.
pub fn own(session: Option<&str>) -> Option<Target> {
    own_in(Path::new(T3OS_SESSIONS), session?).filter(|display| runs(display)).map(|display| Target::X11 { display })
}

/// `by-key/<session>` holds the display, and `by-key/<session>.<number>` while the session is away for up to half an hour.
/// Every account can write to `/tmp`, so only a folder of this user counts.
fn own_in(root: &Path, session: &str) -> Option<String> {
    let known = (1..=64).contains(&session.len()) && session.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-');
    let folder = root.symlink_metadata().ok()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt as _;
        // SAFETY: getuid has no arguments and cannot fail.
        if folder.uid() != unsafe { libc::getuid() } {
            return None;
        }
    }
    if !known || !folder.is_dir() {
        return None;
    }
    let folder = root.join("by-key");
    let waiting = || {
        std::fs::read_dir(&folder).ok()?.flatten().map(|entry| entry.path()).find(|path| {
            let name = path.file_name().and_then(|name| name.to_str()).unwrap_or_default();
            name.strip_prefix(session).and_then(|rest| rest.strip_prefix('.')).is_some_and(|number| number.parse::<u8>().is_ok())
        })
    };
    let path = Some(folder.join(session)).filter(|path| path.is_file()).or_else(waiting)?;
    let display = std::fs::read_to_string(path).ok()?.trim().to_owned();
    is_display(&display).then_some(display)
}

/// The screen a thread sees, running. `size` is how large a new one should be.
pub async fn find(session: Option<&str>, size: Option<(u16, u16)>) -> Result<Target> {
    if cfg!(test) && overridden().is_none() {
        bail!("tests have no screen");
    }
    if let Some(display) = overridden() {
        return Ok(Target::X11 { display });
    }
    if let Some(own) = own(session) {
        return Ok(own);
    }
    if Path::new(INSTABOX_WAYLAND).exists() {
        if hyprland().await.is_none() {
            instabox("start", size.unwrap_or(USUAL)).await?;
        }
        return wait_for(|| async { hyprland().await }).await;
    }
    if Path::new(T3OS).exists() {
        let main = || T3OS_MAIN.into_iter().find(|display| runs(display)).map(|display| Target::X11 { display: display.into() });
        if let Some(main) = main() {
            return Ok(main);
        }
        if Path::new(INSTABOX).exists() {
            let _ = instabox("start", size.unwrap_or(USUAL)).await;
        }
        if main().is_none() {
            let services = ["--user", "start", "t3os-display", "t3os-wm", "t3os-panel"];
            let _ = run("systemctl", &services, "", Duration::from_secs(20)).await;
        }
        return wait_for(|| async { main() }).await;
    }
    if Path::new(INSTABOX).exists() {
        let there = || runs(":1").then(|| Target::X11 { display: ":1".into() });
        if let Some(there) = there() {
            return Ok(there);
        }
        let size = size.unwrap_or(USUAL);
        // A box can come without its desktop. instabox adds it in about half a minute.
        if !says(&instabox("status", size).await?, "installed") {
            instabox("install", size).await?;
            let deadline = tokio::time::Instant::now() + Duration::from_secs(300);
            loop {
                let status = instabox("status", size).await?;
                if says(&status, "installed") && !says(&status, "installing") {
                    break;
                }
                if says(&status, "failed") || tokio::time::Instant::now() > deadline {
                    bail!("instabox couldn't install the desktop:\n{status}");
                }
                tokio::time::sleep(Duration::from_secs(2)).await;
            }
        }
        instabox("start", size).await?;
        return wait_for(|| async { there() }).await;
    }
    usual_display().map(|display| Target::X11 { display }).context("this sandbox has no screen")
}

async fn wait_for<F: Future<Output = Option<Target>>>(look: impl Fn() -> F) -> Result<Target> {
    for _ in 0..100 {
        if let Some(target) = look().await {
            return Ok(target);
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    bail!("the screen didn't start in time")
}

fn says(status: &str, word: &str) -> bool {
    status.lines().any(|line| line == word)
}

/// `instabox-desktop`: it reads the action, a size and who asks. Whoever took control keeps it with every call for 30 seconds.
pub async fn instabox(action: &str, size: (u16, u16)) -> Result<String> {
    let input = format!("{action}\n{}x{}\nkybern\n", size.0, size.1);
    run(INSTABOX, &[], &input, Duration::from_secs(35)).await
}

pub async fn run(program: &str, args: &[&str], input: &str, limit: Duration) -> Result<String> {
    let mut child = tokio::process::Command::new(program)
        .no_window()
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .with_context(|| format!("run {program}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(input.as_bytes()).await;
    }
    let output = tokio::time::timeout(limit, child.wait_with_output()).await.with_context(|| format!("{program} took too long"))??;
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

// ---- Hyprland ----

fn runtime_dir() -> PathBuf {
    #[cfg(unix)]
    // SAFETY: getuid has no arguments and cannot fail.
    let usual = || PathBuf::from(format!("/run/user/{}", unsafe { libc::getuid() }));
    #[cfg(not(unix))]
    let usual = PathBuf::new;
    std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from).unwrap_or_else(usual)
}

/// The running Hyprland and its first output.
async fn hyprland() -> Option<Target> {
    let runtime = runtime_dir();
    let mut instances: Vec<_> = std::fs::read_dir(runtime.join("hypr")).ok()?.flatten().collect();
    instances.sort_by_key(|entry| std::cmp::Reverse(entry.metadata().and_then(|meta| meta.modified()).ok()));
    for instance in instances {
        let Ok(signature) = instance.file_name().into_string() else { continue };
        let Some(monitor) = monitor(&runtime, &signature).await else { continue };
        // Its lock file has the process on the first line and the Wayland socket on the second.
        let lock = std::fs::read_to_string(instance.path().join("hyprland.lock")).unwrap_or_default();
        let named = lock.lines().nth(1).map(str::trim).filter(|name| name.starts_with("wayland-")).map(str::to_owned);
        let socket =
            named.or_else(|| ["wayland-1", "wayland-0"].into_iter().find(|name| runtime.join(name).exists()).map(str::to_owned))?;
        return Some(Target::Wayland { runtime, socket, signature, output: monitor.name });
    }
    None
}

#[derive(serde::Deserialize)]
struct Monitor {
    name: String,
    width: u16,
    height: u16,
}

/// One question to Hyprland's own socket, as `hyprctl` asks it.
async fn hyprctl(runtime: &Path, signature: &str, request: &str) -> Option<String> {
    #[cfg(unix)]
    {
        let path = runtime.join("hypr").join(signature).join(".socket.sock");
        let ask = async {
            let mut socket = tokio::net::UnixStream::connect(path).await.ok()?;
            socket.write_all(request.as_bytes()).await.ok()?;
            let mut answer = String::new();
            socket.read_to_string(&mut answer).await.ok()?;
            Some(answer)
        };
        tokio::time::timeout(Duration::from_secs(3), ask).await.ok()?
    }
    #[cfg(not(unix))]
    {
        let _ = (runtime, signature, request);
        None
    }
}

async fn monitor(runtime: &Path, signature: &str) -> Option<Monitor> {
    let monitors: Vec<Monitor> = serde_json::from_str(&hyprctl(runtime, signature, "j/monitors").await?).ok()?;
    monitors.into_iter().next()
}

// ---- size and pointer ----

/// Keeps what it needs to look at the screen often.
pub struct Looks {
    target: Target,
    #[cfg(target_os = "linux")]
    x: Option<std::sync::Arc<super::x11::X>>,
}

impl Looks {
    pub async fn open(target: Target) -> Self {
        #[cfg(target_os = "linux")]
        let x = match &target {
            Target::X11 { display } => {
                let display = display.clone();
                let opened = tokio::task::spawn_blocking(move || super::x11::X::open(&display)).await;
                opened.ok().and_then(Result::ok).map(std::sync::Arc::new)
            }
            Target::Wayland { .. } => None,
        };
        Self {
            target,
            #[cfg(target_os = "linux")]
            x,
        }
    }

    #[cfg(test)]
    pub fn none() -> Self {
        Self {
            target: Target::X11 { display: ":0".into() },
            #[cfg(target_os = "linux")]
            x: None,
        }
    }

    #[cfg(target_os = "linux")]
    async fn ask<T: Send + 'static>(&self, ask: impl FnOnce(&super::x11::X) -> Result<T> + Send + 'static) -> Result<T> {
        let x = self.x.clone().context("the screen's X server doesn't answer")?;
        tokio::task::spawn_blocking(move || ask(&x)).await?
    }

    /// Where the pointer is, in the screen's own pixels.
    pub async fn pointer(&self) -> Option<(i32, i32)> {
        match &self.target {
            #[cfg(target_os = "linux")]
            Target::X11 { .. } => self.ask(|x| x.pointer()).await.ok().map(|(x, y)| (i32::from(x), i32::from(y))),
            #[cfg(not(target_os = "linux"))]
            Target::X11 { .. } => None,
            Target::Wayland { runtime, signature, .. } => {
                #[derive(serde::Deserialize)]
                struct At {
                    x: i32,
                    y: i32,
                }
                let at: At = serde_json::from_str(&hyprctl(runtime, signature, "j/cursorpos").await?).ok()?;
                Some((at.x, at.y))
            }
        }
    }

    /// The CSS name of the pointer's shape, where the screen knows it.
    pub async fn cursor(&self) -> Option<String> {
        #[cfg(target_os = "linux")]
        if self.x.is_some() {
            return self.ask(|x| x.cursor()).await.ok().and_then(|name| css_cursor(&name));
        }
        None
    }

    pub async fn size(&self) -> Option<(u16, u16)> {
        match &self.target {
            #[cfg(target_os = "linux")]
            Target::X11 { .. } => self.ask(|x| x.size()).await.ok(),
            #[cfg(not(target_os = "linux"))]
            Target::X11 { .. } => None,
            Target::Wayland { runtime, signature, .. } => monitor(runtime, signature).await.map(|monitor| (monitor.width, monitor.height)),
        }
    }

    pub async fn resize(&self, width: u16, height: u16) -> Result<()> {
        match &self.target {
            #[cfg(target_os = "linux")]
            Target::X11 { .. } => self.ask(move |x| x.resize(width, height)).await,
            #[cfg(not(target_os = "linux"))]
            Target::X11 { .. } => bail!("only a Linux box has a screen"),
            Target::Wayland { runtime, signature, output, .. } => {
                // Hyprland from 0.57 on takes its settings in Lua, and older ones as a keyword.
                let mode =
                    format!("eval hl.monitor({{ output = '{output}', mode = '{width}x{height}@60', position = '0x0', scale = '1' }})");
                if hyprctl(runtime, signature, &mode).await.as_deref().map(str::trim) != Some("ok") {
                    hyprctl(runtime, signature, &format!("keyword monitor {output},{width}x{height}@60,0x0,1")).await;
                }
                // The output takes the new mode a moment after the answer.
                for _ in 0..20 {
                    if self.size().await == Some((width, height)) {
                        return Ok(());
                    }
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
                bail!("Hyprland didn't take the size")
            }
        }
    }
}

/// Toolkits name shapes as CSS does or as X always has.
#[cfg(target_os = "linux")]
fn css_cursor(name: &str) -> Option<String> {
    let name = match name {
        "left_ptr" | "arrow" => "default",
        "xterm" | "ibeam" => "text",
        "hand1" | "hand2" | "pointing_hand" => "pointer",
        "watch" => "wait",
        "left_ptr_watch" => "progress",
        "fleur" | "all-scroll" => "move",
        "cross" | "tcross" => "crosshair",
        "crossed_circle" | "forbidden" => "not-allowed",
        "openhand" => "grab",
        "closedhand" => "grabbing",
        "sb_h_double_arrow" | "h_double_arrow" => "ew-resize",
        "sb_v_double_arrow" | "v_double_arrow" => "ns-resize",
        "bottom_right_corner" | "top_left_corner" => "nwse-resize",
        "bottom_left_corner" | "top_right_corner" => "nesw-resize",
        "left_side" | "right_side" => "ew-resize",
        "top_side" | "bottom_side" => "ns-resize",
        name => name,
    };
    let is_css = !name.is_empty() && name.len() <= 20 && name.bytes().all(|byte| byte.is_ascii_lowercase() || byte == b'-');
    is_css.then(|| name.to_owned())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn a_session_sees_its_own_t3os_screen_and_no_other() {
        let root = tempfile_dir();
        let sessions = root.join("by-key");
        std::fs::create_dir_all(&sessions).unwrap();
        std::fs::write(sessions.join("aaaa-1"), ":101\n").unwrap();
        std::fs::write(sessions.join("bbbb-2.7"), ":107\n").unwrap();
        std::fs::write(sessions.join("cccc-3"), "../../etc\n").unwrap();
        assert_eq!(own_in(&root, "aaaa-1").as_deref(), Some(":101"));
        assert_eq!(own_in(&root, "bbbb-2").as_deref(), Some(":107"), "it waits for its session");
        assert_eq!(own_in(&root, "aaaa"), None);
        assert_eq!(own_in(&root, "cccc-3"), None, "not a display");
        assert_eq!(own_in(&root, "../by-key/aaaa-1"), None);
        std::fs::remove_dir_all(root).unwrap();
    }

    fn tempfile_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("kybern-screen-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }
}
