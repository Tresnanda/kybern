//! `kybern_phone_*`: on which machine a call runs, and what the phone there needs from where the agent is.
//!
//! ```text
//! agent on this machine ───────────────────────────────> phone here
//!                        ── peer.tool.call ─> its machine > phone there      localhost, files: a port of ours, forwarded
//!   either of them ─> home machine of an Android sandbox ─> phone in the box  localhost, files: through the box's link
//! agent in a sandbox ─> its home machine ─ as above                           localhost, files: through the box's link
//!                     └> the sandbox's own phone, and of other sandboxes only the iPhones
//! ```
//!
//! A phone of another machine is named with it, `Mac Studio/sim:…`, so an agent never says a machine on its own. One of a sandbox is
//! `box:…`.

use std::net::Ipv4Addr;
use std::path::{Path, PathBuf};

use anyhow::{Result, anyhow, bail, ensure};
use futures::future::BoxFuture;
use kybern_protocol::PhoneOpenedNotification;
use kybern_store::SandboxBoxRow;
use serde_json::{Value, json};

use super::*;
use crate::phones::agent::{self, Ask, Caller, Own};
use crate::phones::boxes;
use crate::sandbox::ahead;
use crate::sandbox::box_mode::HomeLine;
use crate::sandbox::calls::ask_home;
use crate::sandbox::phone_host;

/// A machine that is slow to say what it has holds nobody up for longer.
const SAYS: Duration = Duration::from_secs(8);
/// How long a file can be fetched by the phone's machine.
const SERVED: Duration = Duration::from_secs(10 * 60);
const LARGEST_FILE: u64 = 400 * 1024 * 1024;
/// What an agent in a sandbox can call its home machine, whatever that is called.
pub(super) const HOME: &str = "home";
/// Of an agent in a sandbox that has a phone of its own: opening this asks for the others.
const OTHERS: &str = "phones";
/// Kybern says it for such an agent when it lists: it has what it may need, so nobody is asked about the others.
const HAS_ONE: &str = "has_one";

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
                DaemonAnswer::Pending => Err(format!("The user hasn't answered yet whether you may use this phone. {}", agent::CALL_AGAIN)),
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
            // One of a sandbox there is known by that.
            if phone["machine"].is_null() {
                phone["machine"] = name.into();
            }
        }
    }
    for need in list["missing"].as_array_mut().into_iter().flatten() {
        need["machine"] = name.into();
    }
}

