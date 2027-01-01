//! Which phones this machine has, and what it lacks for more. It asks Xcode's and Android's own tools and reads their files; none of
//! Kybern's helpers is needed for it, so phones are listed before anything is installed.

use std::collections::HashMap;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Context as _, Result, bail};
use kybern_protocol::process::NoWindow as _;
use kybern_protocol::{Phone, PhoneNeed, PhoneState, PhoneSystem, Problem, ProblemKind, phone_subjects};

/// A Mac stands in for itself elsewhere, in tests: a program that answers like `xcrun`.
const FAKE_XCRUN: &str = "KYBERN_PHONES_XCRUN";

/// Where the tools of this machine are.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Sdk {
    pub adb: Option<PathBuf>,
    pub emulator: Option<PathBuf>,
    android_home: Option<PathBuf>,
    pub xcrun: Option<PathBuf>,
    /// Xcode's own folder, where the system is set to another one that has no simulators.
    developer: Option<PathBuf>,
    /// A sandbox: its phone is Kybern's, whatever it says it is.
    in_box: bool,
}

/// How a phone is reached now.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum At {
    /// An iPhone simulator, by its UDID.
    Simulator(String),
    /// Android, by what adb calls it.
    Android(String),
    /// An emulator that is off, by its AVD.
    Avd(String),
}

#[derive(Debug, Clone)]
pub struct Seen {
    pub phone: Phone,
    pub at: At,
}

#[derive(Debug, Clone, Default)]
pub struct Found {
    pub phones: Vec<Seen>,
    pub needs: Vec<PhoneNeed>,
}

/// What a phone that adb knows said about itself, kept for as long as it stays connected.
#[derive(Debug, Clone)]
pub struct Android {
    avd: Option<String>,
    name: String,
    version: String,
    size: (u32, u32),
    real: bool,
    booted: bool,
}

/// By serial and the number of its connection, which another phone never gets.
pub type Androids = HashMap<String, Android>;

fn exe(name: &str) -> String {
    if cfg!(windows) { format!("{name}.exe") } else { name.to_owned() }
}

impl Sdk {
    pub async fn find(in_box: bool) -> Self {
        // A test pretends the phones it needs, whatever the computer it runs on has.
        if cfg!(test) {
            return Self { in_box, ..Self::default() };
        }
        let android_home = android_homes().into_iter().find(|home| home.join("platform-tools").join(exe("adb")).is_file());
        let in_home = |folder: &str, name: &str| {
            let at = android_home.as_ref()?.join(folder).join(exe(name));
            at.is_file().then_some(at)
        };
        let adb = in_home("platform-tools", "adb").or_else(|| which::which("adb").ok());
        let emulator = in_home("emulator", "emulator").or_else(|| which::which("emulator").ok());
        let mut sdk = Self { adb, emulator, android_home, xcrun: None, developer: None, in_box };
        // A sandbox that is a Mac is there for its simulators. Any other has one phone, whatever else is installed.
        if in_box && !cfg!(target_os = "macos") {
            return sdk;
        }
        if let Some(fake) = std::env::var_os(FAKE_XCRUN) {
            sdk.xcrun = Some(fake.into());
        } else if cfg!(target_os = "macos") {
            sdk.xcrun = Some("/usr/bin/xcrun".into());
            sdk.developer = developer_folder().await;
        }
        sdk
    }

    #[cfg(all(test, unix))]
    pub fn with_xcrun(xcrun: PathBuf) -> Self {
        Self { developer: xcrun.parent().map(Into::into), xcrun: Some(xcrun), ..Self::default() }
    }

    pub fn is_empty(&self) -> bool {
        self.adb.is_none() && self.xcrun.is_none()
    }

    /// One of the tools, or a helper that finds them by itself.
    pub fn command(&self, program: impl AsRef<std::ffi::OsStr>) -> tokio::process::Command {
        let mut command = tokio::process::Command::new(program).no_window();
        command.envs(self.env()).stdin(std::process::Stdio::null()).kill_on_drop(true);
        command
    }

