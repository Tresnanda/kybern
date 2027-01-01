//! Two of the user's machines, each a whole daemon, with the network between them.

use chrono::Duration as Time;
use kybern_store::{BoxThreadRow, RunningRow, SandboxBoxRow, SandboxProjectRow};
use uuid::Uuid;

use super::*;
use crate::network::harness::*;
use crate::sandbox::cost::{self, Admission, Price};
use crate::sandbox::services::connect;
use crate::secret_store::{SecretSource, store_of};

const HOUR: i64 = 50_000;

fn usd(micros: i64) -> Option<SandboxMonthlyLimit> {
    Some(SandboxMonthlyLimit { micros, currency: "USD".into(), time_zone: Some("UTC".into()) })
}

struct Machine {
    node: Node,
    /// Its checkout of the same repository, with an id of its own.
    project: ProjectId,
}

impl Machine {
    async fn start(cluster: &Cluster, name: &str) -> Self {
        let node = cluster.start(name, true).await;
        let path = cluster.dir.path().join(format!("app-of-{name}"));
        let known = node.state.store.project_by_path(&path.to_string_lossy()).unwrap();
        let project = known.unwrap_or_else(|| {
            // Every machine has a clone of the same repository.
            let origin = cluster.dir.path().join("origin");
            if !origin.exists() {
                crate::sandbox::tests::repository(&origin);
            }
            crate::sandbox::tests::git(cluster.dir.path(), &["clone", "-q", &origin.to_string_lossy(), &path.to_string_lossy()]);
            node.state.orchestrator.add_project(path.to_string_lossy().into_owned(), Some("app".into()), None).unwrap()
        });
        crate::network::repo_identity::refresh(&node.state.store, &project).await;
        tokio::spawn(crate::sandbox::run(node.state.clone()));
        Self { node, project: project.id }
    }

    fn state(&self) -> &AppState {
        &self.node.state
    }

    fn settings(&self) -> SandboxSettings {
        self.state().settings.get().sandboxes
    }

    /// As its settings page does.
    fn set(&self, change: impl FnOnce(&mut SandboxSettings)) {
        let mut settings = self.state().settings.get();
        change(&mut settings.sandboxes);
        self.state().settings.set(settings).unwrap();
    }

    fn row(&self, service: &str) -> SandboxProjectRow {
        let row = self.state().store.sandbox_project(self.project, service).unwrap();
        row.unwrap_or_else(|| SandboxProjectRow::new(self.project, service, Utc::now()))
    }

    fn allow_files(&self, files: &[&str]) {
        let files = files.iter().map(|file| file.to_string()).collect();
        let how = ApprovalDecision::AllowOnce;
        project::allow_env_files(&self.state().orchestrator, self.project, "fake", files, how).unwrap();
    }

    fn agents(&self, may: SandboxAgentsPermission) {
        project::set_agents(&self.state().store, self.project, may).unwrap();
        self.state().sandboxes.shared.changed.notify_one();
    }

    fn setup(&self, run: &str) {
        let steps = vec![SandboxSetupStep { name: "Install".into(), run: run.into() }];
        let setup = SandboxSetup { state: SandboxSetupState::Approved, steps, decided_at: Some(Utc::now()) };
        project::take_setup(&self.state().orchestrator, self.project, &setup, ApprovalDecision::AllowOnce).unwrap();
    }

    fn setup_run(&self) -> Option<String> {
        setup::of(&self.state().store, self.project).unwrap().steps.first().map(|step| step.run.clone())
    }

