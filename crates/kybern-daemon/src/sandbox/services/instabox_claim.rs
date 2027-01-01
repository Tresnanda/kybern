//! instabox's agent sign-up (<https://instabox.sh/docs/agent-auth.md>): Kybern asks for a key, and the person approves it
//! on instabox's own page. It needs no registered app.
//!
//! The claim token proves that the request is Kybern's, so it is as secret as the key: it never leaves [`Claim`].

use std::time::Duration;

use async_trait::async_trait;
use kybern_protocol::SecretText;
use reqwest::{StatusCode, Url};
use serde::Deserialize;
use serde_json::{Value, json};

use super::http::{ApiKey, Call, Dialect, Failure, FailureKind, Http};
use super::instabox;
use crate::sandbox::service::{BrowserAnswer, BrowserConnect, BrowserRequest, Result as ServiceResult};

/// The site whose pages may be opened.
const SITE: &str = "instabox.sh";

/// What `instabox.rs` needs, by instabox's own list of routes, and how the page's boxes are named to a person.
///
/// - `machines:read`: list and get boxes, wait for operations, usage. (`/v1/me` takes any key.)
/// - `machines:write`: create, copy (`fork`), start, suspend, resume, run commands, private ports, activity leases.
/// - `machines:delete`: delete boxes.
///
/// - [`SNAPSHOTS`]: find the saved Mac that iPhones start from. Everything else works without it.
pub(super) const RIGHTS: [(&str, &str); 3] =
    [("machines:read", "see machines"), ("machines:write", "create and change machines"), ("machines:delete", "delete machines")];
const SNAPSHOTS: &str = "images:read";

const LONGEST_NAME: usize = 64;
const LONGEST_CODE: usize = 24;
const LONGEST_PAGE: usize = 1024;
const LONGEST_SECRET: usize = 512;
/// The usual wait between two polls, and the bounds for one the service names.
const INTERVAL: u64 = 5;
const INTERVALS: std::ops::RangeInclusive<u64> = 1..=60;
/// A request lives for a day.
const DAY: u64 = 24 * 60 * 60;
const TIMEOUT: Duration = Duration::from_secs(20);

const DIALECT: Dialect = Dialect { label: instabox::DIALECT.label, read_error };

/// The refusals of a poll are words of the sign-up itself. They come in instabox's own `{"error": {"code"}}` or as OAuth
/// has it, `{"error": "…"}`. None of them, and nothing else here, is sent again before its time.
fn read_error(status: StatusCode, body: &Value) -> Failure {
    let mut failure = match body["error"].as_str() {
        Some(code) => {
            let message = body["error_description"].as_str().unwrap_or_default();
            instabox::read_error(status, &json!({ "error": { "code": code, "message": message } }))
        }
        None => instabox::read_error(status, body),
    };
    failure.retryable = false;
    failure
}

pub(super) struct Claims {
    base: String,
}

impl Claims {
    pub fn new(base: &str) -> Self {
        Self { base: base.into() }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Registered {
    claim_token: String,
    user_code: String,
    #[serde(default)]
    verification_uri: Option<String>,
    #[serde(default)]
    verification_uri_complete: Option<String>,
    #[serde(default)]
    interval: Option<u64>,
    #[serde(default)]
    expires_in: Option<u64>,
}

struct Claim {
    http: Http,
    page: String,
    code: String,
    interval: Duration,
    lasts: Duration,
}

/// Said without the answer, which holds a secret.
fn unreadable(what: &str) -> Failure {
    Failure::new(FailureKind::Unreachable, "", format!("instabox sent {what} Kybern can't read."))
}

fn unusable(why: &str) -> Failure {
    Failure::new(FailureKind::Rejected, "", why)
}

/// `page` when it is instabox's own, over https.
fn checked_page(page: &str) -> Option<String> {
    let url = Url::parse(page).ok().filter(|_| page.len() <= LONGEST_PAGE)?;
    let host = url.host_str()?;
    let ours = host == SITE || host.strip_suffix(SITE).is_some_and(|sub| sub.ends_with('.'));
    let plain = url.scheme() == "https" && url.port().is_none() && url.username().is_empty() && url.password().is_none();
    (ours && plain).then(|| url.into())
}

/// The code for the screen: letters, digits and `-`, and no endless one.
fn cleaned_code(code: &str) -> Option<String> {
    let code: String = code.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').take(LONGEST_CODE).collect();
    code.chars().any(|c| c != '-').then_some(code)
}

/// A secret as it can be sent back: one plain word.
fn secret(text: &str) -> Option<&str> {
    let text = text.trim();
    (!text.is_empty() && text.len() <= LONGEST_SECRET && text.bytes().all(|b| b.is_ascii_graphic())).then_some(text)
}

/// What Kybern needs and `scopes` doesn't have. Write and delete include read, and a workspace's admin key has all.
fn missing(scopes: &[&str]) -> Vec<&'static str> {
    let has = |scope: &str| scopes.contains(&scope) || scopes.contains(&"workspace:admin");
    let reads = has("machines:write") || has("machines:delete");
    RIGHTS.iter().filter(|(scope, _)| !has(scope) && !(*scope == "machines:read" && reads)).map(|(_, words)| *words).collect()
}

#[async_trait]
impl BrowserConnect for Claims {
    async fn ask(&self, name: &str) -> ServiceResult<Box<dyn BrowserRequest>> {
        let name: String = name.chars().filter(|c| !c.is_control()).take(LONGEST_NAME).collect();
        let http = Http::new(&self.base, ApiKey::new(""), DIALECT, Duration::ZERO);
        let scopes: Vec<_> = RIGHTS.iter().map(|(scope, _)| *scope).chain([SNAPSHOTS]).collect();
        let call = Call::post("/v1/auth/agent", json!({ "name": name, "scopes": scopes })).timeout(TIMEOUT);
        let answer = http.without_key(ApiKey::new("")).send(call).await?;
        let asked: Registered = serde_json::from_value(answer).map_err(|_| unreadable("an answer"))?;
        let token = ApiKey::new(secret(&asked.claim_token).ok_or_else(|| unreadable("an answer"))?);
        let page = asked.verification_uri_complete.or(asked.verification_uri).unwrap_or_default();
        let page = checked_page(&page).ok_or_else(|| unusable("The page to approve on isn't on instabox.sh, so Kybern didn't open it."))?;
        let code = cleaned_code(&asked.user_code).ok_or_else(|| unusable("instabox sent no code to compare."))?;
        Ok(Box::new(Claim {
            http: http.without_key(token),
            page,
            code,
            interval: Duration::from_secs(asked.interval.unwrap_or(INTERVAL).clamp(*INTERVALS.start(), *INTERVALS.end())),
            lasts: Duration::from_secs(asked.expires_in.unwrap_or(DAY).min(DAY)),
        }))
    }
}

#[async_trait]
impl BrowserRequest for Claim {
    fn page(&self) -> &str {
        &self.page
    }

