//! Document task continuity and a last guard for all model-facing tool text.
use super::*;
use echo_agent_sampling_types::{
    TOOL_RESULT_SOFT_TRIM_SEPARATOR, ToolResultItem, ToolResultReference,
};
use echo_agent_tools::implementations::read_file::document;
use echo_agent_tools::types::resources::SessionFolder;

fn render_tool_preview(text: &str, reference: &ToolResultReference, cap: usize) -> Arc<str> {
    let footer = reference.preview_footer();
    let text = text.strip_suffix(&footer).unwrap_or(text);
    let prefix_cap = cap
        .saturating_sub(2048)
        .max(256)
        .min(cap.saturating_sub(footer.len()));
    let prefix = echo_agent_sampling_types::conversation::truncate_bytes(text, prefix_cap);
    format!("{prefix}{footer}").into()
}

/// Identify a candidate legacy footer. Its call binding must still be verified
/// against the original before the candidate can become projection metadata.
fn legacy_tool_preview<'a>(
    text: &'a str,
    session_folder: &std::path::Path,
) -> Option<(&'a str, ToolResultReference)> {
    let (prefix, reference) = ToolResultReference::parse_preview(text)?;
    let name = std::path::Path::new(&reference.path)
        .strip_prefix(session_folder.join("tool-results"))
        .ok()?
        .to_str()?
        .strip_suffix(".txt")?;
    if reference.bytes <= prefix.len() as u64
        || name.len() != 64
        || !name.bytes().all(|character| character.is_ascii_hexdigit())
    {
        return None;
    }
    // Historical request pruning may have kept only a head and tail of the
    // preview. The head must still agree with the original whose digest is checked.
    let head = prefix
        .split_once(TOOL_RESULT_SOFT_TRIM_SEPARATOR)
        .map_or(prefix, |(head, _)| head);
    Some((head, reference))
}

#[derive(Clone, Default)]
struct DocumentGate {
    covered: usize,
    stalled: u8,
    delivery_feedback_sent: bool,
}
#[derive(Clone, Default)]
struct ContextRecoveries(u8);

/// Only an actual admission-budget overflow is recoverable by compaction.
/// Storage/permission failures must surface unchanged instead of starting a
/// lossy recovery that cannot fix them.
#[derive(Debug)]
pub(super) enum RequestBudgetError {
    Exceeded,
    Other(acp::Error),
}

impl From<acp::Error> for RequestBudgetError {
    fn from(error: acp::Error) -> Self {
        Self::Other(error)
    }
}

impl RequestBudgetError {
    pub(super) fn into_acp_error(self) -> acp::Error {
        match self {
            Self::Exceeded => acp::Error::internal_error().data(
                "上下文超出本次输入预算。完整资料和已有进度已保留，请在当前任务中继续分批处理。",
            ),
            Self::Other(error) => error,
        }
    }
}

