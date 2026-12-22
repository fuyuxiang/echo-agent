//! Durable memory extraction checkpoints, independent of the model lifetime.
use echo_agent_memory::{MemoryStorage, records};
use echo_agent_sampling_types::ConversationItem;
use std::collections::HashMap;
use std::path::Path;
use uuid::Uuid;

#[derive(serde::Serialize, serde::Deserialize)]
pub struct PendingMemory {
    pub source_id: String,
    pub history: Vec<ConversationItem>,
    #[serde(default)]
    pub conversation_len: usize,
    #[serde(default)]
    pub queued_at: i64,
    /// Original flush trigger (`task_completed` when absent in older checkpoints).
    #[serde(default)]
    pub trigger: Option<String>,
}

impl PendingMemory {
    pub fn identity(&self) -> std::io::Result<String> {
        let bytes = serde_json::to_vec(&(&self.source_id, self.conversation_len, &self.history))
            .map_err(std::io::Error::other)?;
        Ok(blake3::hash(&bytes).to_hex().to_string())
    }
}

/// Keep ordering metadata out of the public type and its content identity.
/// UUIDv7 is monotonic within the process, including checkpoints queued in
/// the same millisecond. Old checkpoints lack this field and sort first
/// within their original second.
#[derive(serde::Serialize, serde::Deserialize)]
struct Stored<T> {
    #[serde(default)]
    enqueue_id: Option<Uuid>,
    #[serde(flatten)]
    job: T,
}

fn promotes_trigger(old: &PendingMemory, new: &PendingMemory) -> bool {
    matches!(old.trigger.as_deref(), None | Some("task_completed"))
        && matches!(
            new.trigger.as_deref(),
            Some("pre_compaction" | "pre_compact_on_error")
        )
}

