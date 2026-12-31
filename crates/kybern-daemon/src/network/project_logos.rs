//! A project's logo is the same on every machine.
//!
//! Each machine signs one register per checkout it was asked to change (`peer.project_logos.sync`, its own exchange:
//! a Kybern from before logos refuses fields it doesn't know in the Spaces one). A register names the checkout with
//! its repository identity, and the newest register of any checkout of the same repository is the project's logo, on
//! machines that are offline or run an older Kybern too, because Spaces already tells every machine which checkouts
//! the others have. Taking a logo away is a register as well, so it wins over the older logo everywhere.
//!
//! The pictures travel by content hash over `peer.spaces.logo`; a logo is listed once its picture is here.
//!
//! This machine's own projects also keep their logo outside the registers (`projects.logos.v1`). That is all there is
//! without a network, what stays when this machine leaves one, and what it brings along when it joins one.

use super::{
    Membership, keys, ops,
    peers::{PeerLink, effective_scopes},
    spaces::{self, About},
};
use crate::orchestrator::member_dir;
use crate::project_logo::{derive, find as search};
use crate::state::AppState;
use anyhow::Result;
use base64::{Engine, engine::general_purpose::STANDARD as B64};
use kybern_protocol::{methods::*, *};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet, HashSet},
    path::Path,
    sync::Arc,
};

/// The registers: checkout → newest envelope. `Store::space_replica_clear` drops them with the network.
const KEY: &str = "network.project_logos.v1";
/// The logos of this machine's own projects.
const LOCAL: &str = "projects.logos.v1";
const FIELD: &str = "project_logo";
/// Most registers kept and exchanged, and the largest body of one (a group names every repository in it).
const MAX_REGISTERS: usize = 4096;
const MAX_BODY: usize = 65536;

type Registers = BTreeMap<String, OpEnvelope>;
type Checkout = (MachineId, ProjectId);
/// Which of two registers is newer: clock, signer, id.
type Stamp = (u64, String, String);

/// The content hashes of a logo's pictures.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Images {
    light: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    dark: Option<String>,
}

/// A register's value. No `logo`: it was taken away.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Value {
    project: SpaceProject,
    #[serde(default)]
    logo: Option<Images>,
}

fn field(e: &OpEnvelope) -> Result<(SpaceField, Value)> {
    let f: SpaceField = serde_json::from_str(&e.body)?;
    let value = serde_json::from_value(f.value.clone())?;
    Ok((f, value))
}

fn stamp(e: &OpEnvelope) -> Stamp {
    (field(e).map(|(f, _)| f.lamport).unwrap_or(0), e.signer.clone(), e.id.clone())
}

/// The registers of the network this machine is in.
fn load(state: &AppState) -> Result<Registers> {
    let Some(m) = spaces::active(state) else { return Ok(Registers::new()) };
    let projection = m.projection();
    let mut all: Registers = state.store.meta_get(KEY)?.map(|s| serde_json::from_str(&s)).transpose()?.unwrap_or_default();
    all.retain(|_, e| {
        field(e)
            .is_ok_and(|(f, _)| projection.network_id.as_ref() == Some(&f.network_id) || projection.merged_networks.contains(&f.network_id))
    });
    Ok(all)
}

fn save(state: &AppState, registers: &Registers) -> Result<()> {
    state.store.meta_set(KEY, &serde_json::to_string(registers)?)
}

fn load_local(state: &AppState) -> Result<BTreeMap<ProjectId, Images>> {
    Ok(state.store.meta_get(LOCAL)?.map(|s| serde_json::from_str(&s)).transpose()?.unwrap_or_default())
}

fn save_local(state: &AppState, local: &BTreeMap<ProjectId, Images>) -> Result<()> {
    state.store.meta_set(LOCAL, &serde_json::to_string(local)?)
}

fn me(state: &AppState) -> MachineId {
    spaces::active(state).map(Membership::machine_id).unwrap_or_else(|| state.environment_id.clone())
}

