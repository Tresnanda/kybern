//! A project's logo across machines on the in-process harness. They skip on a computer without the `127.x.0.n`
//! loopback aliases.

use std::time::Duration;

use super::super::harness::*;
use super::*;

const WAIT: Duration = Duration::from_secs(20);

fn picture(color: &str) -> ProjectLogoSource {
    let svg = format!(r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 9 9"><circle cx="4" cy="4" r="4" fill="{color}"/></svg>"#);
    let logo = derive::derive(svg.as_bytes()).unwrap().logo;
    ProjectLogoSource::Found { image: B64.encode(logo.light), dark_image: logo.dark.map(|dark| B64.encode(dark)) }
}

fn git(dir: &Path, args: &[&str]) {
    let identity = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];
    let out = std::process::Command::new("git").arg("-C").arg(dir).args(identity).args(args).output().unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
}

/// A project of its own on `node`, or with `of` another checkout of that repository.
async fn project(node: &Node, name: &str, of: Option<(&Node, &SpaceProject)>) -> SpaceProject {
    let folder = |node: &Node, id| std::path::PathBuf::from(node.state.store.project_get(id).unwrap().unwrap().path);
    let dir = node.state.paths.root.join(name);
    match of {
        Some((other, p)) => git(&node.state.paths.root, &["clone", "-q", folder(other, p.project_id).to_str().unwrap(), name]),
        None => {
            std::fs::create_dir_all(&dir).unwrap();
            git(&dir, &["init", "-q", "-b", "main"]);
            git(&dir, &["commit", "-q", "--allow-empty", "-m", name]);
        }
    }
    let project = node.state.orchestrator.add_project(dir.to_string_lossy().into_owned(), Some(name.into()), None).unwrap();
    let mut repo = None;
    while repo.is_none() {
        tokio::time::sleep(Duration::from_millis(10)).await;
        repo = node.state.store.project_get(project.id).unwrap().unwrap().repo;
    }
    SpaceProject {
        machine_id: node.id(),
        project_id: project.id,
        previous_machine_ids: vec![],
        kind: ProjectKind::Single,
        repo,
        repos: vec![],
    }
}

async fn logo_of(node: &Node, p: &SpaceProject) -> Option<(uuid::Uuid, Option<uuid::Uuid>)> {
    let all = list(&node.state).await.unwrap().logos;
    all.into_iter().find(|l| l.machine_id == p.machine_id && l.project_id == p.project_id).map(|l| (l.asset_id, l.dark_asset_id))
}

