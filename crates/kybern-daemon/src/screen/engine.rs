//! screen-relay, the program in the box that turns its screen into a stream (https://github.com/vercel-labs/screen-relay).
//!
//! It links x264, which is under the GPL, so it is never part of Kybern: the box fetches its source from npm at one pinned
//! version, checks it, builds it and runs it as a program of its own. It listens on loopback with a secret that only this daemon
//! has. Its own viewer isn't served, and it writes nothing about what is on the screen.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use anyhow::{Context, Result, bail, ensure};
use base64::Engine as _;
use kybern_protocol::process::NoWindow as _;
use sha2::Digest as _;
use tokio::io::{AsyncBufReadExt as _, AsyncReadExt as _, BufReader};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::client::IntoClientRequest as _;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

use super::display::Target;

pub const VERSION: &str = "0.2.0";
/// Another number builds it anew where it is already.
const BUILD: u32 = 1;
const SOURCE: &str = "https://registry.npmjs.org/screen-relay/-/screen-relay-0.2.0.tgz";
/// npm's own record of the package, checked against its signature when this version was chosen.
const SHA512: &str = "gtnn6eMawAL91TQ0yjqEgJtxzW857NtgF6VqPl/D6Edq2guLkcwdTjZI3Lwu2IgLfoePpu/TV4Rbe8Fdu4Cb0w==";
const LARGEST_SOURCE: usize = 8 * 1024 * 1024;

pub type Stream = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// Which half of the engine a screen needs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Backend {
    X11,
    Wayland,
}

impl Backend {
    fn of(target: &Target) -> Self {
        match target {
            Target::X11 { .. } => Self::X11,
            Target::Wayland { .. } => Self::Wayland,
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::X11 => "x11",
            Self::Wayland => "wayland",
        }
    }

    /// What it is built with: `pkg-config`'s name, then the package on Debian and on Arch.
    fn libraries(self) -> Vec<[&'static str; 3]> {
        let both = [
            ["x264", "libx264-dev", "x264"],
            ["libwebsockets", "libwebsockets-dev", "libwebsockets"],
            ["opus", "libopus-dev", "opus"],
            ["zlib", "zlib1g-dev", "zlib"],
            ["libpulse", "libpulse-dev", "libpulse"],
        ];
        let own: &[[&str; 3]] = match self {
            Self::X11 => &[
                ["x11", "libx11-dev", "libx11"],
                ["xext", "libxext-dev", "libxext"],
                ["xdamage", "libxdamage-dev", "libxdamage"],
                ["xfixes", "libxfixes-dev", "libxfixes"],
                ["xtst", "libxtst-dev", "libxtst"],
            ],
            Self::Wayland => &[
                ["wayland-client", "libwayland-dev", "wayland"],
                ["wayland-scanner", "libwayland-bin", "wayland"],
                ["xkbcommon", "libxkbcommon-dev", "libxkbcommon"],
            ],
        };
        both.iter().chain(own).copied().collect()
    }
}

/// `<work_dir>/.kybern/screen-relay/`: beside the daemon's program, so a copy of a prepared box has it too.
fn home(data: &Path, backend: Backend) -> PathBuf {
    data.parent().unwrap_or(data).join("screen-relay").join(format!("{VERSION}-{BUILD}-{}", backend.name()))
}

/// The engine doesn't have to be fetched and built first.
pub fn is_installed(data: &Path, target: &Target) -> bool {
    home(data, Backend::of(target)).join("relay-engine").is_file()
}

