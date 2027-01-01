use super::*;
use uuid::Uuid;

const DAY: i64 = 24 * 60;
const A: ThreadId = Uuid::from_u128(1);
const B: ThreadId = Uuid::from_u128(2);
const JOB: Activity = Activity { terminals: 0, previews: 0, jobs: 1 };

fn at(minutes: i64) -> DateTime<Utc> {
    DateTime::<Utc>::UNIX_EPOCH + Duration::minutes(minutes)
}

/// Run one turn of a thread, up to its confirmed save.
fn turn(life: &mut BoxLife, thread: ThreadId, minute: i64) {
    assert_eq!(life.step(Event::TurnStarted(thread), at(minute)), None);
    assert_eq!(life.step(Event::TurnEnded(thread), at(minute)), Some(Action::Save(thread)));
    assert_eq!(life.unsaved(), [thread], "not before it is confirmed");
    assert_eq!(life.step(Event::Done, at(minute)), None);
    assert!(life.unsaved().is_empty());
}

/// An awake box whose threads each ran one turn, saved at minute 0.
fn idle(threads: &[ThreadId]) -> BoxLife {
    let mut life = BoxLife::new(at(0));
    life.members(threads, at(0));
    assert_eq!(life.step(Event::Awake, at(0)), None);
    for thread in threads {
        turn(&mut life, *thread, 0);
    }
    life
}

fn asleep(mut life: BoxLife) -> BoxLife {
    assert_eq!(life.step(Event::Looked, at(4)), None);
    assert_eq!(life.step(Event::Looked, at(5)), Some(Action::Sleep));
    assert_eq!(life.step(Event::Done, at(5)), None);
    life
}

#[test]
fn it_sleeps_after_five_quiet_minutes_and_waking_starts_them_again() {
    // After this machine slept or restarted, what it saw in the box before says nothing about now.
    assert_eq!(idle(&[A]).step(Event::Tick, at(30)), None);
    let mut life = asleep(idle(&[A]));
    assert_eq!(life.step(Event::Needed(A), at(60)), None, "waking it for a message is its worker's");
    assert_eq!(life.step(Event::Awake, at(61)), None);
    assert_eq!(life.step(Event::Looked, at(65)), None);
    assert_eq!(life.step(Event::Looked, at(66)), Some(Action::Sleep));
}

#[test]
fn one_busy_thread_keeps_the_box_awake_for_all() {
    let mut life = idle(&[A, B]);
    life.step(Event::TurnStarted(B), at(1));
    assert!(life.is_busy());
    assert_eq!(life.step(Event::Looked, at(30 * DAY)), None);
    assert_eq!(life.step(Event::TurnEnded(B), at(30 * DAY)), Some(Action::Save(B)));
    assert_eq!(life.step(Event::Done, at(30 * DAY)), None);
    assert_eq!(life.step(Event::Looked, at(30 * DAY + 4)), None);
    assert_eq!(life.step(Event::Looked, at(30 * DAY + 5)), Some(Action::Sleep));
}

#[test]
fn a_look_between_the_end_of_a_turn_and_the_threads_rest_does_not_hold_up_the_save() {
    let mut life = idle(&[A]);
    life.step(Event::TurnStarted(A), at(1));
    assert_eq!(life.step(Event::TurnEnded(A), at(2)), Some(Action::Save(A)));
    // The thread still says that it works.
    life.step(Event::TurnStarted(A), at(2));
    life.step(Event::Done, at(2));
    assert_eq!(life.step(Event::Rests(A), at(2)), Some(Action::Save(A)));
    assert_eq!(life.step(Event::Done, at(2)), None);
    assert_eq!(life.step(Event::Rests(A), at(3)), None, "it rested already");
}

#[test]
fn terminals_previews_and_jobs_of_any_thread_keep_it_awake_and_their_changes_are_saved() {
    for activity in [Activity { terminals: 1, ..Default::default() }, Activity { previews: 1, ..Default::default() }, JOB] {
        let mut life = idle(&[A, B]);
        assert_eq!(life.step(Event::Activity(B, activity), at(1)), None, "the others are told first");
        assert_eq!(life.step(Event::Looked, at(1)), Some(Action::Save(B)));
        life.step(Event::Done, at(1));
        life.step(Event::Activity(B, activity), at(30));
        assert_eq!(life.step(Event::Looked, at(30)), None, "not saved over and over");
        assert_eq!(life.step(Event::Looked, at(60)), None, "{activity:?}");
        assert!(life.is_busy());
        // What it did until it ended is saved too, and then the five minutes start.
        life.step(Event::Activity(B, Activity::default()), at(60));
        assert_eq!(life.step(Event::Looked, at(60)), Some(Action::Save(B)));
        life.step(Event::Done, at(60));
        assert_eq!(life.step(Event::Looked, at(64)), None);
        assert_eq!(life.step(Event::Looked, at(65)), Some(Action::Sleep));
    }
}

