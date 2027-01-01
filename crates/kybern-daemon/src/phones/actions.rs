//! What the menu over a phone changes: how it looks, where it is, and what the app in front may do. Each is a command of Xcode's or
//! Android's own tools, with no text of a client in it but the name of an app, which is checked first.

use std::time::Duration;

use anyhow::{Context as _, Result, bail, ensure};
use kybern_protocol::process::NoWindow as _;
use serde::{Deserialize, Serialize};
use tokio::io::AsyncWriteExt as _;

use super::install::Tools;
use super::sdk::{At, Sdk};
use super::wire::Turned;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum TextSize {
    Small,
    Default,
    Large,
    #[serde(rename = "Extra large")]
    ExtraLarge,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Permission {
    Camera,
    Microphone,
    Photos,
    Location,
    Contacts,
    Notifications,
}

const PERMISSIONS: [Permission; 6] =
    [Permission::Camera, Permission::Microphone, Permission::Photos, Permission::Location, Permission::Contacts, Permission::Notifications];

/// The app in front.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct App {
    pub id: String,
    pub name: String,
    pub may: Vec<Permission>,
}

/// How a phone is set now. What it doesn't say isn't there.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Settings {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dark: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<TextSize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub contrast: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stillness: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app: Option<App>,
}

/// One change.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Change {
    Dark(bool),
    Text(TextSize),
    Contrast(bool),
    Stillness(bool),
    /// Latitude and longitude.
    Place(f64, f64),
    May {
        app: String,
        what: Permission,
        on: bool,
    },
    /// A test notification for this app.
    Notify {
        app: String,
    },
}

const SIZES: [(TextSize, &str, f32); 4] = [
    (TextSize::Small, "small", 0.85),
    (TextSize::Default, "large", 1.0),
    (TextSize::Large, "extra-extra-large", 1.15),
    (TextSize::ExtraLarge, "accessibility-large", 1.3),
];

fn is_app(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 200
        && !id.starts_with('-')
        && id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

pub async fn read(sdk: &Sdk, tools: &Tools, at: &At, in_front: Option<(String, String)>) -> Settings {
    match at {
        At::Simulator(udid) => read_iphone(sdk, tools, udid, in_front).await,
        At::Android(serial) => read_android(sdk, serial).await,
        At::Avd(_) => Settings::default(),
    }
}

pub async fn change(sdk: &Sdk, tools: &Tools, at: &At, change: &Change) -> Result<()> {
    if let Change::May { app, .. } | Change::Notify { app } = change {
        ensure!(is_app(app), "that isn't an app");
    }
    if let Change::Place(latitude, longitude) = change {
        ensure!(latitude.abs() <= 90.0 && longitude.abs() <= 180.0, "that isn't a place");
    }
    match at {
        At::Simulator(udid) => change_iphone(sdk, tools, udid, change).await,
        At::Android(serial) => change_android(sdk, serial, change).await,
        At::Avd(_) => bail!("the phone is off"),
    }
}

// ---- Android ----

async fn read_android(sdk: &Sdk, serial: &str) -> Settings {
    const ASK: &str = "cmd uimode night; echo; settings get system font_scale; settings get global animator_duration_scale; \
                       settings get secure high_text_contrast_enabled; dumpsys window | grep -E 'mCurrentFocus|mFocusedApp'";
    let Ok(said) = sdk.adb(serial, &["shell", ASK]).await else { return Settings::default() };
    let mut settings = android_settings(&said);
    if let Some(app) = &mut settings.app
        && let Ok(package) = sdk.adb(serial, &["shell", "dumpsys", "package", &app.id]).await
    {
        app.may = PERMISSIONS.into_iter().filter(|one| android_names(*one).iter().any(|name| is_granted(&package, name))).collect();
    }
    settings
}

fn is_granted(package: &str, permission: &str) -> bool {
    package.lines().any(|line| line.trim().strip_prefix(permission).is_some_and(|rest| rest.starts_with(": granted=true")))
}

fn android_settings(said: &str) -> Settings {
    let night = said.lines().find(|line| line.starts_with("Night mode"));
    let mut rest = said.split_once("\n\n").map_or("", |(_, rest)| rest).lines().map(str::trim);
    let scale = rest.next().and_then(|value| value.parse::<f32>().ok()).unwrap_or(1.0);
    let animations = rest.next().and_then(|value| value.parse::<f32>().ok());
    let contrast = rest.next() == Some("1");
    let app = rest.find_map(|line| {
        // `mCurrentFocus=Window{d0e1 u0 com.android.settings/com.android.settings.Settings}`
        let (id, _) = line.split_once('/')?;
        let id = id.rsplit(' ').next()?;
        is_app(id).then(|| App { id: id.into(), name: short_name(id), may: Vec::new() })
    });
    let near = |one: &(TextSize, &str, f32)| ((one.2 - scale).abs() * 1000.0) as i32;
    Settings {
        dark: night.map(|line| line.contains("yes")),
        text: SIZES.iter().min_by_key(|one| near(one)).map(|one| one.0),
        contrast: Some(contrast),
        stillness: Some(animations == Some(0.0)),
        app,
    }
}

/// An app's name from its id, for Android keeps the real one where only the phone reads it: `com.acme.shop_app` is "Shop app".
fn short_name(id: &str) -> String {
    const SAYS_NOTHING: [&str; 7] = ["android", "app", "debug", "dev", "mobile", "release", "main"];
    let word = id.split('.').rev().find(|word| !SAYS_NOTHING.contains(word)).unwrap_or(id).replace(['_', '-'], " ");
    let mut letters = word.chars();
    letters.next().map(|first| first.to_uppercase().chain(letters).collect()).unwrap_or(word)
}

fn android_names(permission: Permission) -> &'static [&'static str] {
    match permission {
        Permission::Camera => &["android.permission.CAMERA"],
        Permission::Microphone => &["android.permission.RECORD_AUDIO"],
        Permission::Photos => &["android.permission.READ_MEDIA_IMAGES", "android.permission.READ_EXTERNAL_STORAGE"],
        Permission::Location => &["android.permission.ACCESS_FINE_LOCATION", "android.permission.ACCESS_COARSE_LOCATION"],
        Permission::Contacts => &["android.permission.READ_CONTACTS", "android.permission.WRITE_CONTACTS"],
        Permission::Notifications => &["android.permission.POST_NOTIFICATIONS"],
    }
}

