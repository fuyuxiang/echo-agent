//! State shared by desktop IPC, the Runtime bridge and product services.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use super::agent_runtime::{AgentHandle, InitOutcome};
use super::session_creation::{SessionCreationKey, SessionCreations};

#[derive(Debug, Clone, Default)]
pub(super) struct RuntimeModelState {
    pub(super) initialized: bool,
    pub(super) revision: Option<String>,
    pub(super) model_ids: Vec<String>,
    /// Authentication method reconciled from the same Runtime model reload.
    /// A catalog without this acknowledgement is not usable by `session/new`.
    pub(super) auth_method_id: Option<String>,
    pub(super) last_error: Option<String>,
    /// Sender identity that produced this snapshot. A late response from a
    /// retired Runtime must never mark a newly-started Runtime as ready.
    pub(super) sender: Option<echo_agent_acp::AcpAgentTx>,
}

#[derive(Default)]
struct QueueAuthority {
    current: Option<(serde_json::Value, String)>,
    // Retain the last acknowledgement through a routine reload so a healthy
    // refresh of the same catalog doesn't revoke pending messages.
    acknowledged: Option<(String, Vec<String>, String)>,
}

/// Host-owned runtime generation, session admission and acknowledged model state.
#[derive(Default)]
pub struct HarnessState {
    pub handle: Mutex<Option<AgentHandle>>,
    /// Once the dispatcher owns the rx half, only the tx is reachable. We
    /// stash a clone of the tx sender here for commands to use.
    pub tx: Mutex<Option<echo_agent_acp::AcpAgentTx>>,
    // Tauri invokes native listeners synchronously. They take Weixin locks
    // also held by senders. Never hold tx across those callbacks.
    pub(super) dispatch_fence: std::sync::RwLock<()>,
    pub cwd: Mutex<Option<PathBuf>>,
    /// Background automation scheduler bound to the current agent runtime.
    /// Replacing/aborting it on restart prevents a stale task from retaining a
    /// closed ACP sender forever.
    pub automation_scheduler: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
    /// Last model configuration positively acknowledged by the embedded
    /// Runtime. Disk configuration alone must never unlock message sending.
    pub(super) runtime_models: Mutex<RuntimeModelState>,
    // Renderer receives only the opaque nonce. Neither provider digests nor
    // account identifiers are persisted in the outgoing message queue.
    queue_authority: Mutex<QueueAuthority>,
    /// A synchronous readiness check may be the first observer of an expired
    /// organization-model lease. Remember that disk mutation until an
    /// app-aware caller can start the serialized Runtime hot reload.
    runtime_model_reload_pending: std::sync::atomic::AtomicBool,
    /// Successful ACP initialize response for the installed Runtime. A WebView
    /// reload reuses this generation instead of cancelling unattended work.
    pub(crate) init_outcome: Mutex<Option<InitOutcome>>,
    /// Serialize Runtime model reloads. Organization sync, settings edits and
    /// startup can all request a reload at the same time; overlapping ACP
    /// reloads make it impossible to know which disk revision was applied.
    pub(crate) model_reload_lock: tokio::sync::Mutex<()>,
    /// Serialize `agent_init`. The command is reachable from startup, the retry
    /// button and the settings dialog at once; interleaved runs would let an
    /// earlier call's failure cleanup tear down a later, healthy Runtime.
    pub(crate) init_lock: tokio::sync::Mutex<()>,
    /// Monotonic initialization generation. Cleanup paths and lifecycle events
    /// carry the generation that produced them so a retired Runtime can never
    /// invalidate its replacement.
    pub(crate) init_generation: std::sync::atomic::AtomicU64,
    /// Successful Runtime creations that finished after their caller timed out.
    /// The next matching retry may claim them until the session is opened or deleted.
    orphaned_sessions: Mutex<Vec<OrphanedSession>>,
    pub(super) session_creations: SessionCreations,
    /// Native-authoritative workspace binding for every session admitted into
    /// the current Runtime generation. Renderer-provided session ids and paths
    /// are never sufficient to authorize attachment reads.
    pub(super) session_workspaces: Mutex<HashMap<String, PathBuf>>,
    /// Latest local prompt inputs, valid only while the workspace stays bound.
    pub(super) recovery_inputs: std::sync::Arc<Mutex<HashMap<String, super::recovery::Inputs>>>,
}

