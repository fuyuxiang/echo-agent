//! Tool-call execution concern for `SessionActor`: the model-output →
//! tool-execution pipeline (`execute_tool_calls`, `prepare_tool_call`,
//! tool-call start/success/error notifications, and sampling-event handling).
//!
//! `#[path]` child of `acp_session` (see the module comments there) so this
//! `impl SessionActor` block retains access to the actor's private fields and
//! the parent module's private helpers.
use super::desktop_delivery::Refusal;
use super::*;
use echo_agent_tools::desktop_office::OfficeCall;

fn permission_rejection_code(decision: &Decision, event: Option<&PermissionEvent>) -> &'static str {
    use echo_agent_workspace::permission::{PromptOutcomeKind, reasons};
    let outcome = event.filter(|event| event.user_prompted).and_then(|event| event.prompt_outcome.as_deref());
    if matches!(decision, Decision::PolicyDeny(_)) {
        "policy_denied"
    } else if event.is_none() || outcome == Some(PromptOutcomeKind::Error.wire_str()) {
        "permission_request_failed"
    } else if [
        PromptOutcomeKind::RejectOnce,
        PromptOutcomeKind::RejectAlwaysBash,
        PromptOutcomeKind::RejectAlwaysMcpTool,
        PromptOutcomeKind::RejectAlwaysDomain,
    ].iter().any(|kind| outcome == Some(kind.wire_str())) {
        "permission_rejected"
    } else if event.and_then(|event| event.decision_reason.as_deref()) == Some(reasons::SESSION_DENY) {
        "permission_rule_denied"
    } else {
        "permission_denied"
    }
}

fn desktop_action(
    input: &ToolInput,
    office: Option<&OfficeCall>,
    cwd: &std::path::Path,
    display: Option<&std::path::Path>,
) -> Refusal {
    use echo_agent_tools::types::resources::resolve_model_path;
    let read = |raw: &str| Refusal::Read(resolve_model_path(cwd, display, raw));
    if let Some(op) = office {
        if let Some(path) = &op.output {
            return Refusal::Write(vec![path.clone()]);
        }
        return match op.reads.as_slice() {
            [] => Refusal::Local(op.name.clone()),
            [path] => Refusal::Read(path.clone()),
            paths => Refusal::Reads(paths.to_vec()),
        };
    }
    match input {
        ToolInput::ReadFile(r) => read(&r.path),
        ToolInput::ListDir(r) => read(&r.target_directory),
        ToolInput::Grep(r) => read(r.path.as_deref().unwrap_or(".")),
        ToolInput::WebSearch(_) | ToolInput::WebFetch(_) => Refusal::Web,
        ToolInput::TodoWrite(_) => Refusal::Local("todo_write".into()),
        ToolInput::AskUserQuestion(_) => Refusal::Local("ask_user_question".into()),
        ToolInput::MemorySearch(_) | ToolInput::MemoryGet(_) => Refusal::Local("memory".into()),
        ToolInput::EnterPlanMode(_) | ToolInput::ExitPlanMode(_) => {
            Refusal::Local("plan_mode".into())
        }
        ToolInput::TaskOutput(_) | ToolInput::WaitTasks(_) => Refusal::Local("task_status".into()),
        ToolInput::SearchTool(_) => Refusal::Local("search_tool".into()),
        ToolInput::Write(_)
        | ToolInput::SearchReplace(_)
        | ToolInput::HashlineEdit(_) => {
            let paths = super::workspace_edits::write_paths(input, cwd, display);
            if paths.is_empty() {
                Refusal::Unknown
            } else {
                Refusal::Write(paths)
            }
        }
        _ => Refusal::Unknown,
    }
}

use futures::StreamExt;
use tracing::Instrument;
/// Whether a tool name is an MCP `create_pull_request` (qualified
/// `server__create_pull_request` or bare).
fn is_mcp_create_pull_request(tool_name: &str) -> bool {
    match crate::session::mcp_servers::parse_mcp_tool_name(tool_name) {
        Some((_, tool)) => tool == "create_pull_request",
        None => tool_name == "create_pull_request",
    }
}
/// One `tool.execution` span, wrapping a single dispatch attempt.
///
/// Outcome fields are declared `Empty` here because `record` on a field the span
/// never declared is silently dropped; [`record_tool_span_outcome`] fills them in
/// once the result is known.
fn tool_execution_span(
    parent: &tracing::Span,
    session_id: &str,
    prepared: &PreparedToolCall,
    tool_call_id: &str,
    retry: bool,
) -> tracing::Span {
    tracing::info_span!(
        parent: parent,
        "tool.execution",
        session_id = %session_id,
        tool_name = %prepared.tool_name,
        // Same value under both names: `tool_call_id` is the join key, `tool_use_id`
        // is kept for existing queries.
        tool_use_id = %tool_call_id,
        tool_call_id = %tool_call_id,
        retry,
        success = tracing::field::Empty,
        outcome = tracing::field::Empty,
        tool_input_size_bytes = prepared.raw_arguments.len() as i64,
        tool_result_size_bytes = tracing::field::Empty,
    )
}
/// Stamp the dispatch outcome on `span` and close it, returning whether the call
/// succeeded. Takes the span by value: these fields are recorded exactly once.
fn record_tool_span_outcome(
    span: tracing::Span,
    result: &Result<ToolRunResult, echo_agent_tool_runtime::ToolError>,
) -> bool {
    let (success, result_size) = match result {
        Ok(tool_result) => (
            !tool_result.output.is_error(),
            tool_result.prompt_text.len() as i64,
        ),
        Err(_) => (false, 0),
    };
    span.record("success", success);
    span.record("outcome", if success { "success" } else { "error" });
    span.record("tool_result_size_bytes", result_size);
    success
}
/// Execute read-only work in bounded runs, with mutating and unknown calls as barriers.
async fn dispatch_approved<F: std::future::Future>(
    dispatch_futures: Vec<(bool, F)>,
    dispatch_tx: tokio::sync::mpsc::UnboundedSender<F::Output>,
) {
    const MAX_PARALLEL_TOOLS: usize = 4;
    let mut active = futures::stream::FuturesUnordered::new();
    for (parallel, dispatch) in dispatch_futures {
        if parallel {
            if active.len() == MAX_PARALLEL_TOOLS
                && let Some(item) = active.next().await
                && dispatch_tx.send(item).is_err()
            {
                return;
            }
            active.push(dispatch);
        } else {
            while let Some(item) = active.next().await {
                if dispatch_tx.send(item).is_err() {
                    return;
                }
            }
            if dispatch_tx.send(dispatch.await).is_err() {
                return;
            }
        }
    }
    while let Some(item) = active.next().await {
        if dispatch_tx.send(item).is_err() {
            break;
        }
    }
}

#[cfg(test)]
#[tokio::test]
async fn dispatch_respects_the_read_limit_and_mutation_barrier() {
    use std::cell::Cell;
    let active = Cell::new(0);
    let maximum = Cell::new(0);
    let mutation_finished = Cell::new(false);
    let futures = (0..9)
        .map(|index| {
            let (active, maximum, mutation_finished) = (&active, &maximum, &mutation_finished);
            let mutates = index == 6;
            (!mutates, async move {
                if mutates {
                    assert_eq!(active.get(), 0);
                }
                if index > 6 {
                    assert!(mutation_finished.get());
                }
                active.set(active.get() + 1);
                maximum.set(maximum.get().max(active.get()));
                tokio::task::yield_now().await;
                active.set(active.get() - 1);
                if mutates {
                    mutation_finished.set(true);
                }
                index
            })
        })
        .collect();
    let (send, mut receive) = tokio::sync::mpsc::unbounded_channel();
    dispatch_approved(futures, send).await;
    let mut completed = Vec::new();
    while let Some(index) = receive.recv().await {
        completed.push(index);
    }
    assert_eq!(maximum.get(), 4);
    assert_eq!(completed.len(), 9);
    assert_eq!(completed[6], 6);
}
/// Blocking wait tools that should abort when a mid-turn interjection is pending.
fn is_interruptible_wait_tool(tool_name: &str, args: &serde_json::Value) -> bool {
    match tool_name {
        "get_task_output"
        | "get_command_or_subagent_output"
        | "get_task_or_subagent_output"
        | "get_terminal_command_output" => echo_agent_tool_types::task_output_waits_from_json(args),
        "wait_tasks" | "wait_commands_or_subagents" | "wait_tasks_or_subagents" => true,
        "Await" | "AwaitShell" => true,
        _ => false,
    }
}
async fn wait_for_pending_interjection(buf: &InterjectionBuffer<acp::ImageContent>) {
    loop {
        if !buf.is_empty() {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
}
use crate::tools::tool_context::BlockingWaitGuard;
/// Model-facing result when a wait is aborted for a pending interjection.
fn interrupted_wait_tool_result(args: &serde_json::Value) -> ToolRunResult {
    interrupted_wait_tool_result_with_msg(args, "Wait interrupted: the user sent a message.")
}
/// [`interrupted_wait_tool_result`] with a caller-chosen model-facing message.
fn interrupted_wait_tool_result_with_msg(args: &serde_json::Value, msg: &str) -> ToolRunResult {
    use echo_agent_tool_types::{TaskOutputOutput, TaskOutputResult};
    let task_id = args
        .get("task_ids")
        .and_then(|v| v.as_array())
        .and_then(|a| a.first())
        .and_then(|v| v.as_str())
        .or_else(|| args.get("task_id").and_then(|v| v.as_str()))
        .unwrap_or("")
        .to_string();
    let result = TaskOutputResult {
        task_id,
        command: String::new(),
        status: "cancelled".to_string(),
        exit_code: None,
        started: String::new(),
        ended: None,
        duration_secs: 0.0,
        output: msg.to_string(),
        output_file: String::new(),
        truncated: false,
        truncation_hint: String::new(),
        raw_output_bytes: msg.len(),
    };
    ToolRunResult {
        output: ToolsToolOutput::TaskOutput(TaskOutputOutput::Result(result)),
        prompt_text: msg.to_string(),
        effective_tool_name: None,
    }
}
/// Clears `awaiting_plan_approval` (and re-persists) when the
/// [`SessionActor::request_plan_approval`] await **resolves** (a decision came
/// back) or is **dropped** (the model turn was cancelled) — so a cancelled
/// in-session approval can never strand the bit `true`.
///
/// It is deliberately [`disarm`](Self::disarm)ed on the client-disconnect
/// (quit) path: there the approval is genuinely still pending, so the bit must
/// stay `true` on disk for the next resume to re-park it.
/// `PlanModeState` writes are immediate (no debounce), so writing `false` here
/// would race the quit and lose the gate.
struct AwaitingApprovalGuard<'a>(&'a SessionActor);
impl AwaitingApprovalGuard<'_> {
    /// Keep `awaiting_plan_approval` set (skip the clear-on-drop). Used when the
    /// client disconnected without answering, so resume re-parks the approval.
    fn disarm(self) {
        std::mem::forget(self);
    }
}
impl Drop for AwaitingApprovalGuard<'_> {
    fn drop(&mut self) {
        self.0.plan_mode.lock().set_awaiting_plan_approval(false);
        self.0.persist_plan_mode_state();
    }
}
/// Outcome of reading the on-disk plan file for the exit-plan intercept path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum PlanFileRead {
    Present(String),
    Absent,
    Unreadable,
}
/// Classify a plan-file read result into present / absent / unreadable.
pub(super) fn classify_plan_file_read(result: Result<String, std::io::Error>) -> PlanFileRead {
    match result {
        Ok(text) if !text.trim().is_empty() => PlanFileRead::Present(text),
        Ok(_) => PlanFileRead::Absent,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => PlanFileRead::Absent,
        Err(_) => PlanFileRead::Unreadable,
    }
}
/// Whether to intercept exit-plan tools for client-side plan approval.
///
/// A mode-switch back to agent with `PlanFileRead::Absent` skips intercept
/// (leaving without approving is allowed). `Present` / `Unreadable` still intercept
/// (unreadable = fail-closed, empty approval UI rather than silent exit).
pub(super) fn should_intercept_exit_plan_approval(
    is_exit_plan_mode: bool,
    is_cursor_switch_to_agent: bool,
    is_cursor_create_plan: bool,
    plan_read: &PlanFileRead,
) -> bool {
    if !is_exit_plan_mode && !is_cursor_switch_to_agent && !is_cursor_create_plan {
        return false;
    }
    if is_cursor_switch_to_agent && matches!(plan_read, PlanFileRead::Absent) {
        return false;
    }
    true
}
/// Whether this tool call exits file-backed plan mode (not inline plan creation).
pub(super) fn is_file_backed_exit_plan_input(tool_input: &ToolInput) -> bool {
    if matches!(tool_input, ToolInput::ExitPlanMode(_)) {
        return true;
    }
    false
}
pub(super) fn is_file_backed_exit_plan_kind(
    kind: Option<echo_agent_tools::types::tool::ToolKind>,
) -> bool {
    matches!(
        kind,
        Some(echo_agent_tools::types::tool::ToolKind::ExitPlan)
    )
}
/// Split ExitPlan-kind calls into the tail so they run after the rest of the batch.
fn split_exit_plan_tail(
    calls: Vec<crate::sampling::types::ToolCallResponse>,
    kind_of: impl Fn(&str) -> Option<echo_agent_tools::types::tool::ToolKind>,
) -> (
    Vec<crate::sampling::types::ToolCallResponse>,
    Vec<crate::sampling::types::ToolCallResponse>,
) {
    calls
        .into_iter()
        .partition(|call| !is_file_backed_exit_plan_kind(kind_of(&call.function.name)))
}
/// Verdict for a tool call evaluated against the plan-mode edit gate.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum PlanEditGate {
    /// Execute normally (plan mode inactive, not an edit, or allowed target).
    Allow,
    /// EchoAgent-toolset edit outside the plan file (plan-file-only rule).
    RejectNonPlanFile,
}
/// Gate edit-class tool calls while plan mode is active.
///
/// Plan mode is read-only **in every permission mode, including
/// always-approve**: the permission manager's YOLO fast path deliberately
/// knows nothing about plan mode, so this gate — not the permission system —
/// is what enforces it. Two rules, matching the two toolsets' contracts:
///
/// - **Compat-toolset `Write`/`StrReplace`**: any markdown
///   file is editable in plan mode (plan docs are written with these
///   same tools); everything else is rejected. Pre-existing behavior.
/// - **Compat-toolset `Delete`** is **not** on the markdown carve-out: it maps to
///   `AccessKind::Edit` and is plan-file-only (same as echoagent edits). Deleting
///   an arbitrary `.md` in plan mode must not pass.
/// - **Every other edit tool** (`AccessKind::Edit`) is restricted to the plan
///   file itself, via the same predicate that auto-approves plan-file edits
///   ([`PlanModeTracker::should_auto_approve_edit`]) so the gate and the
///   permission bypass can never disagree.
///
/// Non-edit tools (bash, read, grep, MCP, web) are never gated here; they
/// flow to the normal permission path, where yolo may still auto-approve
/// them. `enter_plan_mode` / `exit_plan_mode` map to `AccessKind::Read` and
/// are likewise never gated.
pub(super) fn plan_mode_edit_gate(
    tracker: &crate::session::plan_mode::PlanModeTracker,
    tool_input: &ToolInput,
    access_kind: &AccessKind,
) -> PlanEditGate {
    if !tracker.is_active() {
        return PlanEditGate::Allow;
    }
    if matches!(tool_input, ToolInput::Task(_)) {
        return PlanEditGate::Allow;
    }
    match access_kind {
        AccessKind::Edit(path) if !tracker.should_auto_approve_edit(Path::new(path)) => {
            PlanEditGate::RejectNonPlanFile
        }
        _ => PlanEditGate::Allow,
    }
}
/// Typed view of an `exit_plan_mode` approval decision. The wire type
/// (`ExitPlanModeExtResponse`) carries `outcome` as a string; both the mid-turn
/// intercept and the resume re-park match on this enum instead. Unknown /
/// unrecognized outcomes map to [`Cancelled`](Self::Cancelled) so the session
/// fails CLOSED (stays in plan mode) rather than auto-approving.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum PlanApprovalOutcome {
    Approved,
    Cancelled,
    Abandoned,
}
impl PlanApprovalOutcome {
    fn from_response(
        resp: &echo_agent_tools::implementations::echo_agent_build::exit_plan_mode::ExitPlanModeExtResponse,
    ) -> Self {
        match resp.outcome.as_str() {
            "approved" => Self::Approved,
            "abandoned" => Self::Abandoned,
            _ => Self::Cancelled,
        }
    }
}
/// Classify an `ext_method` failure: `true` when the reverse-request could not
/// be DELIVERED to any client (no interactive client wired — headless / SDK),
/// `false` when it was delivered but the client went away before answering
/// (quit / disconnect / leader restart).
///
/// Uses `echo_agent_acp`'s TYPED [`AcpChannelFailure`](echo_agent_acp::AcpChannelFailure)
/// discriminant (carried in the error's `data`) rather than substring-matching
/// another crate's message text: `SendFailed` (enqueue failed → no connection) →
/// `true`; `RecvFailed` (delivered then dropped) → `false`. Any other error
/// (including a non-`acp_send` error) defaults to `false` so the approval is
/// kept pending and never auto-approved.
fn ext_method_no_client(err: &acp::Error) -> bool {
    matches!(
        echo_agent_acp::acp_channel_failure(err),
        Some(echo_agent_acp::AcpChannelFailure::SendFailed)
    )
}
/// Model-facing turn injected after a resumed plan is approved.
const PLAN_APPROVED_IMPLEMENT_MESSAGE: &str = "The user approved the following plan. Implement only this approved snapshot. Changes to plan.md after approval require separate confirmation.";
/// Shared "revise the plan" message for the request-changes outcome, used by
/// both the mid-turn intercept and the resume re-park.
fn revise_plan_message(feedback: &str) -> String {
    let feedback = feedback.trim();
    if feedback.is_empty() {
        "The user wants to revise the plan. \
         Ask the user what changes they would like to make."
            .to_string()
    } else {
        format!("The user wants to revise the plan. The user said:\n{feedback}")
    }
}
/// What the resume re-park does with the user's decision. Extracted
/// from `resume_plan_approval` so the branch logic is unit-testable without
/// driving a real turn.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum ResumeAction {
    /// Approved: leave plan mode and start an implement turn (Agent mode).
    LeaveAndImplement,
    /// Request changes: stay in plan mode and start a revise turn (Plan mode).
    StayAndRevise(String),
    /// Abandoned: leave plan mode and wait for the user (no turn).
    LeaveOnly,
}
fn resume_action_for(outcome: PlanApprovalOutcome, feedback: Option<String>) -> ResumeAction {
    plan_approval_action_for(outcome, feedback, true)
}
/// The same approval decision applies to a running turn and a restored plan.
/// An empty/unavailable plan file does not invalidate explicit user feedback.
fn plan_approval_action_for(
    outcome: PlanApprovalOutcome,
    feedback: Option<String>,
    has_plan_content: bool,
) -> ResumeAction {
    match outcome {
        PlanApprovalOutcome::Approved => ResumeAction::LeaveAndImplement,
        PlanApprovalOutcome::Cancelled => {
            let message = if has_plan_content
                || feedback
                    .as_deref()
                    .is_some_and(|value| !value.trim().is_empty())
            {
                revise_plan_message(feedback.as_deref().unwrap_or(""))
            } else {
                "The user does not want to exit plan mode. \
                 Continue planning and ask the user what they would like to do."
                    .to_string()
            };
            ResumeAction::StayAndRevise(message)
        }
        PlanApprovalOutcome::Abandoned => ResumeAction::LeaveOnly,
    }
}
impl SessionActor {
    /// Merge the canonical `echo.agent/tool` identity envelope into a tool-call
    /// event's `_meta`, resolving the tool from the live toolset by wire name.
    pub(super) fn stamp_tool_meta(
        &self,
        existing: Option<acp::Meta>,
        wire_name: &str,
        parsed: Option<&ToolInput>,
    ) -> Option<acp::Meta> {
        let toolset = self.agent.borrow().tool_bridge().toolset();
        echo_agent_tools::normalization::merge_tool_meta(
            &toolset,
            existing.map(serde_json::Value::Object),
            wire_name,
            parsed,
        )
        .and_then(|v| v.as_object().cloned())
    }
    #[cfg(test)]
    pub(super) async fn execute_tool_calls(
        &self,
        tool_calls: Vec<crate::sampling::types::ToolCallResponse>,
    ) -> Result<ToolLoop, acp::Error> {
        self.execute_tool_calls_observed(&mut Default::default(), tool_calls)
            .await
    }

