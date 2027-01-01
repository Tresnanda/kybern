//! Whether a provider accepts an API key, asked with the cheapest call each one has. No answer is no opinion: a key is
//! only turned away when its provider says it is wrong.

use std::time::Duration;

use reqwest::StatusCode;

const LIMIT: Duration = Duration::from_secs(8);

enum Send {
    Bearer,
    Header(&'static str),
}

struct Check {
    url: &'static str,
    send: Send,
    /// Cursor trades the key for a short-lived token, which is thrown away here.
    post: bool,
}

/// `None`: the provider has no cheap call that needs a key.
fn check_for(variable: &str) -> Option<Check> {
    let get = |url| Check { url, send: Send::Bearer, post: false };
    Some(match variable {
        "ANTHROPIC_API_KEY" => Check { send: Send::Header("x-api-key"), ..get("https://api.anthropic.com/v1/models?limit=1") },
        "GEMINI_API_KEY" | "GOOGLE_API_KEY" => {
            Check { send: Send::Header("x-goog-api-key"), ..get("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1") }
        }
        "CURSOR_API_KEY" => Check { post: true, ..get("https://api2.cursor.sh/auth/exchange_user_api_key") },
        "OPENAI_API_KEY" => get("https://api.openai.com/v1/models"),
        "GROQ_API_KEY" => get("https://api.groq.com/openai/v1/models"),
        // The list of models is public there; this describes the key.
        "OPENROUTER_API_KEY" => get("https://openrouter.ai/api/v1/key"),
        "MISTRAL_API_KEY" => get("https://api.mistral.ai/v1/models"),
        "XAI_API_KEY" => get("https://api.x.ai/v1/models"),
        "CEREBRAS_API_KEY" => get("https://api.cerebras.ai/v1/models"),
        "TOGETHER_API_KEY" => get("https://api.together.xyz/v1/models"),
        "GH_TOKEN" => get("https://api.github.com/user"),
        "DEEPSEEK_API_KEY" => get("https://api.deepseek.com/models"),
        _ => return None,
    })
}

#[derive(Default)]
pub struct KeyChecks {
    /// Where the tests answer instead of the providers.
    #[cfg(test)]
    pub instead: std::sync::Mutex<Option<String>>,
}

impl KeyChecks {
    /// Whether the provider of `variable` says `key` is wrong.
    pub async fn refused(&self, variable: &str, key: &str) -> bool {
        let Some(check) = check_for(variable) else { return false };
        let url = self.address(check.url);
        // No redirects: a header other than `Authorization` would follow one to another host.
        let Ok(client) = reqwest::Client::builder().user_agent("kybern").timeout(LIMIT).redirect(reqwest::redirect::Policy::none()).build()
        else {
            return false;
        };
        let request = if check.post { client.post(url).json(&serde_json::json!({})) } else { client.get(url) };
        let request = match check.send {
            Send::Bearer => request.bearer_auth(key),
            Send::Header(name) => match reqwest::header::HeaderValue::from_str(key) {
                Ok(mut value) => {
                    value.set_sensitive(true);
                    request.header(name, value)
                }
                Err(_) => return true,
            },
        };
        let request = if variable == "ANTHROPIC_API_KEY" { request.header("anthropic-version", "2023-06-01") } else { request };
        let Ok(response) = request.send().await else { return false };
        match response.status() {
            StatusCode::UNAUTHORIZED => true,
            // Google answers a wrong key with 400 and this reason.
            StatusCode::BAD_REQUEST => response.text().await.is_ok_and(|text| text.contains("API_KEY_INVALID")),
            _ => false,
        }
    }

    /// Whose Google account `access_token` works for, by Google itself.
    pub async fn google_email(&self, access_token: &str) -> Option<String> {
        let url = self.address("https://www.googleapis.com/oauth2/v2/userinfo");
        let client = reqwest::Client::builder().user_agent("kybern").timeout(LIMIT).redirect(reqwest::redirect::Policy::none()).build();
        let answer = client.ok()?.get(url).bearer_auth(access_token).send().await.ok()?.error_for_status().ok()?;
        answer.json::<serde_json::Value>().await.ok()?["email"].as_str().map(str::to_string)
    }

    #[cfg(not(test))]
    fn address(&self, url: &str) -> String {
        url.to_string()
    }

    /// Tests never reach a provider: without an address of their own the call has nowhere to go.
    #[cfg(test)]
    fn address(&self, url: &str) -> String {
        let path = url.splitn(4, '/').nth(3).unwrap_or_default();
        format!("{}/{path}", super::lock(&self.instead).as_deref().unwrap_or("http://127.0.0.1:1"))
    }
}
