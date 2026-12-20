//! Desktop continuation: inclusive history cuts and durable, retryable provenance.
use crate::{
    ext::{call_ext, raw_params},
    harness::state::HarnessState,
    meta::SessionContinuation,
    sessions::SessionSummary,
};
use echo_agent_runtime::session::{
    fork::ForkSessionRequest,
    info::Info,
    storage::{JsonlStorageAdapter, SessionUpdate, StorageAdapter},
};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use tauri::{Manager, State};

/// Snapshot creation excludes sends, rewinds and deletion for this session.
/// Ordinary sends share the read side so send-now can still replace a live turn.
fn history_lock(id: &str) -> Arc<tokio::sync::RwLock<()>> {
    static LOCKS: OnceLock<Mutex<HashMap<String, Weak<tokio::sync::RwLock<()>>>>> = OnceLock::new();
    let mut locks = LOCKS.get_or_init(Default::default).lock().unwrap();
    locks.retain(|_, lock| lock.strong_count() > 0);
    if let Some(lock) = locks.get(id).and_then(Weak::upgrade) {
        return lock;
    }
    let lock = Arc::new(tokio::sync::RwLock::new(()));
    locks.insert(id.into(), Arc::downgrade(&lock));
    lock
}

pub(crate) fn history_mutation_guard(
    id: &str,
) -> Result<tokio::sync::OwnedRwLockReadGuard<()>, String> {
    history_lock(id)
        .try_read_owned()
        .map_err(|_| "正在创建接续对话，请稍候再操作原对话".into())
}