/// A fully prepared Runtime session that has not been claimed by a caller.
#[derive(Debug, Clone)]
pub(crate) struct OrphanedSession {
    pub(crate) session_id: String,
    pub(crate) key: SessionCreationKey,
}

impl HarnessState {
    pub(super) fn observe_queue_authority(
        &self,
        scope: Option<serde_json::Value>,
    ) -> Option<String> {
        let mut authority = self.queue_authority.lock().unwrap();
        let current = &mut authority.current;
        let Some(scope) = scope else {
            *current = None;
            return None;
        };
        if let Some((previous, nonce)) = current.as_ref() {
            if previous == &scope {
                return Some(nonce.clone());
            }
        }
        let nonce = uuid::Uuid::new_v4().to_string();
        *current = Some((scope, nonce.clone()));
        Some(nonce)
    }

    /// Claim the next initialization generation. Every later state mutation from
    /// that `agent_init` call is gated on the claimed value still being current.
    pub(crate) fn begin_init_generation(&self) -> u64 {
        self.init_generation
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            + 1
    }

    pub(crate) fn is_current_generation(&self, generation: u64) -> bool {
        self.init_generation
            .load(std::sync::atomic::Ordering::SeqCst)
            == generation
    }

    pub(crate) fn is_runtime_current(&self, sender: &echo_agent_acp::AcpAgentTx) -> bool {
        self.tx
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|current| current.same_channel(sender))
    }

    /// Linearize a synchronous publication with sender replacement and retirement.
    /// The closure must not reacquire tx or wait for an ACP response.
    pub(crate) fn with_current_runtime<T>(
        &self,
        sender: &echo_agent_acp::AcpAgentTx,
        publish: impl FnOnce() -> T,
    ) -> Option<T> {
        let installed = self.tx.lock().unwrap();
        installed
            .as_ref()
            .filter(|tx| tx.same_channel(sender))
            .map(|_| publish())
    }

    pub(crate) fn dispatch_if_current<T>(
        &self,
        sender: &echo_agent_acp::AcpAgentTx,
        publish: impl FnOnce() -> T,
    ) -> Option<T> {
        let _dispatch = self.dispatch_fence.read().unwrap();
        self.is_runtime_current(sender).then(publish)
    }

    pub(super) fn admit_recovered_session(
        &self,
        sender: &echo_agent_acp::AcpAgentTx,
        session_id: &str,
        cwd: &Path,
        permission_mode: &str,
        notify: impl FnOnce(),
    ) -> Result<(), String> {
        self.dispatch_if_current(sender, || {
            self.forget_orphaned_session(session_id);
            self.remember_bound_session_workspace(session_id, cwd);
            super::permission_config::mark_session_permission_mode_synced(
                session_id,
                permission_mode,
            );
            notify();
        })
        .ok_or_else(|| "agent not initialized".to_string())
    }

    /// Keep a late result for retry.
    pub(crate) fn record_orphaned_session(&self, orphan: OrphanedSession) {
        let mut orphaned = self.orphaned_sessions.lock().unwrap();
        if !orphaned
            .iter()
            .any(|existing| existing.session_id == orphan.session_id)
        {
            orphaned.push(orphan);
        }
    }

    /// Adopt a previously orphaned session that matches the request a caller is
    /// about to make, so a retry after a timeout reuses the session the Runtime
    /// already created instead of leaving it behind and making another.
    pub(crate) fn take_orphaned_session(
        &self,
        key: &SessionCreationKey,
    ) -> Option<OrphanedSession> {
        let mut orphaned = self.orphaned_sessions.lock().unwrap();
        let index = orphaned
            .iter()
            .position(|candidate| candidate.key == *key)?;
        Some(orphaned.remove(index))
    }

    pub(crate) fn forget_orphaned_session(&self, session_id: &str) {
        self.orphaned_sessions
            .lock()
            .unwrap()
            .retain(|creation| creation.session_id != session_id);
    }

    pub(crate) fn require_session_creation_finished(&self, session_id: &str) -> Result<(), String> {
        if self.session_creations.contains_session(session_id) {
            return Err("任务仍在创建中，请稍后重试".into());
        }
        Ok(())
    }

    pub(crate) fn clear_orphaned_sessions(&self) {
        self.orphaned_sessions.lock().unwrap().clear();
        self.session_creations.clear();
    }

    pub(crate) fn record_session_workspace(
        &self,
        session_id: &str,
        cwd: &Path,
    ) -> Result<(), String> {
        self.record_session_workspace_with_project(session_id, cwd, None)
    }

    pub(crate) fn record_session_workspace_with_project(
        &self,
        session_id: &str,
        cwd: &Path,
        project_id: Option<&str>,
    ) -> Result<(), String> {
        crate::meta::bind_session_scope(session_id, cwd, project_id)?;
        self.remember_bound_session_workspace(session_id, cwd);
        Ok(())
    }

    /// Publish a scope already persisted by the caller to the live binding map.
    pub(crate) fn remember_bound_session_workspace(&self, session_id: &str, cwd: &Path) {
        let previous = self
            .session_workspaces
            .lock()
            .unwrap()
            .insert(session_id.to_string(), cwd.to_path_buf());
        if previous.is_some_and(|old| old != cwd) {
            self.recovery_inputs.lock().unwrap().remove(session_id);
        }
    }

    pub(crate) fn session_workspace(&self, session_id: &str) -> Result<PathBuf, String> {
        self.session_workspaces
            .lock()
            .unwrap()
            .get(session_id)
            .cloned()
            .ok_or_else(|| "当前会话尚未建立可信工作区绑定，请重新打开会话".to_string())
    }

    pub(crate) fn unique_history_workspace(&self) -> Result<PathBuf, String> {
        let bindings = self.session_workspaces.lock().unwrap();
        let mut paths = bindings.values();
        let path = paths
            .next()
            .filter(|first| first.is_absolute() && paths.all(|p| p == *first))
            .ok_or_else(|| "Invalid params: prompt_history 需要唯一的已绑定工作区".to_owned())?;
        Ok(path.clone())
    }

    pub(crate) fn session_ids(&self) -> Vec<String> {
        self.session_workspaces
            .lock()
            .unwrap()
            .keys()
            .cloned()
            .collect()
    }

    pub(crate) fn forget_session_workspace(&self, session_id: &str) {
        self.recovery_inputs.lock().unwrap().remove(session_id);
        self.session_workspaces.lock().unwrap().remove(session_id);
        crate::session_workspace_tools::forget_workspace_tools(session_id);
    }

    pub(crate) fn clear_session_workspaces(&self) {
        self.recovery_inputs.lock().unwrap().clear();
        self.session_workspaces.lock().unwrap().clear();
        crate::session_workspace_tools::close_terminals();
    }

    pub(crate) fn mark_runtime_models_initializing(&self) {
        let mut runtime = self.runtime_models.lock().unwrap();
        *runtime = RuntimeModelState::default();
        // Explicit configuration write, lease expiry or runtime replacement.
        // Routine in-place refreshes go through initializing_if_current.
        *self.queue_authority.lock().unwrap() = QueueAuthority::default();
    }

    pub(super) fn mark_runtime_model_reload_pending(&self) {
        self.mark_runtime_models_initializing();
        self.runtime_model_reload_pending
            .store(true, std::sync::atomic::Ordering::SeqCst);
    }

    pub(super) fn take_runtime_model_reload_pending(&self) -> bool {
        self.runtime_model_reload_pending
            .swap(false, std::sync::atomic::Ordering::SeqCst)
    }

    pub(crate) fn model_config_is_current(&self) -> bool {
        let revision = crate::providers::model_config_revision();
        let sender = self.tx.lock().unwrap();
        let runtime = self.runtime_models.lock().unwrap();
        runtime.initialized
            && runtime.last_error.is_none()
            && (runtime.auth_method_id.is_some() || runtime.model_ids.is_empty())
            && runtime.revision.as_deref() == Some(revision.as_str())
            && sender.as_ref().is_some_and(|sender| {
                runtime
                    .sender
                    .as_ref()
                    .is_some_and(|snapshot| sender.same_channel(snapshot))
            })
    }

    pub(crate) fn mark_runtime_models_initializing_if_current(
        &self,
        sender: &echo_agent_acp::AcpAgentTx,
    ) -> bool {
        let tx = self.tx.lock().unwrap();
        if !tx
            .as_ref()
            .is_some_and(|current| current.same_channel(sender))
        {
            return false;
        }
        *self.runtime_models.lock().unwrap() = RuntimeModelState::default();
        true
    }

    pub(crate) fn mark_runtime_models_synced(
        &self,
        sender: &echo_agent_acp::AcpAgentTx,
        revision: String,
        model_ids: Vec<String>,
        auth_method_id: Option<String>,
    ) -> bool {
        let current_sender = self.tx.lock().unwrap();
        if !current_sender
            .as_ref()
            .is_some_and(|current| current.same_channel(sender))
        {
            return false;
        }
        let mut runtime = self.runtime_models.lock().unwrap();
        let mut authority = self.queue_authority.lock().unwrap();
        let acknowledged = auth_method_id
            .as_ref()
            .filter(|method| !method.trim().is_empty() && !model_ids.is_empty())
            .map(|method| {
                let mut ids = model_ids.clone();
                ids.sort_unstable();
                (revision.clone(), ids, method.clone())
            });
        // Revoke at the state transition, even when no renderer polls status
        // between losing access and recovering the original configuration.
        if acknowledged.is_none() || authority.acknowledged != acknowledged {
            authority.current = None;
        }
        authority.acknowledged = acknowledged;
        *runtime = RuntimeModelState {
            initialized: true,
            revision: Some(revision),
            model_ids,
            auth_method_id,
            last_error: None,
            sender: Some(sender.clone()),
        };
        true
    }

    pub(crate) fn mark_runtime_models_failed(&self, error: impl Into<String>) {
        let mut runtime = self.runtime_models.lock().unwrap();
        *self.queue_authority.lock().unwrap() = QueueAuthority::default();
        runtime.initialized = false;
        runtime.revision = None;
        runtime.model_ids.clear();
        runtime.auth_method_id = None;
        runtime.sender = None;
        runtime.last_error = Some(error.into());
    }

    pub(crate) fn mark_runtime_models_failed_if_current(
        &self,
        sender: &echo_agent_acp::AcpAgentTx,
        error: impl Into<String>,
    ) {
        let current_sender = self.tx.lock().unwrap();
        if current_sender
            .as_ref()
            .is_some_and(|current| current.same_channel(sender))
        {
            self.mark_runtime_models_failed(error);
        }
    }

    /// Drop an exited worker only when `tx` is still the installed agent.
    /// A retiring worker must instead be quarantined until its save ACK.
    /// Returns whether the teardown applied. Callers use the result to decide
    /// whether to emit a user-visible "agent died" event: an event from a
    /// retired Runtime would make the frontend mark its healthy replacement
    /// unavailable.
    pub(crate) fn mark_runtime_dead_if_current(
        &self,
        tx: &echo_agent_acp::AcpAgentTx,
        error: impl Into<String>,
    ) -> bool {
        let _retiring = self.dispatch_fence.write().unwrap();
        let mut current_tx = self.tx.lock().unwrap();
        let is_current = current_tx
            .as_ref()
            .is_some_and(|current| current.same_channel(tx));
        if !is_current {
            return false;
        }
        current_tx.take();
        // Keep the sender guard through the synchronous state changes so an
        // initialization cannot publish a replacement between identity check
        // and teardown of its handle/readiness.
        if let Some(handle) = self.handle.lock().unwrap().take() {
            handle.cancel.cancel();
        }
        self.revoke_runtime_state(error.into());
        true
    }

    /// Revoke a retiring Runtime immediately. Keep its worker handle so that
    /// exit and reinitialization must still wait for final session persistence.
    pub(crate) fn quarantine_runtime_if_current(
        &self,
        tx: &echo_agent_acp::AcpAgentTx,
        error: impl Into<String>,
    ) -> bool {
        let _retiring = self.dispatch_fence.write().unwrap();
        let mut current_tx = self.tx.lock().unwrap();
        if !current_tx
            .as_ref()
            .is_some_and(|current| current.same_channel(tx))
        {
            return false;
        }
        current_tx.take();
        // Match the same sender throughout quarantine, including its handle
        // and readiness. Publishing another sender must wait for this guard.
        if let Some(handle) = self.handle.lock().unwrap().as_ref() {
            handle.cancel.cancel();
        }
        self.revoke_runtime_state(error.into());
        true
    }

    fn revoke_runtime_state(&self, error: String) {
        if let Some(scheduler) = self.automation_scheduler.lock().unwrap().take() {
            scheduler.abort();
        }
        crate::assistant::clear_running();
        crate::automations::clear_runtime_sessions();
        self.clear_orphaned_sessions();
        self.clear_session_workspaces();
        crate::agent_admin::clear_runtime_capabilities();
        self.init_outcome.lock().unwrap().take();
        crate::harness::permission_config::mark_runtime_permission_mode_offline(Some(
            error.clone(),
        ));
        self.mark_runtime_models_failed(error);
    }
}
