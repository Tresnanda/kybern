//! The page rows behind `kybern open-url` (see `crate::browser_open`): a page a command in the
//! session asked to open waits in the thread until someone opens it on their computer or dismisses
//! it. Rows are append-only events (`BrowserOpenRequested`, `BrowserOpenResolved`), so they outlive
//! the turn, a reload and a daemon restart. Nothing here opens a page: the client the user pressed
//! **Open** on does that with its own browser.
//!
//! A page whose OAuth `redirect_uri` comes back to a loopback port on this machine carries
//! `callback`. A client on another computer then asks its own daemon to catch that redirect there
//! (`browser.handoff`, `crate::login_handoff::Source::Browser`) before it opens the page, and that
//! daemon hands it back with `peer.browser.callback`; nothing listens for a row nobody opened.
//!
//! In a sandbox's daemon the page goes to the home machine (`BoxRequestKind::OpenPage`), which shows the row. Its redirect
//! is caught on the computer with the browser, the home machine included, and goes into the box with `box.redirect`.

use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, OnceLock};

use anyhow::{Result, anyhow, bail, ensure};
use chrono::Utc;
use kybern_protocol::methods::{BoxRedirect, LoginHandoff, PeerLoginCallbackResult, PeerLoginPeek};
use kybern_protocol::*;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::{LiveSession, Orchestrator};

/// The most pages a thread may have waiting at once; more are dropped until some are answered.
pub(crate) const MAX_PENDING_PER_THREAD: usize = 5;
/// How long after it was opened a page's loopback redirect is still taken.
const CALLBACK_FOR: chrono::Duration = chrono::Duration::minutes(10);

/// What `kybern open-url` hears back.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum BrowserOpenReply {
    /// The page is waiting in the thread.
    Shown,
    /// The same page is already waiting.
    Duplicate,
    /// Too many pages are waiting.
    Limited,
    Refused(String),
}

/// What a box sends to have a page shown.
#[derive(Debug, Serialize, Deserialize)]
pub(crate) struct OpenPage {
    pub turn_id: TurnId,
    pub url: String,
    #[serde(default)]
    pub opener: Option<String>,
}

/// A page of a box as this machine may show it, spelled the way a browser reads it.
fn public_page(url: &str) -> Option<(String, String)> {
    let (url, host) = crate::browser_open::page(url)?;
    let parsed = reqwest::Url::parse(&url).ok()?;
    let plain = parsed.username().is_empty() && parsed.password().is_none();
    (plain && crate::mcp_gateway::boxed::on_the_internet(&host)).then(|| (parsed.to_string(), host))
}

/// The loopback redirect of a page and its `state`. One of a box needs a `state`: without it, a redirect that belongs to
/// a program on the user's computer would fit too.
fn callback_of(url: &str, in_sandbox: bool) -> Option<(LoginHandoff, String)> {
    match in_sandbox {
        true => crate::login_handoff::loopback_redirect(url),
        false => crate::login_handoff::loopback_callback(url).map(|(handoff, state)| (handoff, state.unwrap_or_default())),
    }
}

impl BrowserOpenReply {
    /// What the home machine said to a box.
    fn read(reply: &serde_json::Value) -> Self {
        match reply["status"].as_str() {
            Some("shown") => Self::Shown,
            Some("duplicate") => Self::Duplicate,
            Some("limited") => Self::Limited,
            _ => Self::Refused(reply["message"].as_str().unwrap_or("The user's computer didn't take the page.").into()),
        }
    }

    pub(crate) fn to_json(&self) -> serde_json::Value {
        let (status, message) = match self {
            Self::Shown => ("shown", "The page is waiting in Kybern for the user to open it."),
            Self::Duplicate => ("duplicate", "The same page is already waiting in Kybern."),
            Self::Limited => ("limited", "Five pages are already waiting in Kybern, so this one was dropped."),
            Self::Refused(message) => ("refused", message.as_str()),
        };
        serde_json::json!({ "status": status, "message": message })
    }
}

