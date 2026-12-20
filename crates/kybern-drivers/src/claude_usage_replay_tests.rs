//! Replays of real Claude Code 2.1.337 runs (haiku, `--include-partial-messages`), reduced by hand to the
//! frames usage is read from. The numbers asserted are Claude Code's own: each `result`'s `usage`,
//! `model_usage_since_last_result` and `total_cost_usd`.

use super::*;
use kybern_protocol::{CostSource, OtherTokenUsage, TurnUsage, TurnUsageStatus};

const FRESH: &str = include_str!("../tests/fixtures/claude-usage-fresh.ndjson");
const RESUMED: &str = include_str!("../tests/fixtures/claude-usage-resumed.ndjson");
const SUBAGENT: &str = include_str!("../tests/fixtures/claude-usage-subagent.ndjson");
const FAILED: &str = include_str!("../tests/fixtures/claude-usage-failed.ndjson");

fn session() -> (Arc<ClaudeSession>, mpsc::Receiver<DriverEvent>) {
    let child = Arc::new(NdjsonChild::spawn(crate::test_process::echo()).unwrap());
    let (events, rx) = mpsc::channel(1024);
    let session = Arc::new(ClaudeSession {
        child: child.clone(),
        events,
        pending_control: Mutex::new(HashMap::new()),
        pending_permissions: Mutex::new(HashMap::new()),
        state: Mutex::new(TurnState::default()),
        child_inbox: Mutex::new(ChildInbox::default()),
        session_id: Mutex::new("session-1".into()),
        catalog: None,
        decline_resume_prompt: false,
        _native_mcp_config: None,
        context_checkpoints: Default::default(),
    });
    (session, rx)
}

async fn replay(frames: &str, resumed: bool, edit: impl Fn(&mut Value)) -> Vec<DriverEvent> {
    let (session, mut rx) = session();
    let child = session.child.clone();
    if resumed {
        session.state.lock().await.ledger_baseline = crate::claude_tokens::LedgerBaseline::unknown();
    }
    for line in frames.lines() {
        let mut frame: Value = serde_json::from_str(line).unwrap();
        edit(&mut frame);
        session.handle_frame(frame).await;
    }
    let mut seen = Vec::new();
    while let Ok(event) = rx.try_recv() {
        seen.push(event);
    }
    child.kill().await;
    seen
}

/// Each turn's record, with the context the meter showed when it ended.
fn turns_of(events: &[DriverEvent]) -> Vec<(TurnUsage, Option<(u64, u64)>)> {
    let mut context = None;
    let mut out = Vec::new();
    for event in events {
        match event {
            DriverEvent::UsageUpdated(usage) => {
                if let Some(meter) = &usage.context {
                    context = Some((meter.used_tokens, meter.window_tokens));
                }
            }
            DriverEvent::TurnCompleted { turn_usage, cost_usd, usage, .. } => {
                let turn_usage = turn_usage.clone().expect("every Claude turn carries its record");
                assert_eq!(*cost_usd, None, "Claude Code's cost is a reference, never the cost");
                assert_eq!(*usage, turn_usage.legacy());
                out.push((turn_usage, context));
            }
            DriverEvent::TurnFailed { turn_usage, .. } => out.push((turn_usage.clone().expect("a failed turn keeps its usage"), context)),
            _ => {}
        }
    }
    out
}

fn tokens(usage: &TurnUsage) -> (u64, u64, u64, u64) {
    (usage.input_tokens.unwrap(), usage.cached_input_tokens.unwrap(), usage.cache_creation_tokens.unwrap(), usage.output_tokens.unwrap())
}

fn cost(usage: &TurnUsage) -> Option<(f64, CostSource)> {
    usage.reported_cost.map(|cost| (cost.usd, cost.source))
}

fn close(left: Option<(f64, CostSource)>, right: (f64, CostSource)) -> bool {
    left.is_some_and(|(usd, source)| (usd - right.0).abs() < 1e-12 && source == right.1)
}

