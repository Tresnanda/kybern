//! Phones for agents: four tools, which run Callstack's agent-device on the machine of the phone.
//!
//! An agent opens a phone, then sends it commands ([`commands`]). Before each one it waits for its turn, as it does on a sandbox's
//! screen: one agent at a time, and a person before all of them. What it aims at must still be what it saw.
//!
//! **Long ones run on.** The first command on an iPhone builds a test runner, which takes minutes, and a tool call is over in one.
//! So commands run by themselves, and a call only waits for them: the next one, without commands, goes on waiting.
//!
//! **A phone that somebody holds** is a person's own, with their accounts on it. An agent asks before it uses one, in every
//! permission mode and once a chat. An agent in a sandbox or on another machine doesn't get it at all.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{Context as _, Result, anyhow, bail, ensure};
use futures::future::BoxFuture;
use kybern_drivers::NativeToolDefinition;
use kybern_protocol::{Phone, PhoneNeed, PhoneState, ProviderKind, ThreadId};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::watch;

use super::commands::{self, Command, Kind};
use super::install::Tools;
use super::sdk::{At, Sdk, Seen};
use super::wire::Point;
use super::{Phones, lock};
use crate::screen::control::Agent;
use crate::screen::line;
use crate::screen::turns::Who;

pub const LIST: &str = "kybern_phone_list";
pub const OPEN: &str = "kybern_phone_open";
pub const USE: &str = "kybern_phone_use";
pub const CLOSE: &str = "kybern_phone_close";
/// The card that asks for a phone that somebody holds.
pub const APPROVAL_TOOL: &str = "kybern_phone_use_real";

/// How long a call waits for what it started. Less than the shortest limit that an agent sets on a tool, a minute.
pub const WAITS: Duration = Duration::from_secs(48);
/// An agent whose turn nobody sees end, because it works elsewhere, has let go after this long.
const RESTS: Duration = Duration::from_secs(60);
/// The longest a single command may run. An iPhone's test runner took two minutes on a fast Mac.
const LONGEST: Duration = Duration::from_secs(8 * 60);
/// agent-device's own process ends after this long without an agent. It would stay for as long as a session is open in it.
const AGENT_DEVICE_RESTS: Duration = Duration::from_secs(10 * 60);
const MOST_TEXT: usize = 24 * 1024;
/// A phone that an agent elsewhere started is turned off after this long without it.
const FORGOTTEN: Duration = Duration::from_secs(30 * 60);

/// Kybern's own part of the arguments, which an agent can't write: see [`without_own`].
pub const OWN: &str = "_kybern";

/// How a phone reaches what is at the agent.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Own {
    /// The agent's ports, and where each is on the machine that calls.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub ports: BTreeMap<u16, u16>,
    /// Where the files are that the agent named, in their order, as paths here or addresses on the machine that calls.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub files: Vec<String>,
}

/// Who calls.
pub struct Caller<'a> {
    pub thread: ThreadId,
    pub provider: ProviderKind,
    /// The subagent, where the agent says so.
    pub part: Option<String>,
    /// It is in a sandbox or on another machine.
    pub elsewhere: bool,
    /// It is on another machine, whose turns are not told here.
    pub by_clock: bool,
    /// Nothing happens without the person in this chat.
    pub supervised: bool,
    /// Where its relative paths begin.
    pub folder: PathBuf,
    pub ask: &'a dyn Ask,
}

/// Ask the person for a phone. What comes back is why not.
pub trait Ask: Sync {
    fn may_use<'a>(&'a self, phone: &'a str, name: &'a str, real: bool) -> BoxFuture<'a, Result<(), String>>;
}

/// What one thread's agent has.
struct Using {
    agent: Agent,
    by_clock: bool,
    last: Instant,
    /// The phone that it opened last.
    current: Option<String>,
    /// When it last saw each phone.
    looked: HashMap<String, Instant>,
    /// The phones that it used in this turn.
    used: HashSet<String>,
    allowed: HashSet<String>,
    job: Option<Arc<Job>>,
}

/// Commands on their way.
struct Job {
    told: Mutex<Vec<Said>>,
    done: watch::Sender<bool>,
}

#[derive(Debug)]
enum Said {
    Text(String),
    Picture(Vec<u8>),
}

#[derive(Default)]
pub struct Agents {
    threads: Mutex<HashMap<ThreadId, Using>>,
}

impl Agents {
    pub fn any_recently(&self, within: Duration) -> bool {
        lock(&self.threads).values().any(|using| using.is_busy() || using.last.elapsed() < within)
    }

