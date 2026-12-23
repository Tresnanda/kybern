use super::*;
use crate::remote_tests::Host;
use kybern_protocol::{EventOrigin, EventPayload};
use reqwest::StatusCode;
use uuid::Uuid;

fn encoded(format: image::ImageFormat, shade: u8) -> Vec<u8> {
    let mut out = std::io::Cursor::new(Vec::new());
    image::DynamicImage::ImageRgb8(image::RgbImage::from_pixel(8, 6, image::Rgb([shade, 30, 30]))).write_to(&mut out, format).unwrap();
    out.into_inner()
}

fn png(shade: u8) -> Vec<u8> {
    encoded(image::ImageFormat::Png, shade)
}

/// A daemon with one thread working in a folder of its own.
struct Scene {
    host: Host,
    thread: Thread,
    work: PathBuf,
    http: reqwest::Client,
}

impl Scene {
    async fn new() -> Self {
        let host = Host::start().await;
        let mut thread = host.thread();
        let work = host.root.join("worktree");
        std::fs::create_dir_all(&work).unwrap();
        thread.cwd = work.to_string_lossy().into_owned();
        host.state.store.thread_upsert(&thread).unwrap();
        Self { host, thread, work, http: reqwest::Client::new() }
    }

    fn file(&self, name: &str, bytes: &[u8]) -> PathBuf {
        let path = self.work.join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, bytes).unwrap();
        path
    }

    /// The agent's message completes, and its pictures have been looked at.
    async fn says(&self, text: &str) {
        let payload = EventPayload::AssistantMessageCompleted {
            message_id: Uuid::now_v7(),
            origin: EventOrigin::Root,
            text: text.into(),
            thinking: None,
        };
        self.host.state.orchestrator.emit(self.thread.id, None, payload).unwrap();
        self.host.state.orchestrator.pictures_kept().await;
    }

    async fn request(&self, token: Option<&str>, query: &[(&str, &str)]) -> (StatusCode, String, Vec<u8>) {
        let mut request = self.http.get(format!("{}/threads/{}/image", self.host.url, self.thread.id)).query(query);
        if let Some(token) = token {
            request = request.bearer_auth(token);
        }
        let response = request.send().await.unwrap();
        let mime = response.headers().get("content-type").map(|v| v.to_str().unwrap().to_owned()).unwrap_or_default();
        let answer = (response.status(), mime, response.bytes().await.unwrap().to_vec());
        self.host.state.orchestrator.pictures_kept().await;
        answer
    }

    async fn get(&self, path: &str) -> (StatusCode, String, Vec<u8>) {
        self.request(Some(&self.host.state.bootstrap_token), &[("path", path)]).await
    }

    async fn status(&self, path: &str) -> StatusCode {
        self.get(path).await.0
    }

    fn kept(&self, key: &str) -> bool {
        self.host.state.store.kept_image(self.thread.id, key).unwrap().is_some()
    }
}