/// The pages waiting in each thread (id and address), filled from the thread's events the first time.
type Pending = HashMap<ThreadId, Vec<(Uuid, String)>>;

fn pending() -> &'static Mutex<Pending> {
    static PENDING: OnceLock<Mutex<Pending>> = OnceLock::new();
    PENDING.get_or_init(Default::default)
}

/// The pages of boxes whose redirect was handed over.
fn came_back() -> std::sync::MutexGuard<'static, HashSet<Uuid>> {
    static BACK: OnceLock<Mutex<HashSet<Uuid>>> = OnceLock::new();
    BACK.get_or_init(Default::default).lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn lock() -> std::sync::MutexGuard<'static, Pending> {
    pending().lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl Orchestrator {
    /// Every page row of a thread, with how it ended.
    pub(crate) fn browser_rows(&self, thread_id: ThreadId) -> Result<Vec<(BrowserOpenRequest, Option<BrowserOpenResolution>)>> {
        let mut rows: Vec<(BrowserOpenRequest, Option<BrowserOpenResolution>)> = Vec::new();
        for event in self.inner.store.events_for_thread(thread_id)? {
            match event.payload {
                EventPayload::BrowserOpenRequested { request } => rows.push((request, None)),
                EventPayload::BrowserOpenResolved { request_id, resolution } => {
                    if let Some((_, slot)) = rows.iter_mut().find(|(request, _)| request.id == request_id) {
                        slot.get_or_insert(resolution);
                    }
                }
                _ => {}
            }
        }
        Ok(rows)
    }

    fn browser_row(&self, thread_id: ThreadId, request_id: Uuid) -> Result<(BrowserOpenRequest, Option<BrowserOpenResolution>)> {
        self.browser_rows(thread_id)?
            .into_iter()
            .find(|(request, _)| request.id == request_id)
            .ok_or_else(|| anyhow!("This page isn't in the chat anymore."))
    }

    /// `kybern open-url` in this session asked to open `url`. Raises the row and returns at once.
    pub(crate) async fn request_browser_open(
        &self,
        thread_id: ThreadId,
        session_instance_id: Uuid,
        url: String,
        opener: Option<String>,
    ) -> BrowserOpenReply {
        let live = self.inner.sessions.lock().await.get(&thread_id).cloned();
        let Some(live) = live.filter(|live| live.session_instance_id == session_instance_id) else {
            return BrowserOpenReply::Refused("This agent session has ended. Open the page yourself.".into());
        };
        let Some((url, host)) = crate::browser_open::page(&url) else {
            return BrowserOpenReply::Refused("Kybern only shows http and https pages. Open this one yourself.".into());
        };
        let Some(home) = &self.inner.home_line else { return self.show_page(thread_id, &live, url, host, opener, false).await };
        // In a box the user is at the home machine, which checks the page again.
        let Some(turn_id) = live.turn.lock().await.as_ref().filter(|turn| !turn.completed).map(|turn| turn.id) else {
            return BrowserOpenReply::Refused("Pages can only be shown while you work on a turn.".into());
        };
        let page = serde_json::json!(OpenPage { turn_id, url, opener });
        match home.ask(thread_id, BoxRequestKind::OpenPage, page).await {
            Ok(reply) => BrowserOpenReply::read(&reply),
            Err(_) => BrowserOpenReply::Refused("The user's computer didn't take the page.".into()),
        }
    }

    /// `open_page` of a box. Whatever it sends is untrusted: only a page on the internet is shown, and the user reads its
    /// real host before they open it.
    pub(crate) async fn show_page_of_sandbox(&self, thread_id: ThreadId, page: OpenPage) -> BrowserOpenReply {
        let Ok((_, live)) = self.sandbox_desk(thread_id, page.turn_id).await else {
            return BrowserOpenReply::Refused("Pages can only be shown while you work on a turn.".into());
        };
        let Some((url, host)) = public_page(&page.url) else {
            return BrowserOpenReply::Refused(
                "Only pages on the internet can be opened on the user's computer. Use kybern_preview_open for one in your sandbox.".into(),
            );
        };
        self.show_page(thread_id, &live, url, host, page.opener, true).await
    }

    async fn show_page(
        &self,
        thread_id: ThreadId,
        live: &LiveSession,
        url: String,
        host: String,
        opener: Option<String>,
        in_sandbox: bool,
    ) -> BrowserOpenReply {
        match self.inner.store.thread_get(thread_id) {
            Ok(Some(thread)) if thread.status != ThreadStatus::Archived => {}
            _ => return BrowserOpenReply::Refused("This chat no longer exists.".into()),
        }
        // Seeded once from the thread's events, so a restart keeps the limit and the duplicates.
        let seeded = lock().contains_key(&thread_id);
        if !seeded {
            let Ok(rows) = self.browser_rows(thread_id) else {
                return BrowserOpenReply::Refused("Kybern could not show the page. Open it yourself.".into());
            };
            let waiting = rows.into_iter().filter(|(_, resolution)| resolution.is_none()).map(|(request, _)| (request.id, request.url));
            lock().entry(thread_id).or_insert_with(|| waiting.collect());
        }
        let id = Uuid::now_v7();
        {
            let mut map = lock();
            let waiting = map.entry(thread_id).or_default();
            if waiting.iter().any(|(_, existing)| *existing == url) {
                return BrowserOpenReply::Duplicate;
            }
            if waiting.len() >= MAX_PENDING_PER_THREAD {
                return BrowserOpenReply::Limited;
            }
            waiting.push((id, url.clone()));
        }
        let (machine_id, machine_name) = match self.remote_hub() {
            Some(hub) => (Some(hub.self_id()), Some(hub.self_name()).filter(|name| !name.trim().is_empty())),
            None => (None, None),
        };
        let callback = callback_of(&url, in_sandbox).map(|(handoff, _)| handoff);
        let opener =
            opener.map(|name| name.chars().filter(|c| c.is_ascii_alphanumeric() || "-_.".contains(*c)).take(32).collect::<String>());
        let opener = opener.filter(|name| !name.is_empty());
        let request = BrowserOpenRequest { id, url, host, machine_id, machine_name, opener, callback, in_sandbox };
        let turn_id = live.turn.lock().await.as_ref().filter(|turn| !turn.completed && turn.internal.is_none()).map(|turn| turn.id);
        if self.emit(thread_id, turn_id, EventPayload::BrowserOpenRequested { request }).is_err() {
            lock().entry(thread_id).or_default().retain(|(pending, _)| *pending != id);
            return BrowserOpenReply::Refused("Kybern could not show the page. Open it yourself.".into());
        }
        BrowserOpenReply::Shown
    }

    /// `threads.browser.resolve`: the user opened the page on a client, or dismissed it.
    pub(crate) fn resolve_browser_open(
        &self,
        thread_id: ThreadId,
        request_id: Uuid,
        outcome: BrowserOpenOutcome,
        opened_on: Option<String>,
    ) -> Result<()> {
        let (_, resolution) = self.browser_row(thread_id, request_id)?;
        if let Some(resolution) = resolution {
            // A second client pressing the same button is not an error.
            ensure!(
                resolution.outcome == outcome,
                match resolution.outcome {
                    BrowserOpenOutcome::Opened => "This page was already opened.",
                    BrowserOpenOutcome::Dismissed => "This page was dismissed. Ask the agent to open it again.",
                }
            );
            return Ok(());
        }
        let opened_on = opened_on.map(|name| name.trim().chars().take(64).collect::<String>()).filter(|name| !name.is_empty());
        let resolution = BrowserOpenResolution { outcome, opened_on, at: Utc::now() };
        self.emit(thread_id, None, EventPayload::BrowserOpenResolved { request_id, resolution })?;
        if let Some(waiting) = lock().get_mut(&thread_id) {
            waiting.retain(|(pending, _)| *pending != request_id);
        }
        Ok(())
    }

    /// `peer.browser.peek`: the page and loopback redirect of a row the user is opening, or opened in the
    /// last 10 minutes, on another computer.
    pub(crate) fn browser_peek(&self, thread_id: ThreadId, request_id: Uuid) -> Result<PeerLoginPeek> {
        Ok(self.waiting_page(thread_id, request_id)?.1)
    }

    fn waiting_page(&self, thread_id: ThreadId, request_id: Uuid) -> Result<(BrowserOpenRequest, PeerLoginPeek)> {
        let (request, resolution) = self.browser_row(thread_id, request_id)?;
        ensure!(!came_back().contains(&request_id), "This page has come back already. Ask the agent to open it again.");
        let expires_at = match resolution {
            None => Utc::now() + CALLBACK_FOR,
            Some(BrowserOpenResolution { outcome: BrowserOpenOutcome::Opened, at, .. }) if at + CALLBACK_FOR > Utc::now() => {
                at + CALLBACK_FOR
            }
            Some(BrowserOpenResolution { outcome: BrowserOpenOutcome::Dismissed, .. }) => bail!("This page was dismissed."),
            Some(_) => bail!("This page stopped waiting for the browser. Ask the agent to open it again."),
        };
        let (handoff, state) =
            callback_of(&request.url, request.in_sandbox).ok_or_else(|| anyhow!("This page doesn't come back to its machine."))?;
        let peek = PeerLoginPeek { url: request.url.clone(), handoff, state, expires_at };
        Ok((request, peek))
    }

    /// Hand the browser's redirect, once it was checked, to the program that waits for it.
    async fn hand_back(
        &self,
        request: &BrowserOpenRequest,
        port: u16,
        thread_id: ThreadId,
        path_and_query: &str,
    ) -> Result<PeerLoginCallbackResult> {
        if !request.in_sandbox {
            return crate::login_handoff::replay(port, path_and_query).await;
        }
        // One redirect is all that a box gets of a page.
        ensure!(came_back().insert(request.id), "This page has come back already. Ask the agent to open it again.");
        let given = async {
            let link = self.inner.sandboxes.link(&self.inner.store, thread_id, false).await.map_err(|problem| {
                anyhow!("{}", problem.title.or(problem.detail).unwrap_or_else(|| "The sandbox isn't connected.".into()))
            })?;
            let params = BoxRedirectParams { thread_id, port, path_and_query: path_and_query.to_owned() };
            link.call_typed::<BoxRedirect>(&params)
                .await
                .map_err(|_| anyhow!("The program in the sandbox didn't take the sign-in. Start it again."))
        };
        match given.await {
            // Where the program would send the browser next is the box's word.
            Ok(answer) => Ok(PeerLoginCallbackResult { location: None, ..answer }),
            Err(error) => {
                came_back().remove(&request.id);
                Err(error)
            }
        }
    }

    /// `peer.browser.callback`: replay the browser's redirect to the program waiting on this machine.
    pub(crate) async fn browser_callback(
        &self,
        thread_id: ThreadId,
        request_id: Uuid,
        path_and_query: &str,
    ) -> Result<PeerLoginCallbackResult> {
        let (request, peek) = self.waiting_page(thread_id, request_id)?;
        crate::login_handoff::check_redirect(&peek.handoff, &peek.state, path_and_query)?;
        self.hand_back(&request, peek.handoff.port, thread_id, path_and_query).await
    }

    /// `threads.browser.callback`: the address the page ended on, pasted by the user.
    pub(crate) async fn browser_pasted_callback(
        &self,
        thread_id: ThreadId,
        request_id: Uuid,
        address: &str,
    ) -> Result<PeerLoginCallbackResult> {
        let (request, peek) = self.waiting_page(thread_id, request_id)?;
        let path_and_query = crate::login_handoff::pasted_redirect(&peek.handoff, &peek.state, address)?;
        self.hand_back(&request, peek.handoff.port, thread_id, &path_and_query).await
    }
}
