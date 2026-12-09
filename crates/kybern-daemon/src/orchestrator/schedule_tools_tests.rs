// Agents' schedule tools (#297): a new schedule always waits for the user's card, the permission limit on changes, and
// listing other machines' schedules without creating anything there. Included into `orchestrator::tests` for its
// fixture and the tool-call helpers of `lead_setup_tests.rs` and `secret_tests.rs`.

mod schedule_tool_tests {
    use super::*;
    use crate::network::harness::{Cluster, NodeSpec, WAIT, eventually as wait_until};

    /// A thread of the fixture's project in `mode` on `model`, with an active turn.
    async fn schedule_thread(fixture: &Fixture, mode: PermissionMode, model: Option<&str>) -> (Thread, Arc<LiveSession>) {
        let mut thread = fixture.thread(ThreadStatus::Idle);
        thread.permission_mode = mode;
        thread.model = model.map(str::to_owned);
        fixture.store.thread_upsert(&thread).unwrap();
        let (live, _) = fixture.active_app_tool_session(&thread).await;
        (thread, live)
    }

    fn weekday_mornings() -> serde_json::Value {
        json!({
            "prompt": "Check last night's CI runs and open an issue for each new failure.",
            "timing": { "kind": "weekly", "days": [1, 2, 3, 4, 5], "time": "09:00" },
            "time_zone": "UTC"
        })
    }

    fn existing(fixture: &Fixture, mode: PermissionMode) -> Schedule {
        fixture
            .orchestrator
            .schedule_create(ScheduleDraft {
                name: "Nightly check".into(),
                prompt: "Check the nightly build".into(),
                project_id: fixture.project.id,
                provider: ProviderInstance::default_for(ProviderKind::ClaudeCode),
                model: Some("model-one".into()),
                effort: None,
                permission_mode: Some(mode),
                machine: ScheduleMachine::Home,
                timing: ScheduleTiming::Daily { time: "09:00".into() },
                time_zone: "UTC".into(),
                thread_policy: ScheduleThreadPolicy::NewEach,
                missed: ScheduleMissed::Skip,
                enabled: true,
            })
            .unwrap()
    }

    #[tokio::test]
    async fn a_new_schedule_waits_for_the_user_even_in_full_access_and_an_older_clients_allow_saves_the_proposal() {
        let fixture = Fixture::new();
        std::fs::create_dir_all(&fixture.root).unwrap();
        let (thread, live) = schedule_thread(&fixture, PermissionMode::FullAccess, Some("claude-haiku-4-5")).await;
        let call = start_tool_call(&fixture, &thread, &live, "s1", "kybern_schedule", weekday_mornings());
        let card = secret_card(&live).await;
        let (request, _) = fixture.store.approval_get(card).unwrap().unwrap();
        assert_eq!(request.tool_name, SCHEDULE_PROPOSAL_TOOL);
        assert!(fixture.store.schedules_list(None).unwrap().is_empty(), "nothing exists before the user answers");
        let input: ScheduleProposalInput = serde_json::from_value(request.input).unwrap();
        // The proposal runs as this thread does, and says so in words.
        assert_eq!(
            (&input.draft.provider, input.draft.model.as_deref(), input.draft.permission_mode),
            (&thread.provider, Some("claude-haiku-4-5"), Some(PermissionMode::FullAccess))
        );
        assert_eq!((&input.draft.machine, input.draft.missed), (&ScheduleMachine::Home, ScheduleMissed::Skip));
        assert_eq!(input.words.timing, "Every weekday at 09:00 (UTC)");
        assert_eq!(input.words.permissions, "Full access");

        // An older client shows it as a permission card; its Allow saves the proposal as it is.
        fixture.orchestrator.respond_approval(card, ApprovalDecision::AllowOnce).await.unwrap();
        let result = call.await.unwrap().unwrap();
        assert_eq!(result["status"], "created", "{result}");
        let saved = fixture.store.schedules_list(None).unwrap();
        assert_eq!(saved.len(), 1);
        assert_eq!(saved[0].draft(), input.draft);
        assert!(saved[0].thread_id.is_none(), "a schedule is not tied to the thread that proposed it");
    }