#[test]
fn archiving_the_only_thread_deletes_a_saved_box_without_waking_it() {
    let mut life = asleep(idle(&[A]));
    assert_eq!(life.step(Event::Archived(A), at(10)), Some(Action::Delete));
    assert!(life.is_going() && life.is_leaving(A));
}

#[test]
fn archiving_one_of_two_threads_removes_its_checkout_and_leaves_the_other_working() {
    let mut life = idle(&[A, B]);
    life.step(Event::TurnStarted(A), at(1));
    life.step(Event::TurnStarted(B), at(1));
    life.step(Event::Archived(A), at(2));
    assert_eq!(life.step(Event::Looked, at(2)), None, "its turn is still being stopped");
    assert_eq!(life.step(Event::TurnEnded(A), at(2)), Some(Action::Save(A)));
    assert_eq!((life.is_leaving(A), life.is_leaving(B)), (true, false));
    assert_eq!(life.step(Event::Done, at(2)), Some(Action::Remove(A)));
    assert_eq!(life.step(Event::Done, at(2)), None);
    assert_eq!(life.threads().collect::<Vec<_>>(), [B]);
    assert!(life.is_busy() && !life.is_going());
    // The last one takes the box with it.
    life.step(Event::Archived(B), at(3));
    assert_eq!(life.step(Event::TurnEnded(B), at(3)), Some(Action::Save(B)));
    assert_eq!(life.step(Event::Done, at(3)), Some(Action::Delete));
}

#[test]
fn a_checkout_in_a_sleeping_box_is_removed_when_something_else_wakes_it() {
    let mut life = asleep(idle(&[A, B]));
    assert_eq!(life.step(Event::Archived(A), at(10)), None);
    assert_eq!(life.step(Event::Needed(B), at(20)), None);
    assert_eq!(life.step(Event::Awake, at(20)), Some(Action::Remove(A)));
}

#[test]
fn fourteen_days_without_any_thread_used_delete_it_and_a_forgotten_job_is_no_use() {
    let mut life = asleep(idle(&[A, B]));
    assert_eq!(life.step(Event::Looked, at(14 * DAY - 1)), None);
    assert_eq!(life.step(Event::Looked, at(14 * DAY)), Some(Action::Delete));

    let mut life = asleep(idle(&[A, B]));
    life.step(Event::Needed(B), at(13 * DAY));
    life.step(Event::Awake, at(13 * DAY));
    turn(&mut life, B, 13 * DAY);
    assert_eq!(life.step(Event::Looked, at(14 * DAY)), Some(Action::Sleep), "one thread was used yesterday");

    let mut life = idle(&[A]);
    life.step(Event::Activity(A, JOB), at(DAY));
    assert_eq!(life.step(Event::Looked, at(DAY)), Some(Action::Save(A)));
    life.step(Event::Done, at(DAY));
    assert_eq!(life.step(Event::Looked, at(14 * DAY)), Some(Action::Save(A)), "what the job wrote since then");
    assert_eq!(life.step(Event::Done, at(14 * DAY)), Some(Action::Delete));
}

/// Two threads with unsaved work and a save of the first that hangs, in a box the user wants deleted.
fn stuck() -> BoxLife {
    let mut life = idle(&[A, B]);
    life.step(Event::TurnStarted(A), at(1));
    life.step(Event::TurnStarted(B), at(1));
    assert_eq!(life.step(Event::TurnEnded(A), at(1)), Some(Action::Save(A)));
    life.step(Event::DeleteNow, at(1));
    life
}