    fn env(&self) -> Vec<(&'static str, OsString)> {
        let mut env = Vec::new();
        let tools = [&self.adb, &self.emulator].into_iter().flatten().filter_map(|tool| tool.parent().map(Path::to_path_buf));
        // An app that a Mac starts doesn't know where Homebrew puts ffmpeg.
        let more = if cfg!(target_os = "macos") { ["/opt/homebrew/bin", "/usr/local/bin"].as_slice() } else { &[] };
        let known = std::env::var_os("PATH").unwrap_or_default();
        let path = tools.chain(std::env::split_paths(&known)).chain(more.iter().map(PathBuf::from));
        if let Ok(path) = std::env::join_paths(path) {
            env.push(("PATH", path));
        }
        if let Some(home) = &self.android_home {
            env.push(("ANDROID_HOME", home.into()));
        }
        if let Some(developer) = &self.developer {
            env.push(("DEVELOPER_DIR", developer.into()));
        }
        env
    }

    /// Whether ffmpeg is here and makes H.264.
    pub async fn has_x264(&self) -> bool {
        let path = self.env().into_iter().find(|(name, _)| *name == "PATH").map(|(_, path)| path);
        let Ok(ffmpeg) = which::which_in("ffmpeg", path, std::env::temp_dir()) else { return false };
        let encoders = self.run(&ffmpeg, &["-hide_banner", "-encoders"], Duration::from_secs(10)).await;
        encoders.is_ok_and(|encoders| encoders.contains("libx264"))
    }

    /// What `adb` or another tool prints.
    pub async fn run(&self, program: &Path, args: &[&str], patience: Duration) -> Result<String> {
        let name = program.file_name().unwrap_or_default().to_string_lossy().into_owned();
        let mut command = self.command(program);
        let output = tokio::time::timeout(patience, command.args(args).output()).await;
        let output = output.with_context(|| format!("{name} {} didn't answer", args.join(" ")))?.with_context(|| format!("run {name}"))?;
        let text = String::from_utf8_lossy(&output.stdout).into_owned();
        if !output.status.success() {
            let why = String::from_utf8_lossy(&output.stderr);
            bail!("{name} {}: {}", args.join(" "), if why.trim().is_empty() { text.trim() } else { why.trim() });
        }
        Ok(text)
    }

    pub async fn adb(&self, serial: &str, args: &[&str]) -> Result<String> {
        let adb = self.adb.as_ref().context("this machine has no adb")?;
        self.run(adb, &[&["-s", serial], args].concat(), Duration::from_secs(20)).await
    }

    pub async fn simctl(&self, args: &[&str]) -> Result<String> {
        let xcrun = self.xcrun.as_ref().context("this machine has no Xcode")?;
        self.run(xcrun, &[&["simctl"], args].concat(), Duration::from_secs(30)).await
    }

    /// Look at everything once. `known` keeps what connected phones said about themselves.
    pub async fn look(&self, known: &mut Androids) -> Found {
        let (mut found, (androids, needs)) = tokio::join!(self.simulators(), self.androids(known));
        found.phones.extend(androids);
        found.needs.extend(needs);
        found
    }

    // ---- iPhone simulators ----

    async fn simulators(&self) -> Found {
        if self.xcrun.is_none() {
            return Found::default();
        }
        if self.developer.is_none() && std::env::var_os(FAKE_XCRUN).is_none() {
            return Found { needs: vec![PhoneNeed::Xcode], ..Default::default() };
        }
        match self.simctl(&["list", "-j", "devices", "runtimes"]).await {
            Ok(list) => simulators(&list),
            Err(error) => {
                // Without its license, or before its first start, Xcode's tools only say so.
                tracing::info!(target: "kybern::phones", error = %format!("{error:#}"), "Xcode doesn't list its simulators");
                Found { needs: vec![PhoneNeed::XcodeSetup], ..Default::default() }
            }
        }
    }

    // ---- Android ----

    async fn androids(&self, known: &mut Androids) -> (Vec<Seen>, Vec<PhoneNeed>) {
        let mut needs = Vec::new();
        let connected = match &self.adb {
            Some(adb) => match self.run(adb, &["devices", "-l"], Duration::from_secs(20)).await {
                Ok(list) => connected(&list),
                Err(error) => {
                    tracing::info!(target: "kybern::phones", error = %format!("{error:#}"), "adb doesn't list its phones");
                    Vec::new()
                }
            },
            None => Vec::new(),
        };
        known.retain(|key, _| connected.iter().any(|one| one.key == *key));
        let asks = connected.iter().filter(|one| one.state == "device" && known.get(&one.key).is_none_or(|android| !android.booted));
        let answers = futures::future::join_all(asks.map(|one| async move { (one.key.clone(), self.ask(&one.serial).await) })).await;
        for (key, answer) in answers {
            match answer {
                Ok(android) => drop(known.insert(key, android)),
                Err(error) => tracing::debug!(target: "kybern::phones", error = %format!("{error:#}"), "a phone said nothing yet"),
            }
        }
        let avds = if self.in_box { Vec::new() } else { avds() };
        let phones = androids(&connected, known, &avds);
        if !self.in_box {
            if self.adb.is_none() || self.emulator.is_none() {
                needs.push(PhoneNeed::Android);
            } else if avds.is_empty() {
                needs.push(PhoneNeed::Emulator);
            }
        }
        (phones, needs)
    }

