//! Expo's Device Hub, which shows and steers phones: serve-sim for simulators, serve-emu for Android. One process for all phones of
//! this machine, on loopback, with a token that only this daemon has. It starts with the first phone that somebody looks at or an agent
//! uses, and ends a while after the last.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{Context as _, Result, bail, ensure};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt as _, AsyncReadExt as _, BufReader};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::client::IntoClientRequest as _;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};
use tokio_util::sync::CancellationToken;

use super::install::Tools;
use super::sdk::Sdk;

pub type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// The largest picture that is passed on.
const LARGEST: usize = 16 * 1024 * 1024;

pub struct Hub {
    port: u16,
    token: String,
    gone: Arc<AtomicBool>,
    stop: CancellationToken,
    client: reqwest::Client,
    /// Whether serve-sim knows each of them. Held by the one that changes it.
    simulators: Mutex<HashMap<String, Arc<tokio::sync::Mutex<bool>>>>,
}

/// `<data>/phones`: what the helpers keep. Only this user gets at it, and agent-device refuses anything else.
pub fn folder(data: &Path) -> Result<PathBuf> {
    let folder = data.join("phones");
    std::fs::create_dir_all(&folder)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o700))?;
        // A folder that others may rename things in protects nothing below it. In a box, the one above is Kybern's too.
        let above = data.parent().filter(|above| above.file_name().is_some_and(|name| name == ".kybern"));
        for ours in std::iter::once(data).chain(above) {
            let mode = std::fs::metadata(ours)?.permissions().mode();
            if mode & 0o022 != 0 {
                std::fs::set_permissions(ours, std::fs::Permissions::from_mode(mode & 0o7755))?;
            }
        }
    }
    Ok(folder)
}