    /// One from elsewhere has a phone here. The turns of those aren't told, so this is by the clock too.
    pub fn has_guest(&self) -> bool {
        let has = |using: &Using| using.by_clock && (using.is_busy() || using.current.is_some() && using.last.elapsed() < RESTS);
        lock(&self.threads).values().any(has)
    }

    /// The agents that use this phone now.
    pub fn using(&self, phone: &str) -> Vec<Agent> {
        lock(&self.threads).values().filter(|using| using.used.contains(phone)).map(|using| using.agent.clone()).collect()
    }
}

impl Using {
    fn is_busy(&self) -> bool {
        self.job.as_ref().is_some_and(|job| !*job.done.borrow())
    }
}

pub fn is_tool(name: &str) -> bool {
    name.starts_with("kybern_phone_")
}

pub fn definitions() -> Vec<NativeToolDefinition> {
    let tool = |name: &str, description: &str, properties: Value, required: &[&str]| NativeToolDefinition {
        name: name.into(),
        description: description.into(),
        input_schema: json!({ "type": "object", "additionalProperties": false, "properties": properties, "required": required }),
    };
    vec![
        tool(
            LIST,
            "List the user's iPhone simulators, Android emulators, Android sandboxes and phones, on every machine, and which are on. Also what can be added, and what a machine lacks for a phone.",
            json!({}),
            &[],
        ),
        tool(
            OPEN,
            "Get a phone ready for testing and turn it on if it is off. The user can watch it beside the chat. Returns how to use it.",
            json!({ "phone": { "type": "string", "description": "An id from kybern_phone_list, also one that can be added." } }),
            &["phone"],
        ),
        tool(
            USE,
            "Run agent-device commands on the phone you opened, one after the other until one fails, e.g. [\"open com.acme.shop\", \"press @e4 --settle\", \"screenshot\"]. Your localhost dev servers work on the phone. Without commands it waits for those still running.",
            json!({
                "phone": { "type": ["string", "null"], "description": "Only if you opened several." },
                "commands": { "type": ["array", "null"], "items": { "type": "string" }, "maxItems": commands::MOST },
            }),
            &[],
        ),
        tool(
            CLOSE,
            "Let go of a phone when you are done testing, so that others can use it.",
            json!({ "phone": { "type": ["string", "null"] }, "turn_off": { "type": ["boolean", "null"], "description": "Also turn it off." } }),
            &[],
        ),
    ]
}

#[derive(Debug, Default, Deserialize)]
struct Arguments {
    phone: Option<String>,
    commands: Option<Vec<String>>,
    turn_off: Option<bool>,
    #[serde(default, rename = "_kybern")]
    own: Own,
}

/// The arguments of an agent without what only Kybern may say.
pub fn without_own(arguments: &mut Value) {
    if let Some(arguments) = arguments.as_object_mut() {
        arguments.remove(OWN);
    }
}

/// The commands of a call, to see what it needs from the agent's machine before it goes anywhere.
pub fn commands_of(arguments: &Value) -> Result<Vec<Command>> {
    let list = arguments["commands"].as_array().map(Vec::as_slice).unwrap_or_default();
    ensure!(list.len() <= commands::MOST, "At most {} commands at once.", commands::MOST);
    list.iter().map(|one| commands::read(one.as_str().unwrap_or_default())).collect()
}

/// The files that these commands install, as the agent named them.
pub fn files_of(list: &[Command]) -> Vec<String> {
    list.iter().filter(|command| command.kind == Kind::Install).filter_map(|command| command.words.last().cloned()).collect()
}

/// What an agent can tell the person to do.
fn lacks(need: PhoneNeed) -> &'static str {
    match need {
        PhoneNeed::Xcode => "For iPhones: Xcode isn't installed. The user gets it from the App Store and opens it once.",
        PhoneNeed::XcodeSetup => "For iPhones: Xcode's setup isn't finished. The user opens it once.",
        PhoneNeed::Ios => "For iPhones: Xcode has no iOS. The user installs it in the Phone panel beside the chat, or in Xcode's settings.",
        PhoneNeed::Android => "For Android: its tools aren't installed. They come with Android Studio.",
        PhoneNeed::Emulator => "For Android: there is no virtual phone. The user makes one under Device Manager in Android Studio.",
    }
}

pub const TURNED_OFF: &str =
    "Agents may not use phones on this machine. The user can allow it in Settings → Computer use, or in the Phone panel beside the chat.";