#[tokio::test]
async fn pictures_of_a_reply_outlive_their_files_and_the_whole_worktree() {
    let scene = Scene::new().await;
    let (one, two, three) = (png(1), encoded(image::ImageFormat::WebP, 2), encoded(image::ImageFormat::Gif, 3));
    scene.file("shots/a b.png", &one);
    scene.file("two.webp", &two);
    let outside = scene.host.root.join("scratch.gif");
    std::fs::write(&outside, &three).unwrap();
    let outside = outside.to_string_lossy().into_owned();
    scene.says(&format!("![One](./shots/a%20b.png)\n\n```ui\n<Gallery images={{[\"two.webp\", {outside:?}]}} />\n```")).await;
    std::fs::remove_dir_all(&scene.work).unwrap();
    std::fs::remove_file(&outside).unwrap();

    // `./` and the encoding make no difference to which picture it is.
    for path in ["./shots/a%20b.png", "shots/a%20b.png", "shots/a b.png"] {
        assert_eq!(scene.get(path).await, (StatusCode::OK, "image/png".into(), one.clone()), "{path}");
    }
    assert_eq!(scene.get("two.webp").await, (StatusCode::OK, "image/webp".into(), two));
    assert_eq!(scene.get(&outside).await, (StatusCode::OK, "image/gif".into(), three));
    let token = scene.host.state.bootstrap_token.clone();
    let (status, mime, preview) = scene.request(Some(&token), &[("path", "two.webp"), ("preview", "true")]).await;
    assert_eq!((status, mime.as_str()), (StatusCode::OK, "image/png"));
    assert_eq!(image::load_from_memory(&preview).unwrap().width(), 8);

    // The same checks as for a live file, and only for the thread that showed it.
    assert_eq!(scene.request(None, &[("path", "two.webp")]).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(scene.request(Some("nonsense"), &[("path", "two.webp")]).await.0, StatusCode::FORBIDDEN);
    assert!(load(&scene.host.state.store, Uuid::now_v7(), "two.webp").is_none());
    assert_eq!(scene.status("never-shown.png").await, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn the_live_file_wins_while_it_exists_and_a_change_that_was_seen_is_kept() {
    let scene = Scene::new().await;
    let file = scene.file("a.png", &png(1));
    scene.says("![Shot](a.png)").await;
    let newer = [png(2), vec![0; 10]].concat();
    std::fs::write(&file, &newer).unwrap();
    assert_eq!(scene.get("a.png").await.2, newer);
    // What stands there now is no picture: refused as ever, the copy does not stand in for it.
    std::fs::write(&file, "<html>").unwrap();
    assert_eq!(scene.status("a.png").await, StatusCode::UNSUPPORTED_MEDIA_TYPE);
    std::fs::remove_file(&file).unwrap();
    assert_eq!(scene.get("a.png").await.2, newer);
}

#[tokio::test]
async fn nothing_is_kept_that_the_route_refuses() {
    let scene = Scene::new().await;
    scene.file("secret.png", b"SECRET=1");
    let large = scene.file("large.png", &png(1));
    std::fs::OpenOptions::new().write(true).open(&large).unwrap().set_len(MAX_ASSET_BYTES as u64 + 1).unwrap();
    std::fs::create_dir(scene.work.join("folder.png")).unwrap();
    scene.says("![a](secret.png) ![b](large.png) ![c](folder.png) ![d](/dev/null) ![e](https://example.com/x.png)").await;
    assert_eq!(scene.status("secret.png").await, StatusCode::UNSUPPORTED_MEDIA_TYPE);
    assert_eq!(scene.status("large.png").await, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(scene.host.state.store.storage_stats().unwrap().media_files, 0);
    std::fs::remove_dir_all(&scene.work).unwrap();
    for path in ["secret.png", "large.png", "folder.png", "/dev/null"] {
        assert_eq!(scene.status(path).await, StatusCode::NOT_FOUND, "{path}");
    }
}

#[tokio::test]
async fn a_path_a_block_computes_is_kept_once_it_was_served() {
    let scene = Scene::new().await;
    let shots: Vec<PathBuf> = (0..2).map(|n| scene.file(&format!("shot-{n}.png"), &png(n))).collect();
    scene.file("notes.png", &png(9));
    // Looked at from the file list: no message shows it.
    assert_eq!(scene.status("notes.png").await, StatusCode::OK);
    assert!(!scene.kept("notes.png"));
    // Served while the block is still being written, before its message is complete.
    assert_eq!(scene.status("shot-0.png").await, StatusCode::OK);
    assert!(!scene.kept("shot-0.png"));
    std::fs::remove_file(scene.work.join("notes.png")).unwrap();
    scene.says("```ui\n{[0, 1].map(n => <Image src={`shot-${n}.png`} />)}\n```").await;
    assert!(scene.kept("shot-0.png") && !scene.kept("shot-1.png"));
    assert_eq!(scene.status("shot-1.png").await, StatusCode::OK);
    for (n, shot) in shots.iter().enumerate() {
        std::fs::remove_file(shot).unwrap();
        assert_eq!(scene.get(&format!("shot-{n}.png")).await.2, png(n as u8));
    }
    assert_eq!(scene.status("notes.png").await, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn one_message_keeps_a_bounded_number_and_size_of_pictures() {
    let scene = Scene::new().await;
    let small = png(0).len() as u64;
    let names: Vec<String> = (0..5).map(|n| format!("{n}.png")).collect();
    for (n, name) in names.iter().enumerate() {
        scene.file(name, &png(n as u8));
    }
    scene.file("big.png", &[png(7), vec![0; 5000]].concat());
    let reply = names.iter().map(|name| format!("![]({name})\n")).collect::<String>();
    let keep = async |limits: Limits, text: &str| {
        let kept = KeptImages { limits, ..KeptImages::new(scene.host.state.store.clone()) };
        kept.message(scene.thread.id, text);
        kept.settled().await;
    };
    keep(Limits { pictures: 2, bytes: u64::MAX }, &reply).await;
    assert_eq!(names.iter().filter(|name| scene.kept(name)).count(), 2);
    // One that does not fit is passed over; the ones after it still have their place.
    keep(Limits { pictures: 10, bytes: small * 4 }, &format!("![](big.png)\n{reply}")).await;
    assert!(!scene.kept("big.png"));
    assert_eq!(names.iter().filter(|name| scene.kept(name)).count(), 4);
}