impl Orchestrator {
    /// The sandboxes of this machine whose phone the agent of this thread may use, once the person allowed it where they have to: those
    /// it could put another agent into. One that is in a sandbox itself gets what was made for it, and the Macs with iPhones
    /// ([`phone_host`]), which are there for every agent of their project and need no repository for it.
    pub(super) fn phones_in_boxes(&self, thread: &Thread) -> Vec<SandboxBoxRow> {
        let project = self.inner.store.project_get(thread.project_id).ok().flatten();
        let may_enter = project.is_some_and(|project| matches!(self.sandboxes_unusable(&project), Ok(None)));
        let may_spend = self.inner.settings.get().sandboxes.enabled
            && crate::sandbox::project::agents(&self.inner.store, thread.project_id).is_ok_and(|may| may != SandboxAgentsPermission::Off);
        let may_use = |row: &SandboxBoxRow| {
            if phone_host::is(row) { may_spend } else { may_enter && (thread.sandbox.is_none() || ahead::is_phone_of(row, thread.id)) }
        };
        let mut there = boxes::all(&self.inner.store);
        there.retain(|row| row.project_id == thread.project_id && may_use(row));
        there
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
        if name == agent::LIST && arguments[HAS_ONE] == true && thread.sandbox.is_some() && self.phones_unanswered(thread) {
            let more = format!("For a phone outside your sandbox the user has to allow agents to use phones. Open {HOME}/{OTHERS} to ask.");
            return Ok(json!({ "phones": [], "more": more }));
        }
        self.phones_allowed(thread, turn_id, live).await?;
        if name == agent::LIST {
            return self.phone_list(thread, turn_id, live, arguments).await;
        }
        let own_name = self.remote_hub().map(|hub| hub.self_name()).unwrap_or_default();
        let is_ours = |machine: &str| machine.eq_ignore_ascii_case(&own_name) || machine == HOME && thread.sandbox.is_some();
        let named = arguments["phone"].as_str().map(str::to_owned);
        // A machine, or a phone of a sandbox here.
        let away = match named.as_deref().map(placed) {
            Some((machine, phone)) => {
                arguments["phone"] = phone.into();
                let machine = machine.filter(|machine| !is_ours(machine));
                machine.or_else(|| boxes::id_in(phone).map(|_| phone)).map(str::to_owned)
            }
            // The one it opened last, wherever that is.
            None => self.inner.phones.away(thread.id),
        };
        if let (agent::OPEN, Some(phone), None) = (name, arguments["phone"].as_str(), &away) {
            if phone == OTHERS && thread.sandbox.is_some() {
                return self.phone_list(thread, turn_id, live, json!({})).await;
            }
            if phone_sandboxes::is_new(phone) {
                return self.open_new_phone(thread, turn_id, live, phone).await;
            }
        }
        let box_id = arguments["phone"].as_str().and_then(boxes::id_in);
        let in_box = box_id.is_some();
        ensure!(
            !in_box || thread.sandbox.is_none() || self.phones_in_boxes(thread).iter().any(|row| Some(row.id) == box_id),
            "An agent in a sandbox can't use the phone of another sandbox."
        );
        let opens = arguments["phone"].as_str().filter(|_| name == agent::OPEN && thread.inbound.is_none()).map(str::to_owned);
        if let Some(phone) = opens.as_deref().filter(|_| !in_box) {
            self.show_phone(thread, away.as_deref(), phone);
        }
        self.inner.phones.went_to(thread.id, away.clone());
        let box_id = away.as_deref().and_then(boxes::id_in);
        let (phone, machine) = if box_id.is_some() { (away, None) } else { (None, away) };
        let done = match (box_id, &machine) {
            (Some(box_id), _) => self.phone_in_box(thread, turn_id, live, name, (box_id, phone.as_deref()), arguments).await?,
            (None, None) => self.phone_here(thread, turn_id, live, name, arguments).await?,
            (None, Some(machine)) => {
                ensure!(thread.inbound.is_none(), "This phone is on a third machine.");
                self.phone_there(thread, machine, name, arguments).await?
            }
        };
        // The person may have been asked for it first, and it may have been asleep.
        if let Some(phone) = opens.as_deref().filter(|_| in_box) {
            self.show_phone(thread, machine.as_deref(), phone);
        }
        Ok(done)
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
        let in_boxes = async {
            let (rows, daemon) = (self.phones_in_boxes(thread), self.inner.phones.daemon().ok());
            let Some(state) = daemon.filter(|_| !rows.is_empty()) else { return Vec::new() };
            futures::future::join_all(rows.iter().map(|row| boxes::for_agent(&state, row))).await.into_iter().flatten().collect::<Vec<_>>()
        };
        let here = async {
            if !self.inner.phones.agents_may() {
                return None;
            }
            let (list, in_boxes) = tokio::join!(self.phone_here(thread, turn_id, live, agent::LIST, arguments), in_boxes);
            let mut list = list.ok()?;
            list["phones"].as_array_mut()?.extend(in_boxes);
            if thread.sandbox.is_some() {
                // The sandbox has one of its own, perhaps, and tells them apart by this.
                let name = self.remote_hub().map(|hub| hub.self_name()).unwrap_or_else(|| HOME.into());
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
            if thread.sandbox.is_some() {
                let of_box = |phone: &Value| phone["id"].as_str().and_then(boxes::id_in).is_some();
                list["phones"].as_array_mut()?.retain(|phone| !of_box(phone));
            }
            place(&mut list, &called(target), &target.name);
            Some(list)
        });
        let (here, there) = tokio::join!(here, futures::future::join_all(there));
        let silent: Vec<&str> =
            machines.iter().zip(&there).filter(|(_, list)| list.is_none()).map(|(target, _)| target.name.as_str()).collect();
        let lists = here.into_iter().chain(there.into_iter().flatten());
        let (mut phones, mut missing) = (Vec::new(), Vec::new());
        for mut list in lists {
            phones.append(list["phones"].as_array_mut().unwrap_or(&mut Vec::new()));
            missing.append(list["missing"].as_array_mut().unwrap_or(&mut Vec::new()));
        }
        let mut told = json!({ "phones": phones });
        let add = self.phones_to_add(thread, if thread.sandbox.is_some() { HOME } else { "" });
        if !add.is_empty() {
            told["can_add"] = add.into();
            told["adding"] = "Opening one of can_add asks the user, because it costs money, and takes a minute or more.".into();
        } else if phones_of(&told) == 0 {
            told["note"] = "There is no phone to use. Simulators need Xcode on a Mac, emulators Android Studio.".into();
        }
        if !missing.is_empty() {
            told["missing"] = missing.into();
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
        let fetched = if name == agent::USE { self.fetch_own(thread, &mut arguments).await? } else { Vec::new() };
        let consent = PhoneConsent { orchestrator: self, thread_id: thread.id, turn_id, live: live.clone() };
        let caller = Caller {
            thread: thread.id,
            provider: agent_of(thread, &arguments),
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
        keep_for_a_while(fetched);
        done
    }

    /// What another machine sends along with its agent's commands is at that machine, and comes here.
    async fn fetch_own(&self, thread: &Thread, arguments: &mut Value) -> Result<Vec<PathGuard>> {
        let Some(from) = thread.inbound.as_ref() else { return Ok(Vec::new()) };
        let mut own: Own = serde_json::from_value(arguments[agent::OWN].take()).unwrap_or_default();
        let hub = self.remote_hub().context("this machine is in no network")?;
        let commands = agent::commands_of(arguments)?;
        for port in crate::phones::commands::ports(&commands) {
            let theirs = own.ports.get(&port).copied().unwrap_or(port);
            let ours = hub
                .forward_port(&from.machine_id, theirs)
                .await
                .map_err(|why| anyhow!("Your port {port} can't be reached from the phone: {why}"))?;
            own.ports.insert(port, ours);
        }
        let mut fetched = Vec::new();
        for file in &mut own.files {
            let got = fetch_file(hub, &from.machine_id, file, &self.inner.paths.root).await?;
            *file = got.0.to_string_lossy().into_owned();
            fetched.push(got);
        }
        ensure!(own.files.len() == agent::files_of(&commands).len(), "A file to install didn't come along.");
        arguments[agent::OWN] = serde_json::to_value(own)?;
        Ok(fetched)
    }

    /// Run a tool for the phone of a sandbox of this machine, in there.
    pub(super) async fn phone_in_box(
        &self,
        thread: &Thread,
        turn_id: TurnId,
        live: &Arc<LiveSession>,
        name: &str,
        (box_id, phone): (Uuid, Option<&str>),
        mut arguments: Value,
    ) -> Result<Value> {
        ensure!(self.inner.phones.agents_may(), "{}", agent::TURNED_OFF);
        let state = self.inner.phones.daemon()?;
        let row = self.phones_in_boxes(thread).into_iter().find(|row| row.id == box_id);
        let row = row.with_context(|| format!("There is no phone \"box:{box_id}\" for this chat. kybern_phone_list has the ids."))?;
        let (guest, guests) = ((thread.id, box_id), &state.phone_boxes);
        let until = tokio::time::Instant::now() + agent::WAITS;
        // A Mac that stopped meanwhile costs as much as a new one.
        if !guests.stays(guest) || name == agent::OPEN && phone_host::is_off(&row) {
            ensure!(name == agent::OPEN, "Open this phone first, with kybern_phone_open.");
            self.may_have_phone_of(thread, turn_id, live, &row).await?;
            guests.welcome(guest);
        }
        boxes::is_used(&state, guest, &row);
        let (provider, is_mac) = (agent_of(thread, &arguments), phone_host::is(&row));
        let phone = phone.filter(|_| is_mac).and_then(boxes::own_in).map(str::to_owned);
        // The one it shows, where the agent opened it before it was known which ones there are.
        let called = || phone.clone().or_else(|| phone_host::own_id(&state.store.sandbox_box(box_id).ok()??, "")).filter(|_| is_mac);
        if name == agent::OPEN {
            let opened = async {
                let link = match state.sandboxes.open_link(box_id) {
                    Some(link) => link,
                    None => {
                        self.sandbox_may_spend_or("wake the sandbox of this phone", "Use another phone, or ask the user")?;
                        let link = if is_mac {
                            phone_host::link_for_agent(&state, box_id, phone.as_deref()).await?
                        } else {
                            state.sandboxes.wake_box(box_id).await
                        };
                        let Some(link) = link else { return Ok(agent::still_starting()) };
                        link
                    }
                };
                let asked = boxes::Asked { thread: thread.id, provider, name: name.into(), phone: called(), arguments: json!({}) };
                boxes::ask_guest(&link, &asked).await
            };
            return tokio::time::timeout_at(until, opened).await.unwrap_or_else(|_| Ok(agent::still_starting()));
        }
        let link = state.sandboxes.open_link(box_id).context("The sandbox of this phone is asleep. kybern_phone_open wakes it.")?;
        let mut asked = json!({});
        if name == agent::USE {
            let fetched = self.fetch_own(thread, &mut arguments).await?;
            let mut own: Own = serde_json::from_value(arguments[agent::OWN].take()).unwrap_or_default();
            let commands = agent::commands_of(&arguments)?;
            for port in crate::phones::commands::ports(&commands) {
                let here = own.ports.get(&port).copied().unwrap_or(port);
                own.ports.insert(port, boxes::way(&state, &link, guest, here).await?);
            }
            if own.files.is_empty() {
                own.files = files_at(thread, &commands);
            }
            for file in &mut own.files {
                installable(Path::new(file)).await?;
                *file = boxes::bring(&state, box_id, &link, Path::new(file)).await?;
            }
            drop(fetched);
            asked = json!({ "commands": arguments["commands"], agent::OWN: own });
        }
        let turns_off = name == agent::CLOSE && arguments["turn_off"] == true;
        if turns_off && is_mac {
            asked["turn_off"] = true.into();
        }
        let asked = boxes::Asked { thread: thread.id, provider, name: name.into(), phone: called(), arguments: asked };
        let done = boxes::ask_guest(&link, &asked).await;
        boxes::is_used(&state, guest, &row);
        if name == agent::CLOSE {
            guests.leaves(guest);
            self.inner.phones.went_to(thread.id, None);
            let mut done = done?;
            if is_mac {
                if turns_off && let Err(error) = phone_host::rest(&state, box_id).await {
                    tracing::info!(target: "kybern::phones", %box_id, error = error.message, "could not tell whether a Mac can stop");
                }
                return Ok(done);
            }
            if turns_off {
                done["note"] = "This phone is on for as long as its sandbox is, which goes to sleep by itself.".into();
            }
            return Ok(done);
        }
        done
    }

    /// The phone runs in a sandbox, so agents may use it where they may use sandboxes. Otherwise, and in the mode that asks before
    /// everything, this chat asks once.
    async fn may_have_phone_of(&self, thread: &Thread, turn_id: TurnId, live: &Arc<LiveSession>, row: &SandboxBoxRow) -> Result<()> {
        // The person said yes to this very one, for this chat. To a Mac they said yes for one start.
        if ahead::is_phone_of(row, thread.id) && !phone_host::is_off(row) {
            return Ok(());
        }
        let may = crate::sandbox::project::agents(&self.inner.store, thread.project_id)?;
        if may == SandboxAgentsPermission::Allowed && thread.permission_mode != PermissionMode::Supervised {
            return Ok(());
        }
        self.ask_for_phones_in_sandboxes(thread, turn_id, live, row).await
    }

    /// Run a tool for a phone of another machine, there.
    async fn phone_there(&self, thread: &Thread, machine: &str, name: &str, mut arguments: Value) -> Result<Value> {
        if name == agent::USE {
            let mut own: Own = serde_json::from_value(arguments[agent::OWN].take()).unwrap_or_default();
            if own.files.is_empty() {
                own.files = files_at(thread, &agent::commands_of(&arguments)?);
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
            // Without a phone of its own the agent needs one of the others, for which the person may have to answer first.
            let has_one = phones.can_have_some();
            let patience = if has_one { SAYS * 2 } else { crate::computer::CONSENT_WAIT + SAYS * 2 };
            let (own, others) = tokio::join!(
                self.phone_here(thread, turn_id, live, name, arguments),
                tokio::time::timeout(patience, ask(name, json!({ HAS_ONE: has_one })))
            );
            let others = match others {
                Ok(Err(why)) if !has_one => return Err(why),
                others => others,
            };
            let mut told = own.unwrap_or_else(|_| json!({ "phones": [] }));
            for phone in told["phones"].as_array_mut().into_iter().flatten() {
                phone["machine"] = "your sandbox".into();
            }
            if let Ok(Ok(mut others)) = others {
                let theirs = others["phones"].as_array_mut().map(std::mem::take).unwrap_or_default();
                told["phones"].as_array_mut().context("a list")?.extend(theirs);
                for more in ["can_add", "adding", "missing", "more", "no_answer"] {
                    if !others[more].is_null() {
                        told[more] = others[more].take();
                    }
                }
            }
            if phones_of(&told) > 0 || !told["can_add"].is_null() {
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

/// Who calls, also where another machine sent the call.
fn agent_of(thread: &Thread, arguments: &Value) -> ProviderKind {
    let said = thread.inbound.as_ref().and_then(|_| arguments["_agent"].as_str()?.parse().ok());
    said.unwrap_or(thread.provider.kind)
}

/// The files to install, where the agent of this thread means them.
fn files_at(thread: &Thread, commands: &[crate::phones::commands::Command]) -> Vec<String> {
    let named = agent::files_of(commands).into_iter();
    named.map(|file| Path::new(&thread.cwd).join(file).to_string_lossy().into_owned()).collect()
}

fn phones_of(list: &Value) -> usize {
    list["phones"].as_array().map_or(0, Vec::len)
}

/// A file that is gone with this.
pub(crate) struct PathGuard(PathBuf);

impl PathGuard {
    pub fn path(&self) -> &Path {
        &self.0
    }
}

/// Commands may still run when their call ends, and need their files.
pub(crate) fn keep_for_a_while(files: Vec<PathGuard>) {
    if !files.is_empty() {
        tokio::spawn(async move {
            tokio::time::sleep(SERVED).await;
            drop(files);
        });
    }
}

impl Drop for PathGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn keep_file(root: &Path, named: &str, bytes: &[u8]) -> Result<PathGuard> {
    let at = file_named(root, named)?;
    std::fs::write(&at.0, bytes)?;
    Ok(at)
}

/// A place for a file that came from elsewhere. Only the end of a name that another side chose is used.
pub(crate) fn file_named(root: &Path, named: &str) -> Result<PathGuard> {
    let name: String = named
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or_default()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
        .collect();
    let folder = crate::phones::hub::folder(root)?.join("files");
    std::fs::create_dir_all(&folder)?;
    Ok(PathGuard(folder.join(format!("{}-{name}", Uuid::new_v4()))))
}

/// A file that is small enough to go to another machine.
async fn installable(path: &Path) -> Result<()> {
    let about = tokio::fs::metadata(path).await.with_context(|| format!("There is no file {}.", path.display()))?;
    ensure!(about.is_file(), "{} is a folder. Pack it first: tar -czf app.tar.gz <folder>.", path.display());
    ensure!(about.len() <= LARGEST_FILE, "{} is larger than 400 MB.", path.display());
    Ok(())
}

/// Offer one file on loopback, under an address that nobody can guess, until it is old.
async fn serve_file(path: &Path) -> Result<String> {
    use axum::routing::get;
    installable(path).await?;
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