impl Hub {
    pub async fn start(data: &Path, tools: &Tools, sdk: &Sdk) -> Result<Self> {
        let folder = folder(data)?;
        let note = folder.join("hub.pid");
        end_stale(&note, &tools.hub()).await;
        let port = std::net::TcpListener::bind(("127.0.0.1", 0))?.local_addr()?.port();
        let mut command = sdk.command(&tools.node);
        command.arg(tools.hub()).args([
            "--host",
            "127.0.0.1",
            "--require-token",
            "--hide-sidebar",
            "--hide-boot-device",
            "--stream-source",
            "scrcpy",
            "--port",
        ]);
        command.arg(port.to_string());
        if sdk.xcrun.is_none() {
            command.args(["--platform", "android"]);
        }
        let state = folder.join("hub");
        command.current_dir(&folder).env("EXPO_DEVICE_HUB_STATE_DIR", state).env("SERVE_EMU_UPDATE_CHECK", "0").env("NO_COLOR", "1");
        // The graphics of this computer, as T3 Code asks for where the emulator would else draw in software.
        if cfg!(any(target_os = "macos", windows)) && std::env::var_os("EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS").is_none() {
            command.env("EXPO_DEVICE_HUB_EMULATOR_EXTRA_ARGS", "-gpu host");
        }
        #[cfg(unix)]
        command.process_group(0);
        command.stdout(Stdio::piped()).stderr(Stdio::piped());
        let mut child = command.spawn().context("start the device hub")?;
        let pid = child.id().context("the device hub ended at once")?;
        let _ = std::fs::write(&note, pid.to_string());
        let (stdout, stderr) = (child.stdout.take().context("no output")?, child.stderr.take().context("no output")?);
        let gone = std::sync::Arc::new(AtomicBool::new(false));
        let stop = CancellationToken::new();
        let (said, mut token) = tokio::sync::mpsc::channel::<String>(1);
        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if let Some(token) = token_in(&line) {
                    let _ = said.try_send(token);
                }
            }
        });
        let last_words = tokio::spawn(async move {
            let mut kept = Vec::new();
            let (mut stderr, mut some) = (stderr, [0; 4096]);
            while let Ok(read @ 1..) = stderr.read(&mut some).await {
                kept.extend_from_slice(&some[..read]);
                let over = kept.len().saturating_sub(8192);
                kept.drain(..over);
            }
            String::from_utf8_lossy(&kept).trim().to_owned()
        });
        let (ended, mut ends) = tokio::sync::oneshot::channel::<String>();
        tokio::spawn({
            let (gone, stop) = (gone.clone(), stop.clone());
            async move {
                let asked = tokio::select! {
                    _ = child.wait() => false,
                    _ = stop.cancelled() => true,
                };
                gone.store(true, Ordering::SeqCst);
                if asked {
                    end(pid, &mut child).await;
                }
                let _ = std::fs::remove_file(&note);
                let why = tokio::time::timeout(Duration::from_secs(1), last_words).await;
                let _ = ended.send(why.ok().and_then(Result::ok).unwrap_or_default());
            }
        });
        let client = reqwest::Client::builder().no_proxy().build()?;
        let mut hub = Self { port, token: String::new(), gone, stop, client, simulators: Default::default() };
        let ready = async {
            hub.token = token.recv().await.context("the device hub didn't say its token")?;
            while hub.client.get(hub.url("/readyz")).send().await.and_then(reqwest::Response::error_for_status).is_err() {
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            anyhow::Ok(())
        };
        tokio::select! {
            ready = tokio::time::timeout(Duration::from_secs(45), ready) => match ready {
                Ok(Ok(())) => {}
                // It may have ended, which says more.
                _ => match tokio::time::timeout(Duration::from_secs(2), &mut ends).await {
                    Ok(Ok(why)) => bail!("the device hub ended: {why}"),
                    _ => bail!("the device hub didn't start"),
                },
            },
            why = &mut ends => bail!("the device hub ended: {}", why.unwrap_or_default()),
        }
        tracing::info!(target: "kybern::phones", pid, port, "the device hub runs");
        Ok(hub)
    }

    /// One that runs already.
    #[cfg(all(test, unix))]
    pub fn at(port: u16, token: &str) -> Self {
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let (gone, stop) = (Default::default(), CancellationToken::new());
        Self { port, token: token.into(), gone, stop, client, simulators: Default::default() }
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    fn url(&self, path: &str) -> String {
        format!("http://127.0.0.1:{}{path}", self.port)
    }

    pub fn is_gone(&self) -> bool {
        self.gone.load(Ordering::SeqCst)
    }

    pub fn request(&self, method: reqwest::Method, path: &str) -> reqwest::RequestBuilder {
        self.client.request(method, self.url(path)).bearer_auth(&self.token)
    }

    /// Ask for something and get its JSON. What the hub says when it can't is the error.
    pub async fn ask(&self, method: reqwest::Method, path: &str, body: Option<Value>, patience: Duration) -> Result<Value> {
        let mut request = self.request(method, path).timeout(patience);
        if let Some(body) = body {
            request = request.json(&body);
        }
        let answer = request.send().await.with_context(|| format!("the device hub didn't answer {path}"))?;
        let status = answer.status();
        let text = answer.text().await?;
        let said: Value = serde_json::from_str(&text).unwrap_or_default();
        let fine = status.is_success() && said.get("ok").is_none_or(|ok| ok != false);
        let why = ["error", "message"].into_iter().find_map(|name| said.get(name)?.as_str()).unwrap_or(text.trim());
        ensure!(fine, "{path} ({}): {why}", status.as_u16());
        Ok(said)
    }

    pub async fn socket(&self, path: &str) -> Result<Socket> {
        let mut request = format!("ws://127.0.0.1:{}{path}", self.port).into_client_request()?;
        request.headers_mut().insert("authorization", format!("Bearer {}", self.token).parse()?);
        let mut limits = tokio_tungstenite::tungstenite::protocol::WebSocketConfig::default();
        limits = limits.max_message_size(Some(LARGEST)).max_frame_size(Some(LARGEST));
        let connecting = tokio_tungstenite::connect_async_with_config(request, Some(limits), true);
        Ok(tokio::time::timeout(Duration::from_secs(60), connecting).await.context("the device hub doesn't answer")??.0)
    }

    pub async fn boot(&self, system: &str, id: &str) -> Result<()> {
        let body = json!({ "platform": system, "id": id, "name": id });
        self.ask(reqwest::Method::POST, "/api/devices/boot", Some(body), Duration::from_secs(120)).await.map(drop)
    }

    fn simulator(&self, udid: &str) -> Arc<tokio::sync::Mutex<bool>> {
        self.simulators.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).entry(udid.to_owned()).or_default().clone()
    }

    /// serve-sim has to know a simulator before it shows or steers it, and answers once the simulator has booted. Of two at a time for
    /// one simulator it refuses one, so they take turns, and one that nobody waits for any more still gets to its end.
    pub async fn attach(self: &Arc<Self>, udid: &str) -> Result<()> {
        let mut known = self.simulator(udid).lock_owned().await;
        let (hub, body) = (self.clone(), json!({ "udid": udid }));
        let attaching = tokio::spawn(async move {
            hub.ask(reqwest::Method::POST, "/vendor/serve-sim/grid/api/start", Some(body), Duration::from_secs(120)).await?;
            *known = true;
            Ok(())
        });
        attaching.await?
    }

    /// For a simulator that is off. serve-sim would go on sending touches to the one that it knew, so nothing of them would arrive once
    /// it is on again.
    pub async fn forget(&self, udid: &str) -> Result<()> {
        self.let_go(udid, self.simulator(udid).lock_owned().await).await
    }

    /// The same in the background, unless somebody is at it.
    pub fn forget_soon(self: &Arc<Self>, udid: &str) {
        if let Ok(known) = self.simulator(udid).try_lock_owned()
            && *known
        {
            let (hub, udid) = (self.clone(), udid.to_owned());
            tokio::spawn(async move { hub.let_go(&udid, known).await });
        }
    }

    async fn let_go(&self, udid: &str, mut known: tokio::sync::OwnedMutexGuard<bool>) -> Result<()> {
        if !std::mem::take(&mut *known) {
            return Ok(());
        }
        let body = json!({ "udid": udid });
        self.ask(reqwest::Method::POST, "/vendor/serve-sim/grid/api/shutdown", Some(body), Duration::from_secs(30)).await.map(drop)
    }
}