impl SessionActor {
    pub(super) async fn begin_document_task(
        &self,
        objective: &str,
        blocks: &[acp::ContentBlock],
        new_history: bool,
        prompt_id: &str,
        goal_id: Option<String>,
    ) -> Result<(), acp::Error> {
        let bridge = self.tool_bridge_handle();
        let desktop = (goal_id.is_some() && self.client_identifier.as_deref() == Some("echo-agent-desktop"))
            || blocks.iter().any(|block| matches!(block, acp::ContentBlock::Text(t)
            if t.meta.as_ref().and_then(|m| m.get("echoDesktopTask")).and_then(|v| v.as_bool()) == Some(true)));
        let objective = blocks
            .iter()
            .find_map(|block| match block {
                acp::ContentBlock::Text(t) => t.meta.as_ref()?.get("displayText")?.as_str(),
                _ => None,
            })
            .unwrap_or(objective);
        let folder = bridge.read_resource::<SessionFolder>().await;
        let delivery = if desktop {
            let previous = if new_history {
                super::desktop_delivery::DesktopDelivery::default()
            } else {
                match bridge
                    .read_resource::<super::desktop_delivery::DesktopDelivery>()
                    .await
                {
                    Some(previous) => previous,
                    None => match &folder {
                        Some(folder) => super::desktop_delivery::DesktopDelivery::load(&folder.0)
                            .map_err(|e| acp::Error::internal_error().data(e))?,
                        None => super::desktop_delivery::DesktopDelivery::default(),
                    },
                }
            };
            let parent = blocks.iter().find_map(|block| match block {
                acp::ContentBlock::Text(t) => {
                    t.meta.as_ref()?.get("desktopContinuationOf")?.as_str()
                }
                _ => None,
            });
            let cwd = self.tool_context.cwd.as_path();
            let mut delivery = match goal_id {
                Some(id) => previous.begin_goal(cwd, prompt_id, id),
                None => previous.begin_turn(cwd, prompt_id, parent),
            };
            delivery.retain_goal(
                self.goal_tracker
                    .lock()
                    .snapshot()
                    .map(|g| g.goal_id.as_str()),
            );
            if let Some(folder) = &folder {
                delivery.save(&folder.0).map_err(|e| {
                    acp::Error::internal_error().data(format!("交付任务进度保存失败：{e}"))
                })?;
            }
            delivery
        } else {
            super::desktop_delivery::DesktopDelivery::default()
        };
        let resources = bridge.shared_resources().await;
        let continuing = delivery.continuing;
        let goal = delivery.goal_id.is_some();
        let required_sources = blocks
            .iter()
            .find_map(|block| match block {
                acp::ContentBlock::Text(t) => t
                    .meta
                    .as_ref()?
                    .get("echoDesktopFullCoverage")
                    .and_then(|value| serde_json::from_value::<Vec<String>>(value.clone()).ok()),
                _ => None,
            })
            .unwrap_or_default();
        document::begin_task_with_required_sources(
            &resources,
            objective,
            &delivery.operation_scope,
            continuing,
            goal,
            required_sources,
        )
        .await
        .map_err(|e| acp::Error::internal_error().data(format!("资料任务进度保存失败：{e}")))?;
        bridge.update_resource(delivery).await;
        bridge.update_resource(DocumentGate::default()).await;
        bridge.update_resource(ContextRecoveries::default()).await;
        let task = document::task_snapshot(&bridge.shared_resources().await).await;
        if continuing && !task.documents.is_empty() {
            let folder = bridge.read_resource::<SessionFolder>().await;
            self.push_system_reminder(&format!("Document task restored. Source coverage and saved analysis checkpoints are at {}. Consult it if needed to avoid repeating analysis. Reading coverage alone does not prove the deliverable is complete.", folder.map(|f| f.0.join(if goal { "documents/goal/task.json" } else { "documents/task.json" }).display().to_string()).unwrap_or_default()));
        }
        Ok(())
    }