/// What the registers say about each checkout they reach: its logo, or that it has none.
fn resolve(registers: &Registers, checkouts: &[SpaceProject]) -> BTreeMap<Checkout, Option<Images>> {
    let mut out: BTreeMap<Checkout, (Stamp, Option<Images>)> = BTreeMap::new();
    if registers.is_empty() {
        return BTreeMap::new();
    }
    let known: BTreeMap<String, &SpaceProject> = checkouts.iter().map(|p| (spaces::project_entity(p), p)).collect();
    let mut all: Vec<About<()>> = checkouts.iter().map(|p| (p.clone(), (), Default::default())).collect();
    let mut said = Vec::new();
    for (entity, e) in registers {
        let Ok((_, value)) = field(e) else { continue };
        // The checkout as it is now: a group may have other repositories than when it got its logo.
        let project = known.get(entity).map_or_else(|| value.project.clone(), |p| (*p).clone());
        if !known.contains_key(entity) {
            all.push((project.clone(), (), Default::default()));
        }
        said.push((project, stamp(e), value.logo));
    }
    for (project, stamp, logo) in said {
        for (checkout, (), _) in spaces::matches_for(&project, &all) {
            let entry = out.entry((checkout.machine_id.clone(), checkout.project_id)).or_insert_with(|| (stamp.clone(), logo.clone()));
            if stamp > entry.0 {
                *entry = (stamp.clone(), logo.clone());
            }
        }
    }
    out.into_iter().map(|(checkout, (_, logo))| (checkout, logo)).collect()
}

/// Bring this machine's own logos and the registers together: one nobody in the network has said anything about goes
/// out at clock zero, below every choice made there; for the others the registers decide.
fn settle(state: &AppState) -> Result<()> {
    let Some(m) = spaces::active(state) else { return Ok(()) };
    let mut registers = load(state)?;
    let mut local = load_local(state)?;
    if registers.is_empty() && local.is_empty() {
        return Ok(());
    }
    let checkouts = spaces::checkouts(state)?;
    let said = resolve(&registers, &checkouts);
    let me = m.machine_id();
    let before = local.clone();
    let mut wrote = false;
    for project in checkouts.iter().filter(|p| p.machine_id == me) {
        match said.get(&(me.clone(), project.project_id)) {
            Some(Some(logo)) => {
                local.insert(project.project_id, logo.clone());
            }
            Some(None) => {
                local.remove(&project.project_id);
            }
            None => {
                if let Some(logo) = local.get(&project.project_id) {
                    wrote |= write(m, &mut registers, 0, project.clone(), Some(logo.clone()))?;
                }
            }
        }
    }
    if local != before {
        save_local(state, &local)?;
    }
    if wrote {
        save(state, &registers)?;
    }
    Ok(())
}

/// Sign one register. False when there is no room for another.
fn write(m: &Membership, registers: &mut Registers, clock: u64, project: SpaceProject, logo: Option<Images>) -> Result<bool> {
    let entity = spaces::project_entity(&project);
    if !registers.contains_key(&entity) && registers.len() >= MAX_REGISTERS {
        return Ok(false);
    }
    let e = spaces::seal(m, clock, entity.clone(), FIELD, serde_json::to_value(Value { project, logo })?)?;
    anyhow::ensure!(e.body.len() <= MAX_BODY, "A project logo register is too large");
    registers.insert(entity, e);
    Ok(true)
}

fn changed(state: &AppState) {
    state.network.notify_utility(PROJECTS_LOGOS_CHANGED_NOTIFICATION, serde_json::json!({}));
}

/// `projects.logos`.
pub async fn list(state: &AppState) -> Result<ProjectsLogosResult> {
    let _guard = state.network.logos_lock.lock().await;
    listed(state)
}

