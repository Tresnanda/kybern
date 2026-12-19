//! Codex turn usage, counted as T3 Code counts it. The totals are a real Codex 0.178 session's
//! (`token_count` events of a Kybern thread's rollout, which `thread/tokenUsage/updated` carries).

use super::*;
use kybern_protocol::{TurnUsage, TurnUsageStatus};

fn session() -> (Arc<CodexSession>, mpsc::Receiver<DriverEvent>) {
    let child = Arc::new(NdjsonChild::spawn(crate::test_process::echo()).unwrap());
    let (events, rx) = mpsc::channel(256);
    let mut state = State::new(PermissionMode::Supervised);
    state.thread_id = Some("root".into());
    state.turn_id = Some("turn-1".into());
    state.model = Some("gpt-6.3-astra".into());
    (CodexSession::new(child, events, state, None), rx)
}

/// `(input, cached, output, reasoning, total)` as Codex reports them.
fn breakdown((input, cached, output, reasoning, total): (u64, u64, u64, u64, u64)) -> Value {
    json!({ "inputTokens": input, "cachedInputTokens": cached, "outputTokens": output, "reasoningOutputTokens": reasoning, "totalTokens": total })
}

fn update(thread: &str, turn: &str, total: (u64, u64, u64, u64, u64), last: (u64, u64, u64, u64, u64)) -> Value {
    json!({ "threadId": thread, "turnId": turn, "tokenUsage": {
        "total": breakdown(total), "last": breakdown(last), "modelContextWindow": 258_400 } })
}

async fn complete(session: &CodexSession, rx: &mut mpsc::Receiver<DriverEvent>, turn: &str) -> (Usage, TurnUsage) {
    session.handle_notification("turn/completed", &json!({ "threadId": "root", "turn": { "id": turn, "status": "completed" } })).await;
    std::iter::from_fn(|| rx.try_recv().ok())
        .find_map(|event| match event {
            DriverEvent::TurnCompleted { usage, turn_usage, .. } => Some((usage, turn_usage.expect("the record"))),
            _ => None,
        })
        .expect("turn completed")
}

fn last_context(events: &[DriverEvent]) -> Option<kybern_protocol::ContextUsage> {
    events.iter().rev().find_map(|event| match event {
        DriverEvent::UsageUpdated(usage) => usage.context.clone(),
        _ => None,
    })
}

#[tokio::test]
async fn a_turn_counts_the_growth_of_codexs_total_with_cache_and_reasoning_inside() {
    let (session, mut rx) = session();
    // The thread's first three responses, then two more with reasoning.
    for (total, last) in [
        ((40_404, 0, 241, 0, 40_645), (40_404, 0, 241, 0, 40_645)),
        ((85_807, 40_401, 279, 0, 86_086), (45_403, 40_401, 38, 0, 45_441)),
        ((139_672, 85_801, 324, 0, 139_996), (53_865, 45_400, 45, 0, 53_910)),
    ] {
        session.handle_notification("thread/tokenUsage/updated", &update("root", "turn-1", total, last)).await;
    }
    let events: Vec<_> = std::iter::from_fn(|| rx.try_recv().ok()).collect();
    let context = last_context(&events).expect("the meter");
    assert_eq!((context.used_tokens, context.window_tokens), (53_910, 258_400), "the last request's input and output");
    let (legacy, usage) = complete(&session, &mut rx, "turn-1").await;
    assert_eq!(usage.status, TurnUsageStatus::Complete);
    assert_eq!((usage.input_tokens, usage.cached_input_tokens, usage.output_tokens), (Some(139_672), Some(85_801), Some(324)));
    assert_eq!((usage.model_calls, usage.models.as_slice()), (Some(3), ["gpt-6.3-astra".to_string()].as_slice()));
    // Older clients read input without cache reads, as every other harness reports it.
    assert_eq!(legacy.input_tokens, 139_672 - 85_801);

    session.state.lock().await.turn_id = Some("turn-2".into());
    for (total, last) in [
        ((273_815, 201_980, 590, 0, 274_405), (71_823, 62_317, 199, 0, 72_022)),
        ((353_078, 273_800, 798, 9, 353_876), (79_263, 71_820, 208, 9, 79_471)),
    ] {
        session.handle_notification("thread/tokenUsage/updated", &update("root", "turn-2", total, last)).await;
    }
    let (_, usage) = complete(&session, &mut rx, "turn-2").await;
    assert_eq!((usage.input_tokens, usage.output_tokens, usage.reasoning_tokens), (Some(353_078 - 139_672), Some(798 - 324), Some(9)));
    session.child.kill().await;
}

