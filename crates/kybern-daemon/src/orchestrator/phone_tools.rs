//! `kybern_phone_*`: on which machine a call runs, and what the phone there needs from where the agent is.
//!
//! ```text
//! agent on this machine ───────────────────────────────> phone here
//!                        ── peer.tool.call ─> its machine > phone there      localhost, files: a port of ours, forwarded
//! agent in a sandbox ─> its home machine ─ as above                           localhost, files: through the box's link
//!                     └> the sandbox's own phone
//! ```
//!
//! A phone of another machine is named with it, `Mac Studio/sim:…`, so an agent never says a machine on its own.

use std::net::Ipv4Addr;
use std::path::{Path, PathBuf};

use anyhow::{Result, anyhow, bail, ensure};
use futures::future::BoxFuture;
use kybern_protocol::{PhoneOpenedNotification, features};
use serde_json::{Value, json};

use super::*;
use crate::phones::agent::{self, Ask, Caller, Own};
use crate::sandbox::box_mode::HomeLine;
use crate::sandbox::calls::ask_home;

/// A machine that is slow to say what it has holds nobody up for longer.
const SAYS: Duration = Duration::from_secs(8);
/// How long a file can be fetched by the phone's machine.
const SERVED: Duration = Duration::from_secs(10 * 60);
const LARGEST_FILE: u64 = 400 * 1024 * 1024;

/// The card that asks the person for a phone.
struct PhoneConsent<'a> {
    orchestrator: &'a Orchestrator,
    thread_id: ThreadId,
    turn_id: TurnId,
    live: Arc<LiveSession>,
}

impl Ask for PhoneConsent<'_> {
    fn may_use<'a>(&'a self, phone: &'a str, name: &'a str, real: bool) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            let summary = if real {
                format!("Let this chat use {name}, a phone with a person’s own data")
            } else {
                format!("Let this chat use {name}")
            };
            let input = json!({ "phone": name, "real": real });
            let (key, tool) = (format!("phone:{phone}"), agent::APPROVAL_TOOL);
            let asked =
                self.orchestrator.ask_daemon_approval(self.thread_id, self.turn_id, &self.live, key, tool, input, summary, None).await;
            match asked.map_err(|error| error.to_string())?.1 {
                DaemonAnswer::Decided(ApprovalDecision::Deny { reason }) => {
                    Err(format!("The user doesn't want you to use this phone. {}", reason.unwrap_or_default()))
                }
                DaemonAnswer::Decided(_) => Ok(()),
                DaemonAnswer::TurnEnded => Err("The turn ended.".into()),
                DaemonAnswer::Pending => {
                    Err("The user hasn't answered yet whether you may use this phone. Call again to go on waiting.".into())
                }
            }
        })
    }
}

/// `Mac Studio/sim:…`, in its two parts.
fn placed(phone: &str) -> (Option<&str>, &str) {
    match phone.split_once('/') {
        Some((machine, phone)) if !machine.is_empty() && !machine.contains(':') => (Some(machine), phone),
        _ => (None, phone),
    }
}

/// `called`: what an id says for the machine, which has this name.
fn place(list: &mut Value, called: &str, name: &str) {
    for phone in list["phones"].as_array_mut().into_iter().flatten() {
        if let Some(id) = phone["id"].as_str() {
            phone["id"] = format!("{called}/{id}").into();
            phone["machine"] = name.into();
        }
    }
}

impl Orchestrator {
    /// The machines whose phones agents of others may use, as their presence says.
    fn phone_machines(&self, thread: &Thread) -> Vec<remote_delegation::RemoteTarget> {
        if fork_machine::second_hop(thread) || thread.inbound.is_some() {
            return Vec::new();
        }
        let has = |target: &remote_delegation::RemoteTarget| {
            target.online
                && !target.paused
                && target.features.as_ref().is_some_and(|list| list.iter().any(|one| one == features::PHONES_AGENTS_V1))
        };
        self.remote_hub().map(|hub| hub.targets().into_iter().filter(has).collect()).unwrap_or_default()
    }

