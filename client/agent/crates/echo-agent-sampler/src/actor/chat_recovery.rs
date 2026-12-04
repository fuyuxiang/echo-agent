use std::collections::HashSet;
use std::sync::Arc;
use std::time::Instant;

use echo_agent_sampling_types::{
    AssistantItem, ChatCompletionResponse, ConversationItem, ConversationRequest,
    ConversationResponse, FinishReason, Role, SamplingError, StopReason, ToolCall,
    reported_cost_ticks, synthesized_reasoning_item,
};
use serde_json::Value;
use tokio::sync::mpsc;

use crate::events::{SamplingChannel, SamplingEvent};
use crate::types::RequestId;

#[derive(Default)]
pub(super) struct PublishedChatOutput {
    text: String,
    reasoning: String,
    chunk_index: u64,
    text_chunks: u64,
    pub(super) first_token_at: Option<Instant>,
    pub(super) tool_published: bool,
}

impl PublishedChatOutput {
    pub(super) fn observe(&mut self, event: &SamplingEvent) {
        match event {
            SamplingEvent::FirstToken { .. } => self.first_token_at = Some(Instant::now()),
            SamplingEvent::ChannelToken {
                channel,
                text,
                chunk_index,
                ..
            } => {
                self.chunk_index = *chunk_index;
                match channel {
                    SamplingChannel::Text => {
                        self.text.push_str(text);
                        self.text_chunks += 1;
                    }
                    SamplingChannel::Reasoning => self.reasoning.push_str(text),
                }
            }
            SamplingEvent::ToolCallDelta { .. }
            | SamplingEvent::BackendToolCallStarted { .. }
            | SamplingEvent::BackendToolCallCompleted { .. } => self.tool_published = true,
            _ => {}
        }
    }

    pub(super) fn accept(
        mut self,
        mut completion: ChatCompletionResponse,
        request: &ConversationRequest,
        request_id: &RequestId,
        event_tx: &mpsc::UnboundedSender<SamplingEvent>,
    ) -> Result<ConversationResponse, SamplingError> {
        if completion.choices.len() != 1 {
            return Err(recovery_error("完整响应没有唯一的候选回答"));
        }
        let choice = completion.choices.remove(0);
        let message = choice.message;
        if !matches!(message.role, Role::Assistant) {
            return Err(recovery_error("完整响应的消息角色不是助手"));
        }
        if choice.finish_reason == Some(FinishReason::Length) {
            return Err(SamplingError::MaxTokensTruncation);
        }
        if choice.finish_reason == Some(FinishReason::ContentFilter) {
            return Err(recovery_error("完整响应被模型服务拦截"));
        }

        let calls = validated_calls(message.tool_calls, request)?;
        let text = message.content.as_deref().unwrap_or_default();
        let text_delta = match text.strip_prefix(self.text.as_str()) {
            Some(suffix) => suffix,
            // A tool result will lead to another sample. Keep the user's
            // original preamble and skip the retry's alternate preamble.
            None if !calls.is_empty() => "",
            None => return Err(recovery_error("完整回答与已显示的文本不一致")),
        };
        if calls.is_empty()
            && (text.trim().is_empty()
                || matches!(
                    choice.finish_reason,
                    Some(FinishReason::ToolCalls | FinishReason::FunctionCall)
                ))
        {
            return Err(recovery_error("完整响应未提供可用的回答或工具调用"));
        }
        let stop_reason = if calls.is_empty() {
            choice.finish_reason.map(StopReason::from)
        } else {
            Some(StopReason::ToolCalls)
        };
        let reasoning_delta = message
            .reasoning_content
            .as_deref()
            .and_then(|thought| thought.strip_prefix(self.reasoning.as_str()))
            .unwrap_or_default();

        // Publish only after the entire response has passed validation.
        for (channel, delta) in [
            (SamplingChannel::Reasoning, reasoning_delta),
            (SamplingChannel::Text, text_delta),
        ] {
            if delta.is_empty() {
                continue;
            }
            if self.first_token_at.is_none() {
                let _ = event_tx.send(SamplingEvent::FirstToken {
                    request_id: request_id.clone(),
                });
                self.first_token_at = Some(Instant::now());
            }
            self.chunk_index += 1;
            let event = SamplingEvent::ChannelToken {
                request_id: request_id.clone(),
                channel,
                text: delta.to_owned(),
                chunk_index: self.chunk_index,
            };
            self.observe(&event);
            let _ = event_tx.send(event);
        }
        for (index, call) in calls.iter().enumerate() {
            let _ = event_tx.send(SamplingEvent::ToolCallDelta {
                request_id: request_id.clone(),
                tool_index: index as u32,
                id: Some(call.id.to_string()),
                name: Some(call.name.clone()),
                arguments_delta: Some(call.arguments.to_string()),
            });
        }
        let mut items = Vec::new();
        if !self.reasoning.is_empty() {
            items.push(ConversationItem::Reasoning(synthesized_reasoning_item(
                self.reasoning,
            )));
        }
        items.push(ConversationItem::Assistant(AssistantItem {
            content: self.text.into(),
            tool_calls: calls,
            model_id: Some(completion.model),
            model_fingerprint: None,
            reasoning_effort: None,
        }));
        let cost_usd_ticks = completion
            .usage
            .as_ref()
            .and_then(|usage| reported_cost_ticks(usage.cost_in_usd_ticks));
        Ok(ConversationResponse {
            items,
            stop_reason,
            usage: completion.usage.map(Into::into),
            cost_usd_ticks,
            message_chunks_emitted: self.text_chunks,
            doom_loop_signals: Vec::new(),
            stop_message: None,
            message_id: None,
            raw_stop_reason: None,
            stop_sequence: None,
        })
    }
}