    async fn ask(&self, serial: &str) -> Result<Android> {
        const ASK: &str = "for p in sys.boot_completed ro.product.manufacturer ro.product.model ro.build.version.release \
                           ro.boot.qemu.avd_name ro.kernel.qemu.avd_name ro.boot.qemu ro.kernel.qemu; do getprop $p; done; wm size";
        let said = self.adb(serial, &["shell", ASK]).await?;
        let mut android = android(&said, self.in_box || serial.starts_with("emulator-"));
        if android.avd.is_none() && !android.real && !self.in_box {
            // Older images don't know their own name, and the emulator does.
            let said = self.adb(serial, &["emu", "avd", "name"]).await.unwrap_or_default();
            android.avd = said.lines().next().map(str::trim).filter(|name| !name.is_empty() && *name != "OK").map(str::to_owned);
        }
        Ok(android)
    }
}

fn android_homes() -> Vec<PathBuf> {
    let named = ["ANDROID_HOME", "ANDROID_SDK_ROOT"].into_iter().filter_map(std::env::var_os).map(PathBuf::from);
    let usual = match std::env::consts::OS {
        "macos" => home().map(|home| home.join("Library/Android/sdk")),
        "windows" => std::env::var_os("LOCALAPPDATA").map(|local| PathBuf::from(local).join("Android").join("Sdk")),
        _ => home().map(|home| home.join("Android/Sdk")),
    };
    named.chain(usual).filter(|at| !at.as_os_str().is_empty()).collect()
}

fn home() -> Option<PathBuf> {
    std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from)
}

/// The Xcode that the system uses, else one that is installed.
async fn developer_folder() -> Option<PathBuf> {
    let has_simulators = |at: &Path| at.join("usr/bin/simctl").is_file();
    let mut ask = tokio::process::Command::new("/usr/bin/xcode-select").no_window();
    let chosen = tokio::time::timeout(Duration::from_secs(5), ask.arg("-p").kill_on_drop(true).output()).await.ok()?.ok();
    let chosen = chosen.map(|output| PathBuf::from(String::from_utf8_lossy(&output.stdout).trim()));
    if let Some(chosen) = chosen.filter(|at| has_simulators(at)) {
        return Some(chosen);
    }
    let mut installed: Vec<PathBuf> = std::fs::read_dir("/Applications")
        .ok()?
        .flatten()
        .map(|entry| entry.path())
        .filter(|at| at.file_name().is_some_and(|name| name.to_string_lossy().starts_with("Xcode")))
        .map(|at| at.join("Contents/Developer"))
        .filter(|at| has_simulators(at))
        .collect();
    installed.sort();
    installed.into_iter().next()
}

/// `simctl list -j devices runtimes`.
fn simulators(list: &str) -> Found {
    let list: serde_json::Value = serde_json::from_str(list).unwrap_or_default();
    let ios = |id: &str| id.split_once("SimRuntime.iOS-").map(|(_, version)| format!("iOS {}", version.replace('-', ".")));
    let runtimes = list["runtimes"].as_array().into_iter().flatten();
    let can_run =
        runtimes.filter(|one| one["isAvailable"] == true).any(|one| ios(one["identifier"].as_str().unwrap_or_default()).is_some());
    let mut phones = Vec::new();
    for (runtime, devices) in list["devices"].as_object().into_iter().flatten() {
        let Some(version) = ios(runtime) else { continue };
        for device in devices.as_array().into_iter().flatten().filter(|one| one["isAvailable"] == true) {
            let (Some(udid), Some(name)) = (device["udid"].as_str(), device["name"].as_str()) else { continue };
            let state = match device["state"].as_str() {
                Some("Booted") => PhoneState::On,
                Some("Booting") => PhoneState::Starting,
                _ => PhoneState::Off,
            };
            let (width, height) = match device["deviceTypeIdentifier"].as_str().unwrap_or(name) {
                kind if kind.contains("iPad") => (820, 1180),
                kind if kind.contains("SE") => (375, 667),
                _ => (402, 874),
            };
            let phone = Phone {
                id: format!("sim:{udid}"),
                name: name.to_owned(),
                system: PhoneSystem::Ios,
                version: version.clone(),
                state,
                fresh: device.get("lastBootedAt").is_none() && state == PhoneState::Off,
                real: false,
                width,
                height,
                sandbox: None,
                problem: None,
            };
            phones.push(Seen { phone, at: At::Simulator(udid.to_owned()) });
        }
    }
    // The newest system first, as Xcode lists the phones of each.
    let newest = |seen: &Seen| seen.phone.version[4..].split('.').map(|part| part.parse::<u32>().unwrap_or(0)).collect::<Vec<_>>();
    phones.sort_by_key(|seen| std::cmp::Reverse(newest(seen)));
    Found { phones, needs: if can_run { Vec::new() } else { vec![PhoneNeed::Ios] } }
}

