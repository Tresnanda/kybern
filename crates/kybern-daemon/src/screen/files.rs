//! The routes of a screen's ticket: its stream, and the files that a person drops on it. A sandbox thread's home machine passes
//! both on to the box ([`crate::sandbox::http`]), so a client never learns the box's address.
//!
//! A dropped file goes to the downloads folder there, which is where a browser and a file manager look first.

use std::path::{Path as FilePath, PathBuf};

use axum::Json;
use axum::body::Body;
use axum::extract::ws::WebSocketUpgrade;
use axum::extract::{DefaultBodyLimit, Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse as _, Response};
use axum::routing::{get, post};
use futures::StreamExt as _;
use serde::{Deserialize, Serialize};
use tokio::io::AsyncWriteExt as _;

use super::Wish;
use crate::previews::tickets::TicketKind;
use crate::state::AppState;

/// One dropped file.
pub const LARGEST_FILE: u64 = 2 * 1024 * 1024 * 1024;
/// What stays free on the box's disk.
const KEEP_FREE: u64 = 1024 * 1024 * 1024;

pub fn routes() -> axum::Router<AppState> {
    let file = post(file).options(crate::http::asset_preflight).layer(DefaultBodyLimit::disable());
    axum::Router::new().route("/screen/{ticket}/stream", get(stream)).route("/screen/{ticket}/file", file)
}

async fn stream(
    State(state): State<AppState>,
    Path(ticket): Path<String>,
    Query(wish): Query<Wish>,
    uri: axum::http::Uri,
    socket: WebSocketUpgrade,
) -> Response {
    let Some(info) = state.previews.lookup(&ticket) else { return StatusCode::NOT_FOUND.into_response() };
    let Some(thread_id) = info.thread_id else { return StatusCode::NOT_FOUND.into_response() };
    // Everything that a client sends is small.
    let socket = socket.max_message_size(512 * 1024);
    match info.kind {
        TicketKind::Screen { .. } => socket.on_upgrade(move |socket| super::serve(state, thread_id, ticket, wish, socket)),
        TicketKind::BoxScreen { .. } => {
            let path = uri.path_and_query().map(|path| path.as_str().to_owned()).unwrap_or_default();
            crate::sandbox::http::screen(state, thread_id, ticket, path, socket).await
        }
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

#[derive(Debug, Deserialize)]
struct FileQuery {
    name: String,
}

#[derive(Debug, Serialize, Deserialize)]
struct Dropped {
    /// What it is called there. Another file may have had its name.
    name: String,
}

async fn file(
    State(state): State<AppState>,
    Path(ticket): Path<String>,
    Query(query): Query<FileQuery>,
    uri: axum::http::Uri,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let origin = crate::http::allowed_asset_origin(&headers);
    let info = state.previews.lookup(&ticket);
    let response = match info.as_ref().map(|info| (&info.kind, info.thread_id)) {
        Some((TicketKind::Screen { control: true }, Some(_))) => match keep(&downloads(&state), &query.name, body).await {
            Ok(name) => {
                state.screens.person_was_here();
                Json(Dropped { name }).into_response()
            }
            Err(status) => status.into_response(),
        },
        Some((TicketKind::BoxScreen { control: true }, Some(thread_id))) => {
            let path = uri.path_and_query().map(|path| path.as_str().to_owned()).unwrap_or_default();
            crate::sandbox::http::screen_file(&state, thread_id, &path, body).await
        }
        Some((TicketKind::Screen { .. } | TicketKind::BoxScreen { .. }, _)) => StatusCode::FORBIDDEN.into_response(),
        _ => StatusCode::NOT_FOUND.into_response(),
    };
    crate::http::with_asset_cors(response, origin)
}

fn downloads(state: &AppState) -> PathBuf {
    if cfg!(test) {
        return state.paths.root.join("downloads");
    }
    let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(std::env::temp_dir);
    home.join("Downloads")
}

/// Write the file under its own name, or the next free one, and say which. Half a file is never left there.
async fn keep(folder: &FilePath, name: &str, body: Body) -> Result<String, StatusCode> {
    let wrong = |_: std::io::Error| StatusCode::INTERNAL_SERVER_ERROR;
    let name = plain(name).ok_or(StatusCode::BAD_REQUEST)?;
    tokio::fs::create_dir_all(folder).await.map_err(wrong)?;
    let part = folder.join(format!(".{}.part", uuid::Uuid::now_v7()));
    let write = async {
        let mut file = tokio::fs::OpenOptions::new().write(true).create_new(true).open(&part).await.map_err(wrong)?;
        let (mut chunks, mut size) = (body.into_data_stream(), 0u64);
        let free = crate::storage::disk_space(folder).map_or(u64::MAX, |(free, _)| free.saturating_sub(KEEP_FREE));
        while let Some(chunk) = chunks.next().await {
            let chunk = chunk.map_err(|_| StatusCode::BAD_REQUEST)?;
            size += chunk.len() as u64;
            if size > LARGEST_FILE {
                return Err(StatusCode::PAYLOAD_TOO_LARGE);
            }
            if size > free {
                return Err(StatusCode::INSUFFICIENT_STORAGE);
            }
            file.write_all(&chunk).await.map_err(wrong)?;
        }
        file.flush().await.map_err(wrong)?;
        let (stem, ending) = name.rsplit_once('.').filter(|(stem, _)| !stem.is_empty()).unwrap_or((&name, ""));
        for number in 0..1000 {
            let next = match (number, ending) {
                (0, _) => name.clone(),
                (_, "") => format!("{stem} ({number})"),
                _ => format!("{stem} ({number}).{ending}"),
            };
            // A link is made only where nothing is, so no file is ever replaced.
            match tokio::fs::hard_link(&part, folder.join(&next)).await {
                Ok(()) => return Ok(next),
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(_) => return Err(StatusCode::INTERNAL_SERVER_ERROR),
            }
        }
        Err(StatusCode::CONFLICT)
    };
    let kept = write.await;
    let _ = tokio::fs::remove_file(&part).await;
    kept
}

/// The last part of a name, when it is one a file can have.
fn plain(name: &str) -> Option<String> {
    let name = name.rsplit(['/', '\\']).next()?.trim();
    let fine = !name.is_empty() && name.len() <= 200 && !name.starts_with('.') && !name.chars().any(char::is_control);
    fine.then(|| name.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_dropped_file_stays_in_the_folder_and_replaces_nothing() {
        let folder = std::env::temp_dir().join(format!("kybern-drop-{}", uuid::Uuid::now_v7()));
        let drop = |name: &'static str, text: &'static str| {
            let folder = folder.clone();
            async move { keep(&folder, name, Body::from(text)).await }
        };
        assert_eq!(drop("a.txt", "one").await.as_deref(), Ok("a.txt"));
        assert_eq!(drop("a.txt", "two").await.as_deref(), Ok("a (1).txt"));
        assert_eq!(drop("../../b.txt", "three").await.as_deref(), Ok("b.txt"));
        assert_eq!(std::fs::read_to_string(folder.join("a.txt")).unwrap(), "one");
        for refused in ["", "..", ".bashrc", "a/", "x\u{0}y"] {
            assert_eq!(drop(refused, "").await, Err(StatusCode::BAD_REQUEST), "{refused:?}");
        }
        assert_eq!(std::fs::read_dir(&folder).unwrap().count(), 3, "nothing half written is left");
        std::fs::remove_dir_all(folder).unwrap();
    }
}
