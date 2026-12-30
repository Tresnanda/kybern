//! Attachments that travel with a composer send queued for a machine that is away (#446).
//!
//! * **Queue.** The client uploads a draft's attachments to the machine the user is at while the target is
//!   away, so the queued `thread_create` / `thread_send` names assets in this machine's `assets/` (the same
//!   store `POST /assets` and the media boundary write). The outbox payload carries only their ids, never
//!   the bytes: `outbox.list` and `outbox.changed` stay small. [`check_queued`] caps what one item keeps at
//!   [`MAX_ASSET_BYTES`], the upload limit.
//! * **Delivery.** Before the outbox worker delivers the send, [`carry`] streams each attachment this machine
//!   holds to the target with `peer.asset.put`, in chunks, under the same id; the send then names assets the
//!   target has. An attachment this machine doesn't hold (uploaded to the target directly) goes as it is.
//!   A target without `assets.push.v1` gets the send alone and refuses it in words, as before.
//! * **Target.** [`serve`] stages the bytes in `assets/.<id>.part` (the storage sweep removes an abandoned
//!   one), checks size and SHA-256 at the last byte, and only then moves the file in and records the asset.
//!   A repeated delivery finds the asset and answers at once.

use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use chrono::Utc;
use futures::future::BoxFuture;
use kybern_protocol::methods::{
    ASSET_PUT_CHUNK_BYTES, AssetInfo, BoxAssetPut, MAX_ASSET_BYTES, Method, PeerAssetPut, PeerAssetPutParams, PeerAssetPutResult,
};
use kybern_protocol::network::features;
use kybern_protocol::*;
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::orchestrator::remote_delegation::{CallFailure, Delivery, RemoteHub};
use crate::sandbox::link::{Link, LinkError};
use crate::state::AppState;

/// The attachments and pictures of elements that `message` names that this machine holds: their records and files.
fn held(state: &AppState, message: &UserMessage) -> Vec<(AssetInfo, PathBuf)> {
    let mut seen = std::collections::HashSet::new();
    message
        .parts
        .iter()
        .filter_map(|part| match part {
            ContentPart::Attachment { asset_id, .. } => Some(*asset_id),
            ContentPart::Mention { path, .. } => crate::chips::anchor_picture(path),
            _ => None,
        })
        .filter(|asset_id| seen.insert(*asset_id))
        .filter_map(|asset_id| {
            let info = state.store.asset_get(asset_id).ok().flatten()?;
            let path = state.paths.assets.join(asset_id.to_string());
            path.is_file().then_some((info, path))
        })
        .collect()
}

/// The message a queued composer send carries, if it has one.
fn message_of(kind: OutboxKind, payload: &Value) -> Option<UserMessage> {
    match kind {
        OutboxKind::ThreadCreate | OutboxKind::ThreadSend => serde_json::from_value(payload.get("message")?.clone()).ok(),
        _ => None,
    }
}

/// `outbox.enqueue`: a send keeps at most [`MAX_ASSET_BYTES`] of attachments here while its machine is away.
pub fn check_queued(state: &AppState, kind: OutboxKind, payload: &Value) -> Result<(), RpcError> {
    let Some(message) = message_of(kind, payload) else { return Ok(()) };
    let bytes: u64 = held(state, &message).iter().map(|(info, _)| info.size).sum();
    if bytes <= MAX_ASSET_BYTES {
        return Ok(());
    }
    let mb = MAX_ASSET_BYTES / (1024 * 1024);
    let problem =
        Problem::new(ProblemKind::InvalidInput, format!("{bytes} bytes of attachments; a queued send keeps at most {MAX_ASSET_BYTES}"))
            .with_subject(ATTACHMENTS_TOO_LARGE)
            .with_copy(
                format!("Attachments over {mb} MB can't wait here"),
                "Keep Kybern open and they go when the machine is back, or send fewer files.",
            );
    Err(RpcError::invalid_params(format!("attachments over {mb} MB can't be queued for a machine that is away")).with_problem(&problem))
}