fn listed(state: &AppState) -> Result<ProjectsLogosResult> {
    let me = me(state);
    let mut all: BTreeMap<Checkout, Option<Images>> =
        load_local(state)?.into_iter().map(|(id, logo)| ((me.clone(), id), Some(logo))).collect();
    let registers = load(state)?;
    if !registers.is_empty() {
        all.extend(resolve(&registers, &spaces::checkouts(state)?));
    }
    let mut logos = Vec::new();
    for ((machine_id, project_id), logo) in all {
        let Some(logo) = logo else { continue };
        let Some(asset_id) = spaces::install_image(state, &logo.light, "project-logo.png")? else { continue };
        let dark_asset_id = logo.dark.map(|dark| spaces::install_image(state, &dark, "project-logo.png")).transpose()?.flatten();
        logos.push(ProjectLogo { machine_id, project_id, asset_id, dark_asset_id });
    }
    Ok(ProjectsLogosResult { logos })
}

/// `projects.logos.find`: the logos in a project's files on this machine. A project whose folder is gone has none.
pub async fn find(state: &AppState, project_id: ProjectId) -> Result<ProjectsLogosFindResult, RpcError> {
    let project = state.store.project_get(project_id).map_err(RpcError::internal)?.ok_or_else(|| RpcError::not_found("project"))?;
    let folder = Path::new(&project.path);
    let own = |shallow| search::Root { label: String::new(), dir: folder.to_path_buf(), shallow };
    let mut roots = vec![own(project.kind == ProjectKind::Group)];
    roots.extend(
        project
            .members
            .iter()
            .map(|member| (member, member_dir(folder, &member.path)))
            .filter(|(_, dir)| dir != folder)
            .map(|(member, dir)| search::Root { label: member.path.clone(), dir, shallow: false }),
    );
    let found = tokio::task::spawn_blocking(move || search::find(&roots, &project.name)).await.map_err(RpcError::internal)?;
    let logos = found
        .into_iter()
        .map(|found| {
            Ok(FoundLogo {
                path: found.path,
                asset_id: spaces::logo_id(&spaces::image_hash(&found.derived.logo.light))?,
                image: B64.encode(&found.derived.logo.light),
                dark_image: found.derived.logo.dark.map(|dark| B64.encode(dark)),
            })
        })
        .collect::<Result<_>>()
        .map_err(RpcError::internal)?;
    Ok(ProjectsLogosFindResult { logos })
}

fn unreadable() -> RpcError {
    RpcError::invalid_params("Project logos must be PNG, JPEG, WebP, ICO or SVG pictures up to 2 MB.")
}

/// Keep the pictures of a new logo, whatever they came from.
async fn prepare(state: &AppState, source: ProjectLogoSource) -> Result<Images, RpcError> {
    let logo = match source {
        ProjectLogoSource::Upload { asset_id } => {
            let info = state.store.asset_get(asset_id).map_err(RpcError::internal)?.ok_or_else(unreadable)?;
            if info.size > crate::project_logo::MAX_BYTES {
                return Err(unreadable());
            }
            let file = state.paths.assets.join(info.id.to_string());
            tokio::task::spawn_blocking(move || std::fs::read(file).ok().and_then(|bytes| derive::derive(&bytes)).map(|d| d.logo))
                .await
                .map_err(RpcError::internal)?
                .ok_or_else(unreadable)?
        }
        ProjectLogoSource::Found { image, dark_image } => {
            let picture = |data: String| B64.decode(data).ok().and_then(|bytes| derive::accept(&bytes)).ok_or_else(unreadable);
            derive::Logo { light: picture(image)?, dark: dark_image.map(picture).transpose()? }
        }
    };
    let keep = |bytes: &[u8]| spaces::keep_image(state, bytes).map_err(RpcError::internal);
    Ok(Images { light: keep(&logo.light)?, dark: logo.dark.as_deref().map(keep).transpose()? })
}