#[test]
fn only_what_the_user_gave_up_is_deleted_unsaved() {
    // One of two: the other's turn ends and is saved first.
    let mut life = stuck();
    assert_eq!(life.step(Event::GiveUp(A), at(2)), None);
    assert_eq!(life.step(Event::DeleteNow, at(2)), None, "the save of A is not waited for any more");
    assert_eq!((life.doing(), life.unsaved()), (None, vec![A, B]));
    assert_eq!(life.step(Event::TurnEnded(B), at(3)), Some(Action::Save(B)));
    assert_eq!(life.step(Event::Failed, at(3)), None);
    assert_eq!(life.step(Event::Looked, at(4)), Some(Action::Save(B)));
    assert_eq!(life.step(Event::Done, at(4)), Some(Action::Delete));

    // Both, although neither the save nor the turn ever ends. A deletion that fails is tried at once when asked again.
    let mut life = stuck();
    life.step(Event::GiveUp(A), at(2));
    life.step(Event::GiveUp(B), at(2));
    assert_eq!(life.step(Event::DeleteNow, at(2)), Some(Action::Delete));
    assert_eq!(life.step(Event::Failed, at(2)), None);
    assert_eq!(life.step(Event::DeleteNow, at(2)), Some(Action::Delete));

    // A reply takes it all back, also for the next deletion.
    life.step(Event::Failed, at(3));
    life.step(Event::Needed(A), at(3));
    life.step(Event::TurnEnded(A), at(3));
    life.step(Event::TurnEnded(B), at(3));
    let done = drive(&mut life, 4, 7 * DAY, Some(A));
    life.step(Event::DeleteNow, at(4 + 7 * DAY));
    let more = drive(&mut life, 5 + 7 * DAY, 7 * DAY, Some(A));
    assert!(!done.contains(&Action::Delete) && !more.contains(&Action::Delete), "{done:?} {more:?}");
}

#[test]
fn giving_work_up_without_deleting_the_box_changes_nothing() {
    let mut life = idle(&[A]);
    life.step(Event::TurnStarted(A), at(1));
    life.step(Event::TurnEnded(A), at(1));
    life.step(Event::GiveUp(A), at(1));
    life.step(Event::Archived(A), at(1));
    let done = drive(&mut life, 2, 7 * DAY, Some(A));
    assert!(!done.contains(&Action::Delete), "{done:?}");
}

#[test]
fn what_a_terminal_still_writes_is_saved_before_the_box_goes() {
    let mut life = idle(&[A]);
    life.step(Event::Activity(A, Activity { terminals: 1, ..Default::default() }), at(1));
    assert_eq!(life.step(Event::Looked, at(1)), Some(Action::Save(A)));
    life.step(Event::Done, at(1));
    assert_eq!(life.step(Event::DeleteNow, at(9)), Some(Action::Save(A)));
    assert_eq!(life.step(Event::Done, at(9)), Some(Action::Delete));
}

/// Drive a box for `minutes`, with saves of `failing` failing and everything else working. Returns what was done.
fn drive(life: &mut BoxLife, from: i64, minutes: i64, failing: Option<ThreadId>) -> Vec<Action> {
    let mut done = Vec::new();
    for minute in from..from + minutes {
        let action = life.in_flight;
        let event = match action {
            Some(Action::Save(thread)) if Some(thread) == failing => Event::Failed,
            Some(_) => Event::Done,
            None => Event::Looked,
        };
        done.extend(life.step(event, at(minute)));
        if action == Some(Action::Wake) {
            done.extend(life.step(Event::Awake, at(minute)));
        }
    }
    done
}

#[test]
fn one_failed_save_out_of_two_keeps_the_box_and_is_tried_again_until_it_works() {
    let mut life = idle(&[A, B]);
    life.step(Event::TurnStarted(A), at(1));
    life.step(Event::TurnStarted(B), at(1));
    life.step(Event::DeleteNow, at(1));
    assert_eq!(life.threads().count(), 2, "both are named in the confirmation");
    life.step(Event::TurnEnded(A), at(2));
    life.step(Event::TurnEnded(B), at(2));
    let done = drive(&mut life, 3, 7 * DAY, Some(B));
    assert!(!done.contains(&Action::Delete));
    assert_eq!(life.unsaved(), [B]);
    let tries = done.iter().filter(|action| **action == Action::Save(B)).count();
    assert!((10..40).contains(&tries), "tried again with growing waits: {tries}");
    assert!(done.contains(&Action::Sleep), "it does not stay awake for a save that keeps failing");
    let done = drive(&mut life, 3 + 7 * DAY, 2 * DAY, None);
    assert!(done.contains(&Action::Save(B)) && done.contains(&Action::Delete), "{done:?}");
}

