//! Who has the mouse and keyboard of a screen, as a value: facts go in with their time, and nothing here reads a clock.
//!
//! A person watches while an agent uses the screen, until they take it. It goes back when they hand it back, when their
//! connection ends, or after [`IDLE`] without input. Without an agent their input goes straight through, and using the screen
//! then holds it for as long: an agent that starts in the middle waits, instead of pulling the mouse out of their hand.

use std::time::{Duration, Instant};

use kybern_protocol::{ProviderKind, ThreadId};

use super::wire::Input;

/// Control goes back by itself after this long without input.
pub const IDLE: Duration = Duration::from_secs(60);

/// One connection of a client.
pub type Viewer = u64;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Agent {
    pub thread: ThreadId,
    pub provider: ProviderKind,
}

#[derive(Debug, Default)]
pub struct Control {
    holder: Option<(Viewer, Instant)>,
    /// The agents that use the screen in their turn now, the last one to do something at the end.
    agents: Vec<Agent>,
}

impl Control {
    /// The agent that uses the screen now: the one whose turn it is, else the last one that did something with it.
    pub fn agent(&self, turn: Option<ThreadId>) -> Option<&Agent> {
        self.agents.iter().find(|agent| Some(agent.thread) == turn).or(self.agents.last())
    }

    /// A person has the screen, so the agents' input waits.
    pub fn held(&self) -> bool {
        self.holder.is_some()
    }

    pub fn is_mine(&self, viewer: Viewer) -> bool {
        self.holder.is_some_and(|(holder, _)| holder == viewer)
    }

    /// Whether a person may give the screen another size. An agent aims at places in the last picture it saw, so not while one
    /// uses it, also not while the person has control: the agent goes on afterwards.
    pub fn may_resize(&self) -> bool {
        self.agents.is_empty()
    }

    /// Whether this input goes to the screen.
    pub fn input(&mut self, viewer: Viewer, input: Input, now: Instant) -> bool {
        if self.is_mine(viewer) {
            self.holder = Some((viewer, now));
            return true;
        }
        if !self.agents.is_empty() {
            return false;
        }
        if input.is_deliberate() {
            self.holder = Some((viewer, now));
        }
        true
    }

    pub fn take(&mut self, viewer: Viewer, now: Instant) {
        self.holder = Some((viewer, now));
    }

    /// Handed back, or the connection ended. Someone else's control stays.
    pub fn give(&mut self, viewer: Viewer) {
        if self.is_mine(viewer) {
            self.holder = None;
        }
    }

    pub fn tick(&mut self, now: Instant) {
        if self.holder.is_some_and(|(_, last)| now.saturating_duration_since(last) >= IDLE) {
            self.holder = None;
        }
    }

    /// An agent did something with the screen, or tried to. It counts until its turn ends.
    pub fn uses(&mut self, agent: Agent) {
        self.agents.retain(|known| known.thread != agent.thread);
        self.agents.push(agent);
    }

    pub fn rests(&mut self, thread: ThreadId) {
        self.agents.retain(|known| known.thread != thread);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MOVE: Input = Input::Move;
    const CLICK: Input = Input::Press;

    fn agent(thread: u128) -> Agent {
        Agent { thread: ThreadId::from_u128(thread), provider: ProviderKind::ClaudeCode }
    }

    #[test]
    fn a_person_watches_an_agent_until_they_take_control() {
        let (mut control, now) = (Control::default(), Instant::now());
        control.uses(agent(1));
        assert!(!control.input(1, CLICK, now) && !control.held(), "a click on a picture never reaches the screen");
        control.take(1, now);
        assert!(control.input(1, CLICK, now) && control.held());
        assert!(!control.input(2, CLICK, now), "nobody else has it");
        control.give(2);
        assert!(control.held(), "only who has it gives it back");
        control.give(1);
        assert!(!control.held() && !control.input(1, CLICK, now));
    }

    #[test]
    fn control_goes_back_after_a_minute_without_input() {
        let (mut control, start) = (Control::default(), Instant::now());
        control.uses(agent(1));
        control.take(1, start);
        assert!(control.input(1, MOVE, start + Duration::from_secs(50)));
        control.tick(start + Duration::from_secs(100));
        assert!(control.is_mine(1), "moving the mouse is input too");
        control.tick(start + Duration::from_secs(110));
        assert!(!control.held());
    }

    #[test]
    fn using_a_free_screen_makes_an_agent_wait() {
        let (mut control, now) = (Control::default(), Instant::now());
        assert!(control.input(1, MOVE, now) && !control.held(), "a pointer that passes over it holds nothing");
        assert!(control.input(1, CLICK, now) && control.held());
        control.uses(agent(1));
        assert!(control.input(1, CLICK, now), "the person goes on");
        control.tick(now + IDLE);
        assert!(!control.input(1, CLICK, now + IDLE));
    }

    #[test]
    fn a_screen_keeps_its_size_while_any_agent_uses_it() {
        let (mut control, now) = (Control::default(), Instant::now());
        assert!(control.may_resize());
        control.uses(agent(1));
        control.uses(agent(2));
        control.take(1, now);
        assert!(!control.may_resize());
        assert_eq!(control.agent(None), Some(&agent(2)));
        assert_eq!(control.agent(Some(ThreadId::from_u128(1))), Some(&agent(1)), "whose turn it is, whoever looked since");
        control.rests(ThreadId::from_u128(2));
        assert_eq!(control.agent(None), Some(&agent(1)));
        assert!(!control.may_resize());
        control.rests(ThreadId::from_u128(1));
        assert!(control.may_resize() && control.agent(None).is_none());
    }
}
