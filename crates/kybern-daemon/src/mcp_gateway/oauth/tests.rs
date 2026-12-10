//! The sign-in against a fake issuer on this machine: discovery, dynamic registration, PKCE, the pasted
//! redirect, refresh and a refused grant.
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use axum::extract::{Form, State};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::json;

use super::*;

#[derive(Default)]
struct Issuer {
    base: String,
    /// The PKCE challenge of the last authorization page, by code.
    challenge: Mutex<Option<String>>,
    issued: Mutex<u32>,
    refuse_refresh: Mutex<bool>,
    forms: Mutex<Vec<HashMap<String, String>>>,
    /// Its MCP endpoint answers without a sign-in too (Hugging Face, Context7).
    anonymous: Mutex<bool>,
    registered: Mutex<u32>,
}

/// An MCP endpoint: Kybern's own tokens are taken; without one it answers only when `anonymous`, else 401.
async fn mcp_endpoint(State(issuer): State<Arc<Issuer>>, headers: axum::http::HeaderMap) -> axum::response::Response {
    use axum::response::IntoResponse;
    let bearer = headers.get("authorization").and_then(|value| value.to_str().ok()).unwrap_or_default();
    if bearer.starts_with("Bearer access-") || *issuer.anonymous.lock().unwrap() {
        return ([("mcp-session-id", "s1")], Json(json!({"jsonrpc": "2.0", "id": 0, "result": {}}))).into_response();
    }
    let challenge = format!("Bearer resource_metadata=\"{}/.well-known/oauth-protected-resource/mcp\"", issuer.base);
    (axum::http::StatusCode::UNAUTHORIZED, [("www-authenticate", challenge)]).into_response()
}

async fn fake_issuer() -> Arc<Issuer> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let issuer = Arc::new(Issuer { base: base.clone(), ..Default::default() });
    let app = Router::new()
        .route(
            "/.well-known/oauth-protected-resource/mcp",
            get(|State(issuer): State<Arc<Issuer>>| async move {
                Json(json!({"resource": format!("{}/mcp", issuer.base), "authorization_servers": [issuer.base], "scopes_supported": ["mcp"]}))
            }),
        )
        .route(
            "/.well-known/oauth-authorization-server",
            get(|State(issuer): State<Arc<Issuer>>| async move {
                Json(json!({
                    "issuer": issuer.base,
                    "authorization_endpoint": format!("{}/authorize", issuer.base),
                    "token_endpoint": format!("{}/token", issuer.base),
                    "registration_endpoint": format!("{}/register", issuer.base),
                    "scopes_supported": ["mcp", "offline_access"],
                    "token_endpoint_auth_methods_supported": ["none", "client_secret_post"],
                }))
            }),
        )
        .route("/mcp", post(mcp_endpoint).delete(|| async { axum::http::StatusCode::NO_CONTENT }))
        .route(
            "/register",
            post(|State(issuer): State<Arc<Issuer>>| async move {
                *issuer.registered.lock().unwrap() += 1;
                Json(json!({"client_id": "dyn-client"}))
            }),
        )
        .route(
            "/token",
            post(|State(issuer): State<Arc<Issuer>>, Form(form): Form<HashMap<String, String>>| async move {
                issuer.forms.lock().unwrap().push(form.clone());
                if form.get("grant_type").map(String::as_str) == Some("refresh_token") && *issuer.refuse_refresh.lock().unwrap() {
                    return (axum::http::StatusCode::BAD_REQUEST, Json(json!({"error": "invalid_grant", "error_description": "echo secret"})));
                }
                if form.get("grant_type").map(String::as_str) == Some("authorization_code") {
                    let verifier = form.get("code_verifier").cloned().unwrap_or_default();
                    let expected = issuer.challenge.lock().unwrap().clone().unwrap_or_default();
                    if URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes())) != expected {
                        return (axum::http::StatusCode::BAD_REQUEST, Json(json!({"error": "invalid_grant"})));
                    }
                }
                let mut issued = issuer.issued.lock().unwrap();
                *issued += 1;
                let mut body = json!({"access_token": format!("access-{issued}"), "refresh_token": format!("refresh-{issued}"), "expires_in": 3600});
                // A code `as-<email>` signs that person in: the token response names them in an ID token.
                if let Some(email) = form.get("code").and_then(|code| code.strip_prefix("as-")) {
                    let claims = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&json!({"sub": email, "email": email})).unwrap());
                    body["id_token"] = json!(format!("e30.{claims}.sig"));
                }
                (axum::http::StatusCode::OK, Json(body))
            }),
        )
        .with_state(issuer.clone());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    issuer
}

