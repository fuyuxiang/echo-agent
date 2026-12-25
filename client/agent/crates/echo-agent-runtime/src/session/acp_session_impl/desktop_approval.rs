//! Keep the actual post-hook request with a queued tool. A permission change
//! can repeat a decision, never preparation, hooks or the tool invocation.
use std::path::{Path, PathBuf};
use std::sync::Arc;

use agent_client_protocol as acp;
use echo_agent_tool_runtime::ToolError;
use echo_agent_tools::computer::local::workspace_edit::WorkspaceEdit;
use echo_agent_workspace::file_system::WorkspaceMutationLease;
use echo_agent_workspace::permission::PermissionResolution;
use echo_agent_workspace::permission::{
    AccessKind, Decision, PermissionEvent, PermissionHandle, reasons, types::RequestPathContext,
};

use super::desktop_delivery::{DesktopDelivery, Refusal, resolved_target};
use super::{PreparedToolCall, SessionActor};
use crate::session::pending_interaction::{
    PendingInteractionGuard, PendingInteractions, PendingKind,
};
use crate::session::{
    DesktopPermissionState, desktop_permission_preference, settled_desktop_permission,
};

// Keep the typed result across the Send dispatch boundary. Only this
// private host error can report a permission decision, never tool output.
#[derive(Debug, thiserror::Error)]
#[error("desktop permission review did not grant execution")]
pub(super) enum Refused {
    Reviewed(Box<PermissionResolution>),
    Skipped,
}

pub(super) fn refusal(error: &ToolError) -> Option<&Refused> {
    std::error::Error::source(error)?.downcast_ref::<Refused>()
}

/// The dispatch worker can schedule the next call before the session actor
/// consumes a refusal. Serialize only admission, never actual tool execution.
#[derive(Default)]
pub(super) struct ReviewBatch {
    stopped: bool,
    declined: DesktopDelivery,
}

pub(super) fn overlaps_refusal(task: &DesktopDelivery, prepared: &PreparedToolCall) -> bool {
    prepared
        .desktop_action
        .as_ref()
        .is_some_and(|action| task.blocks(action))
        || prepared
            .office
            .as_ref()
            .is_some_and(|op| op.reads.iter().any(|p| task.blocks_read(p)))
}

impl ReviewBatch {
    pub(super) async fn authorize(
        &mut self,
        authorization: &DesktopAuthorization,
        prepared: &PreparedToolCall,
        session_id: &str,
        mutation_path: Option<&Path>,
    ) -> Result<(Option<PreparedToolCall>, Option<WorkspaceMutationLease>), ToolError> {
        if self.stopped || overlaps_refusal(&self.declined, prepared) {
            return Err(ToolError::permission_denied("同批次的操作已被拒绝或取消")
                .with_source(Refused::Skipped));
        }
        match authorization {
            DesktopAuthorization::Plan(operation) => {
                operation.validate(prepared, session_id)?;
                Ok((None, operation.admit(mutation_path).await?.1))
            }
            DesktopAuthorization::Reviewed(approval) => {
                let result = approval
                    .revalidate(prepared, session_id, mutation_path)
                    .await;
                if let Err(error) = &result
                    && let Some(Refused::Reviewed(review)) = refusal(error)
                {
                    match &review.decision {
                        Decision::Cancelled | Decision::FollowupMessage(_) => self.stopped = true,
                        Decision::Reject(_) => {
                            if let Some(action) = &prepared.desktop_action {
                                self.declined.refuse(action.clone());
                            }
                            if let Some(op) = &prepared.office {
                                for source in &op.reads {
                                    self.declined.refuse(Refusal::Read(source.clone()));
                                }
                            }
                        }
                        _ => {}
                    }
                }
                result
            }
        }
    }
}

#[derive(Clone, Debug)]
pub(super) enum DesktopAuthorization {
    Reviewed(Arc<DesktopApproval>),
    /// The active plan has its own edit grant, still subject to the task gate.
    Plan(Arc<Operation>),
}

#[derive(Debug)]
pub(super) struct Operation {
    owner: String,
    session: acp::SessionId,
    call_id: acp::ToolCallId,
    targets: Vec<(PathBuf, Option<PathBuf>)>,
    arguments: blake3::Hash,
}

