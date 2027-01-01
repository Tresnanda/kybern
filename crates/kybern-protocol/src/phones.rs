//! Phones of a machine: iPhone simulators on a Mac, Android emulators, Android phones on a cable, and the phone of an Android
//! sandbox. The daemon of the machine they belong to answers for them, and for the sandboxes it keeps.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::Problem;

/// What problems with phones are about, as `Problem::subject`.
pub mod phone_subjects {
    /// The programs that run phones couldn't be fetched or started.
    pub const HELPERS: &str = "phone_helpers";
    /// The phone didn't start.
    pub const NOT_STARTED: &str = "phone_not_started";
    /// It is on, and no picture comes.
    pub const NO_PICTURE: &str = "phone_no_picture";
    /// A phone on a cable that hasn't allowed this computer yet.
    pub const NOT_ALLOWED: &str = "phone_not_allowed";
    pub const GONE: &str = "phone_gone";
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PhoneSystem {
    Ios,
    Android,
}

impl PhoneSystem {
    /// As words in a sentence.
    pub fn a_phone(self) -> &'static str {
        match self {
            Self::Ios => "an iPhone",
            Self::Android => "an Android phone",
        }
    }
}

/// The `tool_name` of the card that asks whether agents may use phones, for an agent that wants one before anybody said so. It has no
/// input. Allowing it, in whatever way, and a no are both the person's answer for all machines, `Settings.phones.agents`.
pub const PHONES_AGENTS_TOOL: &str = "kybern_phones_agents";
/// The `tool_name` of the card that asks before an agent uses the phone of a sandbox. Its input is a [`PhoneSandboxCardInput`]. A yes
/// is for the one sandbox that is made for it, or for this chat and the sandboxes that exist.
pub const PHONE_SANDBOX_TOOL: &str = "kybern_phone_sandbox";

/// The input of a [`PHONE_SANDBOX_TOOL`] card.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PhoneSandboxCardInput {
    pub phone: PhoneSystem,
    pub service: String,
    pub service_name: String,
    /// The sandbox is there already, and opening its phone wakes it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub existing: bool,
    /// What it costs while it is awake, in millionths of `currency`. Absent when the service doesn't say.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub price_micros_per_hour: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub currency: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PhoneState {
    Off,
    Starting,
    On,
}

/// What a machine lacks before it can run phones of a kind. `phones.fix` does something about each.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PhoneNeed {
    /// There is no Xcode.
    Xcode,
    /// Xcode is there, and was never opened: its license and its parts are missing.
    XcodeSetup,
    /// Xcode has no iOS to run.
    Ios,
    /// There are no Android tools.
    Android,
    /// The tools are there, and no virtual phone was made with them.
    Emulator,
}

/// The sandbox that a phone runs in.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct PhoneSandbox {
    pub box_id: Uuid,
    pub name: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub asleep: bool,
    /// What an hour of it costs, for a Mac that runs only for its phones: starting a phone of one that is off starts it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub price_micros_per_hour: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub currency: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct Phone {
    /// Names it on this machine, also while it is off.
    pub id: String,
    pub name: String,
    pub system: PhoneSystem,
    /// "iOS 27.1".
    pub version: String,
    pub state: PhoneState,
    /// It was never started, and its first start takes longer.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub fresh: bool,
    /// A phone that somebody holds, on a cable. It can't be turned on or off from here.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub real: bool,
    /// Its screen's shape, until there is a picture of it.
    pub width: u32,
    pub height: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sandbox: Option<PhoneSandbox>,
    /// Why it can't be used, or why its last start failed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub problem: Option<Problem>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PhonesState {
    Ready,
    /// The first answer isn't there yet.
    Looking,
    /// The programs that run phones are fetched, once.
    Installing,
    /// They couldn't be.
    Failed,
}

/// `phones.list`: asked every few seconds while somebody looks. It answers at once with what was last seen.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PhonesListParams {
    /// Somebody has phones open, so the machine gets ready to show them. Without it nothing is fetched or started.
    #[serde(default)]
    pub open: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct PhonesListResult {
    pub state: PhonesState,
    pub phones: Vec<Phone>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub needs: Vec<PhoneNeed>,
    /// How far the download of iOS is, "3.1 of 8.4 GB". Set for as long as it runs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub progress: Option<String>,
    /// Why `state` is `failed`, or why iOS wasn't installed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub problem: Option<Problem>,
    /// Whether agents may use the phones of this machine. Unset: nobody was asked yet, and they may not.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agents: Option<bool>,
}

/// `phones.start`, `phones.stop` and `phones.screen.open`. A start is on its way when the answer comes: `phones.list` has the rest.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PhoneParams {
    pub phone: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PhonesScreenOpenResult {
    /// Lets one client watch. `phones.screen.control` lets it use the phone too, `previews.close` ends it.
    pub ticket: String,
    /// The ticket's address on this daemon, `/phone/<ticket>`. The picture is the WebSocket `stream` below it.
    pub path: String,
}

/// `phones.screen.control`: this ticket may touch the phone, press its buttons and change its settings.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PhonesScreenControlParams {
    pub ticket: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PhonesScreenshotResult {
    /// A PNG in base64, as large as the phone's screen.
    pub png: String,
}

/// `phones.fix`: do something about what the machine lacks, there. Without `need`: try the helpers again.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PhonesFixParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub need: Option<PhoneNeed>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PhonesFixResult {
    /// A page for the client to open, where the machine can't do it by itself.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

/// Pushed to clients when an agent opens a phone, so that it can be watched beside the chat. Not persisted.
pub const PHONE_OPENED_NOTIFICATION: &str = "phones.opened";
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PhoneOpenedNotification {
    pub thread_id: crate::ThreadId,
    /// The machine that has the phone. Unset: this one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_id: Option<String>,
    pub phone: String,
}

/// Phones beside the chat.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct PhoneSettings {
    /// Agents may use the phones of this machine. Unset until the person was asked, and they may not until then.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agents: Option<bool>,
}