    /// Whether a new session of this thread gets the phone tools: agents may use phones, and there is a machine that can have some.
    pub(crate) fn phone_tools_offered(&self, thread: &Thread) -> bool {
        self.inner.phones.offers_agents() || !self.phone_machines(thread).is_empty()
    }

    /// Run one of the tools for an agent of this machine, one that another machine sent, or one in a sandbox that asked home.
    pub(super) async fn phone_call(
        &self,
        thread: &Thread,
        turn_id: TurnId,
        live: &Arc<LiveSession>,
        name: &str,
        mut arguments: Value,
    ) -> Result<Value> {
        if name == agent::LIST {
            return self.phone_list(thread, turn_id, live, arguments).await;
        }
        let own_name = self.remote_hub().map(|hub| hub.self_name()).unwrap_or_default();
        let is_ours = |machine: &str| machine.eq_ignore_ascii_case(&own_name);
        let named = arguments["phone"].as_str().map(str::to_owned);
        let machine = match named.as_deref().map(placed) {
            Some((machine, phone)) => {
                arguments["phone"] = phone.into();
                machine.filter(|machine| !is_ours(machine)).map(str::to_owned)
            }
            // The one it opened last, wherever that is.
            None => self.inner.phones.away(thread.id),
        };
        if let (agent::OPEN, Some(phone), None) = (name, arguments["phone"].as_str(), &thread.inbound) {
            self.show_phone(thread, machine.as_deref(), phone);
        }
        let Some(machine) = machine else {
            self.inner.phones.went_to(thread.id, None);
            return self.phone_here(thread, turn_id, live, name, arguments).await;
        };
        ensure!(thread.inbound.is_none(), "This phone is on a third machine.");
        self.inner.phones.went_to(thread.id, Some(machine.clone()));
        self.phone_there(thread, &machine, name, arguments).await
    }

    /// The person can watch the phone that an agent opens, beside the chat. One that they have to allow first isn't shown yet.
    fn show_phone(&self, thread: &Thread, machine: Option<&str>, phone: &str) {
        if phone.starts_with("adb:") {
            return;
        }
        let id = |name: &str| {
            let targets = self.remote_hub()?.targets();
            targets.into_iter().find(|target| target.id == name || target.name.eq_ignore_ascii_case(name)).map(|target| target.id)
        };
        let machine_id = match machine.map(id) {
            Some(None) => return,
            machine => machine.flatten(),
        };
        self.inner.phones.tell_opened(PhoneOpenedNotification { thread_id: thread.id, machine_id, phone: phone.to_owned() });
    }

    async fn phone_list(&self, thread: &Thread, turn_id: TurnId, live: &Arc<LiveSession>, arguments: Value) -> Result<Value> {
        let here = async {
            if !self.inner.phones.agents_may() {
                return None;
            }
            let mut list = self.phone_here(thread, turn_id, live, agent::LIST, arguments).await.ok()?;
            if thread.sandbox.is_some() {
                // The sandbox has one of its own, perhaps, and tells them apart by this.
                let name = self.remote_hub().map(|hub| hub.self_name()).unwrap_or_else(|| "home".into());
                place(&mut list, &name, &name);
            }
            Some(list)
        };
        let machines = self.phone_machines(thread);
        let own = self.remote_hub().map(|hub| hub.self_name()).unwrap_or_default();
        // By its name, unless another one has it too.
        let called = |target: &remote_delegation::RemoteTarget| {
            let same = machines.iter().filter(|one| one.name.eq_ignore_ascii_case(&target.name)).count();
            let clear = same == 1 && !target.name.eq_ignore_ascii_case(&own) && !target.name.contains(['/', ':']);
            if clear { target.name.clone() } else { target.id.clone() }
        };
        let there = machines.iter().map(|target| async move {
            let asked = self.phone_there(thread, &target.id, agent::LIST, json!({}));
            let mut list = tokio::time::timeout(SAYS, asked).await.ok()?.ok()?;
            place(&mut list, &called(target), &target.name);
            Some(list)
        });
        let (here, there) = tokio::join!(here, futures::future::join_all(there));
        let silent: Vec<&str> =
            machines.iter().zip(&there).filter(|(_, list)| list.is_none()).map(|(target, _)| target.name.as_str()).collect();
        let lists = here.into_iter().chain(there.into_iter().flatten());
        let phones: Vec<Value> = lists.flat_map(|mut list| list["phones"].as_array_mut().map(std::mem::take).unwrap_or_default()).collect();
        let mut told = json!({ "phones": phones });
        if phones_of(&told) == 0 {
            told["note"] = "There is no phone to use. Simulators need Xcode on a Mac, emulators Android Studio.".into();
        }
        if !silent.is_empty() {
            told["no_answer"] = json!(silent);
        }
        Ok(told)
    }