    #[tokio::test]
    async fn a_declined_proposal_creates_nothing_and_a_retried_call_creates_once_with_the_users_edits() {
        let fixture = Fixture::new();
        std::fs::create_dir_all(&fixture.root).unwrap();
        let (thread, live) = schedule_thread(&fixture, PermissionMode::Supervised, None).await;
        let declined = start_tool_call(&fixture, &thread, &live, "d1", "kybern_schedule", weekday_mornings());
        let card = secret_card(&live).await;
        fixture.orchestrator.respond_approval(card, ApprovalDecision::Deny { reason: None }).await.unwrap();
        assert_eq!(declined.await.unwrap().unwrap()["status"], "declined");
        assert!(fixture.store.schedules_list(None).unwrap().is_empty());

        let mut keyed = weekday_mornings();
        keyed["request_key"] = json!("ci-mornings");
        let first = start_tool_call(&fixture, &thread, &live, "k1", "kybern_schedule", keyed.clone());
        let card = secret_card(&live).await;
        let (request, _) = fixture.store.approval_get(card).unwrap().unwrap();
        let mut draft: ScheduleDraft = serde_json::from_value(request.input["draft"].clone()).unwrap();
        draft.name = "Morning CI check".into();
        let answer = ApprovalDecision::Submit { response: json!({ "draft": draft }) };
        fixture.orchestrator.respond_approval(card, answer).await.unwrap();
        let created = first.await.unwrap().unwrap();
        assert_eq!((created["status"].as_str(), created["schedule"]["name"].as_str()), (Some("created"), Some("Morning CI check")));
        assert!(created["note"].as_str().is_some_and(|note| note.contains("changed")), "the agent learns the user edited it");

        // The model retries the same request: the first result, no second card, no second schedule.
        let again = start_tool_call(&fixture, &thread, &live, "k2", "kybern_schedule", keyed).await.unwrap().unwrap();
        assert_eq!(again, created);
        assert_eq!(fixture.store.schedules_list(None).unwrap().len(), 1);
    }

    #[tokio::test]
    async fn changes_need_a_thread_at_least_as_wide_and_never_touch_the_agent_model_or_permissions() {
        let fixture = Fixture::new();
        std::fs::create_dir_all(&fixture.root).unwrap();
        let schedule = existing(&fixture, PermissionMode::Auto);
        let schedule = fixture.store.schedule_get(schedule.id).unwrap().unwrap();
        let id = json!(schedule.id);
        let (narrow, narrow_live) = schedule_thread(&fixture, PermissionMode::Supervised, None).await;
        for (tool, args) in [("kybern_schedule", json!({ "schedule_id": id, "enabled": false })), ("kybern_schedule_delete", json!({ "schedule_id": id }))] {
            let refused = start_tool_call(&fixture, &narrow, &narrow_live, "n", tool, args).await.unwrap();
            assert!(refused.as_ref().is_err_and(|error| error.to_string().contains("wider than this thread")), "{tool}: {refused:?}");
        }
        assert_eq!(fixture.store.schedule_get(schedule.id).unwrap().unwrap(), schedule, "a refused change changes nothing");

        let (wide, wide_live) = schedule_thread(&fixture, PermissionMode::Auto, Some("model-two")).await;
        let raise = json!({ "schedule_id": id, "prompt": "Check it twice", "permission_mode": "full-access", "model": "model-two" });
        assert!(start_tool_call(&fixture, &wide, &wide_live, "w1", "kybern_schedule", raise).await.unwrap().is_err());
        let edited =
            start_tool_call(&fixture, &wide, &wide_live, "w2", "kybern_schedule", json!({ "schedule_id": id, "prompt": "Check it twice" }))
                .await
                .unwrap()
                .unwrap();
        assert_eq!(edited["status"], "updated");
        let stored = fixture.store.schedule_get(schedule.id).unwrap().unwrap();
        assert_eq!(stored.prompt, "Check it twice");
        assert_eq!((stored.permission_mode, stored.model.as_deref()), (Some(PermissionMode::Auto), Some("model-one")), "kept as stored");

        let paused = start_tool_call(&fixture, &wide, &wide_live, "w3", "kybern_schedule", json!({ "schedule_id": id, "enabled": false }))
            .await
            .unwrap()
            .unwrap();
        assert_eq!((paused["status"].as_str(), paused["message"].as_str()), (Some("paused"), Some("Paused “Nightly check”")));
        assert!(!fixture.store.schedule_get(schedule.id).unwrap().unwrap().enabled);
    }

    #[tokio::test]
    async fn run_now_is_refused_outside_full_access() {
        let fixture = Fixture::new();
        std::fs::create_dir_all(&fixture.root).unwrap();
        let schedule = existing(&fixture, PermissionMode::Supervised);
        let (thread, live) = schedule_thread(&fixture, PermissionMode::Auto, None).await;
        let refused =
            start_tool_call(&fixture, &thread, &live, "r", "kybern_schedule_run_now", json!({ "schedule_id": schedule.id })).await.unwrap();
        assert!(refused.is_err_and(|error| error.to_string().contains("Full access")));
        assert!(fixture.store.schedule_runs(schedule.id, 10).unwrap().is_empty(), "nothing ran");
        // `peer.schedules.change` from another machine is held to the same rule.
        let change = PeerSchedulesChangeParams { id: schedule.id, change: ScheduleAgentChange::RunNow, caller_mode: PermissionMode::Auto };
        assert!(fixture.orchestrator.peer_schedules_change(change).await.is_err());
        assert!(fixture.store.schedule_runs(schedule.id, 10).unwrap().is_empty());
    }

