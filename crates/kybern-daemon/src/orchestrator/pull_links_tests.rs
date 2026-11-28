// Pull request cards (#297 §6): what a turn's shell calls link. Included into
// `orchestrator::tests` for its fixture and the `git_in` helper.

/// A finished shell call in `turn`, the way any harness's tool events record it.
fn shell_call(fixture: &Fixture, thread: &Thread, turn: TurnId, id: &str, input: serde_json::Value, output: serde_json::Value) {
    let call = ToolCall { id: id.into(), name: "Bash".into(), input, parent_id: None };
    fixture.orchestrator.emit(thread.id, Some(turn), EventPayload::ToolCallStarted { call, origin: EventOrigin::Root }).unwrap();
    fixture
        .orchestrator
        .emit(
            thread.id,
            Some(turn),
            EventPayload::ToolCallCompleted { tool_call_id: id.into(), output, output_omitted: false, stream_recoverable: false, is_error: false },
        )
        .unwrap();
}

fn pull_links(fixture: &Fixture, thread: &Thread) -> Vec<(Option<TurnId>, u64, PullRequestLinkReason)> {
    fixture
        .store
        .events_for_thread(thread.id)
        .unwrap()
        .into_iter()
        .filter_map(|event| match event.payload {
            EventPayload::PullRequestLinked { link } => Some((event.turn_id, link.number, link.reason)),
            _ => None,
        })
        .collect()
}

#[tokio::test]
async fn gh_pr_create_output_links_its_pull_request_once_per_turn() {
    let fixture = Fixture::new();
    let thread = fixture.thread(ThreadStatus::Idle);
    let turn = Uuid::now_v7();
    // Codex's argv through `bash -lc`, with stdout in an object; then the same URL again from `gh pr view`.
    shell_call(
        &fixture,
        &thread,
        turn,
        "create",
        json!({"command": ["bash", "-lc", "git push -u origin feat && gh pr create --fill"]}),
        json!({"stdout": "Creating pull request for feat into main in acme/app\n\nhttps://github.com/acme/app/pull/42\n", "exit_code": 0}),
    );
    shell_call(
        &fixture,
        &thread,
        turn,
        "again",
        json!({"command": "gh pr create --title Retry"}),
        json!("a pull request for branch \"feat\" into branch \"main\" already exists:\nhttps://github.com/acme/app/pull/42"),
    );
    // `gh` is missing here: the printed URL is enough, and the push finds nothing more.
    let missing = fixture.root.join("no-gh");
    fixture.orchestrator.link_turn_pull_requests(&thread, turn, &missing.to_string_lossy()).await;
    fixture.orchestrator.link_turn_pull_requests(&thread, turn, &missing.to_string_lossy()).await;
    assert_eq!(pull_links(&fixture, &thread), [(Some(turn), 42, PullRequestLinkReason::Created)]);
}

#[cfg(unix)]
#[tokio::test]
async fn a_push_to_a_branch_with_an_open_pull_request_links_it() {
    let fixture = Fixture::new();
    let remote = fixture.root.join("remote.git");
    let clone = fixture.root.join("app");
    std::fs::create_dir_all(&clone).unwrap();
    git_in(&fixture.root, &["init", "-q", "--bare", &remote.to_string_lossy()]);
    for args in [
        &["init", "-q"][..],
        &["symbolic-ref", "HEAD", "refs/heads/feat"],
        &["config", "user.name", "T"],
        &["config", "user.email", "t@example.com"],
        &["config", "commit.gpgsign", "false"],
        &["commit", "-q", "--allow-empty", "-m", "one"],
        &["remote", "add", "origin", &remote.to_string_lossy()],
        &["push", "-q", "-u", "origin", "feat"],
    ] {
        git_in(&clone, args);
    }
    let gh = fixture.root.join("gh");
    let script = r#"#!/bin/sh
if [ "$1 $2 $3 $4" = "pr list --head feat" ]; then echo '[{"number":5,"url":"https://github.com/acme/app/pull/5"}]'; else exit 1; fi
"#;
    kybern_protocol::process::write_executable(&gh, script).unwrap();
    let gh = gh.to_string_lossy().into_owned();
    let mut thread = fixture.thread(ThreadStatus::Idle);
    thread.cwd = clone.to_string_lossy().into_owned();
    fixture.store.thread_upsert(&thread).unwrap();

    // The agent typed `git push`.
    let typed = Uuid::now_v7();
    fixture.orchestrator.record_upstream(&thread, typed).await;
    git_in(&clone, &["commit", "-q", "--allow-empty", "-m", "two"]);
    git_in(&clone, &["push", "-q"]);
    shell_call(&fixture, &thread, typed, "push", json!({"command": "git push"}), json!("To remote.git\n   1111111..2222222  feat -> feat"));
    fixture.orchestrator.link_turn_pull_requests(&thread, typed, &gh).await;

    // A script pushed: no `git push` in any command, but the upstream moved to HEAD.
    let scripted = Uuid::now_v7();
    fixture.orchestrator.record_upstream(&thread, scripted).await;
    git_in(&clone, &["commit", "-q", "--allow-empty", "-m", "three"]);
    git_in(&clone, &["push", "-q"]);
    shell_call(&fixture, &thread, scripted, "ship", json!({"command": "./ship.sh"}), json!("shipped"));
    fixture.orchestrator.link_turn_pull_requests(&thread, scripted, &gh).await;

    // A turn that only committed links nothing.
    let local = Uuid::now_v7();
    fixture.orchestrator.record_upstream(&thread, local).await;
    git_in(&clone, &["commit", "-q", "--allow-empty", "-m", "four"]);
    shell_call(&fixture, &thread, local, "commit", json!({"command": "git commit -m 'push later'"}), json!("[feat 3333333] push later"));
    fixture.orchestrator.link_turn_pull_requests(&thread, local, &gh).await;

    assert_eq!(
        pull_links(&fixture, &thread),
        [(Some(typed), 5, PullRequestLinkReason::Pushed), (Some(scripted), 5, PullRequestLinkReason::Pushed)]
    );
}