/// What clients key the over-the-limit copy on (`packages/kybern-client/src/problems.ts`).
pub const ATTACHMENTS_TOO_LARGE: &str = "queued_attachments";

/// Send the attachments of a queued `thread_create` / `thread_send` that this machine holds to its target.
/// `Err` is how the delivery ends instead (a retry while the target is away).
pub async fn carry(state: &AppState, hub: &dyn RemoteHub, item: &OutboxItem) -> Result<(), Delivery> {
    let Some(message) = message_of(item.kind, &item.payload) else { return Ok(()) };
    let assets = held(state, &message);
    if assets.is_empty() {
        return Ok(());
    }
    // An older target can't take them: the send goes alone, and the target says which attachment it lacks.
    let supported = hub
        .target(&item.target)
        .and_then(|target| target.features)
        .is_none_or(|features| features.iter().any(|feature| feature == features::ASSETS_PUSH_V1));
    if !supported {
        return Ok(());
    }
    for (info, path) in assets {
        put(hub, &item.target, &info, &path).await.map_err(|failure| match failure {
            CallFailure::Offline(reason) => Delivery::Retry(reason),
            CallFailure::Gone(reason) => Delivery::Failed(reason),
            CallFailure::Remote(error) => Delivery::Failed(format!("{} didn't reach the machine: {}", info.name, error.message)),
        })?;
    }
    Ok(())
}

/// Send the attachments of a message to the box of a sandbox thread, ahead of the message.
pub async fn carry_to_box(state: &AppState, link: &Link, message: &UserMessage) -> Result<(), LinkError> {
    for (info, path) in held(state, message) {
        let call = |params| Box::pin(async move { link.call_typed::<BoxAssetPut>(&params).await }) as _;
        stream(&info, &path, LinkError::Refused, call).await?;
    }
    Ok(())
}

async fn put(hub: &dyn RemoteHub, target: &str, info: &AssetInfo, path: &Path) -> Result<(), CallFailure> {
    let call = |params: PeerAssetPutParams| {
        Box::pin(async move {
            let answer = hub.call(target, PeerAssetPut::NAME, serde_json::to_value(params).unwrap_or(Value::Null)).await?;
            serde_json::from_value::<PeerAssetPutResult>(answer)
                .map_err(|error| CallFailure::Remote(RpcError::internal(format!("unreadable answer: {error}"))))
        }) as _
    };
    stream(info, path, CallFailure::Remote, call).await
}

/// Stream one asset, from wherever the target says it is.
async fn stream<'a, E>(
    info: &AssetInfo,
    path: &Path,
    failed: impl Fn(RpcError) -> E,
    call: impl Fn(PeerAssetPutParams) -> BoxFuture<'a, Result<PeerAssetPutResult, E>>,
) -> Result<(), E> {
    let local = |error: std::io::Error| failed(RpcError::internal(format!("read {}: {error}", info.name)));
    // A target may lose some of what it held, but not over and over.
    let mut calls = 2 * info.size / ASSET_PUT_CHUNK_BYTES as u64 + 8;
    let sha256 = {
        let path = path.to_path_buf();
        tokio::task::spawn_blocking(move || file_sha256(&path))
            .await
            .map_err(|error| local(std::io::Error::other(error)))?
            .map_err(local)?
    };
    let mut offset = 0u64;
    loop {
        let chunk = {
            let (path, at) = (path.to_path_buf(), offset);
            tokio::task::spawn_blocking(move || read_chunk(&path, at))
                .await
                .map_err(|error| local(std::io::Error::other(error)))?
                .map_err(local)?
        };
        let params = PeerAssetPutParams {
            asset_id: info.id,
            name: info.name.clone(),
            media_type: info.media_type.clone(),
            size: info.size,
            sha256: sha256.clone(),
            offset,
            data: B64.encode(&chunk),
        };
        let have = call(params).await?.have;
        if have >= info.size {
            return Ok(());
        }
        // The target holds this much: carry on from there (fewer bytes than sent means it lost some).
        if have == offset && chunk.is_empty() {
            return Err(failed(RpcError::internal("the file is shorter than its record")));
        }
        calls -= 1;
        if calls == 0 {
            return Err(failed(RpcError::internal("the file didn't arrive")));
        }
        offset = have;
    }
}