fn server(issuer: &Issuer) -> OAuthServer {
    OAuthServer { name: "tracker".into(), url: format!("{}/mcp", issuer.base), oauth: None, account: None }
}

/// Approve on the page as a browser would: the issuer remembers the challenge and redirects with a code.
fn approve(issuer: &Issuer, page: &str) -> String {
    let page = Url::parse(page).unwrap();
    let query: HashMap<String, String> = page.query_pairs().into_owned().collect();
    assert_eq!(query["code_challenge_method"], "S256");
    *issuer.challenge.lock().unwrap() = Some(query["code_challenge"].clone());
    format!("{}?code=abc&state={}", query["redirect_uri"], query["state"])
}

#[tokio::test]
async fn signs_in_with_pkce_and_offline_access_then_refreshes() {
    let issuer = fake_issuer().await;
    let tokens = Arc::new(MemoryTokens::default());
    let client = OAuthClient::new(tokens.clone());
    let server = server(&issuer);
    assert_eq!(client.status(&server).await, OAuthStatus::SignedOut);
    let started = client.start(&server, "http://127.0.0.1:45678/callback").await.unwrap();
    let page = Url::parse(&started.authorization_url).unwrap();
    let query: HashMap<String, String> = page.query_pairs().into_owned().collect();
    assert_eq!(query["client_id"], "dyn-client");
    assert_eq!(query["scope"], "mcp offline_access");
    assert_eq!(query["resource"], server.url);

    // A redirect from another sign-in is refused; this one's is taken.
    let wrong = "http://127.0.0.1:45678/callback?code=abc&state=other";
    assert!(client.complete(&server, wrong).await.unwrap_err().detail.contains("isn't from this sign-in"));
    let callback = approve(&issuer, &started.authorization_url);
    client.complete(&server, &callback).await.unwrap();
    assert!(client.holds_token(&server));
    assert_eq!(client.access_token(&server, None).await.as_deref(), Some("access-1"));
    assert_eq!(client.status(&server).await, OAuthStatus::SignedIn);

    // The upstream refused it: refreshed once, with the refresh token.
    assert_eq!(client.access_token(&server, Some("access-1")).await.as_deref(), Some("access-2"));
    let forms = issuer.forms.lock().unwrap().clone();
    assert_eq!(forms.last().unwrap()["refresh_token"], "refresh-1");
    assert_eq!(forms.last().unwrap()["resource"], server.url);

    // A refused grant is forgotten.
    *issuer.refuse_refresh.lock().unwrap() = true;
    assert_eq!(client.access_token(&server, Some("access-2")).await, None);
    assert!(!client.holds_token(&server));
    assert!(tokens.0.lock().unwrap().keys().all(|key| !key.starts_with("mcp.oauth.")), "the grant is gone");
}

#[tokio::test]
async fn a_changed_address_or_a_sign_out_needs_a_new_sign_in() {
    let issuer = fake_issuer().await;
    let client = OAuthClient::new(Arc::new(MemoryTokens::default()));
    let server = server(&issuer);
    let started = client.start(&server, "http://127.0.0.1:45679/callback").await.unwrap();
    client.complete(&server, &approve(&issuer, &started.authorization_url)).await.unwrap();
    let moved = OAuthServer { url: format!("{}/mcp?v=2", issuer.base), ..server.clone() };
    assert!(!client.holds_token(&moved));
    client.sign_out(&server).await.unwrap();
    assert!(!client.holds_token(&server));
    // A sign-in that started before the sign-out can't finish after it.
    let started = client.start(&server, "http://127.0.0.1:45679/callback").await.unwrap();
    client.sign_out(&server).await.unwrap();
    assert!(client.complete(&server, &approve(&issuer, &started.authorization_url)).await.is_err());
}