pub fn state_of(state: PhoneState) -> &'static str {
    match state {
        PhoneState::On => "on",
        PhoneState::Starting => "starting",
        PhoneState::Off => "off",
    }
}

/// A phone as an agent reads it.
pub fn row(phone: &Phone) -> Value {
    let mut row = json!({ "id": phone.id, "name": phone.name, "system": phone.version, "state": state_of(phone.state) });
    if phone.real {
        row["real"] = "A person's own phone: using it asks them first.".into();
    }
    row
}

/// What an agent does while the person hasn't answered a card. Without it agents sleep in a shell before they try again.
pub const CALL_AGAIN: &str = "Call this tool again right away, with the same arguments: the call itself waits for the answer.";

/// The answer to [`OPEN`] when that takes longer than a call may.
pub fn still_starting() -> Value {
    json!({ "state": "starting", "next": "It is still starting. Call kybern_phone_open again right away: the call itself waits for it." })
}

impl Phones {
    /// Run one of the tools. What comes back is the tool's result.
    pub async fn call(self: &Arc<Self>, caller: &Caller<'_>, name: &str, arguments: Value) -> Result<Value> {
        ensure!(self.agents_may(), "{TURNED_OFF}");
        let arguments: Arguments = serde_json::from_value(arguments).map_err(|error| anyhow!("These arguments can't be read: {error}"))?;
        match name {
            LIST => self.list_for_agent(caller).await,
            OPEN => {
                self.open_for_agent(caller, arguments.phone.as_deref().context("Say which phone, by its id from kybern_phone_list.")?).await
            }
            USE => self.use_phone(caller, arguments).await,
            CLOSE => self.close_for_agent(caller, arguments).await,
            _ => bail!("There is no tool {name}."),
        }
    }

    async fn list_for_agent(self: &Arc<Self>, caller: &Caller<'_>) -> Result<Value> {
        let found = self.look(Duration::from_secs(3)).await;
        let phones: Vec<Value> = self.phones(&found).iter().filter(|phone| !(phone.real && caller.elsewhere)).map(row).collect();
        let mut told = json!({ "phones": phones });
        if phones.is_empty() {
            told["note"] = "This machine has no phone to use.".into();
        }
        if !found.needs.is_empty() {
            let missing = found.needs.iter().map(|need| json!({ "machine": "this machine", "what": lacks(*need) }));
            told["missing"] = missing.collect::<Vec<_>>().into();
        }
        Ok(told)
    }

    fn uses<T>(&self, caller: &Caller<'_>, change: impl FnOnce(&mut Using) -> T) -> T {
        let mut threads = lock(&self.agents.threads);
        let using = threads.entry(caller.thread).or_insert_with(|| Using {
            agent: Agent { thread: caller.thread, provider: caller.provider },
            by_clock: caller.by_clock,
            last: Instant::now(),
            current: None,
            looked: HashMap::new(),
            used: HashSet::new(),
            allowed: HashSet::new(),
            job: None,
        });
        using.last = Instant::now();
        change(using)
    }

    /// The phone is this agent's to use: it is there, and the person allowed it where they have to.
    async fn allowed(self: &Arc<Self>, caller: &Caller<'_>, id: &str) -> Result<Seen> {
        let seen = self.find(id).await.map_err(|_| anyhow!("There is no phone {id:?}. kybern_phone_list has their ids."))?;
        if let Some(problem) = &seen.phone.problem {
            bail!("{}. {}", problem.title.as_deref().unwrap_or("It can’t be used"), problem.hint.as_deref().unwrap_or_default());
        }
        ensure!(
            !(seen.phone.real && caller.elsewhere),
            "This phone is a person's own, and only agents of chats on its own machine may ask for it."
        );
        if (seen.phone.real || caller.supervised) && !self.uses(caller, |using| using.allowed.contains(id)) {
            caller.ask.may_use(id, &seen.phone.name, seen.phone.real).await.map_err(|why| anyhow!(why))?;
            self.uses(caller, |using| using.allowed.insert(id.to_owned()));
        }
        Ok(seen)
    }