    pub(super) async fn validate_goal_attachments(
        &self,
        goal_id: &str,
        submitted: Option<Vec<echo_agent_tools::desktop_outputs::AttachmentSnapshot>>,
        legacy_objective_with_attachments: bool,
    ) -> Result<Vec<echo_agent_tools::desktop_outputs::AttachmentSnapshot>, acp::Error> {
        let cwd = dunce::simplified(self.tool_context.cwd.as_path()).to_path_buf();
        let saved = self
            .goal_tracker
            .lock()
            .snapshot()
            .filter(|goal| goal.goal_id == goal_id)
            .and_then(|goal| goal.desktop_inputs.clone());
        let session_id = self.session_id_string();
        tokio::task::spawn_blocking(move || {
            if saved
                .as_ref()
                .is_some_and(|saved| saved.session_id != session_id || saved.workspace != cwd)
            {
                return Err(
                    "此长期目标的附件属于原任务，请回到原任务恢复，或在此创建新目标".to_owned(),
                );
            }
            let original = saved.as_ref().map(|saved| saved.attachments.as_slice());
            let submitted = submitted.filter(|inputs| !inputs.is_empty());
            let inputs = match (original, submitted) {
                (Some(original), Some(submitted)) if original != submitted.as_slice() => {
                    return Err(
                        "所选附件与原目标不同。请使用相同的原文件，或使用新附件创建目标".to_owned(),
                    );
                }
                (Some(original), _) => original.to_vec(),
                (None, Some(submitted)) => submitted,
                (None, None) if legacy_objective_with_attachments => {
                    return Err(
                        "旧目标缺少附件记录，请重新选择原附件并发送 /goal resume".to_owned()
                    );
                }
                (None, None) => Vec::new(),
            };
            echo_agent_tools::desktop_outputs::validate_attachments(&cwd, &inputs)?;
            Ok(inputs)
        })
        .await
        .map_err(|e| acp::Error::internal_error().data(e.to_string()))?
        .map_err(|e| acp::Error::invalid_params().data(e))
    }

    pub(super) async fn claim_context_recovery(&self) -> bool {
        let bridge = self.tool_bridge_handle();
        let mut attempts = bridge
            .read_resource::<ContextRecoveries>()
            .await
            .unwrap_or_default();
        if attempts.0 >= 2 {
            return false;
        }
        attempts.0 += 1;
        bridge.update_resource(attempts).await;
        true
    }

    pub(super) async fn reset_context_recovery(&self) {
        self.tool_bridge_handle()
            .update_resource(ContextRecoveries::default())
            .await;
    }

    // Persist after each confirmed write or refusal, including within a parallel
    // batch. Draining all tool results still takes priority over a journal error.
    pub(super) async fn save_delivery_progress(
        &self,
        mut task: super::desktop_delivery::DesktopDelivery,
    ) {
        let bridge = self.tool_bridge_handle();
        if let Some(folder) = bridge.read_resource::<SessionFolder>().await
            && let Err(error) = task.save(&folder.0)
        {
            tracing::warn!(%error, "could not persist desktop task progress");
            task.verification_error = Some(format!("未能保存任务进度：{error}"));
        }
        bridge.update_resource(task).await;
    }

    pub(super) async fn document_completion_feedback(&self) -> Result<Option<String>, acp::Error> {
        let bridge = self.tool_bridge_handle();
        let delivery = bridge
            .read_resource::<super::desktop_delivery::DesktopDelivery>()
            .await
            .unwrap_or_default();
        if let Some(error) = &delivery.verification_error {
            return Err(acp::Error::internal_error()
                .data(format!("交付校验未完成，请核对已有文件后再继续。{error}")));
        }
        let mut task = document::task_snapshot(&bridge.shared_resources().await).await;
        if delivery.has_refusal() {
            delivery.filter_refused_sources(&mut task);
        }
        let Some(feedback) = task.pending_feedback() else {
            // Missing declared deliverables are corrected by the agent before
            // the turn ends, never handed to the user as a verification task.
            let missing_declared = delivery.missing_declared_outputs();
            if !missing_declared.is_empty() {
                let mut gate = bridge
                    .read_resource::<DocumentGate>()
                    .await
                    .unwrap_or_default();
                if !gate.delivery_feedback_sent {
                    gate.delivery_feedback_sent = true;
                    bridge.update_resource(gate).await;
                    return Ok(Some(format!(
                        "以下声明的交付文件尚未找到或无法打开：{}。请先生成这些文件，或修正 todo_write.expectedOutputs 与最终回复；不要声称未生成的文件已经交付。",
                        missing_declared.join("、")
                    )));
                }
            }
            // A mention of a file (including a proposed future export) is
            // never a reason to start a write or request permission.
            if !delivery.has_receipts() {
                return Ok(None);
            }
            let missing = super::desktop_delivery::missing_outputs(
                &delivery,
                self.tool_context.cwd.as_path(),
            )
            .await;
            if missing.is_empty() {
                return Ok(None);
            }
            // A mismatch after a confirmed write can be an external edit.
            // Never retry that write or regenerate a reply to fix a checksum.
            return Err(acp::Error::internal_error().data(format!(
                "以下文件与保存时的回执不符，或已无法打开。已保留现有文件，请核对后继续。\n{}",
                missing.join("\n")
            )));
        };
        let covered = task.documents.values().map(|d| d.covered()).sum();
        let mut gate = bridge
            .read_resource::<DocumentGate>()
            .await
            .unwrap_or_default();
        gate.stalled = if covered != gate.covered {
            0
        } else {
            gate.stalled + 1
        };
        gate.covered = covered;
        bridge.update_resource(gate.clone()).await;
        if gate.stalled >= 3 {
            return Err(acp::Error::internal_error().data("资料处理尚未完成：模型连续多次未继续读取剩余内容。已保存读取进度和阶段成果，可以在当前任务中继续处理。"));
        }
        Ok(Some(feedback))
    }

