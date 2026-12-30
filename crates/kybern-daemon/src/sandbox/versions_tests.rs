//! Agents of two versions: a box runs the one, and the model, that this machine would.

use super::*;

/// Puts the version it is asked for where the agent's real installer puts its program.
const INSTALLER: &str = r#"mkdir -p "$HOME/.local/bin" && echo "$version (Claude Code)" > "$HOME/.local/bin/claude" && echo "$version" >> "$HOME/installed""#;

impl World {
    /// The boxes' image has an older agent than this machine.
    async fn with_versions(there: &str, here: &str) -> Self {
        let world = Self::fresh().await;
        let program = world.service.image().join("home/.local/bin/claude");
        std::fs::create_dir_all(program.parent().unwrap()).unwrap();
        std::fs::write(program, format!("{there} (Claude Code)\n")).unwrap();
        world.has_here(here);
        world
    }

    fn has_here(&self, version: &str) {
        let program = self.cluster.dir.path().join(format!("claude-{version}"));
        kybern_protocol::process::write_executable(&program, &format!("#!/bin/sh\necho '{version} (Claude Code)'\n")).unwrap();
        let mut settings = self.home.state.settings.get();
        settings.providers.entry(ProviderKind::ClaudeCode).or_default().binary = Some(program.to_string_lossy().into_owned());
        self.home.state.settings.set(settings).unwrap();
    }

    /// What `opus` stands for on this machine.
    fn opus_is(&self, exact: &str) {
        let models = json!([{ "id": "opus", "resolved_id": exact, "display_name": "Opus" }]);
        let status = json!({
            "kind": "claude-code", "display_name": "Claude Code", "available": true, "supported_permission_modes": [],
            "supports_fork": false, "supports_model_switch": true, "supports_effort_switch": false, "supported_efforts": [],
            "models": models, "instances": [],
        });
        self.home.state.provider_catalogs.remember(&self.project.id.to_string(), &[serde_json::from_value(status).unwrap()]);
    }

    async fn opus(&self, text: &str) -> ThreadId {
        let mut params = self.create_params(None);
        params["model"] = json!("opus");
        let id = self.call("threads.create", params).await["id"].as_str().unwrap().parse().unwrap();
        self.send(id, text).await;
        id
    }

    async fn installed(&self, id: ThreadId) -> String {
        std::fs::read_to_string(self.service.work_dir(self.box_of(id).await).await.join("home/installed")).unwrap_or_default()
    }

    fn model_of(&self, id: ThreadId) -> Option<String> {
        self.home.state.store.thread_get(id).unwrap().unwrap().model
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_box_gets_this_machines_agent_and_the_exact_model_behind_an_alias() {
    let world = World::with_versions("2.1.336", "2.1.354").await;
    world.service.has_no_agents(Some(INSTALLER));
    world.opus_is("claude-opus-5-6");
    let id = world.opus("say one").await;
    world.says(id, "one").await;
    assert_eq!(world.installed(id).await, "2.1.354\n");
    let asked = |script: &Script| script.session(id).model;
    assert_eq!(asked(&world.service.script).as_deref(), Some("claude-opus-5-6"));
    assert_eq!(world.model_of(id).as_deref(), Some("opus"), "it runs what was chosen");

    // Updated here: the same conversation goes on with what the alias stands for now.
    world.has_here("2.1.360");
    world.opus_is("claude-opus-5-7");
    world.sleeps(id).await;
    world.send(id, "say two").await;
    world.says(id, "two").await;
    let session = world.service.script.session(id);
    assert!(session.resume_session_id.is_some());
    assert_eq!(session.model.as_deref(), Some("claude-opus-5-7"));
    assert_eq!(world.installed(id).await, "2.1.354\n2.1.360\n");

    // Not asked for again.
    world.sleeps(id).await;
    world.send(id, "say three").await;
    world.says(id, "three").await;
    assert_eq!(world.installed(id).await, "2.1.354\n2.1.360\n");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_thread_shows_the_model_that_runs_and_keeps_the_choice() {
    let world = World::with_versions("2.1.336", "2.1.354").await;
    world.service.has_no_agents(None);
    let id = world.opus("say one").await;
    let got = world.says(id, "one").await;
    let told = |got: &ThreadsGetResult| serde_json::to_string(&got.transcript).unwrap();
    assert!(told(&got).contains("Claude Code 2.1.336 is in this sandbox, and updating it to 2.1.354 didn't work."), "{}", told(&got));
    assert_eq!(world.model_of(id).as_deref(), Some("claude-opus-5-5"));

    // Another effort is no other model.
    let target = world.call("threads.target.get", json!({ "thread_id": id })).await["target"].clone();
    let mut target: SessionTarget = serde_json::from_value(target).unwrap();
    target.effort = Some("low".into());
    world.call("threads.target.set", json!({ "thread_id": id, "target": target, "inherit_account": true })).await;

    world.service.has_no_agents(Some(INSTALLER));
    world.has_here("2.1.355");
    world.sleeps(id).await;
    world.send(id, "say two").await;
    world.says(id, "two").await;
    let session = world.service.script.session(id);
    assert_eq!((session.model.as_deref(), session.effort.as_deref()), (Some("opus"), Some("low")));
    assert_eq!(world.model_of(id).as_deref(), Some("claude-opus-5-6"));
}
