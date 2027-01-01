//! A home machine with a sandbox thread whose box has a real screen, for the desktop app to connect to. Not a test: it runs until
//! `<folder>/stop` appears, and `<folder>/sleep` puts the box to sleep.
//!
//! ```sh
//! Xvnc :60 -geometry 1280x800 -depth 24 -SecurityTypes None -localhost -rfbport 5960 &
//! KYBERN_SCREEN_LAB=/tmp/lab KYBERN_SCREEN_DISPLAY=:60 KYBERN_BUNDLED_CLI=$PWD/target/debug/kybern \
//!     cargo test -p kybern-daemon screen_lab -- --ignored --nocapture
//! KYBERN_DATA_DIR=/tmp/lab … pnpm dev
//! ```
//!
//! Without `KYBERN_SCREEN_DISPLAY` the box has the screen of this machine, where that is a sandbox itself: the real one.
//!
//! A message is a script for the agent ([`crate::sandbox::fake`]): `runs xdotool …` makes it one that uses the screen, and
//! `running …`, then `wait forever`, keeps a command and its turn going until it is stopped.
//!
//! With `KYBERN_SCREEN_LAB_AGENT=opencode` (or another agent of this machine) the box runs real agents, with the sign-in and the
//! settings they have here. `KYBERN_SCREEN_LAB_MODEL` names the model, and `KYBERN_SCREEN_LAB_APP` a folder that the agents work in.
//! A file `<folder>/ask` with a title in its first line and a message below makes another thread in the same box.

use super::*;

#[tokio::test(flavor = "multi_thread", worker_threads = 6)]
#[ignore = "runs until it is stopped, and needs a display of its own"]
async fn screen_lab() {
    let Some(folder) = std::env::var_os("KYBERN_SCREEN_LAB").map(PathBuf::from) else { return };
    std::fs::create_dir_all(&folder).unwrap();
    let agent = std::env::var("KYBERN_SCREEN_LAB_AGENT").ok().map(|name| name.parse::<ProviderKind>().expect("an agent"));
    let world = World::new().await;
    world.service.real_agents.store(agent.is_some(), std::sync::atomic::Ordering::SeqCst);
    let port = world.home.http_url().rsplit(':').next().unwrap().to_owned();
    std::fs::write(folder.join("daemon.token"), &world.home.state.bootstrap_token).unwrap();
    let Some(agent) = agent else {
        let id = world.thread("say The page is open in the browser.").await;
        world.says(id, "The page is open in the browser.").await;
        return stays(&world, id, &folder, &port).await;
    };
    // The box has the agent's sign-in already, whatever that is here.
    world.service.signs_in([agent], true);
    world.service.set_capabilities(|can| can.service_sign_ins = &ProviderKind::EVERY);
    if let Some(app) = std::env::var_os("KYBERN_SCREEN_LAB_APP") {
        let there = world.cluster.dir.path().join("app");
        for file in std::fs::read_dir(app).unwrap().flatten() {
            std::fs::copy(file.path(), there.join(file.file_name())).unwrap();
        }
        for args in [&["add", "."][..], &["commit", "-qm", "The app"]] {
            assert!(std::process::Command::new("git").args(args).current_dir(&there).status().unwrap().success());
        }
    }
    let mut first = None;
    std::fs::write(folder.join("daemon.port"), &port).unwrap();
    while !folder.join("stop").exists() {
        if let Ok(asks) = std::fs::read_to_string(folder.join("ask")) {
            std::fs::remove_file(folder.join("ask")).unwrap();
            let (title, message) = asks.split_once('\n').expect("a title and a message");
            let mut thread = world.create_params(first);
            thread["provider"] = json!(ProviderInstance::default_for(agent));
            thread["permission_mode"] = json!("full-access");
            thread["title"] = json!(title);
            thread["model"] = json!(std::env::var("KYBERN_SCREEN_LAB_MODEL").ok());
            let made = world.call("threads.create", thread).await;
            let id: ThreadId = made["id"].as_str().unwrap().parse().unwrap();
            world.send(id, message.trim()).await;
            let made = world.until("a box", id, |got| got.thread.sandbox.as_ref().is_some_and(|sandbox| sandbox.box_id.is_some())).await;
            first = made.thread.sandbox.and_then(|sandbox| sandbox.box_id);
            std::fs::write(folder.join(format!("thread.{}", title.replace(' ', "-"))), id.to_string()).unwrap();
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

async fn stays(world: &World, id: ThreadId, folder: &Path, port: &str) {
    std::fs::write(folder.join("thread"), id.to_string()).unwrap();
    let there = world.service.daemon(world.box_of(id).await).await.unwrap();
    std::fs::write(folder.join("box"), there.paths.root.to_string_lossy().as_bytes()).unwrap();
    // The last one: whoever waits for the lab waits for this.
    std::fs::write(folder.join("daemon.port"), port).unwrap();
    while !folder.join("stop").exists() {
        // What the person's own "Sleep now" does once the work is saved.
        if std::fs::remove_file(folder.join("sleep")).is_ok() {
            world.sleeps(id).await;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}