/// Content-addressed jobs retain earlier unprocessed turns and deduplicate
/// repeated exit attempts. Never replace an in-flight job with a newer turn.
pub fn checkpoint(storage: &MemoryStorage, job: &PendingMemory) -> std::io::Result<()> {
    let name = job.identity()?;
    let path = storage
        .workspace_dir()
        .join("pending")
        .join(format!("{name}.json"));
    let _guard = checkpoint_lock()
        .lock()
        .map_err(|_| std::io::Error::other("memory checkpoint lock poisoned"))?;
    match std::fs::symlink_metadata(&path) {
        Ok(metadata) => {
            if !metadata.is_file() || metadata.file_type().is_symlink() {
                return Err(std::io::Error::other("invalid memory checkpoint file"));
            }
            if metadata.len() <= MAX_CHECKPOINT_BYTES
                && let Ok(mut saved) =
                    serde_json::from_slice::<Stored<PendingMemory>>(&std::fs::read(&path)?)
                && saved.job.identity()? == name
            {
                if promotes_trigger(&saved.job, job) {
                    // Do not move a duplicate behind a newer turn.
                    saved.job.trigger.clone_from(&job.trigger);
                    records::write_json(&path, &saved)?;
                }
                return Ok(());
            }
            quarantine(storage, &path)?;
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    records::write_json(
        &path,
        &Stored {
            enqueue_id: Some(Uuid::now_v7()),
            job,
        },
    )
}

const MAX_CHECKPOINT_BYTES: u64 = 8 * 1024 * 1024;

fn checkpoint_lock() -> &'static std::sync::Mutex<()> {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    &LOCK
}

/// Move the original atomically into a private, uniquely reserved file. A
/// failed isolation remains a real save failure; no corrupt bytes are dropped.
/// Caller holds checkpoint_lock and has checked that path is a regular file.
fn quarantine(storage: &MemoryStorage, path: &Path) -> std::io::Result<()> {
    let pending = storage.workspace_dir().join("pending");
    let directory = pending.join("quarantine");
    std::fs::create_dir_all(&directory)?;
    for dir in [&pending, &directory] {
        let metadata = std::fs::symlink_metadata(dir)?;
        if !metadata.is_dir() || metadata.file_type().is_symlink() {
            return Err(std::io::Error::other("invalid memory checkpoint directory"));
        }
    }
    let target = tempfile::Builder::new()
        .prefix("checkpoint-")
        .suffix(".json")
        .tempfile_in(&directory)?;
    // Close the reservation before replacement so Windows can rename it too.
    let (reservation, target_path) = target.keep().map_err(|error| error.error)?;
    drop(reservation);
    if let Err(error) = std::fs::rename(path, &target_path) {
        let _ = std::fs::remove_file(&target_path);
        return Err(error);
    }
    #[cfg(unix)]
    {
        std::fs::File::open(&directory)?.sync_all()?;
        std::fs::File::open(&pending)?.sync_all()?;
    }
    Ok(())
}

/// Only keep ordering metadata for queued jobs, never the whole
/// directory's transcripts. Length is a fallback for legacy timestamp ties.
#[derive(PartialEq, Eq, PartialOrd, Ord)]
struct Header {
    queued_at: i64,
    enqueue_id: Option<Uuid>,
    conversation_len: usize,
    source_id: String,
}

impl Stored<PendingMemory> {
    fn header(&self) -> Header {
        Header {
            queued_at: self.job.queued_at,
            enqueue_id: self.enqueue_id,
            conversation_len: self.job.conversation_len,
            source_id: self.job.source_id.clone(),
        }
    }
}

/// A corrupt entry must not consume a slot or block other sources.
fn read_entry(storage: &MemoryStorage, path: &Path) -> Option<(Vec<u8>, Stored<PendingMemory>)> {
    let _guard = checkpoint_lock().lock().ok()?;
    let metadata = std::fs::symlink_metadata(path).ok()?;
    if !metadata.is_file() || metadata.file_type().is_symlink() {
        return None;
    }
    if metadata.len() <= MAX_CHECKPOINT_BYTES {
        let bytes = std::fs::read(path).ok()?;
        match serde_json::from_slice(&bytes) {
            Ok(value) => return Some((bytes, value)),
            Err(error) => {
                tracing::warn!(%error, path = %path.display(), "invalid memory checkpoint")
            }
        }
    }
    if let Err(error) = quarantine(storage, path) {
        records::record_extraction_recovery_error(
            storage,
            format!("损坏待办未能隔离，原件已保留：{error}"),
        );
    }
    None
}

/// A pre-compaction request may promote an identical job during inference.
/// Accept exactly that rewrite, never a replacement with new content or timing.
fn is_trigger_promotion(before: &[u8], after: &[u8]) -> bool {
    let Ok(mut saved) = serde_json::from_slice::<Stored<PendingMemory>>(before) else {
        return false;
    };
    let Ok(current) = serde_json::from_slice::<PendingMemory>(after) else {
        return false;
    };
    if !promotes_trigger(&saved.job, &current) {
        return false;
    }
    saved.job.trigger = current.trigger;
    serde_json::to_vec_pretty(&saved).is_ok_and(|expected| expected == after)
}

fn acknowledge(storage: &MemoryStorage, path: &Path, before: &[u8]) -> bool {
    let Ok(guard) = checkpoint_lock().lock() else {
        return false;
    };
    if std::fs::symlink_metadata(path).is_ok_and(|m| m.is_file() && m.len() <= MAX_CHECKPOINT_BYTES)
        && let Ok(current) = std::fs::read(path)
        && (current == before || is_trigger_promotion(before, &current))
    {
        return std::fs::remove_file(path).is_ok();
    }
    // Leave a newer job for the next recovery, isolating a damaged replacement.
    drop(guard);
    let _ = read_entry(storage, path);
    false
}

/// A retry keeps its original boundary, even if newer turns arrive.
#[derive(Clone, Copy)]
pub(crate) enum RecoveryScope<'a> {
    Idle,
    Startup(Uuid),
    Through(&'a str),
}

/// Durable checkpoint traversal is independent of a model/provider failure.
pub async fn recover_pending_jobs<F, Fut>(
    storage: &MemoryStorage,
    allowed: impl Fn() -> bool,
    run: F,
) where
    F: FnMut(PendingMemory) -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    recover_pending_jobs_for(storage, allowed, |_| true, RecoveryScope::Idle, run).await;
}