async fn change_android(sdk: &Sdk, serial: &str, change: &Change) -> Result<()> {
    let shell = |command: String| async move { sdk.adb(serial, &["shell", &command]).await.map(drop) };
    let on = |on: bool| if on { "1" } else { "0" };
    match change {
        Change::Dark(dark) => shell(format!("cmd uimode night {}", if *dark { "yes" } else { "no" })).await,
        Change::Text(size) => {
            let scale = SIZES.iter().find(|one| one.0 == *size).map_or(1.0, |one| one.2);
            shell(format!("settings put system font_scale {scale}")).await
        }
        Change::Contrast(contrast) => shell(format!("settings put secure high_text_contrast_enabled {}", on(*contrast))).await,
        Change::Stillness(still) => {
            let names = ["animator_duration_scale", "transition_animation_scale", "window_animation_scale"];
            shell(names.map(|name| format!("settings put global {name} {}", on(!still))).join("; ")).await
        }
        Change::Place(latitude, longitude) => {
            sdk.adb(serial, &["emu", "geo", "fix", &longitude.to_string(), &latitude.to_string()]).await.map(drop)
        }
        Change::May { app, what, on } => {
            let verb = if *on { "grant" } else { "revoke" };
            let mut done = Err(anyhow::anyhow!("no such permission"));
            // Which of the names an app uses depends on its Android.
            for name in android_names(*what) {
                let one = sdk.adb(serial, &["shell", "pm", verb, app, name]).await.map(drop);
                done = done.or(one);
            }
            done
        }
        Change::Notify { .. } => bail!("Android has no test notifications"),
    }
}

/// Lay it on its side, or put it upright again. Android doesn't stand on its head, and an emulator would show that it was turned so.
pub async fn rotate_android(sdk: &Sdk, serial: &str) -> Result<()> {
    let now = sdk.adb(serial, &["shell", "dumpsys", "window", "displays"]).await?;
    let turns = quarter(&now).unwrap_or(0);
    let next = usize::from(turns == 0);
    if serial.starts_with("emulator-") {
        // Its sensors turn it as a hand would, and an app that stays upright does.
        let gravity = ["0:9.81:0", "9.81:0:0"][next];
        sdk.adb(serial, &["shell", "settings put system accelerometer_rotation 1"]).await?;
        let turned = sdk.adb(serial, &["emu", "sensor", "set", "acceleration", gravity]).await?;
        if !turned.contains("KO") {
            return Ok(());
        }
    }
    sdk.adb(serial, &["shell", &format!("cmd window user-rotation lock {next} || (settings put system accelerometer_rotation 0; settings put system user_rotation {next})")])
        .await
        .map(drop)
}