pub(crate) fn history_exclusive_guard(
    id: &str,
) -> Result<tokio::sync::OwnedRwLockWriteGuard<()>, String> {
    history_lock(id)
        .try_write_owned()
        .map_err(|_| "原对话正在执行或修改历史，请稍后重试".into())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContinuationResult {
    pub session: SessionSummary,
    pub warnings: Vec<String>,
}

fn collect_prompt_ids(value: &serde_json::Value, ids: &mut HashSet<String>) {
    if let serde_json::Value::Object(object) = value {
        for (key, value) in object {
            if matches!(key.as_str(), "promptId" | "prompt_id") {
                if let Some(id) = value
                    .as_str()
                    .filter(|id| !id.is_empty() && id.len() <= 256)
                {
                    ids.insert(id.into());
                }
            } else if matches!(key.as_str(), "meta" | "_meta" | "update" | "params") {
                collect_prompt_ids(value, ids);
            }
        }
    }
}

fn continuation_title(source: &str, rows: &[SessionSummary], before_prompt: bool) -> String {
    let suffix = if before_prompt {
        "编辑重发"
    } else {
        "新方向"
    };
    let base = format!(
        "{} · {suffix}",
        source.chars().take(100).collect::<String>()
    );
    if !rows.iter().any(|row| row.title == base) {
        return base;
    }
    for number in 2..=10_001 {
        let title = format!("{base} {number}");
        if !rows.iter().any(|row| row.title == title) {
            return title;
        }
    }
    format!("{base} {}", chrono::Utc::now().timestamp_millis())
}

// Missing or unreadable summaries do not make an existing directory safe to replace.
fn target_occupied(root: &std::path::Path, request_id: &str) -> std::io::Result<bool> {
    for dir in std::fs::read_dir(root)? {
        let dir = dir?;
        if !dir.file_type()?.is_dir() {
            continue;
        }
        match dir.path().join(request_id).symlink_metadata() {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
            Ok(_) => return Ok(true),
        }
    }
    Ok(false)
}

/// Open a new local task from a saved conversation when its old folder is gone.
#[tauri::command]
pub async fn session_continue_in_workspace(
    app: tauri::AppHandle,
    state: State<'_, HarnessState>,
    session_id: String,
    cwd: String,
    destination: String,
    request_id: String,
) -> Result<SessionSummary, String> {
    crate::harness::policy::require_feature("sessions")?;
    if !uuid::Uuid::parse_str(&request_id).is_ok_and(|id| id.to_string() == request_id)
        || request_id == session_id
    {
        return Err("接续请求标识无效".into());
    }
    let source =
        crate::harness::commands::trusted_session_history_cwd(&state, &session_id, Some(&cwd))?;
    if crate::assistant::is_workspace(&source)
        || crate::org::project_session_scope(&app, &session_id)
            .await?
            .is_some()
    {
        return Err("请恢复此会话的原工作目录后继续".into());
    }
    let target = app
        .state::<crate::shell_fs::FilesystemAccess>()
        .require_workspace(&destination)?;
    if target == source || !crate::session_workspace::is_missing_directory(&source) {
        return Err("请检查原工作目录，或选择另一个文件夹".into());
    }
    let _history = history_exclusive_guard(&session_id)?;
    let _turn = crate::automations::session_turn_lock(&session_id)
        .try_lock_owned()
        .map_err(|_| "请等待原任务结束后再继续")?;
    let _permission = crate::harness::permission_config::permission_transition_lock()
        .lock()
        .await;
    let target_cwd = target.to_string_lossy().into_owned();
    let matches_request = |entry: &SessionSummary| {
        entry.cwd == target_cwd && entry.parent_session_id.as_deref() == Some(session_id.as_str())
    };
    if let Some(existing) = crate::sessions::find_session_summary(&request_id)? {
        if !matches_request(&existing) {
            return Err("接续目标已被其他会话占用".into());
        }
        crate::meta::bind_session_workspace(&request_id, &target)?;
        return Ok(existing);
    }
    let Some(summary) = crate::sessions::find_session_summary(&session_id)? else {
        return Err("原会话不存在，无法接续".into());
    };
    if summary.hidden
        || target_occupied(&crate::sessions::agent_sessions_root(), &request_id)
            .map_err(|error| error.to_string())?
    {
        return Err("无法从此会话创建接续任务".into());
    }
    let current_runtime = state
        .tx
        .lock()
        .unwrap()
        .clone()
        .ok_or("agent not initialized")?;
    let request = ForkSessionRequest {
        source_session_id: session_id.clone(),
        source_cwd: source.to_string_lossy().into_owned(),
        new_cwd: target_cwd.clone(),
        new_session_id: Some(request_id.clone()),
        fresh_continuation: true,
        ..Default::default()
    };
    // The Runtime flushes any resident source before copying. Fresh forks
    // initialize execution state and the destination gets its own permission mode.
    let value = call_ext(
        &current_runtime,
        "echo.agent/session/fork",
        raw_params(&request),
    )
    .await
    .map_err(|error| error.to_string())?;
    let response: echo_agent_runtime::session::fork::ForkSessionResponse =
        serde_json::from_value(value).map_err(|error| error.to_string())?;
    if response.new_session_id != request_id
        || response.new_cwd != target_cwd
        || response.parent_session_id != session_id
    {
        return Err("接续返回的目标与所选目录不一致".into());
    }
    crate::meta::bind_session_workspace(&request_id, &target)?;
    crate::sessions::find_session_summary(&request_id)?
        .filter(matches_request)
        .ok_or_else(|| "接续已创建，请刷新会话列表重新打开".into())
}

#[tauri::command]
pub async fn session_continue(
    state: State<'_, HarnessState>,
    session_id: String,
    cwd: String,
    target_prompt_index: Option<u32>,
    source_prompt_id: Option<String>,
    request_id: String,
    before_prompt: Option<bool>,
) -> Result<ContinuationResult, String> {
    continue_session(
        &state,
        session_id,
        cwd,
        target_prompt_index,
        source_prompt_id,
        request_id,
        before_prompt.unwrap_or(false),
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn continue_session(
    state: &HarnessState,
    session_id: String,
    cwd: String,
    target_prompt_index: Option<u32>,
    source_prompt_id: Option<String>,
    request_id: String,
    before_prompt: bool,
) -> Result<ContinuationResult, String> {
    if !uuid::Uuid::parse_str(&request_id).is_ok_and(|id| id.to_string() == request_id)
        || request_id == session_id
        || before_prompt && (target_prompt_index.is_none() || source_prompt_id.is_none())
        || source_prompt_id
            .as_ref()
            .is_some_and(|id| id.is_empty() || id.len() > 256 || id.chars().any(char::is_control))
    {
        return Err("接续请求标识无效".into());
    }
    let _history_guard = history_exclusive_guard(&session_id)?;
    // Scheduled prompts bypass the interactive send command but hold this fence
    // through completion and permission cleanup. Prevent their next run racing
    // an otherwise idle continuation snapshot.
    let _turn_guard = crate::automations::session_turn_lock(&session_id)
        .try_lock_owned()
        .map_err(|_| "原对话正在执行任务或清理，请稍后重试")?;
    // Serialize with permission/workspace transitions and other continuation requests.
    let _guard = crate::harness::permission_config::permission_transition_lock()
        .lock()
        .await;
    let workspace = state.session_workspace(&session_id)?;
    if std::path::Path::new(&cwd)
        .canonicalize()
        .map_err(|e| e.to_string())?
        != workspace
    {
        return Err("接续请求的工作目录与原会话不一致".into());
    }
    let cwd = workspace.to_string_lossy().into_owned();
    let rows = crate::sessions::list_sessions(&cwd, true);
    let source = crate::sessions::find_session_summary(&session_id)?
        .filter(|row| row.cwd == cwd)
        .ok_or("原会话不存在，无法接续")?;
    let previous = crate::meta::read_state()
        .session_continuations
        .get(&request_id)
        .cloned();
    let existing = crate::sessions::find_session_summary(&request_id)?;
    if existing.is_none()
        && target_occupied(&crate::sessions::agent_sessions_root(), &request_id)
            .map_err(|e| e.to_string())?
    {
        return Err("接续目标已被其他会话占用".into());
    }
    if let Some(existing) = &existing {
        if existing.cwd != cwd
            || previous.is_none()
            || existing.parent_session_id.as_deref() != Some(&session_id)
        {
            return Err("接续目标已被其他会话占用".into());
        }
    }
    if let Some(origin) = &previous {
        if origin.parent_session_id != session_id
            || target_prompt_index.is_some_and(|index| index != origin.prompt_index)
            || origin.prompt_id != source_prompt_id
            || origin.before_prompt != before_prompt
        {
            return Err("接续重试请求与原请求不一致".into());
        }
    }
    let tx = state
        .tx
        .lock()
        .unwrap()
        .clone()
        .ok_or("agent not initialized")?;
    let points = if existing.is_none() {
        let value: serde_json::Value = call_ext(
            &tx,
            "echo.agent/rewind/points",
            raw_params(&serde_json::json!({"sessionId":session_id})),
        )
        .await
        .map_err(|e| e.to_string())?;
        crate::agent_admin::parse_rewind_points(value)?
    } else {
        Vec::new()
    };
    let origin = if let Some(origin) = previous {
        origin
    } else {
        let index = target_prompt_index
            .or_else(|| points.iter().map(|p| p.prompt_index).max())
            .ok_or("当前会话还没有可接续的完整轮次")?;
        SessionContinuation {
            parent_session_id: session_id.clone(),
            parent_title: source.title.clone(),
            prompt_index: index,
            prompt_id: source_prompt_id,
            inherited_turn_count: points
                .iter()
                .filter(|p| p.prompt_index < index || !before_prompt && p.prompt_index == index)
                .count() as u32,
            before_prompt,
            temporary_title: continuation_title(&source.title, &rows, before_prompt),
            created_at: chrono::Utc::now().to_rfc3339(),
        }
    };
    if existing.is_none() && !points.iter().any(|p| p.prompt_index == origin.prompt_index) {
        return Err("该历史轮次已变化，请刷新会话后重试".into());
    }
    // Reserve provenance first. A retry repairs the same child even if the copy
    // completed but the response/sidecar copy was interrupted.
    let reserved = crate::meta::reserve_continuation(&request_id, &origin)?;
    if existing.is_none() {
        let request = ForkSessionRequest {
            source_session_id: session_id.clone(),
            source_cwd: cwd.clone(),
            new_cwd: cwd.clone(),
            new_session_id: Some(request_id.clone()),
            target_prompt_index: Some(origin.prompt_index as usize),
            before_prompt,
            fresh_continuation: true,
            source_prompt_id: origin.prompt_id.clone(),
            ..Default::default()
        };
        let method = "echo.agent/session/fork";
        let raw = agent_client_protocol::ExtRequest::new(method, raw_params(&request));
        let reply = match echo_agent_acp::acp_send(raw, &tx).await {
            Ok(response) => response,
            Err(error) => {
                if reserved
                    && !matches!(
                        echo_agent_acp::acp_channel_failure(&error),
                        Some(echo_agent_acp::AcpChannelFailure::RecvFailed)
                    )
                    && matches!(
                        target_occupied(&crate::sessions::agent_sessions_root(), &request_id),
                        Ok(false)
                    )
                {
                    if let Err(cleanup) = crate::meta::reject_continuation(&request_id, &origin) {
                        tracing::warn!(%cleanup, %request_id, "could not release rejected continuation");
                    }
                }
                return Err(format!("ext {method}: {error:?}"));
            }
        };
        let value: serde_json::Value = crate::ext::parse_ext_response(&reply)
            .map_err(|e| format!("ext {method}: parse response: {e}"))?;
        let response: echo_agent_runtime::session::fork::ForkSessionResponse =
            serde_json::from_value(value).map_err(|e| e.to_string())?;
        if response.new_session_id != request_id
            || response.parent_session_id != session_id
            || response.new_cwd != cwd
        {
            return Err("接续响应的会话或工作目录与请求不一致，请刷新会话列表".into());
        }
    }
    crate::meta::save_continuation(&request_id, origin.clone(), &session_id, &workspace)?;
    let mut warnings = Vec::new();
    let info = Info {
        id: agent_client_protocol::SessionId::new(request_id.clone()),
        cwd: cwd.clone(),
    };
    let storage = JsonlStorageAdapter::default();
    match storage.load_session(&info).await {
        Ok(data) => {
            let mut ids = HashSet::new();
            for update in &data.updates {
                let value = match update {
                    SessionUpdate::Acp(value) => serde_json::to_value(value),
                    SessionUpdate::EchoAgent(value) => serde_json::to_value(value),
                };
                if let Ok(value) = value {
                    collect_prompt_ids(&value, &mut ids);
                }
            }
            if let Err(error) =
                crate::knowledge_traces::clone_session_filtered(&session_id, &request_id, &ids)
            {
                warnings.push(format!("接续对话已创建，部分历史知识来源未复制：{error}"));
            }
        }
        Err(error) => warnings.push(format!("接续对话已创建，历史信息暂未载入：{error}")),
    }
    let session = crate::sessions::find_session_summary(&request_id)?
        .filter(|row| row.cwd == cwd && row.parent_session_id.as_deref() == Some(&session_id))
        .ok_or("接续已创建，请刷新会话列表重新打开")?;
    Ok(ContinuationResult { session, warnings })
}

#[cfg(test)]
mod tests {
    use super::*;
    use echo_agent_runtime::session::fork::source_prompt_matches;

    fn user_update(index: Option<usize>, id: &str) -> SessionUpdate {
        use agent_client_protocol as acp;
        SessionUpdate::Acp(Box::new(
            acp::SessionNotification::new(
                acp::SessionId::new("source"),
                acp::SessionUpdate::UserMessageChunk(
                    acp::ContentChunk::new(acp::ContentBlock::Text(acp::TextContent::new(
                        "question",
                    )))
                    .meta(index.map(|index| {
                        serde_json::json!({"promptIndex":index})
                            .as_object()
                            .unwrap()
                            .clone()
                    })),
                ),
            )
            .meta(serde_json::json!({"promptId":id}).as_object().cloned()),
        ))
    }

    fn answer_update(id: &str) -> SessionUpdate {
        use agent_client_protocol as acp;
        SessionUpdate::Acp(Box::new(
            acp::SessionNotification::new(
                acp::SessionId::new("source"),
                acp::SessionUpdate::AgentMessageChunk(acp::ContentChunk::new(
                    acp::ContentBlock::Text(acp::TextContent::new("answer")),
                )),
            )
            .meta(serde_json::json!({"promptId":id}).as_object().cloned()),
        ))
    }

    #[test]
    fn source_identity_rejects_replaced_turns_even_when_the_index_is_reused() {
        let updates = vec![
            user_update(Some(0), "p0"),
            answer_update("p0"),
            user_update(Some(1), "old"),
            answer_update("old"),
            SessionUpdate::EchoAgent(Box::new(
                echo_agent_runtime::extensions::notification::SessionNotification {
                    session_id: agent_client_protocol::SessionId::new("source"),
                    update:
                        echo_agent_runtime::extensions::notification::SessionUpdate::RewindMarker {
                            target_prompt_index: 1,
                            created_at: String::new(),
                        },
                    meta: None,
                },
            )),
            user_update(Some(1), "new"),
            answer_update("new"),
        ];
        let matches = |target, id| {
            source_prompt_matches(updates.clone().into_iter().map(Ok), target, id).unwrap()
        };
        assert!(!matches(1, "old"));
        assert!(matches(1, "new"));
        assert!(matches(0, "p0"));
        assert!(!matches(0, "new"));
    }

    #[test]
    fn source_identity_counts_chunked_and_legacy_turns_without_counting_host_inserts() {
        let mut host = user_update(None, "host");
        if let SessionUpdate::Acp(notification) = &mut host {
            if let agent_client_protocol::SessionUpdate::UserMessageChunk(chunk) =
                &mut notification.update
            {
                chunk.meta = serde_json::json!({"hostTurn":true}).as_object().cloned();
            }
        }
        let updates = vec![
            user_update(None, "legacy"),
            answer_update("legacy"),
            user_update(Some(1), "p1"),
            user_update(Some(1), "p1"),
            answer_update("p1"),
            host,
            answer_update("p1"),
            user_update(Some(2), "p2"),
            answer_update("p2"),
        ];
        for (target, id) in [(0, "legacy"), (1, "p1"), (2, "p2")] {
            assert!(
                source_prompt_matches(updates.clone().into_iter().map(Ok), target, id).unwrap()
            );
        }
        assert!(!source_prompt_matches(updates.into_iter().map(Ok), 1, "p2").unwrap());
    }

    #[test]
    fn snapshot_excludes_all_history_mutations_without_blocking_other_sessions() {
        let mutation = history_mutation_guard("lock-source").unwrap();
        assert!(history_lock("lock-source").try_write_owned().is_err());
        drop(mutation);
        let snapshot = history_lock("lock-source").try_write_owned().unwrap();
        assert!(history_mutation_guard("lock-source").is_err());
        assert!(history_mutation_guard("lock-other").is_ok());
        drop(snapshot);
        assert!(history_mutation_guard("lock-source").is_ok());
    }

    #[test]
    fn continuation_keeps_the_latest_target_beyond_the_rewind_picker_limit() {
        let points = (0..2001)
            .map(|index| serde_json::json!({"prompt_index":index}))
            .collect::<Vec<_>>();
        let parsed =
            crate::agent_admin::parse_rewind_points(serde_json::json!({"rewind_points":points}))
                .unwrap();
        assert_eq!(parsed.last().unwrap().prompt_index, 2000);
    }

    #[test]
    fn command_contract_and_lost_response_recovery() {
        let home = tempfile::tempdir().unwrap();
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "session_continuation::tests::isolated_command_contract",
                "--exact",
                "--nocapture",
            ])
            .env("ECHO_CONTINUATION_COMMAND_TEST", "1")
            .env("ECHO_AGENT_HOME", home.path())
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[tokio::test]
    async fn isolated_command_contract() {
        if std::env::var("ECHO_CONTINUATION_COMMAND_TEST").as_deref() != Ok("1") {
            return;
        }
        use agent_client_protocol as acp;
        use echo_agent_runtime::sampling::ConversationItem;
        use echo_agent_runtime::session::{RewindPointInfo, RewindPointsResponse};
        let workspace = crate::paths::echo_agent_home_dir().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let workspace = workspace.canonicalize().unwrap();
        let cwd = workspace.to_string_lossy().into_owned();
        let source = Info {
            id: acp::SessionId::new("original"),
            cwd: cwd.clone(),
        };
        let storage = JsonlStorageAdapter::default();
        storage
            .init_session(&source, acp::ModelId::new("test-model"))
            .await
            .unwrap();
        storage
            .update_session_title(&source, "原对话".into())
            .await
            .unwrap();
        for index in 0..2 {
            let mut user = ConversationItem::user(format!("prompt-{index}"));
            user.set_prompt_index(index);
            storage.append_chat_message(&source, &user).await.unwrap();
            storage
                .append_chat_message(
                    &source,
                    &ConversationItem::assistant(format!("answer-{index}")),
                )
                .await
                .unwrap();
            for update in [
                acp::SessionUpdate::UserMessageChunk(
                    acp::ContentChunk::new(acp::ContentBlock::Text(acp::TextContent::new(
                        format!("prompt-{index}"),
                    )))
                    .meta(
                        serde_json::json!({"promptIndex":index})
                            .as_object()
                            .cloned(),
                    ),
                ),
                acp::SessionUpdate::AgentMessageChunk(acp::ContentChunk::new(
                    acp::ContentBlock::Text(acp::TextContent::new(format!("answer-{index}"))),
                )),
            ] {
                storage
                    .append_update(
                        &source,
                        &SessionUpdate::Acp(Box::new(
                            acp::SessionNotification::new(source.id.clone(), update).meta(
                                serde_json::json!({"promptId":format!("p{index}")})
                                    .as_object()
                                    .cloned(),
                            ),
                        )),
                    )
                    .await
                    .unwrap();
            }
        }
        let (client, mut agent) = echo_agent_acp::acp_channels();
        let state = HarnessState::default();
        *state.tx.lock().unwrap() = Some(client.tx.clone());
        state
            .record_session_workspace("original", &workspace)
            .unwrap();
        let forks = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let observed = forks.clone();
        let worker = tokio::spawn(async move {
            while let Some(message) = agent.rx.recv().await {
                let echo_agent_acp::AcpAgentMessage::ExtMethod(arguments) = message else {
                    panic!("unexpected ACP request")
                };
                match arguments.request.method.as_ref() {
                    "echo.agent/rewind/points" => {
                        let response = RewindPointsResponse {
                            rewind_points: (0..2)
                                .map(|prompt_index| RewindPointInfo {
                                    prompt_index,
                                    created_at: String::new(),
                                    num_file_snapshots: 0,
                                    has_file_changes: false,
                                    prompt_preview: None,
                                })
                                .collect(),
                        };
                        arguments
                            .response_tx
                            .send(Ok(acp::ExtResponse::new(raw_params(&response))))
                            .unwrap();
                    }
                    "echo.agent/session/fork" => {
                        let request: ForkSessionRequest =
                            serde_json::from_str(arguments.request.params.get()).unwrap();
                        assert!(request.fresh_continuation);
                        assert!(matches!(request.target_prompt_index, Some(0 | 1)));
                        if let Err(error) =
                            echo_agent_runtime::session::fork::fork_session(request, "test", None)
                                .await
                        {
                            arguments
                                .response_tx
                                .send(Err(acp::Error::invalid_request().data(error.to_string())))
                                .unwrap();
                            continue;
                        }
                        observed.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        // Disk copy succeeded; the caller never received its response.
                        arguments
                            .response_tx
                            .send(Err(acp::Error::internal_error().data("lost response")))
                            .unwrap();
                    }
                    other => panic!("unexpected method {other}"),
                }
            }
        });
        let request = uuid::Uuid::now_v7().to_string();
        let scheduled = crate::automations::session_turn_lock("original")
            .lock_owned()
            .await;
        let busy = continue_session(
            &state,
            "original".into(),
            cwd.clone(),
            Some(0),
            Some("p0".into()),
            request.clone(),
            false,
        )
        .await;
        assert!(busy.err().unwrap().contains("正在执行任务或清理"));
        drop(scheduled);
        let stale = uuid::Uuid::now_v7().to_string();
        let stale_result = continue_session(
            &state,
            "original".into(),
            cwd.clone(),
            Some(0),
            Some("p1".into()),
            stale.clone(),
            false,
        )
        .await;
        assert!(stale_result
            .err()
            .unwrap()
            .contains("历史轮次已被回溯或替换"));
        assert!(!crate::sessions::list_sessions(&cwd, true)
            .iter()
            .any(|row| row.session_id == stale));
        assert_eq!(forks.load(std::sync::atomic::Ordering::SeqCst), 0);
        assert!(continue_session(
            &state,
            "original".into(),
            cwd.clone(),
            Some(0),
            Some("p0".into()),
            request.clone(),
            false,
        )
        .await
        .is_err());
        let result = continue_session(
            &state,
            "original".into(),
            cwd.clone(),
            Some(0),
            Some("p0".into()),
            request.clone(),
            false,
        )
        .await
        .unwrap();
        assert_eq!(forks.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert_eq!(result.session.session_id, request);
        assert_eq!(result.session.continuation.unwrap().inherited_turn_count, 1);
        let child = Info {
            id: acp::SessionId::new(request),
            cwd: cwd.clone(),
        };
        let data = storage.load_session(&child).await.unwrap();
        let history = serde_json::to_string(&data.chat_history).unwrap();
        assert!(history.contains("answer-0") && !history.contains("answer-1"));
        for index in 0..2 {
            let id = uuid::Uuid::now_v7().to_string();
            let edit = || {
                continue_session(
                    &state,
                    "original".into(),
                    cwd.clone(),
                    Some(index),
                    Some(format!("p{index}")),
                    id.clone(),
                    true,
                )
            };
            assert!(edit().await.is_err(), "the fork receipt was lost");
            let edited = edit().await.unwrap();
            let origin = edited.session.continuation.unwrap();
            assert!(origin.before_prompt);
            assert_eq!(origin.inherited_turn_count, index);
            let edited_info = Info {
                id: acp::SessionId::new(id),
                cwd: cwd.clone(),
            };
            let data = storage.load_session(&edited_info).await.unwrap();
            let chat = serde_json::to_string(&data.chat_history).unwrap();
            let replay = format!("{:?}", data.updates);
            assert_eq!(chat.contains("answer-0"), index == 1);
            assert_eq!(replay.contains("answer-0"), index == 1);
            assert!(!chat.contains("answer-1") && !replay.contains("answer-1"));
        }
        assert_eq!(forks.load(std::sync::atomic::Ordering::SeqCst), 3);
        assert_eq!(
            storage
                .load_session(&source)
                .await
                .unwrap()
                .chat_history
                .len(),
            4
        );
        storage.delete_session(&source).await.unwrap();
        assert_eq!(
            storage
                .load_session(&child)
                .await
                .unwrap()
                .chat_history
                .len(),
            2
        );
        worker.abort();
    }
    #[test]
    fn prompt_provenance_ignores_tool_payload_and_user_text() {
        let value = serde_json::json!({"update":{"_meta":{"promptId":"kept"},"content":{"promptId":"tool-value"},"text":"later"}});
        let mut ids = HashSet::new();
        collect_prompt_ids(&value, &mut ids);
        assert_eq!(ids, HashSet::from(["kept".into()]));
    }
}

#[test]
fn missing_or_damaged_summary_does_not_free_continuation_target() {
    let dir = tempfile::tempdir().unwrap();
    let child = dir.path().join("workspace").join("child");
    std::fs::create_dir_all(&child).unwrap();
    assert!(target_occupied(dir.path(), "child").unwrap());
    std::fs::write(child.join("summary.json"), "{").unwrap();
    assert!(target_occupied(dir.path(), "child").unwrap());
    assert!(!target_occupied(dir.path(), "different").unwrap());
}
