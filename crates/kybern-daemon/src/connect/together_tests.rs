//! Both sides of Connect at once: daemons that signed in, their real links and channels, and who gets in over them. The
//! service is a stand-in, [`super::fake_service`] for its calls and [`super::testing`] for its rooms.

use kybern_client::{Client, Endpoint};
use kybern_protocol::methods::*;
use kybern_protocol::*;
use serde_json::{Value, json};

use super::account_tests::{call, require_approval, scan, sign_in, until, works};
use super::fake_service::{Phone, Service};
use super::testing::{self, Identity, Line, device, machine, soon};
use super::tests::{call as raw, client_on, local_on, next};
use super::{Accounts, SessionToken, account, close};
use crate::network::harness::{Cluster, Node};

/// The service, and daemons on one account that run as they do for a person.
struct Together {
    rooms: testing::Service,
    service: Service,
    nodes: Vec<Node>,
    _clusters: Vec<Cluster>,
}

impl Together {
    async fn start(names: &[&str]) -> Self {
        let rooms = testing::Service::start().await;
        let service = Service::with_rooms(&rooms).await;
        let mut all = Self { rooms, service, nodes: Vec::new(), _clusters: Vec::new() };
        for name in names {
            let cluster = Cluster::alone(name);
            let node = cluster.start(name, false).await;
            tokio::spawn(account::run(node.state.clone()));
            sign_in(&all.service, &node.state).await;
            until(&node.state, "the link", |status| status.state == ConnectState::Online).await;
            all.rooms.linked(&node.id()).await;
            all.nodes.push(node);
            all._clusters.push(cluster);
        }
        all.push(|status| status.machines.len() == names.len()).await;
        all
    }

    /// The service sends its list to every machine that is on it, as after each change.
    async fn push(&self, heard: impl Fn(&ConnectStatus) -> bool) {
        for node in self.nodes.iter().filter(|node| self.service.lists_machine(&node.id())) {
            self.rooms.tell_host(&node.id(), json!({ "t": "directory", "directory": self.service.directory() }));
            until(&node.state, "the list", &heard).await;
        }
    }

    /// A phone of the account on a channel to `node`.
    async fn dial(&self, node: &Node, me: &Identity, invite: Option<&str>) -> testing::Phone {
        let key = super::noise::public_key(&node.state.own_key().unwrap());
        testing::Phone::dial(&self.rooms, me, (&node.id(), key), invite).await
    }

    /// What `node` says to somebody who opens a channel, whatever the service thinks of them.
    async fn greeting(&self, node: &Node, me: &Identity) -> Option<String> {
        let key = super::noise::public_key(&node.state.own_key().unwrap());
        let mut line = Line::dial(&self.rooms, &node.id(), &me.peer).await;
        line.handshake(me, (&node.id(), key), None).await.unwrap().0.error
    }
}

/// The desktop app of `node`.
async fn app(node: &Node) -> Client {
    Client::connect(&Endpoint { url: node.ws_url(), token: node.state.bootstrap_token.clone() }).await.unwrap()
}

