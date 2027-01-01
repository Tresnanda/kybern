//! A new phone for an agent: a sandbox whose system brings one ([`SandboxSystem::phone`]).
//!
//! `kybern_phone_list` names each as an entry that can be added, and opening that entry asks the person, in every permission mode:
//! nobody asked for a sandbox, and it costs money. The limits are those of all sandboxes that agents make. An agent that works in a
//! sandbox asks in the same way, and its home machine makes the new one.
//!
//! **One for each chat.** The box notes the thread it was made for, so a repeated call finds it and goes on waiting.

use anyhow::{Result, bail, ensure};
use kybern_protocol::PhoneOpenedNotification;
use kybern_store::SandboxBoxRow;
use serde_json::{Value, json};

use super::*;
use crate::phones::{agent, boxes};
use crate::sandbox::{ahead, cost, phone_host, services, systems};

const NEW: &str = "new:";

/// A phone that can be added.
pub(super) struct Offer {
    service: String,
    system: SandboxSystemInfo,
    phone: PhoneSystem,
}

impl Offer {
    fn id(&self) -> String {
        format!("{NEW}{}:{}", self.service, self.system.system.id())
    }
}

pub(super) fn is_new(phone: &str) -> bool {
    phone.starts_with(NEW)
}

impl Orchestrator {
    /// The phones that a sandbox could bring to this chat.
    pub(super) fn phone_systems(&self, thread: &Thread) -> Vec<Offer> {
        if thread.inbound.is_some() || fork_machine::second_hop(thread) || self.inner.phones.answer() == Some(false) {
            return Vec::new();
        }
        let project = self.inner.store.project_get(thread.project_id).ok().flatten();
        if !project.is_some_and(|project| matches!(self.sandboxes_unusable(&project), Ok(None))) {
            return Vec::new();
        }
        let mut offers = Vec::new();
        for service in self.inner.sandboxes.connected() {
            let Ok(can) = self.inner.sandboxes.service(&service).map(|service| service.capabilities()) else { continue };
            // It is kept for the next time, which costs nothing much only when it can sleep.
            let systems = can.systems.iter().filter(|_| can.sleep);
            offers.extend(systems.filter_map(|one| Some(Offer { service: service.clone(), system: *one, phone: one.system.phone()? })));
        }
        offers
    }

    /// What `kybern_phone_list` says can be added. `home`: what the agent calls this machine, when it is in a sandbox.
    pub(super) fn phones_to_add(&self, thread: &Thread, home: &str) -> Vec<Value> {
        let offers = self.phone_systems(thread).into_iter();
        let told = offers.map(|offer| {
            let id = if home.is_empty() { offer.id() } else { format!("{home}/{}", offer.id()) };
            json!({ "id": id, "name": format!("{} in a new {} sandbox", offer.phone.a_phone(), services::name(&offer.service)) })
        });
        told.collect()
    }

