//! Only boxes that Kybern's own store has are changed or deleted, whatever their labels say: a label can be copied,
//! and another machine's or another Kybern's box is not this one's to touch.

use std::collections::BTreeSet;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use kybern_protocol::{ProviderKind, SandboxBoxState};
use kybern_store::Store;
use uuid::Uuid;

use crate::sandbox::left;
use crate::sandbox::service::{
    Account, BoxCommand, BoxInfo, BoxSpec, Capabilities, CommandOutput, PrivateLink, Result, SandboxService, ServiceError,
    ServiceErrorKind, SizeFacts,
};

pub struct KnownBoxes {
    inner: Arc<dyn SandboxService>,
    store: Store,
}

impl KnownBoxes {
    pub fn new(inner: Arc<dyn SandboxService>, store: Store) -> Self {
        Self { inner, store }
    }

    /// Kybern's own id of the box the service calls `id`, when a live row names it.
    fn row_of(&self, id: &str) -> anyhow::Result<Option<Uuid>> {
        let service = self.inner.id();
        let mine = |row_service: &str, box_id: &Option<String>| row_service == service && box_id.as_deref() == Some(id);
        if let Some(row) = self.store.sandbox_boxes()?.into_iter().find(|row| mine(&row.service, &row.service_box_id)) {
            return Ok(Some(row.id));
        }
        Ok(self.store.sandbox_prepared(None)?.into_iter().find(|row| mine(&row.service, &row.service_box_id)).map(|row| row.id))
    }

    /// Whether this store asked for box `label` itself and `id` is the service's name for it, also when the answer that
    /// named it was lost or the box was thought deleted.
    fn asked_for(&self, label: Uuid, id: &str) -> anyhow::Result<bool> {
        Ok(left::known(&self.store, label)?.is_some_and(|known| known.is(self.inner.id(), id)))
    }

    /// Refuse a box this store doesn't have.
    async fn known(&self, id: &str) -> Result<()> {
        if self.row_of(id).map_err(unread)?.is_some() {
            return Ok(());
        }
        self.labelled(id).await.map(drop)
    }

    /// Refuse a box whose label isn't one of this store's. A box that is gone passes: there is nothing to protect.
    async fn labelled(&self, id: &str) -> Result<Option<Uuid>> {
        let found = self.inner.state(id).await?;
        match found.kybern_id {
            Some(own) if self.asked_for(own, id).map_err(unread)? => Ok(Some(own)),
            None if found.state == SandboxBoxState::Gone => Ok(None),
            _ => Err(not_ours()),
        }
    }
}

fn not_ours() -> ServiceError {
    ServiceError::new(ServiceErrorKind::NotOurs, "This computer didn't create this sandbox, so Kybern leaves it alone.")
}

fn unread(error: anyhow::Error) -> ServiceError {
    ServiceError::new(ServiceErrorKind::Other, format!("Kybern couldn't read its own list of sandboxes: {error:#}"))
}

#[async_trait]
impl SandboxService for KnownBoxes {
    fn id(&self) -> &'static str {
        self.inner.id()
    }

    fn name(&self) -> &'static str {
        self.inner.name()
    }

    fn capabilities(&self) -> Capabilities {
        self.inner.capabilities()
    }

    async fn check_account(&self) -> Result<Account> {
        self.inner.check_account().await
    }

    async fn sizes(&self) -> Result<Vec<SizeFacts>> {
        self.inner.sizes().await
    }

    async fn mac(&self) -> Result<SizeFacts> {
        self.inner.mac().await
    }

    async fn agent_sign_ins(&self) -> Result<Option<BTreeSet<ProviderKind>>> {
        self.inner.agent_sign_ins().await
    }

    async fn create(&self, spec: &BoxSpec) -> Result<BoxInfo> {
        self.inner.create(spec).await
    }

    async fn copy(&self, source: &str, spec: &BoxSpec) -> Result<BoxInfo> {
        if !spec.service_sign_ins.is_empty() {
            return Err(ServiceError::new(
                ServiceErrorKind::Unsupported,
                "A copy never gets the service's own agent sign-ins. Create a new sandbox for them.",
            ));
        }
        self.known(source).await?;
        self.inner.copy(source, spec).await
    }

    async fn state(&self, id: &str) -> Result<BoxInfo> {
        self.inner.state(id).await
    }

    async fn paused(&self, id: &str) -> Result<Option<ServiceError>> {
        self.inner.paused(id).await
    }

    async fn list(&self) -> Result<Vec<BoxInfo>> {
        self.inner.list().await
    }

    async fn wake(&self, id: &str) -> Result<BoxInfo> {
        self.known(id).await?;
        self.inner.wake(id).await
    }

    async fn sleep(&self, id: &str) -> Result<()> {
        self.known(id).await?;
        self.inner.sleep(id).await
    }

    async fn delete(&self, id: &str) -> Result<()> {
        // Read again even for a known id, and the label has to name the very row that has it.
        let label = self.labelled(id).await?;
        let row = self.row_of(id).map_err(unread)?;
        if let (Some(label), Some(row)) = (label, row)
            && label != row
        {
            return Err(not_ours());
        }
        self.inner.delete(id).await
    }

    async fn run(&self, id: &str, command: &BoxCommand) -> Result<CommandOutput> {
        self.known(id).await?;
        self.inner.run(id, command).await
    }

    async fn open_link(&self, id: &str, port: u16) -> Result<PrivateLink> {
        self.known(id).await?;
        self.inner.open_link(id, port).await
    }

    async fn keep_awake(&self, id: &str, wanted: Duration) -> Result<DateTime<Utc>> {
        self.known(id).await?;
        self.inner.keep_awake(id, wanted).await
    }

    async fn keep_mac(&self, id: &str) -> Result<DateTime<Utc>> {
        self.known(id).await?;
        self.inner.keep_mac(id).await
    }

    async fn grow_disk(&self, id: &str, gb: u32) -> Result<()> {
        self.known(id).await?;
        self.inner.grow_disk(id, gb).await
    }
}