async fn until_logo(what: &str, node: &Node, p: &SpaceProject, want: Option<(uuid::Uuid, Option<uuid::Uuid>)>) {
    let end = tokio::time::Instant::now() + WAIT;
    while logo_of(node, p).await != want {
        assert!(tokio::time::Instant::now() < end, "{what}: {:?}", logo_of(node, p).await);
        node.state.network.wake();
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

async fn change(node: &Node, project: &SpaceProject, logo: Option<ProjectLogoSource>) -> Option<(uuid::Uuid, Option<uuid::Uuid>)> {
    set(&node.state, ProjectsLogosSetParams { project: project.clone(), logo }).await.unwrap();
    logo_of(node, project).await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_logo_set_or_taken_away_on_one_machine_is_so_on_the_other() {
    let Some(cluster) = Cluster::new(&[NodeSpec::owner("mac"), NodeSpec::owner("fedora")]) else { return };
    let (mac, fedora) = (cluster.start("mac", true).await, cluster.start("fedora", true).await);
    let here = project(&mac, "kybern", None).await;
    let there = project(&fedora, "kybern-clone", Some((&mac, &here))).await;
    let other = project(&fedora, "other", None).await;
    cluster.form(&mac, &[&fedora], JoinVia::Auto).await;
    eventually("linked", WAIT, || linked(&mac, &fedora)).await;

    // A black mark needs a second picture; both arrive.
    let black = change(&mac, &here, Some(picture("#000"))).await;
    assert!(black.unwrap().1.is_some());
    until_logo("on the other machine's own checkout", &fedora, &there, black).await;
    until_logo("both machines say so of both checkouts", &mac, &there, black).await;
    assert_eq!(logo_of(&fedora, &other).await, None);
    for id in [black.unwrap().0, black.unwrap().1.unwrap()] {
        assert!(fedora.state.paths.assets.join(id.to_string()).exists());
    }

    // The other way round, from a checkout that never had a register of its own.
    let blue = change(&fedora, &there, Some(picture("#2f7cf6"))).await;
    assert_eq!(blue.unwrap().1, None);
    until_logo("the newer one wins", &mac, &here, blue).await;
    assert_eq!(change(&mac, &here, None).await, None);
    until_logo("taken away", &fedora, &there, None).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_logo_reaches_checkouts_of_machines_that_are_offline_or_older() {
    let Some(cluster) = Cluster::new(&[NodeSpec::owner("mac"), NodeSpec::owner("fedora"), NodeSpec::owner("old")]) else { return };
    let (mac, mut fedora, old) = (cluster.start("mac", true).await, cluster.start("fedora", true).await, cluster.start("old", true).await);
    old.state.network.withhold_feature(features::PROJECT_LOGOS_V1);
    let here = project(&mac, "kybern", None).await;
    let there = project(&fedora, "kybern", Some((&mac, &here))).await;
    let aged = project(&old, "only-there", None).await;
    cluster.form(&mac, &[&fedora, &old], JoinVia::Auto).await;
    eventually("linked", WAIT, || linked(&mac, &fedora) && linked(&mac, &old) && linked(&fedora, &old)).await;
    let knows = |node: &Node, p: &SpaceProject| spaces::checkouts(&node.state).unwrap().iter().any(|c| c.project_id == p.project_id);
    eventually("the mac knows both checkouts", WAIT, || {
        mac.state.network.wake();
        knows(&mac, &there) && knows(&mac, &aged)
    })
    .await;

    // The old machine's own project gets one from here, and Spaces goes on syncing with it.
    let blue = change(&mac, &aged, Some(picture("#2f7cf6"))).await;
    assert!(blue.is_some());
    until_logo("the machine between shows it too", &fedora, &aged, blue).await;
    assert_eq!(old.state.store.meta_get(KEY).unwrap(), None, "nothing it would refuse was sent to it");

    fedora.stop();
    let black = change(&mac, &here, Some(picture("#000"))).await;
    assert_eq!(logo_of(&mac, &there).await, black, "its checkout is the same project while it is away");
    let fedora = cluster.start("fedora", true).await;
    eventually("linked again", WAIT, || linked(&mac, &fedora)).await;
    until_logo("caught up", &fedora, &there, black).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_logo_from_before_the_network_joins_it_and_stays_after_leaving() {
    let Some(cluster) = Cluster::new(&[NodeSpec::owner("mac"), NodeSpec::owner("fedora")]) else { return };
    let (mac, fedora) = (cluster.start("mac", true).await, cluster.start("fedora", true).await);
    let here = project(&mac, "kybern", None).await;
    let there = project(&fedora, "kybern", Some((&mac, &here))).await;
    let black = change(&mac, &here, Some(picture("#000"))).await;
    assert!(black.is_some());
    cluster.form(&mac, &[&fedora], JoinVia::Auto).await;
    eventually("linked", WAIT, || linked(&mac, &fedora)).await;
    until_logo("brought along", &fedora, &there, black).await;

    fedora.membership().leave_and_reset().unwrap();
    let kept = list(&fedora.state).await.unwrap().logos;
    assert_eq!(kept.iter().map(|l| (l.project_id, l.asset_id)).collect::<Vec<_>>(), [(there.project_id, black.unwrap().0)]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn registers_and_pictures_that_do_not_check_out_are_refused() {
    let Some(cluster) = Cluster::new(&[NodeSpec::owner("mac")]) else { return };
    let mac = cluster.start("mac", false).await;
    let here = project(&mac, "kybern", None).await;
    cluster.form(&mac, &[], JoinVia::Auto).await;
    let blue = change(&mac, &here, Some(picture("#2f7cf6"))).await;
    let good = load(&mac.state).unwrap().into_values().next().unwrap();
    let m = mac.membership();
    let entity = spaces::project_entity(&here);
    let seal = |entity: &str, field: &str, light: &str| {
        spaces::seal(m, 99, entity.into(), field, serde_json::json!({ "project": here, "logo": { "light": light } })).unwrap()
    };
    let hash = "ab".repeat(32);
    let forged = OpEnvelope { signature: B64.encode([0u8; 64]), ..seal(&entity, FIELD, &hash) };
    let stranger = OpEnvelope { signer: "someone".into(), ..seal(&entity, FIELD, &hash) };
    for bad in
        [forged, stranger, seal("project:x:y", FIELD, &hash), seal(&entity, "placement", &hash), seal(&entity, FIELD, "../../secret")]
    {
        assert!(take(&mac.state, &[bad]).await.is_err());
    }
    assert_eq!(load(&mac.state).unwrap().into_values().collect::<Vec<_>>(), [good]);
    // A client can't set a picture that isn't a logo's.
    for image in [B64.encode(b"<svg/>"), "not base64".into()] {
        let logo = Some(ProjectLogoSource::Found { image, dark_image: None });
        assert!(set(&mac.state, ProjectsLogosSetParams { project: here.clone(), logo }).await.is_err());
    }
    assert_eq!(logo_of(&mac, &here).await, blue);
}