#[tokio::test]
async fn complete_turns_count_exactly_what_claude_reported() {
    let turns = turns_of(&replay(FRESH, false, |_| {}).await);
    assert_eq!(turns.len(), 2);
    let (first, _) = &turns[0];
    assert_eq!(first.status, TurnUsageStatus::Complete);
    // `result.usage`: 2 uncached, 31,997 read, 13,737 written (all for an hour), 4 out.
    assert_eq!(tokens(first), (2 + 31_997 + 13_737, 31_997, 13_737, 4));
    assert_eq!(first.cache_creation_1h_tokens, Some(13_737));
    assert_eq!((first.model_calls, first.speed.as_deref()), (Some(1), Some("standard")));
    assert_eq!(first.models, ["claude-haiku-5-5"]);
    // The title request Claude Code ran on the side is in its ledger, not in `result.usage`.
    assert_eq!(first.other_usage, Some(OtherTokenUsage { input_tokens: 1_174, output_tokens: 12 }));
    assert!(close(cost(first), (0.00319297, CostSource::ClaudeResultLedger)));
    let ledger = &first.model_usage[0];
    assert_eq!((ledger.model.as_str(), ledger.input_tokens, ledger.output_tokens), ("claude-haiku-5-5", 1_176 + 31_997 + 13_737, 16));

    let (second, context) = &turns[1];
    assert_eq!(tokens(second), (2 + 45_733 + 11_294, 45_733, 11_294, 4));
    assert_eq!(second.other_usage, None);
    assert!(close(cost(second), (0.00271833, CostSource::ClaudeResultLedger)));
    // The meter is the last request: its input with cache, and its output, against the reported window.
    assert_eq!(*context, Some((2 + 45_733 + 11_294 + 4, 1_000_000)));
}

/// Claude Code restores `total_cost_usd` and `modelUsage` on `--resume`: the first result of the resumed
/// process reported $0.00675, the $0.00591 the session had spent before plus this turn's $0.00084.
#[tokio::test]
async fn a_resumed_process_does_not_count_earlier_turns_again() {
    let turns = turns_of(&replay(RESUMED, true, |_| {}).await);
    assert_eq!(turns.len(), 5, "a turn, /compact, a turn, /clear, a turn");
    assert!(close(cost(&turns[0].0), (0.00084016, CostSource::ClaudeResultLedger)));
    assert_eq!(tokens(&turns[0].0), (2 + 57_026 + 1_341, 57_026, 1_341, 3));

    // `/compact` runs no request of the main agent's: the summary's tokens are other work.
    let (compact, context) = &turns[1];
    assert_eq!((compact.status, compact.input_tokens, compact.output_tokens), (TurnUsageStatus::Complete, Some(0), Some(0)));
    assert_eq!(compact.other_usage, Some(OtherTokenUsage { input_tokens: 2_160 + 58_366 + 3, output_tokens: 997 }));
    assert_eq!(*context, Some((12_722, 1_000_000)), "the meter shows the summary's size");

    // `/clear` empties the context and sets Claude Code's totals back to zero.
    let (clear, context) = &turns[3];
    assert_eq!(*context, Some((0, 1_000_000)));
    assert!(close(cost(clear), (0.0, CostSource::ClaudeResultLedger)));
    assert!(close(cost(&turns[4].0), (0.00523678, CostSource::ClaudeResultLedger)));
}

/// Claude Code before the per-result ledger: costs come from the running total, which a resumed process
/// restored. The first resumed result's share is unknown rather than every earlier turn's.
#[tokio::test]
async fn without_the_per_result_ledger_a_resume_leaves_the_first_cost_unknown() {
    let older = |frame: &mut Value| {
        if let Some(frame) = frame.as_object_mut() {
            frame.remove("model_usage_since_last_result");
        }
    };
    let turns = turns_of(&replay(RESUMED, true, older).await);
    assert_eq!(cost(&turns[0].0), None);
    assert_eq!(turns[0].0.other_usage, None, "no baseline for the ledger either");
    assert!(close(cost(&turns[1].0), (0.008049995 - 0.00675146, CostSource::ClaudeTotalCost)));
    assert!(close(cost(&turns[2].0), (0.017299195 - 0.008049995, CostSource::ClaudeTotalCost)));
    // After `/clear` the totals restart at zero.
    assert!(close(cost(&turns[4].0), (0.00523678, CostSource::ClaudeTotalCost)));
    let fresh = turns_of(&replay(FRESH, false, older).await);
    assert!(close(cost(&fresh[1].0), (0.0059113 - 0.00319297, CostSource::ClaudeTotalCost)));
    assert_eq!(fresh[0].0.other_usage, Some(OtherTokenUsage { input_tokens: 1_174, output_tokens: 12 }));
}

