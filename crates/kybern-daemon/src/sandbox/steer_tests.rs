//! What another agent, or Kybern itself, puts into the running turn of a thread in a sandbox.

use std::sync::atomic::{AtomicBool, Ordering};

use kybern_drivers::SteerOutcome;

use super::*;

impl Caller {
    /// Steer a message into a thread, as the caller's agent does.
    async fn steers(&self, id: ThreadId, body: &str, purpose: &str) -> Value {
        let send = json!({ "thread_id": id, "body": body, "purpose": purpose, "delivery": "steer" });
        self.tool("kybern_thread_send", send).await.unwrap()
    }

    /// A thread of the user that works in a sandbox until the test opens `gate`.
    async fn busy(&self, gate: &str) -> ThreadId {
        let id = self.world.thread(&format!("say started\nwait {gate}\nsay done")).await;
        self.world.service.script.reached(gate).await;
        self.world.until("it works", id, |got| said(got) == ["started"]).await;
        id
    }
}

impl World {
    /// What `kybern messages list` says about a message.
    async fn message_state(&self, id: ThreadId, message: &Value) -> String {
        let listed = self.call("threads.messages.list", json!({ "thread_id": id })).await;
        let one = listed["messages"].as_array().unwrap().iter().find(|one| &one["id"] == message).expect("the message").clone();
        one["state"].as_str().unwrap().into()
    }

    /// How often agents in boxes read this.
    fn times_read(&self, text: &str) -> usize {
        self.service.script.asked().iter().filter(|asked| asked.contains(text)).count()
    }

