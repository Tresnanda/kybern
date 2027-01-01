//! The calls of agents that wait for their turn at something they share, a screen or a phone. [`super::turns`] decides who is next;
//! this asks it again until an answer is there, and remembers whether somebody else was there meanwhile.

use std::collections::HashMap;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use kybern_protocol::ThreadId;
use kybern_store::Store;

use super::lock;
use super::turns::{InTheWay, PATIENCE, Turns, Who};

/// How often a call that waits for its turn asks again.
const ASKS: Duration = Duration::from_millis(250);
/// Without it, Claude Code ran `sleep 60` while the person was gone after ten seconds.
pub const WAITS: &str = "Your next action waits for its turn by itself, so don’t sleep.";

/// What it is a turn at, and who else is there.
pub trait Shared: Sync {
    /// "screen", for the agent.
    const NAME: &str;
    fn person_has(&self, key: &str) -> bool;
    /// Somebody else has it now.
    fn changed(&self);
}

#[derive(Default)]
pub struct Line {
    turns: Mutex<HashMap<String, Turns>>,
    /// Numbers the calls that ask for a turn.
    asked: AtomicU64,
    /// When somebody else last used it: what an agent saw before may be gone.
    others: Mutex<HashMap<String, Instant>>,
}

/// A place among the calls that wait for their turn. It is given up with the call, however that ends.
struct Place<'a> {
    line: &'a Line,
    key: &'a str,
    number: u64,
}

impl Drop for Place<'_> {
    fn drop(&mut self) {
        if let Some(turns) = lock(&self.line.turns).get_mut(self.key) {
            turns.leave(self.number);
        }
    }
}

impl Line {
    pub fn holder(&self, key: &str) -> Option<Who> {
        lock(&self.turns).get(key).and_then(|turns| turns.holder().cloned())
    }

    /// The turn of this thread ended.
    pub fn rests(&self, thread: ThreadId) {
        for turns in lock(&self.turns).values_mut() {
            turns.rests(thread);
        }
    }

    /// The subagent that this tool call started is done.
    pub fn finished(&self, thread: ThreadId, part: &str) {
        for turns in lock(&self.turns).values_mut() {
            turns.finished(thread, part);
        }
    }

    /// Whoever did nothing for a while lets go, and nobody's time runs while a person is there.
    pub fn tick<S: Shared>(&self, shared: &S, key: &str) {
        let person = shared.person_has(key);
        if person {
            self.another_was_here(key);
        }
        let let_go = lock(&self.turns).get_mut(key).is_some_and(|turns| {
            let had = turns.holder().is_some();
            turns.tick(person, Instant::now());
            had && turns.holder().is_none()
        });
        if let_go {
            shared.changed();
        }
    }

    pub fn another_was_here(&self, key: &str) {
        lock(&self.others).insert(key.to_owned(), Instant::now());
    }

    pub fn others_since(&self, key: &str, then: Instant) -> bool {
        lock(&self.others).get(key).is_some_and(|last| *last > then)
    }

    /// Wait until `who` may act, at most for `patience`. True when it had to wait: what it saw before may be gone.
    pub async fn turn<S: Shared>(&self, shared: &S, key: &str, who: &Who, patience: Duration) -> Result<bool, InTheWay> {
        let place = Place { line: self, key, number: self.asked.fetch_add(1, Ordering::Relaxed) };
        let (began, mut waited) = (Instant::now(), false);
        loop {
            let person = shared.person_has(key);
            let (asked, changed, another) = {
                let mut turns = lock(&self.turns);
                let turns = turns.entry(key.to_owned()).or_default();
                let before = turns.holder().cloned();
                let asked = turns.ask(place.number, who, person, Instant::now());
                let now = turns.holder();
                let another = before.as_ref().is_some_and(|before| now.is_some_and(|now| now.thread != before.thread));
                (asked, now != before.as_ref(), another)
            };
            if changed {
                shared.changed();
            }
            if person || another {
                self.another_was_here(key);
            }
            match asked {
                Ok(()) => return Ok(waited),
                Err(why) if began.elapsed() >= patience => return Err(why),
                Err(_) => waited = true,
            }
            tokio::time::sleep(ASKS).await;
        }
    }

    /// Wait for a turn, and say in words why there is none. True when it had to wait.
    pub async fn gets_turn<S: Shared>(&self, shared: &S, store: &Store, key: &str, who: &Who) -> Result<bool, String> {
        match self.turn(shared, key, who, PATIENCE).await {
            Ok(waited) => Ok(waited),
            Err(why) => Err(format!(
                "{} Nothing was done. Go on with something that doesn’t need the {}, or try again. {WAITS}",
                in_the_way::<S>(store, &why, who),
                S::NAME
            )),
        }
    }

    /// Why it isn't this agent's turn any more, asked between its steps.
    pub async fn interrupted<S: Shared>(&self, shared: &S, store: &Store, key: &str, who: &Who) -> Option<String> {
        let asked = self.turn(shared, key, who, Duration::ZERO).await;
        asked.err().map(|why| format!("{} {WAITS}", in_the_way::<S>(store, &why, who)))
    }
}

pub fn look_again<S: Shared>() -> String {
    format!(
        "You had to wait for this {}, and it may look different now, so nothing was done. It’s your turn: look at it again, then go on.",
        S::NAME
    )
}

/// Who has it, for `who`.
fn in_the_way<S: Shared>(store: &Store, why: &InTheWay, who: &Who) -> String {
    let what = S::NAME;
    match why {
        InTheWay::Person => format!("A person is using this {what} now."),
        InTheWay::Agent(other) if other.thread == who.thread => format!("Another agent of this chat is using this {what} now."),
        InTheWay::Agent(other) => match store.thread_get(other.thread).ok().flatten() {
            Some(thread) => format!("The agent of another chat, {:?}, is using this {what} now.", thread.title),
            None => format!("Another agent is using this {what} now."),
        },
    }
}
