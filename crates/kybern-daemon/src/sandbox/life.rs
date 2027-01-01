//! When the work in a box is saved, and when the box sleeps or goes, as a value: facts go in with the time they
//! happened, and what to do next comes out.
//!
//! Work is saved per thread; sleep and deletion are the box's. Getting a box, waking it for a message and connecting
//! belong to its worker ([`super::worker`]), which reports what it sees. Nothing here talks to a service or reads a
//! clock. One [`Action`] is in flight at a time; its outcome comes back as [`Event::Done`] or [`Event::Failed`]. The
//! promises kept here: a box, or one thread's checkout in it, is only deleted when what it holds is confirmed at home,
//! and a save that fails is tried again for as long as the box exists. The one exception is a thread whose unsaved work
//! the user gave up by name ([`Event::GiveUp`]), and only while the user wants the whole box deleted.

use std::collections::BTreeMap;

use chrono::{DateTime, Duration, Utc};
use kybern_protocol::ThreadId;
use serde::{Deserialize, Serialize};

/// How long a box does nothing before it is put to sleep.
pub const IDLE: Duration = Duration::minutes(5);
/// The same after a person did something in the box past Kybern. Longer, because nothing wakes the box for them again: the
/// service leaves one asleep that was put to sleep on purpose.
pub const VISITOR_IDLE: Duration = Duration::minutes(15);
/// A visit this short after the box was connected to is Kybern's own command, which starts the box daemon.
const OWN_VISIT: Duration = Duration::seconds(30);
/// How long no thread of a box is used before it is deleted.
pub const UNUSED: Duration = Duration::days(14);
/// After this many failed saves in a row an idle box may sleep with work in it: its disk stays.
const SLEEP_ANYWAY: u32 = 3;
const FIRST_RETRY: Duration = Duration::minutes(1);
const LONGEST_RETRY: Duration = Duration::hours(12);

/// Something to do.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    /// Wake the box to save what is in it.
    Wake,
    /// Bring a thread's work and conversation home, and confirm them there.
    Save(ThreadId),
    /// Take an archived thread out of the box, with its checkout. Other threads still use the box.
    Remove(ThreadId),
    Sleep,
    Delete,
}

/// What uses a thread's place in a box besides turns.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Activity {
    pub terminals: u32,
    pub previews: u32,
    pub jobs: u32,
}

impl Activity {
    fn any(self) -> bool {
        self.by_user() || self.jobs > 0
    }

    fn by_user(self) -> bool {
        self.terminals > 0 || self.previews > 0
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Event {
    /// Time passed.
    Tick,
    /// The [`Event::Activity`] of every thread in the box was just told. Only then may a box count as idle: what was seen
    /// before this machine was suspended or restarted says nothing about now.
    Looked,
    /// The box runs and can be reached.
    Awake,
    /// The box sleeps, whoever put it to sleep.
    Asleep,
    /// It runs although it was put to sleep: somebody woke it at its service.
    Found,
    /// A person did something in the box at this time, past Kybern. Nothing is decided before the next event.
    Visited(DateTime<Utc>),
    /// Somebody may have changed the thread's checkout without Kybern. It is saved before the box sleeps or goes, not at
    /// once: they may still be at it. Nothing is decided before the next event.
    Touched(ThreadId),
    /// The user sent a message, opened a terminal or did anything else in this thread that needs the box.
    Needed(ThreadId),
    TurnStarted(ThreadId),
    TurnEnded(ThreadId),
    /// The thread stopped working. Its turn's end was told before that, unless whoever looked in between took the thread for
    /// working again.
    Rests(ThreadId),
    /// What uses the thread now. Nothing is decided before the next event.
    Activity(ThreadId, Activity),
    /// The thread may hold work that is not at home, whatever was known about it.
    Changed(ThreadId),
    /// The box was given a message. It may work on it although nothing is heard of a turn: when the connection ended just
    /// then, only this says that the box holds work. Nothing is decided before the next event.
    Given(ThreadId),
    Archived(ThreadId),
    Unarchived(ThreadId),
    /// The action in flight worked.
    Done,
    /// The action in flight did not.
    Failed,
    SleepNow,
    /// The user read since when this thread has unsaved work, and gives that work up. [`Event::DeleteNow`] follows.
    /// Nothing but the user's own answer may cause this.
    GiveUp(ThreadId),
    /// Delete the box, and with it the checkout of every thread in it ([`BoxLife::threads`]).
    DeleteNow,
}

/// When something that failed may be tried again.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
struct Retry {
    failures: u32,
    at: Option<DateTime<Utc>>,
}

impl Retry {
    fn failed(&mut self, now: DateTime<Utc>) {
        self.failures = self.failures.saturating_add(1);
        let wait = FIRST_RETRY * 2i32.pow(self.failures.saturating_sub(1).min(16));
        self.at = Some(now + wait.min(LONGEST_RETRY));
    }

    fn may_try(&self, now: DateTime<Utc>) -> bool {
        self.at.is_none_or(|at| now >= at)
    }
}

/// One thread's place in the box.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Member {
    turn: bool,
    #[serde(skip)]
    activity: Activity,
    /// Its checkout may hold something that is not at home.
    unsaved: bool,
    /// Somebody may have changed it past Kybern ([`Event::Touched`]).
    #[serde(default)]
    touched: bool,
    /// It was archived.
    leaving: bool,
    /// The user wants the box deleted even if this thread's work can't be saved.
    #[serde(default)]
    given_up: bool,
    save: Retry,
    quiet_since: DateTime<Utc>,
    last_used: DateTime<Utc>,
}

impl Member {
    fn new(now: DateTime<Utc>) -> Self {
        Self {
            turn: false,
            activity: Activity::default(),
            unsaved: false,
            touched: false,
            leaving: false,
            given_up: false,
            save: Retry::default(),
            quiet_since: now,
            last_used: now,
        }
    }