    fn turns(&self, id: ThreadId) -> usize {
        let events = self.home.state.store.events_for_thread(id).unwrap();
        events.iter().filter(|event| matches!(event.payload, EventPayload::TurnStarted { .. })).count()
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_message_of_another_thread_goes_into_the_running_turn() {
    let caller = Caller::new("allowed").await;
    let world = &caller.world;
    let id = caller.busy("gate").await;
    let sent = caller.steers(id, "the other way", "message").await;
    assert_eq!((&sent["delivered_as"], &sent["state"]), (&json!("steered"), &json!("steered")), "{sent}");
    assert_eq!(world.times_read("the other way"), 1, "while the turn still runs");
    // Its conversation says who sent it, here and there.
    let from = |got: &ThreadsGetResult| {
        got.transcript.iter().any(|entry| {
            matches!(entry, TranscriptEntry::User { message, .. } if matches!(message.parts.as_slice(),
                [ContentPart::ThreadMessage { from_thread_id, .. }] if *from_thread_id == Some(caller.id)))
        })
    };
    world.until("it is in the conversation", id, from).await;
    world.eventually("nothing waits", async || world.waiting(id) == 0).await;

    // A question is answered by the turn that took it.
    let asked = caller.steers(id, "which way?", "question").await;
    assert_eq!(asked["delivered_as"], "steered", "{asked}");
    world.service.script.open("gate");
    world.says(id, "done").await;
    caller.here.open("caller");
    world.eventually("the answer comes back", async || caller.here.asked().iter().any(|text| text.contains("done"))).await;
    assert_eq!(world.message_state(id, &asked["message_id"]).await, "answered");
    assert_eq!((world.turns(id), world.times_read("which way?")), (1, 1));
}

/// The box takes the message, and the connection ends before this machine hears of it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_steer_whose_answer_was_lost_arrives_once() {
    let mut caller = Caller::new("allowed").await;
    for restarts in [false, true] {
        let gate = format!("gate {restarts}");
        let id = caller.busy(&gate).await;
        let wire = caller.world.service.wire(caller.world.box_of(id).await);
        let (lost, cut) = (AtomicBool::new(false), wire.clone());
        wire.tamper(move |frame| {
            // The answer or the event, whichever is first.
            let took = frame["params"]["event"]["kind"] == "message_steered" || !frame["result"]["message_id"].is_null();
            if took && !lost.swap(true, Ordering::SeqCst) {
                cut.refuse(true);
                cut.cut();
            }
            if lost.load(Ordering::SeqCst) { Vec::new() } else { vec![frame] }
        });
        let sent = caller.steers(id, &format!("turn {restarts}"), "message").await;
        assert_eq!(sent["delivered_as"], "queued", "nobody knows better yet: {sent}");
        assert_eq!(caller.world.waiting(id), 1, "so it is kept");
        if restarts {
            caller.world.restart_home().await;
        }
        wire.behave();
        wire.refuse(false);
        let world = &caller.world;
        world.eventually("it left the queue", async || world.waiting(id) == 0).await;
        assert_eq!(world.message_state(id, &sent["message_id"]).await, "steered");
        world.service.script.open(&gate);
        world.says(id, "done").await;
        assert_eq!((world.times_read(&format!("turn {restarts}")), world.turns(id)), (1, 1));
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn what_can_not_be_steered_waits_in_the_queue() {
    let caller = Caller::new("allowed").await;
    let world = &caller.world;
    let id = caller.busy("gate").await;
    let wire = world.service.wire(world.box_of(id).await);
    wire.refuse(true);
    wire.cut();
    let sandboxes = world.home.state.sandboxes.clone();
    eventually("the connection is down", WAIT, || !matches!(&*sandboxes.place(id).unwrap().ready.borrow(), Ready::Up(_))).await;
    let sent = caller.steers(id, "say unreachable", "message").await;
    assert_eq!((&sent["delivered_as"], world.waiting(id)), (&json!("queued"), 1), "{sent}");
    wire.refuse(false);
    world.service.script.open("gate");
    world.eventually("it has its own turn", async || world.turns(id) == 2).await;
    world.until("it rests", id, |got| got.thread.status == ThreadStatus::Idle).await;
    assert_eq!(world.message_state(id, &sent["message_id"]).await, "delivered");

    // The turn ended in the box, and this machine doesn't know that yet.
    world
        .home
        .state
        .orchestrator
        .update_sandbox(id, |thread| {
            thread.status = ThreadStatus::Running;
            true
        })
        .unwrap();
    let late = caller.steers(id, "say too late", "message").await;
    assert_eq!(late["delivered_as"], "queued", "{late}");
    world.eventually("it has its own turn", async || world.turns(id) == 3).await;
    world.until("it rests", id, |got| got.thread.status == ThreadStatus::Idle).await;
    assert_eq!((world.times_read("unreachable"), world.times_read("too late"), world.waiting(id)), (1, 1, 0));
}

/// A box takes every steer for the user's, who may restart the turn with it on another model.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_message_does_not_interrupt_a_turn_whose_model_was_changed() {
    let caller = Caller::new("allowed").await;
    let world = &caller.world;
    let id = caller.busy("gate").await;
    world.call("threads.update", json!({ "thread_id": id, "model": "opus" })).await;
    let sent = caller.steers(id, "say afterwards", "message").await;
    assert_eq!(sent["delivered_as"], "queued", "{sent}");
    world.service.script.open("gate");
    world.says(id, "done").await;
    world.eventually("it has its own turn", async || world.turns(id) == 2).await;
    world.until("it rests", id, |got| got.thread.status == ThreadStatus::Idle).await;
    let interrupted =
        |event: &ThreadEvent| matches!(event.payload, EventPayload::TurnCompleted { stop_reason: StopReason::Interrupted, .. });
    assert!(!world.home.state.store.events_for_thread(id).unwrap().iter().any(interrupted));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_steer_that_the_agent_gives_back_is_queued_again_and_still_answered() {
    let caller = Caller::new("allowed").await;
    let world = &caller.world;
    let id = caller.busy("gate").await;
    world.service.script.keeps_steers();
    let asked = caller.steers(id, "say later", "question").await;
    assert_eq!(asked["delivered_as"], "steered", "{asked}");
    assert_eq!(world.waiting(id), 1, "until its agent has read it");
    world.service.script.settles_steers(SteerOutcome::RevertToFollowup).await;
    let message = &asked["message_id"];
    world.eventually("it says so", async || world.message_state(id, message).await == "queued").await;
    world.service.script.open("gate");
    world.eventually("it is answered", async || world.message_state(id, message).await == "answered").await;
    assert_eq!((world.turns(id), world.times_read("say later")), (2, 1));
    let answers = world.home.state.store.thread_message_find_reply(message.as_str().unwrap().parse().unwrap()).unwrap().unwrap();
    assert!(answers.body.starts_with("heard:"), "by the turn that read it: {answers:?}");
}

/// Its box has it, and nothing says so yet: it is given to the box again with everything else that waits.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_steer_that_the_agent_has_not_read_yet_is_not_queued_in_the_box_as_well() {
    let caller = Caller::new("allowed").await;
    let world = &caller.world;
    let id = caller.busy("gate").await;
    let there = world.service.daemon(world.box_of(id).await).await.unwrap();
    world.service.script.keeps_steers();
    let sent = caller.steers(id, "the other way", "message").await;
    assert_eq!(sent["delivered_as"], "steered", "{sent}");
    world.service.wire(world.box_of(id).await).cut();
    world.send(id, "say next").await;
    let in_box = || there.store.queue_list(Some(id)).unwrap().into_iter().map(|message| message.message.plain_text()).collect::<Vec<_>>();
    eventually("the box has the later one", WAIT, || in_box().contains(&"say next".to_string())).await;
    assert_eq!(in_box(), ["say next"]);
    world.service.script.settles_steers(SteerOutcome::Delivered).await;
    world.eventually("only that one waits", async || world.waiting(id) == 1).await;
    world.service.script.open("gate");
    world.says(id, "next").await;
    assert_eq!(world.turns(id), 2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_question_to_a_sandbox_is_answered_after_this_machine_restarted() {
    let mut caller = Caller::new("allowed").await;
    let id = caller.busy("gate").await;
    let asked = caller.steers(id, "which way?", "question").await;
    caller.world.eventually("its agent has it", async || caller.world.waiting(id) == 0).await;
    caller.world.restart_home().await;
    let world = &caller.world;
    world.service.script.open("gate");
    world.says(id, "done").await;
    let answer = || world.home.state.store.thread_message_find_reply(asked["message_id"].as_str().unwrap().parse().unwrap()).unwrap();
    world.eventually("the answer comes back", async || answer().is_some()).await;
    assert_eq!(answer().unwrap().body, "done");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_message_that_is_removed_from_the_queue_is_dismissed_wherever_it_waited() {
    let caller = Caller::new("allowed").await;
    let world = &caller.world;
    let id = caller.busy("gate").await;
    let there = world.service.daemon(world.box_of(id).await).await.unwrap();
    let send = async |body: &str| {
        let sent = caller.tool("kybern_thread_send", json!({ "thread_id": id, "body": body })).await.unwrap();
        assert_eq!(sent["delivered_as"], "queued", "{sent}");
        sent["message_id"].clone()
    };
    let remove = |message: &Value| world.call("queue.remove", json!({ "thread_id": id, "id": message }));
    let in_box = send("say one").await;
    eventually("the box has it", WAIT, || there.store.queue_list(Some(id)).unwrap().len() == 1).await;
    remove(&in_box).await;
    world.eventually("it left the queue here", async || world.waiting(id) == 0).await;
    world.eventually("it is dismissed", async || world.message_state(id, &in_box).await == "dismissed").await;

    let wire = world.service.wire(world.box_of(id).await);
    wire.refuse(true);
    wire.cut();
    let sandboxes = world.home.state.sandboxes.clone();
    eventually("the connection is down", WAIT, || !matches!(&*sandboxes.place(id).unwrap().ready.borrow(), Ready::Up(_))).await;
    let here = send("say two").await;
    remove(&here).await;
    assert_eq!(world.message_state(id, &here).await, "dismissed");
}

/// The results of an agent that a thread in a sandbox started.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn results_go_into_the_running_turn_of_a_parent_in_a_sandbox_once_each() {
    let caller = Caller::new("allowed").await;
    let world = &caller.world;
    let parent = caller.busy("gate").await;
    let results =
        || world.service.script.asked().into_iter().filter(|text| text.contains("did ") && !text.contains("say did")).collect::<Vec<_>>();
    let starts = async |name: &str| {
        let task = json!({ "task": format!("wait {name}\nsay did {name}") });
        world.service.script.tool(parent, DELEGATE, task).await.unwrap();
        world.service.script.reached(name).await;
        world.service.script.open(name);
    };
    starts("one").await;
    world.eventually("the running turn has it", async || results().len() == 1).await;
    world.eventually("nothing waits", async || world.waiting(parent) == 0).await;
    assert_eq!(world.turns(parent), 1);

    // These can't be steered. The box has the first one in its queue when the second comes.
    world.call("threads.update", json!({ "thread_id": parent, "model": "opus" })).await;
    let there = world.service.daemon(world.box_of(parent).await).await.unwrap();
    for (waiting, name) in [(1, "two"), (2, "three")] {
        starts(name).await;
        eventually("the box has it", WAIT, || there.store.queue_list(Some(parent)).unwrap().len() == waiting).await;
    }
    world.service.script.open("gate");
    world.eventually("it read all of them", async || world.turns(parent) == 3).await;
    world.until("it rests", parent, |got| got.thread.status == ThreadStatus::Idle).await;
    for name in ["did one", "did two", "did three"] {
        assert_eq!(results().iter().filter(|text| text.contains(name)).count(), 1, "{name}: {:?}", results());
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_question_of_an_agent_goes_into_the_running_turn_of_a_parent_in_a_sandbox() {
    let caller = Caller::new("allowed").await;
    let world = &caller.world;
    let parent = caller.busy("gate").await;
    let uses = async |id: ThreadId, name: &str, arguments: Value| world.service.script.tool(id, name, arguments).await.unwrap();
    let child = uses(parent, DELEGATE, json!({ "task": "wait child" })).await;
    world.service.script.reached("child").await;
    let question = json!({ "questions": [{ "question": "Which colour?", "options": [{ "label": "Red" }, { "label": "Blue" }] }] });
    let asks = uses(child["thread_id"].as_str().unwrap().parse().unwrap(), "kybern_ask_user", question);
    let told = world.eventually("its parent is told", async || world.times_read("is waiting on a question") == 1);
    tokio::select! {
        answered = asks => panic!("nobody answered: {answered}"),
        () = told => {}
    }
    world.eventually("nothing waits", async || world.waiting(parent) == 0).await;
    assert_eq!(world.turns(parent), 1);
}