/// A general-purpose subagent read a file (four requests), then a steered turn and an interrupted one.
#[tokio::test]
async fn subagent_work_is_counted_once() {
    let events = replay(SUBAGENT, false, |_| {}).await;
    let turns = turns_of(&events);
    assert_eq!(turns.len(), 3);
    let (parent, context) = &turns[0];
    // `result.usage` is the parent's two requests only.
    assert_eq!(tokens(parent), (4 + 75_103 + 29_621, 75_103, 29_621, 406));
    assert!(parent.has_subagents);
    assert_eq!(parent.model_calls, Some(2));
    // The ledger holds the subagent's requests and a side request besides.
    let ledger_input = 1_219 + 181_048 + 66_804;
    let other = parent.other_usage.expect("subagent work");
    assert_eq!((other.input_tokens, other.output_tokens), (ledger_input - parent.input_tokens.unwrap(), 950 - 406));
    assert_eq!(parent.model_usage[0].calls, Some(5), "two parent requests and three the subagent streamed");
    // The parent's meter never includes the child: its last request was 2 + 45,767 + 13,190 in, 92 out.
    assert_eq!(*context, Some((2 + 45_767 + 13_190 + 92, 1_000_000)));

    // The subagent's own record: every request it made, the last one from its launch call's result.
    let child = events
        .iter()
        .rev()
        .find_map(|event| match event {
            DriverEvent::RuntimeTaskUpdated(update) | DriverEvent::RuntimeTaskCompleted(update) => update.turn_usage.clone(),
            _ => None,
        })
        .expect("the subagent's usage");
    assert!(child.counted_in_parent && child.status == TurnUsageStatus::Partial);
    assert_eq!(child.input_tokens, Some((2 + 32_236) + (2 + 4_538 + 32_236) + (2 + 161 + 36_774) + (2 + 248 + 36_935)));
    // Counted once: the child is inside the parent's other work, so a sum skips it.
    assert!(child.input_tokens.unwrap() <= other.input_tokens);
    assert_eq!(parent.input_tokens.unwrap() + other.input_tokens, ledger_input);

    // The steered message joined the running turn: one result covers both requests.
    let (steered, _) = &turns[1];
    assert_eq!((steered.status, steered.model_calls), (TurnUsageStatus::Complete, Some(2)));
    assert_eq!(tokens(steered), (4 + 118_063 + 365, 118_063, 365, 97));

    // Interrupted mid-request: `result.usage` has the first request; the cut one is in the ledger.
    let (interrupted, _) = &turns[2];
    assert_eq!(interrupted.status, TurnUsageStatus::Partial);
    assert_eq!(tokens(interrupted), (2 + 59_322 + 56, 59_322, 56, 82));
    assert_eq!(interrupted.other_usage, Some(OtherTokenUsage { input_tokens: 4 + 118_700 + 277 - 59_380, output_tokens: 403 - 82 }));
}

/// A request Claude Code refused (an unknown model) still ran its title request. Claude reports the refusal
/// as an error result (`is_error`, `terminal_reason: api_error`): the turn's record is partial, and keeps
/// the side request and its cost.
#[tokio::test]
async fn a_failed_turn_keeps_what_it_used() {
    let turns = turns_of(&replay(FAILED, false, |_| {}).await);
    let (failed, _) = turns.first().expect("the turn ends with its usage");
    assert_eq!(failed.status, TurnUsageStatus::Partial);
    assert_eq!((failed.input_tokens, failed.output_tokens), (Some(0), Some(0)));
    assert_eq!(failed.other_usage, Some(OtherTokenUsage { input_tokens: 1_174, output_tokens: 14 }));
    assert!(close(cost(failed), (0.0001244, CostSource::ClaudeResultLedger)));
    assert!(failed.models.is_empty(), "the <synthetic> error message is no model's");
}

fn message_start(id: &str, model: &str, input: u64) -> Value {
    json!({"type":"stream_event","parent_tool_use_id":null,"event":{"type":"message_start","message":{
        "id": id, "model": model, "usage": {"input_tokens": input, "output_tokens": 1}}}})
}

fn result_frame(input: u64) -> Value {
    json!({"type":"result","subtype":"success","is_error":false,"duration_ms":1,"total_cost_usd":0,
        "usage":{"input_tokens": input, "output_tokens": 1},
        "modelUsage":{"claude-haiku-5-5":{"inputTokens": input, "outputTokens": 1, "contextWindow": 200_000}}})
}

fn meter_readings(rx: &mut mpsc::Receiver<DriverEvent>) -> Vec<u64> {
    std::iter::from_fn(|| rx.try_recv().ok())
        .filter_map(|event| match event {
            DriverEvent::UsageUpdated(usage) => usage.context.map(|context| context.used_tokens),
            _ => None,
        })
        .collect()
}