#[tokio::test]
async fn a_client_secret_never_goes_to_an_issuer_the_settings_dont_trust() {
    let issuer = fake_issuer().await;
    let client = OAuthClient::new(Arc::new(MemoryTokens::default()));
    let manual = |pinned: &str| {
        Some(McpOAuthConfig::Manual {
            client_id: "mine".into(),
            client_secret: Some(kybern_protocol::McpSecretValue { value: "s3cret".into(), value_redacted: false }),
            issuer: Some(pinned.to_string()),
            token_endpoint: None,
        })
    };
    // The settings pin another issuer than the one discovery names: refused before anything is sent.
    let untrusted = OAuthServer { oauth: manual("https://issuer.example"), ..server(&issuer) };
    let error = client.start(&untrusted, "http://127.0.0.1:45680/callback").await.unwrap_err();
    assert!(error.untrusted);
    assert!(issuer.forms.lock().unwrap().is_empty(), "nothing was sent to the token endpoint");
    // Pinning the issuer it really has trusts it, and the configured client is used instead of registering one.
    let pinned = OAuthServer { oauth: manual(&issuer.base), ..server(&issuer) };
    let started = client.start(&pinned, "http://127.0.0.1:45680/callback").await.unwrap();
    assert!(started.authorization_url.contains("client_id=mine"));
    client.complete(&pinned, &approve(&issuer, &started.authorization_url)).await.unwrap();
    assert_eq!(issuer.forms.lock().unwrap().last().unwrap()["client_secret"], "s3cret");
    // A grant belongs to its client: dropping the configured client retires it.
    assert!(client.holds_token(&pinned));
    assert!(!client.holds_token(&server(&issuer)));
}

#[tokio::test]
async fn only_a_server_that_refuses_without_a_sign_in_needs_one() {
    let issuer = fake_issuer().await;
    let client = OAuthClient::new(Arc::new(MemoryTokens::default()));
    let server = server(&issuer);
    // OAuth metadata alone doesn't make the sign-in required: it answers without one, which stays optional.
    *issuer.anonymous.lock().unwrap() = true;
    assert_eq!(client.status(&server).await, OAuthStatus::Anonymous);
    assert!(client.offered_sign_in(&server.url));
    // The same server refusing the `initialize` needs it.
    *issuer.anonymous.lock().unwrap() = false;
    assert_eq!(client.status(&server).await, OAuthStatus::SignedOut);

    // A 401 from a server with no OAuth sign-in wants a key of its own; nothing answering is unreachable.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let app = Router::new().route("/mcp", post(|| async { axum::http::StatusCode::UNAUTHORIZED }));
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let keyed = OAuthServer { name: "keyed".into(), url: format!("{base}/mcp"), oauth: None, account: None };
    assert_eq!(client.status(&keyed).await, OAuthStatus::Refused);
    assert!(!client.offered_sign_in(&keyed.url));
    let gone = OAuthServer { name: "gone".into(), url: "http://127.0.0.1:9/mcp".into(), oauth: None, account: None };
    assert_eq!(client.status(&gone).await, OAuthStatus::Unreachable);
}

#[test]
fn credentials_go_only_over_https_or_to_this_machine() {
    assert!(parse_credential_destination("https://api.example/mcp").is_some());
    assert!(parse_credential_destination("http://127.0.0.1:9/mcp").is_some());
    assert!(parse_credential_destination("http://localhost:9/mcp").is_some());
    assert!(parse_credential_destination("http://example.com/mcp").is_none());
    assert!(parse_credential_destination("https://user:pw@example.com/mcp").is_none());
}

/// Approve as `email`: the issuer's ID token names them.
fn approve_as(issuer: &Issuer, page: &str, email: &str) -> String {
    approve(issuer, page).replace("code=abc", &format!("code=as-{email}"))
}

