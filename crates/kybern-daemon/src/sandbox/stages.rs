//! What the log says about bringing a box up: when each part of it began, and how it ended after how long.

use std::fmt::Display;
use std::future::Future;
use std::time::Instant;

use kybern_protocol::Problem;
use uuid::Uuid;

use super::link::LinkError;
use super::prepare::NoBox;
use super::service::ServiceError;

/// Why a part failed, in the words for the log.
pub trait Reason {
    fn reason(&self) -> String;
}

impl Reason for Box<Problem> {
    fn reason(&self) -> String {
        self.detail.as_ref().or(self.title.as_ref()).cloned().unwrap_or_default()
    }
}

impl Reason for NoBox {
    fn reason(&self) -> String {
        match self {
            Self::Service(error) => error.reason(),
            Self::SignIn(problem) => problem.reason(),
        }
    }
}

macro_rules! reason_is_its_text {
    ($($error:ty),*) => { $(impl Reason for $error {
        fn reason(&self) -> String {
            text(self)
        }
    })* };
}
reason_is_its_text!(LinkError, ServiceError, String);

fn text(error: &impl Display) -> String {
    error.to_string()
}

/// Says that a part was given up, unless it ended before.
struct Under {
    box_id: Uuid,
    stage: &'static str,
    began: Instant,
    ended: bool,
}

impl Drop for Under {
    fn drop(&mut self) {
        if !self.ended {
            tracing::info!(target: "kybern::sandbox", box_id = %self.box_id, stage = self.stage, took_ms = self.took(), "a sandbox stage was given up");
        }
    }
}

impl Under {
    fn took(&self) -> u64 {
        self.began.elapsed().as_millis() as u64
    }
}

/// Do `work` and log it as `stage` of this box.
pub async fn logged<T, E: Reason>(box_id: Uuid, stage: &'static str, work: impl Future<Output = Result<T, E>>) -> Result<T, E> {
    let mut under = Under { box_id, stage, began: Instant::now(), ended: false };
    tracing::info!(target: "kybern::sandbox", %box_id, stage, "a sandbox stage began");
    let done = work.await;
    under.ended = true;
    let took_ms = under.took();
    match &done {
        Ok(_) => tracing::info!(target: "kybern::sandbox", %box_id, stage, took_ms, "a sandbox stage ended"),
        Err(error) => {
            let reason = without_addresses(&error.reason());
            tracing::warn!(target: "kybern::sandbox", %box_id, stage, took_ms, reason, "a sandbox stage failed");
        }
    }
    done
}

/// An address can hold a token, in its path as well as in its query.
fn without_addresses(text: &str) -> String {
    let mut out = String::new();
    for (at, word) in text.split_inclusive(|c: char| c.is_whitespace() || "\"'`<>()[]{},".contains(c)).enumerate() {
        match word.find("://") {
            Some(scheme) => {
                let starts = word[..scheme].rfind(|c: char| !c.is_ascii_alphanumeric()).map_or(0, |before| before + 1);
                let end = word.trim_end_matches(|c: char| c.is_whitespace() || "\"'`<>()[]{},".contains(c)).len();
                out.extend([&word[..starts], "(an address)", &word[end..]]);
            }
            None => out.push_str(word),
        }
        if at > 400 || out.len() > 2_000 {
            out.push('…');
            break;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_reason_in_the_log_has_no_address() {
        let said = "GET https://box.example.com/t/made-up?token=made-up failed (url=wss://made-up@box.example.com), try again\nexit 7";
        assert_eq!(without_addresses(said), "GET (an address) failed (url=(an address)), try again\nexit 7");
        assert!(without_addresses(&"word ".repeat(9_000)).len() < 3_000);
    }
}