    /// Open an entry of [`Self::phones_to_add`]: ask, make the sandbox, and wait for its phone.
    pub(super) async fn open_new_phone(&self, thread: &Thread, turn_id: TurnId, live: &Arc<LiveSession>, id: &str) -> Result<Value> {
        let mut offers = self.phone_systems(thread).into_iter();
        let offer = offers.find(|offer| offer.id() == id).with_context(|| {
            format!("{id:?} can't be added. kybern_phone_list says what can, and it has nothing when sandboxes are off for this project.")
        })?;
        let (service, system) = (offer.service.as_str(), offer.system.system);
        // An answer that took long leaves less time for the phone. The next call goes on.
        let until = tokio::time::Instant::now() + agent::WAITS;
        let made = || ahead::made_for_phone(&self.inner.store, thread.id, service, system);
        if let Some(row) = made()? {
            if phone_host::is_off(&row) {
                // It was a yes to one start.
                self.inner.phones.went_to(thread.id, Some(boxes::id_of(row.id)));
                return self.phone_in_box(thread, turn_id, live, agent::OPEN, (row.id, None), json!({})).await;
            }
            let state = self.inner.phones.daemon()?;
            // What failed is tried once more. Anything else stays as it is.
            if !phone_host::is(&row) {
                let _ = ahead::retry(&state, SandboxBoxParams { box_id: row.id }).await;
            }
            return self.wait_for_new_phone(thread, turn_id, live, row.id, until).await;
        }
        // The user is only asked about something that can happen.
        let size = self.phone_sandbox_size(service, &offer.system).await?;
        let call = Uuid::now_v7();
        let card = self.ask_for_phone_sandbox(thread, turn_id, live, &offer, &size, call).await?;
        let box_id = {
            let _choosing = self.inner.sandboxes.choosing.lock().await;
            if let Some(row) = made()? {
                row.id
            } else {
                // Another machine may have made some just now.
                crate::sandbox::shared::refresh(&self.inner.phones.daemon()?).await;
                let now = self.phone_sandbox_size(service, &offer.system).await?;
                let same = (&now.id, now.price_micros_per_hour) == (&size.id, size.price_micros_per_hour);
                ensure!(same, "The price changed. Call again to ask the user.");
                let project = self.inner.store.project_get(thread.project_id)?.context("the project isn't there any more")?;
                // A yes is for one sandbox. When that is deleted, the next one asks again.
                ensure!(self.consume_daemon_approval(live, card, call).await?, "Call again to ask the user.");
                match ahead::create_for_phone(self, &project, service, system, &size, thread.id)? {
                    cost::Admission::Yes => made()?.context("the sandbox is gone")?.id,
                    cost::Admission::AtLimit(status) => bail!(
                        "Sandboxes reached the user's limit of {} for this month. Ask the user to raise it in Settings → Sandboxes.",
                        cost::shown(&status.limit)
                    ),
                }
            }
        };
        self.wait_for_new_phone(thread, turn_id, live, box_id, until).await
    }

    async fn ask_for_phone_sandbox(
        &self,
        thread: &Thread,
        turn_id: TurnId,
        live: &Arc<LiveSession>,
        offer: &Offer,
        size: &SandboxSizeInfo,
        call: Uuid,
    ) -> Result<ApprovalId> {
        let input = PhoneSandboxCardInput {
            phone: offer.phone,
            service: offer.service.clone(),
            service_name: services::name(&offer.service).into(),
            existing: false,
            price_micros_per_hour: size.price_micros_per_hour,
            currency: size.currency.clone(),
        };
        let summary = format!("Start a sandbox with {}", offer.phone.a_phone());
        // The yes is to this price.
        let key = format!("phone_sandbox:{}:{}:{:?}", offer.id(), size.id, size.price_micros_per_hour);
        let input = serde_json::to_value(input)?;
        let asked = self.ask_daemon_approval(thread.id, turn_id, live, key, PHONE_SANDBOX_TOOL, input, summary, Some(call)).await?;
        match asked.1 {
            DaemonAnswer::Decided(ApprovalDecision::AllowOnce | ApprovalDecision::AllowAlways) => Ok(asked.0),
            DaemonAnswer::Decided(_) => bail!("The user doesn't want this sandbox. Don't ask again."),
            DaemonAnswer::TurnEnded => bail!("The turn ended before the user answered. Nothing was started."),
            DaemonAnswer::Pending => bail!("The user hasn't answered yet whether to start this sandbox. {}", agent::CALL_AGAIN),
        }
    }

