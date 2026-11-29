// Schedules on another machine (#297): the machine that ran a run reports how its turn ended to the schedule's
// home machine. Two real daemon states on the in-process multi-daemon harness, as in
// `remote_delegation_tests.rs` (whose checkout helpers and scripted driver this uses): `a` is home, `b` runs.

mod schedule_remote_tests {
    use super::*;
    use crate::network::harness::{Cluster, Node, NodeSpec, WAIT, eventually as wait_until};

    struct Home {
        _cluster: Cluster,
        a: Node,
        b: Node,
        spawned: Arc<std::sync::Mutex<Vec<ScriptedChild>>>,
        schedule: Schedule,
    }

    impl Home {
        /// `older`: b is a Kybern from before `schedules.report.v1`.
        async fn new(older: bool) -> Option<Self> {
            let cluster = Cluster::new(&[NodeSpec::owner("a"), NodeSpec::owner("b")])?;
            let spawned = Arc::new(std::sync::Mutex::new(Vec::new()));
            let (repo_a, repo_b) = two_checkouts(cluster.dir.path());
            let a = cluster.start_with("a", true, scripted_drivers(&Arc::new(std::sync::Mutex::new(Vec::new())))).await;
            let b = cluster.start_with("b", true, scripted_drivers(&spawned)).await;
            if older {
                b.state.network.withhold_feature(features::SCHEDULES_REPORT_V1);
            }
            cluster.form(&a, &[&b], JoinVia::Auto).await;
            let project_a = git_project("repo-a", &repo_a);
            a.state.store.project_insert(&project_a).unwrap();
            crate::network::repo_identity::refresh(&a.state.store, &project_a).await;
            b.state.store.project_insert(&git_project("repo-b", &repo_b)).unwrap();
            wait_until("a and b linked", WAIT, || crate::network::harness::linked(&a, &b)).await;
            wait_until("a knows b's features", WAIT, || {
                a.state.orchestrator.remote_hub().and_then(|hub| hub.target(&b.id())).is_some_and(|target| target.features.is_some())
            })
            .await;
            let schedule = a
                .state
                .orchestrator
                .schedule_create(ScheduleDraft {
                    name: "Nightly check".into(),
                    prompt: "Check the nightly build".into(),
                    project_id: project_a.id,
                    provider: ProviderInstance::default_for(ProviderKind::ClaudeCode),
                    model: None,
                    effort: None,
                    permission_mode: Some(PermissionMode::Supervised),
                    machine: ScheduleMachine::Fixed { machine_id: b.id(), name: "b".into() },
                    timing: ScheduleTiming::EveryHours { hours: 1, from: chrono::Utc::now() },
                    time_zone: "UTC".into(),
                    thread_policy: ScheduleThreadPolicy::NewEach,
                    missed: ScheduleMissed::RunOnce,
                    enabled: true,
                })
                .unwrap();
            Some(Self { _cluster: cluster, a, b, spawned, schedule })
        }

        /// Run now on b, and the agent b started for it.
        async fn run(&self) -> (ScheduleRun, ScheduleChild) {
            let run = self.a.state.orchestrator.schedule_run_now(self.schedule.id).await.unwrap();
            assert_eq!((run.outcome, run.machine_id.clone()), (ScheduleRunOutcome::Started, self.b.id()), "{:?}", run.reason);
            let agent = eventually(|| async { self.spawned.lock().unwrap().last().cloned() }).await;
            eventually(|| async { agent.transcript().await.contains("Check the nightly build").then_some(()) }).await;
            (run, ScheduleChild(agent))
        }

        fn run_on_a(&self, id: ScheduleRunId) -> ScheduleRun {
            self.a.state.store.schedule_run_get(id).unwrap().unwrap()
        }

        async fn ended_on_a(&self, id: ScheduleRunId) -> ScheduleRun {
            eventually(|| async { Some(self.run_on_a(id)).filter(|run| run.ended_at.is_some()) }).await
        }

        fn reports_on_b(&self) -> Vec<OutboxItem> {
            self.b.state.store.outbox_list(None, None).unwrap().into_iter().filter(|item| item.kind == OutboxKind::ScheduleReport).collect()
        }
    }

    struct ScheduleChild(ScriptedChild);

    impl ScheduleChild {
        async fn end(&self, stop_reason: StopReason) {
            self.0.tx.send(completed_response(stop_reason)).await.unwrap();
        }
    }

    #[tokio::test]
    async fn a_remote_run_that_fails_is_failed_at_home_and_one_that_completes_is_done() {
        let Some(home) = Home::new(false).await else { return };
        let (run, agent) = home.run().await;
        assert_eq!(run.reason, None, "b reports, so there is nothing to say yet");
        agent.end(StopReason::Error).await;
        let failed = home.ended_on_a(run.id).await;
        assert_eq!(failed.outcome, ScheduleRunOutcome::Failed);
        assert_eq!(failed.reason.as_deref(), Some("The run failed."));
        assert_eq!(failed.thread_id, run.thread_id, "Open thread opens b's thread");

        let (run, agent) = home.run().await;
        agent.0.finish("all green").await;
        let done = home.ended_on_a(run.id).await;
        assert_eq!((done.outcome, done.reason.clone()), (ScheduleRunOutcome::Started, None));
    }

    #[tokio::test]
    async fn a_report_made_while_home_is_offline_arrives_later_and_a_duplicate_changes_nothing() {
        let Some(home) = Home::new(false).await else { return };
        let (run, agent) = home.run().await;
        home.a.set_network_enabled(false);
        wait_until("b loses a", WAIT, || home.b.state.network.peers.link(&home.a.id()).is_none()).await;
        agent.end(StopReason::Interrupted).await;
        eventually(|| async { (!home.reports_on_b().is_empty()).then_some(()) }).await;
        assert_eq!(home.run_on_a(run.id).outcome, ScheduleRunOutcome::Started, "not delivered while a is away");

        home.a.set_network_enabled(true);
        let stopped = home.ended_on_a(run.id).await;
        assert_eq!((stopped.outcome, stopped.reason.as_deref()), (ScheduleRunOutcome::Failed, Some("The run was stopped.")));
        let report = eventually(|| async { home.reports_on_b().into_iter().find(|item| item.state == OutboxState::Delivered) }).await;

        // The same report again, now saying it completed: the run that ended keeps its outcome.
        let mut params: PeerSchedulesReportParams = serde_json::from_value(report.payload).unwrap();
        params.failure = None;
        home.a.state.orchestrator.peer_schedules_report(&home.b.id(), params).unwrap();
        assert_eq!(home.run_on_a(run.id), stopped);
    }

    #[tokio::test]
    async fn a_run_on_an_older_machine_stays_started_and_says_why() {
        let Some(home) = Home::new(true).await else { return };
        let (run, agent) = home.run().await;
        let name = home.a.state.orchestrator.remote_hub().and_then(|hub| hub.target(&home.b.id())).unwrap().name;
        assert_eq!(run.reason, Some(format!("Result not reported by {name} (update Kybern there)")));
        agent.end(StopReason::Error).await;
        // b has its turn's end and nowhere to send it.
        let thread_id = run.thread_id.unwrap();
        eventually(|| async {
            let thread = home.b.state.store.thread_get(thread_id).unwrap()?;
            (!matches!(thread.status, ThreadStatus::Running | ThreadStatus::AwaitingApproval)).then_some(())
        })
        .await;
        assert!(home.reports_on_b().is_empty());
        let still = home.run_on_a(run.id);
        assert_eq!((still.outcome, still.ended_at), (ScheduleRunOutcome::Started, None));
    }
}