    pub(super) async fn finish_document_task(&self) -> Result<(), acp::Error> {
        let bridge = self.tool_bridge_handle();
        let resources = bridge.shared_resources().await;
        let delivery = bridge
            .read_resource::<super::desktop_delivery::DesktopDelivery>()
            .await;
        // The goal controller can pause or block even when inference ended normally.
        if let Some(id) = delivery.as_ref().and_then(|d| d.goal_id.as_ref())
            && self.goal_tracker.lock().snapshot().is_some_and(|g| {
                &g.goal_id == id && g.status != crate::session::goal_tracker::GoalStatus::Complete
            })
        {
            return Ok(());
        }
        if delivery.as_ref().is_some_and(|d| d.has_refusal())
            && document::task_snapshot(&resources)
                .await
                .pending_feedback()
                .is_some()
        {
            // Keep the partial coverage on disk. A refusal must not trigger
            // another read or turn the useful partial answer into an error.
            return Ok(());
        }
        document::finish_task(&resources)
            .await
            .map_err(|e| acp::Error::internal_error().data(format!("资料任务进度保存失败：{e}")))?;
        if let Some(mut delivery) = delivery {
            delivery.complete();
            if let Some(folder) = bridge.read_resource::<SessionFolder>().await {
                delivery.save(&folder.0).map_err(|e| {
                    acp::Error::internal_error().data(format!("交付任务完成状态保存失败：{e}"))
                })?;
            }
            bridge.update_resource(delivery).await;
        }
        Ok(())
    }

    /// Keep the full output on disk and in the UI; only the model projection
    /// is bounded. Never cut without a working retrieval path.
    pub(super) async fn bound_tool_text(
        &self,
        result: &mut ToolResultItem,
        cap: usize,
        executed_here: bool,
        original: Option<&Arc<str>>,
    ) -> Result<(), acp::Error> {
        if result.content.len() <= cap {
            return Ok(());
        }
        if let Some(reference) = &result.full_output {
            result.content = render_tool_preview(&result.content, reference, cap);
            return Ok(());
        }
        let bridge = self.tool_bridge_handle();
        let Some(folder) = bridge.read_resource::<SessionFolder>().await else {
            return Err(acp::Error::internal_error().data(
                "工具输出超过本次处理容量，且无法保存完整内容。本轮已停止，请在当前任务重试。",
            ));
        };
        if !executed_here
            && original.is_none()
            && let Some((prefix, reference)) = legacy_tool_preview(&result.content, &folder.0)
            && super::tool_result_files::verify_legacy_reference(
                folder.0.clone(),
                reference.path.clone().into(),
                reference.bytes,
                result.tool_call_id.clone(),
                prefix.to_owned(),
            )
            .await
            .unwrap_or(false)
        {
            result.content = render_tool_preview(&result.content, &reference, cap);
            result.full_output = Some(reference);
            return Ok(());
        }
        let original = original.unwrap_or(&result.content);
        let path = self
            .tool_result_files
            .save(
                &folder.0,
                &result.tool_call_id,
                original.clone(),
                executed_here.then_some(self.session_info.id.0.as_ref()),
            )
            .await
            .map_err(|e| acp::Error::internal_error().data(format!("保存工具结果失败：{e}")))?;
        let reference = ToolResultReference {
            path: path.to_string_lossy().into_owned(),
            bytes: original.len() as u64,
        };
        result.content = render_tool_preview(&result.content, &reference, cap);
        result.full_output = Some(reference);
        Ok(())
    }

