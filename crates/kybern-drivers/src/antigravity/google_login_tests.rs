//! `agy` is a script here, with what the real 1.6.7 says. Every login is made up.

use super::*;

fn login(refresh: &str) -> GoogleLogin {
    let text = json!({
        "token": { "access_token": format!("ya29.{refresh}"), "token_type": "Bearer", "refresh_token": refresh, "expiry": "2099-01-01T00:00:00Z" },
        "auth_method": "consumer", "unified": true, "id_token_email": "person@example.com", "tier_display_name": "Google AI Pro",
    });
    GoogleLogin::parse(&text.to_string()).unwrap()
}

#[test]
fn only_a_login_that_renews_itself_is_one_and_it_is_never_shown() {
    for not in ["", "{}", "null", r#"{"token":{"access_token":"ya29.x"}}"#, r#"{"token":{"refresh_token":"a b"}}"#] {
        assert!(GoogleLogin::parse(not).is_none(), "{not}");
    }
    let made = login("1//SENTINEL");
    assert_eq!(made.email().as_deref(), Some("person@example.com"));
    assert_eq!(made.secrets(), ["1//SENTINEL", "ya29.1//SENTINEL"]);
    assert!(!format!("{made:?} {}", made.mark()).contains("SENTINEL"));
}

#[test]
fn a_renewed_login_keeps_everything_but_its_token() {
    let (ours, mut theirs) = (login("1//one"), login("1//two").value());
    theirs["id_token_email"] = "someone.else@example.com".into();
    theirs["region"] = "elsewhere".into();
    let new = ours.renewed_as(&GoogleLogin::parse(&theirs.to_string()).unwrap()).unwrap();
    assert_eq!((new.email(), new.value()["region"].is_null()), (ours.email(), true));
    assert_eq!(new.secrets(), ["1//two", "ya29.1//two"]);
    assert_ne!(new.mark(), ours.mark());

    // Only the access token was renewed: it is the same sign-in.
    let mut hour_later = ours.value();
    hour_later["token"]["access_token"] = "ya29.later".into();
    assert_eq!(GoogleLogin::parse(&hour_later.to_string()).unwrap().mark(), ours.mark());
}

#[test]
fn it_lies_where_agy_looks_for_this_user_alone_and_goes_without_a_trace() {
    let home = tempfile::tempdir().unwrap();
    assert!(read_from(home.path()).is_none());
    remove_from(home.path()).unwrap();
    put_into(home.path(), &login("1//one")).unwrap();
    put_into(home.path(), &login("1//two")).unwrap();
    let folder = folder(home.path());
    let names = || {
        let mut names: Vec<String> =
            std::fs::read_dir(&folder).unwrap().map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned()).collect();
        names.sort();
        names
    };
    assert_eq!(names(), [UNIFIED_FILE, UNIFIED_MARK]);
    assert_eq!(read_from(home.path()), Some(login("1//two")));
    #[cfg(unix)]
    for name in names() {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(folder.join(&name)).unwrap().permissions().mode() & 0o777, 0o600, "{name}");
    }
    std::fs::write(folder.join("settings.json"), "{}").unwrap();
    std::fs::write(folder.join("antigravity-oauth-token-unified.123.tmp"), "half").unwrap();
    remove_from(home.path()).unwrap();
    assert_eq!(names(), ["settings.json"]);

    // One of `agy acp --login` keeps that command's name.
    let mut older = login("1//one").value();
    older.as_object_mut().unwrap().remove("unified");
    put_into(home.path(), &GoogleLogin::parse(&older.to_string()).unwrap()).unwrap();
    assert_eq!(names(), [FILE, "settings.json"]);
}

#[test]
fn only_a_whole_page_of_google_is_handed_to_a_browser() {
    let page = |out: &str| Said { out: out.into(), err: String::new() }.page();
    assert_eq!(page("sign in:\n\n  https://accounts.google.com/o/oauth2/auth?sta"), None);
    assert_eq!(page("\n  https://accounts.google.com/o?state=a\n\nPaste").as_deref(), Some("https://accounts.google.com/o?state=a"));
    assert_eq!(page("\n  https://accounts.google.com.example.com/o\n"), None);
    assert_eq!(page("\n  https://example.com/accounts.google.com\n"), None);
}

#[cfg(unix)]
mod with_a_stand_in {
    use super::*;
    use kybern_protocol::process::write_executable;