    async fn open_for_agent(self: &Arc<Self>, caller: &Caller<'_>, id: &str) -> Result<Value> {
        let mut seen = self.allowed(caller, id).await?;
        self.uses(caller, |using| using.current = Some(id.to_owned()));
        if seen.phone.state != PhoneState::On {
            let off = seen.phone.state == PhoneState::Off;
            self.start(id).await.map_err(|problem| anyhow!(problem.detail.unwrap_or_default()))?;
            if off {
                self.remember_start(id, caller.thread);
            }
            let until = Instant::now() + WAITS;
            loop {
                tokio::time::sleep(Duration::from_secs(1)).await;
                let found = self.look(Duration::from_millis(900)).await;
                let now = self.phones(&found).into_iter().find(|phone| phone.id == id).context("The phone isn't there any more.")?;
                if let Some(problem) = now.problem {
                    bail!("{} didn't start: {}", now.name, problem.detail.unwrap_or_default());
                }
                if now.state == PhoneState::On {
                    seen = self.find(id).await.map_err(|_| anyhow!("The phone isn't there any more."))?;
                    break;
                }
                if Instant::now() >= until {
                    return Ok(still_starting());
                }
            }
        }
        let first = match seen.at {
            At::Simulator(_) => " The first command builds a test runner and can take minutes.",
            _ => "",
        };
        Ok(json!({
            "phone": seen.phone.name,
            "system": seen.phone.version,
            "state": "on",
            "how": format!("{HOW}{first}"),
        }))
    }

    async fn use_phone(self: &Arc<Self>, caller: &Caller<'_>, arguments: Arguments) -> Result<Value> {
        let list = arguments.commands.unwrap_or_default();
        let (running, current) = self.uses(caller, |using| (using.job.clone().filter(|_| using.job.is_some()), using.current.clone()));
        if list.is_empty() {
            let job = running.context("Nothing is running on a phone. Send commands.")?;
            return Ok(self.wait(caller, &job).await);
        }
        ensure!(
            !running.is_some_and(|job| !*job.done.borrow()),
            "Your last commands still run. Call kybern_phone_use without commands to wait for them."
        );
        ensure!(list.len() <= commands::MOST, "At most {} commands at once.", commands::MOST);
        let list = list.iter().map(|one| commands::read(one)).collect::<Result<Vec<_>>>()?;
        let id = arguments.phone.or(current).context("Open a phone first, with kybern_phone_open.")?;
        let seen = self.allowed(caller, &id).await?;
        ensure!(seen.phone.state == PhoneState::On, "{} is off. Turn it on with kybern_phone_open.", seen.phone.name);
        let files = files_of(&list);
        ensure!(arguments.own.files.is_empty() || arguments.own.files.len() == files.len(), "A file didn't arrive.");
        let files = if arguments.own.files.is_empty() {
            files.iter().map(|file| caller.folder.join(file)).collect()
        } else {
            arguments.own.files.iter().map(PathBuf::from).collect()
        };
        let agent = Agent { thread: caller.thread, provider: caller.provider };
        if let Some(watched) = self.watched(&id) {
            watched.change(|control| control.uses(agent));
        }
        let job = Arc::new(Job { told: Mutex::default(), done: watch::channel(false).0 });
        self.uses(caller, |using| {
            using.current = Some(id.clone());
            using.used.insert(id.clone());
            using.job = Some(job.clone());
        });
        let batch = Batch {
            phones: self.clone(),
            who: Who { thread: caller.thread, part: caller.part.clone() },
            seen,
            list,
            ports: arguments.own.ports,
            files,
        };
        tokio::spawn({
            let job = job.clone();
            async move {
                batch.run(&job).await;
                job.done.send_replace(true);
            }
        });
        Ok(self.wait(caller, &job).await)
    }

    /// What was said since the last time, once it is all there or the call has to end.
    async fn wait(&self, caller: &Caller<'_>, job: &Job) -> Value {
        let mut done = job.done.subscribe();
        let is_done = tokio::time::timeout(WAITS, done.wait_for(|done| *done)).await.is_ok();
        let told = std::mem::take(&mut *lock(&job.told));
        self.uses(caller, |using| {
            if is_done {
                using.job = None;
            }
        });
        let mut blocks: Vec<Value> = told
            .into_iter()
            .map(|said| match said {
                Said::Text(text) => json!({ "type": "text", "text": text }),
                Said::Picture(jpeg) => {
                    use base64::Engine as _;
                    json!({ "type": "image", "mimeType": "image/jpeg", "data": base64::engine::general_purpose::STANDARD.encode(jpeg) })
                }
            })
            .collect();
        if !is_done {
            blocks.push(json!({ "type": "text", "text": "Still running. Call kybern_phone_use without commands to wait for the rest." }));
        }
        json!({ crate::computer::CONTENT_KEY: blocks })
    }