fn quarter(displays: &str) -> Option<usize> {
    for name in ["mCurrentRotation=", "mRotation=", "rotation="] {
        let Some((_, rest)) = displays.split_once(name) else { continue };
        let word: String = rest.trim_start_matches("ROTATION_").chars().take_while(char::is_ascii_digit).collect();
        if let Ok(number) = word.parse::<usize>() {
            return Some(if number >= 90 { number / 90 } else { number } % 4);
        }
    }
    None
}

// ---- iPhone simulators ----

async fn read_iphone(sdk: &Sdk, tools: &Tools, udid: &str, in_front: Option<(String, String)>) -> Settings {
    let ui = |what: &'static str| async move { sdk.simctl(&["ui", udid, what]).await.ok().map(|said| said.trim().to_lowercase()) };
    let access = async {
        let helper = tools.simulator_settings();
        let said = sdk.simctl(&["spawn", udid, &helper.to_string_lossy(), "status"]).await.ok()?;
        serde_json::from_str::<serde_json::Value>(&said).ok()
    };
    let may = async {
        match &in_front {
            Some((app, _)) if is_app(app) => iphone_permissions(udid, app).await,
            _ => Vec::new(),
        }
    };
    let (dark, text, contrast, access, may) = tokio::join!(ui("appearance"), ui("content_size"), ui("increase_contrast"), access, may);
    Settings {
        dark: dark.map(|value| value == "dark"),
        text: text.map(|value| iphone_text(&value)),
        contrast: contrast.map(|value| value == "enabled"),
        stillness: access.as_ref().and_then(|access| access["reduce-motion"].as_str()).map(|value| value == "on"),
        app: in_front.map(|(id, name)| App { name: if name.is_empty() { short_name(&id) } else { name }, id, may }),
    }
}

fn iphone_text(size: &str) -> TextSize {
    if let Some(known) = SIZES.iter().find(|one| one.1 == size) {
        return known.0;
    }
    match size {
        size if size.starts_with("accessibility") => TextSize::ExtraLarge,
        "extra-small" | "medium" => TextSize::Small,
        size if size.contains("extra") => TextSize::Large,
        _ => TextSize::Default,
    }
}

/// The simulator keeps them in a database of the Mac. It doesn't say there what an app may know about the place, or about
/// notifications.
async fn iphone_permissions(udid: &str, app: &str) -> Vec<Permission> {
    let Some(home) = std::env::var_os("HOME") else { return Vec::new() };
    let data = std::path::PathBuf::from(home).join("Library/Developer/CoreSimulator/Devices").join(udid).join("data/Library/TCC/TCC.db");
    if !data.is_file() {
        return Vec::new();
    }
    let mut ask = tokio::process::Command::new("/usr/bin/sqlite3").no_window();
    ask.arg("-readonly").arg(data).arg(format!("select service from access where client = '{app}' and auth_value >= 2")).kill_on_drop(true);
    let Ok(Ok(said)) = tokio::time::timeout(Duration::from_secs(5), ask.output()).await else { return Vec::new() };
    let said = String::from_utf8_lossy(&said.stdout).into_owned();
    let has = |name: &str| said.lines().any(|line| line.trim().starts_with(name));
    PERMISSIONS
        .into_iter()
        .filter(|one| match one {
            Permission::Camera => has("kTCCServiceCamera"),
            Permission::Microphone => has("kTCCServiceMicrophone"),
            Permission::Photos => has("kTCCServicePhotos"),
            Permission::Contacts => has("kTCCServiceAddressBook"),
            Permission::Location | Permission::Notifications => false,
        })
        .collect()
}

async fn change_iphone(sdk: &Sdk, tools: &Tools, udid: &str, change: &Change) -> Result<()> {
    let on = |on: bool| if on { "enabled" } else { "disabled" };
    match change {
        Change::Dark(dark) => sdk.simctl(&["ui", udid, "appearance", if *dark { "dark" } else { "light" }]).await?,
        Change::Text(size) => {
            let name = SIZES.iter().find(|one| one.0 == *size).map_or("large", |one| one.1);
            sdk.simctl(&["ui", udid, "content_size", name]).await?
        }
        Change::Contrast(contrast) => sdk.simctl(&["ui", udid, "increase_contrast", on(*contrast)]).await?,
        Change::Stillness(still) => {
            let helper = tools.simulator_settings();
            let value = if *still { "on" } else { "off" };
            sdk.simctl(&["spawn", udid, &helper.to_string_lossy(), "set", "reduce-motion", value]).await?
        }
        Change::Place(latitude, longitude) => sdk.simctl(&["location", udid, "set", &format!("{latitude},{longitude}")]).await?,
        Change::May { app, what, on } => {
            let verb = if *on { "grant" } else { "revoke" };
            let service = match what {
                Permission::Camera => "camera",
                Permission::Microphone => "microphone",
                Permission::Photos => "photos",
                Permission::Location => "location",
                Permission::Contacts => "contacts",
                Permission::Notifications => {
                    // Xcode's tools can't, and serve-sim does it itself.
                    let cli = tools.serve_sim();
                    let args = [&cli.to_string_lossy(), "permissions", verb, "notifications", app, "-d", udid];
                    return sdk.run(&tools.node, &args, Duration::from_secs(30)).await.map(drop);
                }
            };
            sdk.simctl(&["privacy", udid, verb, service, app]).await?
        }
        Change::Notify { app } => return notify(sdk, udid, app).await,
    };
    Ok(())
}

