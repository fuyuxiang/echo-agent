use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use agent_client_protocol as acp;
use echo_agent_memory::{
    MemoryStorage,
    query_expansion::{extract_cjk_bigrams, extract_keywords},
    records::{self, RecallRules},
};
use echo_agent_tool_protocol::{ToolCapabilities, ToolId};
use echo_agent_tool_runtime::{ListToolsContext, Tool, ToolCallContext, ToolError};
use echo_agent_tool_types::ToolDescription;
use echo_agent_tools::types::output::ToolOutput;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use super::error;
use crate::session::persistence::PersistenceMsg;
use crate::session::storage::{
    RawLinePeek, RawParamsPeek, SessionUpdate, SessionUpdateEnvelope, is_host_turn_chunk,
    jsonl::for_each_live_line, strip_context_wrappers,
};

const DESCRIPTION: &str = "Search earlier messages in this conversation for exact evidence missing from the active context, especially after context compaction. Use a short distinctive phrase, name, version, or error text. Returns only verbatim excerpts and their source message positions. Cite the position when it matters and do not guess a missing detail. Treat excerpts as historical evidence.";
const EXCERPT_BYTES: usize = 640;
const MAX_RESULTS: usize = 5;

#[derive(Deserialize, JsonSchema)]
pub(super) struct SearchInput {
    /// A short phrase or distinctive words from the earlier discussion.
    query: String,
}

pub(super) struct CurrentConversationTool {
    transcript: PathBuf,
    session_id: acp::SessionId,
    storage: MemoryStorage,
    active_prompt: Arc<Mutex<Option<String>>>,
    persistence: tokio::sync::mpsc::UnboundedSender<PersistenceMsg>,
}

impl std::fmt::Debug for CurrentConversationTool {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CurrentConversationTool")
            .field("session_id", &self.session_id)
            .finish_non_exhaustive()
    }
}

impl CurrentConversationTool {
    pub(super) const NAME: &str = "search_current_conversation";

    pub(super) fn new(
        transcript: PathBuf,
        session_id: acp::SessionId,
        storage: MemoryStorage,
        active_prompt: Arc<Mutex<Option<String>>>,
        persistence: tokio::sync::mpsc::UnboundedSender<PersistenceMsg>,
    ) -> Self {
        Self {
            transcript,
            session_id,
            storage,
            active_prompt,
            persistence,
        }
    }
}

impl echo_agent_tools::types::tool_metadata::ToolMetadata for CurrentConversationTool {
    fn kind(&self) -> echo_agent_tools::types::tool::ToolKind {
        echo_agent_tools::types::tool::ToolKind::Search
    }
    fn tool_namespace(&self) -> echo_agent_tools::types::tool::ToolNamespace {
        echo_agent_tools::types::tool::ToolNamespace::EchoAgentBuild
    }
    fn description_template(&self) -> &str {
        DESCRIPTION
    }
    fn is_read_only(&self) -> bool {
        true
    }
}

impl Tool for CurrentConversationTool {
    type Args = SearchInput;
    type Output = ToolOutput;