/// Get the engine, unless it is there. One at a time.
pub async fn install(data: &Path, target: &Target) -> Result<()> {
    static ONE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _one = ONE.lock().await;
    if is_installed(data, target) {
        return Ok(());
    }
    let backend = Backend::of(target);
    let home = home(data, backend);
    let started = std::time::Instant::now();
    // What it is built with takes longest to arrive, so the source comes meanwhile.
    let (source, ()) = tokio::try_join!(fetch(), add_libraries(backend))?;
    let building = home.with_extension(format!("building-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&building);
    std::fs::create_dir_all(&building)?;
    let built = build(&building, source, backend).await;
    if let Err(error) = built {
        let _ = std::fs::remove_dir_all(&building);
        return Err(error);
    }
    let _ = std::fs::remove_dir_all(&home);
    std::fs::create_dir_all(home.join("viewer"))?;
    // It doesn't start without a viewer. Kybern draws the picture itself.
    std::fs::write(home.join("viewer/index.html"), "")?;
    std::fs::write(home.join("viewer/viewer.js"), "")?;
    for name in ["LICENSE", "LICENSES", "THIRD-PARTY-NOTICES.md"] {
        let _ = std::fs::rename(building.join(name), home.join(name));
    }
    std::fs::rename(building.join("relay-engine"), home.join("relay-engine"))?;
    let _ = std::fs::remove_dir_all(&building);
    tracing::info!(target: "kybern::screen", seconds = started.elapsed().as_secs(), backend = backend.name(), "screen-relay is ready");
    Ok(())
}

async fn fetch() -> Result<Vec<u8>> {
    let client = reqwest::Client::builder().timeout(Duration::from_secs(120)).build()?;
    let mut response = client.get(SOURCE).send().await.and_then(|response| response.error_for_status()).context("fetch screen-relay")?;
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.context("fetch screen-relay")? {
        ensure!(bytes.len() + chunk.len() <= LARGEST_SOURCE, "screen-relay's package is larger than it should be");
        bytes.extend_from_slice(&chunk);
    }
    ensure!(is_pinned(&bytes), "screen-relay's package isn't the one Kybern knows");
    Ok(bytes)
}

fn is_pinned(package: &[u8]) -> bool {
    base64::engine::general_purpose::STANDARD.encode(sha2::Sha512::digest(package)) == SHA512
}

/// Add what is missing to build it, and a sound server where there is none. Never an upgrade of the whole system: Omarchy
/// refuses one, and it isn't ours to do.
async fn add_libraries(backend: Backend) -> Result<()> {
    let has = |program: &str| which::which(program).is_ok();
    let mut missing = Vec::new();
    let (apt, pacman) = (has("apt-get"), has("pacman"));
    let of = |package: [&'static str; 2]| if apt { package[0] } else { package[1] };
    for (program, package) in [("g++", ["g++", "gcc"]), ("make", ["make", "make"]), ("pkg-config", ["pkg-config", "pkgconf"])] {
        if !has(program) {
            missing.push(of(package));
        }
    }
    let known = has("pkg-config");
    for [name, debian, arch] in backend.libraries() {
        let there = known && {
            let mut ask = tokio::process::Command::new("pkg-config").no_window();
            ask.args(["--exists", name]).status().await.is_ok_and(|status| status.success())
        };
        if !there {
            missing.push(of([debian, arch]));
        }
    }
    missing.sort_unstable();
    missing.dedup();
    // Without it the screen is silent, so it is worth having and nothing fails for it.
    let sound = backend == Backend::X11 && apt && !has("pulseaudio") && !has("pipewire-pulse");
    if missing.is_empty() && !sound {
        return Ok(());
    }
    ensure!(apt || pacman, "this system has no package manager that Kybern knows. Missing: {}", missing.join(", "));
    let install = |packages: Vec<&'static str>| async move {
        let mut command = tokio::process::Command::new("sudo").no_window();
        command.stdin(Stdio::null()).kill_on_drop(true);
        if apt {
            let update = "apt-get install -y --no-install-recommends \"$@\" || { apt-get update && apt-get install -y --no-install-recommends \"$@\"; }";
            command.args(["-n", "env", "DEBIAN_FRONTEND=noninteractive", "sh", "-c", update, "sh"]).args(packages);
        } else {
            command.args(["-n", "pacman", "-S", "--needed", "--noconfirm"]).args(packages);
        }
        output(command, Duration::from_secs(300)).await
    };
    if !missing.is_empty() {
        let said = missing.join(", ");
        install(missing).await.with_context(|| format!("add {said}"))?;
    }
    if sound && let Err(error) = install(vec!["pulseaudio"]).await {
        tracing::info!(target: "kybern::screen", %error, "the screen has no sound");
    }
    Ok(())
}

/// Run it, and say what it printed last when it fails.
async fn output(mut command: tokio::process::Command, limit: Duration) -> Result<()> {
    command.stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    let output = tokio::time::timeout(limit, command.output()).await.context("it took too long")??;
    if !output.status.success() {
        let said = [output.stdout, output.stderr].concat();
        let said = String::from_utf8_lossy(&said[said.len().saturating_sub(1500)..]).trim().to_owned();
        bail!("{} ({})", said, output.status);
    }
    Ok(())
}

/// The engine's own Makefile gives every file to one compiler call. This takes its place as `CXX` and compiles them side by side,
/// which is what makes a first look take seconds instead of a minute.
const PARALLEL: &str = r#"#!/bin/sh
dir=$(mktemp -d ./objects.XXXXXX) sources= out=a.out flags= link= n=0
while [ $# -gt 0 ]; do
  case "$1" in
    *.cpp) sources="$sources $1" ;;
    *.o) link="$link $1" ;;
    -o) out=$2; shift ;;
    -l*|-L*|-Wl,*) link="$link $1" ;;
    *) flags="$flags $1" ;;
  esac
  shift
