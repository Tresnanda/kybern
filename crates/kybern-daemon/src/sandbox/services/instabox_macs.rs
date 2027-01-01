//! instabox's Macs, which only run iPhones for Kybern (https://instabox.sh/docs/machines/macos).
//!
//! They cost many times what a sandbox does, so nothing here starts one without its own end:
//! - It is always billed by the minute. `acceptMinimumLease`, which bills a whole day, is never sent, and neither is `queue`,
//!   with which a Mac could start hours after anybody asked for it.
//! - `maxRunMinutes` ends it [`MAC_GUARD`] after it started. Only [`InstaboxClient::extend_mac`] puts that off, and every start
//!   sets it back first: instabox keeps the last value over a stop.
//! - instabox can't pause one. It is stopped, which ends the billing at once and keeps the disk.

use super::*;

/// What every size id of a Mac begins with, so that none is taken for a sandbox's size.
const PREFIX: &str = "mac-";
/// List prices per running minute, in millionths of a dollar (docs, 2026-12), for the two sizes there are.
const SIZES: [(Spec, i64); 2] =
    [(Spec { vcpus: 6, memory_mib: 12_288, disk_gib: None }, 20_000), (Spec { vcpus: 12, memory_mib: 24_576, disk_gib: None }, 40_000)];
const GUARD_MINUTES: i64 = MAC_GUARD.as_secs() as i64 / 60;
/// The user a Mac is made with, unless it says another one.
const USER: &str = "admin";

/// A saved machine that new ones start from.
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Snapshot {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub status: String,
    pub template: Template,
    pub default_spec: Option<Spec>,
    pub created_at: Option<DateTime<Utc>>,
}

pub fn is_mac(template: &Template) -> bool {
    template.id.starts_with("macos")
}

pub fn size_id(spec: &Spec) -> String {
    format!("{PREFIX}{}", spec.id())
}

pub fn work_dir(machine: &Machine) -> String {
    format!("/Users/{}", machine.guest_user.as_deref().filter(|user| !user.is_empty()).unwrap_or(USER))
}

/// Every size, so that what a Mac costs is known without asking.
pub fn sizes() -> impl Iterator<Item = SizeFacts> {
    SIZES.iter().map(|(spec, per_minute)| SizeFacts {
        id: size_id(spec),
        cpus: spec.vcpus,
        memory_mb: spec.memory_mib,
        disk_gb: None,
        price_micros_per_hour: Some(per_minute * 60),
        currency: Some("USD".into()),
        default: false,
        mac: true,
    })
}

/// The one to start from: the one whose words say Xcode, then the cheaper size, then the newest.
pub fn best(snapshots: Vec<Snapshot>) -> Option<Snapshot> {
    let usable = snapshots.into_iter().filter(|one| one.status == "ready" && is_mac(&one.template));
    usable.min_by_key(|one| {
        let words = format!("{} {}", one.name, one.description.as_deref().unwrap_or_default()).to_lowercase();
        (!words.contains("xcode"), one.default_spec.map_or(u32::MAX, |spec| spec.vcpus), std::cmp::Reverse(one.created_at))
    })
}

impl InstaboxClient {
    pub async fn snapshots(&self) -> Result<Vec<Snapshot>, Failure> {
        self.read(self.http.send(Call::get("/v1/snapshots")).await?["snapshots"].take())
    }

    /// Ask for a Mac from a snapshot, or be refused at once when none is free. The same `repeat_key` answers with the first one.
    async fn create_mac(&self, new: &NewMachine, snapshot: &Snapshot, repeat_key: &str) -> Result<String, Failure> {
        let mut body = Self::settings(new);
        body["vault"] = json!(false);
        body["snapshotId"] = json!(snapshot.id);
        body["macPerMinute"] = json!(true);
        body["maxRunMinutes"] = json!(GUARD_MINUTES);
        body["failFast"] = json!(true);
        let call = Call::post("/v1/machines", body).idempotent(repeat_key).timeout(Duration::from_secs(60));
        self.made(self.read(self.http.send(call).await?)?)
    }

    async fn most_minutes(&self, id: &str, minutes: i64) -> Result<Machine, Failure> {
        let call = Call::new(Method::PATCH, format!("/v1/machines/{}", segment(id)?)).json(json!({ "maxRunMinutes": minutes }));
        self.read(self.http.send(call.repeatable()).await?)
    }

    /// Without its own end it isn't started.
    pub(super) async fn start_mac(&self, id: &str) -> Result<(), Failure> {
        let guarded = self.most_minutes(id, GUARD_MINUTES).await?;
        if guarded.max_run_minutes != Some(GUARD_MINUTES) {
            return Err(Failure::new(
                FailureKind::Rejected,
                "",
                "instabox didn't limit how long this Mac runs, so Kybern didn't start it.",
            ));
        }
        let path = format!("/v1/machines/{}/start", segment(id)?);
        let operation = self.change(id, || Call::post(path.clone(), json!({ "macPerMinute": true }))).await?;
        self.finish(&operation.id).await
    }