    async fn close_for_agent(self: &Arc<Self>, caller: &Caller<'_>, arguments: Arguments) -> Result<Value> {
        let current = self.uses(caller, |using| using.current.clone());
        let id = arguments.phone.or(current).context("You have no phone open.")?;
        let seen = self.allowed(caller, &id).await?;
        self.lets_go(caller.thread, Some(&id));
        if arguments.turn_off != Some(true) {
            return Ok(json!({ "closed": seen.phone.name }));
        }
        ensure!(!seen.phone.real, "A phone on a cable is turned off by hand.");
        ensure!(self.agents.using(&id).is_empty(), "Another agent uses this phone, so it stays on.");
        ensure!(self.watched(&id).is_none_or(|watched| !watched.is_held()), "A person is using this phone, so it stays on.");
        self.stop(&id).await.map_err(|problem| anyhow!(problem.detail.unwrap_or_default()))?;
        Ok(json!({ "closed": seen.phone.name, "state": "off" }))
    }

    // ---- letting go ----

    /// The turn of this thread ended, or it closed this phone.
    fn lets_go(&self, thread: ThreadId, phone: Option<&str>) {
        let used: Vec<String> = {
            let mut threads = lock(&self.agents.threads);
            let Some(using) = threads.get_mut(&thread) else { return };
            match phone {
                Some(phone) => {
                    using.current.take_if(|current| current == phone);
                    using.used.take(phone).into_iter().collect()
                }
                None => using.used.drain().collect(),
            }
        };
        self.line.rests(thread);
        for phone in used {
            if let Some(watched) = self.watched(&phone) {
                watched.change(|control| control.rests(thread));
            }
        }
    }

    /// The turn of a thread's agent ended. One on another machine has a turn here for each call, which says nothing.
    pub fn turn_ended(&self, thread: ThreadId) {
        if lock(&self.agents.threads).get(&thread).is_some_and(|using| !using.by_clock) {
            self.lets_go(thread, None);
        }
    }

    /// Agents that work elsewhere let go by the clock.
    pub(super) fn rest_by_the_clock(&self) {
        let rests = |using: &Using| using.by_clock && !using.used.is_empty() && !using.is_busy() && using.last.elapsed() >= RESTS;
        let resting: Vec<ThreadId> =
            lock(&self.agents.threads).iter().filter(|(_, using)| rests(using)).map(|(thread, _)| *thread).collect();
        for thread in resting {
            self.lets_go(thread, None);
        }
    }

    /// Ends agent-device's process once no agent has used a phone for a while. It closes what it had open on the phone, so not while
    /// somebody looks at one.
    pub(super) async fn rest_agent_device(&self) {
        let state = agent_device_state(&self.root);
        if !state.join("daemon.json").exists() || self.agents.any_recently(AGENT_DEVICE_RESTS) || !lock(&self.watched).is_empty() {
            return;
        }
        let Some(tools) = super::install::installed(&self.root, self.in_box).await else { return };
        let mut stop = self.sdk().await.command(&tools.node);
        stop.arg(tools.agent_device()).args(["daemon", "stop", "--state-dir"]).arg(&state);
        stop.env("AGENT_DEVICE_HOME", state.join("home")).env("NO_COLOR", "1");
        let ended = tokio::time::timeout(Duration::from_secs(90), stop.output()).await;
        let ended = ended.is_ok_and(|output| output.is_ok_and(|output| output.status.success()));
        tracing::info!(target: "kybern::phones", ended, "no agent uses phones, so agent-device ends");
    }

    // ---- phones that agents started ----

    fn remember_start(&self, phone: &str, thread: ThreadId) {
        if let Err(error) = self.store.meta_set(&format!("{STARTED}{phone}"), &thread.to_string()) {
            tracing::warn!(target: "kybern::phones", %error, "a phone that an agent started won't be turned off after it");
        }
    }

    /// The phones that agents started, each with its thread.
    pub fn started(&self) -> Vec<(String, ThreadId)> {
        let noted = self.store.meta_list_prefix(STARTED).unwrap_or_default().into_iter();
        noted.filter_map(|(key, thread)| Some((key[STARTED.len()..].to_owned(), thread.parse().ok()?))).collect()
    }

    /// An agent on another machine hasn't been here for so long that it won't come back for its phone.
    pub fn is_forgotten(&self, thread: ThreadId) -> bool {
        let threads = lock(&self.agents.threads);
        threads.get(&thread).is_some_and(|using| using.by_clock && !using.is_busy() && using.last.elapsed() > FORGOTTEN)
    }