done
for source in $sources; do n=$((n + 1)); echo "$source $dir/$n.o"; done |
  xargs -P "$(nproc)" -L 1 sh -c 'exec g++ '"$flags"' -c "$0" -o "$1"' || exit 1
exec g++ $flags "$dir"/*.o -o "$out" $link
"#;

/// What Kybern changes in the engine before it is built: a file, a line of it that has to be there once, and what takes its place.
const CHANGES: [[&str; 3]; 2] = [
    // A character that the box's keyboard layout doesn't have gets a key of its own, which the engine presses at once. Chromium
    // learns of the new key a moment later, and then nothing is typed. So the engine waits once for each such key.
    [
        "src/engine/backends/linux/x11/input.cpp",
        "    bind(*spare, symbol);\n",
        "    bind(*spare, symbol);\n    XFlush(display);\n    std::this_thread::sleep_for(std::chrono::milliseconds(40));\n",
    ],
    // A screen that stands still is sent twice more and then left as it is. On a slow line that is a grey or blurred picture for
    // good. It goes on until the picture is as good as the engine wants it, which ends it at any rate.
    ["src/engine/core/capture.cpp", "max_refinements = 2;", "max_refinements = 600;"],
];

async fn build(folder: &Path, source: Vec<u8>, backend: Backend) -> Result<()> {
    let package = folder.join("source.tgz");
    std::fs::write(&package, source)?;
    let mut unpack = tokio::process::Command::new("tar").no_window();
    unpack.current_dir(folder).args(["-xzf", "source.tgz", "--strip-components=1", "--no-same-owner"]);
    output(unpack, Duration::from_secs(60)).await.context("unpack screen-relay")?;
    for [file, line, instead] in CHANGES {
        let file = folder.join(file);
        let code = std::fs::read_to_string(&file)?;
        ensure!(code.matches(line).count() == 1, "screen-relay isn't the version that was expected");
        std::fs::write(&file, code.replace(line, instead))?;
    }
    kybern_protocol::process::write_executable(&folder.join("cxx"), PARALLEL)?;
    let mut make = tokio::process::Command::new("make").no_window();
    // Without ffmpeg's encoders: x264 is what its stream was measured with, and what every client can decode.
    make.current_dir(folder).args([&format!("BACKENDS={}", backend.name()), "HWENC=0", "CXX=./cxx", "relay-engine"]);
    output(make, Duration::from_secs(600)).await.context("build screen-relay")
}

/// A running engine, for one screen at one size.
pub struct Engine {
    port: u16,
    token: String,
    /// Ends with this value.
    child: tokio::sync::Mutex<Option<tokio::process::Child>>,
    gone: std::sync::Arc<AtomicBool>,
}

/// Bits a second. The engine finds out by itself what a line carries, but begins again at the first number whenever it loses one.
pub const FASTEST_START: u32 = 8_000_000;
pub const SLOWEST: u32 = 250_000;

impl Engine {
    pub async fn start(data: &Path, target: &Target, rate: u32) -> Result<Self> {
        let home = home(data, Backend::of(target));
        let run = data.join("run/screen");
        std::fs::create_dir_all(&run)?;
        let token = secret();
        let token_file = run.join(format!("token-{}", uuid::Uuid::now_v7()));
        write_private(&token_file, &format!("{token}\n"))?;
        // Free now, and taken by the engine a moment later. Another program could take it in between, and then it doesn't start.
        let port = tokio::net::TcpListener::bind("127.0.0.1:0").await?.local_addr()?.port();
        let mut command = tokio::process::Command::new(home.join("relay-engine")).no_window();
        command
            .args(["--bind", "127.0.0.1", "--port", &port.to_string(), "--backend", Backend::of(target).name(), "--encoder", "x264"])
            .args(["--fps", "60", "--bitrate-min", &SLOWEST.to_string(), "--bitrate-start", &rate.to_string(), "--bitrate-max", "40000000"])
            // Its pictures cross this daemon and a long line after it, so only the client's acknowledgements say how the line is.
            .args(["--behind-tls-proxy", "--audio-attached", "--mic", "off", "--token-file"])
            .arg(&token_file)
            .arg("--viewer-dir")
            .arg(home.join("viewer"))
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        match target {
            Target::X11 { display } => {
                command.env("DISPLAY", display).env_remove("WAYLAND_DISPLAY");
            }
            Target::Wayland { runtime, socket, output, .. } => {
                command.env("XDG_RUNTIME_DIR", runtime).env("WAYLAND_DISPLAY", socket).args(["--output", output]);
            }
        }
        // It must not outlive a daemon that was killed.
        #[cfg(target_os = "linux")]
        // SAFETY: prctl with these arguments only sets a flag of the new process.
        unsafe {
            command.pre_exec(|| {
                libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM);
                Ok(())
            });
        }
        let mut child = command.spawn().context("start screen-relay")?;
        let stdout = child.stdout.take().context("screen-relay has no output")?;
        let mut stderr = child.stderr.take().context("screen-relay has no output")?;
        let gone = std::sync::Arc::new(AtomicBool::new(false));
        let mut lines = BufReader::new(stdout).lines();
        let ready = async {
            while let Ok(Some(line)) = lines.next_line().await {
                if line.starts_with('{') && line.contains("\"ready\":true") {
                    return true;
                }
            }
            false
        };
        let ready = tokio::time::timeout(Duration::from_secs(15), ready).await.unwrap_or(false);
        let _ = std::fs::remove_file(&token_file);
        if !ready {
            let _ = child.start_kill();
            let mut said = Vec::new();
            let _ = tokio::time::timeout(Duration::from_secs(1), (&mut stderr).take(4000).read_to_end(&mut said)).await;
            bail!("screen-relay didn't start: {}", String::from_utf8_lossy(&said).trim());
        }
        // What it goes on to print is read, so that it never waits for a full pipe, and dropped.
        tokio::spawn({
            let gone = gone.clone();
            async move {
                let mut rest = lines.into_inner();
                let (mut one, mut other) = (tokio::io::sink(), tokio::io::sink());
                let _ = tokio::join!(tokio::io::copy(&mut stderr, &mut one), tokio::io::copy(&mut rest, &mut other));
                gone.store(true, Ordering::Relaxed);
            }
        });
        Ok(Self { port, token, child: Some(child).into(), gone })
    }

    /// Nothing runs behind it.
    #[cfg(test)]
    pub fn none() -> Self {
        Self { port: 0, token: String::new(), child: None.into(), gone: Default::default() }
    }

    /// End it. Asked first, so that it lets go of every key it holds down.
    pub async fn stop(&self) {
        let mut child = self.child.lock().await;
        let Some(child) = child.as_mut() else { return };
        #[cfg(unix)]
        if let Some(pid) = child.id().and_then(|pid| i32::try_from(pid).ok()) {
            // SAFETY: this process hasn't waited for its child yet, so the id is still the child's.
            unsafe { libc::kill(pid, libc::SIGTERM) };
        }
        if tokio::time::timeout(Duration::from_millis(500), child.wait()).await.is_err() {
            let _ = child.kill().await;
        }
    }

    /// It ended by itself, for example because its screen went away.
    pub fn is_gone(&self) -> bool {
        self.gone.load(Ordering::Relaxed)
    }

    pub async fn connect(&self, path: &str) -> Result<Stream> {
        let mut request = format!("ws://127.0.0.1:{}{path}", self.port).into_client_request()?;
        let protocols = format!("nsl1, bearer.{}", self.token);
        request.headers_mut().insert("sec-websocket-protocol", protocols.parse()?);
        let mut limits = tokio_tungstenite::tungstenite::protocol::WebSocketConfig::default();
        limits = limits.max_message_size(Some(super::wire::MAX_MESSAGE)).max_frame_size(Some(super::wire::MAX_MESSAGE));
        let connecting = tokio_tungstenite::connect_async_with_config(request, Some(limits), true);
        Ok(tokio::time::timeout(Duration::from_secs(5), connecting).await.context("screen-relay doesn't answer")??.0)
    }

    fn http(&self, method: reqwest::Method) -> reqwest::RequestBuilder {
        static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
        let client = CLIENT.get_or_init(|| {
            let builder = reqwest::Client::builder().no_proxy().timeout(Duration::from_secs(10));
            builder.build().expect("a client for loopback")
        });
        client.request(method, format!("http://127.0.0.1:{}/clipboard", self.port)).bearer_auth(&self.token)
    }

    pub async fn clipboard(&self) -> Result<String> {
        #[derive(serde::Deserialize)]
        struct Clipboard {
            text: String,
        }
        Ok(self.http(reqwest::Method::GET).send().await?.error_for_status()?.json::<Clipboard>().await?.text)
    }

    pub async fn set_clipboard(&self, text: String) -> Result<()> {
        self.http(reqwest::Method::POST).header("content-type", "text/plain; charset=utf-8").body(text).send().await?.error_for_status()?;
        Ok(())
    }
}

fn secret() -> String {
    let bytes: [u8; 32] = rand::random();
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn write_private(path: &Path, text: &str) -> Result<()> {
    use std::io::Write as _;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(path)?.write_all(text.as_bytes())?;
    Ok(())
}

/// Let what plays in the box be heard: without a sound server its programs are silent. One that runs already is used as it is.
pub async fn sound(target: &Target) {
    if !matches!(target, Target::X11 { .. }) || which::which("pulseaudio").is_err() {
        return;
    }
    let runs = |args: &'static [&'static str]| async move {
        let mut command = tokio::process::Command::new("pulseaudio").no_window();
        let status = command.args(args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status();
        tokio::time::timeout(Duration::from_secs(5), status).await.is_ok_and(|status| status.is_ok_and(|status| status.success()))
    };
    if runs(&["--check"]).await || which::which("pipewire-pulse").is_ok() {
        return;
    }
    // One speaker that nobody hears, whose sound the engine sends.
    runs(&[
        "-n",
        "--daemonize=yes",
        "--exit-idle-time=-1",
        "-L",
        "module-native-protocol-unix",
        "-L",
        "module-null-sink sink_name=kybern rate=48000 channels=2",
    ])
    .await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_pinned_package_is_built() {
        assert!(!is_pinned(b""));
        assert_eq!(base64::engine::general_purpose::STANDARD.decode(SHA512).unwrap().len(), 64);
    }
}