    fn used(&mut self, now: DateTime<Utc>) {
        (self.last_used, self.quiet_since) = (now, now);
    }

    fn at_rest(&self) -> bool {
        !self.turn && !self.unsaved
    }

    /// Whether nothing of it stands against deleting the box. One that can't be reached never says that a turn ended.
    fn may_go(&self) -> bool {
        self.given_up || self.at_rest()
    }
}

/// A box that was made before any thread needed it ([`super::ahead`]), until the first one is in it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Alone {
    /// When it came to be as it is now: it is unused from here on.
    pub since: DateTime<Utc>,
    /// It is being filled, so it neither sleeps nor goes by itself.
    pub making: bool,
    /// It has a rule of its own for how long it runs, and that says now ([`super::phone_host`]).
    pub over: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BoxLife {
    awake: bool,
    awake_since: DateTime<Utc>,
    /// When a person last did something in it, past Kybern.
    #[serde(default)]
    visited_at: Option<DateTime<Utc>>,
    /// The whole box is to go: the user asked, or nobody used it for [`UNUSED`].
    ending: bool,
    sleep_asked: bool,
    /// Not written down: after a restart its outcome is unknown.
    #[serde(skip)]
    in_flight: Option<Action>,
    /// For what concerns the box itself: waking, sleeping, removing, deleting.
    retry: Retry,
    threads: BTreeMap<ThreadId, Member>,
    /// Told before each step ([`Self::alone`]). Without it, a box without threads is one that all of them left.
    #[serde(skip)]
    alone: Option<Alone>,
}

impl BoxLife {
    pub fn new(now: DateTime<Utc>) -> Self {
        Self {
            awake: false,
            awake_since: now,
            visited_at: None,
            ending: false,
            sleep_asked: false,
            in_flight: None,
            retry: Retry::default(),
            threads: BTreeMap::new(),
            alone: None,
        }
    }

    /// Whether the box waits for its first thread.
    pub fn alone(&mut self, alone: Option<Alone>) {
        self.alone = alone;
    }

    /// Bring the threads in line with the ones that have a place in the box.
    pub fn members(&mut self, places: &[ThreadId], now: DateTime<Utc>) {
        self.threads.retain(|thread, _| places.contains(thread));
        for thread in places {
            self.threads.entry(*thread).or_insert_with(|| Member::new(now));
        }
    }

    /// What to write down: a save in flight counts as not done.
    pub fn to_store(&self) -> Self {
        let mut life = self.clone();
        if let Some(Action::Save(thread)) = life.in_flight.take()
            && let Some(member) = life.threads.get_mut(&thread)
        {
            member.unsaved = true;
        }
        life
    }

    /// The threads that have a place in the box: the ones "Delete sandbox" is about.
    pub fn threads(&self) -> impl Iterator<Item = ThreadId> + '_ {
        self.threads.keys().copied()
    }

    /// Whether the box was awake when it was last heard of.
    pub fn is_awake(&self) -> bool {
        self.awake
    }

    pub fn in_turn(&self, thread: ThreadId) -> bool {
        self.threads.get(&thread).is_some_and(|member| member.turn)
    }

    /// How many saves of a thread failed since the last one that worked.
    pub fn failures(&self, thread: ThreadId) -> u32 {
        self.threads.get(&thread).map_or(0, |member| member.save.failures)
    }

    /// How many deletions of the box failed since the last thing that worked.
    pub fn failures_of_box(&self) -> u32 {
        self.retry.failures
    }

    /// What is being done now.
    pub fn doing(&self) -> Option<Action> {
        self.in_flight
    }

