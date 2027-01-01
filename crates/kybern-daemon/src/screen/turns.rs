//! Which agent may act on a screen that several share, as a value: facts go in with their time, and nothing here reads a clock.
//!
//! An agent that acts has the screen, and the others wait for it. It is free again when that agent's turn ends, and after [`QUIET`]
//! without an action. Whoever waited first is next. Looking needs no turn.
//!
//! **A person comes first.** While one has the screen no agent acts. The agent that had it keeps its place: it goes on where the
//! person left it, before the others, so its time stands still meanwhile.
//!
//! **Subagents** of one thread take turns like any other agents, where they can be told apart. What the main agent has they may
//! take at once, because it usually waits for them.

use std::time::{Duration, Instant};

use kybern_protocol::ThreadId;

/// An agent that did nothing on the screen for this long lets go of it. Between two actions it reads and thinks: 3 to 12 seconds
/// when a real one tested a web shop. A minute leaves room for a long thought, and another agent in the middle of a form costs more
/// than a wait. People let go after the same time.
pub const QUIET: Duration = Duration::from_secs(60);
/// How long an action waits before its agent is told to do something else. Each refusal costs the agent another request with its
/// whole conversation, so longer is cheaper, and the shortest limit that an agent sets on a tool is a minute.
pub const PATIENCE: Duration = Duration::from_secs(45);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Who {
    pub thread: ThreadId,
    /// The subagent, by the tool call that started it.
    pub part: Option<String>,
}

/// Why an agent can't act now.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InTheWay {
    Person,
    Agent(Who),
}

#[derive(Debug, Default)]
pub struct Turns {
    holder: Option<(Who, Instant)>,
    /// Who waits, each with the number of its call. The first one is next.
    waiting: Vec<(u64, Who)>,
}

impl Turns {
    /// `who` wants to act. Until it gets its turn or leaves, the call `number` keeps its place among those that wait.
    pub fn ask(&mut self, number: u64, who: &Who, person: bool, now: Instant) -> Result<(), InTheWay> {
        self.tick(person, now);
        let first = match &self.holder {
            Some((holder, _)) if holder.thread == who.thread && holder.part.is_none() => who,
            Some((holder, _)) => holder,
            None => self.waiting.first().map_or(who, |(_, first)| first),
        };
        if !person && first == who {
            self.holder = Some((who.clone(), now));
            self.leave(number);
            return Ok(());
        }
        let why = if person { InTheWay::Person } else { InTheWay::Agent(first.clone()) };
        if self.waiting.iter().all(|(known, _)| *known != number) {
            self.waiting.push((number, who.clone()));
        }
        Err(why)
    }

    /// The call gave up, or has its turn.
    pub fn leave(&mut self, number: u64) {
        self.waiting.retain(|(known, _)| *known != number);
    }

    pub fn tick(&mut self, person: bool, now: Instant) {
        if let Some((_, last)) = &mut self.holder {
            if person {
                *last = now;
            } else if now.saturating_duration_since(*last) >= QUIET {
                self.holder = None;
            }
        }
    }

    /// The turn of this thread ended, whichever of its agents had the screen.
    pub fn rests(&mut self, thread: ThreadId) {
        self.holder.take_if(|(holder, _)| holder.thread == thread);
    }

    /// The subagent that this tool call started is done.
    pub fn finished(&mut self, thread: ThreadId, part: &str) {
        self.holder.take_if(|(holder, _)| holder.thread == thread && holder.part.as_deref() == Some(part));
    }

    pub fn holder(&self) -> Option<&Who> {
        self.holder.as_ref().map(|(holder, _)| holder)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn main(thread: u128) -> Who {
        Who { thread: ThreadId::from_u128(thread), part: None }
    }

    fn sub(thread: u128, part: &str) -> Who {
        Who { part: Some(part.into()), ..main(thread) }
    }

    fn agent(who: Who) -> Result<(), InTheWay> {
        Err(InTheWay::Agent(who))
    }

    #[test]
    fn one_agent_at_a_time_and_the_first_that_waited_is_next() {
        let (mut turns, now) = (Turns::default(), Instant::now());
        assert_eq!(turns.ask(1, &main(1), false, now), Ok(()));
        assert_eq!(turns.ask(2, &main(2), false, now), agent(main(1)));
        assert_eq!(turns.ask(3, &main(3), false, now), agent(main(1)));
        assert_eq!(turns.ask(4, &main(1), false, now), Ok(()), "it goes on");
        turns.rests(ThreadId::from_u128(2));
        assert_eq!(turns.holder(), Some(&main(1)), "another thread's turn ended");
        turns.rests(ThreadId::from_u128(1));
        assert_eq!(turns.ask(3, &main(3), false, now), agent(main(2)));
        assert_eq!(turns.ask(5, &main(1), false, now), agent(main(2)), "and who had it waits behind them");
        assert_eq!(turns.ask(2, &main(2), false, now), Ok(()));
    }

    #[test]
    fn a_call_that_gave_up_holds_up_nobody() {
        let (mut turns, now) = (Turns::default(), Instant::now());
        turns.ask(1, &main(1), false, now).unwrap();
        turns.ask(2, &main(2), false, now).unwrap_err();
        turns.leave(2);
        turns.rests(ThreadId::from_u128(1));
        assert_eq!(turns.ask(3, &main(3), false, now), Ok(()));
    }

    #[test]
    fn an_agent_that_does_nothing_lets_go() {
        let (mut turns, start) = (Turns::default(), Instant::now());
        turns.ask(1, &main(1), false, start).unwrap();
        turns.ask(2, &main(1), false, start + QUIET / 2).unwrap();
        assert_eq!(turns.ask(3, &main(2), false, start + QUIET), agent(main(1)), "its last action counts");
        assert_eq!(turns.ask(3, &main(2), false, start + QUIET / 2 + QUIET), Ok(()));
    }

    #[test]
    fn a_person_comes_first_and_the_agent_goes_on_after_them() {
        let (mut turns, start) = (Turns::default(), Instant::now());
        turns.ask(1, &main(1), false, start).unwrap();
        turns.ask(2, &main(2), false, start).unwrap_err();
        let back = start + QUIET * 3;
        turns.tick(true, start + QUIET - Duration::from_secs(1));
        assert_eq!(turns.ask(3, &main(1), true, back), Err(InTheWay::Person), "nobody acts meanwhile");
        assert_eq!(turns.ask(2, &main(2), false, back), agent(main(1)), "who waited longer doesn't get between");
        assert_eq!(turns.ask(3, &main(1), false, back), Ok(()));
        turns.tick(false, back + QUIET);
        assert_eq!(turns.holder(), None);
    }

    #[test]
    fn subagents_take_turns_and_get_the_screen_from_their_main_agent() {
        let (mut turns, now) = (Turns::default(), Instant::now());
        turns.ask(1, &main(1), false, now).unwrap();
        assert_eq!(turns.ask(2, &sub(1, "a"), false, now), Ok(()), "it would wait for an agent that waits for it");
        assert_eq!(turns.ask(3, &sub(1, "b"), false, now), agent(sub(1, "a")));
        assert_eq!(turns.ask(4, &main(1), false, now), agent(sub(1, "a")));
        turns.finished(ThreadId::from_u128(1), "b");
        assert_eq!(turns.holder(), Some(&sub(1, "a")));
        turns.finished(ThreadId::from_u128(1), "a");
        assert_eq!(turns.ask(3, &sub(1, "b"), false, now), Ok(()));
    }
}
