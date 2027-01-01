//! The programs that run phones, which Kybern fetches the first time somebody looks at one: Expo's Device Hub, which brings serve-sim
//! and serve-emu, Callstack's agent-device, scrcpy's server for Android, and Node.js where this machine has none that is new enough.
//!
//! Every file comes at one pinned version and is checked against a hash that is part of Kybern (`helpers.json`, written by
//! `scripts/phones/pin.mjs`). No script of a package runs while it is installed.

use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::Duration;

use anyhow::{Context as _, Result, bail, ensure};
use base64::Engine as _;
use futures::{FutureExt as _, StreamExt as _, TryStreamExt as _};
use kybern_protocol::process::NoWindow as _;
use serde::Deserialize;
use sha2::Digest as _;

const LARGEST: usize = 128 * 1024 * 1024;

#[derive(Debug, Deserialize)]
struct Package {
    at: String,
    url: String,
    sha512: String,
    #[serde(default)]
    os: Option<String>,
    #[serde(default)]
    cpu: Option<String>,
}

static PACKAGES: LazyLock<Vec<Package>> =
    LazyLock::new(|| serde_json::from_str(include_str!("helpers.json")).expect("helpers.json is written by a script"));

/// scrcpy's server, which serve-emu would fetch by itself without checking it. Its version is serve-emu's.
const SCRCPY: (&str, &str) = (
    "https://github.com/Genymobile/scrcpy/releases/download/v4.0/scrcpy-server-v4.0",
    "84924bd564a1eb6089c872c7521f968058977f91f5ff02514a8c74aff3210f3a",
);
pub const SCRCPY_VERSION: &str = "4.0";
const SCRCPY_AT: &str = "node_modules/expo-device-hub/vendor/serve-emu/vendor/scrcpy-server-v4.0";

const NODE: &str = "v24.24.0";
/// What agent-device asks for.
const OLDEST_NODE: (u32, u32) = (22, 12);
const NODE_ARCHIVES: [(&str, &str, &str); 6] = [
    ("darwin", "arm64", "a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14"),
    ("darwin", "x64", "584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272"),
    ("linux", "arm64", "b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8"),
    ("linux", "x64", "dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937"),
    ("win", "arm64", "e182bd1026a6811c5ef22d8380dcc0bbb78006f752ee911f830f9b418e0da22f"),
    ("win", "x64", "97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc"),
];

/// Where the helpers are once they are installed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Tools {
    pub node: PathBuf,
    home: PathBuf,
}

impl Tools {
    #[cfg(all(test, unix))]
    pub fn at(node: PathBuf, home: PathBuf) -> Self {
        Self { node, home }
    }

    pub fn hub(&self) -> PathBuf {
        self.home.join("node_modules/expo-device-hub/dist/server/cli.mjs")
    }

    pub fn agent_device(&self) -> PathBuf {
        self.home.join("node_modules/agent-device/bin/agent-device.mjs")
    }

    pub fn scrcpy_server(&self) -> PathBuf {
        self.home.join(SCRCPY_AT)
    }

    /// serve-sim's program for the accessibility settings of a simulator, which runs inside it.
    pub fn simulator_settings(&self) -> PathBuf {
        self.home.join("node_modules/expo-device-hub/vendor/serve-sim/dist/simax/serve-sim-ax-settings")
    }

    pub fn serve_sim(&self) -> PathBuf {
        self.home.join("node_modules/expo-device-hub/vendor/serve-sim/dist/serve-sim.js")
    }
}

fn system() -> (&'static str, &'static str) {
    let os = match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    };
    let cpu = match std::env::consts::ARCH {
        "aarch64" => "arm64",
        "x86_64" => "x64",
        other => other,
    };
    (os, cpu)
}

fn packages() -> impl Iterator<Item = &'static Package> {
    let (os, cpu) = system();
    PACKAGES.iter().filter(move |one| one.os.as_deref().is_none_or(|name| name == os) && one.cpu.as_deref().is_none_or(|name| name == cpu))
}

/// `<data>/tools/phones/`. In a box it is beside the daemon's program, so a copy of a prepared box has it too.
fn folder(data: &Path, in_box: bool) -> PathBuf {
    if in_box { data.parent().unwrap_or(data).join("phones") } else { data.join("tools").join("phones") }
}

/// Named after everything in it: another version of anything is another folder.
fn home(folder: &Path) -> PathBuf {
    let all = [include_str!("helpers.json"), SCRCPY.1].concat();
    folder.join(&sha256(all.as_bytes())[..16])
}