    /// `$FAKE/run` counts the attempts. Codes: `good`, `many` (several plans), `none` (no plan), `offline`, `stuck`.
    const AGY: &str = r##"#!/bin/sh
dir="$HOME/.gemini/antigravity-cli"
save() {
  mkdir -p "$dir"
  printf '{"token":{"access_token":"ya29.MADE-UP","token_type":"Bearer","refresh_token":"%s","expiry":"2099-01-01T00:00:00Z"},"auth_method":"consumer","unified":true,"id_token_email":"person@example.com","tier_display_name":"%s"}' "$1" "$2" > "$dir/antigravity-oauth-token-unified"
  : > "$dir/antigravity-oauth-token-unified-session"
}
if [ "$1" = models ]; then
  grep -q '"expiry":"2020' "$dir/antigravity-oauth-token-unified" || exit 3
  grep -q REVOKED "$dir/antigravity-oauth-token-unified" && exit 1
  sed -i.bak 's/"access_token":"[^"]*"/"access_token":"ya29.RENEWED"/' "$dir/antigravity-oauth-token-unified"
  exit 0
fi
[ "$1 $2" = "login --no-browser" ] || exit 9
echo run >> "$FAKE/runs"
env | sort > "$FAKE/env"
printf 'Open this URL in a browser to sign in with Google:\n\n  https://accounts.google.com/o/oauth2/auth?state=MADE-UP-STATE-%s\n\nPaste the authorization code (or full callback URL) and press enter:\n' "$(wc -l < "$FAKE/runs" | tr -d ' ')"
read -r code || { echo "Error: login cancelled: no authorization code was entered" >&2; exit 1; }
case "$code" in
  good|many|https://antigravity.google/oauth-callback*good*) ;;
  none) echo "Error: no plan found for this account; launch 'agy' for other billing options" >&2; exit 1 ;;
  offline) echo 'Error: token exchange failed: Post "https://oauth2.googleapis.com/token": dial tcp: lookup oauth2.googleapis.com: no such host' >&2; exit 1 ;;
  stuck) sleep 600 ;;
  *) echo 'Error: token exchange failed: oauth2: "invalid_grant" "Bad Request"' >&2; exit 1 ;;