/// A line of `adb devices -l`.
#[derive(Debug, PartialEq, Eq)]
struct Connected {
    serial: String,
    state: String,
    key: String,
}

fn connected(list: &str) -> Vec<Connected> {
    list.lines()
        .filter(|line| !line.starts_with("List of") && !line.starts_with('*'))
        .filter_map(|line| {
            let mut words = line.split_whitespace();
            let (serial, state) = (words.next()?, words.next()?);
            let number = words.find_map(|word| word.strip_prefix("transport_id:")).unwrap_or_default();
            Some(Connected { serial: serial.to_owned(), state: state.to_owned(), key: format!("{serial} {number}") })
        })
        .collect()
}

/// What [`Sdk::ask`] got.
fn android(said: &str, emulated: bool) -> Android {
    let mut lines = said.lines().map(str::trim);
    let mut next = || lines.next().unwrap_or_default().to_owned();
    let (booted, maker, model, release) = (next(), next(), next(), next());
    let (avd, older, qemu, older_qemu) = (next(), next(), next(), next());
    let size = said.lines().rev().find_map(|line| line.trim().split_once("size: ")).and_then(|(_, size)| {
        let (width, height) = size.trim().split_once('x')?;
        Some((width.parse().ok()?, height.parse().ok()?))
    });
    let avd = [avd, older].into_iter().find(|name| !name.is_empty());
    let name = if model.to_lowercase().starts_with(&maker.to_lowercase()) { model } else { format!("{maker} {model}") };
    Android {
        // What can't be told for sure counts as a phone that somebody holds.
        real: !emulated && avd.is_none() && qemu != "1" && older_qemu != "1",
        avd,
        name: if name.trim().is_empty() { "Android".into() } else { name.trim().to_owned() },
        version: format!("Android {release}"),
        size: size.unwrap_or((412, 892)),
        booted: booted == "1",
    }
}

/// An emulator that was set up here.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Avd {
    id: String,
    name: String,
    version: String,
    size: (u32, u32),
    fresh: bool,
}

fn avds() -> Vec<Avd> {
    let var = |name| std::env::var_os(name).map(PathBuf::from).filter(|at: &PathBuf| !at.as_os_str().is_empty());
    let folder = var("ANDROID_AVD_HOME")
        .or_else(|| var("ANDROID_USER_HOME").map(|at| at.join("avd")))
        .or_else(|| var("ANDROID_SDK_HOME").map(|at| at.join(".android").join("avd")))
        .or_else(|| home().map(|at| at.join(".android").join("avd")));
    let Some(files) = folder.and_then(|folder| std::fs::read_dir(folder).ok()) else { return Vec::new() };
    let mut avds: Vec<Avd> = files.flatten().filter_map(|file| avd(&file.path())).collect();
    avds.sort_by_key(|avd| avd.name.to_lowercase());
    avds
}

fn avd(ini: &Path) -> Option<Avd> {
    if ini.extension()? != "ini" {
        return None;
    }
    let id = ini.file_stem()?.to_str()?.to_owned();
    let pointer = properties(&std::fs::read_to_string(ini).ok()?);
    let folder = pointer.get("path").map(PathBuf::from).filter(|at| at.is_dir()).unwrap_or_else(|| ini.with_extension("avd"));
    let config = properties(&std::fs::read_to_string(folder.join("config.ini")).ok()?);
    let get = |name: &str| config.get(name).map(String::as_str);
    if ["wear", "tv", "automotive", "xr", "glasses"].iter().any(|kind| get("tag.id").is_some_and(|tag| tag.contains(kind))) {
        return None;
    }
    let level = pointer.get("target").map(String::as_str).or(get("target")).and_then(|target| target.strip_prefix("android-"));
    let number = |name: &str| get(name).and_then(|value| value.parse().ok());
    Some(Avd {
        name: get("avd.ini.displayname").map_or_else(|| id.replace('_', " "), str::to_owned),
        version: version_of(level.unwrap_or_default()),
        size: number("hw.lcd.width").zip(number("hw.lcd.height")).unwrap_or((412, 892)),
        // Its first start makes this.
        fresh: !folder.join("userdata-qemu.img").exists() && !folder.join("userdata-qemu.img.qcow2").exists(),
        id,
    })
}