fn read_chunk(path: &Path, offset: u64) -> std::io::Result<Vec<u8>> {
    let mut file = std::fs::File::open(path)?;
    file.seek(SeekFrom::Start(offset))?;
    let mut chunk = Vec::with_capacity(ASSET_PUT_CHUNK_BYTES);
    file.take(ASSET_PUT_CHUNK_BYTES as u64).read_to_end(&mut chunk)?;
    Ok(chunk)
}

fn file_sha256(path: &Path) -> std::io::Result<String> {
    let mut file = std::fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 256 * 1024];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hex(&hasher.finalize()))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

// ---- the target ----

/// `peer.asset.put`: store a chunk; at the last byte, check the whole file and record the asset.
pub fn serve(state: &AppState, params: PeerAssetPutParams) -> Result<PeerAssetPutResult, RpcError> {
    if params.size > MAX_ASSET_BYTES {
        return Err(RpcError::invalid_params(format!("attachments are limited to {} MB", MAX_ASSET_BYTES / (1024 * 1024))));
    }
    let assets = &state.paths.assets;
    let path = assets.join(params.asset_id.to_string());
    if state.store.asset_get(params.asset_id).map_err(RpcError::internal)?.is_some() && path.is_file() {
        return Ok(PeerAssetPutResult { have: params.size });
    }
    let data = B64.decode(params.data.as_bytes()).map_err(RpcError::invalid_params)?;
    if data.len() > ASSET_PUT_CHUNK_BYTES {
        return Err(RpcError::invalid_params("chunk too large"));
    }
    std::fs::create_dir_all(assets).map_err(RpcError::internal)?;
    let part = assets.join(format!(".{}.part", params.asset_id));
    let mut file =
        std::fs::OpenOptions::new().create(true).truncate(false).read(true).write(true).open(&part).map_err(RpcError::internal)?;
    let held = file.metadata().map_err(RpcError::internal)?.len();
    // A chunk past what is held can't be placed: say where to start.
    if params.offset > held {
        return Ok(PeerAssetPutResult { have: held });
    }
    let end = params.offset + data.len() as u64;
    if end > params.size {
        return Err(RpcError::invalid_params("the chunk runs past the asset's size"));
    }
    file.set_len(params.offset).map_err(RpcError::internal)?;
    file.seek(SeekFrom::Start(params.offset)).map_err(RpcError::internal)?;
    file.write_all(&data).map_err(RpcError::internal)?;
    if end < params.size {
        return Ok(PeerAssetPutResult { have: end });
    }
    file.sync_all().map_err(RpcError::internal)?;
    drop(file);
    let sha256 = file_sha256(&part).map_err(RpcError::internal)?;
    if !sha256.eq_ignore_ascii_case(&params.sha256) {
        let _ = std::fs::remove_file(&part);
        return Err(RpcError::invalid_params(format!("{} arrived damaged; it will be sent again", params.name)));
    }
    std::fs::rename(&part, &path).map_err(RpcError::internal)?;
    let info =
        AssetInfo { id: params.asset_id, name: params.name, media_type: params.media_type, size: params.size, created_at: Utc::now() };
    if state.store.asset_get(info.id).map_err(RpcError::internal)?.is_none() {
        state.store.asset_insert(&info).map_err(RpcError::internal)?;
    }
    Ok(PeerAssetPutResult { have: params.size })
}
