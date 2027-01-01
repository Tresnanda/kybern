//! CuaDriver in a sandbox: on Linux, on the screen that the agents there share.
//!
//! It takes the same calls as on a Mac. What differs is here: how it starts ([`display::start_driver`], in an instabox through
//! instabox's wrapper, which starts the desktop and refuses to act while a person has control there), how a page or an app is
//! opened, and that Linux sends its elements only when it is asked for them.

use std::path::Path;
use std::time::Instant;

use super::*;
use crate::screen::display;

/// How long a program that was opened may take to show a window.
const OPENS: Duration = Duration::from_secs(8);
/// A browser that runs shows a page within this. One that it shows already opens in another tab of the same name, and then there is no
/// change to wait for.
const OPENS_IN_A_TAB: Duration = Duration::from_secs(3);
/// Opens a page on the screen. What `xdg-open` finds isn't always a browser.
const BROWSERS: [&str; 4] = ["chromium", "google-chrome", "chromium-browser", "firefox"];

pub(super) async fn start() -> Result<DriverClient> {
    DriverClient::over(display::start_driver().await?, false).await
}

/// Ask for every element with its name. Left alone, Linux sends text, and stops at 250.
pub(super) fn read_all(request: &mut Value) {
    request["tree_format"] = json!("elements");
    request["max_elements"] = json!(1500);
    request["timeout_ms"] = json!(4000);
    // On Linux a look without a picture makes CuaDriver forget the session's last one, and with it where `click_at` points. Kybern
    // looks like this between steps. Elements are the same in every session.
    if request["include_screenshot"] == json!(false)
        && let Some(session) = request["session"].as_str()
    {
        request["session"] = json!(format!("{session}-look"));
    }
}

/// What a step came to, as the tools take it.
pub(super) fn outcome(result: &CallResult, outcome: Outcome) -> Outcome {
    // A page that draws a list again after a click leaves the old button behind, which then says that it is disabled. Where the
    // button really is, the second look finds the same.
    let disabled = result.structured.get("code").and_then(Value::as_str) == Some("element_disabled");
    // Every action here uses the real pointer and keyboard, so there is no need to say it each time.
    Outcome { physical: false, stale: outcome.stale || disabled, ..outcome }
}

fn is_page(what: &str) -> bool {
    ["http://", "https://", "file://"].iter().any(|scheme| what.starts_with(scheme))
}

/// A page goes to a browser, and a name or a command to CuaDriver.
fn opens(what: &str, on_path: impl Fn(&str) -> bool) -> Value {
    if is_page(what) {
        return match BROWSERS.iter().find(|name| on_path(name)) {
            Some(browser @ &"firefox") => json!({ "name": browser, "additional_arguments": [what] }),
            Some(browser) => json!({ "name": browser, "additional_arguments": ["--no-first-run", "--no-default-browser-check", what] }),
            None => json!({ "urls": [what] }),
        };
    }
    // A command with its arguments, or the name of an app, which may have spaces too.
    match what.split_once(' ').filter(|(program, _)| on_path(program)) {
        Some(_) => json!({ "launch_path": what }),
        None => json!({ "name": what }),
    }
}

fn on_path(program: &str) -> bool {
    !program.is_empty()
        && std::env::var_os("PATH")
            .is_some_and(|path| std::env::split_paths(&path).any(|folder| Path::new(&folder).join(program).is_file()))
}

impl CuaDriverBackend {
    /// The CuaDriver of the sandbox this daemon is in.
    pub(crate) fn in_sandbox(settings: SettingsStore) -> Self {
        Self::over(settings, true)
    }

    /// Open a page or an app, and say which windows that gave, or which there are when it gave none.
    ///
    /// CuaDriver waits for eight seconds for a program that handed its page to a browser that runs already, so the windows are
    /// watched at the same time.
    pub(super) async fn open_in_sandbox(&self, client: &DriverClient, what: &str) -> Result<Launched> {
        let before = self.windows_of(client, None).await?;
        let in_a_tab =
            is_page(what) && before.iter().any(|window| ["chrom", "firefox"].iter().any(|name| window.app.to_lowercase().contains(name)));
        let limit = if in_a_tab { OPENS_IN_A_TAB } else { OPENS };
        let began = Instant::now();
        let launch = client.call("launch_app", opens(what, on_path));
        tokio::pin!(launch);
        let mut failed = None;
        let mut launching = true;
        let windows = loop {
            tokio::select! {
                done = &mut launch, if launching => {
                    launching = false;
                    failed = done.map_or_else(|error| Some(error.to_string()), |done| done.is_error.then(|| done.error_message()));
                }
                _ = tokio::time::sleep(Duration::from_millis(300)) => {}
            }
            let is_new =
                |window: &&WindowInfo| !before.iter().any(|known| known.window_id == window.window_id && known.title == window.title);
            let found = self.windows_of(client, None).await?.iter().any(|window| is_new(&window));
            let over = began.elapsed() >= limit || (!launching && failed.is_some());
            if found || over {
                // A page's title comes a moment after its window.
                tokio::time::sleep(Duration::from_millis(if found { 700 } else { 0 })).await;
                let (new, known): (Vec<_>, Vec<_>) = self.windows_of(client, None).await?.into_iter().partition(|window| is_new(&window));
                // A browser that runs already shows the page in a new tab, which may look as the window did before.
                break if new.is_empty() && failed.is_none() { known } else { new };
            }
        };
        if let Some(why) = failed.filter(|_| windows.is_empty()) {
            bail!("{why}");
        }
        Ok(Launched { name: what.to_owned(), app_id: None, pid: None, windows })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_look_without_a_picture_keeps_the_one_that_positions_come_from() {
        let session = |picture: bool| {
            let mut request = json!({ "include_screenshot": picture, "session": "kybern-1" });
            read_all(&mut request);
            request["session"].clone()
        };
        assert_eq!((session(true), session(false)), (json!("kybern-1"), json!("kybern-1-look")));
    }

    #[test]
    fn a_button_that_was_drawn_again_is_looked_up_again() {
        let refused = CallResult::from_value(&json!({
            "isError": true,
            "content": [{ "type": "text", "text": "refusing click" }],
            "structuredContent": { "code": "element_disabled", "route": "global_input" },
        }));
        let outcome = outcome(&refused, outcome_of(&refused));
        assert!(outcome.stale && !outcome.physical && outcome.effect == Effect::Refused);
    }

    #[test]
    fn a_page_goes_to_a_browser_and_the_rest_by_its_name() {
        let has = |programs: &'static [&'static str]| move |program: &str| programs.contains(&program);
        let page = "http://localhost:3000/";
        assert_eq!(opens(page, has(&["firefox", "chromium"]))["name"], "chromium");
        assert_eq!(opens(page, has(&["firefox"])), json!({ "name": "firefox", "additional_arguments": [page] }));
        assert_eq!(opens(page, has(&[])), json!({ "urls": [page] }));
        assert_eq!(opens("xterm -e top", has(&["xterm"])), json!({ "launch_path": "xterm -e top" }));
        assert_eq!(opens("Text Editor", has(&["xterm"])), json!({ "name": "Text Editor" }));
    }
}