    /// The threads with work that is not confirmed at home.
    pub fn unsaved(&self) -> Vec<ThreadId> {
        let saving = |thread| self.in_flight == Some(Action::Save(thread));
        self.threads.iter().filter(|(thread, member)| member.unsaved || saving(**thread)).map(|(thread, _)| *thread).collect()
    }

    /// Whether the whole box is to go, so no thread may join it.
    pub fn is_going(&self) -> bool {
        self.ending || self.in_flight == Some(Action::Delete) || self.alone.is_none() && self.threads.values().all(|member| member.leaving)
    }

    /// Whether a thread's place is to go once its work is saved.
    pub fn is_leaving(&self, thread: ThreadId) -> bool {
        self.is_going() || self.threads.get(&thread).is_some_and(|member| member.leaving)
    }

    /// Whether an agent, a person or a job works in the box, so the service must not put it to sleep.
    pub fn is_busy(&self) -> bool {
        let making = self.alone.is_some_and(|alone| alone.making);
        self.awake && (making || self.threads.values().any(|member| member.turn || member.activity.any()))
    }

    /// Whether a visit at this time is one that is not known yet, and not Kybern's own.
    pub fn is_new_visit(&self, at: DateTime<Utc>) -> bool {
        at - self.visited_at.map_or(self.awake_since, |known| known.max(self.awake_since)) > OWN_VISIT
    }

    /// Take in what happened at `now` and say what to do about it, if anything.
    pub fn step(&mut self, event: Event, now: DateTime<Utc>) -> Option<Action> {
        match event {
            Event::Tick | Event::Looked => {}
            Event::Awake => {
                (self.awake, self.awake_since) = (true, now);
                // What failed may have failed because it could not be reached.
                for member in self.threads.values_mut() {
                    member.save.at = None;
                }
            }
            Event::Asleep => {
                (self.awake, self.sleep_asked) = (false, false);
                for member in self.threads.values_mut() {
                    (member.turn, member.activity) = (false, Activity::default());
                }
            }
            // Whoever woke it may be about to use it.
            Event::Found => {
                self.visited_at = Some(now);
                self.threads.values_mut().for_each(|member| member.last_used = now);
            }
            Event::Visited(at) => {
                self.visited_at = self.visited_at.max(Some(at));
                self.threads.values_mut().for_each(|member| member.last_used = member.last_used.max(at));
                return None;
            }
            Event::SleepNow => self.sleep_asked = true,
            Event::GiveUp(thread) => {
                if let Some(member) = self.threads.get_mut(&thread) {
                    member.given_up = true;
                }
                return None;
            }
            Event::DeleteNow => {
                self.end();
                // The user waits for it, and may have added credit or a key since it failed.
                self.retry.at = None;
                // A save nobody waits for any more can take hours to fail.
                if let Some(Action::Save(thread)) = self.in_flight
                    && let Some(member) = self.threads.get_mut(&thread).filter(|member| member.given_up)
                {
                    member.unsaved = true;
                    self.in_flight = None;
                }
            }
            Event::Done => self.done(now),
            Event::Failed => self.failed(now),
            Event::Needed(thread)
            | Event::TurnStarted(thread)
            | Event::TurnEnded(thread)
            | Event::Rests(thread)
            | Event::Activity(thread, _)
            | Event::Changed(thread)
            | Event::Given(thread)
            | Event::Touched(thread)
            | Event::Archived(thread)
            | Event::Unarchived(thread) => {
                if let Event::Needed(_) = event {
                    (self.ending, self.sleep_asked) = (false, false);
                    self.threads.values_mut().for_each(|member| member.given_up = false);
                }
                let ending = self.ending;
                if let Some(member) = self.threads.get_mut(&thread) {
                    member.take(event, now);
                    member.unsaved |= ending && member.touched;
                }
                // One thread says nothing about the others, which are told next: [`Event::Looked`] decides.
                if let Event::Activity(..) | Event::Given(_) | Event::Touched(_) = event {
                    return None;
                }
            }
        }
        if self.in_flight.is_none() {
            self.in_flight = self.decide(now, event == Event::Looked);
            if let Some(Action::Save(thread)) = self.in_flight
                && let Some(member) = self.threads.get_mut(&thread)
            {
                // Anything that happens from here on is not part of this save.
                (member.unsaved, member.touched) = (false, false);
            }
            return self.in_flight;
        }
        None
    }

    /// The whole box is to go. What a terminal or a job writes shows only when it ends, so one that still runs has work
    /// to save.
    fn end(&mut self) {
        self.ending = true;
        for member in self.threads.values_mut().filter(|member| member.activity.any() || member.touched) {
            member.unsaved = true;
        }
    }