async fn grant(via: &Node, target: &str) -> Result<NetworkClientGrantResult, Box<Problem>> {
    let mut app = local_on(via, &via.state.bootstrap_token).await;
    let answer = raw(&mut app, "network.client_grant", json!({ "machine_id": target, "device_id": "desktop" })).await;
    let read = |value: &Value| serde_json::from_value(value.clone()).unwrap_or_else(|_| panic!("{answer}"));
    if answer["error"].is_null() {
        Ok(read(&answer["result"]))
    } else {
        Err(Box::new(serde_json::from_value(answer["error"]["data"]["problem"].clone()).unwrap()))
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_removed_computer_is_cut_off_and_stays_out() {
    let all = Together::start(&["a", "b"]).await;
    let (a, b) = (&all.nodes[0], &all.nodes[1]);
    let as_a = Identity { peer: machine(&a.id()), key: a.state.own_key().unwrap() };

    let granted = grant(a, &b.id()).await.unwrap();
    assert_eq!(granted.signing_key, Some(b.membership().keys().signing_public_b64()), "the app can check who answers");
    let mut socket = client_on(a, &b.id(), &granted.token).await.unwrap();
    let info = raw(&mut socket, "daemon.info", json!({})).await;
    assert_eq!(info["result"]["environment_id"], json!(b.id()));
    assert_eq!(all.greeting(b, &as_a).await, None);

    call::<ConnectRemove>(&b.state, ConnectRemoveParams { kind: ConnectKind::Machine, id: a.id() }).await.unwrap();
    assert_eq!(next(&mut socket).await, None, "the channel that was open ends");
    let token = SessionToken { token: granted.token.clone(), scopes: granted.scopes, machine_id: b.id() };
    assert!(!works(&b.state, &token), "its token is worth nothing");
    assert!(client_on(a, &b.id(), &granted.token).await.is_err());
    assert_eq!(all.greeting(b, &as_a).await.as_deref(), Some("unknown_peer"), "also when the service still lets it through");

    // The service ends the link of whoever was removed.
    all.rooms.cut_link(&a.id(), Some(close::REMOVED)).await;
    let status = until(&a.state, "it was removed", |status| status.account.is_none()).await;
    assert_eq!(status.problem.unwrap().kind, ProblemKind::ConnectRemoved);
    assert!(a.state.own_key().is_none());
    assert!(grant(a, &b.id()).await.is_err());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_phone_waits_for_a_yes_and_is_out_when_its_token_is_revoked() {
    let all = Together::start(&["a"]).await;
    let a = &all.nodes[0];
    require_approval(&a.state, true).await;
    let (pixel, scanned) = (Identity::phone("pixel", 5), Identity::phone("scanned", 6));
    for phone in [&pixel, &scanned] {
        all.service.add_phone(&Phone::with_key(&phone.peer.id, &phone.key));
    }
    all.push(|status| status.devices.len() == 2).await;

    // Whoever scanned the code of this computer needs no second yes.
    let secret = scan(&a.state).await["x"].as_str().unwrap().to_string();
    let second = all.dial(a, &scanned, Some(&secret)).await;
    assert_eq!(second.sign_in("Scanned").await.0, 200);

    let phone = all.dial(a, &pixel, None).await;
    let (status, said) = phone.sign_in("Pixel 9").await;
    assert_eq!((status, &said["waiting"]), (202, &json!(true)));
    let shown = until(&a.state, "somebody asks", |status| !status.waiting.is_empty()).await;
    assert_eq!(json!(shown.waiting[0].code), said["code"], "both show the same code");
    let yes = call::<ConnectDecide>(&a.state, ConnectDecideParams { device_id: "pixel".into(), allow: true, code: None });
    let (answer, yes) = tokio::join!(phone.request("GET", "/connect/session/wait", None, b""), yes);
    yes.unwrap();
    let (status, body) = answer.unwrap();
    let granted: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!((status, &granted["machine_id"]), (200, &json!(a.id())));
    let token: SessionToken = serde_json::from_value(granted).unwrap();
    assert!(works(&a.state, &token));
    assert_eq!(phone.request("GET", "/health", Some(&token.token), b"").await.unwrap().0, 200);

    // Settings, Devices, Revoke.
    let row = crate::auth::authenticate(&a.state.store, &token.token).unwrap().unwrap().token_id;
    app(a).await.call::<TokensRevoke>(TokensRevokeParams { token_id: row }).await.unwrap();
    assert!(!works(&a.state, &token));
    assert_eq!(soon("the close", phone.code).await.unwrap(), Some(close::REMOVED));
    assert_eq!(all.greeting(a, &pixel).await.as_deref(), Some("unknown_peer"));
    assert_eq!(second.request("GET", "/health", None, b"").await.unwrap().0, 200, "the other phone goes on");
    assert!(a.state.peer_key(&device("scanned")).is_some());
}
