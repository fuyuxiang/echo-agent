//! Checkpoint synchronously at turn/compaction boundaries. Only background
//! recovery waits for the session to become idle or calls the model.
use super::*;
use crate::session::memory::{
    MemoryStorage,
    background::SourceLease,
    pending::{PendingMemory, RecoveryScope, recover_pending_jobs_for},
};
use std::rc::Rc;
use tokio_util::sync::CancellationToken;

impl SessionActor {
    pub(super) fn claim_memory_source(
        &self,
        storage: &MemoryStorage,
        source: &str,
    ) -> Option<Rc<SourceLease>> {
        let hash = blake3::hash(source.as_bytes()).to_hex();
        let path = storage
            .workspace_dir()
            .join(".extraction")
            .join(format!("{hash}.lock"));
        self.memory
            .jobs
            .claim_source(path, source == self.session_info.id.0.as_ref())
            .unwrap_or_else(|error| {
                tracing::warn!(%error, "could not claim memory source");
                None
            })
    }

    pub(super) fn register_memory_source(&self) {
        if let Ok(Some(storage)) = self.memory_checkpoint_storage() {
            self.claim_memory_source(&storage, &self.session_info.id.0);
        }
    }

    /// Local, durable work only. Shutdown can retry this without repeating hooks.
    pub(super) async fn checkpoint_memory_extraction(&self) -> Result<(), String> {
        self.checkpoint_current_history(None).await
    }

    async fn checkpoint_current_history(
        &self,
        tick: Option<&CancellationToken>,
    ) -> Result<(), String> {
        let Some(storage) = self.memory_checkpoint_storage()? else {
            return Ok(());
        };
        let snapshot = self.snapshot_memory_flush_state().await;
        if tick.is_some_and(CancellationToken::is_cancelled) {
            return Ok(());
        }
        self.save_memory_checkpoint(&storage, snapshot, "task_completed")
            .map(|_| ())
    }

    /// Durably retain a pre-compaction snapshot without calling the model.
    ///
    /// The job is extracted later by idle/startup recovery, preserving the
    /// original trigger for telemetry.
    pub(super) async fn checkpoint_memory_flush_snapshot(
        self: &Arc<Self>,
        snapshot: MemoryFlushSnapshot,
        trigger: &'static str,
    ) -> Result<bool, String> {
        let Some(storage) = self.memory_checkpoint_storage()? else {
            return Ok(false);
        };
        let Some(identity) = self.save_memory_checkpoint(&storage, snapshot, trigger)? else {
            return Ok(false);
        };
        self.schedule_compaction_recovery(identity);
        Ok(true)
    }

    fn memory_checkpoint_storage(&self) -> Result<Option<MemoryStorage>, String> {
        use echo_agent_memory::records;
        if self.startup_hints.is_subagent
            || !self.memory.setting("memory", None, "enabled", true)
            || !self
                .memory
                .setting("compaction", Some("memory_flush"), "enabled", true)
        {
            return Ok(None);
        }
        let Some(storage) = self.memory.storage() else {
            return Ok(None);
        };
        if storage.is_ephemeral()
            || records::source_blocked(&storage, &self.session_info.id.0)
                .map_err(|e| format!("无法核对记忆来源：{e}"))?
        {
            return Ok(None);
        }
        Ok(Some(storage))
    }

    fn save_memory_checkpoint(
        &self,
        storage: &MemoryStorage,
        snapshot: MemoryFlushSnapshot,
        trigger: &'static str,
    ) -> Result<Option<String>, String> {
        use echo_agent_memory::records;
        if crate::session::helpers::session_compact::extract_real_user_queries(
            &snapshot.chat_history,
        )
        .is_empty()
        {
            return Ok(None);
        }
        let job = PendingMemory {
            queued_at: records::now(),
            source_id: self.session_info.id.to_string(),
            conversation_len: snapshot.counts.total,
            history: crate::session::helpers::memory_flush_window::select_flush_window(
                snapshot.chat_history,
                80,
            ),
            trigger: Some(trigger.to_owned()),
        };
        if job.history.is_empty() {
            return Ok(None);
        }
        // History lengths shrink after compaction and can stay equal after an
        // edit/retry. Only exact completed content is safe to skip.
        let identity = job.identity().map_err(|e| e.to_string())?;
        if self
            .claim_memory_source(storage, &job.source_id)
            .is_some_and(|lease| lease.completed(&identity))
        {
            return Ok(None);
        }
        crate::session::memory::pending::checkpoint(storage, &job)
            .map_err(|e| format!("记忆待处理内容未能保存：{e}"))?;
        records::defer_extraction(storage);
        Ok(Some(identity))
    }

    pub(super) async fn recovery_is_idle(&self, token: &CancellationToken) -> bool {
        if token.is_cancelled() || !self.is_idle_for_memory_flush().await {
            token.cancel();
        }
        !token.is_cancelled()
    }

    /// If startup is interrupted and no timer will retry, keep the original
    /// cutoff. A new turn must not become eligible just because startup waited.
    pub(super) fn start_memory_recovery(self: &Arc<Self>) {
        self.register_memory_source();
        // With a periodic timer, a later tick will pick up any overflow.
        // Otherwise this one-shot must cover the entire startup backlog.
        let scope = if self.idle_flush_timeout.is_some() {
            RecoveryScope::Idle
        } else {
            RecoveryScope::Startup(uuid::Uuid::now_v7())
        };
        let Some(token) = self.memory.jobs.begin_recovery() else {
            return;
        };
        let actor = self.clone();
        self.memory.jobs.spawn(async move {
            actor.recover_pending_memories(&token, scope).await;
            let retry = token.is_cancelled() && actor.idle_flush_timeout.is_none();
            drop(token);
            if retry {
                actor.recover_when_idle(scope).await;
            }
            actor.maybe_run_dream().await;
        });
    }