    #[tracing::instrument(
        name = "tools.execute",
        skip_all,
        fields(
            tool_count = tool_calls.len(),
            model_id,
            session_id = %self.session_info.id.0
        )
    )]
    pub(super) async fn execute_tool_calls_observed(
        &self,
        observations: &mut super::turn::StepObservations,
        tool_calls: Vec<crate::sampling::types::ToolCallResponse>,
    ) -> Result<ToolLoop, acp::Error> {
        if let Some(cfg) = self.chat_state_handle.get_sampling_config().await {
            tracing::Span::current().record("model_id", cfg.model.as_str());
        }
        let mut final_result: Option<ToolLoop> = None;
        let mut deferred_followups: Vec<ConversationItem> = Vec::new();
        let tool_calls = self.reject_excess_media_gen_calls(tool_calls).await?;
        if !tool_calls.is_empty() {
            if tool_calls.len() > 1 {
                let kind_of = |name: &str| self.agent.borrow().tool_bridge().tool_kind(name);
                let (body, tail) = split_exit_plan_tail(tool_calls, kind_of);
                if !body.is_empty() {
                    self.execute_tool_calls_batch(
                        observations,
                        body,
                        &mut deferred_followups,
                        &mut final_result,
                    )
                    .await?;
                }
                if !tail.is_empty() {
                    self.execute_tool_calls_batch(
                        observations,
                        tail,
                        &mut deferred_followups,
                        &mut final_result,
                    )
                    .await?;
                }
            } else {
                self.execute_tool_calls_batch(
                    observations,
                    tool_calls,
                    &mut deferred_followups,
                    &mut final_result,
                )
                .await?;
            }
        }
        {
            let _span = if !deferred_followups.is_empty() {
                Some(
                    tracing::info_span!(
                        "tools.deferred_followups",
                        count = deferred_followups.len()
                    )
                    .entered(),
                )
            } else {
                None
            };
            for chat in deferred_followups {
                self.chat_state_handle.push_user_message(chat);
            }
        }
        self.drain_interjections_at_safe_point().await;
        self.flush_pending_skill_reminders().await;
        if let Some(final_result) = final_result {
            return Ok(final_result);
        }
        Ok(ToolLoop::Continue)
    }
    /// Per-name media-gen counts that exceed this session's cap.
    pub(super) fn media_gen_over_cap(
        &self,
        calls: &[echo_agent_sampling_types::ToolCall],
    ) -> Vec<echo_agent_tools::media_gen_limits::MediaGenOverCap> {
        let kind_of = |name: &str| self.agent.borrow().tool_bridge().tool_kind(name);
        echo_agent_tools::media_gen_limits::over_cap_by_name(
            calls.iter().map(|c| (c.name.as_str(), kind_of(&c.name))),
            &self.rebuild_spec.media_gen_batch_limits,
        )
    }
    /// Every rejected tool_use id still gets a tool_result so the provider batch stays paired.
    /// Registers Pending `ToolCall` then Failed `ToolCallUpdate` (via
    /// `handle_tool_not_executed`) so clients do not orphan the update.
    async fn reject_excess_media_gen_calls(
        &self,
        tool_calls: Vec<crate::sampling::types::ToolCallResponse>,
    ) -> Result<Vec<crate::sampling::types::ToolCallResponse>, acp::Error> {
        let kind_of = |name: &str| self.agent.borrow().tool_bridge().tool_kind(name);
        let (allowed, rejected) = echo_agent_tools::media_gen_limits::partition_media_gen_batch(
            tool_calls,
            |c| c.function.name.as_str(),
            |c| kind_of(&c.function.name),
            &self.rebuild_spec.media_gen_batch_limits,
        );
        if rejected.is_empty() {
            return Ok(allowed);
        }
        let rejected_count = rejected.len();
        let mut rejected_by_name: std::collections::HashMap<String, usize> =
            std::collections::HashMap::new();
        for (call, reason) in rejected {
            let tool_name = call.function.name.clone();
            *rejected_by_name.entry(tool_name.clone()).or_default() += 1;
            let tool_call_id = acp::ToolCallId::new(std::sync::Arc::from(call.id.clone()));
            let early_raw_input =
                serde_json::from_str::<serde_json::Value>(&call.function.arguments).ok();
            let meta = self.stamp_tool_meta(None, &tool_name, None);
            self.send_update(
                acp::SessionUpdate::ToolCall(
                    acp::ToolCall::new(tool_call_id.clone(), tool_name.clone())
                        .kind(acp::ToolKind::Other)
                        .status(acp::ToolCallStatus::Pending)
                        .raw_input(early_raw_input)
                        .meta(meta),
                ),
                None,
            )
            .await;
            self.handle_tool_not_executed(&call.id, &tool_call_id, reason)
                .await?;
        }
        let limits = &self.rebuild_spec.media_gen_batch_limits;
        for (name, rejected_n) in &rejected_by_name {
            let max = self
                .agent
                .borrow()
                .tool_bridge()
                .tool_kind(name)
                .and_then(|k| echo_agent_tools::media_gen_limits::max_calls_per_batch(k, limits))
                .unwrap_or(0);
            let admitted = allowed.iter().filter(|c| c.function.name == *name).count();
            echo_agent_telemetry::unified_log::info(
                "shell.media_gen.batch_rejected",
                Some(self.session_info.id.0.as_ref()),
                Some(serde_json::json!({
                    "tool_name": name,
                    "total": admitted + rejected_n,
                    "rejected": rejected_n,
                    "max": max,
                    "disposition": "first_k_tail",
                })),
            );
        }
        tracing::warn!(
            session_id = %self.session_info.id.0,
            rejected = rejected_count,
            allowed = allowed.len(),
            "media_gen batch limit rejected tool calls"
        );
        Ok(allowed)
    }
    /// Prepare → dispatch → post-flight. Caller owns the outer tail flush.
    async fn execute_tool_calls_batch(
        &self,
        observations: &mut super::turn::StepObservations,
        tool_calls: Vec<crate::sampling::types::ToolCallResponse>,
        deferred_followups: &mut Vec<ConversationItem>,
        final_result: &mut Option<ToolLoop>,
    ) -> Result<(), acp::Error> {
        // A desktop Ask prompt can switch to Auto while this batch is
        // suspended. Snapshot its own transcript with the original request.
        if self.permissions.is_auto_mode() || self.is_desktop_permission_client() {
            let conversation = self.chat_state_handle.get_conversation().await;
            super::refresh_classifier_transcript(&self.permissions, &conversation);
        }
        let requested_in_batch = tool_calls.len();
        let mut approved: Vec<PreparedToolCall> = Vec::new();
        for call in tool_calls.into_iter() {
            if final_result.is_some() {
                let message = match &*final_result {
                    Some(ToolLoop::PermissionReject { .. }) => {
                        format!(
                            "Tool execution cancelled due to earlier permission rejection for tool `{}`",
                            call.function.name
                        )
                    }
                    Some(ToolLoop::Cancelled) => {
                        format!(
                            "Tool execution cancelled due to earlier user cancellation for tool `{}`",
                            call.function.name
                        )
                    }
                    Some(ToolLoop::FollowupMessage(_)) => {
                        format!(
                            "Tool execution cancelled due to earlier user followup message for tool `{}`",
                            call.function.name
                        )
                    }
                    _ => {
                        format!("Tool execution cancelled for tool `{}`", call.function.name)
                    }
                };
                self.chat_state_handle
                    .push_tool_result(ConversationItem::tool_result(call.id.clone(), message));
                continue;
            }
            self.emit_event(crate::session::events::Event::ToolStarted {
                tool_name: call.function.name.clone(),
            });
            self.observability_bridge
                .emit(
                    echo_agent_tool_protocol::session_event::SessionEvent::ToolCallStarted {
                        tool_call_id: call.id.clone(),
                        tool_name: call.function.name.clone(),
                        turn_number: self.current_turn_number.get(),
                    },
                )
                .await;
            let call_name = call.function.name.clone();
            match self.prepare_tool_call(call, deferred_followups).await? {
                Ok(prepared) => approved.push(prepared),
                Err(tool_loop) => {
                    self.events.tool_finished();
                    if let Some((server, tool)) =
                        crate::session::mcp_servers::parse_mcp_tool_name(&call_name)
                    {
                        let error_reason = match &tool_loop {
                            ToolLoop::PermissionReject { reason, .. } => reason.clone(),
                            ToolLoop::Cancelled => "cancelled".to_string(),
                            ToolLoop::FollowupMessage(_) => "followup".to_string(),
                            ToolLoop::HookDenied { hook_name, .. } => {
                                format!("hook_denied:{hook_name}")
                            }
                            other => format!("{other:?}"),
                        };
                        self.emit_event(echo_agent_session_events::Event::McpToolCallCompleted {
                            server_name: server.to_string(),
                            tool_name: tool.to_string(),
                            call_id: format!(
                                "{}{}{}",
                                server,
                                crate::session::mcp_servers::MCP_TOOL_NAME_DELIMITER,
                                tool
                            ),
                            duration_ms: 0,
                            success: false,
                            is_timeout: false,
                            error: Some(error_reason),
                            reconnect_attempted: false,
                            auth_retry_attempted: false,
                        });
                    }
                    if matches!(
                        tool_loop,
                        ToolLoop::PermissionReject { .. }
                            | ToolLoop::Cancelled
                            | ToolLoop::FollowupMessage(_)
                    ) && final_result.is_none()
                    {
                        *final_result = Some(tool_loop);
                    }
                }
            }
        }
        // A later rejection in this batch can invalidate an earlier approval.
        // Recheck the final (post-hook) targets before starting any dispatch.
        if approved.len() < requested_in_batch
            && let Some(task) = self
                .tool_bridge_handle()
                .read_resource::<super::desktop_delivery::DesktopDelivery>()
                .await
            && task.has_refusal()
        {
            let mut permitted = Vec::new();
            for prepared in approved {
                if super::desktop_approval::overlaps_refusal(&task, &prepared) {
                    self.report_unexecuted_tool(
                        &prepared.call_id,
                        &prepared.tool_call_id,
                        "This operation overlaps a declined action. Do not repeat it.".into(),
                        Some("permission_not_executed"),
                    )
                    .await?;
                    self.events.tool_finished();
                } else {
                    permitted.push(prepared);
                }
            }
            approved = permitted;
        }
        if approved.iter().any(|p| p.tool_name == "search_tool") {
            self.retry_auth_required_servers().await;
        }
        let shared_recovery = Arc::new(tokio::sync::OnceCell::<bool>::const_new());
        let workspace_ops = self.workspace_ops.clone();
        let pending_interjections = self.pending_interjections.clone();
        let session_id: Arc<str> = Arc::from(&*self.session_info.id.0);
        let batch_prompt = self
            .current_prompt_id
            .lock()
            .expect("current_prompt_id mutex poisoned")
            .clone();
        let batch = Arc::new(tokio::sync::Mutex::new(
            super::desktop_approval::ReviewBatch::default(),
        ));
        let dispatch_futures: Vec<_> = approved
            .iter()
            .enumerate()
            .map(|(idx, prepared)| {
                let prepared = Arc::new(prepared.clone());
                let batch = Arc::clone(&batch);
                let am = self.auth_manager.clone();
                let shared_recovery = Arc::clone(&shared_recovery);
                let workspace_ops = workspace_ops.clone();
                let session_id = session_id.clone();
                let pending_interjections = pending_interjections.clone();
                let blocking_wait_depth = self.tool_context.blocking_wait_depth.clone();
                let interruptible =
                    is_interruptible_wait_tool(&prepared.tool_name, &prepared.parsed_args);
                tracing::debug!(session_id = %session_id, prompt_id = ?batch_prompt, tool_call_id = %prepared.call_id,
                    mcp = crate::session::mcp_servers::parse_mcp_tool_name(&prepared.tool_name).is_some(), "actor tool dispatch");
                let parallel = interruptible || self.parallel_tool(&prepared);
                let mutation_path = self.tool_mutation_path(&prepared);
                let tools_execute_span = tracing::Span::current();
                let dispatch = async move {
                    let exec_start = std::time::Instant::now();
                    let tool_span = tool_execution_span(
                        &tools_execute_span,
                        session_id.as_ref(),
                        &prepared,
                        &prepared.call_id,
                        false,
                    );
                    let tool_span_for_record = tool_span.clone();
                    let run_tool = || {
                        let prepared = Arc::clone(&prepared);
                        let workspace_ops = workspace_ops.clone();
                        let session_id = session_id.clone();
                        let mutation_path = mutation_path.clone();
                        let batch = Arc::clone(&batch);
                        async move {
                            dispatch_tool(
                                &workspace_ops, &prepared, &session_id, mutation_path.as_deref(), &batch,
                            ).await
                        }
                    };
                    let result = if interruptible {
                        let _wait_guard = BlockingWaitGuard::enter(blocking_wait_depth.clone());
                        async {
                            tokio::select! {
                                biased;
                                result = call_with_auth_retry(
                                    am.as_ref(),
                                    Some(&shared_recovery),
                                    prepared.dispatch_target_name.as_deref().unwrap_or(&prepared.tool_name),
                                    run_tool,
                                ) => result,
                                _ = wait_for_pending_interjection(&pending_interjections) => {
                                    tracing::info!(
                                        tool = %prepared.tool_name,
                                        "abort wait tool: interjection pending"
                                    );
                                    Ok(interrupted_wait_tool_result(&prepared.parsed_args))
                                }
                            }
                        }
                        .instrument(tool_span)
                        .await
                    } else {
                        call_with_auth_retry(
                            am.as_ref(),
                            Some(&shared_recovery),
                            prepared.dispatch_target_name.as_deref().unwrap_or(&prepared.tool_name),
                            run_tool,
                        )
                        .instrument(tool_span)
                        .await
                    };
                    let duration_ms = exec_start.elapsed().as_millis() as u64;
                    let success = record_tool_span_outcome(tool_span_for_record, &result);
                    echo_agent_telemetry::unified_log::info(
                        "shell.tool.exec_done",
                        Some(session_id.as_ref()),
                        Some(serde_json::json!({
                            "tool_name": prepared.tool_name.as_str(),
                            "tool_call_id": prepared.call_id.as_str(),
                            "elapsed_ms": duration_ms,
                            "success": success,
                        })),
                    );
                    (idx, result, duration_ms)
                };
                (parallel, dispatch)
            })
            .collect();
        tokio::task::yield_now().await;
        let mut approved_slots: Vec<Option<PreparedToolCall>> =
            approved.into_iter().map(Some).collect();
        let (dispatch_tx, mut dispatch_rx) = tokio::sync::mpsc::unbounded_channel::<(
            usize,
            Result<ToolRunResult, echo_agent_tool_runtime::ToolError>,
            u64,
        )>();
        let drainer =
            tokio::spawn(dispatch_approved(dispatch_futures, dispatch_tx).in_current_span());
        let abort_dispatch = drainer.abort_handle();
        let _drainer_guard = crate::util::AbortOnDrop(drainer);
        let mut projection_error = None;
        while let Some((idx, result, duration_ms)) = dispatch_rx.recv().await {
            let prepared = approved_slots[idx]
                .take()
                .expect("dispatch index should match an approved slot exactly once");
            if let Some(super::desktop_approval::DesktopAuthorization::Reviewed(approval)) =
                &prepared.desktop_approval
                && let Some(wait_ms) = approval.take_wait_ms()
            {
                self.report_permission_wait_ms(&prepared.tool_call_id, wait_ms)
                    .await;
            }
            if let Err(error) = &result
                && let Some(refusal) = super::desktop_approval::refusal(error)
            {
                let super::desktop_approval::Refused::Reviewed(refusal) = refusal else {
                    self.report_unexecuted_tool(
                        &prepared.call_id,
                        &prepared.tool_call_id,
                        "Operation skipped after a batch refusal or cancellation.".into(),
                        Some("permission_not_executed"),
                    )
                    .await?;
                    self.events.tool_finished();
                    continue;
                };
                self.report_permission_wait(&prepared.tool_call_id, refusal.event.as_ref())
                    .await;
                let outcome = self
                    .handle_permission_refusal(
                        &refusal.decision,
                        refusal.event.as_ref(),
                        &prepared.call_id,
                        &prepared.tool_call_id,
                        &prepared.tool_name,
                        prepared.hook_tool_name(),
                        &prepared.parsed_args,
                        prepared.office.as_ref(),
                        prepared.desktop_action.as_ref(),
                    )
                    .await?;
                self.events.tool_finished();
                if !matches!(outcome, ToolLoop::Continue) && final_result.is_none() {
                    *final_result = Some(outcome);
                }
                continue;
            }
            self.signals_handle().record_tool_call(&prepared.tool_name);
            let tool_call_id = if prepared.call_id.is_empty() {
                tracing::warn!(
                    tool = %prepared.tool_name,
                    batch_idx = idx,
                    "tool call id empty; synthesizing join key"
                );
                format!("missing-call-id-{idx}")
            } else {
                prepared.call_id.clone()
            };
            self.events.tool_started(
                prepared.tool_name.clone(),
                tool_call_id.clone(),
                duration_ms,
            );
            let mut post_tool_use_result: Option<serde_json::Value> = None;
            let tool_result_size_bytes: Option<u64> = match &result {
                Ok(tool_result) => Some(tool_result.prompt_text.len() as u64),
                Err(_) => None,
            };
            let tool_failed = match &result {
                Ok(tool_result) => tool_result.output.is_error(),
                Err(_) => true,
            };
            let effective_tool_name = result
                .as_ref()
                .ok()
                .and_then(|res| res.effective_tool_name.clone())
                .or_else(|| prepared.dispatch_target_name.clone())
                .unwrap_or_else(|| prepared.tool_name.clone());
            let args = if prepared.dispatch_target_name.is_some() {
                prepared
                    .parsed_args
                    .get("tool_input")
                    .unwrap_or(&prepared.parsed_args)
            } else {
                &prepared.parsed_args
            };
            match &result {
                Ok(res) => {
                    // Omit volatile output filenames and elapsed time. Include
                    // actual growth even when the visible preview is truncated.
                    let stable = match &res.output {
                        ToolsToolOutput::TaskOutput(
                            echo_agent_tool_types::TaskOutputOutput::Result(r),
                        ) => Some(format!("{}:{}", r.progress_signature(), r.output)),
                        ToolsToolOutput::TaskOutput(
                            echo_agent_tool_types::TaskOutputOutput::MultiResult(batch),
                        ) => {
                            let mut results = batch
                                .results
                                .iter()
                                .map(|r| (&r.task_id, r.progress_signature(), &r.output))
                                .collect::<Vec<_>>();
                            results.sort_unstable();
                            Some(format!("{results:?}"))
                        }
                        ToolsToolOutput::Bash(b) => Some(format!(
                            "{}:{}:{}:{}",
                            b.exit_code, b.current_dir, b.total_bytes, b.output_for_prompt
                        )),
                        _ => None,
                    };
                    observations.record(
                        &effective_tool_name,
                        args,
                        tool_failed,
                        stable.as_deref().unwrap_or(&res.prompt_text),
                    );
                }
                Err(e) => observations.record(&effective_tool_name, args, true, &e.to_string()),
            }
            let tool_loop = match result {
                Ok(tool_result) => {
                    let office_output =
                        prepared.office.as_ref().and_then(|op| op.output.as_deref());
                    let plan = prepared.hook_tool_name() == "todo_write";
                    if !tool_failed
                        && (office_output.is_some() || plan || !prepared.output_targets.is_empty())
                        && let Some(mut task) = self
                            .tool_bridge_handle()
                            .read_resource::<super::desktop_delivery::DesktopDelivery>()
                            .await
                        && task.desktop
                    {
                        if let ToolsToolOutput::Todo(echo_agent_tools::types::output::TodoWriteOutput::TodosUpdated(plan)) = &tool_result.output
                            && let Err(reason) = task.update_plan(args, plan.todos.iter().any(|item| {
                                use echo_agent_tools::implementations::echo_agent_build::todo::TodoStatus;
                                matches!(item.status, TodoStatus::InProgress | TodoStatus::Completed)
                            }))
                        {
                            self.push_system_reminder(reason);
                        }
                        for path in &prepared.output_targets {
                            task.record_write(
                                path,
                                self.file_state_tracker
                                    .active_tool_digest(path, task.workspace_root()),
                            );
                        }
                        if let Some(path) = office_output {
                            if let Err(reason) = task.record_receipt(path, &tool_result.prompt_text)
                            {
                                tracing::warn!(reason, "invalid local delivery receipt");
                                task.verification_error = Some(reason.into());
                            }
                        }
                        self.save_delivery_progress(task).await;
                    }
                    let drained = DrainedToolSuccess::new(tool_result);
                    post_tool_use_result = self
                        .may_have_hooks_for(echo_agent_hooks::event::HookEventName::PostToolUse)
                        .then(|| {
                            serde_json::to_value(drained.output())
                                .unwrap_or(serde_json::Value::Null)
                        });
                    let followups = self
                        .handle_bridge_tool_success(
                            &prepared.tool_call_id,
                            &prepared.call_id,
                            &prepared.tool_name,
                            &effective_tool_name,
                            drained,
                            prepared.concatenated_json_count,
                            &prepared.model_id,
                            &prepared.parsed_args,
                        )
                        .await;
                    match followups {
                        Ok(items) => deferred_followups.extend(items),
                        Err(error) => {
                            // Stop dispatch, but finish reporting this call and preserve
                            // results already returned by parallel tools.
                            abort_dispatch.abort();
                            dispatch_rx.close();
                            projection_error.get_or_insert(error);
                        }
                    }
                    if prepared.tool_name == "search_tool" {
                        let pi = self.chat_state_handle.get_prompt_index().await as i64;
                        self.last_search_prompt_index
                            .store(pi, std::sync::atomic::Ordering::Relaxed);
                    }
                    ToolLoop::Continue
                }
                Err(err) => {
                    let err: anyhow::Error = err.into();
                    let err_followups = self
                        .handle_tool_error(
                            &prepared.tool_call_id,
                            &prepared.call_id,
                            &prepared.tool_name,
                            prepared.dispatch_target_name.as_deref(),
                            &err,
                            &prepared.model_id,
                        )
                        .await;
                    deferred_followups.extend(err_followups);
                    if self.may_have_hooks_for(
                        echo_agent_hooks::event::HookEventName::PostToolUseFailure,
                    ) {
                        let raw_input: serde_json::Value =
                            serde_json::from_str(&prepared.raw_arguments)
                                .unwrap_or(serde_json::Value::Null);
                        let (tool_input_value, tool_input_truncated) =
                            echo_agent_hooks::event::truncate_payload(raw_input);
                        let hook_tool_name = prepared.hook_tool_name();
                        self.dispatch_hook(
                            echo_agent_hooks::event::HookEventName::PostToolUseFailure,
                            echo_agent_hooks::event::HookPayload::PostToolUseFailure {
                                tool_name: hook_tool_name.to_owned(),
                                tool_use_id: prepared.call_id.clone(),
                                tool_input: tool_input_value,
                                tool_input_truncated,
                                error: format!("{err:#}"),
                                subagent_type: self.subagent_type_label(),
                            },
                            None,
                            Some(hook_tool_name),
                        )
                        .await;
                    }
                    ToolLoop::Continue
                }
            };
            {
                let bridge = self.agent.borrow().tool_bridge().clone();
                if let Some(effects) = bridge.apply_pending_skill_update().await {
                    if let Some(item) = self.wrap_skill_reminder(&effects) {
                        deferred_followups.push(item);
                    }
                    if effects.send_available_commands {
                        self.send_available_commands_update().await;
                    }
                }
            }
            if let Some(tool_result_value) = post_tool_use_result {
                let raw_input: serde_json::Value = serde_json::from_str(&prepared.raw_arguments)
                    .unwrap_or(serde_json::Value::Null);
                let (tool_input_value, tool_input_truncated) =
                    echo_agent_hooks::event::truncate_payload(raw_input);
                let (tool_result_val, tool_result_truncated) =
                    echo_agent_hooks::event::truncate_payload(tool_result_value);
                let hook_tool_name = prepared.hook_tool_name();
                self.dispatch_hook(
                    echo_agent_hooks::event::HookEventName::PostToolUse,
                    echo_agent_hooks::event::HookPayload::PostToolUse {
                        tool_name: hook_tool_name.to_owned(),
                        tool_use_id: prepared.call_id.clone(),
                        tool_input: tool_input_value,
                        tool_result: tool_result_val,
                        tool_input_truncated,
                        tool_result_truncated,
                        duration_ms: None,
                        is_backgrounded: false,
                        subagent_type: self.subagent_type_label(),
                    },
                    None,
                    Some(hook_tool_name),
                )
                .await;
            }
            self.events.tool_finished();
            let tool_outcome = match &tool_loop {
                _ if tool_failed => crate::session::events::ToolOutcome::Error,
                ToolLoop::Continue => crate::session::events::ToolOutcome::Success,
                ToolLoop::PermissionReject { .. } => {
                    crate::session::events::ToolOutcome::PermissionRejected
                }
                ToolLoop::Cancelled => crate::session::events::ToolOutcome::PermissionCancelled,
                ToolLoop::FollowupMessage(_) => crate::session::events::ToolOutcome::Followup,
                ToolLoop::HookDenied { .. } => crate::session::events::ToolOutcome::HookDenied,
                ToolLoop::NonExistingTool | ToolLoop::ToolParsingError => {
                    crate::session::events::ToolOutcome::InvalidTool
                }
            };
            self.signals_handle().record_tool_duration(
                &prepared.tool_name,
                &tool_call_id,
                duration_ms,
            );
            self.emit_event(crate::session::events::Event::ToolCompleted {
                tool_name: prepared.tool_name.clone(),
                duration_ms,
                outcome: tool_outcome,
                tool_call_id: tool_call_id.clone(),
                source: crate::session::events::ToolCompletedSource::Shell,
            });
            self.observability_bridge
                .emit(
                    echo_agent_tool_protocol::session_event::SessionEvent::ToolCallCompleted {
                        tool_call_id: prepared.call_id.clone(),
                        tool_name: prepared.tool_name.clone(),
                        duration_ms,
                        outcome: map_tool_outcome(tool_outcome),
                    },
                )
                .await;
            let (ext_file_path, ext_parameters) = if echo_agent_telemetry::external::is_active() {
                let parsed: Option<serde_json::Value> =
                    serde_json::from_str(&prepared.raw_arguments).ok();
                let file_path = parsed.as_ref().and_then(|v| {
                    ["file_path", "target_file", "filePath", "path"]
                        .iter()
                        .find_map(|k| v.get(*k).and_then(|p| p.as_str()))
                        .map(str::to_owned)
                });
                (file_path, parsed)
            } else {
                (None, None)
            };
            echo_agent_telemetry::session_ctx::log_event(
                echo_agent_telemetry::events::ToolCallCompleted {
                    tool_name: prepared.tool_name.clone(),
                    outcome: tool_outcome,
                    duration_ms,
                    tool_result_size_bytes,
                    file_path: ext_file_path,
                    parameters: ext_parameters,
                },
            );
            if let Some(artifact) = compaction_artifact_read(&prepared.parsed_args) {
                tracing::info_span!(
                    "compaction.segment_read",
                    session_id = %self.session_info.id.0,
                    tool_name = %prepared.tool_name,
                    artifact = %artifact,
                    // i64: redact drops u64 (serializes as string). None ⇒ field omitted.
                    segment_index = artifact.segment_index().map(|i| i as i64),
                    success = matches!(tool_outcome, crate::session::events::ToolOutcome::Success),
                    duration_ms = duration_ms as i64,
                    tool_result_size_bytes = tool_result_size_bytes.map_or(0, |n| n as i64),
                )
                .in_scope(|| {});
            }
            match &tool_loop {
                ToolLoop::PermissionReject { .. }
                | ToolLoop::Cancelled
                | ToolLoop::FollowupMessage(_) => {
                    if final_result.is_none() {
                        *final_result = Some(tool_loop);
                    }
                }
                _ => {}
            }
        }
        if let Some(error) = projection_error {
            return Err(error);
        }
        if approved_slots.iter().any(Option::is_some) {
            return Err(
                acp::Error::internal_error().data("工具执行中断，结果未知，请先核验操作结果。")
            );
        }
        Ok(())
    }

    /// Classify the effective tool after parsing, hooks and approval.
    /// Unknown adapters and tools with possibly mutable state form a barrier.
    fn parallel_tool(&self, prepared: &PreparedToolCall) -> bool {
        use echo_agent_tools::types::tool::ToolKind;
        let name = prepared
            .dispatch_target_name
            .as_deref()
            .unwrap_or(&prepared.tool_name);
        prepared.is_read_only
            && !name.contains("__")
            && matches!(
                self.tool_bridge_handle().tool_kind(name),
                Some(
                    ToolKind::Read
                        | ToolKind::Search
                        | ToolKind::ListDir
                        | ToolKind::MemorySearch
                        | ToolKind::MemoryGet
                        | ToolKind::WebSearch
                        | ToolKind::WebFetch
                )
            )
    }

    fn tool_mutation_path(&self, prepared: &PreparedToolCall) -> Option<std::path::PathBuf> {
        use echo_agent_tools::types::tool::ToolKind;
        let root = self.tool_context.fs.root();
        let name = prepared
            .dispatch_target_name
            .as_deref()
            .unwrap_or(&prepared.tool_name);
        match self.tool_bridge_handle().tool_kind(name) {
            Some(ToolKind::Edit | ToolKind::Write) => Some(
                lock_path_for_args(&prepared.parsed_args)
                    .map(|path| root.join(path))
                    .unwrap_or_else(|| root.to_owned()),
            ),
            Some(ToolKind::Execute | ToolKind::Move | ToolKind::Delete) => Some(root.to_owned()),
            _ => None,
        }
    }
    /// Phase 1: pre-flight (MCP, args, hooks, permission, ExitPlanMode).
    pub(crate) async fn prepare_tool_call(
        &self,
        call: crate::sampling::types::ToolCallResponse,
        deferred_followups: &mut Vec<ConversationItem>,
    ) -> Result<Result<PreparedToolCall, ToolLoop>, acp::Error> {
        let tool_call_id = acp::ToolCallId::new(Arc::from(call.id.clone()));
        let model_id_str = self.current_model_id().await;
        tracing::info!(
            "Model requesting tool: name='{}', call_id='{}'",
            call.function.name,
            call.id,
        );
        {
            let _span = tracing::info_span!("tool.register").entered();
            let early_raw_input =
                serde_json::from_str::<serde_json::Value>(&call.function.arguments).ok();
            let subagent_background =
                echo_agent_tools::is_task_tool_id(&call.function.name).then(|| {
                    early_raw_input
                        .as_ref()
                        .and_then(|v| v.get("run_in_background").or_else(|| v.get("background")))
                        .and_then(serde_json::Value::as_bool)
                        .unwrap_or(true)
                });
            let mut meta = self.stamp_tool_meta(None, &call.function.name, None);
            if let Some(bg) = subagent_background {
                meta.get_or_insert_with(serde_json::Map::new).insert(
                    "subagentBackground".to_string(),
                    serde_json::Value::Bool(bg),
                );
            }
            self.send_update(
                acp::SessionUpdate::ToolCall(
                    acp::ToolCall::new(tool_call_id.clone(), call.function.name.clone())
                        .kind(acp::ToolKind::Other)
                        .status(acp::ToolCallStatus::Pending)
                        .raw_input(early_raw_input)
                        .meta(meta),
                ),
                None,
            )
            .await;
        }
        if self.is_readonly_turn()
            && (self
                .tool_bridge_handle()
                .toolset()
                .get_tool_metadata(&call.function.name)
                .is_some_and(|metadata| {
                    metadata.tool_namespace() == echo_agent_tools::types::tool::ToolNamespace::MCP
                        && call.function.name != super::memory_tools::CURRENT_CONVERSATION_SEARCH
                })
                || !readonly_tool_kind_allowed(
                    self.tool_bridge_handle().tool_kind(&call.function.name),
                ))
        {
            self.handle_tool_not_executed(
                &call.id, &tool_call_id,
                "Ask/Plan capability policy blocked this tool before execution. Arbitrary shell, MCP, unrestricted delegation and writes are unavailable in read-only runs.".into(),
            ).await?;
            return Ok(Err(ToolLoop::Continue));
        }
        let mcp_parts = parse_mcp_tool_name(&call.function.name);
        let is_mcp_tool = mcp_parts.is_some();
        if is_mcp_tool && !self.mcp_state.lock().await.is_initialized() {
            match self.mcp_strategy.get() {
                McpInitStrategy::Blocking => {
                    let _span = tracing::info_span!("tool.wait_mcp_init").entered();
                    self.wait_for_mcp_initialized().await;
                }
                McpInitStrategy::Progressive => {
                    let err = anyhow::anyhow!(
                        "Tool not available. Use search_tool to find available tools."
                    );
                    let followups = self
                        .handle_tool_error(
                            &tool_call_id,
                            &call.id,
                            &call.function.name,
                            None,
                            &err,
                            &model_id_str,
                        )
                        .await;
                    deferred_followups.extend(followups);
                    return Ok(Err(ToolLoop::NonExistingTool));
                }
            }
        }
        let args_str = crate::session::helpers::tool_input_parsing::normalize_empty_arguments(
            &call.function.arguments,
        );
        let parse_result = serde_json::from_str::<serde_json::Value>(args_str);
        let mut concatenated_json_count: usize = 0;
        let mut raw_input = match &parse_result {
            Ok(value) => value.clone(),
            Err(e) => {
                if let Some((first, count)) = first_concatenated_input(args_str) {
                    tracing::warn!(
                        tool_name = %call.function.name,
                        call_id = %call.id,
                        total_objects = count,
                        selected_index = 0,
                        "Detected concatenated JSON. Only the first object will be validated."
                    );
                    concatenated_json_count = count;
                    first
                } else {
                    tracing::warn!(
                        "Failed to parse arguments as JSON ({}), wrapping in 'raw' field",
                        e
                    );
                    json!({ "raw": call.function.arguments.clone() })
                }
            }
        };
        let active_agent = self.active_agent_type.lock().clone();
        if let Some(message) =
            crate::session::helpers::tool_input_parsing::computer_dispatch_correction(
                active_agent.as_deref(),
                &call.function.name,
                &raw_input,
            )
        {
            self.handle_tool_parse_error(
                &tool_call_id,
                &call.id,
                &call.function.name,
                echo_agent_tool_runtime::ToolError::invalid_arguments(message),
                &call.function.arguments,
                &model_id_str,
            )
            .await?;
            return Ok(Err(ToolLoop::ToolParsingError));
        }
        let parsed = self
            .tool_bridge_handle()
            .try_parse(&call.function.name, raw_input.clone())
            .await;
        let mut tool_input = match parsed {
            Ok(input) => input,
            Err(err) => {
                self.handle_tool_parse_error(
                    &tool_call_id,
                    &call.id,
                    &call.function.name,
                    err,
                    &call.function.arguments,
                    &model_id_str,
                )
                .await?;
                return Ok(Err(ToolLoop::ToolParsingError));
            }
        };
        let _recovered_raw_input = if concatenated_json_count > 0 {
            Some(raw_input.clone())
        } else {
            None
        };
        let mut dispatch_target_name = tool_input.dispatch_target_name();
        let mut resolved_tool_name = dispatch_target_name
            .clone()
            .unwrap_or_else(|| call.function.name.clone());
        let delivery = self
            .tool_bridge_handle()
            .read_resource::<super::desktop_delivery::DesktopDelivery>()
            .await
            .unwrap_or_default();
        let cwd = self.tool_context.cwd.as_path();
        let display = self
            .display_cwd
            .get()
            .map(|cwd| std::path::Path::new(cwd.as_str()));
        // Check both the original and post-hook target, including use_tool.
        let resolve_office = |input: &ToolInput| {
            if delivery.desktop
                && !self.startup_hints.is_subagent
                && matches!(input, ToolInput::UseTool(_) | ToolInput::MCPTool(_))
                && let AccessKind::MCPTool { name, input } = AccessKind::from(input)
            {
                OfficeCall::prepare(
                    &self.session_id_string(),
                    cwd,
                    &name,
                    &input,
                    &delivery.operation_scope,
                )
            } else {
                None
            }
        };
        let blocked = |name: &str, input: &ToolInput, office: Option<&OfficeCall>| {
            (super::desktop_delivery::memory_tool(name) && !self.global_memory_tools_enabled())
                || (delivery.has_refusal()
                    && (delivery.blocks(&desktop_action(input, office, cwd, display))
                        || office
                            .is_some_and(|op| op.reads.iter().any(|p| delivery.blocks_read(p)))))
        };
        let mut office = resolve_office(&tool_input);
        if blocked(&resolved_tool_name, &tool_input, office.as_ref()) {
            self.handle_tool_not_executed(
                &call.id,
                &tool_call_id,
                "This action is unavailable or overlaps a declined operation. Do not retry. Continue independent permitted work.".into(),
            ).await?;
            return Ok(Err(ToolLoop::Continue));
        }
        let mut raw_arguments = call.function.arguments.clone();
        // Enforce the immutable run capability ceiling before any hook or
        // permission callback can execute a command or rewrite the tool input.
        if self.is_readonly_turn()
            && (!readonly_tool_kind_allowed(
                self.tool_bridge_handle().tool_kind(&call.function.name),
            ) || !readonly_tool_input_allowed(&tool_input))
        {
            self.handle_tool_not_executed(
                &call.id, &tool_call_id,
                "Ask/Plan is read-only for this run. This tool is unavailable; select Agent for a later run to authorize changes.".into(),
            ).await?;
            return Ok(Err(ToolLoop::Continue));
        }
        if !self.is_readonly_turn()
            && self.may_have_hooks_for(echo_agent_hooks::event::HookEventName::PreToolUse)
        {
            let mut envelope =
                self.make_pre_tool_use_envelope(&resolved_tool_name, &call.id, &raw_input);
            let hook_registry_snapshot = self.allowed_hook_registry();
            if let Some(registry) = hook_registry_snapshot {
                let ctx = self.hook_run_ctx();
                let pre_result =
                    echo_agent_hooks::dispatcher::dispatch_pre_tool_use(&registry, &envelope, &ctx)
                        .await;
                self.send_hook_execution(
                    "pre_tool_use",
                    Some(&resolved_tool_name),
                    None,
                    &pre_result.results,
                )
                .await;
                self.emit_hook_executed_telemetry(
                    "pre_tool_use",
                    Some(&resolved_tool_name),
                    &pre_result.results,
                )
                .await;
                if let echo_agent_hooks::result::HookDecision::Deny { reason, hook_name } =
                    pre_result.decision
                {
                    return Ok(Err(self
                        .deny_tool(
                            &call.id,
                            &tool_call_id,
                            resolved_tool_name.clone(),
                            hook_name,
                            reason,
                        )
                        .await?));
                }
                if let Some(rewrite) = pre_result.updated_input {
                    let updated = rewrite.input;
                    let updated_args = updated.to_string();
                    let parsed = self
                        .tool_bridge_handle()
                        .try_parse(&call.function.name, updated.clone())
                        .await;
                    tool_input = match parsed {
                        Ok(input) => input,
                        Err(err) => {
                            let msg = format!(
                                "PreToolUse hook '{}' returned an invalid updatedInput: {err}",
                                rewrite.hook_name
                            );
                            self.handle_tool_not_executed(&call.id, &tool_call_id, msg)
                                .await?;
                            return Ok(Err(ToolLoop::ToolParsingError));
                        }
                    };
                    dispatch_target_name = tool_input.dispatch_target_name();
                    resolved_tool_name = dispatch_target_name
                        .clone()
                        .unwrap_or_else(|| call.function.name.clone());
                    office = resolve_office(&tool_input);
                    if blocked(&resolved_tool_name, &tool_input, office.as_ref()) {
                        self.handle_tool_not_executed(
                            &call.id,
                            &tool_call_id,
                            "The updated tool is disabled for this request.".into(),
                        )
                        .await?;
                        return Ok(Err(ToolLoop::Continue));
                    }
                    raw_arguments = updated_args;
                    raw_input = updated;
                    concatenated_json_count = 0;
                    envelope =
                        self.make_pre_tool_use_envelope(&resolved_tool_name, &call.id, &raw_input);
                }
            }
            if let Some(denied) = self
                .run_pre_tool_use_client_hook(&call, &tool_call_id, &envelope)
                .await?
            {
                return Ok(Err(denied));
            }
        }
        // Reject tools outside the host-installed MCP ceiling before asking
        // for approval. Allowed tools still use the ordinary permission policy.
        // UseTool checks the same policy again at the actual dispatch boundary.
        let bounded_mcp = if let ToolInput::UseTool(input) = &tool_input {
            self.tool_bridge_handle()
                .read_resource::<echo_agent_tools::types::resources::Params<
                    echo_agent_tools::implementations::use_tool::UseToolParams,
                >>()
                .await
                .and_then(|params| {
                    params
                        .0
                        .allowed_tool_names
                        .map(|names| names.contains(&input.tool_name))
                })
        } else {
            None
        };
        if bounded_mcp == Some(false) {
            let target = tool_input.dispatch_target_name().unwrap_or_default();
            self.handle_tool_not_executed(
                &call.id,
                &tool_call_id,
                format!("Integration tool '{target}' is not permitted in this read-only session"),
            )
            .await?;
            return Ok(Err(ToolLoop::Continue));
        }
        let access_kind = match &tool_input {
            ToolInput::MCPTool(tool)
                if tool.tool_name == super::memory_tools::CURRENT_CONVERSATION_SEARCH =>
            {
                AccessKind::Read(None)
            }
            _ => AccessKind::from(&tool_input),
        };
        // The same post-hook capability goes to the permission manager and dispatch.
        if let AccessKind::MCPTool { name, .. } = &access_kind {
            let writes = matches!(
                name.as_str(),
                "echoagent-office__office_create"
                    | "echoagent-office__office_revise_docx"
                    | "echoagent-office__office_document_update"
            );
            let invalid_local = delivery.desktop
                && !self.startup_hints.is_subagent
                && echo_agent_tools::desktop_office::OfficeCall::handles(name)
                && office.is_none();
            if invalid_local || (writes && self.plan_mode.lock().is_active()) {
                let reason = if invalid_local {
                    "办公工具参数或路径无效。请核对文件格式和工作目录中的目标位置。"
                } else {
                    "当前授权范围不允许此操作，请保留进度，不要重试。"
                };
                self.handle_tool_not_executed(&call.id, &tool_call_id, reason.into())
                    .await?;
                return Ok(Err(ToolLoop::Continue));
            }
        }
        let plan_gate = plan_mode_edit_gate(&self.plan_mode.lock(), &tool_input, &access_kind);
        if plan_gate != PlanEditGate::Allow {
            tracing::info_span!(
                "tool.decision",
                tool_name = %call.function.name,
                tool_use_id = %call.id,
                decision = "deny",
                source = "plan_mode",
                wait_ms = 0_i64,
            )
            .in_scope(|| {});
            let msg = self.plan_mode_edit_rejected_message().await;
            self.handle_tool_not_executed(&call.id, &tool_call_id, msg)
                .await?;
            return Ok(Err(ToolLoop::Continue));
        }
        if !self.refresh_desktop_permission(false).await {
            self.handle_tool_not_executed(
                &call.id,
                &tool_call_id,
                "无法应用当前桌面权限，请重试。".into(),
            )
            .await?;
            return Ok(Err(ToolLoop::Continue));
        }
        let desktop_permission = delivery.desktop || self.is_desktop_permission_client();
        let mut desktop_approval = None;
        let action =
            desktop_permission.then(|| desktop_action(&tool_input, office.as_ref(), cwd, display));
        let tool_call_display = self
            .send_tool_call_start(&tool_call_id, &call.function.name, tool_input.clone())
            .await;
        let mut guards = super::desktop_approval::ExecutionGuards::default();
        let mut output_targets = Vec::new();
        let plan_file_auto_approve = if let AccessKind::Edit(ref path) = access_kind {
            self.plan_mode
                .lock()
                .should_auto_approve_edit(std::path::Path::new(path))
        } else {
            false
        };
        if plan_file_auto_approve {
            if let Some(action) = &action {
                let operation = super::desktop_approval::Operation::capture(
                    self,
                    &tool_call_id,
                    action,
                    &call.function.name,
                    &raw_input,
                    std::iter::empty(),
                );
                desktop_approval = Some(super::desktop_approval::DesktopAuthorization::Plan(
                    Arc::new(operation),
                ));
            }
            tracing::info_span!(
                "tool.decision",
                tool_name = %call.function.name,
                tool_use_id = %call.id,
                decision = "allow",
                source = "config",
                wait_ms = 0_i64,
            )
            .in_scope(|| {});
        }
        if !plan_file_auto_approve {
            let (perm_title, perm_kind, mut perm_raw_input) = tool_call_display
                .as_ref()
                .map(|(t, k, r)| (Some(t.clone()), Some(*k), Some(r.clone())))
                .unwrap_or((None, None, None));
            // Show the exact destination, including implicit names and extensions.
            if let Some(op) = &office
                && (op.output.is_some() || !op.reads.is_empty())
            {
                let args = op.resolved_arguments();
                perm_raw_input = Some(serde_json::json!({
                    "variant": if matches!(&tool_input, ToolInput::UseTool(_)) { "UseTool" } else { "MCPTool" },
                    "tool_name": format!("echoagent-office__{}", op.name), "tool_input": args
                }));
            }
            let tool_call_update = acp::ToolCallUpdate::new(
                tool_call_id.clone(),
                acp::ToolCallUpdateFields::new()
                    .title(perm_title)
                    .kind(perm_kind)
                    .raw_input(perm_raw_input),
            )
            .meta(self.stamp_tool_meta(None, &call.function.name, Some(&tool_input)));
            let real_cwd = std::path::PathBuf::from(self.session_info.cwd.as_str());
            let display_cwd = self
                .display_cwd
                .get()
                .map(|cwd| std::path::PathBuf::from(cwd.as_str()));
            let (verified_result, cache_read_only) = if desktop_permission
                && !self.workspace_ops.is_proxy()
                && let ToolInput::ReadFile(input) = &tool_input
            {
                let cache_read_only = input.document.as_ref().is_none_or(|options| {
                    use echo_agent_tools::implementations::read_file::document::DocumentMode;
                    !matches!(options.mode, DocumentMode::Checkpoint)
                        && options.checkpoint.is_none()
                        && !options.consolidate_checkpoints
                });
                let path = echo_agent_tools::types::resources::resolve_model_path(
                    &real_cwd,
                    display_cwd.as_deref(),
                    &input.path,
                );
                match self
                    .tool_result_files
                    .snapshot(self.session_info.id.0.as_ref(), &path)
                    .await
                {
                    Ok(snapshot) => (snapshot, cache_read_only),
                    Err(error) => {
                        tracing::warn!(%error, "tool result cache is unavailable");
                        self.report_unexecuted_tool(
                            &call.id,
                            &tool_call_id,
                            "工具结果缓存已变更或无法读取，无法回取已保存的原始输出。请根据已经保留的结果和进度继续。".into(),
                            Some("tool_result_cache_unavailable"),
                        )
                        .await?;
                        return Ok(Err(ToolLoop::Continue));
                    }
                }
            } else {
                (None, false)
            };
            let builtin_skill_read = if cache_read_only
                && verified_result.is_none()
                && let ToolInput::ReadFile(input) = &tool_input
            {
                let path = echo_agent_tools::types::resources::resolve_model_path(
                    &real_cwd,
                    display_cwd.as_deref(),
                    &input.path,
                );
                self.builtin_skill_read(&path, &real_cwd).await
            } else {
                None
            };
            let (telemetry_access_kind, _access_detail) = match &access_kind {
                echo_agent_workspace::permission::AccessKind::Read(p) => (
                    echo_agent_telemetry::events::AccessKind::Read,
                    p.clone().unwrap_or_default(),
                ),
                echo_agent_workspace::permission::AccessKind::Edit(p) => {
                    (echo_agent_telemetry::events::AccessKind::Edit, p.clone())
                }
                echo_agent_workspace::permission::AccessKind::Bash(cmd) => {
                    (echo_agent_telemetry::events::AccessKind::Bash, cmd.clone())
                }
                echo_agent_workspace::permission::AccessKind::Grep { path, glob } => (
                    echo_agent_telemetry::events::AccessKind::Grep,
                    path.clone().or_else(|| glob.clone()).unwrap_or_default(),
                ),
                echo_agent_workspace::permission::AccessKind::MCPTool { name, .. } => {
                    (echo_agent_telemetry::events::AccessKind::Mcp, name.clone())
                }
                echo_agent_workspace::permission::AccessKind::WebFetch(u) => {
                    (echo_agent_telemetry::events::AccessKind::Web, u.clone())
                }
                echo_agent_workspace::permission::AccessKind::WebSearch(q) => {
                    (echo_agent_telemetry::events::AccessKind::Web, q.clone())
                }
            };
            let subagent_session_id = if self.startup_hints.is_subagent {
                Some(self.session_id_string())
            } else {
                None
            };
            let perm_mode = if self.permissions.is_yolo_mode() {
                echo_agent_telemetry::enums::PermissionMode::AlwaysApprove
            } else if self.permissions.is_auto_mode() {
                echo_agent_telemetry::enums::PermissionMode::Auto
            } else {
                echo_agent_telemetry::enums::PermissionMode::Ask
            };
            echo_agent_telemetry::session_ctx::log_event(
                echo_agent_telemetry::events::PermissionPrompted {
                    tool_name: call.function.name.clone(),
                    access_kind: telemetry_access_kind,
                    permission_mode: perm_mode,
                    subagent_session_id: subagent_session_id.clone(),
                    subagent_type: None,
                },
            );
            let perm_start = self.events.permission_requested(&call.function.name);
            debug_assert!(
                !self.session_info.id.0.is_empty(),
                "permission reverse-request must carry a non-empty sessionId (design §5.4)"
            );
            let (edit, edit_guard) = self
                .workspace_edit_request(&tool_input, &real_cwd, display_cwd.as_deref())
                .await;
            if delivery.desktop
                && let Some(targets) = &edit
            {
                output_targets = targets.targets.clone();
            }
            let path_context = echo_agent_workspace::permission::types::RequestPathContext {
                real_cwd,
                display_cwd,
                edit,
                office: office.clone(),
                tool_result: verified_result
                    .as_ref()
                    .filter(|result| cache_read_only && result.executed_here)
                    .map(|result| result.snapshot.clone()),
                builtin_skill_read,
            };
            let approval = action.as_ref().map(|action| {
                super::desktop_approval::DesktopApproval::capture(
                    self,
                    &access_kind,
                    &tool_call_update,
                    &path_context,
                    action,
                    &call.function.name,
                    &raw_input,
                    edit_guard.map(Arc::new),
                    verified_result.map(|result| result.snapshot),
                )
            });
            let resolution = {
                let _pending_guard =
                    crate::session::pending_interaction::PendingInteractionGuard::new(
                        self.pending_interactions.clone(),
                        self.notifications.gateway.clone(),
                        self.session_info.id.clone(),
                        tool_call_id.to_string(),
                        crate::session::pending_interaction::PendingKind::Permission,
                    );
                self.permissions
                    .request_with_path_context_resolved(
                        access_kind.clone(),
                        tool_call_update,
                        Some(path_context),
                        Some(self.session_info.id.0.to_string()),
                        None,
                        None,
                    )
                    .await
            };
            if let Some(mut approval) = approval {
                approval.record_decision(resolution.mode_revision);
                guards = approval.guards(resolution.event.as_ref());
                desktop_approval = Some(super::desktop_approval::DesktopAuthorization::Reviewed(
                    Arc::new(approval),
                ));
            }
            let manager_event = resolution.event;
            let decision = resolution.decision;
            self.events.permission_resolved(
                &call.function.name,
                match &decision {
                    Decision::Allow | Decision::Ask => {
                        echo_agent_session_events::types::PermissionDecision::Allow
                    }
                    Decision::Reject(_) | Decision::PolicyDeny(_) => {
                        echo_agent_session_events::types::PermissionDecision::Deny
                    }
                    Decision::Cancelled => {
                        echo_agent_session_events::types::PermissionDecision::Cancelled
                    }
                    Decision::FollowupMessage(_) => {
                        echo_agent_session_events::types::PermissionDecision::Followup
                    }
                },
                perm_start,
            );
            let shell_wait_ms = perm_start.elapsed().as_millis() as u64;
            let decision_outcome = crate::session::telemetry::permission_outcome(&decision);
            let resolved = crate::session::telemetry::resolved_decision_telemetry(
                manager_event.as_ref(),
                &decision,
                perm_mode,
                shell_wait_ms,
                self.permissions.is_yolo_mode(),
            );
            tracing::info_span!(
                "tool.decision",
                tool_name = %call.function.name,
                tool_use_id = %call.id,
                decision = decision_outcome.as_str(),
                source = resolved.source.as_deref().unwrap_or(""),
                wait_ms = resolved.wait_ms as i64,
            )
            .in_scope(|| {});
            echo_agent_telemetry::session_ctx::log_event(
                crate::session::telemetry::permission_decision_payload(
                    call.function.name.clone(),
                    telemetry_access_kind,
                    &decision,
                    subagent_session_id.clone(),
                    manager_event.as_ref(),
                    resolved,
                ),
            );
            self.report_permission_wait(&tool_call_id, manager_event.as_ref())
                .await;
            if !matches!(decision, Decision::Allow | Decision::Ask) {
                let outcome = self
                    .handle_permission_refusal(
                        &decision,
                        manager_event.as_ref(),
                        &call.id,
                        &tool_call_id,
                        &call.function.name,
                        &resolved_tool_name,
                        &raw_input,
                        office.as_ref(),
                        action.as_ref(),
                    )
                    .await?;
                return Ok(Err(outcome));
            }
        }
        let is_exit_plan_mode = matches!(&tool_input, ToolInput::ExitPlanMode(_));
        let is_file_backed_exit = is_file_backed_exit_plan_input(&tool_input);
        let is_cursor_switch_to_agent = false;
        let is_cursor_create_plan = false;
        let plan_file_path = self.plan_mode.lock().plan_file_path().to_path_buf();
        let plan_read = if is_file_backed_exit || is_cursor_create_plan {
            let inline_cursor_plan: Option<PlanFileRead> = None;
            if let Some(plan) = inline_cursor_plan {
                plan
            } else {
                let io_result = tokio::fs::read_to_string(&plan_file_path).await;
                if let Err(ref e) = io_result
                    && e.kind() != std::io::ErrorKind::NotFound
                {
                    tracing::warn!(
                        path = %plan_file_path.display(),
                        error = %e,
                        "[exit_plan_mode] plan file unreadable; intercepting anyway"
                    );
                }
                classify_plan_file_read(io_result)
            }
        } else {
            PlanFileRead::Absent
        };
        let plan_content = match &plan_read {
            PlanFileRead::Present(s) => Some(s.clone()),
            PlanFileRead::Absent | PlanFileRead::Unreadable => None,
        };
        let mut approved_plan = None;
        if should_intercept_exit_plan_approval(
            is_exit_plan_mode,
            is_cursor_switch_to_agent,
            is_cursor_create_plan,
            &plan_read,
        ) {
            tracing::info!(
                tool_call_id = %tool_call_id,
                cursor_create_plan = is_cursor_create_plan,
                cursor_switch_to_agent = is_cursor_switch_to_agent,
                has_plan_content = plan_content.is_some(),
                "[exit_plan_mode] intercepted, sending ext_method to client"
            );
            let resp = self
                .request_plan_approval(&tool_call_id, plan_content.clone())
                .await;
            match resp {
                Ok(parsed) => match plan_approval_action_for(
                    PlanApprovalOutcome::from_response(&parsed),
                    parsed.feedback,
                    plan_content.is_some(),
                ) {
                    ResumeAction::LeaveOnly => {
                        tracing::info!("[exit_plan_mode] user abandoned plan — deactivating");
                        self.leave_plan_mode_to_default();
                        let message = format!(
                            "The user chose to abandon the plan entirely (via the Abandon option in the plan approval dialog). Plan mode has been disabled. Do not call {} again unless the user explicitly asks to re-enter plan mode.",
                            call.function.name
                        );
                        let tool_update = acp::ToolCallUpdate::new(
                            tool_call_id.clone(),
                            acp::ToolCallUpdateFields::new()
                                .status(Some(acp::ToolCallStatus::Completed))
                                .content(Some(vec![acp::ToolCallContent::from(
                                    acp::ContentBlock::Text(acp::TextContent::new(message.clone())),
                                )])),
                        );
                        self.send_update(acp::SessionUpdate::ToolCallUpdate(tool_update), None)
                            .await;
                        let tool_chat = ConversationItem::tool_result(call.id.clone(), message);
                        self.chat_state_handle.push_tool_result(tool_chat);
                        return Ok(Err(ToolLoop::Continue));
                    }
                    ResumeAction::StayAndRevise(message) => {
                        let tool_update = acp::ToolCallUpdate::new(
                            tool_call_id.clone(),
                            acp::ToolCallUpdateFields::new()
                                .status(Some(acp::ToolCallStatus::Completed))
                                .content(Some(vec![acp::ToolCallContent::from(
                                    acp::ContentBlock::Text(acp::TextContent::new(message.clone())),
                                )])),
                        );
                        self.send_update(acp::SessionUpdate::ToolCallUpdate(tool_update), None)
                            .await;
                        let tool_chat = ConversationItem::tool_result(call.id.clone(), message);
                        self.chat_state_handle.push_tool_result(tool_chat);
                        return Ok(Err(ToolLoop::Continue));
                    }
                    ResumeAction::LeaveAndImplement => {
                        approved_plan = Some(plan_content);
                        tracing::info!("[exit_plan_mode] user approved — executing tool");
                    }
                },
                Err(err) => {
                    if ext_method_no_client(&err) {
                        tracing::debug!(%err, "exit_plan_mode: no client wired; executing tool");
                    } else {
                        tracing::info!(
                            %err,
                            "exit_plan_mode: client disconnected mid-approval; plan mode stays active"
                        );
                        let message = "Plan approval could not be completed because the \
                             client disconnected. Plan mode remains active; the approval \
                             will reappear on reconnect."
                            .to_string();
                        self.handle_tool_not_executed(&call.id, &tool_call_id, message)
                            .await?;
                        return Ok(Err(ToolLoop::Cancelled));
                    }
                }
            }
        } else if is_cursor_switch_to_agent {
            tracing::info!(
                tool_call_id = %tool_call_id,
                "[exit_plan_mode] cursor SwitchMode(agent) with empty plan — skipping intercept"
            );
        }
        let is_read_only = self
            .agent
            .borrow()
            .tool_bridge()
            .tool_kind(&call.function.name)
            .map(|k| {
                use echo_agent_tools::types::tool::ToolKind;
                matches!(
                    k,
                    ToolKind::Read
                        | ToolKind::Search
                        | ToolKind::Lsp
                        | ToolKind::ListDir
                        | ToolKind::List
                        | ToolKind::MemorySearch
                        | ToolKind::MemoryGet
                        | ToolKind::WebSearch
                        | ToolKind::WebFetch
                        | ToolKind::EnterPlan
                        | ToolKind::ExitPlan
                        | ToolKind::AskUser
                )
            })
            .unwrap_or(false);
        // Task grants are scoped to a provider's catalog entry. Two
        // providers may use the same upstream model name.
        let model_id_str = if office
            .as_ref()
            .is_some_and(|op| op.name == "office_read_task_document")
        {
            self.chat_state_handle
                .get_sampling_config()
                .await
                .and_then(|cfg| {
                    cfg.model_identity
                        .as_ref()?
                        .catalog_id_for(&cfg.model, &cfg.base_url)
                        .map(str::to_owned)
                })
                .ok_or_else(|| acp::Error::invalid_params().data("无法核验任务文档接收模型"))?
        } else {
            model_id_str
        };
        let prepared = PreparedToolCall {
            approved_plan,
            call_id: call.id.clone(),
            tool_call_id,
            tool_name: call.function.name.clone(),
            raw_arguments,
            parsed_args: raw_input.clone(),
            model_id: model_id_str,
            concatenated_json_count,
            dispatch_target_name,
            is_read_only,
            desktop_action: action,
            office,
            workspace_edit: guards.edit,
            output_targets,
            desktop_terminal_root: guards.terminal_root,
            desktop_approval,
            desktop_read_root: guards.read_root,
            read_snapshot: guards.read_snapshot,
        };
        Ok(Ok(prepared))
    }
    /// Initial approval and execution-time review have identical rejection,
    /// cancellation, hook and user-followup semantics.
    #[allow(clippy::too_many_arguments)]
    async fn handle_permission_refusal(
        &self,
        decision: &Decision,
        event: Option<&PermissionEvent>,
        call_id: &str,
        tool_call_id: &acp::ToolCallId,
        tool_name: &str,
        resolved_name: &str,
        input: &serde_json::Value,
        office: Option<&OfficeCall>,
        action: Option<&Refusal>,
    ) -> Result<ToolLoop, acp::Error> {
        match decision {
            Decision::PolicyDeny(reason) | Decision::Reject(reason) => {
                let is_policy_deny = matches!(decision, Decision::PolicyDeny(_));
                let message = if is_policy_deny {
                    format!("Tool `{tool_name}` was not executed: {reason}")
                } else {
                    format!("{reason} for tool `{tool_name}`")
                };
                self.report_unexecuted_tool(
                    call_id,
                    tool_call_id,
                    message,
                    Some(permission_rejection_code(decision, event)),
                )
                .await?;
                let (tool_input, tool_input_truncated) =
                    echo_agent_hooks::event::truncate_payload(input.clone());
                self.dispatch_hook(
                    echo_agent_hooks::event::HookEventName::PermissionDenied,
                    echo_agent_hooks::event::HookPayload::PermissionDenied {
                        tool_name: resolved_name.to_owned(),
                        tool_use_id: tool_call_id.to_string(),
                        tool_input,
                        tool_input_truncated,
                    },
                    None,
                    Some(resolved_name),
                )
                .await;
                if is_policy_deny {
                    return Ok(ToolLoop::Continue);
                }
                if event.and_then(|e| e.prompt_outcome.as_deref()) == Some("reject_once")
                    && let Some(action) = action
                    && let Some(mut task) = self
                        .tool_bridge_handle()
                        .read_resource::<super::desktop_delivery::DesktopDelivery>()
                        .await
                    && task.desktop
                    && !self.startup_hints.is_subagent
                {
                    if let Some(op) = office {
                        for source in &op.reads {
                            task.refuse(Refusal::Read(source.clone()));
                        }
                    }
                    task.refuse(action.clone());
                    self.save_delivery_progress(task).await;
                    return Ok(ToolLoop::Continue);
                }
                Ok(ToolLoop::PermissionReject {
                    tool_name: tool_name.to_owned(),
                    reason: reason.clone(),
                })
            }
            Decision::Cancelled => {
                let message = format!("User cancelled the execution for tool `{tool_name}`");
                self.report_unexecuted_tool(
                    call_id,
                    tool_call_id,
                    message,
                    Some("permission_cancelled"),
                )
                .await?;
                Ok(ToolLoop::Cancelled)
            }
            Decision::FollowupMessage(followup) => {
                let message = format!(
                    "The user elected to avoid running the {tool_name} tool. The tool was not executed. \
                     Please refer to the user's message for next steps."
                );
                self.report_unexecuted_tool(
                    call_id,
                    tool_call_id,
                    message,
                    Some("permission_skipped"),
                )
                .await?;
                Ok(ToolLoop::FollowupMessage(followup.clone()))
            }
            Decision::Allow | Decision::Ask => {
                Err(acp::Error::internal_error()
                    .data("permission review returned no terminal refusal"))
            }
        }
    }

    /// Issue the `echo.agent/exit_plan_mode` reverse-request and await the user's
    /// decision. Shared by the mid-turn intercept and the resume
    /// re-park. Marks `awaiting_plan_approval` while the request is
    /// outstanding and clears it on every exit path via [`AwaitingApprovalGuard`].
    pub(super) async fn request_plan_approval(
        &self,
        tool_call_id: &acp::ToolCallId,
        plan_content: Option<String>,
    ) -> Result<
        echo_agent_tools::implementations::echo_agent_build::exit_plan_mode::ExitPlanModeExtResponse,
        acp::Error,
    >{
        use agent_client_protocol::Client as _;
        use echo_agent_tools::implementations::echo_agent_build::exit_plan_mode::{
            ExitPlanModeExtRequest, ExitPlanModeExtResponse,
        };
        let ext_req = ExitPlanModeExtRequest {
            session_id: self.session_id_string(),
            tool_call_id: tool_call_id.to_string(),
            plan_content,
        };
        debug_assert!(
            !ext_req.session_id.is_empty(),
            "exit_plan_mode reverse-request must carry a non-empty sessionId (design §5.4)"
        );
        let ext_request = acp::ExtRequest::new(
            "echo.agent/exit_plan_mode",
            serde_json::value::to_raw_value(&ext_req)
                .expect("ExitPlanModeExtRequest serialization should not fail")
                .into(),
        );
        self.dispatch_permission_prompt_notification("Plan approval requested")
            .await;
        self.plan_mode.lock().set_awaiting_plan_approval(true);
        self.persist_plan_mode_state();
        let clear_awaiting = AwaitingApprovalGuard(self);
        let resp = {
            let _pending_guard = crate::session::pending_interaction::PendingInteractionGuard::new(
                self.pending_interactions.clone(),
                self.notifications.gateway.clone(),
                self.session_info.id.clone(),
                tool_call_id.to_string(),
                crate::session::pending_interaction::PendingKind::PlanApproval,
            );
            self.notifications.gateway.ext_method(ext_request).await
        };
        let raw = match resp {
            Ok(raw) => raw,
            Err(err) => {
                clear_awaiting.disarm();
                return Err(err);
            }
        };
        Ok(
            serde_json::from_str::<ExitPlanModeExtResponse>(raw.0.get()).unwrap_or_else(|_| {
                ExitPlanModeExtResponse {
                    outcome: "cancelled".into(),
                    feedback: None,
                }
            }),
        )
    }
    /// Leave plan mode (approved/abandoned) and tell the client to show the
    /// Default mode. Mirrors the mid-turn exit so the resume re-park
    /// drives the mode change through the same path.
    fn leave_plan_mode_to_default(&self) {
        let deactivated = self.plan_mode.lock().deactivate_approved();
        if deactivated {
            *self.current_prompt_mode.lock() = PromptMode::Agent;
            *self.turn_prompt_mode.lock() = PromptMode::Agent;
            self.persist_plan_mode_state();
            self.enqueue_current_mode_update(acp::SessionModeId::new(
                echo_agent_tools::types::SessionMode::Default.as_id(),
            ));
        }
    }
    /// Resume hook: re-issue the parked `exit_plan_mode` approval
    /// after a session restored with `awaiting_plan_approval == true`, so the
    /// client re-shows approval chrome over a real live waiter. Handles the
    /// decision with no in-flight turn — approve: leave plan mode + start an
    /// implement turn; request-changes: stay in plan mode + feed the comments
    /// back as a turn; abandon: leave plan mode and wait for the user.
    pub(super) async fn resume_plan_approval(
        self: Arc<Self>,
        completion_tx: mpsc::UnboundedSender<(String, PromptTurnResult)>,
    ) {
        if !self.plan_mode.lock().is_awaiting_plan_approval() {
            return;
        }
        if crate::session::pending_interaction::has_parked_plan_approval(&self.pending_interactions)
        {
            tracing::debug!("[exit_plan_mode] resume: approval already pending; skip re-park");
            return;
        }
        let plan_path = self.plan_mode.lock().plan_file_path().to_path_buf();
        let plan_content = match tokio::fs::read_to_string(&plan_path).await {
            Ok(s) if !s.trim().is_empty() => s,
            _ => {
                tracing::info!("[exit_plan_mode] resume: no plan.md; clearing awaiting flag");
                self.plan_mode.lock().set_awaiting_plan_approval(false);
                self.persist_plan_mode_state();
                return;
            }
        };
        let tool_call_id = acp::ToolCallId::new(Arc::from(
            format!("exit-plan-mode-resume-{}", self.session_info.id.0).as_str(),
        ));
        tracing::info!(
            tool_call_id = %tool_call_id,
            "[exit_plan_mode] re-parking approval after resume"
        );
        let parsed = match self
            .request_plan_approval(&tool_call_id, Some(plan_content.clone()))
            .await
        {
            Ok(parsed) => parsed,
            Err(err) => {
                tracing::debug!(%err, "resume exit_plan_mode reverse-request failed");
                return;
            }
        };
        match resume_action_for(PlanApprovalOutcome::from_response(&parsed), parsed.feedback) {
            ResumeAction::LeaveOnly => {
                tracing::info!("[exit_plan_mode] resume: user abandoned plan");
                self.leave_plan_mode_to_default();
            }
            ResumeAction::StayAndRevise(text) => {
                tracing::info!("[exit_plan_mode] resume: user requested changes");
                self.start_resume_turn(text, PromptMode::Plan, completion_tx)
                    .await;
            }
            ResumeAction::LeaveAndImplement => {
                tracing::info!("[exit_plan_mode] resume: user approved plan");
                self.leave_plan_mode_to_default();
                self.start_resume_turn(
                    format!("{PLAN_APPROVED_IMPLEMENT_MESSAGE}\n\n{plan_content}"),
                    PromptMode::Agent,
                    completion_tx,
                )
                .await;
            }
        }
    }
    /// Inject a synthetic user turn after a resumed plan decision and kick the
    /// scheduler (no in-flight turn exists on resume to continue).
    async fn start_resume_turn(
        self: Arc<Self>,
        text: String,
        mode: PromptMode,
        completion_tx: mpsc::UnboundedSender<(String, PromptTurnResult)>,
    ) {
        let prompt_id = format!("plan-resume-{}", chrono::Utc::now().timestamp_millis());
        let prompt_blocks = vec![acp::ContentBlock::Text(acp::TextContent::new(text))];
        let (respond_to, _rx) = oneshot::channel();
        let _ = self
            .queue_input(QueueInputRequest::from_legacy_prompt_id(
                prompt_blocks,
                prompt_id,
                mode,
                respond_to,
            ))
            .await;
        SessionActor::maybe_start_running_task(self.clone(), completion_tx).await;
    }
    /// Refine the initial (minimal) ToolCall that was registered during
    /// tool preparation.  Now that we have a fully parsed `ToolInput`
    /// we can send a `ToolCallUpdate` with a human-readable title, the correct
    /// kind, file locations, and the serialised raw input.
    ///
    /// Returns `(title, kind, raw_input)` so callers can reuse them (e.g. in
    /// the permission-request update for subagent sessions whose prior
    /// `SessionUpdate` events the client may have suppressed).
    async fn send_tool_call_start(
        &self,
        tool_call_id: &acp::ToolCallId,
        wire_name: &str,
        tool_call_input: ToolInput,
    ) -> Result<(String, acp::ToolKind, serde_json::Value), acp::Error> {
        #[allow(unused_mut)]
        let mut raw_input = serde_json::to_value(&tool_call_input)?;
        let canonical_meta = self.stamp_tool_meta(None, wire_name, Some(&tool_call_input));
        let (title, kind, locations, content) = match tool_call_input {
            ToolInput::ListDir(list_dir) => (
                format!("List `{}`", list_dir.target_directory),
                acp::ToolKind::Other,
                vec![acp::ToolCallLocation::new(
                    list_dir.target_directory.clone(),
                )],
                vec![],
            ),
            ToolInput::SearchReplace(sr) => {
                let display_path = self.tool_context.cwd.join(&sr.file_path).to_path_buf();
                let meta = if !sr.old_string.is_empty() {
                    let _span = tracing::info_span!("tool.sr_line_lookup").entered();
                    self.tool_context
                        .fs
                        .read_to_string(&display_path)
                        .await
                        .ok()
                        .and_then(|file_content| {
                            let pos = file_content.find(&sr.old_string)?;
                            let line = file_content[..pos].matches('\n').count() + 1;
                            serde_json::json!({ "old_line" : line, "new_line" : line, })
                                .as_object()
                                .cloned()
                        })
                } else {
                    None
                };
                (
                    format!("Edit `{}`", sr.file_path.as_str()),
                    acp::ToolKind::Edit,
                    vec![acp::ToolCallLocation::new(sr.file_path.clone())],
                    vec![acp::ToolCallContent::from(
                        acp::Diff::new(display_path, sr.new_string)
                            .old_text(Some(sr.old_string))
                            .meta(meta),
                    )],
                )
            }
            ToolInput::Bash(bash_tool) => execute_tool_call_parts(
                &bash_tool.command,
                Some(bash_tool.description.as_str()),
                self.tool_context.cwd.as_path(),
            ),
            ToolInput::ReadFile(read_file) => {
                if let Some(skill) = self.skill_for_read_path(&read_file.path).await {
                    self.emit_skill_md_read(skill);
                }
                (
                    format!("Read `{}`", read_file.path),
                    acp::ToolKind::Read,
                    vec![
                        acp::ToolCallLocation::new(read_file.path)
                            // Same normalization as the canonical `_meta` input, so one
                            // event can't show two start lines.
                            .line(
                                echo_agent_tools::normalization::norm_offset_i64(read_file.offset)
                                    .map(|l| l as u32),
                            ),
                    ],
                    Vec::new(),
                )
            }
            ToolInput::TodoWrite(_) => (
                "Updating plan".to_string(),
                acp::ToolKind::Think,
                Vec::new(),
                Vec::new(),
            ),
            ToolInput::Grep(gs) => (gs.pattern.clone(), acp::ToolKind::Search, vec![], vec![]),
            ToolInput::WebSearch(ws) => (
                format!("Web search: \"{}\"", ws.query),
                acp::ToolKind::Search,
                vec![],
                vec![],
            ),
            ToolInput::ImageGen(ig) => (
                format!("imagine: {}", ig.prompt),
                acp::ToolKind::Other,
                vec![],
                vec![],
            ),
            ToolInput::ImageEdit(ie) => (
                format!("imagine-edit: {}", ie.prompt),
                acp::ToolKind::Other,
                vec![],
                vec![],
            ),
            ToolInput::ImageToVideo(i2v) => (
                format!(
                    "image-to-video: {}",
                    i2v.prompt.as_deref().unwrap_or(&i2v.image)
                ),
                acp::ToolKind::Other,
                vec![],
                vec![],
            ),
            ToolInput::ReferenceToVideo(r2v) => (
                format!("reference-to-video: {}", r2v.prompt),
                acp::ToolKind::Other,
                vec![],
                vec![],
            ),
            ToolInput::MCPTool(mcp_tool) => (
                mcp_tool.tool_name.to_owned(),
                acp::ToolKind::Other,
                vec![],
                vec![],
            ),
            ToolInput::TaskOutput(task_output) => {
                let ids = task_output.resolved_task_ids();
                let label = match ids.as_slice() {
                    [] => "Get task output".to_string(),
                    [one] => format!("Get task output: {one}"),
                    many => format!("Get task output: {} tasks", many.len()),
                };
                (label, acp::ToolKind::Other, vec![], vec![])
            }
            ToolInput::WaitTasks(wait) => (
                format!(
                    "Wait tasks: {} ids, mode={}",
                    wait.task_ids.len(),
                    match wait.mode {
                        echo_agent_tool_types::WaitMode::WaitAny => "wait_any",
                        echo_agent_tool_types::WaitMode::WaitAll => "wait_all",
                    }
                ),
                acp::ToolKind::Other,
                vec![],
                vec![],
            ),
            ToolInput::KillTask(kill_task) => (
                format!("Kill task: {}", kill_task.task_id),
                acp::ToolKind::Other,
                vec![],
                vec![],
            ),
            ToolInput::Skill(skill) => {
                echo_agent_telemetry::session_ctx::log_event(
                    echo_agent_telemetry::events::SkillDispatched {
                        skill_name: skill.skill.clone(),
                        plugin_source: None,
                        trigger: echo_agent_telemetry::events::SkillTrigger::SkillTool,
                    },
                );
                tracing::info_span!(
                    "skill.activated",
                    skill_name = %skill.skill,
                    invocation_trigger = "skill_tool",
                )
                .in_scope(|| {});
                (
                    format!("Skill: {}", skill.skill),
                    acp::ToolKind::Other,
                    vec![],
                    vec![],
                )
            }
            ToolInput::Dynamic(_) => (
                "Dynamic tool call".to_string(),
                acp::ToolKind::Other,
                vec![],
                vec![],
            ),
            ToolInput::MemorySearch(ms) => {
                let end = ms
                    .query
                    .char_indices()
                    .nth(60)
                    .map_or(ms.query.len(), |(i, _)| i);
                let display = &ms.query[..end];
                (
                    format!("Memory search: \"{display}\""),
                    acp::ToolKind::Other,
                    vec![],
                    vec![],
                )
            }
            ToolInput::MemoryGet(mg) => (
                format!("Memory read: {}", mg.path),
                acp::ToolKind::Read,
                vec![],
                vec![],
            ),
            ToolInput::HashlineEdit(he) => (
                format!("Edit `{}`", he.file_path),
                acp::ToolKind::Edit,
                vec![acp::ToolCallLocation::new(he.file_path.clone())],
                vec![],
            ),
            ToolInput::Task(task) => (
                task.description.clone(),
                acp::ToolKind::Other,
                vec![],
                vec![],
            ),
            ToolInput::EnterPlanMode(_) => (
                "Plan: Enter".to_string(),
                acp::ToolKind::Other,
                vec![],
                vec![],
            ),
            ToolInput::ExitPlanMode(_) => (
                "Plan: Exit".to_string(),
                acp::ToolKind::Other,
                vec![],
                vec![],
            ),
            ToolInput::AskUserQuestion(ref ask) => {
                let title = if ask.questions.len() == 1 {
                    format!("Ask: {}", ask.questions[0].question)
                } else {
                    format!("Ask {} questions", ask.questions.len())
                };
                (title, acp::ToolKind::Other, vec![], vec![])
            }
            ToolInput::WebFetch(wf) => (
                format!("Fetch: {}", wf.url),
                acp::ToolKind::Fetch,
                vec![],
                vec![],
            ),
            ToolInput::SearchTool(st) => (
                format!("Search tools: \"{}\"", st.query),
                acp::ToolKind::Other,
                vec![],
                vec![],
            ),
            ToolInput::UseTool(ut) => (ut.tool_name.clone(), acp::ToolKind::Other, vec![], vec![]),
            ToolInput::Write(ref w) => (
                format!("Write `{}`", w.file_path),
                acp::ToolKind::Edit,
                vec![acp::ToolCallLocation::new(w.file_path.clone())],
                vec![acp::ToolCallContent::from(
                    acp::Diff::new(
                        self.tool_context.cwd.join(&w.file_path).to_path_buf(),
                        w.content.clone(),
                    )
                    .old_text(Some(String::new())),
                )],
            ),
            ToolInput::Workflow(ref w) => {
                let script_name = |script: &str| -> Option<String> {
                    let head = script.get(..600).unwrap_or(script);
                    let rest = &head[head.find("name:")? + 5..];
                    let rest = &rest[rest.find('"')? + 1..];
                    Some(rest[..rest.find('"')?].to_string())
                };
                let inline_name = w.script.as_deref().and_then(script_name);
                let title = if w.validate_only {
                    match inline_name.or_else(|| w.name.clone()) {
                        Some(n) => format!("Validating workflow '{n}'"),
                        None => "Validating workflow script".to_string(),
                    }
                } else if w.script.is_some() {
                    match inline_name {
                        Some(n) => format!("Creating workflow '{n}'"),
                        None => "Creating workflow".to_string(),
                    }
                } else if let Some(ref name) = w.name {
                    format!("Workflow: {name}")
                } else if w.resume_from_run_id.is_some() {
                    "Workflow: resume run".to_string()
                } else {
                    "Workflow: launch script".to_string()
                };
                (title, acp::ToolKind::Other, vec![], vec![])
            }
            ToolInput::UpdateGoal(ref ug) => {
                let title = if ug.completed == Some(true) {
                    "Goal: marking complete".to_string()
                } else if let Some(ref reason) = ug.blocked_reason {
                    format!("Goal: blocked — {reason}")
                } else if let Some(ref msg) = ug.message {
                    format!("Goal: {msg}")
                } else {
                    "Goal: update".to_string()
                };
                (title, acp::ToolKind::Other, vec![], vec![])
            }
            ToolInput::Monitor(ref m) => (
                format!("Start monitor: {}", m.description),
                acp::ToolKind::Other,
                vec![],
                vec![],
            ),
            ToolInput::SchedulerCreate(ref sc) => {
                let title = match (&sc.task_id, &sc.interval) {
                    (Some(id), Some(interval)) => {
                        format!("Update scheduled task {id} (every {interval})")
                    }
                    (Some(id), None) => format!("Update scheduled task {id}"),
                    (None, Some(interval)) => {
                        format!("Create scheduled task (every {interval})")
                    }
                    (None, None) => "Create scheduled task".to_string(),
                };
                (title, acp::ToolKind::Other, vec![], vec![])
            }
            ToolInput::SchedulerDelete(ref sd) => (
                format!("Delete scheduled task: {}", sd.id),
                acp::ToolKind::Other,
                vec![],
                vec![],
            ),
            ToolInput::SchedulerList(_) => (
                "List scheduled tasks".to_string(),
                acp::ToolKind::Other,
                vec![],
                vec![],
            ),
            #[allow(unreachable_patterns)]
            _ => (
                "Tool call".to_string(),
                acp::ToolKind::Other,
                vec![],
                vec![],
            ),
        };
        let tool_call_update = acp::ToolCallUpdate::new(
            tool_call_id.clone(),
            acp::ToolCallUpdateFields::new()
                .title(Some(title.clone()))
                .kind(Some(kind))
                .locations(Some(locations))
                .content(if content.is_empty() {
                    None
                } else {
                    Some(content)
                })
                .raw_input(Some(raw_input.clone())),
        )
        .meta(canonical_meta);
        self.send_update(acp::SessionUpdate::ToolCallUpdate(tool_call_update), None)
            .await;
        Ok((title, kind, raw_input))
    }
    async fn builtin_skill_read(
        &self,
        path: &Path,
        workspace: &Path,
    ) -> Option<echo_agent_tools::implementations::read_file::ReadSnapshot> {
        if self.is_chat_kind {
            return None;
        }
        let reference = echo_agent_tools::util::desktop_capabilities::reference_for_read(path)?;
        let preloaded = self.agent.borrow().definition().skills.clone();
        let available = self.slash_skills_for_resolve().await;
        reference.snapshot(
            self.session_info.id.0.as_ref(),
            path,
            workspace,
            &preloaded,
            &available,
        )
    }

    /// Resolves the path the way the read tool does, so `~` paths and forked sessions still match.
    async fn skill_for_read_path(
        &self,
        path: &str,
    ) -> Option<echo_agent_tools::implementations::skills::types::SkillInfo> {
        if self.is_chat_kind {
            return None;
        }
        let read_path = echo_agent_tools::types::resources::resolve_model_path(
            self.tool_context.cwd.as_path(),
            self.display_cwd.get().map(Path::new),
            path,
        );
        if read_path.file_name().is_none_or(|name| name != "SKILL.md") {
            return None;
        }
        let read_path = dunce::canonicalize(&read_path).unwrap_or(read_path);
        self.slash_skills_for_resolve()
            .await
            .into_iter()
            .find(|skill| {
                crate::session::telemetry::is_same_skill_file(Path::new(&skill.path), &read_path)
            })
    }
    fn emit_skill_md_read(
        &self,
        skill: echo_agent_tools::implementations::skills::types::SkillInfo,
    ) {
        let skill_source = if skill.plugin_name.is_some() {
            "plugin"
        } else {
            crate::session::telemetry::skill_source_label(
                &skill.path,
                self.session_info.cwd.as_str(),
            )
        };
        tracing::info_span!(
            "skill.activated",
            skill_name = %skill.name,
            invocation_trigger = "skill_md_read",
            skill_source = skill_source,
        )
        .in_scope(|| {});
        echo_agent_telemetry::session_ctx::log_event(
            echo_agent_telemetry::events::SkillDispatched {
                skill_name: skill.name,
                plugin_source: skill.plugin_name,
                trigger: echo_agent_telemetry::events::SkillTrigger::SkillMdRead,
            },
        );
    }
    fn make_pre_tool_use_envelope(
        &self,
        resolved_tool_name: &str,
        call_id: &str,
        input: &serde_json::Value,
    ) -> echo_agent_hooks::event::HookEventEnvelope {
        let (tool_input, tool_input_truncated) =
            echo_agent_hooks::event::truncate_payload(input.clone());
        self.make_hook_envelope(
            echo_agent_hooks::event::HookEventName::PreToolUse,
            None,
            echo_agent_hooks::event::HookPayload::PreToolUse {
                tool_name: resolved_tool_name.to_string(),
                tool_use_id: call_id.to_string(),
                tool_input,
                tool_input_truncated,
                subagent_type: self.subagent_type_label(),
            },
        )
    }
    async fn handle_tool_parse_error(
        &self,
        tool_call_id: &acp::ToolCallId,
        call_id: &str,
        function_name: &str,
        err: echo_agent_tool_runtime::ToolError,
        raw_arguments: &str,
        model_id: &str,
    ) -> Result<(), acp::Error> {
        tracing::error!(
            session_id = %self.session_info.id.0,
            tool_name = function_name,
            model_id = model_id,
            error_kind = "parse_failure",
            error_message = %err,
            "tool_error: parse_failure"
        );
        self.signals_handle().record_tool_failure(function_name);
        let message = build_tool_parse_error_message(function_name, &err, raw_arguments);
        let title = if function_name.trim().is_empty() {
            Some("Model returned an invalid tool call: missing tool name".to_string())
        } else {
            (err.kind == echo_agent_tool_runtime::ToolErrorKind::NotFound)
                .then(|| format!("Agent tried calling a tool that doesn't exist: {function_name}"))
        };
        self.send_update(
            acp::SessionUpdate::ToolCallUpdate(acp::ToolCallUpdate::new(
                tool_call_id.clone(),
                acp::ToolCallUpdateFields::new()
                    .status(Some(acp::ToolCallStatus::Failed))
                    .title(title)
                    .raw_output(Some(json!({"desktopToolFailure": err.kind.as_str()})))
                    .content(Some(vec![acp::ToolCallContent::from(
                        acp::ContentBlock::Text(acp::TextContent::new(message.clone())),
                    )])),
            )),
            None,
        )
        .await;
        let tool_chat = ConversationItem::tool_result(call_id.to_string(), message);
        self.chat_state_handle.push_tool_result(tool_chat);
        Ok(())
    }
    /// Sweep `pending_inputs` and `pending_notifications` for entries
    /// matching `consumed_ids`. Called after every successful tool result
    /// so that queued auto-wake synthetic prompts for a task/subagent the
    /// model already learned about are dropped before they get flushed to
    /// chat history (which would surface as a trailing
    /// `<system-reminder>` with no assistant reply).
    ///
    /// The ID list comes from
    /// `echo_agent_tools::reminders::task_completion::consumed_completion_ids`,
    /// which is the same predicate used by `TaskCompletionReminder` —
    /// they cannot drift because they share the function.
    ///
    /// Reservations are deliberately not released here because the tool result
    /// that triggered this sweep is the canonical consumption surface, and
    /// `TaskCompletionReminder` already suppresses the per-tool-call
    /// reminder for these IDs via its own suppress list (also derived
    /// from `consumed_completion_ids`). Un-marking here would risk a
    /// duplicate reminder for an ID that was just consumed.
    ///
    /// Note on `MonitorEvent` interaction: any pending `MonitorEvent`
    /// notification whose `task_id` matches a consumed completion is
    /// also dropped. This is intentional — the model just learned via
    /// the `get_task_output` / `kill_task` result that the task is
    /// done, so any pending monitor stdout for it is stale.
    pub(super) async fn drop_pending_items_for_consumed_completions(&self, consumed_ids: &[&str]) {
        if consumed_ids.is_empty() {
            return;
        }
        let mut state = self.state.lock().await;
        let dropped = state.sweep_pending_inputs(|i| {
            i.input_origin
                .completion_id()
                .is_some_and(|id| consumed_ids.contains(&id))
        });
        let dropped_inputs = dropped.len();
        let before_notifications = state.pending_notifications.len();
        state
            .pending_notifications
            .retain(|n| !consumed_ids.contains(&n.source.task_id()));
        let dropped_notifications = before_notifications - state.pending_notifications.len();
        drop(state);
        if let Some(reservations) = &self.tool_context.task_completion_reservations {
            for task_id in dropped
                .iter()
                .filter_map(|input| input.input_origin.completion_id())
            {
                reservations.release(task_id);
            }
        }
        if dropped_inputs > 0 || dropped_notifications > 0 {
            tracing::info!(
                dropped_inputs,
                dropped_notifications,
                consumed_ids = ?consumed_ids,
                "auto-wake: dropped queued synthetic items for consumed completions"
            );
        }
    }
    /// Drain queued runtime producer wakes (non-`ShutdownPolicy::Drain`
    /// origins: auto-wake task/subagent completions, notification-drain
    /// batches, goal-summary turns, etc.) from `pending_inputs`, and clear
    /// ALL `pending_notifications` unconditionally.
    ///
    /// Called from `SessionCommand::Shutdown` as a defensive backstop so a
    /// runtime wake that slipped past the per-tool-result sweep cannot be
    /// flushed to `chat_history.jsonl` after the actor returns. Drain-policy
    /// rows are preserved.
    pub(super) async fn drop_pending_synthetic_items(&self) {
        let mut state = self.state.lock().await;
        let mut kept = VecDeque::with_capacity(state.pending_inputs.len());
        let mut dropped = Vec::new();
        for input in std::mem::take(&mut state.pending_inputs) {
            if input.input_origin.is_preemptible_runtime_wake() {
                dropped.push(input);
            } else {
                kept.push_back(input);
            }
        }
        state.pending_inputs = kept;
        state.pending_notifications.clear();
        drop(state);
        if let Some(reservations) = &self.tool_context.task_completion_reservations {
            for task_id in dropped
                .iter()
                .filter_map(|input| input.input_origin.completion_id())
            {
                reservations.release(task_id);
            }
        }
    }
    /// Record git/PR ops from a successful tool result into session signals
    /// (`turn_result.json`) and telemetry. Detection runs here at the shell's
    /// tool-result chokepoint over the command + prompt output (nothing is
    /// wired through the tool's output schema): successful foreground bash
    /// commands, plus MCP `create_pull_request` results (url/number parsed
    /// from the result text). Backgrounded commands are not scanned.
    fn record_git_pr_signals(&self, effective_tool_name: &str, result: &ToolRunResult) {
        use echo_agent_telemetry::enums::PrCreationSource;
        use echo_agent_tools::util::git_detect;
        match &result.output {
            echo_agent_tools::types::output::ToolOutput::Bash(b) if b.exit_code == 0 => {
                let Some(ops) = git_detect::detect_git_ops(&b.command, &b.output_for_prompt) else {
                    return;
                };
                if ops.committed {
                    self.signals_handle().record_git_commit();
                }
                if let Some(pr) = ops.pr_created {
                    self.record_pr_created(pr, PrCreationSource::Bash);
                }
                if ops.pr_merged {
                    self.signals_handle().record_pr_merged();
                    echo_agent_telemetry::session_ctx::log_event(
                        echo_agent_telemetry::events::PrMerged {},
                    );
                }
            }
            echo_agent_tools::types::output::ToolOutput::MCP(m)
                if !m.is_error && is_mcp_create_pull_request(effective_tool_name) =>
            {
                let pr = git_detect::PrRef::find_in(&result.prompt_text).unwrap_or_default();
                self.record_pr_created(pr, PrCreationSource::Mcp);
            }
            _ => {}
        }
    }
    /// Record a PR creation into session signals.
    ///
    /// `had_commit_in_session` is provisional here: the signals actor
    /// reconciles it at `TakeTurnEndSnapshot`, after every event of the turn
    /// has been processed, so out-of-order parallel tool results (a create
    /// landing before a sibling commit) cannot mis-attribute. The Mixpanel
    /// `pr_created` event is emitted from the reconciled turn-end delta in
    /// `finalize_turn_bookkeeping`.
    fn record_pr_created(
        &self,
        pr: echo_agent_tools::util::git_detect::PrRef,
        source: echo_agent_telemetry::enums::PrCreationSource,
    ) {
        self.signals_handle()
            .record_pr_created(crate::session::signals::PrCreatedSignal {
                url: pr.url,
                number: pr.number,
                source,
                had_commit_in_session: false,
            });
    }
    pub(super) async fn handle_bridge_tool_success(
        &self,
        tool_call_id: &acp::ToolCallId,
        call_id: &str,
        requested_tool_name: &str,
        effective_tool_name: &str,
        drained: DrainedToolSuccess,
        concatenated_json_count: usize,
        model_id: &str,
        tool_parsed_args: &serde_json::Value,
    ) -> Result<Vec<ConversationItem>, acp::Error> {
        use crate::session::acp_conversion::{acp_plan_update, acp_tool_update, maybe_rewrite};
        let (mut result, mut tool_layer_images) = drained.into_parts();
        let consumed_ids =
            echo_agent_tools::reminders::task_completion::consumed_completion_ids(&result.output);
        if !consumed_ids.is_empty() {
            self.drop_pending_items_for_consumed_completions(&consumed_ids)
                .await;
        }
        if let ToolsToolOutput::BackgroundTaskStarted(ref bg) = result.output {
            self.record_goal_turn_task_ids([bg.task_id.clone()]);
        }
        if matches!(
            &result.output,
            ToolsToolOutput::SearchReplace(
                echo_agent_tools::types::output::SearchReplaceOutput::EditsApplied(_)
            ) | ToolsToolOutput::Bash(_)
        ) {
            self.maybe_notify_git_branch().await;
        }
        if let echo_agent_tools::types::output::ToolOutput::Bash(ref b) = result.output
            && b.was_bare_echo
        {
            self.signals_handle().record_bare_echo();
        }
        self.record_git_pr_signals(effective_tool_name, &result);
        let path_rewriter = self.path_rewriter();
        let tool_meta = {
            let state = self.mcp_state.lock().await;
            state.mcp_tool_meta.get(effective_tool_name).cloned()
        };
        tool_layer_images.extend(drain_tool_layer_extracted_images(&mut result.output));
        if let Some(mut tool_update) =
            acp_tool_update(&result.output, call_id, path_rewriter.as_ref(), tool_meta)
        {
            if tool_update.fields.status == Some(acp::ToolCallStatus::Failed) {
                tracing::error!(
                    session_id = %self.session_info.id.0,
                    tool_name = requested_tool_name,
                    effective_tool_name = effective_tool_name,
                    model_id = model_id,
                    error_kind = "tool_output_error",
                    "tool_error: tool_output_error"
                );
                self.signals_handle()
                    .record_tool_failure(requested_tool_name);
            } else {
                self.signals_handle()
                    .record_tool_success(requested_tool_name);
            }
            if matches!(
                &result.output,
                echo_agent_tools::types::output::ToolOutput::EnterPlanMode(_)
                    | echo_agent_tools::types::output::ToolOutput::ExitPlanMode(_)
            ) {
                let plan_path = self.plan_mode.lock().plan_file_path().display().to_string();
                if let Some(ref mut content) = tool_update.fields.content {
                    for item in content.iter_mut() {
                        if let acp::ToolCallContent::Content(acp::Content {
                            content: acp::ContentBlock::Text(t),
                            ..
                        }) = item
                        {
                            t.text = format!("Plan file: {}", plan_path);
                        }
                    }
                }
            }
            tool_update.tool_call_id = tool_call_id.clone();
            self.send_update(acp::SessionUpdate::ToolCallUpdate(tool_update), None)
                .await;
        } else {
            self.signals_handle()
                .record_tool_success(requested_tool_name);
        }
        if let Some(acp_plan) = acp_plan_update(&result.output) {
            self.send_update(acp::SessionUpdate::Plan(acp_plan), None)
                .await;
        }
        // Keep raw ACP receipts intact. Apply the scope reminder only to
        // the two internal Task notices after emitting their updates.
        if matches!(result.output, ToolsToolOutput::Text(_))
            && self
                .agent
                .borrow()
                .tool_bridge()
                .tool_kind(effective_tool_name)
                == Some(echo_agent_tools::types::tool::ToolKind::Task)
        {
            constrain_background_notice(&mut result.prompt_text);
        }
        #[allow(unused_mut)]
        let mut prompt_text = if concatenated_json_count > 0 && !self.is_cursor_harness() {
            let remaining = concatenated_json_count - 1;
            format!(
                "{}\n\n<system-reminder>\nIMPORTANT: Your tool call contained {} concatenated JSON \
                 objects, but only the first one was selected. The remaining {} \
                 were ignored. You MUST use separate tool calls (one per operation) \
                 instead of concatenating multiple JSON objects in a single call's \
                 arguments. Make {} individual tool call{} for the remaining \
                 operations.\n</system-reminder>",
                result.prompt_text,
                concatenated_json_count,
                remaining,
                remaining,
                if remaining == 1 { "" } else { "s" },
            )
        } else {
            result.prompt_text
        };
        let mut inline_images: Vec<ContentPart> = Vec::new();
        let extraction = if !self.is_cursor_harness()
            && !matches!(
                result.output,
                ToolsToolOutput::ReadFile(ReadFileOutput::ImageContent(_))
                    | ToolsToolOutput::ReadFile(ReadFileOutput::PdfPageImages(_))
            ) {
            echo_agent_tools::util::base64_images::extract_base64_images(prompt_text)
        } else {
            echo_agent_tools::util::base64_images::ExtractionResult {
                text: prompt_text,
                images: Vec::new(),
            }
        };
        let mut extracted_images = extraction.images;
        split_tool_layer_for_harness(
            self.is_cursor_harness(),
            &mut extracted_images,
            tool_layer_images,
        );
        let mut prompt_text = maybe_rewrite(path_rewriter.as_ref(), extraction.text);
        if !self.is_cursor_harness()
            && let ToolsToolOutput::ReadFile(ReadFileOutput::ImageContent(ref image_content)) =
                result.output
        {
            let path = tool_parsed_args
                .get("target_file")
                .or_else(|| tool_parsed_args.get("path"))
                .and_then(|v| v.as_str())
                .unwrap_or("unknown");
            use crate::session::image_normalize::{InlineAttachVerdict, inline_attach_verdict};
            match inline_attach_verdict(&image_content.data) {
                InlineAttachVerdict::TooSmall => {
                    prompt_text = format!(
                        "[Image from {path} was not attached: too small for vision models]"
                    );
                }
                InlineAttachVerdict::Unreadable => {
                    prompt_text = format!(
                        "[Image from {path} was not attached: invalid or unreadable image data]"
                    );
                }
                InlineAttachVerdict::Attach => {
                    let url = format!(
                        "data:{};base64,{}",
                        image_content.mime_type, image_content.data
                    );
                    inline_images.push(ContentPart::Image {
                        url: std::sync::Arc::<str>::from(url),
                    });
                    prompt_text = format!("Read image file: {path}");
                }
            }
        }
        if !self.is_cursor_harness()
            && let ToolsToolOutput::ReadFile(ReadFileOutput::PdfPageImages(ref pdf)) = result.output
        {
            for page in &pdf.pages {
                let url = format!("data:{};base64,{}", page.mime_type, page.data);
                inline_images.push(ContentPart::Image {
                    url: std::sync::Arc::<str>::from(url),
                });
            }
            let path = tool_parsed_args
                .get("target_file")
                .or_else(|| tool_parsed_args.get("path"))
                .and_then(|v| v.as_str())
                .unwrap_or("unknown");
            prompt_text = format!(
                "Read PDF file: {path} ({} pages rendered, {} total)",
                pdf.pages.len(),
                pdf.total_pages,
            );
        }
        let mut tool_chat = echo_agent_sampling_types::ToolResultItem {
            tool_call_id: call_id.to_owned(),
            content: prompt_text.into(),
            full_output: None,
            images: inline_images,
        };
        self.bound_tool_text(&mut tool_chat, self.tool_text_cap().await, true, None)
            .await
            .inspect_err(|_| {
                self.chat_state_handle.push_tool_result(ConversationItem::tool_result(
                    call_id.to_string(),
                    "The tool returned, but its full output could not be saved. Verify the outcome and any side effects before retrying.",
                ));
            })?;
        self.chat_state_handle
            .push_tool_result(ConversationItem::ToolResult(tool_chat));
        let mut deferred_followups = Vec::new();
        if !extracted_images.is_empty() {
            let count = extracted_images.len();
            tracing::info!(
                session_id = %self.session_info.id,
                tool = requested_tool_name,
                count,
                "base64 images extracted from tool result",
            );
            let acp_images: Vec<agent_client_protocol::ImageContent> = extracted_images
                .into_iter()
                .map(|img| agent_client_protocol::ImageContent::new(img.data, img.mime_type))
                .collect();
            let is_cursor_for_tool_result = self.is_cursor_harness();
            let mut norm_result = crate::session::image_normalize::normalize_images(
                acp_images,
                is_cursor_for_tool_result,
            )
            .await;
            if !norm_result.re_encode_fallbacks.is_empty() {
                tracing::warn!(
                    session_id = %self.session_info.id,
                    notes = %norm_result.re_encode_fallbacks.join(" "),
                    "Extracted tool image kept original after re-encode failure",
                );
            }
            if let Some((notice, notes)) = crate::session::image_normalize::dropped_to_envelope(
                std::mem::take(&mut norm_result.dropped),
                is_cursor_for_tool_result,
            ) {
                deferred_followups.push(ConversationItem::system_reminder(notice));
                self.send_echo_agent_notification(EchoAgentSessionUpdate::ImageDropped { notes })
                    .await;
            }
            for norm in norm_result.images {
                let url = format!("data:{};base64,{}", norm.mime_type, norm.data);
                let reminder = match effective_tool_name {
                    "echoagent-automation__computer_capture_window"
                    | "echoagent-automation__computer_screenshot" => {
                        echo_agent_sampling_types::DESKTOP_FRAME_REMINDER
                    }
                    _ => "[Image extracted from tool result above]",
                };
                let mut image_msg = ConversationItem::system_reminder(reminder);
                image_msg.add_image(url);
                deferred_followups.push(image_msg);
            }
        }
        Ok(deferred_followups)
    }
    /// Handle a hard tool execution error (dispatch/validation failure).
    ///
    /// Emits the failed tool_result to the client and records failure signals.
    /// Tool failures are not fed to the doom-loop detector (error-count streaks
    /// were removed), so this never warns/terminates and returns no deferred
    /// follow-ups today.
    pub(super) async fn handle_tool_error(
        &self,
        tool_call_id: &acp::ToolCallId,
        call_id: &str,
        requested_tool_name: &str,
        effective_tool_name: Option<&str>,
        err: &anyhow::Error,
        model_id: &str,
    ) -> Vec<ConversationItem> {
        tracing::error!(
            session_id = %self.session_info.id.0,
            tool_name = requested_tool_name,
            effective_tool_name = effective_tool_name,
            model_id = model_id,
            error_kind = "execution_failure",
            error_message = %err,
            "tool_error: execution_failure"
        );
        self.signals_handle()
            .record_tool_failure(requested_tool_name);
        let rewriter = self.path_rewriter();
        let err_str = match rewriter.as_ref() {
            Some(rw) => rw.rewrite(&err.to_string()),
            None => err.to_string(),
        };
        let message = match effective_tool_name {
            Some(effective) if effective != requested_tool_name => {
                format!("Tool `{effective}` failed via `{requested_tool_name}`: {err_str}")
            }
            _ => format!("Tool `{requested_tool_name}` failed: {err_str}"),
        };
        let failure = err
            .downcast_ref::<echo_agent_tool_runtime::ToolError>()
            .map_or("execution", |error| error.kind.as_str());
        self.send_update(
            acp::SessionUpdate::ToolCallUpdate(acp::ToolCallUpdate::new(
                tool_call_id.clone(),
                acp::ToolCallUpdateFields::new()
                    .status(Some(acp::ToolCallStatus::Failed))
                    .content(Some(vec![acp::ToolCallContent::from(
                        acp::ContentBlock::Text(acp::TextContent::new(message.clone())),
                    )]))
                    .raw_output(Some(json!({
                        "error": "tool_execution_failed",
                        "desktopToolFailure": failure,
                        "message": err_str,
                    }))),
            )),
            None,
        )
        .await;
        let tool_chat = ConversationItem::tool_result(call_id.to_string(), message);
        self.chat_state_handle.push_tool_result(tool_chat);
        vec![]
    }
    async fn send_thought_chunk(&self, text: String, chunk_index: u64) {
        self.send_update(
            acp::SessionUpdate::AgentThoughtChunk(acp::ContentChunk::new(acp::ContentBlock::Text(
                acp::TextContent::new(text),
            ))),
            Some(chunk_index),
        )
        .await;
    }
    /// Translate one [`echo_agent_sampler::SamplingEvent`] from the
    /// per-session sampler actor into the corresponding ACP / shell
    /// side-effects (notifications, signal recording, model-metadata
    /// refresh, etc.).
    ///
    /// Called from the drainer task spawned in `spawn_session_actor`,
    /// which loops `while let Some(event) = sampler_event_rx.recv().await`.
    /// Pure event mapping. Semantic recovery (compaction, friendly
    /// errors) lives in [`Self::handle_sampling_failure`] and runs in
    /// the turn loop, not here, because it depends on per-turn state
    /// and may need to call back into `sampler_handle.update_config`
    /// or resubmit.
    pub(crate) async fn handle_sampling_event(
        self: &Arc<Self>,
        event: echo_agent_sampler::SamplingEvent,
    ) {
        use echo_agent_sampler::{SamplingChannel, SamplingEvent};
        match event {
            SamplingEvent::ChannelToken { ref request_id, .. }
            | SamplingEvent::ToolCallDelta { ref request_id, .. }
            | SamplingEvent::ReasoningCompleted { ref request_id, .. }
            | SamplingEvent::BackendToolCallStarted { ref request_id, .. }
            | SamplingEvent::BackendToolCallCompleted { ref request_id, .. }
                if super::scoped_memory_lookup::buffers_output(request_id) => {}
            SamplingEvent::ChannelToken {
                ref request_id,
                channel: SamplingChannel::Text,
                ..
            } if request_id
                .as_str()
                .starts_with(super::desktop_delivery::JSON_PREFIX) => {}
            SamplingEvent::StreamStarted { timestamp_ms, .. } => {
                {
                    let prompt_id = self
                        .current_prompt_id
                        .lock()
                        .expect("current_prompt_id mutex poisoned")
                        .clone();
                    let mut cap = self.streaming_turn_capture.lock();
                    if cap.prompt_id.as_deref() != prompt_id.as_deref() {
                        cap.begin_turn(prompt_id, self.current_turn_number.get());
                    }
                    cap.start_stream(timestamp_ms);
                }
                self.chat_state_handle.record_stream_start(timestamp_ms);
            }
            SamplingEvent::FirstToken { .. } => {
                self.emit_event(crate::session::events::Event::FirstToken);
            }
            SamplingEvent::ChannelToken {
                channel,
                text,
                chunk_index,
                ..
            } => match channel {
                SamplingChannel::Text => {
                    {
                        let mut cap = self.streaming_turn_capture.lock();
                        if cap.prompt_id.is_none() {
                            let prompt_id = self
                                .current_prompt_id
                                .lock()
                                .expect("current_prompt_id mutex poisoned")
                                .clone();
                            cap.begin_turn(prompt_id, self.current_turn_number.get());
                            cap.attempt_count += 1;
                        }
                        cap.append(false, &text);
                    }
                    self.emit_event(crate::session::events::Event::PhaseChanged {
                        phase: crate::session::events::Phase::StreamingText,
                    });
                    self.send_update(
                        acp::SessionUpdate::AgentMessageChunk(acp::ContentChunk::new(
                            acp::ContentBlock::Text(acp::TextContent::new(text)),
                        )),
                        Some(chunk_index),
                    )
                    .await;
                }
                SamplingChannel::Reasoning => {
                    {
                        let mut cap = self.streaming_turn_capture.lock();
                        if cap.prompt_id.is_none() {
                            let prompt_id = self
                                .current_prompt_id
                                .lock()
                                .expect("current_prompt_id mutex poisoned")
                                .clone();
                            cap.begin_turn(prompt_id, self.current_turn_number.get());
                            cap.attempt_count += 1;
                        }
                        cap.append(true, &text);
                    }
                    self.emit_event(crate::session::events::Event::PhaseChanged {
                        phase: crate::session::events::Phase::StreamingReasoning,
                    });
                    self.send_thought_chunk(text, chunk_index).await;
                }
            },
            SamplingEvent::ToolCallDelta {
                tool_index,
                id,
                name,
                arguments_delta,
                ..
            } => {
                {
                    let mut cap = self.streaming_turn_capture.lock();
                    if cap.prompt_id.is_some() {
                        cap.phase = CapturePhase::ToolCall;
                    }
                }
                self.send_buffered_echo_agent_update(EchoAgentSessionUpdate::ToolCallDeltaChunk {
                    tool_call_id: id,
                    tool_index,
                    name,
                    arguments_delta,
                })
                .await;
            }
            SamplingEvent::ResponseStarted {
                message_id,
                model,
                input_tokens,
                cache_read_input_tokens,
                cache_creation_input_tokens,
                ..
            } => {
                self.send_buffered_echo_agent_update(EchoAgentSessionUpdate::ResponseStarted {
                    message_id: Some(message_id),
                    model: Some(model),
                    input_tokens,
                    cache_read_input_tokens,
                    cache_creation_input_tokens,
                })
                .await;
            }
            SamplingEvent::ReasoningCompleted { signature, .. } => {
                self.send_buffered_echo_agent_update(EchoAgentSessionUpdate::ReasoningCompleted {
                    signature: Some(signature),
                })
                .await;
            }
            SamplingEvent::Completed {
                request_id,
                response,
                metrics,
            } => {
                if let Some(drain) = self
                    .turn_stream_drained
                    .lock()
                    .take_if(|pending| pending.request_id == request_id)
                {
                    let _ = drain.completed.send(());
                }
                let session = Arc::clone(self);
                let rid = request_id.clone();
                tokio::task::spawn_local(async move {
                    session.apply_pending_image_strip(&rid).await;
                });
                if let Some(policy) = self.doom_loop_recovery {
                    let triggers = policy.confident_triggers(&response.doom_loop_signals);
                    if !triggers.is_empty() {
                        let attempts = {
                            let mut tally = self.doom_loop_turn_tally.lock();
                            if tally.attempts == 0 {
                                None
                            } else {
                                tally.accepted_after_budget = true;
                                tally.merge_triggers(&triggers);
                                Some(tally.attempts)
                            }
                        };
                        if let Some(attempts) = attempts {
                            self.streaming_turn_capture.lock().stamp_doom_loop(
                                crate::session::streaming_capture::DoomLoopSegmentStamp {
                                    doom_loop_triggers: triggers.clone(),
                                    attempt: attempts + 1,
                                    aborted_at_chunk: None,
                                    action: "accepted_after_budget".to_string(),
                                },
                            );
                            self.signals_handle()
                                .record_doom_loop_accepted_after_budget(triggers);
                        }
                    }
                }
                self.streaming_turn_capture.lock().clear_current_segment();
                self.record_api_request_time();
                self.signals_handle().record_inference_metrics(metrics);
            }
            SamplingEvent::ModelMetadata { metadata, .. } => {
                self.handle_model_metadata_update(metadata).await;
            }
            SamplingEvent::ImagesStripped {
                request_id,
                stripped_urls,
                reason,
            } => {
                self.handle_images_stripped(request_id, stripped_urls, reason)
                    .await;
            }
            SamplingEvent::Retrying {
                request_id,
                attempt,
                max_retries,
                status_code,
                backoff,
                kind,
                reason,
                doom_loop_triggers,
                doom_loop_aborted_at_chunk,
            } => {
                if kind == echo_agent_sampler::SamplingErrorKind::DoomLoopDetected {
                    let triggers = doom_loop_triggers.unwrap_or_default();
                    let attempt_number = {
                        let mut tally = self.doom_loop_turn_tally.lock();
                        tally.attempts += 1;
                        tally.merge_triggers(&triggers);
                        tally.attempts
                    };
                    self.streaming_turn_capture.lock().stamp_doom_loop(
                        crate::session::streaming_capture::DoomLoopSegmentStamp {
                            doom_loop_triggers: triggers.clone(),
                            attempt: attempt_number,
                            aborted_at_chunk: doom_loop_aborted_at_chunk,
                            action: "resampled".to_string(),
                        },
                    );
                    self.signals_handle()
                        .record_doom_loop_recovery_attempt(triggers, doom_loop_aborted_at_chunk);
                }
                echo_agent_telemetry::unified_log::warn(
                    "shell.turn.inference_retry",
                    Some(self.session_info.id.0.as_ref()),
                    Some(serde_json::json!({
                        "sampler_request_id": request_id.as_str(),
                        "attempt": attempt,
                        "max_retries": max_retries,
                        "kind": kind.as_str(),
                        "reason": crate::util::truncate(&reason, 300),
                    })),
                );
                let mut meta = serde_json::Map::from_iter([
                    ("retryKind".into(), json!(kind.as_str())),
                    ("retryStatusCode".into(), json!(status_code)),
                    ("retryBackoffMs".into(), json!(backoff.as_millis() as u64)),
                ]);
                let prompt_id = self.turn_stream_drained.lock().as_ref()
                    .filter(|pending| pending.request_id == request_id)
                    .and_then(|pending| pending.prompt_id.clone());
                if let Some(prompt_id) = prompt_id {
                    meta.insert("promptId".into(), json!(prompt_id));
                }
                self.send_echo_agent_notification_with_extra_meta(
                    EchoAgentSessionUpdate::RetryState(
                        crate::extensions::notification::RetryState::Retrying {
                            attempt,
                            max_retries,
                            reason,
                        },
                    ),
                    Some(meta),
                )
                .await;
            }
            SamplingEvent::Failed { request_id, error } => {
                self.drop_pending_image_strip(&request_id);
                echo_agent_telemetry::unified_log::error(
                    "shell.turn.inference_failed",
                    Some(self.session_info.id.0.as_ref()),
                    Some(serde_json::json!({
                        "sampler_request_id": request_id.as_str(),
                        "kind": error.kind.as_str(),
                        "status_code": error.status_code,
                        "is_retryable": error.is_retryable,
                        "message": crate::util::truncate(&error.message, 300),
                    })),
                );
                self.signals_handle()
                    .record_error_typed(error.kind.as_str());
                if let Some(ref ctx) = error.empty_response_context {
                    tracing::info!(
                        empty_response = true,
                        empty_reason = ctx.reason.as_str(),
                        had_reasoning = ctx.had_reasoning,
                        finish_reason = ctx.finish_reason_str(),
                        model = %ctx.model,
                        "sampler reported empty response (will retry if retryable)",
                    );
                }
            }
            SamplingEvent::BackendToolCallStarted { call_id, name, .. } => {
                self.signals_handle().record_tool_call(&name);
                let (title, kind, raw_input) = backend_tool_display(&name);
                self.send_update(
                    acp::SessionUpdate::ToolCall(
                        acp::ToolCall::new(
                            acp::ToolCallId::new(Arc::from(call_id.as_str())),
                            title,
                        )
                        .kind(kind)
                        .status(acp::ToolCallStatus::InProgress)
                        .content(vec![])
                        .locations(vec![])
                        .raw_input(Some(raw_input))
                        .meta(serde_json::json!({"backend": true}).as_object().cloned()),
                    ),
                    None,
                )
                .await;
            }
            SamplingEvent::BackendToolCallCompleted {
                call_id,
                name,
                result,
                ..
            } => {
                let status = backend_tool_call_status(result.as_ref());
                if status == acp::ToolCallStatus::Failed {
                    self.signals_handle().record_tool_failure(&name);
                } else {
                    self.signals_handle().record_tool_success(&name);
                }
                let (title, _kind, _raw_input) = backend_tool_display(&name);
                self.send_update(
                    acp::SessionUpdate::ToolCallUpdate(acp::ToolCallUpdate::new(
                        acp::ToolCallId::new(Arc::from(call_id.as_str())),
                        acp::ToolCallUpdateFields::new()
                            .status(Some(status))
                            .title(Some(title))
                            .raw_output(result),
                    )),
                    None,
                )
                .await;
            }
        }
    }
    /// Model-facing rejection for a non-plan-file edit while plan mode is
    /// active. Rendered via the session's `TemplateRenderer` so
    /// `${{ plan_path }}` resolves; falls back if rendering fails.
    pub(super) async fn plan_mode_edit_rejected_message(&self) -> String {
        let plan_path = self.plan_mode.lock().plan_file_path().to_path_buf();
        self.render_plan_template(
            crate::session::plan_mode::plan_mode_edit_rejected_template(),
            &plan_path,
            false,
        )
        .await
        .unwrap_or_else(|| {
            format!(
                "Rejected: file edits are not allowed in plan mode - the only editable \
                 file is the plan file ({}).",
                plan_path.display()
            )
        })
    }
    pub(super) async fn handle_tool_not_executed(
        &self,
        model_call_id: &str,
        tool_call_id: &acp::ToolCallId,
        reason: String,
    ) -> Result<(), acp::Error> {
        self.report_unexecuted_tool(model_call_id, tool_call_id, reason, None)
            .await
    }

    async fn report_permission_wait(
        &self,
        tool_call_id: &acp::ToolCallId,
        event: Option<&PermissionEvent>,
    ) {
        let Some(wait_ms) = event
            .filter(|event| event.user_prompted)
            .and_then(|event| event.wait_ms)
        else {
            return;
        };
        self.report_permission_wait_ms(tool_call_id, wait_ms).await;
    }

    async fn report_permission_wait_ms(&self, tool_call_id: &acp::ToolCallId, wait_ms: u64) {
        self.send_update(
            acp::SessionUpdate::ToolCallUpdate(acp::ToolCallUpdate::new(
                tool_call_id.clone(),
                acp::ToolCallUpdateFields::new()
                    .raw_output(Some(json!({ "desktopApprovalWaitMs": wait_ms }))),
            )),
            None,
        )
        .await;
    }

    async fn report_unexecuted_tool(
        &self,
        model_call_id: &str,
        tool_call_id: &acp::ToolCallId,
        reason: String,
        failure: Option<&str>,
    ) -> Result<(), acp::Error> {
        let tool_update = acp::ToolCallUpdate::new(
            tool_call_id.clone(),
            acp::ToolCallUpdateFields::new()
                .status(Some(acp::ToolCallStatus::Failed))
                .content(Some(vec![acp::ToolCallContent::from(
                    acp::ContentBlock::Text(acp::TextContent::new(reason.clone())),
                )]))
                .raw_output(failure.map(|code| json!({ "desktopToolFailure": code }))),
        );
        self.send_update(acp::SessionUpdate::ToolCallUpdate(tool_update), None)
            .await;
        let tool_chat = ConversationItem::tool_result(model_call_id.to_owned(), reason);
        self.chat_state_handle.push_tool_result(tool_chat);
        Ok(())
    }
}
/// Execute tool-call display parts. The title peels a redundant leading
/// `cd <cwd>` for chrome only; `raw_input` is serialized separately and stays full.
fn execute_tool_call_parts(
    command: &str,
    description: Option<&str>,
    cwd: &std::path::Path,
) -> (
    String,
    acp::ToolKind,
    Vec<acp::ToolCallLocation>,
    Vec<acp::ToolCallContent>,
) {
    let display = echo_agent_tools::util::strip_redundant_session_cd(command, cwd);
    (
        format!("Execute `{display}`"),
        acp::ToolKind::Execute,
        Vec::new(),
        vec![acp::ToolCallContent::from(acp::ContentBlock::Text(
            acp::TextContent::new(description.unwrap_or_default().to_string()),
        ))],
    )
}