/// T3's `turnUsageCheckpoints`: inside a turn, a context update is persisted at most every ten seconds, the newest
/// held one when the window ends; the result's exact value goes out at once and drops what was held.
#[tokio::test(start_paused = true)]
async fn context_updates_are_persisted_at_most_every_ten_seconds() {
    let (session, mut rx) = session();
    session.state.lock().await.context_window = Some(200_000);
    for request in 1..=5 {
        session.handle_frame(message_start(&format!("msg-{request}"), "claude-haiku-5-5", request * 1_000)).await;
    }
    assert_eq!(meter_readings(&mut rx), [1_001], "the first at once, the rest held");

    tokio::time::advance(CONTEXT_CHECKPOINT).await;
    let held = rx.recv().await.expect("the held update when the window ends");
    assert!(matches!(held, DriverEvent::UsageUpdated(usage) if usage.context.as_ref().is_some_and(|context| context.used_tokens == 5_001)));

    session.handle_frame(message_start("msg-6", "claude-haiku-5-5", 6_000)).await;
    assert!(meter_readings(&mut rx).is_empty());
    session.handle_frame(result_frame(6_000)).await;
    assert_eq!(meter_readings(&mut rx), [6_001], "the result's exact value, at once");

    // Nothing held is left to go out after it, and the next turn's first update is not held.
    tokio::time::advance(CONTEXT_CHECKPOINT * 2).await;
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }
    assert!(meter_readings(&mut rx).is_empty());
    session.handle_frame(message_start("msg-7", "claude-haiku-5-5", 7_000)).await;
    assert_eq!(meter_readings(&mut rx), [7_001]);
    session.child.kill().await;
}

/// Claude Code's own notices and API errors come from `<synthetic>` with zero usage: the meter keeps the last
/// real request, and the turn names no such model.
#[tokio::test]
async fn synthetic_messages_never_move_the_context_meter() {
    let (session, mut rx) = session();
    session.state.lock().await.context_window = Some(200_000);
    session.handle_frame(message_start("msg-1", "claude-haiku-5-5", 40_000)).await;
    session
        .handle_frame(json!({"type":"assistant","parent_tool_use_id":null,"message":{"id":"msg-1","model":"claude-haiku-5-5",
            "usage":{"input_tokens":40_000,"output_tokens":1},"content":[{"type":"text","text":"…"}]}}))
        .await;
    session
        .handle_frame(json!({"type":"assistant","parent_tool_use_id":null,"message":{"id":"msg-syn","model":"<synthetic>",
            "usage":{"input_tokens":0,"output_tokens":0},"content":[{"type":"text","text":"API Error"}]}}))
        .await;
    session.handle_frame(result_frame(40_000)).await;
    let events: Vec<_> = std::iter::from_fn(|| rx.try_recv().ok()).collect();
    let readings: Vec<_> = events
        .iter()
        .filter_map(|event| match event {
            DriverEvent::UsageUpdated(usage) => usage.context.as_ref().map(|context| context.used_tokens),
            _ => None,
        })
        .collect();
    assert_eq!(readings, [40_001, 40_001]);
    let (usage, _) = turns_of(&events).pop().expect("the turn");
    assert_eq!(usage.models, ["claude-haiku-5-5".to_string()]);
    session.child.kill().await;
}

/// The records these replays produce, as `claude-usage-records.json` keeps them for the daemon's price check
/// (`usage_summary` tests price them and compare with Claude Code's own cost). Regenerate it with
/// `KYBERN_UPDATE_USAGE_RECORDS=1 cargo test -p kybern-drivers claude_usage_replay`.
#[tokio::test]
async fn the_records_file_matches_the_replays() {
    let mut records = serde_json::Map::new();
    for (name, frames, resumed) in
        [("fresh", FRESH, false), ("resumed", RESUMED, true), ("subagent", SUBAGENT, false), ("failed", FAILED, false)]
    {
        let turns: Vec<TurnUsage> = turns_of(&replay(frames, resumed, |_| {}).await).into_iter().map(|(usage, _)| usage).collect();
        records.insert(name.into(), serde_json::to_value(turns).unwrap());
    }
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/claude-usage-records.json");
    let text = serde_json::to_string_pretty(&Value::Object(records)).unwrap() + "\n";
    if std::env::var_os("KYBERN_UPDATE_USAGE_RECORDS").is_some() {
        std::fs::write(path, &text).unwrap();
    }
    assert_eq!(std::fs::read_to_string(path).unwrap_or_default(), text, "run with KYBERN_UPDATE_USAGE_RECORDS=1 to update");
}
