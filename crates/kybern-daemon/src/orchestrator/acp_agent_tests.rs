// An ACP agent's turn through the real orchestrator and the generic ACP driver, against a replay of a
// recorded session (`acp_fixtures/`). Included into `orchestrator::tests` for its fixture.

/// The replay agent as one ACP account of this fixture, with the driver that runs it.
#[cfg(unix)]
fn acp_fixture() -> (Fixture, ProviderInstance, std::path::PathBuf) {
    let mut drivers = DriverRegistry::default();
    let probe_cache = std::env::temp_dir().join(format!("kybern-acp-cache-{}", Uuid::now_v7()));
    drivers.register(Arc::new(kybern_drivers::acp_agent::AcpAgentDriver::new(Some(&probe_cache))));
    let fixture = Fixture::with_drivers(drivers);
    std::fs::create_dir_all(&fixture.root).unwrap();
    let agent = fixture.root.join("replay.py");
    kybern_protocol::process::write_executable(&agent, include_str!("acp_fixtures/replay.py")).unwrap();
    let recording = fixture.root.join("echo-agent.json");
    std::fs::write(&recording, include_str!("acp_fixtures/echo-agent.json")).unwrap();
    let mut settings = fixture.orchestrator.inner.settings.get();
    settings.providers.entry(ProviderKind::Acp).or_default().accounts.insert(
        "echo".into(),
        ProviderAccount {
            name: "Echo".into(),
            directory: fixture.root.join("echo-account").to_string_lossy().into_owned(),
            acp: Some(AcpAgent {
                source: AcpAgentSource::Local,
                program: agent.to_string_lossy().into_owned(),
                args: vec!["--fixture".into(), recording.to_string_lossy().into_owned()],
                ..Default::default()
            }),
            ..Default::default()
        },
    );
    fixture.orchestrator.inner.settings.set(settings).unwrap();
    (fixture, ProviderInstance { kind: ProviderKind::Acp, instance: "echo".into() }, probe_cache)
}

#[cfg(unix)]
fn acp_create(project: &Project, provider: &ProviderInstance, mode: PermissionMode) -> methods::ThreadsCreateParams {
    methods::ThreadsCreateParams { provider: provider.clone(), permission_mode: Some(mode), ..antigravity_create(project, Some(mode)) }
}

/// What the replay agent was told for each of its permission requests, by tool call.
#[cfg(unix)]
fn acp_answers(root: &std::path::Path) -> Vec<(String, String)> {
    let received = std::fs::read_to_string(root.join("acp-received.jsonl")).unwrap_or_default();
    received
        .lines()
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
        .filter(|message| message["id"].as_str().is_some_and(|id| id.starts_with("agent-")))
        .map(|message| (message["id"].as_str().unwrap().to_owned(), message["result"]["outcome"]["optionId"].as_str().unwrap_or("cancelled").to_owned()))
        .collect()
}

#[cfg(unix)]
async fn acp_turn(fixture: &Fixture, thread: &Thread, text: &str, approve: bool) -> (usize, Thread) {
    let mut events = fixture.orchestrator.inner.events.subscribe();
    fixture.orchestrator.send(thread.id, UserMessage::text(text)).await.unwrap();
    let mut cards = 0;
    let settled = tokio::time::timeout(Duration::from_secs(20), async {
        loop {
            let event = events.recv().await.expect("events");
            if event.thread_id != thread.id {
                continue;
            }
            match event.payload {
                EventPayload::ApprovalRequested { approval } => {
                    cards += 1;
                    assert!(approve, "a card in a mode that answers by itself: {approval:?}");
                    fixture.orchestrator.respond_approval(approval.id, ApprovalDecision::AllowOnce).await.unwrap();
                }
                // The turn's end: idle again, with the agent's session bound.
                EventPayload::ThreadUpdated { thread } if thread.status == ThreadStatus::Idle && thread.provider_session_id.is_some() => {
                    return thread;
                }
                _ => {}
            }
        }
    })
    .await
    .expect("the ACP turn settled");
    (cards, settled)
}

#[cfg(unix)]
#[tokio::test]
async fn an_acp_agent_runs_a_recorded_turn_and_its_requests_follow_the_permission_mode() {
    let (fixture, echo, cache) = acp_fixture();

    // Supervised: the read never waits; the edit outside the workspace is the one card, answered once.
    let supervised = fixture.orchestrator.create_thread(acp_create(&fixture.project, &echo, PermissionMode::Supervised)).await.unwrap();
    let (cards, settled) = acp_turn(&fixture, &supervised, "hello", true).await;
    assert_eq!(cards, 1, "only the edit asks");
    assert_eq!(settled.provider_session_id.as_deref(), Some("echo-session-1"));
    assert_eq!(acp_answers(&fixture.root), [("agent-1".to_string(), "read-once".to_string()), ("agent-2".to_string(), "edit-once".to_string())]);
    let text: String = fixture
        .store
        .events_for_thread(supervised.id)
        .unwrap()
        .into_iter()
        .filter_map(|event| match event.payload {
            EventPayload::AssistantTextDelta { delta, .. } => Some(delta),
            _ => None,
        })
        .collect();
    assert!(text.ends_with("echo: hello"), "the agent's answer reached the thread: {text:?}");

    // Full access: nothing asks, and the agent gets "allow once", never a lasting grant.
    std::fs::remove_file(fixture.root.join("acp-received.jsonl")).unwrap();
    let full = fixture.orchestrator.create_thread(acp_create(&fixture.project, &echo, PermissionMode::FullAccess)).await.unwrap();
    let (cards, _) = acp_turn(&fixture, &full, "again", false).await;
    assert_eq!(cards, 0);
    assert_eq!(acp_answers(&fixture.root), [("agent-1".to_string(), "read-once".to_string()), ("agent-2".to_string(), "edit-once".to_string())]);

    // The session taught Kybern the agent's models and modes, for the picker before the next one starts.
    let learned = kybern_drivers::acp_agent::Learned::read(&cache.join("acp-agents/echo.json"));
    assert_eq!(learned.models.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["echo-small", "echo-large"]);
    assert_eq!(learned.modes, ["default", "yolo"]);
    assert_eq!(learned.capabilities.as_ref().and_then(|c| c.agent_name.as_deref()), Some("Echo"));
    let _ = std::fs::remove_dir_all(&cache);
    fixture.orchestrator.shutdown().await;
}