#[test]
fn work_done_during_a_save_is_not_taken_as_saved() {
    let mut life = idle(&[A]);
    life.step(Event::TurnStarted(A), at(1));
    assert_eq!(life.step(Event::TurnEnded(A), at(1)), Some(Action::Save(A)));
    // The next message goes in at once, while that save runs.
    life.step(Event::Needed(A), at(1));
    life.step(Event::TurnStarted(A), at(1));
    life.step(Event::DeleteNow, at(1));
    assert_eq!(life.step(Event::Done, at(2)), None);
    assert_eq!(life.unsaved(), [A]);
    assert_eq!(life.step(Event::TurnEnded(A), at(3)), Some(Action::Save(A)));
    assert_eq!(life.step(Event::Done, at(3)), Some(Action::Delete));
}

#[test]
fn a_reply_calls_off_a_deletion_that_has_not_begun() {
    let mut life = idle(&[A]);
    life.step(Event::TurnStarted(A), at(1));
    life.step(Event::TurnEnded(A), at(1));
    life.step(Event::Archived(A), at(1));
    assert!(life.is_going());
    life.step(Event::Needed(A), at(1));
    assert_eq!(life.step(Event::Done, at(1)), None, "saved, and kept");
    assert!(!life.is_going());
}

#[test]
fn work_that_ended_while_nobody_was_connected_is_saved_even_from_a_sleeping_box() {
    let mut life = idle(&[A]);
    life.step(Event::TurnStarted(A), at(1));
    // The service put it to sleep long after the turn ended there, and only that is known here.
    assert_eq!(life.step(Event::Asleep, at(600)), Some(Action::Wake));
    assert_eq!(life.step(Event::Awake, at(600)), None, "seen first by the worker that wakes it");
    assert_eq!(life.step(Event::Done, at(600)), Some(Action::Save(A)));

    // One that can't be reached is not asked every minute, and at once when it is back.
    life.step(Event::Failed, at(601));
    life.step(Event::Looked, at(602));
    life.step(Event::Failed, at(602));
    assert_eq!(life.step(Event::Looked, at(603)), None);
    assert_eq!(life.step(Event::Awake, at(603)), Some(Action::Save(A)));
}

#[test]
fn a_restart_during_a_save_saves_again() {
    let mut life = idle(&[A]);
    life.step(Event::TurnStarted(A), at(1));
    life.step(Event::TurnEnded(A), at(1));
    let mut life: BoxLife = serde_json::from_str(&serde_json::to_string(&life.to_store()).unwrap()).unwrap();
    assert_eq!(life.step(Event::Archived(A), at(2)), Some(Action::Save(A)));
}

#[test]
fn asked_to_sleep_it_finishes_the_work_first() {
    let mut life = idle(&[A, B]);
    life.step(Event::TurnStarted(B), at(1));
    assert_eq!(life.step(Event::SleepNow, at(1)), None);
    assert_eq!(life.step(Event::TurnEnded(B), at(2)), Some(Action::Save(B)));
    assert_eq!(life.step(Event::Done, at(2)), Some(Action::Sleep));
}

#[test]
fn a_deletion_that_fails_is_tried_again_later() {
    let mut life = asleep(idle(&[A]));
    assert_eq!(life.step(Event::DeleteNow, at(10)), Some(Action::Delete));
    assert_eq!(life.step(Event::Failed, at(10)), None);
    assert_eq!(life.step(Event::Looked, at(11)), Some(Action::Delete));
}

#[test]
fn a_box_that_was_given_a_message_may_hold_work_that_was_never_heard_of() {
    let mut life = idle(&[A]);
    assert_eq!(life.step(Event::Given(A), at(1)), None);
    assert_eq!(life.unsaved(), [A]);
    assert_eq!(life.step(Event::DeleteNow, at(1)), Some(Action::Save(A)));
}