// Selection is independent of the tool schema. A later well-formed write
// must never replace a malformed first object before approval.
fn first_concatenated_input(arguments: &str) -> Option<(serde_json::Value, usize)> {
    use crate::session::helpers::tool_input_parsing::try_extract_concatenated_json_objects;
    let objects = try_extract_concatenated_json_objects(arguments)?;
    let count = objects.len();
    Some((objects.into_iter().next()?, count))
}

#[test]
fn concatenated_input_never_promotes_a_later_operation() {
    for first in [r#"{"path":"a"}"#, r#"{"wrong":true}"#] {
        for next in [r#"{"path":"b"}"#, r#"{"missing":"field"}"#] {
            let (value, count) = first_concatenated_input(&format!("{first}{next}")).unwrap();
            assert_eq!(count, 2);
            assert_eq!(
                value,
                serde_json::from_str::<serde_json::Value>(first).unwrap()
            );
        }
    }
    assert!(first_concatenated_input(r#"{"path":"a"}"#).is_none());
}

#[cfg(test)]
mod execute_tool_call_parts_tests {
    use super::execute_tool_call_parts;
    use std::path::Path;
    #[test]
    fn peels_redundant_session_cd_from_title() {
        let (title, ..) =
            execute_tool_call_parts("cd /proj && echo hi", Some("desc"), Path::new("/proj"));
        assert_eq!(title, "Execute `echo hi`");
    }
    #[test]
    fn keeps_command_when_cd_not_redundant() {
        let (title, ..) = execute_tool_call_parts("cd /other && ls", None, Path::new("/proj"));
        assert_eq!(title, "Execute `cd /other && ls`");
    }
}
#[cfg(test)]
mod exit_plan_tail_predicate_tests {
    use super::{
        is_file_backed_exit_plan_input, is_file_backed_exit_plan_kind, split_exit_plan_tail,
    };
    use echo_agent_tools::types::ToolInput;
    use echo_agent_tools::types::tool::ToolKind;
    fn call(name: &str, args: &str) -> crate::sampling::types::ToolCallResponse {
        crate::sampling::types::ToolCallResponse {
            id: format!("call_{name}"),
            kind: "function".into(),
            function: crate::sampling::types::ToolCallFunction::new(name, args),
        }
    }
    /// Wire name does not matter — only [`ToolKind::ExitPlan`].
    fn kind_of(name: &str) -> Option<ToolKind> {
        match name {
            "exit_plan_mode" | "FinishPlan" => Some(ToolKind::ExitPlan),
            _ => None,
        }
    }
    #[test]
    fn exit_plan_kind_is_file_backed_exit() {
        assert!(is_file_backed_exit_plan_kind(Some(ToolKind::ExitPlan)));
        assert!(!is_file_backed_exit_plan_kind(Some(ToolKind::Edit)));
        assert!(!is_file_backed_exit_plan_kind(None));
        assert!(is_file_backed_exit_plan_input(&ToolInput::ExitPlanMode(
            echo_agent_tools::implementations::echo_agent_build::exit_plan_mode::ExitPlanModeInput {}
        )));
    }
    fn mixed(calls: Vec<crate::sampling::types::ToolCallResponse>) -> bool {
        let (body, tail) = split_exit_plan_tail(calls, kind_of);
        !body.is_empty() && !tail.is_empty()
    }
    #[test]
    fn split_puts_exit_plan_in_tail() {
        let write = call(
            "search_replace",
            r#"{"file_path":"/tmp/plan.md","old_string":"a","new_string":"b"}"#,
        );
        let exit = call("exit_plan_mode", "{}");
        let renamed_exit = call("FinishPlan", "{}");
        let create = call(
            "CreatePlan",
            r#"{"name":"p","overview":"o","plan":"plan body","todos":[]}"#,
        );
        assert!(mixed(vec![write.clone(), exit.clone()]));
        assert!(mixed(vec![exit.clone(), write.clone()]));
        assert!(mixed(vec![write.clone(), renamed_exit.clone()]));
        assert!(!mixed(vec![exit.clone()]));
        assert!(!mixed(vec![write.clone()]));
        assert!(!mixed(vec![write.clone(), create.clone()]));
        assert!(mixed(vec![write, exit, create]));
    }
}
#[cfg(test)]
mod exit_plan_intercept_tests {
    use super::{PlanFileRead, classify_plan_file_read, should_intercept_exit_plan_approval};
    #[test]
    fn exit_plan_mode_empty_plan_still_intercepts() {
        assert!(should_intercept_exit_plan_approval(
            true,
            false,
            false,
            &PlanFileRead::Absent,
        ));
    }
    #[test]
    fn exit_plan_mode_nonempty_plan_intercepts() {
        assert!(should_intercept_exit_plan_approval(
            true,
            false,
            false,
            &PlanFileRead::Present("plan body".into()),
        ));
    }
    #[test]
    fn create_plan_empty_still_intercepts() {
        assert!(should_intercept_exit_plan_approval(
            false,
            false,
            true,
            &PlanFileRead::Absent,
        ));
    }
    #[test]
    fn create_plan_nonempty_intercepts() {
        assert!(should_intercept_exit_plan_approval(
            false,
            false,
            true,
            &PlanFileRead::Present("inline plan".into()),
        ));
    }
    #[test]
    fn unrelated_tool_does_not_intercept() {
        assert!(!should_intercept_exit_plan_approval(
            false,
            false,
            false,
            &PlanFileRead::Absent,
        ));
        assert!(!should_intercept_exit_plan_approval(
            false,
            false,
            false,
            &PlanFileRead::Present("ignored".into()),
        ));
    }
    #[test]
    fn classify_plan_file_read_present() {
        assert_eq!(
            classify_plan_file_read(Ok("# plan".into())),
            PlanFileRead::Present("# plan".into())
        );
    }
    #[test]
    fn classify_plan_file_read_absent_empty() {
        assert_eq!(
            classify_plan_file_read(Ok("  \n".into())),
            PlanFileRead::Absent
        );
    }
    #[test]
    fn classify_plan_file_read_absent_not_found() {
        assert_eq!(
            classify_plan_file_read(Err(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                "missing",
            ))),
            PlanFileRead::Absent
        );
    }
    #[test]
    fn classify_plan_file_read_unreadable_permission_denied() {
        assert_eq!(
            classify_plan_file_read(Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "denied",
            ))),
            PlanFileRead::Unreadable
        );
    }
}
#[cfg(test)]
mod plan_mode_edit_gate_tests {
    use super::{PlanEditGate, plan_mode_edit_gate};
    use crate::session::plan_mode::PlanModeTracker;
    use echo_agent_tools::types::ToolInput;
    use echo_agent_workspace::permission::AccessKind;
    /// Tracker with plan mode Active and plan file at
    /// `/tmp/gate-session/plan.md`.
    fn active_tracker() -> PlanModeTracker {
        let mut t = PlanModeTracker::new(std::path::PathBuf::from("/tmp/gate-session"));
        assert!(t.enter_pending());
        assert!(t.activate());
        t
    }
    fn gate(tracker: &PlanModeTracker, input: &ToolInput) -> PlanEditGate {
        plan_mode_edit_gate(tracker, input, &AccessKind::from(input))
    }
    fn search_replace(path: &str) -> ToolInput {
        use echo_agent_tools::implementations::echo_agent_build::search_replace::SearchReplaceInput;
        ToolInput::SearchReplace(SearchReplaceInput {
            file_path: path.into(),
            old_string: "a".into(),
            new_string: "b".into(),
            replace_all: false,
        })
    }
    fn write(path: &str) -> ToolInput {
        use echo_agent_tools::implementations::opencode::write::WriteInput;
        ToolInput::Write(WriteInput {
            file_path: path.into(),
            content: "x".into(),
        })
    }
    /// EchoAgent edit tools are plan-file-only while plan mode is active — the
    /// enforcement that makes plan mode read-only even under always-approve.
    #[test]
    fn echo_agent_edits_outside_plan_file_rejected() {
        let t = active_tracker();
        assert_eq!(
            gate(&t, &search_replace("/tmp/src/main.rs")),
            PlanEditGate::RejectNonPlanFile
        );
        assert_eq!(
            gate(&t, &write("/tmp/README.md")),
            PlanEditGate::RejectNonPlanFile,
            "echoagent tools get no markdown exception — plan file only"
        );
    }
    /// The carve-out and the permission bypass share `should_auto_approve_edit`,
    /// so the plan file itself stays editable.
    #[test]
    fn plan_file_edit_allowed() {
        let t = active_tracker();
        assert_eq!(
            gate(&t, &search_replace("/tmp/gate-session/plan.md")),
            PlanEditGate::Allow
        );
        assert_eq!(
            gate(&t, &write("/tmp/gate-session/plan.md")),
            PlanEditGate::Allow
        );
    }
    #[test]
    fn task_not_gated_in_plan_mode() {
        use echo_agent_tool_types::TaskToolInput;
        let t = active_tracker();
        assert_eq!(
            gate(
                &t,
                &ToolInput::Task(TaskToolInput {
                    prompt: "p".into(),
                    description: "d".into(),
                    subagent_type: "general-purpose".into(),
                    run_in_background: false,
                    capability_mode: None,
                    isolation: None,
                    resume_from: None,
                    cwd: None,
                    model: None,
                    task_id: None,
                })
            ),
            PlanEditGate::Allow
        );
    }
    /// Non-edit tools are never gated — they flow to the normal permission
    /// path (where yolo may auto-approve them). Plan mode blocks
    /// edits, not bash/reads.
    #[test]
    fn non_edit_tools_not_gated() {
        use echo_agent_tools::implementations::BashToolInput;
        let t = active_tracker();
        assert_eq!(
            gate(
                &t,
                &ToolInput::Bash(BashToolInput {
                    command: "echo hi > /tmp/f".into(),
                    timeout: None,
                    description: "write via bash".into(),
                    block_until_ms: None,
                    is_background: false,
                })
            ),
            PlanEditGate::Allow,
            "bash is deliberately not gated — plan mode blocks edits only"
        );
    }
    /// Inactive (or merely Pending) plan mode gates nothing.
    #[test]
    fn inactive_or_pending_plan_mode_allows_everything() {
        let inactive = PlanModeTracker::new(std::path::PathBuf::from("/tmp/gate-session"));
        assert_eq!(
            gate(&inactive, &search_replace("/tmp/src/main.rs")),
            PlanEditGate::Allow
        );
        let mut pending = PlanModeTracker::new(std::path::PathBuf::from("/tmp/gate-session"));
        assert!(pending.enter_pending());
        assert_eq!(
            gate(&pending, &search_replace("/tmp/src/main.rs")),
            PlanEditGate::Allow,
            "Pending means the model has no plan-mode instructions yet — don't gate"
        );
    }
}
#[cfg(test)]
mod plan_approval_helper_tests {
    use super::{
        PlanApprovalOutcome, ResumeAction, ext_method_no_client, plan_approval_action_for,
        resume_action_for, revise_plan_message,
    };
    use echo_agent_tools::implementations::echo_agent_build::exit_plan_mode::ExitPlanModeExtResponse;
    fn resp(outcome: &str) -> ExitPlanModeExtResponse {
        ExitPlanModeExtResponse {
            outcome: outcome.into(),
            feedback: None,
        }
    }
    #[test]
    fn outcome_from_response_maps_known_and_fails_closed() {
        assert_eq!(
            PlanApprovalOutcome::from_response(&resp("approved")),
            PlanApprovalOutcome::Approved
        );
        assert_eq!(
            PlanApprovalOutcome::from_response(&resp("abandoned")),
            PlanApprovalOutcome::Abandoned
        );
        assert_eq!(
            PlanApprovalOutcome::from_response(&resp("cancelled")),
            PlanApprovalOutcome::Cancelled
        );
        assert_eq!(
            PlanApprovalOutcome::from_response(&resp("approve")),
            PlanApprovalOutcome::Cancelled
        );
        assert_eq!(
            PlanApprovalOutcome::from_response(&resp("")),
            PlanApprovalOutcome::Cancelled
        );
    }
    #[test]
    fn ext_method_no_client_defaults_false_for_untagged_error() {
        assert!(!ext_method_no_client(&echo_agent_acp::acp_internal_error(
            "unrelated internal error"
        )));
    }
    #[test]
    fn revise_plan_message_includes_feedback_when_present() {
        assert!(revise_plan_message("").contains("Ask the user what changes"));
        assert!(revise_plan_message("   ").contains("Ask the user what changes"));
        let with = revise_plan_message("use async");
        assert!(with.contains("The user said:"));
        assert!(with.contains("use async"));
    }
    #[test]
    fn resume_action_maps_each_outcome() {
        assert_eq!(
            resume_action_for(PlanApprovalOutcome::Approved, None),
            ResumeAction::LeaveAndImplement
        );
        assert_eq!(
            resume_action_for(PlanApprovalOutcome::Abandoned, Some("ignored".into())),
            ResumeAction::LeaveOnly
        );
        match resume_action_for(PlanApprovalOutcome::Cancelled, Some("tweak it".into())) {
            ResumeAction::StayAndRevise(text) => assert!(text.contains("tweak it")),
            other => panic!("expected StayAndRevise, got {other:?}"),
        }
    }
    #[test]
    fn cancelled_plan_without_content_preserves_feedback_and_stays_in_plan_mode() {
        let response: ExitPlanModeExtResponse = serde_json::from_value(serde_json::json!({
            "outcome": "cancelled",
            "feedback": "请将计划改为先核验备份，再处理文件；暂不要开始新步骤。"
        }))
        .unwrap();
        let action = plan_approval_action_for(
            PlanApprovalOutcome::from_response(&response),
            response.feedback,
            false,
        );
        let ResumeAction::StayAndRevise(message) = action else {
            panic!("request changes must remain in plan mode");
        };
        assert!(message.contains("先核验备份，再处理文件"));
        assert!(message.contains("暂不要开始新步骤"));
        assert!(message.contains("The user said:"));
    }
    #[test]
    fn cancelled_plan_without_content_or_feedback_keeps_existing_prompt() {
        for feedback in [None, Some("   ".to_string())] {
            assert_eq!(plan_approval_action_for(PlanApprovalOutcome::Cancelled, feedback, false),
                ResumeAction::StayAndRevise("The user does not want to exit plan mode. Continue planning and ask the user what they would like to do.".to_string()));
        }
    }
    #[test]
    fn approved_and_abandoned_actions_do_not_change_without_plan_content() {
        for has_plan_content in [false, true] {
            assert_eq!(
                plan_approval_action_for(
                    PlanApprovalOutcome::Approved,
                    Some("unused".into()),
                    has_plan_content
                ),
                ResumeAction::LeaveAndImplement
            );
            assert_eq!(
                plan_approval_action_for(
                    PlanApprovalOutcome::Abandoned,
                    Some("unused".into()),
                    has_plan_content
                ),
                ResumeAction::LeaveOnly
            );
        }
    }
}
#[cfg(test)]
mod wait_interrupt_tests {
    use super::{
        BlockingWaitGuard, interrupted_wait_tool_result, is_interruptible_wait_tool,
        wait_for_pending_interjection,
    };
    use echo_agent_tool_types::TaskOutputOutput;
    use echo_agent_tools::types::output::ToolOutput;
    /// The interruptible-wait select arms: a pending interjection aborts an
    /// in-flight wait, and `biased` prefers an already-completed wait result
    /// over the abort. (Unit-level: the full dispatch loop has no test seam.)
    #[tokio::test(start_paused = true)]
    async fn pending_interjection_aborts_in_flight_wait() {
        use super::InterjectionBuffer;
        use echo_agent_interjection_core::PendingInterjection;
        let buf: InterjectionBuffer<agent_client_protocol::ImageContent> =
            InterjectionBuffer::default();
        let out = tokio::select! {
            biased;
            r = async { "wait-result" } => r,
            _ = wait_for_pending_interjection(&buf) => "aborted",
        };
        assert_eq!(out, "wait-result");
        buf.push(PendingInterjection {
            scope: None,
            text: "user message".into(),
            attachments: Vec::new(),
        });
        let out = tokio::select! {
            biased;
            r = async {
                tokio::time::sleep(std::time::Duration::from_secs(3600)).await;
                "wait-result"
            } => r,
            _ = wait_for_pending_interjection(&buf) => "aborted",
        };
        assert_eq!(out, "aborted");
        let out = tokio::select! {
            biased;
            r = async { "wait-result" } => r,
            _ = wait_for_pending_interjection(&buf) => "aborted",
        };
        assert_eq!(out, "wait-result");
    }
    #[test]
    fn interruptible_wait_tool_only_when_timeout_positive() {
        assert!(is_interruptible_wait_tool(
            "get_command_or_subagent_output",
            &serde_json::json!({"task_ids": ["t"], "timeout_ms": 120_000})
        ));
        assert!(!is_interruptible_wait_tool(
            "get_task_output",
            &serde_json::json!({"task_ids": ["t"], "timeout_ms": 0})
        ));
        assert!(!is_interruptible_wait_tool(
            "get_task_output",
            &serde_json::json!({"task_ids": ["t"]})
        ));
        assert!(is_interruptible_wait_tool(
            "wait_commands_or_subagents",
            &serde_json::json!({"task_ids": ["t"]})
        ));
        assert!(!is_interruptible_wait_tool(
            "read_file",
            &serde_json::json!({"target_file": "/tmp/x"})
        ));
    }
    #[test]
    fn interrupted_wait_result_is_cancelled_not_error() {
        let r = interrupted_wait_tool_result(&serde_json::json!({
            "task_ids": ["bg-9"],
            "timeout_ms": 60_000
        }));
        assert!(
            r.prompt_text
                .contains("Wait interrupted: the user sent a message.")
        );
        match &r.output {
            ToolOutput::TaskOutput(TaskOutputOutput::Result(res)) => {
                assert_eq!(res.task_id, "bg-9");
                assert_eq!(res.status, "cancelled");
            }
            other => panic!("expected TaskOutput Result, got {other:?}"),
        }
        assert!(!r.output.is_error());
    }
    /// `BlockingWaitGuard` counts nested waits; drop always decrements.
    #[test]
    fn blocking_wait_guard_counts_and_restores_on_drop() {
        use std::sync::Arc;
        let depth = Arc::new(crate::tools::tool_context::BlockingWaitState::new());
        {
            let _g1 = BlockingWaitGuard::enter(depth.clone());
            assert_eq!(depth.depth(), 1);
            {
                let _g2 = BlockingWaitGuard::enter(depth.clone());
                assert_eq!(depth.depth(), 2);
            }
            assert_eq!(depth.depth(), 1);
        }
        assert_eq!(depth.depth(), 0, "drop must restore");
    }
    /// An aborted wait future must not leak the depth count.
    #[tokio::test(start_paused = true)]
    async fn blocking_wait_guard_decrements_when_future_aborted() {
        use std::sync::Arc;
        let depth = Arc::new(crate::tools::tool_context::BlockingWaitState::new());
        let inner = depth.clone();
        let task = tokio::spawn(async move {
            let _g = BlockingWaitGuard::enter(inner);
            tokio::time::sleep(std::time::Duration::from_secs(3600)).await;
        });
        tokio::task::yield_now().await;
        assert_eq!(depth.depth(), 1);
        task.abort();
        let _ = task.await;
        assert_eq!(depth.depth(), 0, "abort must not leak");
    }
    #[test]
    fn blocking_wait_guard_reset_is_generation_scoped() {
        use std::sync::Arc;
        let depth = Arc::new(crate::tools::tool_context::BlockingWaitState::new());
        let old = BlockingWaitGuard::enter(depth.clone());
        assert_eq!(depth.depth(), 1);
        depth.reset();
        let new = BlockingWaitGuard::enter(depth.clone());
        assert_eq!(depth.depth(), 1);
        drop(old);
        assert_eq!(
            depth.depth(),
            1,
            "old-generation drop must not consume the new wait"
        );
        drop(new);
        assert_eq!(depth.depth(), 0);
    }
}