esac
printf '\nSelect a plan for person@example.com:\n  1. Google AI Pro\n'
if [ "$code" = many ]; then printf '  2. Gemini Enterprise Standard\nEnter plan number (1-2, or q to cancel): '; else printf 'Enter plan number (1-1, or q to cancel): '; fi
read -r plan || exit 1
[ "$plan" = 1 ] && save '1//MADE-UP-REFRESH' 'Google AI Pro' || save '1//MADE-UP-REFRESH' 'Gemini Enterprise Standard'
echo "Signed in as person@example.com."
"##;

    struct Stage {
        root: tempfile::TempDir,
    }

    impl Stage {
        fn new() -> Self {
            let root = tempfile::tempdir().unwrap();
            std::fs::create_dir_all(root.path().join("flow")).unwrap();
            write_executable(&root.path().join("agy"), AGY).unwrap();
            Self { root }
        }

        fn env(&self) -> BTreeMap<String, String> {
            let own = [("FAKE", self.root.path().to_str().unwrap()), ("GEMINI_API_KEY", "a-key"), ("AGY_LLM_GATEWAY_URL", "https://x")];
            own.into_iter().map(|(key, value)| (key.to_string(), value.to_string())).collect()
        }

        fn read(&self, name: &str) -> String {
            std::fs::read_to_string(self.root.path().join(name)).unwrap_or_default()
        }

        fn left(&self) -> usize {
            std::fs::read_dir(self.root.path().join("flow")).unwrap().count()
        }

        /// Sign in, pasting each of `codes` when a page is there and choosing `plan` when asked. What was shown comes too.
        async fn sign_in(&self, codes: &[&str], plan: usize, limit: Duration) -> (Result<GoogleLogin, GoogleLoginError>, Vec<Progress>) {
            let (paste, pasted) = mpsc::channel(1);
            let (choose, chosen) = mpsc::channel(1);
            let (mut codes, mut seen, mut pages) = (codes.iter(), Vec::new(), std::collections::HashSet::new());
            let cancel = CancellationToken::new();
            let options =
                Options { binary: self.root.path().join("agy"), folder: self.root.path().join("flow"), env: self.env(), time_limit: limit };
            let stop = cancel.clone();
            let ended = run(options, pasted, chosen, cancel, |progress| {
                if progress.phase == Phase::Waiting && pages.insert(progress.page.clone()) {
                    match codes.next() {
                        Some(code) => paste.try_send(PastedCode::new(code).unwrap()).unwrap(),
                        None => stop.cancel(),
                    }
                }
                if progress.phase == Phase::Choosing {
                    choose.try_send(plan).unwrap();
                }
                seen.push(progress);
            })
            .await;
            (ended, seen)
        }
    }

    const LONG: Duration = Duration::from_secs(60);

    #[tokio::test]
    async fn one_plan_is_taken_and_the_login_comes_back_from_a_home_of_its_own() {
        let stage = Stage::new();
        for code in ["good", "https://antigravity.google/oauth-callback?state=s&code=good&scope=x"] {
            let (ended, seen) = stage.sign_in(&[code], 0, LONG).await;
            let made = ended.unwrap();
            assert_eq!((made.email().as_deref(), made.access_token().as_deref()), (Some("person@example.com"), Some("ya29.MADE-UP")));
            assert_eq!(seen.iter().map(|progress| progress.phase).collect::<Vec<_>>(), [Phase::Starting, Phase::Waiting, Phase::Checking]);
            assert!(!format!("{seen:?}{made:?}").contains("MADE-UP"));
            assert_eq!(stage.left(), 0, "nothing of it stays");
        }
        let env = stage.read("env");
        let flow = stage.root.path().join("flow").display().to_string();
        assert!(env.contains(&format!("HOME={flow}/home-0\n")) && env.contains("AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1\n"), "{env}");
        assert!(!env.contains("GEMINI_API_KEY") && !env.contains("AGY_LLM_GATEWAY"), "no other way to sign in: {env}");
    }

    #[tokio::test]
    async fn the_person_chooses_one_of_several_plans() {
        let stage = Stage::new();
        let (ended, seen) = stage.sign_in(&["many"], 1, LONG).await;
        assert!(ended.unwrap().expose().contains("Gemini Enterprise Standard"));
        let choosing = seen.iter().find(|progress| progress.phase == Phase::Choosing).unwrap();
        assert_eq!(choosing.plans, ["Google AI Pro", "Gemini Enterprise Standard"]);
    }

    #[tokio::test]
    async fn a_refused_code_gives_a_new_page() {
        let stage = Stage::new();
        let (ended, seen) = stage.sign_in(&["wrong", "good"], 0, LONG).await;
        ended.unwrap();
        let waiting: Vec<_> = seen.iter().filter(|progress| progress.phase == Phase::Waiting).collect();
        assert_eq!(waiting.iter().map(|progress| progress.code_rejected).collect::<Vec<_>>(), [false, true]);
        assert_ne!(waiting[0].page, waiting[1].page);
        // Until the new page is there it is still being checked.
        assert_eq!(seen.iter().filter(|progress| progress.phase == Phase::Starting).count(), 1);
    }

    #[tokio::test]
    async fn what_went_wrong_is_told_apart_and_nothing_stays() {
        let stage = Stage::new();
        assert!(matches!(stage.sign_in(&["none"], 0, LONG).await.0, Err(GoogleLoginError::NoPlan(_))));
        assert!(matches!(stage.sign_in(&["offline"], 0, LONG).await.0, Err(GoogleLoginError::Unreachable(_))));
        assert_eq!(stage.sign_in(&[], 0, LONG).await.0, Err(GoogleLoginError::Canceled));
        assert_eq!(stage.sign_in(&["stuck"], 0, Duration::from_millis(1500)).await.0, Err(GoogleLoginError::TimedOut));
        assert_eq!(stage.left(), 0);
    }

    #[tokio::test]
    async fn a_login_is_renewed_in_a_home_of_its_own_or_not_at_all() {
        let stage = Stage::new();
        let (home, agy) = (stage.root.path().join("flow/home"), stage.root.path().join("agy"));
        let new = renewed(&agy, &stage.env(), &home, &login("1//one")).await.unwrap();
        assert_eq!((new.access_token().as_deref(), new.mark()), (Some("ya29.RENEWED"), login("1//one").mark()));
        assert!(read_from(&home).is_none());
        assert!(renewed(&agy, &stage.env(), &home, &login("1//REVOKED")).await.is_none());
    }
}