/// `projects.logos.set`: give a project a logo, or take it away, on every machine.
pub async fn set(state: &AppState, p: ProjectsLogosSetParams) -> Result<ProjectsLogosResult, RpcError> {
    if is_free_chat_project(p.project.project_id) {
        return Err(RpcError::invalid_params("Free chat has no logo."));
    }
    let logo = match p.logo {
        Some(source) => Some(prepare(state, source).await?),
        None => None,
    };
    let answer = {
        let _guard = state.network.logos_lock.lock().await;
        let me = me(state);
        let own = state.store.project_get(p.project.project_id).map_err(RpcError::internal)?.is_some();
        if let Some(m) = spaces::active(state) {
            if !m.is_member(&p.project.machine_id) {
                return Err(RpcError::invalid_params("The project belongs to a machine outside this network."));
            }
            // The daemon's own word for its projects; a client's for another machine's.
            let project = spaces::checkouts(state)
                .map_err(RpcError::internal)?
                .into_iter()
                .find(|c| c.machine_id == p.project.machine_id && c.project_id == p.project.project_id)
                .unwrap_or(p.project);
            let mut registers = load(state).map_err(RpcError::internal)?;
            let clock = registers.values().map(|e| stamp(e).0).max().unwrap_or(0).saturating_add(1);
            if !write(m, &mut registers, clock, project, logo).map_err(RpcError::internal)? {
                return Err(RpcError::internal("no room for another project logo"));
            }
            save(state, &registers).and_then(|()| settle(state)).map_err(RpcError::internal)?;
        } else {
            if !own || p.project.machine_id != me {
                return Err(RpcError::not_found("project"));
            }
            let mut local = load_local(state).map_err(RpcError::internal)?;
            match logo {
                Some(logo) => local.insert(p.project.project_id, logo),
                None => local.remove(&p.project.project_id),
            };
            save_local(state, &local).map_err(RpcError::internal)?;
        }
        listed(state).map_err(RpcError::internal)?
    };
    changed(state);
    gossip(state, None);
    Ok(answer)
}

/// Validate and keep the newer of each incoming register. Returns whether anything changed.
fn merge(state: &AppState, registers: &mut Registers, incoming: &[OpEnvelope]) -> Result<bool> {
    anyhow::ensure!(incoming.len() <= MAX_REGISTERS, "Too many project logos");
    let m = spaces::active(state).ok_or_else(|| anyhow::anyhow!("No network"))?;
    let projection = m.projection();
    let mut changed = false;
    for e in incoming {
        anyhow::ensure!(e.body.len() <= MAX_BODY && e.id == ops::op_id(&e.body), "Invalid project logo hash or size");
        let (f, value) = field(e)?;
        anyhow::ensure!(f.field == FIELD && f.lamport < i64::MAX as u64, "Invalid project logo field");
        anyhow::ensure!(
            f.entity == spaces::project_entity(&value.project)
                && !is_free_chat_project(value.project.project_id)
                && value.project.previous_machine_ids.len() <= 256,
            "Invalid project logo register"
        );
        for hash in value.logo.iter().flat_map(|logo| std::iter::once(&logo.light).chain(&logo.dark)) {
            spaces::logo_id(hash)?;
        }
        anyhow::ensure!(
            projection.network_id.as_ref() == Some(&f.network_id) || projection.merged_networks.contains(&f.network_id),
            "Foreign project logo network"
        );
        let signer = projection.entry(&e.signer).ok_or_else(|| anyhow::anyhow!("Project logo signer is not a member"))?;
        keys::verify_signature(&signer.descriptor.signing_key, &spaces::input(&e.body), &B64.decode(&e.signature)?)?;
        if !registers.contains_key(&f.entity) && registers.len() >= MAX_REGISTERS {
            continue;
        }
        if registers.get(&f.entity).is_none_or(|old| stamp(old) < stamp(e)) {
            registers.insert(f.entity, e.clone());
            changed = true;
        }
    }
    Ok(changed)
}

/// Take in what another machine sent. Returns the registers as they are then, and whether anything was new.
async fn take(state: &AppState, incoming: &[OpEnvelope]) -> Result<(Registers, bool)> {
    let _guard = state.network.logos_lock.lock().await;
    settle(state)?;
    let mut registers = load(state)?;
    let new = merge(state, &mut registers, incoming)?;
    if new {
        save(state, &registers)?;
        settle(state)?;
    }
    Ok((load(state)?, new))
}