impl Drop for Hub {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}

fn token_in(line: &str) -> Option<String> {
    let (_, rest) = line.split_once("token=")?;
    let token: String = rest.chars().take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_')).collect();
    (token.len() >= 16).then_some(token)
}

/// The hub and what it started for itself. Emulators and simulators have groups of their own, and run on.
async fn end(pid: u32, child: &mut tokio::process::Child) {
    #[cfg(unix)]
    {
        signal(pid, libc::SIGTERM);
        if tokio::time::timeout(Duration::from_secs(5), child.wait()).await.is_err() {
            signal(pid, libc::SIGKILL);
        }
    }
    #[cfg(windows)]
    {
        use kybern_protocol::process::NoWindow as _;
        // Only itself: on Windows an emulator counts as its child.
        let _ = pid;
        let _ = tokio::process::Command::new("taskkill").no_window().args(["/F", "/PID", &pid.to_string()]).output().await;
    }
    let _ = child.kill().await;
}

#[cfg(unix)]
fn signal(group: u32, signal: libc::c_int) {
    if let Some(group) = i32::try_from(group).ok().filter(|group| *group > 1) {
        // SAFETY: a plain system call.
        unsafe { libc::killpg(group, signal) };
    }
}

/// One that a daemon left behind which was killed itself. The number may be another program's by now, so its command line counts.
async fn end_stale(note: &Path, hub: &Path) {
    let Some(pid) = std::fs::read_to_string(note).ok().and_then(|text| text.trim().parse::<u32>().ok()) else { return };
    let _ = std::fs::remove_file(note);
    let processes = tokio::task::spawn_blocking(crate::settle::procs::snapshot).await.ok().flatten().unwrap_or_default();
    let Some(stale) = processes.iter().find(|one| one.pid == pid) else { return };
    let hub = hub.to_string_lossy();
    if !stale.command.as_deref().is_some_and(|command| command.contains(hub.as_ref())) {
        return;
    }
    tracing::info!(target: "kybern::phones", pid, "a device hub was left behind");
    #[cfg(unix)]
    signal(pid, libc::SIGKILL);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_token_is_read_from_the_link() {
        let line = "  ➜  Local:   http://127.0.0.1:4311/?token=rj47bWd4YbuP8IRFQ8sQzqFaz9LGoq4n3kyLOVqv_Jo#x";
        assert_eq!(token_in(line).as_deref(), Some("rj47bWd4YbuP8IRFQ8sQzqFaz9LGoq4n3kyLOVqv_Jo"));
        assert_eq!(token_in("token=short"), None);
    }
}