    fn code(&self) -> &str {
        &self.code
    }

    fn interval(&self) -> Duration {
        self.interval
    }

    fn lasts(&self) -> Duration {
        self.lasts
    }

    async fn answer(&self) -> ServiceResult<BrowserAnswer> {
        let call = Call::post("/v1/auth/agent/token", json!({ "claimToken": self.http.key().expose() })).timeout(TIMEOUT);
        let answer = match self.http.send(call).await {
            Ok(answer) => answer,
            Err(failure) => {
                return match failure.code.as_str() {
                    "authorization_pending" => Ok(BrowserAnswer::Pending),
                    "slow_down" => Ok(BrowserAnswer::SlowDown),
                    "access_denied" => Ok(BrowserAnswer::Denied),
                    // It forgot the request, which comes to the same.
                    "expired_token" | "invalid_grant" | "not_found" => Ok(BrowserAnswer::Expired),
                    _ => Err(failure.into()),
                };
            }
        };
        // Asked again, the service gives the same key for ten minutes.
        let key = answer["key"].as_str().and_then(secret).ok_or_else(|| unreadable("a key"))?;
        // Without a list the account check finds out what the key can't do.
        let scopes = answer["apiKey"]["scopes"].as_array().map(|all| all.iter().filter_map(Value::as_str).collect::<Vec<_>>());
        Ok(BrowserAnswer::Approved { key: SecretText(key.into()), missing: scopes.map(|scopes| missing(&scopes)).unwrap_or_default() })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_instaboxs_own_pages_are_opened() {
        for page in ["https://dashboard.instabox.sh/claim?code=KFXR-7Q2M", "https://instabox.sh/claim"] {
            assert_eq!(checked_page(page).as_deref(), Some(page));
        }
        for page in [
            "http://dashboard.instabox.sh/claim",
            "https://instabox.sh.example.com/claim",
            "https://evilinstabox.sh/claim",
            "https://instabox.sh@example.com/claim",
            "https://someone@instabox.sh/claim",
            "https://instabox.sh:8443/claim",
            "javascript:alert(1)//instabox.sh",
            "file:///etc/passwd",
            "",
        ] {
            assert_eq!(checked_page(page), None, "{page}");
        }
        assert_eq!(checked_page(&format!("https://instabox.sh/{}", "a".repeat(LONGEST_PAGE))), None);
    }

    #[test]
    fn a_code_is_bounded_and_plain() {
        assert_eq!(cleaned_code(" KFXR-7Q2M\n").as_deref(), Some("KFXR-7Q2M"));
        assert_eq!(cleaned_code("\u{202e}KF<b>").as_deref(), Some("KFb"));
        assert_eq!(cleaned_code(&"A".repeat(500)).unwrap().len(), LONGEST_CODE);
        assert_eq!(cleaned_code("-\u{1b}[-"), None);
    }

    #[test]
    fn a_right_that_includes_another_is_enough() {
        assert_eq!(missing(&["machines:write", "machines:delete"]), Vec::<&str>::new());
        assert_eq!(missing(&["workspace:admin"]), Vec::<&str>::new());
        assert_eq!(missing(&["machines:read", "machines:write"]), ["delete machines"]);
        assert_eq!(missing(&["images:read"]).len(), 3);
    }
}