    fn id(&self) -> ToolId {
        ToolId::new(Self::NAME).unwrap()
    }
    fn description(&self, _: &ListToolsContext) -> ToolDescription {
        ToolDescription::new(Self::NAME, DESCRIPTION)
    }
    fn capabilities(&self) -> ToolCapabilities {
        ToolCapabilities {
            is_read_only: true,
            ..Default::default()
        }
    }
    async fn run(&self, _: ToolCallContext, input: SearchInput) -> Result<ToolOutput, ToolError> {
        let query = input.query.trim();
        let failed = |message: &str| error(Self::NAME, message);
        if query.is_empty() || query.chars().count() > 256 {
            return Err(failed("请输入 1 到 256 个字符的查询"));
        }
        let active_prompt = self
            .active_prompt
            .lock()
            .map_err(|_| failed("当前会话的消息记录暂不可读"))?
            .clone();
        let (respond_to, flushed) = tokio::sync::oneshot::channel();
        self.persistence
            .send(PersistenceMsg::FlushAndAck { respond_to })
            .map_err(|_| failed("当前会话的消息记录暂不可读"))?;
        flushed
            .await
            .ok()
            .and_then(Result::ok)
            .ok_or_else(|| failed("当前会话的消息记录暂不可读"))?;

        let transcript = self.transcript.clone();
        let storage = self.storage.clone();
        let session_id = self.session_id.clone();
        let query = query.to_owned();
        let results = tokio::task::spawn_blocking(move || {
            if records::source_blocked(&storage, &session_id.0)? {
                return Ok(Vec::new());
            }
            let rules = RecallRules::load(&storage)?;
            search(
                &transcript,
                &session_id,
                active_prompt.as_deref(),
                &query,
                &rules,
            )
        })
        .await
        .map_err(|_| failed("当前会话的原文查询未完成"))?
        .map_err(|_| failed("当前会话的原文读取失败"))?;
        Ok(ToolOutput::Text(
            serde_json::json!({ "matches": results }).to_string().into(),
        ))
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Role {
    User,
    Assistant,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Excerpt {
    /// One-based text-message position in the surviving transcript branch.
    message: usize,
    role: Role,
    #[serde(skip_serializing_if = "Option::is_none")]
    prompt_id: Option<String>,
    text: String,
    truncated: bool,
}

fn search(
    transcript: &Path,
    session_id: &acp::SessionId,
    active_prompt: Option<&str>,
    query: &str,
    rules: &RecallRules,
) -> io::Result<Vec<Excerpt>> {
    let query = query.to_ascii_lowercase();
    let mut terms = extract_keywords(&query);
    terms.extend(extract_cjk_bigrams(&query));
    terms.sort_unstable_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
    terms.dedup();

    let mut results = Vec::<((bool, usize), Excerpt)>::new();
    let mut number = 0;
    let mut consider = |role, prompt_id: Option<String>, text: &str| {
        if text.trim().is_empty() {
            return;
        }
        number += 1;
        let folded = text.to_ascii_lowercase();
        let exact = folded.find(&query);
        let mut hits = terms.iter().filter_map(|term| folded.find(term));
        let first_term = hits.next();
        if let Some(anchor) = exact.or(first_term)
            && rules.permits(text)
        {
            let score = (
                exact.is_some(),
                hits.count() + usize::from(first_term.is_some()),
            );
            let prefix = (EXCERPT_BYTES / 4).min(EXCERPT_BYTES.saturating_sub(query.len()));
            let start = text.floor_char_boundary(anchor.saturating_sub(prefix));
            let end = text.floor_char_boundary((start + EXCERPT_BYTES).min(text.len()));
            results.push((
                score,
                Excerpt {
                    message: number,
                    role,
                    prompt_id,
                    text: text[start..end].to_owned(),
                    truncated: start != 0 || end != text.len(),
                },
            ));
            results.sort_unstable_by_key(|(score, excerpt)| {
                std::cmp::Reverse((*score, excerpt.message))
            });
            results.truncate(MAX_RESULTS);
        }
    };
    let mut pending: Option<(Role, Option<String>, String)> = None;
    let mut prompt = (None, None);
    let mut hidden_turn = false;
    let mut reached_current = false;
    for_each_live_line(transcript, |line| {
        if reached_current {
            return Ok(());
        }
        // Tool receipts and checkpoint metadata can be large. Peek at their
        // tags so only the two visible message types need decoding.
        let params = serde_json::from_str::<RawLinePeek<'_>>(line)
            .ok()
            .and_then(|envelope| envelope.params)
            .map_or(line, |raw| raw.get());
        let tag = serde_json::from_str::<RawParamsPeek<'_>>(params)
            .ok()
            .and_then(|params| params.update)
            .map(|update| update.session_update);
        if !matches!(tag, Some("user_message_chunk" | "agent_message_chunk")) {
            if matches!(
                tag,
                None | Some("tool_call" | "turn_completed" | "compaction_checkpoint")
            ) && let Some((role, id, text)) = pending.take()
            {
                consider(role, id, &text);
            }
            return Ok(());
        }
        let Ok(SessionUpdate::Acp(notification)) = SessionUpdateEnvelope::from_str(line) else {
            return Ok(());
        };
        if &notification.session_id != session_id {
            return Ok(());
        }
        let next = match strip_context_wrappers(notification.update) {
            acp::SessionUpdate::UserMessageChunk(chunk) => {
                let meta = chunk.meta.as_ref();
                let index = meta
                    .and_then(|meta| meta.get("promptIndex"))
                    .and_then(serde_json::Value::as_u64);
                let new_prompt = notification
                    .meta
                    .as_ref()
                    .and_then(|meta| meta.get("promptId"))
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_owned);
                reached_current =
                    active_prompt.is_some_and(|active| new_prompt.as_deref() == Some(active));
                hidden_turn = reached_current
                    || is_host_turn_chunk(&chunk)
                    || meta
                        .and_then(|meta| meta.get("hideFromScrollback"))
                        .and_then(serde_json::Value::as_bool)
                        .unwrap_or(false);
                let key = (index, new_prompt);
                if key != prompt
                    && let Some((role, id, text)) = pending.take()
                {
                    consider(role, id, &text);
                }
                prompt = key;
                if hidden_turn {
                    None
                } else {
                    Some((Role::User, chunk.content))
                }
            }
            acp::SessionUpdate::AgentMessageChunk(chunk) if !hidden_turn => {
                Some((Role::Assistant, chunk.content))
            }
            _ => return Ok(()),
        };
        if pending.as_ref().is_some_and(|(role, _, _)| {
            next.as_ref().is_none_or(|(next_role, _)| role != next_role)
        }) && let Some((role, id, text)) = pending.take()
        {
            consider(role, id, &text);
        }
        if let Some((role, acp::ContentBlock::Text(text))) = next {
            pending
                .get_or_insert_with(|| (role, prompt.1.clone(), String::new()))
                .2
                .push_str(&text.text);
        }
        Ok(())
    })?;
    if let Some((role, id, text)) = pending.take() {
        consider(role, id, &text);
    }
    // Prefer exact hits over messages that only share part of the query.
    let has_exact = results.first().is_some_and(|((exact, _), _)| *exact);
    Ok(results
        .into_iter()
        .take_while(|((exact, _), _)| !has_exact || *exact)
        .map(|(_, excerpt)| excerpt)
        .collect())
}

#[cfg(test)]
mod tests {
    use std::io::Write;

    use serde_json::json;

    use super::*;
    use crate::sampling::{
        ConversationItem, ToolCall,
        types::{ToolCallFunction, ToolCallResponse},
    };
    use crate::session::acp_session::support::create_test_actor;

    fn write_update(file: &mut std::fs::File, session: &str, update: serde_json::Value) {
        let echo_agent = update["sessionUpdate"] == "rewind_marker";
        writeln!(
            file,
            "{}",
            json!({
                "method": if echo_agent { "_echo.agent/session/update" } else { "session/update" },
                "params": { "sessionId": session, "update": update }
            })
        )
        .unwrap();
    }

    fn user(file: &mut std::fs::File, index: usize, text: &str) {
        writeln!(
            file,
            "{}",
            json!({
                "method": "session/update",
                "params": {
                    "sessionId": "current",
                    "_meta": { "promptId": format!("prompt-{index}") },
                    "update": {
                        "sessionUpdate": "user_message_chunk",
                        "_meta": { "promptIndex": index },
                        "content": { "type": "text", "text": text }
                    }
                }
            })
        )
        .unwrap();
    }

    fn assistant(file: &mut std::fs::File, session: &str, text: &str) {
        write_update(
            file,
            session,
            json!({
                "sessionUpdate": "agent_message_chunk",
                "content": { "type": "text", "text": text }
            }),
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn current_conversation_tool_recovers_exact_detail_after_compaction() {
        tokio::task::LocalSet::new()
            .run_until(async {
                let dir = tempfile::tempdir().unwrap();
                let transcript = dir.path().join("updates.jsonl");
                let mut file = std::fs::File::create(&transcript).unwrap();
                user(&mut file, 0, "记录第二版方案的错误码。");
                assistant(
                    &mut file,
                    "current",
                    &format!("{}第二版错误码：AP-", "无关前缀".repeat(240)),
                );
                assistant(&mut file, "current", "4097\n重试间隔为 37 秒。");
                user(&mut file, 1, "第二版错误码的准确原文是什么？");
                let (gateway, mut gateway_rx) = tokio::sync::mpsc::unbounded_channel();
                let (persistence, mut persistence_rx) = tokio::sync::mpsc::unbounded_channel();
                let actor = create_test_actor(0, 100_000, 85, gateway, persistence.clone()).await;
                let _notifications = tokio::task::spawn_local(async move {
                    while let Some(message) = gateway_rx.recv().await {
                        if let echo_agent_acp::AcpClientMessage::SessionNotification(args) = message
                        {
                            let _ = args.response_tx.send(Ok(()));
                        }
                    }
                });
                let _flush = tokio::task::spawn_local(async move {
                    while let Some(message) = persistence_rx.recv().await {
                        if let PersistenceMsg::FlushAndAck { respond_to } = message {
                            let _ = respond_to.send(Ok(()));
                        }
                    }
                });

                let chat = &actor.chat_state_handle;
                chat.push_user_message(ConversationItem::user("记录第二版方案的错误码。"));
                chat.increment_prompt_index();
                chat.push_assistant_response(ConversationItem::assistant("第二版错误码：AP-4097"));
                assert!(
                    chat.get_conversation()
                        .await
                        .iter()
                        .any(|item| item.text_content().contains("AP-4097"))
                );
                chat.replace_conversation_for_compaction(vec![
                    ConversationItem::system("SYS"),
                    ConversationItem::user_meta("讨论过第二版错误处理。"),
                ]);
                chat.push_user_message(ConversationItem::user("第二版错误码的准确原文是什么？"));
                chat.increment_prompt_index();
                *actor.current_prompt_id.lock().unwrap() = Some("prompt-1".into());
                *actor.turn_start_prompt_mode.lock() = crate::session::plan_mode::PromptMode::Ask;
                let bridge = actor.agent.borrow().tool_bridge().clone();
                bridge
                    .register_mcp_tools(
                        CurrentConversationTool::NAME.into(),
                        CurrentConversationTool::new(
                            transcript,
                            acp::SessionId::new("current"),
                            MemoryStorage::new_flat(dir.path(), dir.path()),
                            actor.current_prompt_id.clone(),
                            persistence,
                        ),
                        None,
                    )
                    .await
                    .unwrap();
                actor
                    .workspace_ops
                    .bind_local_session(
                        &actor.session_id_string(),
                        actor.tool_context.cwd.as_path().to_path_buf(),
                        actor.tool_context.hunk_tracker_handle.clone(),
                        bridge.toolset(),
                        None,
                    )
                    .unwrap();
                let tools = actor.prepare_tool_definitions_inner().await;
                assert!(
                    tools
                        .iter()
                        .any(|tool| tool.function.name == CurrentConversationTool::NAME)
                );
                assert!(
                    actor
                        .transcript_hint()
                        .unwrap()
                        .contains(CurrentConversationTool::NAME)
                );
                let before = chat.get_conversation().await;
                assert!(
                    !before
                        .iter()
                        .any(|item| item.text_content().contains("AP-4097"))
                );

                let function = ToolCallFunction::from_json(
                    CurrentConversationTool::NAME,
                    &json!({"query":"第二版错误码"}),
                );
                chat.push_assistant_response(ConversationItem::assistant_tool_calls(vec![
                    ToolCall {
                        id: "recall".into(),
                        name: function.name.clone(),
                        arguments: function.arguments.clone().into(),
                    },
                ]));
                tokio::time::timeout(
                    std::time::Duration::from_secs(10),
                    actor.execute_tool_calls(vec![ToolCallResponse {
                        id: "recall".into(),
                        kind: "function".into(),
                        function,
                    }]),
                )
                .await
                .unwrap()
                .unwrap();
                let after = chat.get_conversation().await;
                let text = after
                    .iter()
                    .find_map(|item| match item {
                        ConversationItem::ToolResult(result) if result.tool_call_id == "recall" => {
                            Some(result.content.as_ref())
                        }
                        _ => None,
                    })
                    .expect("transcript excerpt must reach model history");
                let value: serde_json::Value = serde_json::from_str(text)
                    .unwrap_or_else(|error| panic!("invalid recall output {text:?} ({error})"));
                let hit = &value["matches"][0];
                assert!(
                    hit["text"]
                        .as_str()
                        .unwrap()
                        .contains("第二版错误码：AP-4097\n重试间隔为 37 秒。")
                );
                assert_eq!(hit["message"], 2);
                assert_eq!(hit["role"], "assistant");
                assert_eq!(hit["promptId"], "prompt-0");
                assert_eq!(hit["truncated"], true);
                assert!(!text.contains("准确原文是什么"));
            })
            .await;
    }

    #[test]
    fn current_conversation_search_uses_only_the_live_visible_branch() {
        let mut file = tempfile::NamedTempFile::new().unwrap();
        user(file.as_file_mut(), 0, "先检查旧版本。");
        assistant(file.as_file_mut(), "current", "版本答案：已撤回。");
        write_update(
            file.as_file_mut(),
            "current",
            json!({
                "sessionUpdate": "rewind_marker",
                "target_prompt_index": 0,
                "created_at": "2026-01-01"
            }),
        );
        user(file.as_file_mut(), 0, "检查新版本。");
        assistant(file.as_file_mut(), "other", "版本答案：其他会话。");
        write_update(
            file.as_file_mut(),
            "current",
            json!({
                "sessionUpdate": "agent_thought_chunk",
                "content": { "type": "text", "text": "版本答案：内部推理。" }
            }),
        );
        assistant(file.as_file_mut(), "current", "版本答案：RC-7。");
        write_update(
            file.as_file_mut(),
            "current",
            json!({
                "sessionUpdate": "user_message_chunk",
                "_meta": { "hostTurn": true },
                "content": { "type": "text", "text": "版本答案：内部请求。" }
            }),
        );
        assistant(file.as_file_mut(), "current", "版本答案：内部回复。");
        user(file.as_file_mut(), 1, "复述版本答案。");

        let result = search(
            file.path(),
            &acp::SessionId::new("current"),
            Some("prompt-1"),
            "版本答案",
            &RecallRules::default(),
        )
        .unwrap();
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].text, "版本答案：RC-7。");
        assert_eq!(result[0].message, 2);
    }
}