    /// Run a tool for a phone of this machine.
    async fn phone_here(
        &self,
        thread: &Thread,
        turn_id: TurnId,
        live: &Arc<LiveSession>,
        name: &str,
        mut arguments: Value,
    ) -> Result<Value> {
        let inbound = thread.inbound.as_ref();
        // What another machine sends along is at that machine.
        let mut fetched = Vec::new();
        if let Some(from) = inbound
            && name == agent::USE
        {
            let mut own: Own = serde_json::from_value(arguments[agent::OWN].take()).unwrap_or_default();
            let hub = self.remote_hub().context("this machine is in no network")?;
            let commands = agent::commands_of(&arguments)?;
            for port in crate::phones::commands::ports(&commands) {
                let theirs = own.ports.get(&port).copied().unwrap_or(port);
                let ours = hub
                    .forward_port(&from.machine_id, theirs)
                    .await
                    .map_err(|why| anyhow!("Your port {port} can't be reached from the phone: {why}"))?;
                own.ports.insert(port, ours);
            }
            for file in &mut own.files {
                let got = fetch_file(hub, &from.machine_id, file, &self.inner.paths.root).await?;
                *file = got.0.to_string_lossy().into_owned();
                fetched.push(got);
            }
            ensure!(own.files.len() == agent::files_of(&commands).len(), "A file to install didn't come along.");
            arguments[agent::OWN] = serde_json::to_value(own)?;
        }
        let consent = PhoneConsent { orchestrator: self, thread_id: thread.id, turn_id, live: live.clone() };
        let caller = Caller {
            thread: thread.id,
            provider: inbound
                .and_then(|_| arguments["_agent"].as_str().and_then(|agent| agent.parse().ok()))
                .unwrap_or(thread.provider.kind),
            part: None,
            elsewhere: inbound.is_some() || thread.sandbox.is_some(),
            by_clock: inbound.is_some(),
            supervised: thread.permission_mode == PermissionMode::Supervised,
            folder: PathBuf::from(&thread.cwd),
            ask: &consent,
        };
        if let Some(arguments) = arguments.as_object_mut() {
            arguments.remove("_agent");
        }
        let done = self.inner.phones.call(&caller, name, arguments).await;
        // The commands may still run when the call ends, and need their files.
        if !fetched.is_empty() {
            tokio::spawn(async move {
                tokio::time::sleep(SERVED).await;
                drop(fetched);
            });
        }
        done
    }

