// Forwarded agent tools (ADE-86 R2, design §6.3, §11.2). Included into `orchestrator::tests`, after
// `remote_delegation_tests.rs`, so they share its two-daemon `Pair`: machine "a" runs an agent thread
// and names machine "b" in the `machine` argument of Kybern tools. They skip on a computer without the
// `127.x.0.n` loopback aliases.

use crate::network::forward::{Decision, ToolClass};

impl Pair {
    /// The calling thread's permission mode on machine a: the cap every forwarded call carries.
    fn set_mode(&self, mode: PermissionMode) {
        let mut thread = self.a.state.store.thread_get(self.parent.id).unwrap().unwrap();
        thread.permission_mode = mode;
        self.a.state.store.thread_upsert(&thread).unwrap();
    }

    /// A Kybern tool on machine b, called by the agent on a.
    async fn on_b(&self, tool: &str, mut args: serde_json::Value) -> anyhow::Result<serde_json::Value> {
        args["machine"] = json!(self.b.id());
        self.tool(tool, args).await
    }

    fn inbound_on_b(&self) -> Vec<Thread> {
        self.b.state.store.inbound_threads(&self.a.id(), self.parent.id).unwrap()
    }

    fn pending_on_b(&self) -> Vec<ApprovalRequest> {
        self.b.state.store.approvals_pending(None).unwrap()
    }

    fn events_on_b(&self, thread_id: Uuid) -> Vec<EventPayload> {
        self.b.state.store.events_for_thread(thread_id).unwrap().into_iter().map(|event| event.payload).collect()
    }

    /// The inbound thread's turns, in order: `true` for a start, `false` for an end.
    fn turns_on_b(&self, thread_id: Uuid) -> Vec<bool> {
        self.events_on_b(thread_id)
            .into_iter()
            .filter_map(|event| match event {
                EventPayload::TurnStarted { .. } => Some(true),
                EventPayload::TurnCompleted { .. } => Some(false),
                _ => None,
            })
            .collect()
    }

    /// What `peer.tool.call` carries from a, for tests that talk to machine b's side directly.
    fn call_params(&self, tool: &str, args: serde_json::Value, cap: PermissionMode) -> PeerToolCallParams {
        PeerToolCallParams {
            tool: tool.into(),
            args,
            origin: Origin {
                machine_id: self.a.id(),
                machine_name: "a".into(),
                thread_id: Some(self.parent.id),
                operation_id: Uuid::now_v7(),
                kind: OriginKind::ToolCall,
                permission_cap: cap,
                hops: vec![self.a.id()],
            },
            thread_title: "Parent on a".into(),
            repo: None,
            project: None,
            deadline_ms: None,
        }
    }

    /// Serve a call on b as if machine a sent it with every default capability.
    async fn serve_on_b(&self, params: PeerToolCallParams) -> Result<PeerToolCallResult, RpcError> {
        self.b.state.orchestrator.serve_tool_call(&self.a.id(), &Scope::MACHINE_DEFAULT, params).await
    }
}