    pub(super) async fn stop_mac(&self, machine: &Machine) -> Result<(), Failure> {
        if let (true, Some(operation)) = (machine.state == "stopping", &machine.operation_id) {
            return self.finish(operation).await;
        }
        self.lifecycle(&machine.id, "stop").await?;
        // For whoever starts it there by hand. Kybern sets it again before its own starts.
        if let Err(failure) = self.most_minutes(&machine.id, GUARD_MINUTES).await {
            tracing::info!(target: "kybern::sandbox", %failure, "a stopped Mac keeps the time it was last given");
        }
        Ok(())
    }

    /// Let a Mac run for [`MAC_GUARD`] from now. `now` is instabox's count of its run, as far as this clock tells it.
    async fn extend_mac(&self, id: &str, now: DateTime<Utc>) -> Result<DateTime<Utc>, Failure> {
        let machine = self.get(id).await?;
        let since = machine.run_started_at.filter(|_| machine.is_up() && is_mac(&machine.template));
        let since = since.ok_or_else(|| Failure::new(FailureKind::Unreachable, "", "instabox: this Mac isn't running."))?;
        let minutes = (now - since).num_seconds().max(0).div_euclid(60) + 1 + GUARD_MINUTES;
        // Its end is never brought nearer: another clock could be behind.
        let minutes = machine.max_run_minutes.filter(|most| *most > 0).map_or(minutes, |most| most.max(minutes));
        self.most_minutes(id, minutes).await?;
        Ok(since + chrono::Duration::minutes(minutes))
    }
}

impl Instabox {
    /// What [`SandboxService::mac`] answers, with the snapshot behind it.
    async fn mac_source(&self) -> ServiceResult<(Snapshot, SizeFacts)> {
        let (me, snapshots) = tokio::join!(self.client.me(), self.client.snapshots());
        // The free plan has none, whatever is saved there.
        if me?.org.is_some_and(|org| org.tier == "free") {
            return Err(ServiceError::new(ServiceErrorKind::SystemNotAllowed, "the free plan has no Macs"));
        }
        let none = |why: &str| ServiceError::new(ServiceErrorKind::NoMac, why);
        let snapshot = best(snapshots?).ok_or_else(|| none("instabox has no saved Mac of this account"))?;
        let wanted = snapshot.default_spec.unwrap_or(SIZES[0].0);
        let facts = sizes().find(|size| (size.cpus, size.memory_mb) == (wanted.vcpus, wanted.memory_mib));
        let facts = facts.ok_or_else(|| none("the saved Mac has a size that Kybern doesn't know the price of"))?;
        Ok((snapshot, SizeFacts { default: true, ..facts }))
    }

    pub(super) async fn mac_facts(&self) -> ServiceResult<SizeFacts> {
        self.mac_source().await.map(|(_, facts)| facts).map_err(|error| error.about(SandboxSystem::Iphone))
    }

    pub(super) async fn new_mac(&self, spec: &BoxSpec) -> ServiceResult<BoxInfo> {
        if let Some(made) = self.labelled(spec).await? {
            return self.guarded(made).await;
        }
        let (snapshot, facts) = self.mac_source().await?;
        let new = NewMachine {
            name: machine_name(&spec.name),
            metadata: labels_for(spec),
            spec: Some(Spec { vcpus: facts.cpus, memory_mib: facts.memory_mb, disk_gib: None }),
            ..Default::default()
        };
        let mut made = self.client.create_mac(&new, &snapshot, &format!("{}-{}", spec.id, new.name)).await;
        // instabox repeats a refusal for its key, also after what was wrong is put right. One that gave no answer may have made it.
        if made.as_ref().is_err_and(|failure| !matches!(failure.kind, FailureKind::Unreachable | FailureKind::NoCapacity)) {
            made = self.client.create_mac(&new, &snapshot, &new_key()).await;
        }
        match made {
            Ok(id) => self.guarded(self.client.get(&id).await?).await,
            Err(failure) => self.refused(spec, failure).await,
        }
    }

    /// Nothing is kept that could run on, or that is billed by the day.
    async fn guarded(&self, machine: Machine) -> ServiceResult<BoxInfo> {
        if machine.mac_per_minute && machine.max_run_minutes.is_some_and(|minutes| minutes > 0) {
            return Ok(info(machine));
        }
        self.client.delete(&machine.id).await?;
        Err(ServiceError::new(ServiceErrorKind::Other, "instabox made a Mac that wouldn't end by itself, so Kybern deleted it."))
    }

    pub(super) async fn keep_mac(&self, id: &str) -> ServiceResult<DateTime<Utc>> {
        self.known(id).await?;
        Ok(self.client.extend_mac(id, Utc::now()).await?)
    }
}