    pub(super) async fn tool_text_cap(&self) -> usize {
        let cw = self
            .chat_state_handle
            .get_sampling_config()
            .await
            .map(|c| c.context_window.get())
            .unwrap_or(128_000);
        (cw / 8).clamp(4096, 24 * 1024) as usize
    }

    /// Fit a request projection without changing durable chat history. Long
    /// historical results remain retrievable; assistant findings are retained.
    pub(super) async fn bound_request(
        &self,
        request: &mut ConversationRequest,
    ) -> Result<(), RequestBudgetError> {
        let originals = std::mem::take(&mut request.soft_trimmed_tool_results);
        let Some(config) = self.chat_state_handle.get_sampling_config().await else {
            return Ok(());
        };
        let window = config.context_window.get();
        let reserve = u64::from(
            request
                .max_output_tokens
                .or(config.max_completion_tokens)
                .unwrap_or(4096),
        );
        let available = window.saturating_sub(reserve).saturating_sub(window / 20);
        let latest_call = request
            .items
            .iter()
            .rposition(
                |item| matches!(item, ConversationItem::Assistant(a) if !a.tool_calls.is_empty()),
            )
            .unwrap_or(request.items.len());
        if !originals.is_empty()
            && let Some(folder) = self
                .tool_bridge_handle()
                .read_resource::<SessionFolder>()
                .await
        {
            for item in &mut request.items {
                let ConversationItem::ToolResult(result) = item else {
                    continue;
                };
                let Some(original) = originals.get(&result.tool_call_id) else {
                    continue;
                };
                if result.full_output.is_some() {
                    continue;
                }
                match self
                    .tool_result_files
                    .restore_existing(&folder.0, &result.tool_call_id, original.clone())
                    .await
                {
                    Ok(Some(path)) => {
                        let reference = ToolResultReference {
                            path: path.to_string_lossy().into_owned(),
                            bytes: original.len() as u64,
                        };
                        result.content =
                            format!("{}{}", result.content, reference.preview_footer()).into();
                        result.full_output = Some(reference);
                    }
                    Ok(None) => {}
                    Err(error) => {
                        tracing::warn!(%error, "unable to restore soft-trimmed tool result")
                    }
                }
            }
        }
        for cap in [24 * 1024, 8 * 1024, 2048] {
            if crate::sampling::estimate_request_tokens(request) <= available {
                return Ok(());
            }
            for item in request.items.iter_mut().take(latest_call) {
                if let ConversationItem::ToolResult(result) = item
                    && result.content.len() > cap
                {
                    let original = originals.get(&result.tool_call_id);
                    self.bound_tool_text(result, cap, false, original).await?;
                }
            }
        }
        let estimated = crate::sampling::estimate_request_tokens(request);
        if estimated > available {
            echo_agent_telemetry::unified_log::info(
                "shell.context.input_budget_exceeded",
                Some(self.session_info.id.0.as_ref()),
                Some(serde_json::json!({
                    "request_estimate": estimated,
                    "available_input": available,
                    "output_reserve": reserve,
                    "context_window": window,
                    "tracked_tokens": self.chat_state_handle.get_estimated_total_tokens().await,
                })),
            );
            return Err(RequestBudgetError::Exceeded);
        }
        Ok(())
    }
}