/// One cell of the narrowing table, end to end: the agent on a holds `mode`, calls `tool` on b, and b
/// either runs it at once or opens a card on the inbound thread that the user on b answers.
async fn matrix_cell(p: &Pair, mode: PermissionMode, tool: &str, args: serde_json::Value, expected: Decision) -> anyhow::Result<serde_json::Value> {
    p.set_mode(mode);
    let cards_before = p.pending_on_b().len();
    let call = p.on_b(tool, args);
    let driver = async {
        match expected {
            Decision::Ask => {
                let card = eventually(|| async { p.pending_on_b().into_iter().nth(cards_before) }).await;
                let inbound = p.inbound_on_b();
                assert_eq!(inbound.len(), 1, "{tool} at {mode:?}");
                assert_eq!(card.thread_id, inbound[0].id, "the card sits on the inbound thread: {tool} at {mode:?}");
                p.b.state.orchestrator.respond_approval(card.id, ApprovalDecision::AllowOnce).await.unwrap();
            }
            Decision::Run => {
                tokio::time::sleep(Duration::from_millis(150)).await;
                assert_eq!(p.pending_on_b().len(), cards_before, "{tool} at {mode:?} must run without asking");
            }
        }
    };
    let (result, ()) = tokio::join!(call, driver);
    result
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_narrowing_table_holds_end_to_end_for_every_mode_and_tool_class() {
    let Some(p) = Pair::new().await else { return };
    let modes = [PermissionMode::Supervised, PermissionMode::AcceptEdits, PermissionMode::Auto, PermissionMode::FullAccess];
    for mode in modes {
        let ask_unless = |lowest_running: PermissionMode| {
            let rank = |m: PermissionMode| modes.iter().position(|candidate| *candidate == m).unwrap();
            if rank(mode) >= rank(lowest_running) { Decision::Run } else { Decision::Ask }
        };
        // Reads run in every mode, files and terminal listings included.
        for (tool, args) in [
            ("kybern_threads_search", json!({})),
            ("kybern_list_files", json!({})),
            ("kybern_list_terminals", json!({})),
            ("kybern_notes_search", json!({})),
        ] {
            let class = crate::network::forward::classify(tool);
            assert_eq!(crate::network::forward::decide(mode, class), Decision::Run);
            matrix_cell(&p, mode, tool, args, Decision::Run).await.unwrap_or_else(|error| panic!("{tool} at {mode:?}: {error:#}"));
        }
        // Operate: a card below Auto.
        let class = ToolClass::Operate;
        assert_eq!(crate::network::forward::decide(mode, class), ask_unless(PermissionMode::Auto));
        let shown = matrix_cell(&p, mode, "kybern_preview_open", json!({"target": "https://example.com/forwarded"}), ask_unless(PermissionMode::Auto)).await;
        assert!(shown.is_ok(), "preview at {mode:?}: {shown:?}");
        // Note writes: the notes-and-tasks consent, below Auto.
        let title = format!("From a at {mode:?}");
        assert_eq!(crate::network::forward::decide(mode, ToolClass::NoteWrite), ask_unless(PermissionMode::Auto));
        let note = matrix_cell(&p, mode, "kybern_note_create", json!({"title": title, "body": "hello from a"}), ask_unless(PermissionMode::Auto)).await;
        assert!(note.is_ok(), "note at {mode:?}: {note:?}");
        // Terminal commands: a card until Full access.
        assert_eq!(crate::network::forward::decide(mode, ToolClass::TerminalRun), ask_unless(PermissionMode::FullAccess));
        let ran = matrix_cell(
            &p,
            mode,
            "kybern_run_in_terminal",
            json!({"command": "echo forwarded-ok", "reason": "matrix", "timeout_seconds": 20}),
            ask_unless(PermissionMode::FullAccess),
        )
        .await
        .unwrap();
        assert_eq!(ran["status"], "exited", "{mode:?}: {ran}");
        assert!(ran["output"].as_str().unwrap().contains("forwarded-ok"), "{ran}");
    }
    // All of it was recorded on one inbound thread, with the caller's mode of the moment on every call.
    let inbound = p.inbound_on_b();
    assert_eq!(inbound.len(), 1, "one inbound thread per origin thread and project: {inbound:?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_forwarded_read_runs_on_the_other_machine_and_leaves_audit_events_on_an_inbound_thread() {
    let Some(p) = Pair::new().await else { return };
    p.set_mode(PermissionMode::Auto);
    let listing = p.on_b("kybern_list_files", json!({})).await.unwrap();
    assert_eq!(listing["ran_on"], json!(crate::rpc::hostname()), "{listing}");
    assert!(listing.to_string().contains("tracked.txt"), "b's own checkout was read: {listing}");
    let file = p.on_b("kybern_read_file", json!({"path": "tracked.txt"})).await.unwrap();
    assert!(file["content"].as_str().unwrap_or_default().contains("one"), "{file}");

    // The inbound thread: hidden, stamped with where it came from, in b's checkout of the repository.
    let inbound = p.inbound_on_b();
    assert_eq!(inbound.len(), 1);
    let thread = &inbound[0];
    assert_eq!(thread.cwd, p.repo_b.to_string_lossy());
    let info = thread.inbound.as_ref().expect("inbound info");
    assert_eq!((info.machine_id.as_str(), info.thread_id, info.title.as_str()), (p.a.id().as_str(), p.parent.id, "Parent on a"));
    let origin = thread.origin.as_ref().expect("origin");
    assert_eq!((origin.machine_id.as_str(), origin.thread_id, origin.hops.as_slice()), (p.a.id().as_str(), Some(p.parent.id), [p.a.id()].as_slice()));
    assert!(matches!(origin.kind, OriginKind::ToolCall));
    assert!(thread.title.contains("Parent on a"), "{}", thread.title);

    // Every call is a started and a completed event naming the caller.
    let events = p.events_on_b(thread.id);
    let started: Vec<&ToolCall> = events
        .iter()
        .filter_map(|event| match event {
            EventPayload::ToolCallStarted { call, .. } => Some(call),
            _ => None,
        })
        .collect();
    assert_eq!(started.iter().map(|call| call.name.as_str()).collect::<Vec<_>>(), ["kybern_list_files", "kybern_read_file"]);
    assert_eq!(started[0].input["from"]["machine_id"], json!(p.a.id()));
    assert_eq!(started[0].input["from"]["thread_id"], json!(p.parent.id));
    assert_eq!(started[0].input["from"]["permission_cap"], "auto");
    let completed = events.iter().filter(|event| matches!(event, EventPayload::ToolCallCompleted { is_error: false, .. })).count();
    assert_eq!(completed, 2);
    // Each call's turn ends with it (no "working" thread on b), and its bubble names the calling thread once.
    assert_eq!(p.turns_on_b(thread.id), [true, false, true, false]);
    let bubble = events.iter().find_map(|event| match event {
        EventPayload::TurnStarted { message, .. } => Some(message.plain_text()),
        _ => None,
    });
    assert_eq!(bubble.as_deref(), Some(format!("Tool calls from {} · Parent on a", crate::rpc::hostname()).as_str()));

    // Nothing can message it (`threads.list` leaves it out unless `include_inbound`).
    let error = p.b.state.orchestrator.send(thread.id, UserMessage::text("hello?")).await.unwrap_err();
    assert!(error.to_string().contains("only records"), "{error}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_inbound_threads_origin_comes_from_the_session_and_not_from_the_payload() {
    let Some(p) = Pair::new().await else { return };
    let mut params = p.call_params("kybern_threads_search", json!({}), PermissionMode::Auto);
    params.origin.machine_id = "mallory".into();
    params.origin.machine_name = "mallory".into();
    let result = p.serve_on_b(params).await.unwrap();
    let thread = p.b.state.store.thread_get(result.inbound_thread_id).unwrap().unwrap();
    let origin = thread.origin.unwrap();
    assert_eq!((origin.machine_id, origin.machine_name), (p.a.id(), crate::rpc::hostname()), "the session's machine, named by b's own membership");
    assert_eq!(origin.hops, vec![p.a.id()]);
    assert_eq!(thread.inbound.unwrap().machine_id, p.a.id());
    assert_eq!(p.inbound_on_b().len(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_fence_refuses_what_changes_projects_settings_or_the_network_at_every_mode() {
    let Some(p) = Pair::new().await else { return };
    for cap in [PermissionMode::Supervised, PermissionMode::AcceptEdits, PermissionMode::Auto, PermissionMode::FullAccess] {
        for tool in [
            "kybern_git",
            "kybern_coordinator_propose_brief",
            "kybern_request_secret",
            "kybern_request_login",
            "kybern_html_publish",
            "kybern_task_claim",
            "kybern_agent_delegate",
            "projects.add",
            "settings.update",
            "network.remove",
        ] {
            let error = p.serve_on_b(p.call_params(tool, json!({}), cap)).await.unwrap_err();
            assert_eq!(error.code, codes::FORBIDDEN, "{tool} at {cap:?}: {error:?}");
        }
    }
    assert!(p.inbound_on_b().is_empty(), "a refused call leaves no inbound thread behind");

    // The agent on a hears it before anything is sent.
    for tool in ["kybern_request_secret", "kybern_html_publish", "kybern_task_claim"] {
        let error = p.on_b(tool, json!({})).await.unwrap_err().to_string();
        assert!(error.contains("cannot run on another machine"), "{tool}: {error}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn below_full_access_a_call_may_change_only_threads_the_calling_machine_started() {
    let Some(p) = Pair::new().await else { return };
    // Two idle threads on b: one a started (a remote child), one the user's own.
    let project = p.b.state.store.projects_list().unwrap().into_iter().find(|project| project.name == "repo-b").unwrap();
    let own = |title: &str, origin: Option<Origin>| {
        let now = chrono::Utc::now();
        Thread {
            id: Uuid::now_v7(),
            project_id: project.id,
            title: title.into(),
            provider: ProviderInstance::default_for(ProviderKind::ClaudeCode),
            model: None,
            effort: None,
            permission_mode: PermissionMode::Supervised,
            status: ThreadStatus::Idle,
            worktree: None,
            cwd: project.path.clone(),
            provider_session_id: None,
            pinned: false,
            created_at: now,
            updated_at: now,
            last_seq: 0,
            parent_thread_id: None,
            coordinator_project_id: None,
            origin,
            inbound: None,
            moved: None,
            older_at: None,
            keep_out_of_older: false,
            done_at: None,
            latest_reply_preview: None, sandbox: None,
            subagent: None,
            delegation: None,
            members: Vec::new(),
        }
    };
    let started_by_a = own(
        "Started by a",
        Some(Origin {
            machine_id: p.a.id(),
            machine_name: "a".into(),
            thread_id: Some(p.parent.id),
            operation_id: Uuid::now_v7(),
            kind: OriginKind::Composer,
            permission_cap: PermissionMode::Supervised,
            hops: vec![p.a.id()],
        }),
    );
    let users = own("The user's thread on b", None);
    for thread in [&started_by_a, &users] {
        p.b.state.store.thread_upsert(thread).unwrap();
    }
    let send = |thread: &Thread| json!({"thread_id": thread.id, "body": "hello", "operation_id": Uuid::now_v7()});

    for cap in [PermissionMode::Supervised, PermissionMode::AcceptEdits, PermissionMode::Auto] {
        let error = p.serve_on_b(p.call_params("kybern_thread_send", send(&users), cap)).await.unwrap_err();
        assert_eq!(error.code, codes::FORBIDDEN, "{cap:?}: {error:?}");
        assert!(error.message.contains("not started by"), "{}", error.message);
        let error = p.serve_on_b(p.call_params("kybern_thread_interrupt", json!({"thread_id": users.id}), cap)).await.unwrap_err();
        assert_eq!(error.code, codes::FORBIDDEN, "{cap:?}: {error:?}");
    }
    // Its own work is fair game, once the (Auto) call is allowed to run.
    let own_call = p.serve_on_b(p.call_params("kybern_thread_send", send(&started_by_a), PermissionMode::Auto)).await;
    assert!(own_call.is_ok(), "{own_call:?}");
    // Full access is stamped but not fenced.
    let full = p.serve_on_b(p.call_params("kybern_thread_send", send(&users), PermissionMode::FullAccess)).await;
    assert!(full.is_ok(), "{full:?}");
    // Never an inbound thread: it has no agent.
    let inbound = p.serve_on_b(p.call_params("kybern_threads_search", json!({}), PermissionMode::Auto)).await.unwrap().inbound_thread_id;
    let error = p.serve_on_b(p.call_params("kybern_thread_send", send(&p.b.state.store.thread_get(inbound).unwrap().unwrap()), PermissionMode::FullAccess)).await.unwrap_err();
    assert!(error.message.contains("only records"), "{error:?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn there_is_no_second_hop_at_any_mode() {
    let Some(p) = Pair::new().await else { return };
    for cap in [PermissionMode::Supervised, PermissionMode::FullAccess] {
        // The target refuses a call that already crossed a machine, and one whose hop is not the session's.
        let mut twice = p.call_params("kybern_threads_search", json!({}), cap);
        twice.origin.hops = vec!["somewhere-else".into(), p.a.id()];
        assert_eq!(p.serve_on_b(twice).await.unwrap_err().code, codes::FORBIDDEN);
        let mut forged = p.call_params("kybern_threads_search", json!({}), cap);
        forged.origin.hops = vec!["somewhere-else".into()];
        assert_eq!(p.serve_on_b(forged).await.unwrap_err().code, codes::FORBIDDEN);
        let mut none = p.call_params("kybern_threads_search", json!({}), cap);
        none.origin.hops.clear();
        assert_eq!(p.serve_on_b(none).await.unwrap_err().code, codes::FORBIDDEN);
    }
    // The calling side refuses work another machine started: a thread with an origin, or an inbound one.
    let mut thread = p.a.state.store.thread_get(p.parent.id).unwrap().unwrap();
    thread.origin = Some(Origin {
        machine_id: p.b.id(),
        machine_name: "b".into(),
        thread_id: None,
        operation_id: Uuid::now_v7(),
        kind: OriginKind::Delegation { task_id: Uuid::now_v7().to_string() },
        permission_cap: PermissionMode::FullAccess,
        hops: vec![p.b.id()],
    });
    p.a.state.store.thread_upsert(&thread).unwrap();
    p.set_mode(PermissionMode::FullAccess);
    let error = p.on_b("kybern_threads_search", json!({})).await.unwrap_err().to_string();
    assert!(error.contains("third machine"), "{error}");
    assert!(p.inbound_on_b().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn files_and_terminals_need_their_own_capability_on_the_target() {
    let Some(p) = Pair::new().await else { return };
    p.set_mode(PermissionMode::FullAccess);
    p.b.membership().set(&format!("allow.{}.files", p.b.id()), json!(false)).unwrap();
    let error = p.on_b("kybern_read_file", json!({"path": "tracked.txt"})).await.unwrap_err().to_string();
    assert!(error.contains("\"files\"") && error.contains("Settings → Machines"), "{error}");
    let error = p.on_b("kybern_list_files", json!({})).await.unwrap_err().to_string();
    assert!(error.contains("\"files\""), "{error}");
    // Other reads and terminals still work.
    assert!(p.on_b("kybern_threads_search", json!({})).await.is_ok());
    assert!(p.on_b("kybern_list_terminals", json!({})).await.is_ok());

    p.b.membership().set(&format!("allow.{}.terminals", p.b.id()), json!(false)).unwrap();
    let error = p.on_b("kybern_list_terminals", json!({})).await.unwrap_err().to_string();
    assert!(error.contains("\"terminals\""), "{error}");
    let error = p.on_b("kybern_run_in_terminal", json!({"command": "echo no", "reason": "scope"})).await.unwrap_err().to_string();
    assert!(error.contains("\"terminals\""), "{error}");

    p.b.membership().set(&format!("allow.{}.tools", p.b.id()), json!(false)).unwrap();
    let error = p.on_b("kybern_threads_search", json!({})).await.unwrap_err().to_string();
    assert!(error.contains("machine:tools"), "{error}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_tool_call_to_an_offline_machine_fails_at_once_and_never_queues() {
    let Some(p) = Pair::new().await else { return };
    p.b_offline().await;
    let started = std::time::Instant::now();
    let error = p.on_b("kybern_threads_search", json!({})).await.unwrap_err().to_string();
    assert!(started.elapsed() < Duration::from_secs(5), "it failed at once");
    assert!(error.contains("is offline") && error.contains("kybern_agent_delegate"), "{error}");
    assert!(p.outbox().is_empty(), "tool calls never queue: {:?}", p.outbox());
    let error = p.tool("kybern_threads_search", json!({"machine": "nowhere"})).await.unwrap_err().to_string();
    assert!(error.contains("no machine called"), "{error}");
    // The machine's own name runs the tool here.
    let here = p.tool("kybern_threads_search", json!({"machine": crate::rpc::hostname()})).await.unwrap();
    assert!(here.get("ran_on").is_none());
    p.b_online().await;
    assert!(p.on_b("kybern_threads_search", json!({})).await.is_ok());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_repeated_operation_runs_once_and_a_decline_reaches_the_agent() {
    let Some(p) = Pair::new().await else { return };
    let mut params = p.call_params("kybern_note_create", json!({"title": "Once only", "body": "x", "operation_id": Uuid::now_v7()}), PermissionMode::Auto);
    let first = p.serve_on_b(params.clone()).await.unwrap();
    params.args["body"] = json!("a retry that must not run");
    let second = p.serve_on_b(params).await.unwrap();
    assert_eq!(first.result, second.result, "the repeated operation answers with the first run");
    let found = p.serve_on_b(p.call_params("kybern_notes_search", json!({"query": "Once only"}), PermissionMode::Auto)).await.unwrap();
    assert_eq!(found.result["notes"].as_array().map(Vec::len), Some(1), "{}", found.result);

    // A declined card is an error the agent can read, and nothing happened.
    p.set_mode(PermissionMode::Supervised);
    let call = p.on_b("kybern_preview_open", json!({"target": "https://example.com/declined"}));
    let decline = async {
        let card = eventually(|| async { p.pending_on_b().into_iter().next() }).await;
        assert!(card.summary.starts_with(&format!("From {} · Parent on a", crate::rpc::hostname())), "{}", card.summary);
        p.b.state.orchestrator.respond_approval(card.id, ApprovalDecision::Deny { reason: None }).await.unwrap();
    };
    let (result, ()) = tokio::join!(call, decline);
    assert!(result.unwrap_err().to_string().contains("declined"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn kybern_machines_lists_the_network_without_addresses_or_keys() {
    let Some(p) = Pair::new().await else { return };
    let listing = p.tool("kybern_machines", json!({})).await.unwrap();
    let machines = listing["machines"].as_array().unwrap();
    assert_eq!(machines.len(), 2, "{listing}");
    let this = machines.iter().find(|machine| machine["this_machine"] == true).unwrap();
    let other = machines.iter().find(|machine| machine["machine_id"] == json!(p.b.id())).unwrap();
    assert_eq!((this["machine_id"].clone(), this["name"].clone()), (json!(p.a.id()), json!(crate::rpc::hostname())));
    assert_eq!((other["name"].clone(), other["status"].as_str()), (json!(crate::rpc::hostname()), Some("online")));
    assert!(other["os"].as_str().is_some() && other["allows"]["tools"] == true && other["allows"]["clipboard_auto"] == false, "{other}");
    assert!(other["features"].as_array().unwrap().iter().any(|f| f == "tools.forward.v1"));
    let projects = other["projects"].as_array().expect("b answered about itself");
    assert!(projects.iter().any(|project| project["name"] == "repo-b" && project["repo"]["root_commit"].is_string()), "{other}");
    // A listing changes nothing on b, so b keeps no inbound thread (and no turn) for it.
    assert!(p.inbound_on_b().is_empty(), "{:?}", p.inbound_on_b());
    let text = listing.to_string();
    for forbidden in ["signing_key", "sealing_key", "127.", "token", "address"] {
        assert!(!text.contains(forbidden), "kybern_machines must not show {forbidden}: {text}");
    }
    // Offline members stay listed, with the reason their projects are missing.
    p.b_offline().await;
    let listing = p.tool("kybern_machines", json!({})).await.unwrap();
    let other = listing["machines"].as_array().unwrap().iter().find(|machine| machine["machine_id"] == json!(p.b.id())).unwrap().clone();
    assert_eq!(other["status"], "offline");
    assert!(other["projects"].is_null() && other["note"].as_str().unwrap().contains("not online"), "{other}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn archiving_the_calling_thread_archives_its_inbound_thread() {
    let Some(p) = Pair::new().await else { return };
    p.set_mode(PermissionMode::Auto);
    p.on_b("kybern_threads_search", json!({})).await.unwrap();
    let inbound = p.inbound_on_b().remove(0);
    assert_eq!(inbound.status, ThreadStatus::Idle);
    p.a.state.orchestrator.archive_thread(p.parent.id).await.unwrap();
    eventually(|| async { (p.inbound_on_b()[0].status == ThreadStatus::Archived).then_some(()) }).await;
    assert!(p.b.state.orchestrator.inner.sessions.lock().await.get(&inbound.id).is_none(), "its inert session is gone");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_dev_server_on_the_other_machine_is_previewed_from_here_through_a_forwarded_port() {
    let Some(p) = Pair::new().await else { return };
    let dev = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dev_port = dev.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = dev.accept().await else { return };
            tokio::spawn(async move {
                use tokio::io::{AsyncReadExt, AsyncWriteExt};
                // Answer after the request, as a server does: over the direct path an early answer reaches
                // the client before it has sent anything.
                let mut request = Vec::new();
                let mut buffer = [0u8; 1024];
                while !request.windows(4).any(|w| w == b"\r\n\r\n") {
                    match socket.read(&mut buffer).await {
                        Ok(0) | Err(_) => return,
                        Ok(read) => request.extend_from_slice(&buffer[..read]),
                    }
                }
                let _ = socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok").await;
            });
        }
    });
    // Below Auto the forward would need an approval the calling side cannot show, so it says what to do instead.
    p.set_mode(PermissionMode::Supervised);
    let asked = p.on_b("kybern_preview_open", json!({"target": format!("http://localhost:{dev_port}/app")})).await;
    assert!(asked.unwrap_err().to_string().contains("needs your approval"));
    assert!(p.a.state.network.ports.views().is_empty());

    p.set_mode(PermissionMode::Auto);
    let shown = p.on_b("kybern_preview_open", json!({"target": format!("http://localhost:{dev_port}/app?x=1")})).await.unwrap();
    let forwards = p.a.state.network.ports.views();
    assert_eq!(forwards.len(), 1, "{shown}");
    assert_eq!((forwards[0].remote_port, forwards[0].machine_id.as_str()), (dev_port, p.b.id().as_str()));
    // The page the tool shows is the forwarded port on this machine, and it answers with b's dev server.
    assert_eq!(shown["target"], format!("http://localhost:{}/app?x=1", forwards[0].local_port), "{shown}");
    let body = reqwest::get(format!("http://127.0.0.1:{}/", forwards[0].local_port)).await.unwrap().text().await.unwrap();
    assert_eq!(body, "ok");
    assert!(shown.get("ran_on").is_none(), "the tool ran here");
    assert!(p.inbound_on_b().is_empty(), "nothing ran on b");
    // A file of b is still b's to show: the tool runs there.
    let elsewhere = p.on_b("kybern_preview_open", json!({"target": "mockups/missing.html"})).await;
    assert!(elsewhere.is_err(), "{elsewhere:?}");
    assert_eq!(p.inbound_on_b().len(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn computer_tools_run_on_the_machine_that_has_them_ready_and_ask_there() {
    use crate::computer::fake::{Fake, everything};
    let Some(p) = Pair::new().await else { return };
    p.set_mode(PermissionMode::FullAccess);
    // Not set up on b: the call fails there and says so; nothing is offered in presence.
    assert!(!p.b.state.network.features().iter().any(|feature| feature == kybern_protocol::features::COMPUTER_USE_V1));
    let off = p.on_b("kybern_computer_apps", json!({})).await.unwrap_err().to_string();
    assert!(off.contains("Computer use is turned off"), "{off}");

    // Turn it on with a driver on b: presence lists the feature, and the call runs there.
    let computer = p.b.state.orchestrator.computer();
    computer.use_backend(Fake::new(everything()));
    let mut settings = p.b.state.settings.get();
    settings.computer_use.enabled = true;
    p.b.state.settings.set(settings).unwrap();
    eventually(|| async { p.b.state.network.features().iter().any(|feature| feature == kybern_protocol::features::COMPUTER_USE_V1).then_some(()) })
        .await;

    // Per-app consent is asked on b whatever the caller holds, as a card on the inbound thread.
    let call = p.on_b("kybern_computer_apps", json!({"launch": "Notes"}));
    let answer = async {
        let card = eventually(|| async { p.pending_on_b().into_iter().next() }).await;
        assert_eq!(card.thread_id, p.inbound_on_b()[0].id, "the card sits on the inbound thread");
        p.b.state.orchestrator.respond_approval(card.id, ApprovalDecision::AllowOnce).await.unwrap();
    };
    let (opened, ()) = tokio::join!(call, answer);
    let opened = opened.unwrap();
    let text = crate::computer::content_blocks(&opened).iter().filter_map(|block| block["text"].as_str().map(str::to_owned)).collect::<Vec<_>>().join("\n");
    assert!(text.contains("Opened Notes in the background"), "{text}");

    // Turning it off withdraws the feature again.
    let mut settings = p.b.state.settings.get();
    settings.computer_use.enabled = false;
    p.b.state.settings.set(settings).unwrap();
    eventually(|| async { (!p.b.state.network.features().iter().any(|feature| feature == kybern_protocol::features::COMPUTER_USE_V1)).then_some(()) })
        .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn messaging_a_finished_remote_child_reopens_both_copies_and_notifies_again() {
    let Some(p) = Pair::new().await else { return };
    // Exercise delivery after authorization; supervised forwarding otherwise waits
    // on the unrelated Operate consent card before any message reaches the child.
    p.set_mode(PermissionMode::Auto);
    let started = p.delegate(json!({"task":"Initial remote findings"})).await;
    let task = task_id_of(&started);
    let agent = p.agent("Initial remote findings").await;
    agent.finish("first remote result").await;
    eventually(|| async { (p.row(task).state == RemoteChildState::Completed).then_some(()) }).await;
    let child = p.child_on_b(task).unwrap();
    let old_seq = p.row(task).last_seq;
    let sent = p.on_b("kybern_thread_send", json!({"thread_id":child.id,"body":"Continue checking the second case"})).await.unwrap();
    assert!(sent["message_id"].is_string());
    // The harness runs the network/outbox workers, but the production queue
    // worker lives in lib.rs. Consume the accepted follow-up explicitly here.
    p.b.state.orchestrator.drain_queues().await.unwrap();
    // The inbound proxy has a different id from the delegating parent on a.
    eventually(|| async { agent.transcript().await.contains("Continue checking the second case").then_some(()) }).await;
    assert_eq!(p.child_on_b(task).unwrap().delegation.unwrap().status, DelegationStatus::Running);
    eventually(|| async { (p.row(task).state == RemoteChildState::Running).then_some(()) }).await;
    let reopened = p.row(task);
    assert!(reopened.last_seq > old_seq);
    assert!(reopened.info.result.is_none() && reopened.info.completed_at.is_none());
    let status = p.tool("kybern_agent_status", json!({"task_ids":[task]})).await.unwrap();
    assert_eq!(status["agents"][0]["status"], "running");
    p.end_parent_turn().await;
    agent.finish("second remote result").await;
    // With the first in front of it, when the parent had not read that one yet.
    let said = |text: &str| {
        text == "second remote result" || (text.starts_with("first remote result") && text.ends_with("second remote result"))
    };
    eventually(|| async { p.results().iter().any(|item| item.task_id == task && item.result.as_deref().is_some_and(said)).then_some(()) })
        .await;
    eventually(|| async { (p.row(task).state == RemoteChildState::Completed && p.row(task).info.parent_notified).then_some(()) }).await;
    assert_eq!(p.row(task).info.result.as_deref(), Some("second remote result"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn idle_inbound_session_is_not_counted_as_busy_and_undeliverable_queued_messages_resolve() {
    use crate::computer::fake::{Fake, everything};
    let Some(p) = Pair::new().await else { return };
    p.set_mode(PermissionMode::FullAccess);

    // Run a forwarded tool call on b so b creates an inbound thread and inert session.
    let _ = p.on_b("kybern_list_terminals", json!({})).await.unwrap();
    let inbound = p.inbound_on_b().into_iter().next().expect("inbound thread created on b");

    // Even before SESSION_IDLE expires, the idle inert session must not keep the daemon busy.
    let sessions = p.b.state.orchestrator.session_activity().await.unwrap();
    assert_eq!((sessions.live, sessions.idle), (0, 0), "idle inbound session has no child process");
    assert!(!crate::self_update::busy(&p.b.state, true).await.unwrap(), "idle inbound session must not block updates");

    // Enqueueing a new message to the inbound thread is rejected immediately.
    let new_msg = kybern_protocol::methods::QueuedMessage {
        id: Uuid::now_v7(),
        thread_id: inbound.id,
        message: UserMessage::text("should be rejected"),
    };
    let err = p.b.state.orchestrator.enqueue(new_msg).unwrap_err().to_string();
    assert!(err.contains("only records tool calls"), "{err}");

    // Simulate a legacy pending queued_messages row (and backing thread_message) addressed to the inbound thread.
    let sender = p
        .b
        .state
        .orchestrator
        .create_thread(methods::ThreadsCreateParams {
            pin_account: false,
            project_id: Some(inbound.project_id),
            provider: ProviderInstance::default_for(ProviderKind::ClaudeCode),
            model: None,
            effort: None,
            permission_mode: Some(PermissionMode::Auto),
            use_worktree: Some(false),
            base_branch: None,
            title: Some("Sender".into()),
            message: None,
            thread_id: None,
            message_id: None,
            members: None,
            base_branches: None, sandbox: None, })
        .await
        .unwrap();
    let stuck_id = Uuid::now_v7();
    let now = chrono::Utc::now();
    let record = ThreadMessageRecord {
        id: stuck_id,
        operation_id: Uuid::now_v7(),
        from_thread_id: Some(sender.id),
        to_thread_id: inbound.id,
        purpose: ThreadMessagePurpose::Message,
        reply_to: None,
        body: "stuck since Nov 10".into(),
        delivery: ThreadMessageDelivery::Queue,
        state: ThreadMessageState::Queued,
        held_reason: None,
        created_at: now,
        updated_at: now,
    };
    p.b.state.store.thread_message_insert(&record).unwrap();
    let stuck_queued = kybern_protocol::methods::QueuedMessage {
        id: stuck_id,
        thread_id: inbound.id,
        message: UserMessage::text("stuck since Nov 10"),
    };
    p.b.state.orchestrator.emit(inbound.id, None, EventPayload::MessageQueued { message: stuck_queued }).unwrap();
    assert_eq!(p.b.state.store.queue_list(Some(inbound.id)).unwrap().len(), 1);

    // Even before drain_queues runs, activity and self_update::busy ignore the undeliverable row.
    let activity = crate::maintenance::activity(&p.b.state).await.unwrap();
    assert_eq!(activity.queued_messages, 0, "undeliverable queued message must not count in activity");
    assert!(!crate::self_update::busy(&p.b.state, true).await.unwrap(), "undeliverable queued message must not block updates");

    // drain_queues drops it definitively, marks the thread message failed, and notifies the sender.
    assert!(!p.b.state.orchestrator.drain_queues().await.unwrap());
    assert!(p.b.state.store.queue_list(Some(inbound.id)).unwrap().is_empty(), "undeliverable message was dropped");
    assert_eq!(
        p.b.state.store.thread_message_get(stuck_id).unwrap().unwrap().state,
        ThreadMessageState::Failed,
        "backing thread message failed definitively"
    );
    let sender_events = p.b.state.store.events_for_thread(sender.id).unwrap();
    assert!(
        sender_events.iter().any(|ev| matches!(&ev.payload, EventPayload::ThreadMessageUpdated { message } if message.id == stuck_id && message.state == ThreadMessageState::Failed)),
        "sender thread was told the message failed"
    );

    // While a forwarded call IS waiting on an approval, session_activity counts it as busy (live=1, idle=0).
    let computer = p.b.state.orchestrator.computer();
    computer.use_backend(Fake::new(everything()));
    let mut settings = p.b.state.settings.get();
    settings.computer_use.enabled = true;
    p.b.state.settings.set(settings).unwrap();
    let call = p.on_b("kybern_computer_apps", json!({"launch": "Notes"}));
    let check_busy = async {
        let card = eventually(|| async { p.pending_on_b().into_iter().next() }).await;
        let active = p.b.state.orchestrator.session_activity().await.unwrap();
        assert_eq!((active.live, active.idle), (1, 0), "in-flight approval keeps inbound session busy");
        assert!(crate::self_update::busy(&p.b.state, true).await.unwrap());
        p.b.state.orchestrator.respond_approval(card.id, ApprovalDecision::Deny { reason: None }).await.unwrap();
    };
    let (_, ()) = tokio::join!(call, check_busy);
    let after = p.b.state.orchestrator.session_activity().await.unwrap();
    assert_eq!((after.live, after.idle), (0, 0), "once the call finishes, inbound session is idle again");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_inbound_turn_stays_open_only_while_a_card_waits_and_closes_once() {
    let Some(p) = Pair::new().await else { return };
    // A card nobody answers before the call's deadline: the call ends, the turn stays open for its retry.
    let mut asked = p.call_params("kybern_preview_open", json!({"target": "https://example.com/waiting"}), PermissionMode::Supervised);
    asked.deadline_ms = Some(1_000);
    assert!(p.serve_on_b(asked.clone()).await.is_err());
    let thread = p.inbound_on_b().remove(0);
    let card = p.pending_on_b().into_iter().next().expect("the card waits on b");
    assert_eq!(p.turns_on_b(thread.id), [true], "an unanswered card keeps the turn open");

    // Answered, the agent's retry of the same operation finds the card in that turn, runs, and ends it.
    p.b.state.orchestrator.respond_approval(card.id, ApprovalDecision::AllowOnce).await.unwrap();
    asked.deadline_ms = None;
    p.serve_on_b(asked).await.unwrap();
    assert_eq!(p.turns_on_b(thread.id), [true, false]);

    // Stop on a turn that waits ends it once and declines the card; nothing ends it a second time.
    let mut waiting = p.call_params("kybern_preview_open", json!({"target": "https://example.com/stopped"}), PermissionMode::Supervised);
    waiting.deadline_ms = Some(1_000);
    assert!(p.serve_on_b(waiting).await.is_err());
    assert_eq!(p.turns_on_b(thread.id), [true, false, true]);
    p.b.state.orchestrator.stop_thread(thread.id, "test").await.unwrap();
    assert!(p.pending_on_b().is_empty(), "Stop declined the card");
    assert_eq!(p.turns_on_b(thread.id), [true, false, true, false]);
    p.b.state.orchestrator.archive_inbound_threads(&p.a.id(), p.parent.id).await.unwrap();
    assert_eq!(p.turns_on_b(thread.id), [true, false, true, false], "archiving after Stop ends no turn twice");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_restart_closes_open_inbound_turns_and_archives_listing_only_inbound_threads() {
    let Some(p) = Pair::new().await else { return };
    let mut asked = p.call_params("kybern_preview_open", json!({"target": "https://example.com/restart"}), PermissionMode::Supervised);
    asked.deadline_ms = Some(1_000);
    assert!(p.serve_on_b(asked).await.is_err());
    let open = p.inbound_on_b().remove(0);
    assert_eq!(p.turns_on_b(open.id), [true]);

    // What an older version left for every `kybern_machines` listing: an inbound thread holding only that call.
    let origin_thread = Uuid::now_v7();
    let mut stray = open.clone();
    stray.id = Uuid::now_v7();
    stray.inbound.as_mut().unwrap().thread_id = origin_thread;
    p.b.state.store.thread_upsert(&stray).unwrap();
    let turn = Uuid::now_v7();
    let orchestrator = &p.b.state.orchestrator;
    orchestrator.emit(stray.id, Some(turn), EventPayload::TurnStarted { message_id: Uuid::now_v7(), message: UserMessage::text("Tool calls") }).unwrap();
    let call = ToolCall { id: "fwd:listing".into(), name: "kybern_machines".into(), input: json!({}), parent_id: None };
    orchestrator.emit(stray.id, Some(turn), EventPayload::ToolCallStarted { call, origin: EventOrigin::Root }).unwrap();

    orchestrator.recover_after_restart().await.unwrap();
    assert_eq!(p.turns_on_b(open.id), [true, false], "the open inbound turn was closed");
    assert!(p.pending_on_b().is_empty(), "its card was declined");
    let open = p.b.state.store.thread_get(open.id).unwrap().unwrap();
    assert_eq!(open.status, ThreadStatus::Idle, "a thread that recorded real calls stays");
    let stray = p.b.state.store.thread_get(stray.id).unwrap().unwrap();
    assert_eq!(stray.status, ThreadStatus::Archived, "a listing-only inbound thread is archived");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn settings_and_messages_aimed_at_an_inbound_thread_are_refused_with_a_problem() {
    let Some(p) = Pair::new().await else { return };
    let inbound = p.serve_on_b(p.call_params("kybern_threads_search", json!({}), PermissionMode::Auto)).await.unwrap().inbound_thread_id;
    let before = p.b.state.store.thread_get(inbound).unwrap().unwrap();
    let update = |permission_mode: Option<PermissionMode>, model: Option<String>| methods::ThreadsUpdateParams {
        thread_id: inbound,
        title: None,
        pinned: None,
        permission_mode,
        model,
        effort: None,
        keep_out_of_older: None,
        move_out_of_older: false,
        done: None,
    };
    let orchestrator = &p.b.state.orchestrator;
    let refusals = [
        orchestrator.update_session_fields(update(Some(PermissionMode::FullAccess), None)).await.unwrap_err(),
        orchestrator.update_session_fields(update(None, Some("other-model".into()))).await.unwrap_err(),
        orchestrator.update_thread_fields(update(Some(PermissionMode::FullAccess), None)).unwrap_err(),
        orchestrator.send(inbound, UserMessage::text("hello?")).await.unwrap_err(),
    ];
    for error in refusals {
        let problem = crate::problem::typed(&error).unwrap_or_else(|| panic!("an untyped refusal: {error:#}"));
        assert_eq!(problem.subject.as_deref(), Some(super::inbound::INBOUND_SUBJECT), "{error:#}");
        assert!(error.to_string().contains("only records"), "{error:#}");
    }
    let after = p.b.state.store.thread_get(inbound).unwrap().unwrap();
    assert_eq!((after.permission_mode, after.model), (before.permission_mode, before.model));
}

/// Machine b becomes a Mac with a simulator, and its person let agents use phones or not.
#[cfg(unix)]
async fn b_has_an_iphone(p: &Pair, agents: Option<bool>) -> crate::phones::pretend::Mac {
    let mac = crate::phones::pretend::Mac::for_daemon(&p.b.state.phones).await;
    let mut settings = p.b.state.settings.get();
    settings.phones.agents = agents;
    p.b.state.settings.set(settings).unwrap();
    let offers = p.b.state.phones.offers_agents();
    p.b.state.network.set_dynamic_feature(kybern_protocol::features::PHONES_AGENTS_V1, offers);
    mac
}

#[cfg(unix)]
fn told(answer: &serde_json::Value) -> String {
    crate::computer::content_blocks(answer).iter().filter_map(|block| block["text"].as_str().map(str::to_owned)).collect::<Vec<_>>().join("\n")
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_agent_uses_the_phone_of_another_machine_with_what_runs_on_its_own() {
    let Some(mut p) = Pair::new().await else { return };
    p.set_mode(PermissionMode::FullAccess);
    let mac = b_has_an_iphone(&p, Some(true)).await;
    let began = std::time::Instant::now();
    let phone = loop {
        let list = p.tool("kybern_phone_list", json!({})).await.unwrap();
        if let Some(phone) = list["phones"].as_array().and_then(|phones| phones.first()) {
            break phone["id"].as_str().unwrap().to_owned();
        }
        assert!(began.elapsed() < WAIT, "{list} {:?}", p.a.state.network.peers.status(&p.b.id()).presence);
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    assert!(phone.ends_with(crate::phones::pretend::PHONE) && phone.contains('/'), "it says its machine: {phone}");

    // A page that only a serves, on a's own loopback, and a file that only a has.
    let page = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = page.local_addr().unwrap().port();
    tokio::spawn(async move { axum::serve(page, axum::Router::new().fallback(|| async { "the shop of a" })).await });
    std::fs::write(std::path::Path::new(&p.parent.cwd).join("shop.apk"), "an app that was built on a").unwrap();

    let opened = p.tool("kybern_phone_open", json!({ "phone": phone })).await.unwrap();
    assert_eq!(opened["state"], "on", "{opened}");
    let commands = json!({ "commands": [format!("open http://localhost:{port}/cart"), "snapshot -i", "press @e4 --settle"] });
    let said = told(&p.tool("kybern_phone_use", commands).await.unwrap());
    assert!(said.contains("the shop of a"), "{said}");
    assert!(!said.contains("didn't run"), "{said}");
    let installed = told(&p.tool("kybern_phone_use", json!({ "commands": ["install shop.apk"] })).await.unwrap());
    assert!(installed.contains("an app that was built on a"), "{installed}");
    assert!(std::fs::read_dir(mac.folder()).is_ok());

    // b goes away in the middle: the agent hears it, and doesn't wait for ever.
    p.b.stop();
    let gone = tokio::time::timeout(Duration::from_secs(40), p.tool("kybern_phone_use", json!({ "commands": ["snapshot -i"] }))).await;
    let gone = gone.expect("it ends").unwrap_err().to_string();
    assert!(!gone.contains("panicked") && gone.len() > 10, "{gone}");
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn phones_are_kept_from_agents_until_the_person_allows_it() {
    let Some(p) = Pair::new().await else { return };
    p.set_mode(PermissionMode::FullAccess);
    for answer in [None, Some(false)] {
        let _mac = b_has_an_iphone(&p, answer).await;
        let no = p.on_b("kybern_phone_open", json!({ "phone": crate::phones::pretend::PHONE })).await.unwrap_err().to_string();
        assert!(no.contains("Agents may not use phones"), "{no}");
        assert_eq!(p.tool("kybern_phone_list", json!({})).await.unwrap()["phones"], json!([]));
    }
}

/// The whole way: an agent on a, a sandbox that b keeps, and its phone.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_agent_uses_the_phone_of_a_sandbox_that_another_machine_keeps() {
    use crate::sandbox::fake::{self, FakeService};
    use crate::sandbox::{setup, systems};
    let Some(p) = Pair::new().await else { return };
    p.set_mode(PermissionMode::FullAccess);
    let (b, service) = (&p.b.state, FakeService::new());
    service.set_capabilities(|can| can.copy = false);
    let project = b.store.projects_list().unwrap().into_iter().find(|project| project.name == "repo-b").unwrap();
    run_git(p.cluster.dir.path(), &["clone", "-q", p.repo_b.to_str().unwrap(), service.image().join(crate::sandbox::project_dir(&project)).to_str().unwrap()]);
    setup::decide(&b.store, project.id, SandboxSetupState::Declined, Vec::new()).unwrap();
    crate::sandbox::project::set_agents(&b.store, project.id, SandboxAgentsPermission::Allowed).unwrap();
    let mut settings = b.settings.get();
    (settings.sandboxes.enabled, settings.phones.agents) = (true, Some(true));
    b.settings.set(settings).unwrap();
    b.sandboxes.connect_service(service.clone());
    tokio::spawn(crate::sandbox::run(b.clone()));
    tokio::spawn(crate::sandbox::keep::run(b.clone()));
    let client = kybern_client::Client::connect(&kybern_client::Endpoint { url: p.b.ws_url(), token: p.b.device_token(&Scope::ALL) }).await.unwrap();
    let made = client.call_raw("sandboxes.create", json!({ "project_id": project.id, "service": fake::ID, "name": "pocket" })).await.unwrap();
    let box_id: Uuid = made["box_id"].as_str().unwrap().parse().unwrap();
    eventually(|| async { (b.store.sandbox_box(box_id).unwrap().unwrap().state == SandboxBoxState::Asleep).then_some(()) }).await;
    b.store.sandbox_box_update(box_id, |row| systems::set(row, Some(SandboxSystem::Android))).unwrap();
    b.network.set_dynamic_feature(kybern_protocol::features::PHONES_AGENTS_V1, true);

    let listed = eventually(|| async { p.tool("kybern_phone_list", json!({})).await.unwrap()["phones"].get(0).cloned() }).await;
    let id = listed["id"].as_str().unwrap();
    assert!(id.ends_with(&format!("/box:{box_id}")) && listed["machine"] == "pocket" && listed["state"] == "off", "{listed}");
    let without_project = p.serve_on_b(p.call_params("kybern_phone_list", json!({}), PermissionMode::FullAccess)).await.unwrap();
    assert_eq!(without_project.result["phones"], json!([]), "a chat of another project");

    let phone = async {
        let there = eventually(|| async { service.daemon(box_id).await }).await;
        crate::phones::pretend::Mac::for_daemon(&there.phones).await
    };
    let (opened, _phone) = tokio::join!(p.tool("kybern_phone_open", json!({ "phone": id })), phone);
    assert_eq!(opened.unwrap()["state"], "on");
    let page = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = page.local_addr().unwrap().port();
    tokio::spawn(async move { axum::serve(page, axum::Router::new().fallback(|| async { "the shop of a" })).await });
    let commands = json!({ "commands": [format!("open http://localhost:{port}/cart")] });
    let said = told(&p.tool("kybern_phone_use", commands).await.unwrap());
    assert!(said.contains("the shop of a"), "{said}");
    std::fs::write(std::path::Path::new(&p.parent.cwd).join("shop.apk"), "an app that was built on a").unwrap();
    let installed = told(&p.tool("kybern_phone_use", json!({ "commands": ["install shop.apk"] })).await.unwrap());
    assert_eq!(installed, "an app that was built on a");
    p.tool("kybern_phone_close", json!({})).await.unwrap();
    service.close();
}

/// The person's card on a, as soon as an agent's call brings it up.
#[cfg(unix)]
async fn phones_card(p: &Pair) -> ApprovalRequest {
    let ours = |card: &ApprovalRequest| card.tool_name == PHONES_AGENTS_TOOL;
    eventually(|| async { p.a.state.store.approvals_pending(None).unwrap().into_iter().find(ours) }).await
}

/// Machine b is a Mac with a simulator, nobody said yet whether agents may use phones, and a knows that.
#[cfg(unix)]
async fn nobody_said(p: &Pair) -> crate::phones::pretend::Mac {
    p.set_mode(PermissionMode::FullAccess);
    let mac = crate::phones::pretend::Mac::for_daemon(&p.b.state.phones).await;
    for machine in [&p.a, &p.b] {
        tokio::spawn(crate::phones::run(machine.state.clone()));
    }
    let asks = || async { (!p.a.state.orchestrator.machines_that_ask_about_phones().is_empty()).then_some(()) };
    eventually(asks).await;
    mac
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn one_answer_in_a_chat_lets_agents_use_the_phones_of_every_machine() {
    let Some(p) = Pair::new().await else { return };
    let _mac = nobody_said(&p).await;
    assert!(p.a.state.orchestrator.phone_tools_offered(&p.parent), "the agent can ask");
    let direct = p.on_b("kybern_phone_open", json!({ "phone": crate::phones::pretend::PHONE })).await.unwrap_err().to_string();
    assert!(direct.contains("Agents may not use phones"), "the phone's machine tells nothing before the answer: {direct}");

    let (list, ()) = tokio::join!(p.tool("kybern_phone_list", json!({})), async {
        let card = phones_card(&p).await;
        assert_eq!((card.thread_id, &card.input), (p.parent.id, &json!({})), "nothing about phones is on it");
        p.a.state.orchestrator.respond_approval(card.id, ApprovalDecision::AllowAlways).await.unwrap();
    });
    let list = list.unwrap();
    assert!(list["phones"][0]["id"].as_str().is_some_and(|id| id.ends_with(crate::phones::pretend::PHONE)), "{list}");
    for machine in [&p.a, &p.b] {
        assert_eq!(machine.state.settings.get().phones.agents, Some(true));
    }
    assert!(p.pending_on_b().is_empty(), "nobody is asked twice");
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_no_in_a_chat_counts_everywhere_and_is_not_asked_again() {
    let Some(p) = Pair::new().await else { return };
    let _mac = nobody_said(&p).await;
    let (list, ()) = tokio::join!(p.tool("kybern_phone_list", json!({})), async {
        let card = phones_card(&p).await;
        p.a.state.orchestrator.respond_approval(card.id, ApprovalDecision::Deny { reason: None }).await.unwrap();
    });
    assert!(list.unwrap_err().to_string().contains("doesn't let agents"));
    eventually(|| async { (p.b.state.settings.get().phones.agents == Some(false)).then_some(()) }).await;
    let again = p.tool("kybern_phone_list", json!({})).await.unwrap_err().to_string();
    assert!(again.contains("Agents may not use phones"), "{again}");
    assert!(!p.a.state.orchestrator.phone_tools_offered(&p.parent), "the next session has no such tools");
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_answer_given_elsewhere_closes_the_card_in_the_chat() {
    let Some(p) = Pair::new().await else { return };
    let _mac = nobody_said(&p).await;
    let (list, ()) = tokio::join!(p.tool("kybern_phone_list", json!({})), async {
        phones_card(&p).await;
        // In the panel, which saves it on its own machine alone. The other one waits for an answer and gets the same.
        let settings = p.a.state.settings.get();
        p.a.state.settings.set(Settings { phones: PhoneSettings { agents: Some(true) }, ..settings }).unwrap();
    });
    assert_eq!(list.unwrap()["phones"].as_array().map(Vec::len), Some(1));
    assert!(p.a.state.store.approvals_pending(None).unwrap().is_empty());
    assert_eq!(p.b.state.settings.get().phones.agents, Some(true));
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_turn_that_ends_is_no_answer_about_phones() {
    let Some(p) = Pair::new().await else { return };
    let _mac = nobody_said(&p).await;
    let (list, ()) = tokio::join!(p.tool("kybern_phone_list", json!({})), async {
        phones_card(&p).await;
        p.a.state.orchestrator.stop_thread(p.parent.id, "test").await.unwrap();
    });
    assert!(list.is_err());
    assert_eq!(p.a.state.settings.get().phones.agents, None);
}