    /// The thread is done with the phone that its agent started. It is turned off, unless somebody else has it now.
    pub async fn release(self: &Arc<Self>, phone: &str, thread: ThreadId) {
        let _ = self.store.meta_delete_prefix(&format!("{STARTED}{phone}"));
        self.lets_go(thread, None);
        let others = {
            let mut threads = lock(&self.agents.threads);
            threads.remove(&thread);
            threads.values().any(|using| using.current.as_deref() == Some(phone))
        };
        if others || self.watched(phone).is_some() {
            return;
        }
        match self.stop(phone).await {
            Ok(()) => tracing::info!(target: "kybern::phones", phone, "turned off a phone that a finished thread had started"),
            Err(problem) => tracing::info!(target: "kybern::phones", phone, detail = problem.detail.as_deref(), "a phone stayed on"),
        }
    }
}

/// `meta`: a phone that an agent started, and its thread.
const STARTED: &str = "phone_started:";

const HOW: &str = "Send commands with kybern_phone_use. open <bundle-or-package-id or URL> starts an app and returns its elements with @refs; \
                   apps lists ids. Act on refs with --settle, which returns what changed: press @e4 --settle, fill @e5 \"text\" --settle, scroll down --settle, back. \
                   snapshot -i reads the screen again, wait text \"Saved\" and is visible 'label=\"Cart\"' check it, screenshot shows it. Also longpress, type, gesture, alert accept, \
                   settings appearance dark, orientation landscape-left, install <path>, logs start and logs show. \
                   A ref is good until the next action: then use those that --settle listed, or snapshot -i again.";

fn agent_device_state(root: &Path) -> PathBuf {
    root.join("phones").join("agent")
}

/// The commands of one call, and what they need.
struct Batch {
    phones: Arc<Phones>,
    who: Who,
    seen: Seen,
    list: Vec<Command>,
    ports: BTreeMap<u16, u16>,
    files: Vec<PathBuf>,
}

impl Batch {
    async fn run(mut self, job: &Job) {
        if let Err(error) = self.try_run(job).await {
            lock(&job.told).push(Said::Text(format!("{error:#}")));
        }
    }

    async fn try_run(&mut self, job: &Job) -> Result<()> {
        let (phones, id) = (self.phones.clone(), self.seen.phone.id.clone());
        let tools = phones
            .tools()
            .await
            .map_err(|problem| anyhow!("The phone tools can't be installed: {}", problem.detail.unwrap_or_default()))?;
        let sdk = phones.sdk().await;
        phones.needs_hub();
        let mut list = std::mem::take(&mut self.list);
        self.reach_ports(&sdk, &mut list).await?;
        let mut files = std::mem::take(&mut self.files).into_iter();
        for (at, command) in list.into_iter().enumerate() {
            let waited = if at == 0 {
                phones.line.gets_turn(&*phones, &phones.store, &id, &self.who).await.map_err(|why| anyhow!(why))?
            } else {
                if let Some(why) = phones.line.interrupted(&*phones, &phones.store, &id, &self.who).await {
                    bail!("{why} {at} commands ran before.");
                }
                false
            };
            let looked = lock(&phones.agents.threads).get(&self.who.thread).and_then(|using| using.looked.get(&id).copied());
            let stale = waited || looked.is_some_and(|looked| phones.line.others_since(&id, looked));
            ensure!(!(stale && command.kind == Kind::Acts), line::look_again::<Phones>());
            let file = if command.kind == Kind::Install { Some(files.next().context("the file is missing")?) } else { None };
            // What somebody else does while it runs isn't what the agent did.
            let began = Instant::now();
            let (said, went_well) = self.one(&sdk, &tools, &command, file).await;
            if let Some(using) = lock(&phones.agents.threads).get_mut(&self.who.thread) {
                using.last = Instant::now();
                using.looked.insert(id.clone(), began);
            }
            let several = at > 0 || !lock(&job.told).is_empty();
            lock(&job.told).push(match said {
                Said::Text(text) if several => Said::Text(format!("> {}\n{text}", command.text)),
                said => said,
            });
            if phones.line.others_since(&id, began) {
                lock(&job.told).push(Said::Text(
                    "The user used the phone while this ran, so some of what changed is theirs. Look again before you act.".into(),
                ));
            }
            ensure!(went_well, "The commands after this one didn't run.");
        }
        Ok(())
    }

