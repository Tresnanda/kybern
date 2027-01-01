//! How many calls a box gets at once, and what happens to one it has no room for.

use std::future::Future;

use tokio::net::TcpListener;

use super::*;

/// A box daemon that hands each frame it gets to `answer`, and sends what comes back.
async fn box_that(mut answer: impl FnMut(Value) -> Vec<Value> + Send + 'static) -> Arc<Link> {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        let mut socket = tokio_tungstenite::accept_async(listener.accept().await.unwrap().0).await.unwrap();
        while let Some(Ok(message)) = socket.next().await {
            let Ok(frame) = serde_json::from_str(message.to_text().unwrap_or_default()) else { continue };
            for frame in answer(frame) {
                socket.send(Message::Text(frame.to_string().into())).await.unwrap();
            }
        }
    });
    let timing = SandboxTiming { no_room: Duration::from_millis(1), ..Default::default() };
    Link::connect(&PrivateLink { url, cookies: Vec::new(), headers: Vec::new() }, "token", &timing).await.unwrap().0
}

fn no_room(frame: &Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": frame["id"], "error": { "code": codes::CAPACITY_EXCEEDED, "message": "too many" } })
}

#[tokio::test]
async fn a_call_that_was_refused_for_lack_of_room_is_made_again() {
    let mut refused = 0;
    let link = box_that(move |frame| {
        refused += 1;
        vec![if refused <= 3 { no_room(&frame) } else { json!({ "jsonrpc": "2.0", "id": frame["id"], "result": refused }) }]
    })
    .await;
    assert_eq!(link.call("box.prepare", json!({})).await.unwrap(), 4);
}

#[tokio::test]
async fn a_box_that_never_has_room_is_given_up_for_a_while() {
    let link = box_that(|frame| vec![no_room(&frame)]).await;
    let Ok(mut link) = Arc::try_unwrap(link) else { panic!("nobody else has it") };
    link.timing.call = Duration::ZERO;
    // Not a refusal, which would be the thread's last word.
    assert!(matches!(link.call("box.prepare", json!({})).await, Err(LinkError::Lost(_))));
}

#[tokio::test]
async fn many_calls_leave_room_for_an_answer_to_the_box() {
    let got: Arc<Mutex<Vec<String>>> = Arc::default();
    let seen = got.clone();
    // It answers only the last one, so every other call that was sent is in flight.
    let link = box_that(move |frame| {
        let method = frame["method"].as_str().unwrap().to_string();
        let last = method == "events.unsubscribe";
        seen.lock().unwrap().push(method);
        if last { vec![json!({ "jsonrpc": "2.0", "id": frame["id"], "result": {} })] } else { Vec::new() }
    })
    .await;
    let calls = (0..30).flat_map(|_| ["threads.update", "box.prepare", "git.status"]);
    let calls = futures::future::join_all(calls.map(|method| link.call(method, json!({}))));
    link.answer(uuid::Uuid::now_v7(), Ok(json!({})));
    until_answered(calls, link.call("events.unsubscribe", json!({}))).await;
    let got = got.lock().unwrap();
    let count = |method: &str| got.iter().filter(|one| *one == method).count();
    assert_eq!((count("threads.update"), count("threads.update") + count("box.prepare")), (CHOICES, CALLS), "{got:?}");
    assert_eq!((count("git.status"), count("box.answer")), (SLOW_CALLS, 1));
    assert_eq!(ws_lanes::lane_for("box.answer", false, false), Lane::Control, "calls can wait for it");
}

/// Send the frames of `calls` that can go, then wait for `last`.
async fn until_answered<T>(calls: impl Future<Output = T>, last: impl Future<Output = Result<Value, LinkError>>) {
    tokio::select! {
        biased;
        _ = calls => panic!("nobody answers these"),
        answered = last => drop(answered.unwrap()),
    }
}