    /// A sandbox that was awake for the last hours and sleeps now, at 0.05 USD an hour.
    fn ran(&self, hours: i64) -> SandboxBoxRow {
        let (store, now) = (&self.state().store, self.state().sandboxes.now());
        let row =
            SandboxBoxRow { service_box_id: Some(Uuid::now_v7().to_string()), ..SandboxBoxRow::new("fake", self.project, "kybern", now) };
        store.sandbox_box_insert(&row, &BoxThreadRow::new(row.id, Uuid::now_v7(), "projects/app", None, now)).unwrap();
        let running = RunningRow {
            box_id: row.id,
            service: "fake".into(),
            project_id: self.project,
            size: None,
            price_micros_per_hour: Some(HOUR),
            currency: Some("USD".into()),
            started_at: now - Time::hours(hours),
            seen_at: now,
            ended_at: None,
            at_least: false,
        };
        store.sandbox_running_start(&running).unwrap();
        store.sandbox_running_end(row.id, now).unwrap();
        row
    }

    async fn cost(&self) -> SandboxesCostResult {
        let params = SandboxesCostParams { time_zone: Some("UTC".into()), ..Default::default() };
        cost::cost(self.state(), params).await.unwrap()
    }

    fn key(&self) -> Option<String> {
        store_of(self.state()).unwrap().get(&connect::secret_name("instabox")).unwrap().map(|key| key.expose().to_string())
    }
}

fn cluster() -> Option<Cluster> {
    Cluster::new(&[NodeSpec::owner("a"), NodeSpec::owner("b")])
}

async fn join(cluster: &Cluster, a: &Machine, b: &Machine) {
    cluster.form(&a.node, &[&b.node], JoinVia::Auto).await;
    eventually("the machines are in step", WAIT, || {
        linked(&a.node, &b.node) && [a, b].iter().all(|one| !baseline(one.state()).unwrap().is_empty())
    })
    .await;
}