    async fn one(&self, sdk: &Sdk, tools: &Tools, command: &Command, file: Option<PathBuf>) -> (Said, bool) {
        let done = match command.kind {
            Kind::Screenshot => self.screenshot().await,
            Kind::Logs => self.logs(),
            _ => self.agent_device(sdk, tools, command, file).await,
        };
        match done {
            Ok(said) => (said, true),
            Err(error) => (Said::Text(shortened(&format!("{error:#}"))), false),
        }
    }

    async fn screenshot(&self) -> Result<Said> {
        let png = self.phones.screenshot(&self.seen.phone.id).await.map_err(|problem| anyhow!(problem.detail.unwrap_or_default()))?;
        Ok(Said::Picture(tokio::task::spawn_blocking(move || super::pictures::for_agent(&png)).await??))
    }

    /// One session for each phone, so that an agent goes on where another one left it.
    fn session(&self) -> String {
        self.seen.phone.id.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect()
    }

    fn state(&self) -> PathBuf {
        agent_device_state(&self.phones.root)
    }

    fn logs(&self) -> Result<Said> {
        use std::io::{Read as _, Seek as _, SeekFrom};
        let path = self.state().join("sessions").join(self.session()).join("app.log");
        let mut file = std::fs::File::open(path).map_err(|_| anyhow!("There is no log yet. Open the app, then run logs start."))?;
        let from = file.metadata()?.len().saturating_sub(12 * 1024);
        file.seek(SeekFrom::Start(from))?;
        let mut text = Vec::new();
        file.read_to_end(&mut text)?;
        let text = String::from_utf8_lossy(&text);
        Ok(Said::Text(if text.trim().is_empty() { "The log is empty.".into() } else { text.into_owned() }))
    }

    async fn agent_device(&self, sdk: &Sdk, tools: &Tools, command: &Command, file: Option<PathBuf>) -> Result<Said> {
        super::hub::folder(&self.phones.root)?;
        let state = self.state();
        let mut words = command.words.clone();
        let unpacked = match file {
            Some(file) => {
                let found = app_in(&file, &state).await?;
                *words.last_mut().context("no file")? = found.app.to_string_lossy().into_owned();
                Some(found)
            }
            None => None,
        };
        let ahead = command.kind == Kind::Acts && self.show_ahead(sdk, tools, &words).await;
        let mut run = self.program(sdk, tools, &command.name, &words)?;
        let output = tokio::time::timeout(LONGEST, run.output()).await.context("It took longer than eight minutes.")??;
        drop(unpacked);
        let (said, errors) = (String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr));
        let text = said_once(&said, &errors);
        ensure!(output.status.success(), "{}", if text.is_empty() { "It failed." } else { &text });
        if command.kind == Kind::Acts
            && !ahead
            && let Some(at) = commands::touched(&said)
        {
            self.show_touch(at);
        }
        Ok(Said::Text(if text.is_empty() { "Done.".into() } else { shortened(&text) }))
    }

    fn program(&self, sdk: &Sdk, tools: &Tools, name: &str, words: &[String]) -> Result<tokio::process::Command> {
        let state = self.state();
        let mut run = sdk.command(&tools.node);
        run.arg(tools.agent_device()).arg(name).args(words).args(["--session", &self.session()]);
        match &self.seen.at {
            At::Android(serial) => run.args(["--platform", "android", "--serial", serial]),
            At::Simulator(udid) => run.args(["--platform", "ios", "--udid", udid]),
            At::Avd(_) => bail!("The phone is off."),
        };
        run.env("AGENT_DEVICE_STATE_DIR", &state).env("AGENT_DEVICE_HOME", state.join("home"));
        run.env("AGENT_DEVICE_NO_UPDATE_NOTIFIER", "1").env("NO_COLOR", "1").current_dir(self.phones.root.join("phones"));
        // For Xcode 27.1 it would download a built runner that Kybern has no hash of. With a name of its own it builds the runner here,
        // from the source in its package, which was checked.
        run.env("AGENT_DEVICE_IOS_RUNNER_APP_BUNDLE_ID", "dev.kybern.agentdevice.runner");
        Ok(run)
    }

    /// Whoever watches sees where a finger goes down, and not only once everything has settled after it.
    async fn show_ahead(&self, sdk: &Sdk, tools: &Tools, words: &[String]) -> bool {
        let Some(place) = words.first().filter(|word| word.starts_with('@')) else { return false };
        if self.phones.watched(&self.seen.phone.id).is_none() {
            return false;
        }
        let asked = async {
            let mut ask = self.program(sdk, tools, "get", &["attrs".into(), place.clone(), "--json".into()]).ok()?;
            let output = tokio::time::timeout(Duration::from_secs(2), ask.output()).await.ok()?.ok()?;
            let said: Value = serde_json::from_slice(&output.stdout).ok()?;
            let rect = &said["data"]["node"]["rect"];
            let part = |name: &str| rect[name].as_f64();
            Some((part("x")? + part("width")? / 2.0, part("y")? + part("height")? / 2.0))
        };
        let Some(at) = asked.await else { return false };
        self.show_touch(at);
        true
    }

    /// Whoever watches sees where.
    fn show_touch(&self, (x, y): (f64, f64)) {
        let Some(watched) = self.phones.watched(&self.seen.phone.id) else { return };
        let (mut width, mut height) = (f64::from(self.seen.phone.width), f64::from(self.seen.phone.height));
        if watched.lies() != (width > height) {
            std::mem::swap(&mut width, &mut height);
        }
        watched.touched(Point { x: (x / width).clamp(0.0, 1.0), y: (y / height).clamp(0.0, 1.0) });
    }

    /// The agent's dev servers, where the phone looks for them. A simulator shares the ports of its Mac; to Android they are brought.
    /// A page opens at the port that its server has here: agent-device binds the port of a local address that it opens to the same one
    /// here, whatever that was bound to.
    async fn reach_ports(&self, sdk: &Sdk, list: &mut [Command]) -> Result<()> {
        for port in commands::ports(list) {
            let here = self.ports.get(&port).copied().unwrap_or(port);
            if let At::Android(serial) = &self.seen.at {
                // The agent's own port too: the page may name it.
                for theirs in BTreeSet::from([port, here]) {
                    sdk.adb(serial, &["reverse", &format!("tcp:{theirs}"), &format!("tcp:{here}")])
                        .await
                        .with_context(|| format!("The phone can't reach port {port}"))?;
                }
            }
            if here != port {
                list.iter_mut().for_each(|command| commands::with_port(command, port, here));
            }
        }
        Ok(())
    }
}