fn ids_of(registers: &Registers) -> Vec<String> {
    registers.values().map(|e| e.id.clone()).collect()
}

/// `peer.project_logos.sync`: take the caller's registers, answer with the ones it lacks.
pub async fn serve(state: &AppState, link: &Arc<PeerLink>, p: PeerSpacesSyncParams) -> Result<PeerSpacesSyncResult, RpcError> {
    if p.ids.len() > MAX_REGISTERS {
        return Err(RpcError::invalid_params("Too many project logos"));
    }
    let (registers, new) = take(state, &p.fields).await.map_err(RpcError::invalid_params)?;
    if new {
        let (state, from) = (state.clone(), link.machine_id.clone());
        tokio::spawn(async move { received(&state, &from).await });
    }
    let ids = ids_of(&registers);
    let digest = ops::digest_of(&ids);
    let theirs: HashSet<&String> = p.ids.iter().collect();
    let fields = if digest == p.digest { Vec::new() } else { registers.into_values().filter(|e| !theirs.contains(&e.id)).collect() };
    Ok(PeerSpacesSyncResult { digest, ids, fields })
}

/// Exchange registers with one machine: one call when both hold the same, two when they differ. Pictures still missing
/// are asked for again either way.
pub async fn sync(state: &AppState, link: &Arc<PeerLink>) {
    if !effective_scopes(&state.network, link).contains(&Scope::MachinePeer)
        || !state
            .network
            .peers
            .status(&link.machine_id)
            .presence
            .is_some_and(|p| p.features.iter().any(|f| f == features::PROJECT_LOGOS_V1))
    {
        return;
    }
    let Ok((registers, _)) = take(state, &[]).await else { return };
    let ids = ids_of(&registers);
    let digest = ops::digest_of(&ids);
    let ask = PeerSpacesSyncParams { digest: digest.clone(), ids, fields: Vec::new() };
    let Ok(answer) = link.call::<PeerProjectLogosSync>(ask).await else { return };
    if answer.digest != digest {
        let (registers, new) = match take(state, &answer.fields).await {
            Ok(taken) => taken,
            Err(error) => {
                tracing::warn!(machine = %link.machine_id, %error, "a machine sent project logos this one does not take");
                return;
            }
        };
        let theirs: HashSet<&String> = answer.ids.iter().collect();
        let lacking: Vec<OpEnvelope> = registers.values().filter(|e| !theirs.contains(&e.id)).cloned().collect();
        if !lacking.is_empty() {
            let ids = ids_of(&registers);
            let _ = link.call::<PeerProjectLogosSync>(PeerSpacesSyncParams { digest: ops::digest_of(&ids), ids, fields: lacking }).await;
        }
        if new {
            received(state, &link.machine_id).await;
            return;
        }
    }
    if fetch(state).await {
        changed(state);
    }
}

/// New registers came from `from`: show them, get their pictures, and pass them on.
async fn received(state: &AppState, from: &str) {
    changed(state);
    if fetch(state).await {
        changed(state);
    }
    gossip(state, Some(from));
}

/// Get the pictures of every logo that is still in use anywhere. True when one came.
async fn fetch(state: &AppState) -> bool {
    let Ok(registers) = load(state) else { return false };
    let hashes: BTreeSet<String> =
        registers.values().filter_map(|e| field(e).ok()?.1.logo).flat_map(|logo| std::iter::once(logo.light).chain(logo.dark)).collect();
    let mut came = false;
    for hash in hashes {
        came |= spaces::fetch_image(state, &hash, features::PROJECT_LOGOS_V1).await;
    }
    came
}

fn gossip(state: &AppState, except: Option<&str>) {
    for link in state.network.peers.links().into_iter().filter(|link| Some(link.machine_id.as_str()) != except) {
        let state = state.clone();
        tokio::spawn(async move { Box::pin(sync(&state, &link)).await });
    }
}

#[cfg(test)]
#[path = "project_logos_tests.rs"]
mod tests;