    fn done(&mut self, now: DateTime<Utc>) {
        match self.in_flight.take() {
            Some(Action::Save(thread)) => {
                if let Some(member) = self.threads.get_mut(&thread) {
                    member.save = Retry::default();
                }
                return;
            }
            Some(Action::Remove(thread)) => drop(self.threads.remove(&thread)),
            Some(Action::Sleep) => (self.awake, self.sleep_asked) = (false, false),
            Some(Action::Wake) => (self.awake, self.awake_since) = (true, now),
            _ => {}
        }
        self.retry = Retry::default();
    }

    fn failed(&mut self, now: DateTime<Utc>) {
        match self.in_flight.take() {
            Some(Action::Save(thread)) => {
                if let Some(member) = self.threads.get_mut(&thread) {
                    member.unsaved = true;
                    member.save.failed(now);
                }
            }
            _ => self.retry.failed(now),
        }
    }

    fn decide(&mut self, now: DateTime<Utc>, looked: bool) -> Option<Action> {
        let unused = match self.alone {
            // Its phone may be used every day.
            Some(alone) => !alone.making && now - self.visited_at.map_or(alone.since, |at| at.max(alone.since)) >= UNUSED,
            None => self.threads.values().all(|member| !member.turn && now - member.last_used >= UNUSED),
        };
        if !self.ending && unused {
            self.end();
        }
        let going = self.is_going();
        let may_try = self.retry.may_try(now);
        // Only the user's own "delete" makes a given-up thread one that may go; archiving the threads does not.
        let ending = self.ending;
        let may_go = |member: &Member| if ending { member.may_go() } else { member.at_rest() };
        if going && may_try && self.threads.values().all(may_go) {
            return Some(Action::Delete);
        }
        let due = |member: &Member| !may_go(member) && member.unsaved && !member.turn && member.save.may_try(now);
        let save = self.threads.iter().find(|(_, member)| due(member)).map(|(thread, _)| *thread);
        if !self.awake {
            // A checkout that is to be removed waits until something else wakes the box.
            return (save.is_some() && may_try).then_some(Action::Wake);
        }
        if let Some(thread) = save {
            return Some(Action::Save(thread));
        }
        if !may_try || self.alone.is_some_and(|alone| alone.making) {
            return None;
        }
        if !going && let Some((thread, _)) = self.threads.iter().find(|(_, member)| member.leaving && member.at_rest()) {
            return Some(Action::Remove(*thread));
        }
        let quiet =
            |member: &Member| !member.turn && (self.sleep_asked || (looked && !member.activity.any() && now - member.quiet_since >= IDLE));
        let safe = |member: &Member| !member.unsaved || member.save.failures >= SLEEP_ANYWAY;
        let left = self.visited_at.is_none_or(|at| now - at >= VISITOR_IDLE);
        let over = self.alone.is_some_and(|alone| alone.over);
        if !(self.sleep_asked || over || (left && now - self.awake_since >= IDLE))
            || !self.threads.values().all(|member| quiet(member) && safe(member))
        {
            return None;
        }
        let mut first = None;
        for (thread, member) in self.threads.iter_mut().filter(|(_, member)| member.touched) {
            (member.touched, member.unsaved) = (false, true);
            first = first.or(Some(*thread));
        }
        first.map(Action::Save).or(Some(Action::Sleep))
    }
}

impl Member {
    fn take(&mut self, event: Event, now: DateTime<Utc>) {
        match event {
            Event::Needed(_) => {
                self.used(now);
                self.leaving = false;
            }
            Event::TurnStarted(_) => {
                self.used(now);
                (self.turn, self.unsaved) = (true, true);
            }
            Event::Rests(_) if !self.turn => {}
            Event::TurnEnded(_) | Event::Rests(_) => {
                self.used(now);
                (self.turn, self.unsaved) = (false, true);
                // The save after a turn never waits for an earlier one's retry.
                self.save.at = None;
            }
            Event::Activity(_, activity) => {
                if activity.any() || self.activity.any() {
                    self.quiet_since = now;
                }
                // Whoever was in there may have written files. While they are, the next turn or their end saves them.
                if activity != self.activity {
                    self.unsaved = true;
                }
                if activity.by_user() {
                    self.last_used = now;
                }
                self.activity = activity;
            }
            Event::Changed(_) | Event::Given(_) => self.unsaved = true,
            Event::Touched(_) => (self.touched, self.unsaved) = (true, self.unsaved || self.leaving),
            Event::Archived(_) => {
                self.leaving = true;
                self.unsaved |= self.activity.any() || self.touched;
            }
            Event::Unarchived(_) => self.leaving = false,
            _ => {}
        }
    }
}

#[cfg(test)]
#[path = "life_tests.rs"]
mod tests;