/// A failed or busy source must wait for the next recovery. Independent
/// sources may still progress, even when most of the directory is ineligible.
/// With a target, drain only its source up to and including that checkpoint.
/// Startup retries can exclude new turns using the original startup cutoff.
pub(crate) async fn recover_pending_jobs_for<F, Fut>(
    storage: &MemoryStorage,
    allowed: impl Fn() -> bool,
    eligible: impl Fn(&str) -> bool,
    scope: RecoveryScope<'_>,
    mut run: F,
) where
    F: FnMut(PendingMemory) -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    const MAX_IDLE_ATTEMPTS: usize = 96;
    records::recover_extraction_activity(storage);
    if !allowed() {
        return;
    }
    let pending = storage.workspace_dir().join("pending");
    let limit = if let RecoveryScope::Through(id) = scope {
        let path = pending.join(format!("{id}.json"));
        let Some((_, saved)) = read_entry(storage, &path) else {
            return;
        };
        Some((saved.header(), path))
    } else {
        None
    };
    let entries = match std::fs::read_dir(&pending) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return,
        Err(error) => {
            tracing::warn!(%error, "memory checkpoint directory unavailable");
            return;
        }
    };
    // Lease probes may open a file. Probe once per source during the scan,
    // then recheck before dispatch in case another session took ownership.
    let mut ready = HashMap::new();
    let mut queue = Vec::new();
    for (index, entry) in entries.flatten().enumerate() {
        if index > 0 && index % 32 == 0 {
            tokio::task::yield_now().await;
            if !allowed() {
                return;
            }
        }
        let path = entry.path();
        if path.extension().is_none_or(|v| v != "json") {
            continue;
        }
        let Some((_, saved)) = read_entry(storage, &path) else {
            continue;
        };
        if let RecoveryScope::Startup(before) = scope
            && saved.enqueue_id.is_some_and(|id| id > before)
        {
            continue;
        }
        let header = saved.header();
        if let Some((last, target)) = &limit
            && (header.source_id != last.source_id || (&header, &path) > (last, target))
        {
            continue;
        }
        if *ready
            .entry(header.source_id.clone())
            .or_insert_with(|| eligible(&header.source_id))
        {
            queue.push((header, path));
        }
    }
    queue.sort_unstable();
    let mut attempts = 0;
    for (header, path) in queue {
        if (attempts >= MAX_IDLE_ATTEMPTS && matches!(scope, RecoveryScope::Idle)) || !allowed() {
            return;
        }
        if !ready[&header.source_id] {
            continue;
        }
        let Some((bytes, saved)) = read_entry(storage, &path) else {
            // A quarantined file must not block valid jobs behind it.
            if path.try_exists().unwrap_or(true) {
                ready.insert(header.source_id, false);
            }
            continue;
        };
        if saved.header() != header || !eligible(&header.source_id) {
            ready.insert(header.source_id, false);
            continue;
        }
        attempts += 1;
        if !run(saved.job).await || !acknowledge(storage, &path, &bytes) {
            ready.insert(header.source_id, false);
        }
    }
}

#[cfg(test)]
mod pending_recovery_tests {
    use super::*;

    fn job(source: &str, len: usize, text: &str) -> PendingMemory {
        PendingMemory {
            source_id: source.into(),
            history: vec![ConversationItem::user(text)],
            conversation_len: len,
            queued_at: 3,
            trigger: Some("task_completed".into()),
        }
    }