impl Operation {
    pub(super) fn capture<'a>(
        actor: &SessionActor,
        call_id: &acp::ToolCallId,
        action: &'a Refusal,
        name: &str,
        args: &serde_json::Value,
        extra_reads: impl Iterator<Item = &'a PathBuf>,
    ) -> Self {
        let targets: &[PathBuf] = match action {
            Refusal::Read(path) => std::slice::from_ref(path),
            Refusal::Reads(paths) | Refusal::Write(paths) => paths,
            _ => &[],
        };
        let targets = targets
            .iter()
            .chain(extra_reads)
            .map(|p| (p.clone(), resolved_target(p)))
            .collect();
        Self {
            owner: actor.desktop_permission_owner().to_owned(),
            session: actor.session_info.id.clone(),
            call_id: call_id.clone(),
            targets,
            arguments: argument_digest(name, args),
        }
    }

    fn validate(&self, prepared: &PreparedToolCall, session_id: &str) -> Result<(), ToolError> {
        if self.session.0.as_ref() != session_id
            || self.call_id != prepared.tool_call_id
            || self.arguments != argument_digest(&prepared.tool_name, &prepared.parsed_args)
        {
            return Err(ToolError::invalid_arguments("操作与已审批的请求不一致"));
        }
        Ok(())
    }

    async fn admit(
        &self,
        mutation_path: Option<&Path>,
    ) -> Result<
        (
            Option<DesktopPermissionState>,
            Option<WorkspaceMutationLease>,
        ),
        ToolError,
    > {
        loop {
            // Never keep a workspace lease through a transition or user prompt.
            let lease = super::tool_dispatch::acquire_mutation(mutation_path).await?;
            if self
                .targets
                .iter()
                .any(|(path, target)| target.is_none() || resolved_target(path) != *target)
            {
                return Err(ToolError::invalid_arguments(
                    "审批后操作目标已改变，操作未执行",
                ));
            }
            let current = desktop_permission_preference(&self.owner);
            if current.is_some_and(|s| s.unavailable) {
                return Err(ToolError::permission_denied("任务权限同步失败，操作未执行"));
            }
            if !current.is_some_and(|s| s.pending) {
                return Ok((current, lease));
            }
            drop(lease);
            settled_desktop_permission(|| desktop_permission_preference(&self.owner))
                .await
                .map_err(ToolError::permission_denied)?;
        }
    }
}

#[derive(Clone, Default)]
pub(super) struct ExecutionGuards {
    pub terminal_root: Option<PathBuf>,
    pub read_root: Option<PathBuf>,
    pub edit: Option<Arc<WorkspaceEdit>>,
    pub read_snapshot: Option<echo_agent_tools::implementations::read_file::ReadSnapshot>,
}

/// Keep the latest verdict on this invocation only. An authentication retry
/// still validates the operation, target and revisions before reusing it.
#[derive(Clone, Default)]
struct Verdict {
    revision: u64,
    committed: Option<DesktopPermissionState>,
    guards: Option<ExecutionGuards>,
}

pub(super) struct DesktopApproval {
    workspace: PathBuf,
    manager: PermissionHandle,
    verdict: std::sync::Mutex<Verdict>,
    wait_ms: std::sync::Mutex<Option<u64>>,
    access: AccessKind,
    update: acp::ToolCallUpdate,
    paths: RequestPathContext,
    tool_result: Option<echo_agent_tools::implementations::read_file::ToolResultSnapshot>,
    operation: Operation,
    edit_guard: Option<Arc<WorkspaceEdit>>,
    pending: PendingInteractions,
    gateway: echo_agent_acp::AcpAgentGatewaySender,
}

impl std::fmt::Debug for DesktopApproval {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DesktopApproval")
            .field("owner", &self.operation.owner)
            .finish_non_exhaustive()
    }
}

fn argument_digest(name: &str, args: &serde_json::Value) -> blake3::Hash {
    let mut hasher = blake3::Hasher::new();
    serde_json::to_writer(&mut hasher, &(name, args)).expect("JSON value is serializable");
    hasher.finalize()
}

impl DesktopApproval {
    #[allow(clippy::too_many_arguments)]
    pub(super) fn capture(
        actor: &SessionActor,
        access: &AccessKind,
        update: &acp::ToolCallUpdate,
        paths: &RequestPathContext,
        action: &Refusal,
        name: &str,
        args: &serde_json::Value,
        edit_guard: Option<Arc<WorkspaceEdit>>,
        tool_result: Option<echo_agent_tools::implementations::read_file::ToolResultSnapshot>,
    ) -> Self {
        Self {
            workspace: actor.tool_context.cwd.as_path().to_owned(),
            manager: actor.permissions.clone(),
            verdict: Default::default(),
            wait_ms: Default::default(),
            access: access.clone(),
            update: update.clone(),
            paths: paths.clone(),
            tool_result,
            operation: Operation::capture(
                actor,
                &update.tool_call_id,
                action,
                name,
                args,
                paths.office.iter().flat_map(|op| op.reads.iter()),
            ),
            edit_guard,
            pending: actor.pending_interactions.clone(),
            gateway: actor.notifications.gateway.clone(),
        }
    }