fn properties(text: &str) -> HashMap<String, String> {
    text.lines().filter_map(|line| line.split_once('=')).map(|(name, value)| (name.trim().into(), value.trim().into())).collect()
}

/// The Android of an API level.
fn version_of(level: &str) -> String {
    let level = level.split(['.', '-']).next().unwrap_or_default();
    match level.parse::<u32>() {
        Ok(level @ 33..) => format!("Android {}", level - 20),
        Ok(31 | 32) => "Android 12".into(),
        Ok(level @ 28..=30) => format!("Android {}", level - 19),
        Ok(level) => format!("Android (API {level})"),
        Err(_) => "Android".into(),
    }
}

/// The emulators of this machine, on or off, and then what else adb knows.
fn androids(connected: &[Connected], known: &Androids, avds: &[Avd]) -> Vec<Seen> {
    let mut phones = Vec::new();
    let mut others: Vec<&Connected> = connected.iter().collect();
    for avd in avds {
        let running = others.iter().position(|one| known.get(&one.key).is_some_and(|android| android.avd.as_deref() == Some(&avd.id)));
        let running = running.map(|at| others.remove(at));
        let state = match running.and_then(|one| known.get(&one.key)) {
            Some(android) if android.booted => PhoneState::On,
            Some(_) => PhoneState::Starting,
            None => PhoneState::Off,
        };
        let phone = Phone {
            id: format!("avd:{}", avd.id),
            name: avd.name.clone(),
            system: PhoneSystem::Android,
            version: avd.version.clone(),
            state,
            fresh: avd.fresh && state == PhoneState::Off,
            real: false,
            width: avd.size.0,
            height: avd.size.1,
            sandbox: None,
            problem: None,
        };
        let at = running.map_or_else(|| At::Avd(avd.id.clone()), |one| At::Android(one.serial.clone()));
        phones.push(Seen { phone, at });
    }
    for one in others {
        let known = known.get(&one.key);
        // An emulator on its way up or down is one of those above, and can't say which.
        if known.is_none() && one.serial.starts_with("emulator-") {
            continue;
        }
        let problem = match one.state.as_str() {
            "unauthorized" => Some(
                Problem::new(ProblemKind::Permission, format!("adb: {} unauthorized", one.serial))
                    .with_subject(phone_subjects::NOT_ALLOWED)
                    .with_copy("Allow this computer on the phone", "Unlock the phone and tap Allow under “Allow USB debugging?”."),
            ),
            _ => None,
        };
        let (name, version, size, real, booted) = match known {
            Some(android) => (android.name.clone(), android.version.clone(), android.size, android.real, android.booted),
            None => ("Android phone".into(), "Android".into(), (412, 892), true, true),
        };
        if known.is_none() && problem.is_none() {
            continue;
        }
        let phone = Phone {
            id: format!("adb:{}", one.serial),
            name,
            system: PhoneSystem::Android,
            version,
            state: if booted { PhoneState::On } else { PhoneState::Starting },
            fresh: false,
            real,
            width: size.0,
            height: size.1,
            sandbox: None,
            problem,
        };
        phones.push(Seen { phone, at: At::Android(one.serial.clone()) });
    }
    phones
}

#[cfg(test)]
mod tests {
    use super::*;