    #[test]
    fn pending_memory_trigger_is_backward_compatible() {
        let bytes = br#"{"source_id":"s","history":[]}"#;
        let mut old: PendingMemory = serde_json::from_slice(bytes).unwrap();
        assert!(old.trigger.is_none());

        let dir = tempfile::tempdir().unwrap();
        let storage = MemoryStorage::new_flat(dir.path(), dir.path());
        let pending = dir.path().join("pending");
        std::fs::create_dir_all(&pending).unwrap();
        let path = pending.join(format!("{}.json", old.identity().unwrap()));
        std::fs::write(&path, bytes).unwrap();
        old.queued_at = 1;
        old.trigger = Some("pre_compaction".into());
        checkpoint(&storage, &old).unwrap();
        let round_trip: PendingMemory =
            serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        assert_eq!(round_trip.trigger.as_deref(), Some("pre_compaction"));
        assert_eq!(round_trip.queued_at, 0);
    }

    #[tokio::test]
    async fn restores_legacy_timestamps_then_same_second_enqueue_order_across_edits() {
        let dir = tempfile::tempdir().unwrap();
        let storage = MemoryStorage::new_flat(dir.path(), dir.path());
        let pending = dir.path().join("pending");
        std::fs::create_dir_all(&pending).unwrap();
        // Older clients wrote neither a trigger nor an enqueue id.
        for (file, at) in [("a.json", 2), ("z.json", 1)] {
            std::fs::write(
                pending.join(file),
                serde_json::json!({"source_id":"s","history":[],"queued_at":at}).to_string(),
            )
            .unwrap();
        }
        let mut original = job("s", 30, "before compact");
        checkpoint(&storage, &original).unwrap();
        checkpoint(&storage, &job("s", 2, "after compact")).unwrap();
        checkpoint(&storage, &job("s", 2, "edit")).unwrap();
        original.queued_at = 7;
        original.trigger = Some("pre_compaction".into());
        checkpoint(&storage, &original).unwrap();
        // A later shutdown save must not downgrade the trigger or move the job.
        checkpoint(&storage, &job("s", 30, "before compact")).unwrap();

        let mut seen = Vec::new();
        recover_pending_jobs(
            &storage,
            || true,
            |job| {
                let text = job
                    .history
                    .first()
                    .map(ConversationItem::text_content)
                    .unwrap_or_default();
                seen.push((job.queued_at, text, job.trigger));
                async { true }
            },
        )
        .await;
        assert_eq!(
            seen,
            [
                (1, "".into(), None),
                (2, "".into(), None),
                (3, "before compact".into(), Some("pre_compaction".into())),
                (3, "after compact".into(), Some("task_completed".into())),
                (3, "edit".into(), Some("task_completed".into())),
            ]
        );
    }