/// What the program said, which it says twice when it fails, without the files it keeps for itself.
fn said_once(said: &str, errors: &str) -> String {
    let more = errors.lines().filter(|line| !said.lines().any(|known| known == *line));
    let lines = said.lines().chain(more).filter(|line| !["Log: ", "Session state: "].iter().any(|own| line.starts_with(own)));
    lines.collect::<Vec<_>>().join("\n").trim().to_owned()
}

fn shortened(text: &str) -> String {
    if text.len() <= MOST_TEXT {
        return text.to_owned();
    }
    let end = (0..=MOST_TEXT).rev().find(|at| text.is_char_boundary(*at)).unwrap_or(0);
    format!("{}\n… cut short. Narrow it, for example with snapshot -i -s \"label\".", &text[..end])
}

/// What an agent installs, as agent-device takes it.
struct Unpacked {
    app: PathBuf,
    folder: Option<PathBuf>,
}

impl Drop for Unpacked {
    fn drop(&mut self) {
        if let Some(folder) = &self.folder {
            let _ = std::fs::remove_dir_all(folder);
        }
    }
}

/// An `.app` is a folder, so it comes packed from elsewhere.
async fn app_in(file: &Path, state: &Path) -> Result<Unpacked> {
    let name = file.file_name().unwrap_or_default().to_string_lossy().to_lowercase();
    ensure!(file.exists(), "There is no file {}.", file.display());
    if [".apk", ".app", ".aab", ".ipa"].iter().any(|end| name.ends_with(end)) {
        return Ok(Unpacked { app: file.to_path_buf(), folder: None });
    }
    ensure!([".tar.gz", ".tgz", ".zip"].iter().any(|end| name.ends_with(end)), "Install an .apk, an .app, or an archive with one in it.");
    let folder = state.join(format!("install-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&folder)?;
    let mut found = Unpacked { app: PathBuf::new(), folder: Some(folder.clone()) };
    super::install::extract_file(file, &folder, 0).await.context("The archive can't be unpacked")?;
    let mut folders = vec![folder];
    while let Some(folder) = folders.pop() {
        for entry in std::fs::read_dir(folder)?.flatten() {
            let path = entry.path();
            match path.extension().and_then(|end| end.to_str()) {
                Some("app" | "apk") => {
                    found.app = path;
                    return Ok(found);
                }
                _ if entry.file_type().is_ok_and(|kind| kind.is_dir()) => folders.push(path),
                _ => {}
            }
        }
    }
    bail!("There is no app in the archive.")
}
