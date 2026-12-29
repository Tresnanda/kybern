//! Requests of a box that take longer than one message: Kybern's tools and MCP servers.
//!
//! A question to the user can wait for an hour, much longer than a connection is sure to last. So the box gives each
//! call an id and asks for its answer again and again. The home machine runs a call once, whatever is lost in between:
//! an id it doesn't know is only run when the box says that it is new, which it says once.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use futures::future::BoxFuture;
use kybern_protocol::*;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::watch;
use uuid::Uuid;

use super::box_mode::HomeLine;
use super::lock;

/// How long one request waits for the answer before the box has to ask again.
const ANSWER: Duration = Duration::from_secs(25);
/// How long an answer is kept after it was ready, in case it gets lost.
const KEPT: Duration = Duration::from_secs(60);
/// Calls of one box that run at once, and answers kept for it.
const MAX_RUNNING: usize = 24;
const MAX_KEPT: usize = 8;
/// How long an agent waits for a home machine that isn't connected.
const AWAY: Duration = Duration::from_secs(5 * 60);

/// The `params` of a box's request.
#[derive(Serialize, Deserialize)]
pub struct Asked<T> {
    pub call: Uuid,
    /// What to do, the first time.
    #[serde(default = "nothing", skip_serializing_if = "Option::is_none")]
    pub new: Option<T>,
}

fn nothing<T>() -> Option<T> {
    None
}

/// The answer to one.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Told {
    Working,
    Done(Value),
    /// In words for an agent.
    Failed(String),
}

/// What is counted, so that a box can't flood the user or this machine.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Kind {
    Any,
    /// Makes or changes something of the user's.
    Write,
    /// Asks the user something.
    Question,
    /// Shows the user a page.
    Page,
}

impl Kind {
    /// How many there may be, in how many seconds.
    fn limit(self) -> (u32, u64) {
        match self {
            Self::Any => (300, 60),
            Self::Write => (120, 60 * 60),
            Self::Question => (40, 60 * 60),
            Self::Page => (60, 60 * 60),
        }
    }
}

type Answer = Result<Value, String>;

struct Call {
    thread_id: ThreadId,
    answer: watch::Receiver<Option<(Instant, Answer)>>,
}

impl Call {
    /// Since when its answer is ready.
    fn ready(&self) -> Option<Instant> {
        self.answer.borrow().as_ref().map(|(at, _)| *at)
    }
}

/// What the boxes asked for.
#[derive(Default)]
pub struct Calls {
    calls: Mutex<HashMap<(Uuid, Uuid), Call>>,
    counts: Mutex<HashMap<(Uuid, Kind), (Instant, u32)>>,
}

impl Calls {
    /// Answer one request of a box: with what the call gave, or that it still runs.
    pub async fn answer<T>(
        &self,
        box_id: Uuid,
        thread_id: ThreadId,
        asked: Asked<T>,
        run: impl FnOnce(T) -> Result<BoxFuture<'static, Answer>, RpcError>,
    ) -> Result<Told, RpcError> {
        let mut answer = self.call(box_id, thread_id, asked, run)?;
        let answer = match tokio::time::timeout(ANSWER, answer.wait_for(Option::is_some)).await {
            Err(_) => return Ok(Told::Working),
            Ok(Ok(answer)) => answer.clone(),
            Ok(Err(_)) => None,
        };
        Ok(match answer {
            Some((_, Ok(value))) => Told::Done(value),
            Some((_, Err(why))) => Told::Failed(why),
            None => Told::Failed("Kybern stopped working on this. Check whether it happened before you try again.".into()),
        })
    }

    fn call<T>(
        &self,
        box_id: Uuid,
        thread_id: ThreadId,
        asked: Asked<T>,
        run: impl FnOnce(T) -> Result<BoxFuture<'static, Answer>, RpcError>,
    ) -> Result<watch::Receiver<Option<(Instant, Answer)>>, RpcError> {
        let mut calls = lock(&self.calls);
        calls.retain(|_, call| call.ready().map_or(call.answer.has_changed().is_ok(), |at| at.elapsed() < KEPT));
        if let Some(call) = calls.get(&(box_id, asked.call)) {
            if call.thread_id != thread_id {
                return Err(RpcError::new(codes::FORBIDDEN, "this call belongs to another thread"));
            }
            return Ok(call.answer.clone());
        }
        let Some(new) = asked.new else {
            let why = "Kybern can't tell what became of this. Check whether it happened before you try again.";
            return Err(RpcError::new(codes::NOT_FOUND, why));
        };
        let mine = calls.iter().filter(|((of, _), _)| *of == box_id);
        let (mut kept, running): (Vec<_>, Vec<_>) = mine.map(|(key, call)| (call.ready(), *key)).partition(|(ready, _)| ready.is_some());
        if running.len() >= MAX_RUNNING {
            return Err(RpcError::new(codes::CAPACITY_EXCEEDED, "This sandbox waits for too many answers already. Wait for one of them."));
        }
        let run = run(new)?;
        kept.sort();
        for (_, key) in kept.iter().rev().skip(MAX_KEPT - 1) {
            calls.remove(key);
        }
        let (tell, answer) = watch::channel(None);
        tokio::spawn(async move {
            let answer = run.await;
            tell.send_replace(Some((Instant::now(), answer)));
        });
        calls.insert((box_id, asked.call), Call { thread_id, answer: answer.clone() });
        Ok(answer)
    }