    #[tokio::test]
    async fn retry_then_completion_does_not_reopen_a_task() {
        let dir = tempfile::tempdir().unwrap();
        let storage =
            MemoryStorage::with_paths(dir.path().join("global"), dir.path().join("workspace"));
        let mut create = job("s", 20, "prepare release notes");
        create.queued_at = records::now();
        checkpoint(&storage, &create).unwrap();
        let mut finish = job("s", 2, "release notes finished");
        finish.queued_at = create.queued_at;
        checkpoint(&storage, &finish).unwrap();
        recover_pending_jobs(
            &storage,
            || true,
            |job| {
                assert_eq!(job.conversation_len, 20);
                std::future::ready(false)
            },
        )
        .await;
        recover_pending_jobs(&storage, || true, |job| {
            let result = if job.conversation_len == 20 {
                r#"{"memories":[{"scope":"workspace","kind":"task","key":"release","content":"prepare release notes","evidence":"prepare release notes"}]}"#
            } else {
                r#"{"memories":[],"completedKeys":[{"scope":"workspace","key":"release","evidence":"release notes finished"}]}"#
            };
            records::apply_extraction_at(&storage, result, &job.source_id, job.queued_at).unwrap();
            std::future::ready(true)
        }).await;
        let records = records::list(&storage, true).unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].status, "completed");
    }

    #[tokio::test]
    async fn failed_source_cannot_be_overtaken_or_starve_eligible_sources() {
        let dir = tempfile::tempdir().unwrap();
        let storage = MemoryStorage::new_flat(dir.path(), dir.path());
        checkpoint(&storage, &job("failed", 1, "old")).unwrap();
        checkpoint(&storage, &job("failed", 2, "new")).unwrap();
        // More than the entire budget. Filtered jobs must not use it.
        for i in 0..97 {
            let path = dir.path().join("pending").join(format!("{i}.json"));
            std::fs::write(path, serde_json::to_vec(&job("busy", i, "later")).unwrap()).unwrap();
        }
        checkpoint(&storage, &job("other", 3, "next")).unwrap();
        let mut seen = vec![];
        recover_pending_jobs_for(
            &storage,
            || true,
            |source| source != "busy",
            RecoveryScope::Idle,
            |job| {
                seen.push(job.history[0].text_content());
                async move { job.source_id != "failed" }
            },
        )
        .await;
        assert_eq!(seen, ["old", "next"]);
    }

    #[tokio::test]
    async fn only_actual_attempts_count_toward_the_idle_limit() {
        let dir = tempfile::tempdir().unwrap();
        let storage = MemoryStorage::new_flat(dir.path(), dir.path());
        let pending = dir.path().join("pending");
        std::fs::create_dir_all(&pending).unwrap();
        for (source, at, count) in [("a", 1, 32), ("b", 2, 32), ("c", 3, 32), ("ok", 4, 94)] {
            for n in 1..=count {
                let mut item = job(source, n, "turn");
                item.queued_at = at;
                let path = pending.join(format!("{source}-{n}.json"));
                std::fs::write(path, serde_json::to_vec(&item).unwrap()).unwrap();
            }
        }
        let mut seen = vec![];
        recover_pending_jobs(
            &storage,
            || true,
            |job| {
                seen.push((job.source_id.clone(), job.conversation_len));
                async move { job.source_id == "ok" }
            },
        )
        .await;
        assert_eq!(seen.len(), 96);
        assert_eq!(
            seen[..3],
            [("a".into(), 1), ("b".into(), 1), ("c".into(), 1)]
        );
        assert_eq!(seen.last().unwrap(), &("ok".into(), 93));
        assert!(pending.join("ok-94.json").exists());
    }

    #[tokio::test]
    async fn startup_retry_excludes_turns_queued_after_the_original_cutoff() {
        let dir = tempfile::tempdir().unwrap();
        let storage = MemoryStorage::new_flat(dir.path(), dir.path());
        let mut target = job("s", 1, "before");
        target.trigger = Some("pre_compaction".into());
        checkpoint(&storage, &target).unwrap();
        for n in 1..=96 {
            let mut older = job("s", n, "old");
            older.queued_at = 2;
            let path = dir.path().join("pending").join(format!("{n}.json"));
            std::fs::write(path, serde_json::to_vec(&older).unwrap()).unwrap();
        }
        let cutoff = Uuid::now_v7();
        checkpoint(&storage, &job("s", 2, "after")).unwrap();
        let mut seen = vec![];
        recover_pending_jobs_for(
            &storage,
            || true,
            |_| true,
            RecoveryScope::Startup(cutoff),
            |job| {
                seen.push(job.history[0].text_content());
                async { true }
            },
        )
        .await;
        assert_eq!(seen.len(), 97);
        assert_eq!(seen.last().unwrap(), "before");
        assert_eq!(
            std::fs::read_dir(dir.path().join("pending"))
                .unwrap()
                .count(),
            1
        );
    }

    #[tokio::test]
    async fn targeted_flush_stops_at_checkpoint_even_beyond_three_batches() {
        let dir = tempfile::tempdir().unwrap();
        let storage = MemoryStorage::new_flat(dir.path(), dir.path());
        checkpoint(&storage, &job("other", 0, "unrelated")).unwrap();
        std::fs::write(
            dir.path().join("pending/bad.json"),
            r#"{"source_id":"s","history":false}"#,
        )
        .unwrap();
        for n in 1..=96 {
            let path = dir.path().join("pending").join(format!("{n}.json"));
            std::fs::write(path, serde_json::to_vec(&job("s", n, "before")).unwrap()).unwrap();
        }
        let mut target = job("s", 97, "compact");
        target.trigger = Some("pre_compaction".into());
        checkpoint(&storage, &target).unwrap();
        checkpoint(&storage, &job("s", 1, "after")).unwrap();
        let id = target.identity().unwrap();
        let mut seen = vec![];
        for _ in 0..2 {
            recover_pending_jobs_for(
                &storage,
                || true,
                |_| true,
                RecoveryScope::Through(&id),
                |job| {
                    seen.push(job.conversation_len);
                    async { true }
                },
            )
            .await;
        }
        assert_eq!(seen, (1..=97).collect::<Vec<_>>());
        assert_eq!(
            std::fs::read_dir(dir.path().join("pending"))
                .unwrap()
                .flatten()
                .filter(|entry| entry.path().is_file())
                .count(),
            2
        );
    }

    #[tokio::test]
    async fn completion_accepts_only_an_in_flight_trigger_promotion() {
        let dir = tempfile::tempdir().unwrap();
        let storage = MemoryStorage::new_flat(dir.path(), dir.path());
        let pending = dir.path().join("pending");
        let mut first = job("s", 1, "first");
        checkpoint(&storage, &first).unwrap();
        first.trigger = Some("pre_compact_on_error".into());
        let mut runs = 0;
        recover_pending_jobs(
            &storage,
            || true,
            |_| {
                runs += 1;
                checkpoint(&storage, &first).unwrap();
                async { true }
            },
        )
        .await;
        assert_eq!(runs, 1);
        assert_eq!(std::fs::read_dir(&pending).unwrap().count(), 0);

        let next = job("s", 2, "next");
        checkpoint(&storage, &next).unwrap();
        let path = pending.join(format!("{}.json", next.identity().unwrap()));
        let replacement = serde_json::to_vec(&job("s", 2, "newer")).unwrap();
        recover_pending_jobs(
            &storage,
            || true,
            |_| {
                std::fs::write(&path, &replacement).unwrap();
                async { true }
            },
        )
        .await;
        assert_eq!(std::fs::read(&path).unwrap(), replacement);
    }

    #[tokio::test]
    async fn corrupt_and_failed_jobs_do_not_starve_valid_or_newer_checkpoints() {
        let dir = tempfile::tempdir().unwrap();
        let storage = echo_agent_memory::MemoryStorage::new_flat(dir.path(), dir.path());
        let pending = dir.path().join("pending");
        std::fs::create_dir_all(&pending).unwrap();
        for n in 0..40 {
            let bytes = if n % 2 == 0 {
                r#"{"source_id":"success","history":false}"#
            } else {
                "invalid"
            };
            std::fs::write(pending.join(format!("corrupt-{n}.json")), bytes).unwrap();
        }
        for source in ["failed", "success", "updated"] {
            std::fs::write(
                pending.join(format!("{source}.json")),
                serde_json::to_vec(&PendingMemory {
                    source_id: source.into(),
                    history: vec![],
                    conversation_len: 0,
                    queued_at: 1,
                    trigger: None,
                })
                .unwrap(),
            )
            .unwrap();
        }
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        recover_pending_jobs(
            &storage,
            || true,
            |job| {
                seen.lock().unwrap().push(job.source_id.clone());
                if job.source_id == "updated" {
                    std::fs::write(pending.join("updated.json"), b"new checkpoint").unwrap();
                }
                async move { job.source_id != "failed" }
            },
        )
        .await;
        let seen = seen.lock().unwrap();
        assert_eq!(seen.iter().filter(|s| *s == "failed").count(), 1);
        assert!(seen.contains(&"success".to_string()));
        assert!(!pending.join("success.json").exists());
        assert!(pending.join("failed.json").exists());
        assert_eq!(
            std::fs::read_dir(pending.join("quarantine"))
                .unwrap()
                .count(),
            41
        );
        assert!(!pending.join("updated.json").exists());
        assert!(
            std::fs::read_dir(pending.join("quarantine"))
                .unwrap()
                .flatten()
                .any(|entry| std::fs::read(entry.path()).unwrap() == b"new checkpoint")
        );
    }
}