#[tokio::test]
async fn each_account_has_its_own_grant_and_the_first_keeps_the_one_saved_before_accounts() {
    let issuer = fake_issuer().await;
    let tokens = Arc::new(MemoryTokens::default());
    let client = OAuthClient::new(tokens.clone());
    let redirect = "http://127.0.0.1:45690/callback";

    // Signed in before accounts existed: no account named.
    let before = server(&issuer);
    let started = client.start(&before, redirect).await.unwrap();
    let who = client.complete(&before, &approve_as(&issuer, &started.authorization_url, "ana@example.test")).await.unwrap();
    assert_eq!(who.and_then(|identity| identity.label()).as_deref(), Some("ana@example.test"));

    // That grant is the first account's.
    let first = before.for_account(Some(kybern_protocol::MCP_FIRST_ACCOUNT));
    assert!(client.holds_token(&first));
    assert_eq!(client.access_token(&first, None).await.as_deref(), Some("access-1"));

    // A second account signs in with the client registered for the first: same address, no new registration.
    assert_eq!(client.registered_redirect(&before).as_deref(), Some(redirect));
    let second = before.for_account(Some("a2"));
    assert!(!client.holds_token(&second));
    let started = client.start(&second, redirect).await.unwrap();
    let page: HashMap<String, String> = Url::parse(&started.authorization_url).unwrap().query_pairs().into_owned().collect();
    assert_eq!(page["client_id"], "dyn-client");
    let who = client.complete(&second, &approve_as(&issuer, &started.authorization_url, "bo@example.test")).await.unwrap();
    assert_eq!(who.and_then(|identity| identity.label()).as_deref(), Some("bo@example.test"));
    assert_eq!(*issuer.registered.lock().unwrap(), 1, "one client for every account");

    // Each account sends its own token; signing one out leaves the other.
    assert_eq!(client.access_token(&first, None).await.as_deref(), Some("access-1"));
    assert_eq!(client.access_token(&second, None).await.as_deref(), Some("access-2"));
    client.sign_out(&second).await.unwrap();
    assert!(!client.holds_token(&second));
    assert!(client.holds_token(&first));

    // Another loopback address registers again (the registered one would refuse it).
    let third = before.for_account(Some("a3"));
    client.start(&third, "http://127.0.0.1:45691/callback").await.unwrap();
    assert_eq!(*issuer.registered.lock().unwrap(), 2);
}

#[tokio::test]
async fn a_grant_moves_to_the_account_the_same_person_already_had() {
    let issuer = fake_issuer().await;
    let client = OAuthClient::new(Arc::new(MemoryTokens::default()));
    let base = server(&issuer);
    let (kept, added) = (base.for_account(Some("a1")), base.for_account(Some("a2")));
    let started = client.start(&added, "http://127.0.0.1:45692/callback").await.unwrap();
    client.complete(&added, &approve(&issuer, &started.authorization_url)).await.unwrap();
    client.move_grant(&added, &kept).await.unwrap();
    assert!(client.holds_token(&kept));
    assert!(!client.holds_token(&added));
}

#[test]
fn an_accounts_label_is_its_email_then_its_name() {
    let claims = |value: serde_json::Value| value.as_object().cloned().unwrap();
    assert_eq!(Identity::from_claims(&claims(json!({"email": "a@b.c", "name": "A"}))).unwrap().label().as_deref(), Some("a@b.c"));
    assert_eq!(Identity::from_claims(&claims(json!({"name": "Ana"}))).unwrap().label().as_deref(), Some("Ana"));
    assert_eq!(Identity::from_claims(&claims(json!({"login": "octo"}))).unwrap().label().as_deref(), Some("octo"));
    assert_eq!(Identity::from_claims(&claims(json!({"email": " ", "sub": "x"}))), None);
    let token = format!("e30.{}.sig", URL_SAFE_NO_PAD.encode(br#"{"email":"z@y.x"}"#));
    assert_eq!(id_token_claims(&token).and_then(|claims| Identity::from_claims(&claims)).unwrap().email.as_deref(), Some("z@y.x"));
}