async fn notify(sdk: &Sdk, udid: &str, app: &str) -> Result<()> {
    let xcrun = sdk.xcrun.as_ref().context("this machine has no Xcode")?;
    let mut command = sdk.command(xcrun);
    command.args(["simctl", "push", udid, app, "-"]).stdin(std::process::Stdio::piped()).stderr(std::process::Stdio::piped());
    let mut push = command.spawn()?;
    let body = serde_json::json!({ "aps": { "alert": { "title": "Test notification", "body": "Sent from Kybern." }, "sound": "default" } });
    push.stdin.take().context("no input")?.write_all(body.to_string().as_bytes()).await?;
    let done = tokio::time::timeout(Duration::from_secs(20), push.wait_with_output()).await.context("the simulator didn't answer")??;
    ensure!(done.status.success(), "{}", String::from_utf8_lossy(&done.stderr).trim());
    Ok(())
}

/// What an iPhone turns to when it is turned a quarter to the left.
pub fn next_turn(now: Turned) -> Turned {
    match now {
        Turned::Upright => Turned::Left,
        Turned::Left => Turned::Over,
        Turned::Over => Turned::Right,
        Turned::Right => Turned::Upright,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// As an emulator with Android 11 said it.
    const SAID: &str = "Night mode: yes\n\n1.15\n0\nnull\n  mCurrentFocus=Window{d86e9a0 u0 com.android.settings/com.android.settings.Settings}\n  mFocusedApp=ActivityRecord{1 u0 com.android.settings/.Settings t12}\n";

    #[test]
    fn a_phone_says_how_it_is_set() {
        let settings = android_settings(SAID);
        assert_eq!(
            (settings.dark, settings.text, settings.contrast, settings.stillness),
            (Some(true), Some(TextSize::Large), Some(false), Some(true))
        );
        assert_eq!(settings.app, Some(App { id: "com.android.settings".into(), name: "Settings".into(), may: vec![] }));
        let nothing = android_settings("Night mode: no\n\nnull\nnull\nnull\n  mCurrentFocus=null\n");
        assert_eq!((nothing.text, nothing.stillness, nothing.app), (Some(TextSize::Default), Some(false), None));
        assert!(is_granted("      android.permission.CAMERA: granted=true, flags=[ USER_SET]\n", "android.permission.CAMERA"));
        assert!(!is_granted("      android.permission.CAMERA: granted=false\n", "android.permission.CAMERA"));
    }

    #[test]
    fn the_name_of_an_app_is_no_command() {
        for (id, fine) in [("com.acme.shop-app_2", true), ("com.acme; rm -rf /", false), ("-x", false), ("a'b", false), ("", false)] {
            assert_eq!(is_app(id), fine, "{id}");
        }
        assert_eq!((short_name("com.acme.shop_app.debug"), short_name("host.exp.exponent")), ("Shop app".into(), "Exponent".into()));
    }

    #[test]
    fn a_change_is_read_from_what_a_client_sends() {
        for (sent, change) in [
            (r#"{"dark":true}"#, Change::Dark(true)),
            (r#"{"text":"Extra large"}"#, Change::Text(TextSize::ExtraLarge)),
            (r#"{"place":[59.3,18.1]}"#, Change::Place(59.3, 18.1)),
            (r#"{"may":{"app":"a.b","what":"Camera","on":false}}"#, Change::May { app: "a.b".into(), what: Permission::Camera, on: false }),
        ] {
            assert_eq!(serde_json::from_str::<Change>(sent).unwrap(), change);
        }
    }

    #[test]
    fn how_far_it_is_turned_is_read_from_every_android() {
        assert_eq!(quarter("  mDisplayRotation\n    mCurrentRotation=ROTATION_90 x"), Some(1));
        assert_eq!(quarter("    mRotation=3 mAltOrientation=false"), Some(3));
        assert_eq!(quarter("nothing"), None);
    }
}
