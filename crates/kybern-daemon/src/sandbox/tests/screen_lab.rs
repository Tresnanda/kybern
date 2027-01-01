//! A home machine with a sandbox thread whose box has a real screen, for the desktop app to connect to. Not a test: it runs until
//! `<folder>/stop` appears, and `<folder>/sleep` puts the box to sleep.
//!
//! ```sh
//! Xvnc :60 -geometry 1280x800 -depth 24 -SecurityTypes None -localhost -rfbport 5960 &
//! KYBERN_SCREEN_LAB=/tmp/lab KYBERN_SCREEN_DISPLAY=:60 cargo test -p kybern-daemon screen_lab -- --ignored --nocapture
//! KYBERN_DATA_DIR=/tmp/lab … pnpm dev
//! ```
//!
//! A message is a script for the agent ([`crate::sandbox::fake`]): `runs xdotool …` makes it one that uses the screen, and
//! `running …`, then `wait forever`, keeps a command and its turn going until it is stopped.

use super::*;

#[tokio::test(flavor = "multi_thread", worker_threads = 6)]
#[ignore = "runs until it is stopped, and needs a display of its own"]
async fn screen_lab() {
    let Some(folder) = std::env::var_os("KYBERN_SCREEN_LAB").map(PathBuf::from) else { return };
    std::fs::create_dir_all(&folder).unwrap();
    let world = World::new().await;
    let id = world.thread("say The page is open in the browser.").await;
    world.says(id, "The page is open in the browser.").await;
    let port = world.home.http_url().rsplit(':').next().unwrap().to_owned();
    std::fs::write(folder.join("daemon.token"), &world.home.state.bootstrap_token).unwrap();
    std::fs::write(folder.join("thread"), id.to_string()).unwrap();
    let there = world.service.daemon(world.box_of(id).await).await.unwrap();
    std::fs::write(folder.join("box"), there.paths.root.to_string_lossy().as_bytes()).unwrap();
    // `<box>/run/screen/bin/xdotool` is what an agent there would get.
    let _ = crate::screen::hold::session_path(&there.paths.root, None);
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
