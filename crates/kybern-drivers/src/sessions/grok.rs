use super::*;

/// `grok agent stdio`, past `initialize`, with what that answered. No sign-in is needed yet.
pub(super) async fn connect(context: &ProbeContext) -> Result<(ReadRpc, Value)> {
    let mut cmd = command(ProviderKind::Cursor, context)?;
    crate::grok::apply_environment(&mut cmd, &context.env);
    cmd.args(["--no-auto-update", "agent", "stdio"]);
    let mut rpc = ReadRpc::spawn_acp(cmd)?;
    let (init, _) = rpc
        .call(
            "initialize",
            json!({"protocolVersion":1,"clientCapabilities":{},"clientInfo":{"name":"kybern","version":env!("CARGO_PKG_VERSION")}}),
        )
        .await?;
    if init.pointer("/agentCapabilities/sessionCapabilities/list").is_none() {
        return Err(DriverError::Unsupported("This Grok Build can't list saved sessions. Update it and try again.".into()));
    }
    Ok((rpc, init))
}

fn summary(value: &Value) -> Option<SavedSession> {
    Some(SavedSession {
        provider: ProviderKind::Cursor,
        id: value["sessionId"].as_str()?.into(),
        title: title(value["title"].as_str().unwrap_or("Untitled session")),
        cwd: value["cwd"].as_str()?.into(),
        updated_at: timestamp(&value["updatedAt"]).unwrap_or_else(Utc::now),
        model: None,
        thread_id: None,
    })
}

async fn page(rpc: &mut ReadRpc, context: &ProbeContext, cursor: Option<&str>) -> Result<SessionsListResult> {
    let mut params = json!({"cursor":cursor});
    if let Some(cwd) = &context.cwd {
        params["cwd"] = json!(cwd);
    }
    let (value, _) = rpc.call("session/list", params).await?;
    Ok(SessionsListResult {
        sessions: value["sessions"].as_array().into_iter().flatten().filter_map(summary).collect(),
        next_cursor: value["nextCursor"].as_str().map(str::to_string),
    })
}

pub(super) async fn list(context: &ProbeContext, cursor: Option<&str>, query: &str) -> Result<SessionsListResult> {
    let (mut rpc, _) = connect(context).await?;
    list_with(&mut rpc, context, cursor, query).await
}

pub(super) async fn list_with(rpc: &mut ReadRpc, context: &ProbeContext, cursor: Option<&str>, query: &str) -> Result<SessionsListResult> {
    let mut cursor = cursor.map(str::to_string);
    let mut sessions = Vec::new();
    let mut seen = HashSet::new();
    loop {
        let result = page(rpc, context, cursor.as_deref()).await?;
        sessions.extend(result.sessions.into_iter().filter(|s| matches_query(s, query)));
        cursor = result.next_cursor;
        if sessions.len() >= PAGE_SIZE || cursor.is_none() {
            break;
        }
        if !seen.insert(cursor.clone()) {
            return Err(DriverError::Protocol("Grok Build repeated a session page. Refresh and try again.".into()));
        }
    }
    Ok(SessionsListResult { sessions, next_cursor: cursor })
}

pub(super) async fn read(context: &ProbeContext, id: &str) -> Result<SessionHistory> {
    let (mut rpc, _) = connect(context).await?;
    read_with(&mut rpc, context, id, None).await
}

/// `known` is the listing entry for `id`, which saves paging the list to find it.
pub(super) async fn read_with(rpc: &mut ReadRpc, context: &ProbeContext, id: &str, known: Option<SavedSession>) -> Result<SessionHistory> {
    let session = match known {
        Some(session) => session,
        None => {
            let mut cursor = None;
            let mut seen = HashSet::new();
            loop {
                let result = page(rpc, context, cursor.as_deref()).await?;
                if let Some(session) = result.sessions.into_iter().find(|s| s.id == id) {
                    break session;
                }
                cursor = result.next_cursor;
                if cursor.as_ref().is_none_or(|cursor| !seen.insert(cursor.clone())) {
                    return Err(DriverError::Protocol(
                        "This Grok Build conversation was not found. Refresh the session list and try again.".into(),
                    ));
                }
            }
        }
    };
    // Grok can leave the load unanswered once it has replayed the conversation.
    let params = json!({"sessionId":id,"cwd":session.cwd,"mcpServers":[]});
    let (_, mut updates) = rpc.call_until("session/load", params, crate::acp::LOAD_TIMEOUT, Some(crate::acp::LOAD_REPLAY_IDLE)).await?;
    // A subagent's conversation comes under its own id.
    updates.retain(|update| update["params"]["sessionId"].as_str().is_none_or(|session| session == id));
    Ok(parse(session, updates))
}

pub(super) fn parse(session: SavedSession, updates: Vec<Value>) -> SessionHistory {
    parse_replay(session, updates, "[Image from the original conversation]")
}

/// A `session/load` replay as history: message chunks joined per role, tool calls with their final status.
/// `image_note` stands in for an image the replay carried.
pub(super) fn parse_replay(session: SavedSession, updates: Vec<Value>, image_note: &str) -> SessionHistory {
    let mut history = History::default();
    let mut role = "";
    let mut text = String::new();
    let at = session.updated_at;
    let flush = |history: &mut History, role: &str, text: &mut String| {
        if text.is_empty() {
            return;
        }
        let text = std::mem::take(text);
        match role {
            // Grok tells itself about a finished background command; nobody wrote that.
            "user_message_chunk" if text.starts_with("<system-reminder>") => {}
            "user_message_chunk" => history.user(at, UserMessage::text(crate::cursor::without_guide(&text))),
            "agent_thought_chunk" => history.assistant(at, String::new(), Some(text)),
            _ => history.assistant(at, text, None),
        }
    };
    for notification in &updates {
        let update = &notification["params"]["update"];
        let kind = update["sessionUpdate"].as_str().unwrap_or("");
        if matches!(kind, "user_message_chunk" | "agent_message_chunk" | "agent_thought_chunk") {
            if role != kind {
                flush(&mut history, role, &mut text);
            }
            role = kind;
            // A V2 agent's whole message replaces what it streamed ([`crate::acp::wire::WHOLE_MESSAGE`]).
            if update["_meta"][crate::acp::wire::WHOLE_MESSAGE] == true {
                text.clear();
            }
            if let Some(chunk) = update["content"]["text"].as_str() {
                text.push_str(chunk);
            }
            if update["content"]["type"] == "image" {
                text.push('\n');
                text.push_str(image_note);
                text.push('\n');
            }
        } else if kind == "tool_call" || kind == "tool_call_update" {
            flush(&mut history, role, &mut text);
            role = "";
            if let Some(id) = update["toolCallId"].as_str() {
                if kind == "tool_call" {
                    history.tool(at, id, update["title"].as_str().unwrap_or("tool"), update["rawInput"].clone());
                }
                if update["status"] == "completed" || update["status"] == "failed" {
                    history.result(
                        at,
                        id,
                        update.get("rawOutput").or_else(|| update.get("content")).cloned().unwrap_or(Value::Null),
                        update["status"] == "failed",
                    );
                }
            }
        }
    }
    flush(&mut history, role, &mut text);
    history.finish(session)
}