fn sha256(bytes: &[u8]) -> String {
    sha2::Sha256::digest(bytes).iter().map(|byte| format!("{byte:02x}")).collect()
}

/// An empty folder or a file that is gone when nobody needs it any more.
struct Temporary(PathBuf);

impl Temporary {
    fn new(folder: &Path) -> Self {
        Self(folder.join(format!(".getting-{}", uuid::Uuid::new_v4())))
    }

    fn folder(folder: &Path) -> Result<Self> {
        let made = Self::new(folder);
        std::fs::create_dir_all(&made.0)?;
        Ok(made)
    }
}

impl Drop for Temporary {
    fn drop(&mut self) {
        let _ = if self.0.is_dir() { std::fs::remove_dir_all(&self.0) } else { std::fs::remove_file(&self.0) };
    }
}

/// The helpers, where they are installed already. It starts nothing but `node --version`.
pub async fn installed(data: &Path, in_box: bool) -> Option<Tools> {
    let folder = folder(data, in_box);
    let home = home(&folder);
    if !home.join("complete").is_file() {
        return None;
    }
    Some(Tools { node: node(&folder).await?, home })
}

/// Get the helpers, unless they are there. One at a time.
pub async fn install(data: &Path, in_box: bool) -> Result<Tools> {
    static ONE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _one = ONE.lock().await;
    if let Some(tools) = installed(data, in_box).await {
        return Ok(tools);
    }
    let started = std::time::Instant::now();
    let folder = folder(data, in_box);
    std::fs::create_dir_all(&folder).with_context(|| format!("make {}", folder.display()))?;
    let client = reqwest::Client::builder().connect_timeout(Duration::from_secs(20)).read_timeout(Duration::from_secs(30)).build()?;
    let node = match node(&folder).await {
        Some(node) => node,
        None => install_node(&client, &folder).await.context("get Node.js")?,
    };
    let home = home(&folder);
    if !home.join("complete").is_file() {
        let staging = Temporary::folder(&folder)?;
        install_packages(&client, &staging.0).await?;
        std::fs::write(staging.0.join("package.json"), r#"{"private":true}"#)?;
        std::fs::write(staging.0.join("complete"), "")?;
        // What is left of another version goes, and of a try that was cut short.
        for old in std::fs::read_dir(&folder)?.flatten() {
            let (path, name) = (old.path(), old.file_name());
            if path != staging.0 && !name.to_string_lossy().starts_with("node-") {
                let _ = std::fs::remove_dir_all(path);
            }
        }
        std::fs::rename(&staging.0, &home)?;
    }
    tracing::info!(target: "kybern::phones", seconds = started.elapsed().as_secs(), "the phone helpers are installed");
    Ok(Tools { node, home })
}

async fn install_package(client: &reqwest::Client, package: &Package, into: &Path) -> Result<()> {
    let bytes = fetch(client, &package.url).await?;
    let found = base64::engine::general_purpose::STANDARD.encode(sha2::Sha512::digest(&bytes));
    ensure!(found == package.sha512, "{} isn't the file that Kybern knows", package.url);
    let at = into.join(&package.at);
    std::fs::create_dir_all(&at)?;
    extract(&bytes, &at, 1).await.with_context(|| format!("unpack {}", package.url))
}

async fn install_packages(client: &reqwest::Client, into: &Path) -> Result<()> {
    let jobs: Vec<_> = packages().map(|package| install_package(client, package, into).boxed()).collect();
    futures::stream::iter(jobs).buffer_unordered(6).try_collect::<Vec<()>>().await?;
    let server = fetch(client, SCRCPY.0).await?;
    ensure!(sha256(&server) == SCRCPY.1, "scrcpy's server isn't the file that Kybern knows");
    let at = into.join(SCRCPY_AT);
    std::fs::create_dir_all(at.parent().expect("a file in a folder"))?;
    std::fs::write(at, server)?;
    Ok(())
}

async fn fetch(client: &reqwest::Client, url: &str) -> Result<Vec<u8>> {
    let asked = client.get(url).send().await.and_then(reqwest::Response::error_for_status);
    let mut response = asked.with_context(|| format!("fetch {url}"))?;
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.with_context(|| format!("fetch {url}"))? {
        ensure!(bytes.len() + chunk.len() <= LARGEST, "{url} is larger than it should be");
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

/// Unpack. `tar` comes with macOS, Linux and Windows 10, where it reads zip files too.
async fn extract(archive: &[u8], into: &Path, strip: usize) -> Result<()> {
    let file = Temporary::new(into);
    std::fs::write(&file.0, archive)?;
    extract_file(&file.0, into, strip).await
}

pub async fn extract_file(archive: &Path, into: &Path, strip: usize) -> Result<()> {
    let tar = match std::env::var_os("SystemRoot").filter(|_| cfg!(windows)) {
        // Git brings one that takes `C:` for another computer.
        Some(root) => PathBuf::from(root).join("System32").join("tar.exe"),
        None => "tar".into(),
    };
    let mut command = tokio::process::Command::new(tar).no_window();
    command.arg("-xf").arg(archive).arg("-C").arg(into).arg(format!("--strip-components={strip}")).kill_on_drop(true);
    let output = tokio::time::timeout(Duration::from_secs(120), command.output()).await.context("it took too long")??;
    ensure!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr).trim());
    Ok(())
}

// ---- Node.js ----

fn own_node(folder: &Path) -> PathBuf {
    folder.join(format!("node-{NODE}")).join(if cfg!(windows) { "node.exe" } else { "bin/node" })
}

/// Kybern's own, else the one on this machine where it is new enough.
async fn node(folder: &Path) -> Option<PathBuf> {
    let own = own_node(folder);
    if own.is_file() {
        return Some(own);
    }
    let theirs = which::which("node").ok()?;
    let mut ask = tokio::process::Command::new(&theirs).no_window();
    let answer = tokio::time::timeout(Duration::from_secs(5), ask.arg("--version").kill_on_drop(true).output()).await.ok()?.ok()?;
    is_new_enough(&String::from_utf8_lossy(&answer.stdout)).then_some(theirs)
}

fn is_new_enough(version: &str) -> bool {
    let mut parts = version.trim().trim_start_matches('v').split('.').map_while(|part| part.parse::<u32>().ok());
    (parts.next().unwrap_or(0), parts.next().unwrap_or(0)) >= OLDEST_NODE
}

async fn install_node(client: &reqwest::Client, folder: &Path) -> Result<PathBuf> {
    let (os, cpu) = system();
    let os = if os == "win32" { "win" } else { os };
    let Some((.., expected)) = NODE_ARCHIVES.iter().find(|(name, arch, _)| *name == os && *arch == cpu) else {
        bail!("there is no Node.js for {os} on {cpu} that Kybern knows");
    };
    let kind = if os == "win" { "zip" } else { "tar.gz" };
    let archive = fetch(client, &format!("https://nodejs.org/dist/{NODE}/node-{NODE}-{os}-{cpu}.{kind}")).await?;
    ensure!(sha256(&archive) == *expected, "Node.js isn't the file that Kybern knows");
    let staging = Temporary::folder(folder)?;
    extract(&archive, &staging.0, 1).await?;
    let home = folder.join(format!("node-{NODE}"));
    let _ = std::fs::remove_dir_all(&home);
    std::fs::rename(&staging.0, &home)?;
    Ok(own_node(folder))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_system_gets_both_helpers_and_only_its_own_files() {
        let here: Vec<&str> = packages().map(|one| one.at.as_str()).collect();
        for name in ["node_modules/expo-device-hub", "node_modules/agent-device", "node_modules/ws"] {
            assert!(here.contains(&name), "{name}");
        }
        for one in PACKAGES.iter() {
            assert!(one.at.starts_with("node_modules/") && !one.at.contains(".."), "{}", one.at);
            assert!(one.url.starts_with("https://registry.npmjs.org/"), "{}", one.url);
            assert_eq!(base64::engine::general_purpose::STANDARD.decode(&one.sha512).unwrap().len(), 64, "{}", one.at);
        }
        for (os, cpu) in [("darwin", "arm64"), ("darwin", "x64"), ("linux", "x64"), ("linux", "arm64"), ("win32", "x64")] {
            let own = PACKAGES.iter().filter(|one| one.os.as_deref() == Some(os) && one.cpu.as_deref() == Some(cpu)).count();
            assert!(own >= 2, "{os} {cpu}: pictures and WebRTC have a part for each system");
        }
    }

    #[test]
    fn an_old_node_isnt_used() {
        for (version, new_enough) in [("v22.12.0\n", true), ("v24.1.0", true), ("v22.11.9", false), ("v18.20.0", false), ("", false)] {
            assert_eq!(is_new_enough(version), new_enough, "{version}");
        }
    }
}