    /// Run a tool for a phone of another machine, there.
    async fn phone_there(&self, thread: &Thread, machine: &str, name: &str, mut arguments: Value) -> Result<Value> {
        if name == agent::USE {
            let mut own: Own = serde_json::from_value(arguments[agent::OWN].take()).unwrap_or_default();
            if own.files.is_empty() {
                let named = agent::files_of(&agent::commands_of(&arguments)?);
                own.files = named.into_iter().map(|file| Path::new(&thread.cwd).join(file).to_string_lossy().into_owned()).collect();
            }
            for file in &mut own.files {
                *file = serve_file(Path::new(file)).await?;
            }
            arguments[agent::OWN] = serde_json::to_value(own)?;
        }
        arguments["_agent"] = thread.provider.kind.as_str().into();
        arguments[crate::network::forward::MACHINE_ARG] = machine.into();
        match self.forward_native_tool(thread, name, arguments, Uuid::now_v7()).await? {
            inbound::Forwarded::Done(mut done) => {
                if let Some(done) = done.as_object_mut() {
                    done.remove("ran_on");
                }
                Ok(done)
            }
            inbound::Forwarded::Local(_) => bail!("{machine} is this machine. Leave it out of the phone's id."),
        }
    }

    /// In a box: its own phone is here, every other one at home and beyond.
    pub(super) async fn phone_from_box(
        &self,
        home: &HomeLine,
        thread: &Thread,
        turn_id: TurnId,
        live: &Arc<LiveSession>,
        name: &str,
        arguments: Value,
    ) -> Result<Value> {
        let phones = &self.inner.phones;
        let ask = |name: &str, arguments: Value| {
            let call = sandbox_tools::ToolCall { turn_id, name: name.to_owned(), arguments, commit: None, commits: Default::default() };
            async move { ask_home(home, thread.id, BoxRequestKind::Tool, call).await.map_err(|why| anyhow!(why)) }
        };
        if name == agent::LIST {
            let (own, others) = tokio::join!(
                self.phone_here(thread, turn_id, live, name, arguments.clone()),
                tokio::time::timeout(SAYS * 2, ask(name, arguments))
            );
            let mut told = own.unwrap_or_else(|_| json!({ "phones": [] }));
            for phone in told["phones"].as_array_mut().into_iter().flatten() {
                phone["machine"] = "your sandbox".into();
            }
            if let Ok(Ok(mut others)) = others {
                let theirs = others["phones"].as_array_mut().map(std::mem::take).unwrap_or_default();
                told["phones"].as_array_mut().context("a list")?.extend(theirs);
            }
            if phones_of(&told) > 0 {
                told.as_object_mut().context("a list")?.remove("note");
            }
            return Ok(told);
        }
        let away = match arguments["phone"].as_str() {
            Some(phone) => placed(phone).0.is_some(),
            None => phones.away(thread.id).is_some(),
        };
        phones.went_to(thread.id, away.then(|| "home".into()));
        if away { ask(name, arguments).await } else { self.phone_here(thread, turn_id, live, name, arguments).await }
    }

    /// A phone outside a box reaches what is in it through this machine.
    pub(super) async fn phone_needs_of_box(
        &self,
        state: &crate::state::AppState,
        box_id: Uuid,
        thread: &Thread,
        arguments: &mut Value,
    ) -> Result<Vec<PathGuard>> {
        let commands = agent::commands_of(arguments)?;
        let mut own = Own::default();
        for port in crate::phones::commands::ports(&commands) {
            own.ports.insert(port, crate::phones::boxes::relay(state, box_id, thread.id, port).await?);
        }
        let mut kept = Vec::new();
        for file in agent::files_of(&commands) {
            let got = crate::sandbox::http::fetch_file(state, thread.id, &file, LARGEST_FILE)
                .await
                .with_context(|| format!("{file} can't be read"))?;
            let kept_at = keep_file(&self.inner.paths.root, &file, &got)?;
            own.files.push(kept_at.0.to_string_lossy().into_owned());
            kept.push(kept_at);
        }
        arguments[agent::OWN] = serde_json::to_value(own)?;
        Ok(kept)
    }
}

fn phones_of(list: &Value) -> usize {
    list["phones"].as_array().map_or(0, Vec::len)
}

/// A file that is gone with this.
pub(crate) struct PathGuard(PathBuf);