fn validated_calls(
    calls: Vec<echo_agent_sampling_types::ToolCallResponse>,
    request: &ConversationRequest,
) -> Result<Vec<ToolCall>, SamplingError> {
    let mut seen_ids = HashSet::new();
    let mut actions = Vec::new();
    let mut current_turn = true;
    for item in request.items.iter().rev() {
        match item {
            ConversationItem::User(user) if user.synthetic_reason.is_none() => current_turn = false,
            ConversationItem::ToolResult(result) => {
                seen_ids.insert(Arc::from(result.tool_call_id.as_str()));
            }
            ConversationItem::Assistant(assistant) => {
                for call in &assistant.tool_calls {
                    seen_ids.insert(Arc::clone(&call.id));
                    // An existing assistant tool call can already have side
                    // effects even if the result is missing from this sample.
                    if current_turn && let Ok(args) = serde_json::from_str::<Value>(&call.arguments)
                    {
                        actions.push((call.name.clone(), args));
                    }
                }
            }
            _ => {}
        }
    }
    let mut validated = Vec::with_capacity(calls.len());
    for call in calls {
        let name = call.function.name;
        if (!call.kind.is_empty() && call.kind != "function")
            || !request.tools.iter().any(|tool| tool.name == name)
        {
            return Err(recovery_error("完整响应包含未知工具"));
        }
        let args = serde_json::from_str::<Value>(&call.function.arguments)
            .ok()
            .filter(Value::is_object)
            .ok_or_else(|| recovery_error("完整响应的工具参数不是有效的 JSON 对象"))?;
        let action = (name, args);
        if actions.contains(&action) {
            return Err(recovery_error("完整响应包含可能已执行或重复的工具操作"));
        }
        let id: Arc<str> = if call.id.trim().is_empty() {
            format!("call_{}", uuid::Uuid::new_v4().simple()).into()
        } else {
            call.id.into()
        };
        if !seen_ids.insert(Arc::clone(&id)) {
            return Err(recovery_error("完整响应包含已使用的工具调用标识"));
        }
        validated.push(ToolCall {
            id,
            name: action.0.clone(),
            arguments: call.function.arguments.into(),
        });
        actions.push(action);
    }
    Ok(validated)
}

fn recovery_error(reason: &str) -> SamplingError {
    SamplingError::EventStreamError(format!("模型服务的工具调用无法安全恢复：{reason}。"))
}