    /// Count one more of `kind`, or refuse it.
    pub fn count(&self, box_id: Uuid, kind: Kind) -> Result<(), RpcError> {
        let (most, seconds) = kind.limit();
        let mut counts = lock(&self.counts);
        counts.retain(|(_, kind), (since, _)| since.elapsed().as_secs() < kind.limit().1);
        let (_, count) = counts.entry((box_id, kind)).or_insert_with(|| (Instant::now(), 0));
        if *count >= most {
            let every = if seconds == 60 { "minute" } else { "hour" };
            let what = match kind {
                Kind::Any => "tool calls",
                Kind::Write => "changes",
                Kind::Question => "questions to the user",
                Kind::Page => "pages",
            };
            let why = format!("This sandbox reached the limit of {most} {what} in one {every}. Go on without it, and tell the user.");
            return Err(RpcError::new(codes::CAPACITY_EXCEEDED, why));
        }
        *count += 1;
        Ok(())
    }
}

/// In a box: have the home machine do `new` for a thread, and wait for as long as that takes.
pub async fn ask_home<T: Serialize>(home: &HomeLine, thread_id: ThreadId, kind: BoxRequestKind, new: T) -> Result<Value, String> {
    let call = Uuid::now_v7();
    let mut new = Some(new);
    let mut away_since = None;
    loop {
        // While nobody listens a new call can wait: it wasn't sent, so it can't have run.
        let answer = match home.is_connected() {
            false => Err(RpcError::new(codes::NOT_AVAILABLE, "")),
            true => {
                let _one = home.asking.acquire().await;
                let params = serde_json::to_value(Asked { call, new: new.take() }).map_err(|error| error.to_string())?;
                home.ask(thread_id, kind, params).await
            }
        };
        match answer.map(serde_json::from_value::<Told>) {
            Ok(Ok(Told::Done(value))) => return Ok(value),
            Ok(Ok(Told::Failed(why))) => return Err(why),
            Ok(Ok(Told::Working)) => away_since = None,
            Ok(Err(_)) => return Err("The user's computer gave an unreadable answer.".into()),
            Err(error) if error.code == codes::NOT_AVAILABLE => {
                let since: &mut Instant = away_since.get_or_insert_with(Instant::now);
                if since.elapsed() >= AWAY {
                    return Err("The user's computer isn't connected, so Kybern's tools don't work right now. Go on without them.".into());
                }
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
            Err(error) => return Err(error.message),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_call_runs_once_and_its_answer_can_be_asked_for_again() {
        let calls = Calls::default();
        let (box_id, thread, call) = (Uuid::now_v7(), Uuid::now_v7(), Uuid::now_v7());
        let ran = std::sync::Arc::new(std::sync::atomic::AtomicU32::new(0));
        let ask = async |thread: ThreadId, new: Option<u32>| {
            let ran = ran.clone();
            let run = move |new: u32| -> Result<BoxFuture<'static, Answer>, RpcError> {
                Ok(Box::pin(async move { Ok((new + ran.fetch_add(1, std::sync::atomic::Ordering::SeqCst)).into()) }))
            };
            calls.answer(box_id, thread, Asked { call, new }, run).await
        };
        assert_eq!(ask(thread, None).await.err().unwrap().code, codes::NOT_FOUND, "nobody knows whether it ran");
        for new in [Some(7), Some(7), None] {
            assert!(matches!(ask(thread, new).await, Ok(Told::Done(value)) if value == 7));
        }
        assert_eq!(ask(Uuid::now_v7(), None).await.err().unwrap().code, codes::FORBIDDEN);
        assert_eq!(ran.load(std::sync::atomic::Ordering::SeqCst), 1);

        for _ in 0..40 {
            calls.count(box_id, Kind::Question).unwrap();
        }
        let refused = calls.count(box_id, Kind::Question).unwrap_err();
        assert!(refused.message.contains("40 questions"), "{}", refused.message);
        calls.count(Uuid::now_v7(), Kind::Question).unwrap();
    }
}