fn constrain_background_notice(text: &mut String) {
    if (text.starts_with("Subagent started in background.\n")
        || text.starts_with(
            "Subagent took longer than the foreground budget and was moved to the background",
        ))
        && let Some(prefix) =
            text.strip_suffix(echo_agent_tool_types::BACKGROUND_SUBAGENT_CONTINUE_PARENT_WORK)
    {
        *text = format!(
            "{prefix}Continue independent parent work only if the latest user instructions still request it, within their current scope and restrictions."
        );
    }
}

#[test]
fn background_receipt_preserves_polling_and_defers_to_latest_scope() {
    let naming = echo_agent_tool_types::BackgroundNoticeNaming {
        task_output_tool: "task_output",
        task_ids_param: "ids",
        timeout_ms_param: "timeout",
    };
    for original in [
        echo_agent_tool_types::format_subagent_started_background(
            "child",
            "type",
            "只审查",
            &naming,
            true,
        ),
        echo_agent_tool_types::format_subagent_auto_backgrounded(
            "child",
            "type",
            "review only",
            &naming,
            true,
            true,
        ),
    ] {
        let mut projected = original.clone();
        constrain_background_notice(&mut projected);
        assert!(original.contains(echo_agent_tool_types::BACKGROUND_SUBAGENT_CONTINUE_PARENT_WORK));
        assert!(projected.contains("latest user instructions"));
        assert!(projected.contains("task_output") && projected.contains("child"));
    }
}