    /// Never carry forward a full-access exemption across a switch.
    pub(super) fn guards(&self, event: Option<&PermissionEvent>) -> ExecutionGuards {
        // Cached tool results keep their verified bytes even after a prompt.
        let mut guards = ExecutionGuards {
            read_snapshot: self.tool_result.clone(),
            ..Default::default()
        };
        if event.is_some_and(|event| {
            !event.user_prompted
                && event.decision_reason.as_deref() == Some(reasons::AUTO_FAST_PATH)
        }) {
            guards.read_snapshot = guards
                .read_snapshot
                .or_else(|| self.paths.builtin_skill_read.clone());
        }
        if !self.manager.is_yolo_mode() && event.is_none_or(|e| !e.user_prompted) {
            match self.access {
                AccessKind::Bash(_) => guards.terminal_root = Some(self.workspace.clone()),
                AccessKind::Read(Some(_)) if guards.read_snapshot.is_some() => {}
                AccessKind::Read(Some(_)) | AccessKind::Grep { .. } => {
                    guards.read_root = Some(self.workspace.clone());
                }
                _ => {}
            }
        }
        if event.and_then(|e| e.decision_reason.as_deref()) == Some(reasons::WORKSPACE_EDIT) {
            guards.edit = self.edit_guard.clone();
        }
        guards
    }

    pub(super) fn record_decision(&mut self, revision: u64) {
        let verdict = self.verdict.get_mut().unwrap();
        verdict.revision = revision;
        verdict.committed = desktop_permission_preference(&self.operation.owner);
    }

    pub(super) fn take_wait_ms(&self) -> Option<u64> {
        self.wait_ms.lock().unwrap().take()
    }

    /// A verdict received during a transition is usable only after the host
    /// commits it. A rollback or another switch invalidates the actor revision
    /// even if the mode eventually has exactly the same name.
    async fn revalidate(
        &self,
        prepared: &PreparedToolCall,
        session_id: &str,
        mutation_path: Option<&Path>,
    ) -> Result<(Option<PreparedToolCall>, Option<WorkspaceMutationLease>), ToolError> {
        self.operation.validate(prepared, session_id)?;
        let mut verdict = self.verdict.lock().unwrap().clone();
        loop {
            let (current, lease) = self.operation.admit(mutation_path).await?;
            let flags = (self.manager.is_yolo_mode(), self.manager.is_auto_mode());
            if current.is_some_and(|s| flags > s.flags())
                || (verdict.committed.is_some() && current.is_none())
            {
                return Err(ToolError::invalid_arguments("任务权限尚未同步，操作未执行"));
            }
            if verdict.revision == self.manager.mode_revision()
                && (verdict.committed == current || verdict.committed.is_some_and(|s| s.pending))
            {
                let checked = verdict.guards.map(|guards| {
                    let mut updated = prepared.clone();
                    updated.desktop_terminal_root = guards.terminal_root;
                    updated.desktop_read_root = guards.read_root;
                    updated.workspace_edit = guards.edit;
                    updated.read_snapshot = guards.read_snapshot;
                    updated
                });
                return Ok((checked, lease));
            }
            drop(lease);

            let _guard = PendingInteractionGuard::new(
                self.pending.clone(),
                self.gateway.clone(),
                self.operation.session.clone(),
                self.update.tool_call_id.to_string(),
                PendingKind::Permission,
            );
            let decision = self
                .manager
                .request_with_path_context_resolved(
                    self.access.clone(),
                    self.update.clone(),
                    Some(self.paths.clone()),
                    Some(session_id.to_owned()),
                    None,
                    None,
                )
                .await;
            if decision.decision != Decision::Allow {
                return Err(ToolError::permission_denied("权限复核未通过，操作未执行")
                    .with_source(Refused::Reviewed(Box::new(decision))));
            }
            if let Some(ms) = decision.event.as_ref().filter(|event| event.user_prompted)
                .and_then(|event| event.wait_ms)
            {
                let mut total = self.wait_ms.lock().unwrap();
                *total = Some(total.unwrap_or(0).saturating_add(ms));
            }
            verdict = Verdict {
                revision: decision.mode_revision,
                committed: desktop_permission_preference(&self.operation.owner),
                guards: Some(self.guards(decision.event.as_ref())),
            };
            *self.verdict.lock().unwrap() = verdict.clone();
        }
    }
}
