//! What a person does themselves in a thread that works in a sandbox: its files, keys, videos and pull requests. Their own
//! checkout on the home machine stays out of it.

use super::*;

/// The project's checkout on the home machine.
fn checkout(world: &World) -> PathBuf {
    PathBuf::from(&world.project.path)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_file_of_the_thread_is_never_one_of_the_persons_checkout() {
    let world = World::new().await;
    let home = checkout(&world);
    std::fs::write(home.join("notes.txt"), "mine").unwrap();
    let id = world.thread("write .gitignore .env*\nwrite notes.txt theirs\nsay ready").await;
    world.says(id, "ready").await;
    let there = world.folder(id).await;

    world.call("threads.files.write", json!({ "thread_id": id, "path": "notes.txt", "content": "edited" })).await;
    assert_eq!(std::fs::read_to_string(there.join("notes.txt")).unwrap(), "edited");
    // The project's own files, asked for from the thread: from a client that shows a sandbox thread as any other.
    let own = json!({ "project_id": world.project.id, "thread_id": id, "path": "notes.txt" });
    let mut write = own.clone();
    write["content"] = json!("lost");
    assert_eq!(subject(&world.refused("files.write", write).await), sandbox_subjects::UNSUPPORTED);
    assert_eq!(subject(&world.refused("files.read", own).await), sandbox_subjects::UNSUPPORTED);
    assert_eq!(std::fs::read_to_string(home.join("notes.txt")).unwrap(), "mine");

    // A key goes where the thread's agent finds it.
    const KEY: &str = "made-up-key-for-the-box";
    let key = json!({ "thread_id": id, "env_key": "A_KEY", "file": ".env.local" });
    let target = world.call("secrets.target", key.clone()).await;
    assert_eq!((&target["file"], &target["ignored"]), (&json!(".env.local"), &json!(true)), "{target}");
    let mut store = key;
    store["value"] = json!(KEY);
    let stored = world.call("secrets.store", store).await;
    assert_eq!((&stored["env_key"], &stored["file"]), (&json!("A_KEY"), &json!(".env.local")));
    assert!(std::fs::read_to_string(there.join(".env.local")).unwrap().contains(KEY));
    assert!(!home.join(".env.local").exists());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_page_and_a_video_of_the_agent_open_from_the_box() {
    let world = World::new().await;
    let id = world.thread("write report.html <h1>Report</h1>\nwrite odd.mp4 no video\nsay ready").await;
    world.says(id, "ready").await;
    let movie = [&b"\0\0\0\x18ftypisom\0\0\x02\0isomiso2"[..], &[7; 4000]].concat();
    std::fs::write(world.folder(id).await.join("demo.mp4"), &movie).unwrap();
    // A web view has no token, only the ticket in the path.
    let view = reqwest::Client::new();
    let open = |path: String| view.get(format!("{}{path}", world.home.http_url()));

    let page = world.call("threads.artifacts.preview", json!({ "thread_id": id, "path": "report.html" })).await;
    let shown = open(format!("/artifact-preview/{}", page["ticket"].as_str().unwrap())).send().await.unwrap();
    let policy = shown.headers()["content-security-policy"].to_str().unwrap().to_owned();
    assert!(policy.starts_with("sandbox allow-scripts;") && policy.contains("connect-src 'none'"), "{policy}");
    assert!(shown.text().await.unwrap().contains("<h1>Report</h1>"));

    let video = world.call("threads.videos.get", json!({ "thread_id": id, "path": "demo.mp4" })).await;
    assert_eq!((&video["size"], &video["mime"], video.get("ticket")), (&json!(movie.len()), &json!("video/mp4"), None));
    let video = world.call("threads.videos.get", json!({ "thread_id": id, "path": "demo.mp4", "play": true })).await;
    let player = format!("/video/{}", video["ticket"].as_str().unwrap());
    assert!(open(player.clone()).send().await.unwrap().text().await.unwrap().contains(&format!("src=\"{player}/media\"")));
    let part = open(format!("{player}/media")).header("range", "bytes=4-11").send().await.unwrap();
    assert_eq!((part.status().as_u16(), &part.headers()["content-type"]), (206, &"video/mp4".parse().unwrap()));
    assert_eq!(part.headers()["content-range"], format!("bytes 4-11/{}", movie.len()));
    assert_eq!(part.bytes().await.unwrap().as_ref(), b"ftypisom");

    let odd = world.refused("threads.videos.get", json!({ "thread_id": id, "path": "odd.mp4" })).await;
    assert_eq!(subject(&odd), "video", "the box's own words for a file that is no video");
    // An open player doesn't wake a box that sleeps.
    world.sleeps(id).await;
    assert_eq!(open(format!("{player}/media")).send().await.unwrap().status(), 503);
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_person_opens_the_pull_request_of_a_sandbox_thread() {
    let world = World::kept().await;
    let origin = super::tools::on_github(&world);
    let home = checkout(&world);
    let before = git(&home, &["status", "--porcelain", "--branch"]);
    let id = world.thread("write one.txt 1\ncommit one\nsay ready").await;
    world.says(id, "ready").await;
    let branch = format!("kybern/{id}");

    let onto_itself = json!({ "thread_id": id, "title": "x", "body": "", "base": branch });
    assert_eq!(subject(&world.refused("github.pr.create", onto_itself).await), "sandbox_pull_request");
    let made = world.call("github.pr.create", json!({ "thread_id": id, "title": "One", "body": "What it does" })).await;
    assert_eq!((&made["number"], &made["base"]), (&json!(7), &json!("main")), "{made}");
    let head = git(&world.folder(id).await, &["rev-parse", "HEAD"]);
    assert_eq!(git(&origin, &["rev-parse", &format!("refs/heads/{branch}")]), head);
    assert_eq!(std::fs::read_to_string(world.cluster.dir.path().join("made.body")).unwrap(), "What it does");
    assert_eq!(links(&world, id), [7], "the thread shows it");
    assert_eq!(world.call("git.status", json!({ "thread_id": id })).await["pull_request"]["number"], 7, "nothing offers another");
    assert_eq!(git(&home, &["status", "--porcelain", "--branch"]), before, "nothing changed in the person's checkout");
}

#[cfg(unix)]
fn links(world: &World, id: ThreadId) -> Vec<u64> {
    let events = world.home.state.store.events_for_thread(id).unwrap().into_iter();
    let number = |event: ThreadEvent| match event.payload {
        EventPayload::PullRequestLinked { link } => Some(link.number),
        _ => None,
    };
    events.filter_map(number).collect()
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_pull_request_that_the_agent_opens_in_the_box_shows_in_the_thread() {
    let world = World::kept().await;
    super::tools::on_github(&world);
    let create = |repo: &str, number: u32| format!("runs gh pr create --fill => https://github.com/{repo}/pull/{number}");
    // One of another repository isn't this project's: nobody but the box says that it is there.
    let id = world.thread(&[create("else/where", 13), create("someone/app", 12)].join("\n")).await;
    let linked = |entry: &TranscriptEntry| matches!(entry, TranscriptEntry::PullRequestLinked { .. });
    world.until("the pull request", id, |got| got.transcript.iter().any(linked)).await;
    assert_eq!(links(&world, id), [12]);
}
