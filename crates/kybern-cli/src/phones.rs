//! `kybern phones`: the phones of a machine, and turning them on and off.

use anyhow::{Context as _, Result};
use base64::Engine as _;
use clap::Subcommand;
use kybern_client::Client;
use kybern_protocol::methods::{PhonesList, PhonesScreenshot, PhonesStart, PhonesStop};
use kybern_protocol::{PhoneParams, PhoneState, PhonesListParams};

#[derive(Subcommand)]
pub enum PhonesCmd {
    /// iPhone simulators, Android emulators and phones on a cable.
    List,
    /// Turn one on.
    Start { phone: String },
    /// Turn one off.
    Stop { phone: String },
    /// Save what a phone shows as a PNG.
    Screenshot { phone: String, file: std::path::PathBuf },
}

pub async fn run(client: &Client, cmd: PhonesCmd, json: bool) -> Result<()> {
    match cmd {
        PhonesCmd::List => {
            let list = client.call::<PhonesList>(PhonesListParams::default()).await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&list)?);
                return Ok(());
            }
            for phone in &list.phones {
                let state = match phone.state {
                    PhoneState::On => "on",
                    PhoneState::Starting => "starting",
                    PhoneState::Off => "off",
                };
                println!("{state:<9} {:<28} {:<12} {}", phone.name, phone.version, phone.id);
            }
            if list.phones.is_empty() {
                println!("No phones. Simulators need Xcode on a Mac, emulators Android Studio.");
            }
        }
        PhonesCmd::Start { phone } => {
            client.call::<PhonesStart>(PhoneParams { phone }).await?;
        }
        PhonesCmd::Stop { phone } => {
            client.call::<PhonesStop>(PhoneParams { phone }).await?;
        }
        PhonesCmd::Screenshot { phone, file } => {
            let taken = client.call::<PhonesScreenshot>(PhoneParams { phone }).await?;
            let png = base64::engine::general_purpose::STANDARD.decode(taken.png)?;
            std::fs::write(&file, png).with_context(|| format!("write {}", file.display()))?;
        }
    }
    Ok(())
}