#[tokio::test]
async fn a_finished_compaction_leaves_the_meter_unknown_until_codex_measures_again() {
    let (session, mut rx) = session();
    let before = (19_951_348, 19_706_177, 31_050, 2_930, 19_982_398);
    session.handle_notification("thread/tokenUsage/updated", &update("root", "turn-1", before, (244_224, 243_899, 302, 13, 244_526))).await;
    session
        .handle_notification(
            "item/completed",
            &json!({ "threadId": "root", "turnId": "turn-1", "item": { "type": "contextCompaction", "id": "c" } }),
        )
        .await;
    let context = last_context(&std::iter::from_fn(|| rx.try_recv().ok()).collect::<Vec<_>>()).expect("the meter");
    assert!(context.unknown, "not the 244,526 tokens the history had");
    // Codex then reports the summary's size with an unchanged total: no tokens are counted twice.
    session.handle_notification("thread/tokenUsage/updated", &update("root", "turn-1", before, (0, 0, 0, 0, 48_972))).await;
    let events: Vec<_> = std::iter::from_fn(|| rx.try_recv().ok()).collect();
    let context = last_context(&events).expect("the meter");
    assert_eq!((context.used_tokens, context.unknown), (48_972, false));
    let (_, usage) = complete(&session, &mut rx, "turn-1").await;
    assert_eq!(usage.input_tokens, Some(244_224), "only the request before the compaction");
    session.child.kill().await;
}

/// T3 #54918: once the turn has counted tokens, a lower total from another turn is a late update, not a
/// reset. A total of the turn's own that went backwards (a rollback) counts the newest response `last`, as T3
/// counts it.
#[tokio::test]
async fn late_totals_are_ignored_and_a_rollback_counts_the_newest_response() {
    let (session, mut rx) = session();
    session
        .handle_notification(
            "thread/tokenUsage/updated",
            &update("root", "turn-1", (10_000, 0, 100, 0, 10_100), (10_000, 0, 100, 0, 10_100)),
        )
        .await;
    // A late update of an earlier turn, with that turn's lower total.
    session
        .handle_notification("thread/tokenUsage/updated", &update("root", "turn-0", (8_000, 0, 80, 0, 8_080), (2_000, 0, 20, 0, 2_020)))
        .await;
    session
        .handle_notification("thread/tokenUsage/updated", &update("root", "turn-1", (13_000, 0, 130, 0, 13_130), (3_000, 0, 30, 0, 3_030)))
        .await;
    // Rolled back: the total drops, and `last` stands for the update.
    session
        .handle_notification("thread/tokenUsage/updated", &update("root", "turn-1", (9_000, 0, 90, 0, 9_090), (4_000, 0, 40, 0, 4_040)))
        .await;
    let (_, usage) = complete(&session, &mut rx, "turn-1").await;
    assert_eq!((usage.input_tokens, usage.output_tokens, usage.model_calls), (Some(17_000), Some(170), Some(3)));
    session.child.kill().await;
}

/// A subagent thread keeps a running total of its own. A reused child reports each turn's growth.
#[tokio::test]
async fn a_reused_subagent_reports_each_turn_not_its_running_total() {
    let (session, mut rx) = session();
    let child_turn = |turn: &'static str, total: (u64, u64, u64, u64, u64), last| {
        let session = session.clone();
        async move {
            session.handle_notification("turn/started", &json!({ "threadId": "child", "turn": { "id": turn } })).await;
            session.handle_notification("thread/tokenUsage/updated", &update("child", turn, total, last)).await;
            session
                .handle_notification("turn/completed", &json!({ "threadId": "child", "turn": { "id": turn, "status": "completed" } }))
                .await;
        }
    };
    child_turn("c-1", (20_000, 5_000, 200, 10, 20_200), (20_000, 5_000, 200, 10, 20_200)).await;
    child_turn("c-2", (45_000, 24_000, 260, 10, 45_260), (25_000, 19_000, 60, 0, 25_060)).await;
    let finished: Vec<TurnUsage> = std::iter::from_fn(|| rx.try_recv().ok())
        .filter_map(|event| match event {
            DriverEvent::RuntimeTaskCompleted(update) => update.turn_usage,
            _ => None,
        })
        .collect();
    let counts: Vec<_> = finished.iter().map(|usage| (usage.input_tokens, usage.cached_input_tokens, usage.output_tokens)).collect();
    assert_eq!(counts, [(Some(20_000), Some(5_000), Some(200)), (Some(25_000), Some(19_000), Some(60))]);
    assert!(finished.iter().all(|usage| usage.status == TurnUsageStatus::Complete && !usage.counted_in_parent));
    session.child.kill().await;
}
