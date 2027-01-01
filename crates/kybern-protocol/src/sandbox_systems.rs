//! The system a new sandbox starts with, at a service that has more than one (`sandbox.systems.v1`).

use schemars::JsonSchema;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

use crate::phones::PhoneSystem;

/// What a sandbox runs. It is chosen when the sandbox is made and stays. Everywhere it is optional, and absent means
/// [`SandboxSystem::Standard`]: every sandbox from before is that.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SandboxSystem {
    /// The service's usual one, with every agent and tool. New sandboxes of it are copies of a prepared one.
    #[default]
    Standard,
    /// Arch Linux with the Omarchy desktop.
    Omarchy,
    /// Ubuntu set up for agents.
    T3os,
    /// The standard one with an Android phone to test apps on.
    Android,
    /// A Mac that only runs iPhone simulators. No thread works in it ([`SandboxSystem::holds_threads`]).
    Iphone,
}

impl SandboxSystem {
    pub const ALL: [Self; 5] = [Self::Standard, Self::Omarchy, Self::T3os, Self::Android, Self::Iphone];

    /// Whether threads work in it. The other kind is only looked after, and made for its phones.
    pub fn holds_threads(self) -> bool {
        self != Self::Iphone
    }

    /// As on the wire.
    pub fn id(self) -> &'static str {
        match self {
            Self::Standard => "standard",
            Self::Omarchy => "omarchy",
            Self::T3os => "t3os",
            Self::Android => "android",
            Self::Iphone => "iphone",
        }
    }

    /// The system's own spelling.
    pub fn name(self) -> &'static str {
        match self {
            Self::Standard => "Standard",
            Self::Omarchy => "Omarchy",
            Self::T3os => "t3os",
            Self::Android => "Android",
            Self::Iphone => "iPhone",
        }
    }

    pub fn parse(id: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|system| system.id() == id)
    }

    /// The kind of phone that comes with it.
    pub fn phone(self) -> Option<PhoneSystem> {
        match self {
            Self::Android => Some(PhoneSystem::Android),
            Self::Iphone => Some(PhoneSystem::Ios),
            Self::Standard | Self::Omarchy | Self::T3os => None,
        }
    }

    /// `None` for the standard one, as it is sent and stored.
    pub fn unusual(self) -> Option<Self> {
        (self != Self::Standard).then_some(self)
    }
}

/// A system that new sandboxes at a service can have.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SandboxSystemInfo {
    pub system: SandboxSystem,
    /// It is a place to work in, so a new chat offers it. The others are made on purpose, or by an agent that needs one.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub in_chats: bool,
    /// The smallest size it runs on, as the service says. Smaller ones are refused.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_cpus: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_memory_mb: Option<u32>,
    /// The service's own agent sign-ins don't reach it: its agents use the ones made in Kybern.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub without_service_sign_ins: bool,
}

/// One that a newer daemon names reads as none.
pub(crate) fn known_system<'de, D: Deserializer<'de>>(from: D) -> Result<Option<SandboxSystem>, D::Error> {
    Ok(Option::<Value>::deserialize(from)?.and_then(|value| serde_json::from_value(value).ok()))
}

/// The ones this version knows.
pub(crate) fn known_systems<'de, D: Deserializer<'de>>(from: D) -> Result<Vec<SandboxSystemInfo>, D::Error> {
    Ok(Vec::<Value>::deserialize(from)?.into_iter().filter_map(|value| serde_json::from_value(value).ok()).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_on_the_wire_are_the_ids_and_unknown_ones_are_left_out() {
        for system in SandboxSystem::ALL {
            assert_eq!(serde_json::to_value(system).unwrap(), system.id());
            assert_eq!(SandboxSystem::parse(system.id()), Some(system));
        }
        #[derive(Deserialize)]
        struct Holder {
            #[serde(default, deserialize_with = "known_system")]
            system: Option<SandboxSystem>,
            #[serde(deserialize_with = "known_systems")]
            systems: Vec<SandboxSystemInfo>,
        }
        let read: Holder =
            serde_json::from_str(r#"{"system":"templeos","systems":[{"system":"templeos"},{"system":"t3os","in_chats":true}]}"#).unwrap();
        assert_eq!((read.system, read.systems.len(), read.systems[0].system), (None, 1, SandboxSystem::T3os));
    }
}