    pub(super) fn queue_memory_extraction(self: &Arc<Self>) {
        let Some(token) = self.memory.jobs.begin_recovery() else {
            return;
        };
        let actor = self.clone();
        self.memory.jobs.spawn(async move {
            if !actor.recovery_is_idle(&token).await {
                return;
            }
            if let Err(error) = actor.checkpoint_current_history(Some(&token)).await {
                tracing::warn!(%error, "could not checkpoint memory extraction");
            }
            actor
                .recover_pending_memories(&token, RecoveryScope::Idle)
                .await;
        });
    }

    /// With no idle timer, coalesce compactions into one deferred drain up
    /// to the latest pre-compaction checkpoint. Never enqueue a fresh snapshot.
    fn schedule_compaction_recovery(self: &Arc<Self>, identity: String) {
        if self.idle_flush_timeout.is_some()
            || self
                .memory
                .jobs
                .pending_compaction
                .replace(Some(identity))
                .is_some()
        {
            return;
        }
        let actor = self.clone();
        self.memory.jobs.spawn(async move {
            let pending = &actor.memory.jobs.pending_compaction;
            loop {
                let Some(target) = pending.borrow().clone() else {
                    return;
                };
                actor
                    .recover_when_idle(RecoveryScope::Through(&target))
                    .await;
                if pending.borrow().as_ref() == Some(&target) {
                    pending.take();
                    return;
                }
            }
        });
    }

    /// Retry a deferred one-shot only while foreground work or another
    /// extraction prevents dispatch. Provider failures stay on disk.
    async fn recover_when_idle(&self, scope: RecoveryScope<'_>) {
        while self.memory.is_enabled() {
            tokio::time::sleep(std::time::Duration::from_secs(1)).await;
            let Some(token) = self.memory.jobs.begin_recovery() else {
                continue;
            };
            if !self.recovery_is_idle(&token).await {
                continue;
            }
            self.recover_pending_memories(&token, scope).await;
            if !token.is_cancelled() {
                break;
            }
        }
    }

    async fn recover_pending_memories(&self, token: &CancellationToken, scope: RecoveryScope<'_>) {
        self.recover_pending_memories_with(token, scope, |job| self.extract_checkpoint(job, token))
            .await;
    }

    pub(super) async fn recover_pending_memories_with<F, Fut>(
        &self,
        token: &CancellationToken,
        scope: RecoveryScope<'_>,
        extract: F,
    ) where
        F: Fn(PendingMemory) -> Fut,
        Fut: std::future::Future<Output = bool>,
    {
        if self.memory.jobs.is_stopping()
            || self.startup_hints.is_subagent
            || !self.memory.setting("memory", None, "enabled", true)
            || !self
                .memory
                .setting("compaction", Some("memory_flush"), "enabled", true)
        {
            return;
        }
        let Some(storage) = self.memory.storage().filter(|s| !s.is_ephemeral()) else {
            return;
        };
        let storage = &storage;
        let extract = &extract;
        recover_pending_jobs_for(
            storage,
            || {
                if self
                    .memory
                    .is_flushing
                    .load(std::sync::atomic::Ordering::Relaxed)
                {
                    token.cancel();
                }
                !token.is_cancelled() && self.memory.is_enabled()
            },
            |source| {
                let claimed = self.claim_memory_source(storage, source).is_some();
                if !claimed && source == self.session_info.id.0.as_ref() {
                    token.cancel();
                }
                claimed
            },
            scope,
            |job| async move {
                // Reacquire after the directory scan. A source may have
                // restarted or been taken over while a previous job ran.
                let Some(source) = self.claim_memory_source(storage, &job.source_id) else {
                    return false;
                };
                let worker = source.try_worker();
                drop(source);
                let lease = match worker {
                    Ok(Some(lease)) => lease,
                    Ok(None) => {
                        if job.source_id.as_str() == self.session_info.id.0.as_ref() {
                            token.cancel();
                        }
                        return false;
                    }
                    Err(error) => {
                        tracing::warn!(%error, "could not lock extraction worker");
                        return false;
                    }
                };
                let Ok(identity) = job.identity() else {
                    return false;
                };
                if lease.completed(&identity) {
                    return true;
                }
                if !self.recovery_is_idle(token).await {
                    return false;
                }
                let own = job.source_id.as_str() == self.session_info.id.0.as_ref();
                let len = job.conversation_len;
                if !extract(job).await {
                    return false;
                }
                if let Err(error) = lease.mark_completed(identity) {
                    tracing::warn!(%error, "could not record memory extraction receipt");
                }
                if own {
                    self.last_idle_flush_conversation_len
                        .store(len, std::sync::atomic::Ordering::Relaxed);
                }
                true
            },
        )
        .await;
    }

    async fn extract_checkpoint(&self, job: PendingMemory, token: &CancellationToken) -> bool {
        let counts = echo_agent_chat_state::ConversationCounts {
            total: job.history.len(),
            user: job
                .history
                .iter()
                .filter(|i| matches!(i, ConversationItem::User(_)))
                .count(),
            assistant: job
                .history
                .iter()
                .filter(|i| matches!(i, ConversationItem::Assistant(_)))
                .count(),
            tool_result: job
                .history
                .iter()
                .filter(|i| matches!(i, ConversationItem::ToolResult(_)))
                .count(),
        };
        self.run_memory_flush_for_source(
            job.trigger.as_deref().unwrap_or("task_completed"),
            Some(MemoryFlushSnapshot {
                counts,
                chat_history: job.history,
            }),
            &job.source_id,
            Some(job.queued_at),
            Some(token),
        )
        .await
    }
}