    /// Whether this chat may use the phones of the sandboxes that exist, which wakes them. A yes is for the chat, for as long as it is
    /// there.
    pub(super) async fn ask_for_phones_in_sandboxes(
        &self,
        thread: &Thread,
        turn_id: TurnId,
        live: &Arc<LiveSession>,
        row: &SandboxBoxRow,
    ) -> Result<()> {
        let said_yes = |card: &ApprovalRequest| card.tool_name == PHONE_SANDBOX_TOOL && card.input["existing"] == true;
        if self.inner.store.approvals_allowed(thread.id)?.iter().any(said_yes) {
            return Ok(());
        }
        let price = cost::price_of_box(&self.inner.phones.daemon()?, row).await;
        let input = PhoneSandboxCardInput {
            phone: systems::of(row).phone().unwrap_or(PhoneSystem::Android),
            service: row.service.clone(),
            service_name: services::name(&row.service).into(),
            existing: true,
            price_micros_per_hour: price.as_ref().map(|price| price.micros_per_hour),
            currency: price.map(|price| price.currency),
        };
        let (key, summary) = ("phone_sandboxes".to_owned(), "Let this chat use phones in sandboxes".to_owned());
        let input = serde_json::to_value(input)?;
        let asked = self.ask_daemon_approval(thread.id, turn_id, live, key, PHONE_SANDBOX_TOOL, input, summary, None).await?;
        match asked.1 {
            DaemonAnswer::Decided(ApprovalDecision::AllowOnce | ApprovalDecision::AllowAlways) => Ok(()),
            DaemonAnswer::Decided(_) => {
                bail!("The user doesn't want you to use phones in sandboxes. Don't ask again. Use another phone, or ask the user.")
            }
            DaemonAnswer::TurnEnded => bail!("The turn ended before the user answered. Nothing was started."),
            DaemonAnswer::Pending => {
                bail!("The user hasn't answered yet whether this chat may use phones in sandboxes. {}", agent::CALL_AGAIN)
            }
        }
    }

    /// Until its phone is on, or this call has to end.
    async fn wait_for_new_phone(
        &self,
        thread: &Thread,
        turn_id: TurnId,
        live: &Arc<LiveSession>,
        box_id: Uuid,
        until: tokio::time::Instant,
    ) -> Result<Value> {
        let state = self.inner.phones.daemon()?;
        let show = |phone: &Phone| {
            let phone = phone.id.clone();
            self.inner.phones.tell_opened(PhoneOpenedNotification { thread_id: thread.id, machine_id: None, phone });
        };
        let mut shown = false;
        let phones = loop {
            let made = self.is_made(box_id)?;
            let phones = phones_of(&state, box_id);
            // The person can watch it come up.
            if let Some(first) = phones.first().filter(|_| !shown) {
                shown = true;
                show(first);
            }
            if made && !phones.is_empty() {
                break phones;
            }
            if tokio::time::Instant::now() >= until {
                return Ok(agent::still_starting());
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        };
        if let [phone] = &phones[..] {
            self.inner.phones.went_to(thread.id, Some(phone.id.clone()));
            let open = self.phone_in_box(thread, turn_id, live, agent::OPEN, (box_id, Some(&phone.id)), json!({ "phone": phone.id }));
            return tokio::time::timeout_at(until, open).await.unwrap_or_else(|_| Ok(agent::still_starting()));
        }
        let named = phones.iter().map(|phone| {
            let mut row = agent::row(phone);
            if thread.sandbox.is_some() {
                row["id"] = format!("{}/{}", phone_tools::HOME, phone.id).into();
            }
            row
        });
        Ok(json!({ "phones": named.collect::<Vec<_>>(), "next": "Open the one you need with kybern_phone_open." }))
    }

    /// Whether the sandbox is there, or still on its way. An error says why it isn't coming.
    fn is_made(&self, box_id: Uuid) -> Result<bool> {
        let store = &self.inner.store;
        let row = store.sandbox_box(box_id)?.filter(|row| row.deleted_at.is_none() && row.closing_at.is_none());
        let made = row.map(|row| ahead::view(store, &row)).transpose()?.flatten().context("The sandbox was deleted.")?;
        if let (SandboxAheadStage::Failed, Some(problem)) = (made.stage, made.problem) {
            let words = [problem.title, problem.hint].into_iter().flatten().collect::<Vec<_>>().join(". ");
            bail!("The sandbox didn't start. {}", if words.is_empty() { problem.detail.unwrap_or_default() } else { words });
        }
        Ok(made.stage == SandboxAheadStage::Ready)
    }
}

fn phones_of(state: &crate::state::AppState, box_id: Uuid) -> Vec<Phone> {
    let mut phones = [boxes::list(state, true), phone_host::list(state, true)].concat();
    phones.retain(|phone| phone.sandbox.as_ref().is_some_and(|sandbox| sandbox.box_id == box_id));
    phones
}