    /// As Xcode 26 prints it, shortened.
    const SIMULATORS: &str = r#"{
      "devices": {
        "com.apple.CoreSimulator.SimRuntime.iOS-26-4": [
          {"lastBootedAt": "2026-12-01T10:00:00Z", "udid": "A1", "isAvailable": true, "deviceTypeIdentifier": "com.apple.CoreSimulator.SimDeviceType.iPhone-17", "state": "Shutdown", "name": "iPhone 17"}
        ],
        "com.apple.CoreSimulator.SimRuntime.iOS-27-1": [
          {"lastBootedAt": "2026-12-20T10:00:00Z", "udid": "B1", "isAvailable": true, "deviceTypeIdentifier": "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro", "state": "Booted", "name": "iPhone 17 Pro"},
          {"udid": "B2", "isAvailable": true, "deviceTypeIdentifier": "com.apple.CoreSimulator.SimDeviceType.iPad-Air-11-inch-M3", "state": "Shutdown", "name": "iPad Air"},
          {"udid": "B3", "isAvailable": false, "state": "Shutdown", "name": "iPhone 14"}
        ],
        "com.apple.CoreSimulator.SimRuntime.watchOS-27-0": [{"udid": "C1", "isAvailable": true, "state": "Shutdown", "name": "Apple Watch"}]
      },
      "runtimes": [{"identifier": "com.apple.CoreSimulator.SimRuntime.iOS-27-1", "isAvailable": true, "platform": "iOS"}]
    }"#;

    #[test]
    fn simulators_are_listed_also_when_they_were_never_started() {
        let Found { phones, needs } = simulators(SIMULATORS);
        let listed: Vec<_> =
            phones.iter().map(|one| (one.phone.id.as_str(), one.phone.version.as_str(), one.phone.state, one.phone.fresh)).collect();
        assert_eq!(
            listed,
            [
                ("sim:B1", "iOS 27.1", PhoneState::On, false),
                ("sim:B2", "iOS 27.1", PhoneState::Off, true),
                ("sim:A1", "iOS 26.4", PhoneState::Off, false),
            ]
        );
        assert!(needs.is_empty());
        let without = simulators(
            r#"{"devices": {}, "runtimes": [{"identifier": "com.apple.CoreSimulator.SimRuntime.watchOS-27-0", "isAvailable": true}]}"#,
        );
        assert_eq!(without.needs, [PhoneNeed::Ios]);
    }

    /// What adb and the phones of this test said was copied from a real emulator.
    #[test]
    fn a_running_emulator_is_the_one_that_was_set_up_and_a_phone_on_a_cable_is_real() {
        let list = "* daemon started successfully\nList of devices attached\n\
                    emulator-5580          device product:sdk_phone_x86_64 model:Android_SDK_built_for_x86_64 device:generic_x86_64 transport_id:1\n\
                    emulator-5582          offline transport_id:4\n\
                    9A111FDD4              device usb:1-4 product:tokay model:Pixel_9 device:tokay transport_id:2\n\
                    0B222                  unauthorized usb:1-5 transport_id:3\n\n";
        let connected = connected(list);
        assert_eq!(connected.len(), 4);
        let emulator = android("1\nunknown\nAndroid SDK built for x86_64\n11\n\nPixel_6\n\n1\nPhysical size: 540x1200\n", true);
        let pixel = android("1\nGoogle\nPixel 9\n16\n\n\n\n\nPhysical size: 1080x2424\nOverride size: 720x1616\n", false);
        assert_eq!((pixel.name.as_str(), pixel.size, pixel.real), ("Google Pixel 9", (720, 1616), true));
        let known = Androids::from([("emulator-5580 1".into(), emulator), ("9A111FDD4 2".into(), pixel)]);
        let avd =
            |id: &str, fresh| Avd { id: id.into(), name: id.replace('_', " "), version: "Android 11".into(), size: (540, 1200), fresh };
        let phones = androids(&connected, &known, &[avd("Pixel_6", false), avd("Pixel_9", true)]);
        let listed: Vec<_> = phones.iter().map(|one| (one.phone.id.as_str(), one.phone.state, one.phone.real, one.phone.fresh)).collect();
        assert_eq!(
            listed,
            [
                ("avd:Pixel_6", PhoneState::On, false, false),
                ("avd:Pixel_9", PhoneState::Off, false, true),
                ("adb:9A111FDD4", PhoneState::On, true, false),
                ("adb:0B222", PhoneState::On, true, false),
            ]
        );
        assert_eq!(phones[0].at, At::Android("emulator-5580".into()));
        assert_eq!(phones[1].at, At::Avd("Pixel_9".into()));
        assert_eq!(phones[3].phone.problem.as_ref().unwrap().subject.as_deref(), Some(phone_subjects::NOT_ALLOWED));
    }

    #[test]
    fn android_versions_have_their_own_names() {
        for (level, name) in
            [("37.0", "Android 17"), ("34", "Android 14"), ("32", "Android 12"), ("30", "Android 11"), ("28", "Android 9"), ("", "Android")]
        {
            assert_eq!(version_of(level), name, "{level}");
        }
    }
}