    /// A thread of `project` on a node, as `kybern_schedules_list` reads it.
    fn reader(project: ProjectId) -> Thread {
        let now = chrono::Utc::now();
        Thread {
            id: Uuid::now_v7(),
            project_id: project,
            title: "Reader".into(),
            provider: ProviderInstance::default_for(ProviderKind::ClaudeCode),
            model: None,
            effort: None,
            permission_mode: PermissionMode::Supervised,
            status: ThreadStatus::Idle,
            worktree: None,
            cwd: String::new(),
            provider_session_id: None,
            pinned: false,
            created_at: now,
            updated_at: now,
            last_seq: 0,
            parent_thread_id: None,
            coordinator_project_id: None,
            origin: None,
            inbound: None,
            moved: None,
            older_at: None,
            keep_out_of_older: false,
            latest_reply_preview: None,
            subagent: None,
            delegation: None,
            members: Vec::new(),
        }
    }

    #[tokio::test]
    async fn the_list_reads_another_machines_schedules_without_creating_threads_there_and_keeps_them_while_it_is_away() {
        let Some(cluster) = Cluster::new(&[NodeSpec::owner("a"), NodeSpec::owner("b")]) else { return };
        let (repo_a, repo_b) = two_checkouts(cluster.dir.path());
        let (project_a, project_b) = (git_project("repo-a", &repo_a), git_project("repo-b", &repo_b));
        let a = cluster.start_with("a", true, scripted_drivers(&Arc::new(std::sync::Mutex::new(Vec::new())))).await;
        let b = cluster.start_with("b", true, scripted_drivers(&Arc::new(std::sync::Mutex::new(Vec::new())))).await;
        cluster.form(&a, &[&b], JoinVia::Auto).await;
        a.state.store.project_insert(&project_a).unwrap();
        b.state.store.project_insert(&project_b).unwrap();
        crate::network::repo_identity::refresh(&a.state.store, &project_a).await;
        crate::network::repo_identity::refresh(&b.state.store, &project_b).await;
        wait_until("a and b linked", WAIT, || crate::network::harness::linked(&a, &b)).await;
        wait_until("a knows b's features", WAIT, || {
            a.state.orchestrator.remote_hub().and_then(|hub| hub.target(&b.id())).is_some_and(|target| target.features.is_some())
        })
        .await;
        let on_b = b
            .state
            .orchestrator
            .schedule_create(ScheduleDraft {
                name: "Nightly check".into(),
                prompt: "Check the nightly build".into(),
                project_id: project_b.id,
                provider: ProviderInstance::default_for(ProviderKind::ClaudeCode),
                model: None,
                effort: None,
                permission_mode: Some(PermissionMode::Supervised),
                machine: ScheduleMachine::Home,
                timing: ScheduleTiming::Daily { time: "09:00".into() },
                time_zone: "UTC".into(),
                thread_policy: ScheduleThreadPolicy::NewEach,
                missed: ScheduleMissed::Skip,
                enabled: true,
            })
            .unwrap();
        let b_name = a.state.orchestrator.remote_hub().and_then(|hub| hub.target(&b.id())).unwrap().name;
        let threads_on_b = b.state.store.threads_list(None, true).unwrap().len();

        let thread = reader(project_a.id);
        let listed = a.state.orchestrator.agent_schedules_list(&thread, json!({})).await.unwrap();
        let rows = listed["schedules"].as_array().unwrap();
        assert_eq!(rows.len(), 1, "{listed}");
        assert_eq!((rows[0]["id"].clone(), rows[0]["kept_on"].as_str()), (json!(on_b.id), Some(b_name.as_str())));
        assert!(rows[0].get("unavailable").is_none() && listed.get("unreachable").is_none());
        assert_eq!(b.state.store.threads_list(None, true).unwrap().len(), threads_on_b, "a read creates no thread on b");

        // Another project's reader sees none of it unless it asks for every project.
        let other = reader(Uuid::now_v7());
        assert!(a.state.orchestrator.agent_schedules_list(&other, json!({})).await.unwrap()["schedules"].as_array().unwrap().is_empty());

        b.set_network_enabled(false);
        wait_until("a loses b", WAIT, || a.state.network.peers.link(&b.id()).is_none()).await;
        let away = a.state.orchestrator.agent_schedules_list(&thread, json!({})).await.unwrap();
        let rows = away["schedules"].as_array().unwrap();
        assert_eq!(rows.len(), 1, "{away}");
        assert!(rows[0]["unavailable"].as_str().is_some_and(|text| text.contains(&b_name)), "{away}");
    }
}