/// Not in the first hours of a month, when a sandbox's hours would lie in the last one.
fn late_enough(machines: &[&Machine]) {
    use chrono::Datelike;
    if Utc::now().day() < 3 {
        machines.iter().for_each(|machine| machine.state().sandboxes.pass(Time::days(3)));
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn what_is_set_on_one_machine_holds_on_the_other_also_after_it_was_offline() {
    let Some(cluster) = cluster() else { return };
    let a = Machine::start(&cluster, "a").await;
    let mut b = Machine::start(&cluster, "b").await;
    join(&cluster, &a, &b).await;

    a.set(|sandboxes| {
        sandboxes.monthly_limit = usd(20_000_000);
        sandboxes.github = Some(false);
        sandboxes.agents.max_cpus = 16;
        sandboxes.github_projects.insert(a.project, true);
    });
    a.agents(SandboxAgentsPermission::Allowed);
    a.setup("pnpm install");
    a.allow_files(&[".env", "web/.env.local"]);
    eventually("b has a's settings", WAIT, || {
        let there = b.settings();
        there.monthly_limit == usd(20_000_000)
            && there.github == Some(false)
            && there.agents.max_cpus == 16
            && there.github_projects.get(&b.project) == Some(&true)
            && b.row("").agents_allowed == Some(true)
            && b.setup_run().as_deref() == Some("pnpm install")
            && b.row("fake").env_files.is_some_and(|files| files == [".env", "web/.env.local"])
    })
    .await;
    assert_ne!(a.project, b.project);

    // The other way round, and taking something back.
    b.set(|sandboxes| (sandboxes.monthly_limit, sandboxes.agents.max_cpus) = (None, SandboxAgentSettings::default().max_cpus));
    b.agents(SandboxAgentsPermission::Ask);
    eventually("a has b's settings", WAIT, || {
        a.settings().monthly_limit.is_none() && a.settings().agents == SandboxAgentSettings::default() && a.row("").agents_allowed.is_none()
    })
    .await;

    // While b is off, both change something. The newest change of each setting counts.
    let id = b.node.id();
    b.node.stop();
    eventually("a noticed", WAIT, || a.state().network.peers.link(&id).is_none()).await;
    b.set(|sandboxes| (sandboxes.monthly_limit, sandboxes.enabled) = (usd(1_000_000), false));
    super::observe(b.state()).unwrap();
    a.set(|sandboxes| sandboxes.monthly_limit = usd(30_000_000));
    a.setup("make");
    a.allow_files(&[]);
    drop(b);
    let b = Machine::start(&cluster, "b").await;
    eventually("both have the newest of each", WAIT, || {
        let same = a.settings().monthly_limit == b.settings().monthly_limit && a.settings().enabled == b.settings().enabled;
        same && b.setup_run().as_deref() == Some("make") && b.row("fake").env_files == Some(vec![])
    })
    .await;
    assert_eq!((a.settings().monthly_limit, a.settings().enabled), (usd(30_000_000), false));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn machines_that_disagree_at_the_first_sync_take_the_stricter_answer() {
    let Some(cluster) = cluster() else { return };
    let a = Machine::start(&cluster, "a").await;
    let b = Machine::start(&cluster, "b").await;
    a.set(|sandboxes| {
        (sandboxes.monthly_limit, sandboxes.github) = (usd(20_000_000), Some(true));
        sandboxes.github_projects.insert(a.project, true);
        (sandboxes.agents.max_sandboxes, sandboxes.agents.max_children) = (9, 7);
    });
    b.set(|sandboxes| {
        (sandboxes.monthly_limit, sandboxes.github) = (usd(5_000_000), Some(false));
        sandboxes.agents.max_sandboxes = 2;
    });
    a.agents(SandboxAgentsPermission::Allowed);
    b.agents(SandboxAgentsPermission::Off);
    a.setup("pnpm install");
    a.allow_files(&[".env"]);
    join(&cluster, &a, &b).await;

    let strict = |machine: &Machine| {
        let has = machine.settings();
        has.monthly_limit == usd(5_000_000)
            && has.github == Some(false)
            && has.github_projects.get(&machine.project) == Some(&false)
            // Nobody chose a number on b, so a's isn't lowered.
            && (has.agents.max_sandboxes, has.agents.max_children) == (2, 7)
            && machine.row("").agents_allowed == Some(false)
            && machine.setup_run().as_deref() == Some("pnpm install")
    };
    eventually("both have the stricter answers", WAIT, || strict(&a) && strict(&b)).await;
    // Nobody was asked about b's own files, and an upgrade doesn't send them anywhere.
    assert_eq!((a.row("fake").env_files, b.row("fake").env_files), (Some(vec![".env".to_string()]), None));

    // From here on the newest answer counts, whichever it is.
    b.allow_files(&[".env", ".env.test"]);
    b.set(|sandboxes| sandboxes.monthly_limit = usd(50_000_000));
    eventually("a has b's new answers", WAIT, || {
        a.settings().monthly_limit == usd(50_000_000) && a.row("fake").env_files.is_some_and(|files| files.len() == 2)
    })
    .await;
}

#[test]
fn the_stricter_answer_does_not_depend_on_who_asks_first() {
    let setup = |state: &str, at: &str| json!({ "state": state, "steps": [], "decided_at": at });
    let cases = [
        (Setting::Limit, vec![json!(usd(5)), json!(usd(3)), json!({ "micros": 3, "currency": "EUR" }), Value::Null], 3),
        (Setting::MaxCpus, vec![json!(2), json!(8), Value::Null], 2),
        (Setting::Agents("r".into()), vec![json!("allowed"), json!("off"), Value::Null], 0),
        (
            Setting::Setup("r".into()),
            vec![
                setup("approved", "2026-01-02T00:00:00Z"),
                setup("approved", "2026-01-01T00:00:00Z"),
                setup("declined", "2025-01-01T00:00:00Z"),
            ],
            0,
        ),
    ];
    for (setting, answers, _) in cases {
        for one in &answers {
            for other in &answers {
                assert_eq!(stricter(&setting, one, other), stricter(&setting, other, one), "{setting:?}");
            }
        }
    }
    let env = Setting::EnvFiles { service: "s".into(), repo: "r".into() };
    assert_eq!(stricter(&env, &json!([".env", "a/.env"]), &json!([".env", "b/.env"])), json!([".env"]));
    // Something set to "ask" before isn't turned into a yes by a machine that comes later.
    assert_eq!(stricter_than_set(&Setting::Agents("r".into()), &json!("allowed"), &Value::Null), Value::Null);
    for name in ["set|env:instabox:root:0123", "set|agents:remote:github.com/x/y", "first|m|limit"] {
        assert!(about(name, "m").is_some(), "{name}");
    }
    assert!(about("first|m|limit", "another").is_none(), "nobody answers for another machine");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_month_and_its_limit_are_about_both_machines() {
    let Some(cluster) = cluster() else { return };
    let a = Machine::start(&cluster, "a").await;
    let mut b = Machine::start(&cluster, "b").await;
    late_enough(&[&a, &b]);
    a.ran(3);
    b.ran(5);
    join(&cluster, &a, &b).await;
    a.set(|sandboxes| sandboxes.monthly_limit = usd(9 * HOUR));
    eventually("b has the limit", WAIT, || b.settings().monthly_limit == usd(9 * HOUR)).await;

    // Either machine says the same.
    for (machine, other) in [(&a, &b), (&b, &a)] {
        let cost = machine.cost().await;
        assert_eq!(cost.total.amounts, [SandboxMoney { currency: "USD".into(), micros: 8 * HOUR }], "{cost:#?}");
        assert_eq!(cost.projects.len(), 1, "one project, whichever machines have it: {cost:#?}");
        assert_eq!((cost.projects[0].project_id, cost.sandboxes.len()), (machine.project, 2));
        assert!(cost.sandboxes.iter().all(|one| one.project_id != other.project));
        let limit = cost.limit.unwrap();
        assert_eq!((limit.spent_micros, limit.held_micros, limit.reached), (8 * HOUR, 0, false));
    }
    // A range of its own is about both, too.
    let since = a.state().sandboxes.now() - Time::minutes(30);
    let part = cost::cost(a.state(), SandboxesCostParams { since: Some(since), ..Default::default() }).await.unwrap();
    assert_eq!(part.sandboxes.len(), 2);

    // The hour that a new sandbox on b takes leaves no room on a.
    let price = Price { micros_per_hour: HOUR, currency: "USD".into() };
    let new = |machine: &Machine| {
        let now = machine.state().sandboxes.now();
        let row = SandboxBoxRow::new("fake", machine.project, "kybern", now);
        machine.state().store.sandbox_box_insert(&row, &BoxThreadRow::new(row.id, Uuid::now_v7(), "projects/app", None, now)).unwrap();
        row.id
    };
    assert_eq!(cost::admit(&b.state().orchestrator, new(&b), Some(&price)).unwrap(), Admission::Yes);
    refresh(a.state()).await;
    let refused = cost::admit(&a.state().orchestrator, new(&a), Some(&price)).unwrap();
    assert!(matches!(refused, Admission::AtLimit(status) if status.held_micros == HOUR));

    // What b said last counts while it can't be reached, and is said to be the least.
    let id = b.node.id();
    b.node.stop();
    eventually("a noticed", WAIT, || a.state().network.peers.link(&id).is_none()).await;
    assert_eq!(a.cost().await.limit.unwrap().spent_micros, 8 * HOUR);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_older_kybern_keeps_its_own_settings_until_it_is_updated() {
    let Some(cluster) = cluster() else { return };
    let a = Machine::start(&cluster, "a").await;
    let b = Machine::start(&cluster, "b").await;
    b.state().network.withhold_feature(features::SANDBOX_SETTINGS_V1);
    a.set(|sandboxes| (sandboxes.monthly_limit, sandboxes.github) = (usd(20_000_000), Some(true)));
    b.set(|sandboxes| (sandboxes.monthly_limit, sandboxes.github) = (usd(9_000_000), Some(false)));
    cluster.form(&a.node, &[&b.node], JoinVia::Auto).await;
    let presence = |machine: &Machine| a.state().network.peers.status(&machine.node.id()).presence;
    eventually("a knows what b can do", WAIT, || presence(&b).is_some()).await;
    let link = a.state().network.peers.link(&b.node.id()).unwrap();
    sync(a.state(), &link).await;
    assert_eq!((a.settings().monthly_limit, a.settings().github), (usd(20_000_000), Some(true)));
    assert!(super::registers(a.state()).unwrap().values().all(|register| register.signer == a.node.id()));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_service_is_connected_and_disconnected_for_every_machine() {
    let Some(cluster) = cluster() else { return };
    let a = Machine::start(&cluster, "a").await;
    let put = |machine: &Machine, key: &str| {
        store_of(machine.state()).unwrap().put(&connect::secret_name("instabox"), key, &SecretSource::Local).unwrap();
    };
    put(&a, "ibx_first");
    // Connected while it was the only machine.
    let mut row = connect::new_row("instabox");
    row.data[connect::SHARED] = true.into();
    a.state().store.sandbox_service_put(&row).unwrap();
    // It joins later, and nobody sends it the key again.
    let mut b = Machine::start(&cluster, "b").await;
    join(&cluster, &a, &b).await;
    eventually("b got the key", WAIT, || b.key().as_deref() == Some("ibx_first")).await;

    let id = b.node.id();
    b.ran(1);
    refresh(a.state()).await;
    b.node.stop();
    eventually("a noticed", WAIT, || a.state().network.peers.link(&id).is_none()).await;
    let mut ask = SandboxServiceDisconnectParams { service: "instabox".into(), leave_boxes: false };
    assert!(connect::disconnect(a.state(), ask.clone()).await.unwrap().disconnected, "b's sandbox is at another service");
    ask.leave_boxes = true;
    assert_eq!(a.key(), None);
    drop(b);
    let b = Machine::start(&cluster, "b").await;
    eventually("b dropped the key", WAIT, || b.key().is_none()).await;
    refresh(b.state()).await;
    assert_eq!(a.key(), None, "it doesn't come back from b");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_removed_machine_does_not_take_its_sandboxes_out_of_sight() {
    let Some(cluster) = cluster() else { return };
    let a = Machine::start(&cluster, "a").await;
    let b = Machine::start(&cluster, "b").await;
    let left = b.ran(1);
    join(&cluster, &a, &b).await;
    refresh(a.state()).await;
    let store = &a.state().store;
    assert_eq!(heard::at_service(store, "fake").0.len(), 1);
    crate::network::removal::remove(a.state(), &b.node.id(), false, &[]).await.unwrap_or_else(|_| panic!("b can be removed"));
    eventually("a remembers b's sandbox", WAIT, || heard::left_at(store, "fake").len() == 1).await;
    assert!(heard::at_service(store, "fake").0.is_empty());
    // It exists until the service has it no more.
    let id = left.service_box_id.unwrap();
    heard::still_there(store, "fake", &[id.as_str()].into_iter().collect());
    assert_eq!(heard::left_at(store, "fake").len(), 1);
    heard::still_there(store, "fake", &Default::default());
    assert!(heard::left_at(store, "fake").is_empty() && heard::left_where(store).is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn each_machine_lists_its_own_sandboxes_and_the_days_are_about_both() {
    let Some(cluster) = cluster() else { return };
    let a = Machine::start(&cluster, "a").await;
    let b = Machine::start(&cluster, "b").await;
    late_enough(&[&a, &b]);
    let (on_a, on_b) = (a.ran(3), b.ran(5));
    join(&cluster, &a, &b).await;
    for (machine, own, hours) in [(&a, on_a.id, 3), (&b, on_b.id, 5)] {
        let params = SandboxesListParams { time_zone: Some("UTC".into()) };
        let list = crate::sandbox::list::list(machine.state(), params).await.unwrap().sandboxes;
        let [one] = list.as_slice() else { panic!("{list:#?}") };
        assert_eq!((one.box_id, one.project_id, one.cost.running_seconds), (own, machine.project, hours * 3600));
        let cost = machine.cost().await;
        // Hours that cross midnight are in two days, each in whole seconds.
        let hours = (cost.days.iter().map(|day| day.cost.running_seconds).sum::<i64>() + 60) / 3600;
        let micros = cost.days.iter().flat_map(|day| &day.cost.amounts).map(|amount| amount.micros).sum::<i64>();
        assert_eq!((hours, micros), (8, 8 * HOUR), "{:#?}", cost.days);
        assert!(cost.days.is_sorted_by(|one, next| one.date < next.date));
        // And in a range of its own.
        let since = machine.state().sandboxes.now() - Time::hours(2);
        let params = SandboxesCostParams { since: Some(since), time_zone: Some("UTC".into()), ..Default::default() };
        let part = cost::cost(machine.state(), params).await.unwrap();
        // Each day counts whole seconds: two boxes lose less than one each in every day their hours touch.
        let rounded = part.total.running_seconds - part.days.iter().map(|day| day.cost.running_seconds).sum::<i64>();
        assert!((0..=4).contains(&rounded), "{rounded} s are missing: {part:#?}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_group_is_the_same_group_on_both_machines_and_never_one_of_its_repositories() {
    let Some(cluster) = cluster() else { return };
    let mut a = Machine::start(&cluster, "a").await;
    let mut b = Machine::start(&cluster, "b").await;
    let app = b.project;
    let group = async |machine: &Machine, name: &str, members: [&str; 2]| {
        let folder = cluster.dir.path().join(format!("{name}-of-{}", machine.node.id()));
        std::fs::create_dir_all(&folder).unwrap();
        for (from, member) in ["origin", "origin-of-web"].into_iter().zip(members) {
            let origin = cluster.dir.path().join(from);
            if !origin.exists() {
                crate::sandbox::tests::repository(&origin);
                crate::sandbox::tests::git(&origin, &["commit", "-q", "--amend", "-m", "another beginning"]);
            }
            crate::sandbox::tests::git(&folder, &["clone", "-q", &origin.to_string_lossy(), member]);
        }
        let store = &machine.state().store;
        let members = members.iter().map(|member| member.to_string()).collect();
        let path = folder.to_string_lossy().into_owned();
        let id = machine.state().orchestrator.add_group_project(path, Some(name.into()), None, members).unwrap().id;
        // Its repositories are not read yet, so nobody can say which group it is.
        store.project_set_repo_identity(id, None).unwrap();
        assert_eq!(key_of(store, &store.project_get(id).unwrap().unwrap()).unwrap(), None);
        crate::network::repo_identity::refresh(store, &store.project_get(id).unwrap().unwrap()).await;
        id
    };
    (a.project, b.project) = (group(&a, "suite", ["app", "web"]).await, group(&b, "suite", ["app", "web"]).await);
    let elsewhere = group(&b, "other", ["app", "pages"]).await;
    a.setup("cd app && make");
    a.ran(2);
    late_enough(&[&a, &b]);
    join(&cluster, &a, &b).await;
    eventually("b has the group's setup", WAIT, || b.setup_run().as_deref() == Some("cd app && make")).await;
    // The repository by itself, and the same repositories in other places, are projects of their own.
    for other in [app, elsewhere] {
        assert!(setup::of(&b.state().store, other).unwrap().steps.is_empty());
    }
    refresh(b.state()).await;
    let cost = b.cost().await;
    assert_eq!(cost.projects.iter().map(|project| project.project_id).collect::<Vec<_>>(), [b.project], "{cost:#?}");
}