#[test]
fn a_person_in_the_box_keeps_it_on_until_a_quarter_of_an_hour_after_they_left() {
    let mut life = asleep(idle(&[A]));
    assert_eq!(life.step(Event::Found, at(60)), None);
    assert_eq!(life.step(Event::Awake, at(60)), None);
    assert_eq!(life.step(Event::Looked, at(74)), None, "whoever woke it may still come");
    // They do.
    assert!(!life.is_new_visit(at(60)) && life.is_new_visit(at(74)));
    assert_eq!(life.step(Event::Visited(at(74)), at(74)), None);
    assert_eq!(life.step(Event::Looked, at(88)), None);
    assert_eq!(life.step(Event::Looked, at(89)), Some(Action::Sleep));
}

#[test]
fn asked_to_sleep_it_does_not_wait_for_a_person_and_kyberns_own_command_is_none() {
    let mut life = asleep(idle(&[A]));
    life.step(Event::Awake, at(60));
    assert!(!life.is_new_visit(at(60) - Duration::seconds(5)) && !life.is_new_visit(at(60) + Duration::seconds(20)));
    life.step(Event::Visited(at(61)), at(61));
    assert_eq!(life.step(Event::SleepNow, at(61)), Some(Action::Sleep));
}

#[test]
fn what_a_person_may_have_changed_is_saved_before_the_box_sleeps_and_not_sooner() {
    let mut life = idle(&[A, B]);
    for thread in [A, B] {
        assert_eq!(life.step(Event::Touched(thread), at(1)), None);
    }
    life.step(Event::Visited(at(1)), at(1));
    assert_eq!(life.step(Event::Looked, at(15)), None);
    assert!(life.unsaved().is_empty(), "nothing says that they changed anything");
    assert_eq!(life.step(Event::Looked, at(16)), Some(Action::Save(A)));
    assert_eq!(life.step(Event::Done, at(16)), Some(Action::Save(B)));
    assert_eq!(life.step(Event::Done, at(16)), None);
    assert_eq!(life.step(Event::Looked, at(16)), Some(Action::Sleep), "once");

    // And before it is deleted.
    let mut life = idle(&[A]);
    life.step(Event::Touched(A), at(1));
    assert_eq!(life.step(Event::DeleteNow, at(2)), Some(Action::Save(A)));
}

#[test]
fn a_box_without_a_thread_yet_is_filled_in_peace_then_sleeps_and_goes_when_nobody_uses_it() {
    let alone = |since: i64, making: bool| Some(Alone { since: at(since), making, over: false });
    let mut life = BoxLife::new(at(0));
    life.members(&[], at(0));
    life.alone(alone(0, true));
    assert_eq!(life.step(Event::Awake, at(0)), None);
    assert!(life.is_busy() && !life.is_going());
    assert_eq!(life.step(Event::Tick, at(30 * DAY)), None, "however long it takes");
    life.alone(alone(30 * DAY, false));
    assert!(!life.is_busy());
    assert_eq!(life.step(Event::SleepNow, at(30 * DAY)), Some(Action::Sleep));
    assert_eq!(life.step(Event::Done, at(30 * DAY)), None);
    assert_eq!(life.step(Event::Tick, at(44 * DAY - 1)), None);

    // With a thread it is like any other box.
    let mut used = life.clone();
    used.members(&[A], at(40 * DAY));
    used.alone(None);
    assert_eq!(used.step(Event::Tick, at(44 * DAY)), None);
    assert_eq!(used.step(Event::Archived(A), at(44 * DAY)), Some(Action::Delete));

    assert_eq!(life.step(Event::Tick, at(44 * DAY)), Some(Action::Delete));
}

#[test]
fn a_mac_that_is_not_needed_any_more_stops_at_once() {
    let mut life = BoxLife::new(at(0));
    life.alone(Some(Alone { since: at(0), making: true, over: false }));
    assert_eq!(life.step(Event::Awake, at(0)), None);
    life.step(Event::Visited(at(60)), at(60));
    life.alone(Some(Alone { since: at(0), making: false, over: true }));
    assert_eq!(life.step(Event::Tick, at(61)), Some(Action::Sleep), "nobody has to have looked at it");
}

#[test]
fn a_box_without_a_thread_whose_phone_is_used_stays() {
    let mut life = BoxLife::new(at(0));
    life.alone(Some(Alone { since: at(0), making: false, over: false }));
    life.step(Event::Visited(at(10 * DAY)), at(10 * DAY));
    assert_eq!(life.step(Event::Tick, at(20 * DAY)), None, "used ten days ago");
    assert_eq!(life.step(Event::Tick, at(24 * DAY)), Some(Action::Delete));
}