impl Drop for PathGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// Only the end of a name that another side chose is used.
fn keep_file(root: &Path, named: &str, bytes: &[u8]) -> Result<PathGuard> {
    let name: String = named
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or_default()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
        .collect();
    let folder = crate::phones::hub::folder(root)?.join("files");
    std::fs::create_dir_all(&folder)?;
    let at = PathGuard(folder.join(format!("{}-{name}", Uuid::new_v4())));
    std::fs::write(&at.0, bytes)?;
    Ok(at)
}

/// Offer one file on loopback, under an address that nobody can guess, until it is old.
async fn serve_file(path: &Path) -> Result<String> {
    use axum::routing::get;
    let about = tokio::fs::metadata(path).await.with_context(|| format!("There is no file {}.", path.display()))?;
    ensure!(about.is_file(), "{} is a folder. Pack it first: tar -czf app.tar.gz <folder>.", path.display());
    ensure!(about.len() <= LARGEST_FILE, "{} is larger than 400 MB.", path.display());
    let name = path.file_name().unwrap_or_default().to_string_lossy().into_owned();
    let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
    let (port, key, path) = (listener.local_addr()?.port(), Uuid::new_v4().simple().to_string(), path.to_path_buf());
    let file = get(move || {
        let path = path.clone();
        async move { tokio::fs::read(path).await.map_err(|_| axum::http::StatusCode::NOT_FOUND) }
    });
    let app = axum::Router::new().route(&format!("/{key}"), file);
    tokio::spawn(async move {
        let _ = tokio::time::timeout(SERVED, async { axum::serve(listener, app).await }).await;
    });
    Ok(format!("{port}/{key}/{name}"))
}

/// Get a file that [`serve_file`] offers on another machine.
async fn fetch_file(hub: &Arc<dyn remote_delegation::RemoteHub>, machine: &str, offered: &str, root: &Path) -> Result<PathGuard> {
    let mut parts = offered.splitn(3, '/');
    let (Some(port), Some(key), Some(name)) = (parts.next().and_then(|port| port.parse().ok()), parts.next(), parts.next()) else {
        bail!("a file that can't be fetched");
    };
    ensure!(key.chars().all(|c| c.is_ascii_hexdigit()), "a file that can't be fetched");
    let port = hub.forward_port(machine, port).await.map_err(|why| anyhow!("{name} can't be fetched: {why}"))?;
    let client = reqwest::Client::builder().no_proxy().timeout(SERVED).build()?;
    let mut answer = client.get(format!("http://127.0.0.1:{port}/{key}")).send().await?.error_for_status()?;
    let mut bytes = Vec::new();
    while let Some(chunk) = answer.chunk().await? {
        ensure!((bytes.len() + chunk.len()) as u64 <= LARGEST_FILE, "{name} is larger than 400 MB.");
        bytes.extend_from_slice(&chunk);
    }
    keep_file(root, name, &bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_phone_says_which_machine_it_is_on() {
        assert_eq!(placed("Mac Studio/sim:A-1"), (Some("Mac Studio"), "sim:A-1"));
        assert_eq!(placed("avd:Pixel_6"), (None, "avd:Pixel_6"));
        assert_eq!(placed("adb:10.0.0.2:5555/x"), (None, "adb:10.0.0.2:5555/x"), "a phone's own id");
        let mut list = json!({ "phones": [{ "id": "sim:A" }] });
        place(&mut list, "Mac Studio", "Mac Studio");
        assert_eq!(list["phones"][0]["id"], "Mac Studio/sim:A");
    }

    #[test]
    fn a_file_keeps_only_the_end_of_its_name() {
        let dir = crate::network::testutil::TempDir::new("phone-files");
        let at = keep_file(dir.path(), "../../etc/app release.apk", b"x").unwrap();
        assert!(at.0.starts_with(dir.path().join("phones/files")) && at.0.to_string_lossy().ends_with("-apprelease.apk"), "{:?}", at.0);
        let path = at.0.clone();
        drop(at);
        assert!(!path.exists());
    }
}
