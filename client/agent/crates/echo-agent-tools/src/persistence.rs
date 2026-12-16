//! Background persistence for tool state.
//!
//! [`ResourcesPersistence`] persists `Resources` state (the new architecture).
//! Old `ToolStatePersistence` and `PersistenceLayer` have been deleted.

use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock, Weak};
use std::time::Duration;

use tokio::io::AsyncWriteExt;

use crate::types::resources::Resources;

// Resource writers may briefly overlap during a session rebuild. The new
// writer inherits even a debounced snapshot. No stale writer may publish over
// that snapshot. This is a process-local fence, not a distributed lease.
type WeakWriter = tokio::sync::mpsc::WeakUnboundedSender<ResourcesPersistenceCommand>;

#[derive(Default)]
struct WriterState {
    owner: uuid::Uuid,
    latest: Option<serde_json::Value>,
    writer: Option<WeakWriter>,
}

#[derive(Default)]
struct WriterSlot {
    current: parking_lot::Mutex<WriterState>,
    publish: tokio::sync::Mutex<()>,
}

#[derive(Clone)]
struct WriterLease {
    slot: Arc<WriterSlot>,
    id: uuid::Uuid,
    previous: Option<(uuid::Uuid, WeakWriter)>,
    submitted: Arc<AtomicBool>,
}

impl WriterLease {
    fn acquire(path: &Path, writer: WeakWriter) -> Self {
        type Writers = std::collections::HashMap<PathBuf, Weak<WriterSlot>>;
        static WRITERS: OnceLock<parking_lot::Mutex<Writers>> = OnceLock::new();
        let key = path
            .parent()
            .and_then(|parent| dunce::canonicalize(parent).ok())
            .and_then(|parent| path.file_name().map(|file| parent.join(file)))
            .unwrap_or_else(|| path.to_owned());
        let mut writers = WRITERS.get_or_init(Default::default).lock();
        writers.retain(|_, slot| slot.strong_count() != 0);
        let slot = writers
            .get(&key)
            .and_then(Weak::upgrade)
            .unwrap_or_default();
        writers.insert(key, Arc::downgrade(&slot));
        let id = uuid::Uuid::new_v4();
        let previous = {
            let mut current = slot.current.lock();
            let previous_id = std::mem::replace(&mut current.owner, id);
            current.writer.replace(writer).map(|tx| (previous_id, tx))
        };
        Self {
            slot,
            id,
            previous,
            submitted: Arc::default(),
        }
    }

    fn stale() -> io::Error {
        io::Error::new(
            io::ErrorKind::BrokenPipe,
            "resource writer superseded by session reload",
        )
    }

    async fn write(
        &self,
        path: &Path,
        snapshot: &serde_json::Value,
        durable: bool,
    ) -> io::Result<()> {
        let _serial = self.slot.publish.lock().await;
        if self.slot.current.lock().owner != self.id {
            return Err(Self::stale());
        }
        if durable {
            ResourcesPersistence::write_json_durable(path, snapshot).await?;
        } else {
            ResourcesPersistence::write_json(path, snapshot).await?;
        }
        let mut current = self.slot.current.lock();
        if current.owner != self.id {
            return Err(Self::stale());
        }
        if current.latest.as_ref() == Some(snapshot) {
            current.latest = None;
        }
        Ok(())
    }
}

/// Background persistence for `Resources` state/params.
///
/// Same pattern as `ToolStatePersistence` — debounced background writes with
/// atomic rename. Takes a `serde_json::Value` from `Resources::serialize()`
/// and writes it to disk. On load, parses the JSON and feeds it to
/// `Resources::load_from()`.
///
/// This replaces the old `ToolStatePersistence` pipeline for the new
/// architecture. During migration both coexist; once all tools are migrated,
/// `ToolStatePersistence` will be deleted.
pub struct ResourcesPersistence {
    /// `None` means this handle reads and writes nothing.
    state_path: Option<PathBuf>,
    writes_blocked: AtomicBool,
    lease: Option<WriterLease>,
    /// Channel to send serialized state to the background writer
    tx: tokio::sync::mpsc::UnboundedSender<ResourcesPersistenceCommand>,
}

impl Drop for ResourcesPersistence {
    fn drop(&mut self) {
        // A failed harness build can drop its candidate after registration
        // but before it ever submits state. Hand the pending snapshot back to
        // the still-resident writer, never to a superseded or closed actor.
        let Some(lease) = &self.lease else { return };
        let Some((id, previous)) = &lease.previous else {
            return;
        };
        let Some(sender) = previous.upgrade() else {
            return;
        };
        let mut current = lease.slot.current.lock();
        if current.owner != lease.id || lease.submitted.load(Ordering::Acquire) {
            return;
        }
        current.owner = *id;
        current.writer = Some(previous.clone());
        if let Some(snapshot) = current.latest.clone() {
            let _ = sender.send(ResourcesPersistenceCommand::Save(snapshot));
        }
    }
}

#[cfg(test)]
pub(crate) type ControlledSave = (
    serde_json::Value,
    tokio::sync::oneshot::Sender<io::Result<()>>,
);

enum ResourcesPersistenceCommand {
    /// Write this serialized Resources value to disk
    Save(serde_json::Value),
    SaveAndFlush {
        snapshot: serde_json::Value,
        respond_to: tokio::sync::oneshot::Sender<io::Result<()>>,
    },
    /// Flush pending writes and notify when done
    Flush(tokio::sync::oneshot::Sender<io::Result<()>>),
}

impl ResourcesPersistence {
    /// A handle that reads and writes nothing.
    /// For tests, and for sessions with no state directory, which keep their resources in memory for the life of the session.
    pub fn noop() -> Self {
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        Self {
            state_path: None,
            writes_blocked: AtomicBool::new(false),
            lease: None,
            tx,
        }
    }

    #[cfg(test)]
    pub(crate) fn controlled() -> (Self, tokio::sync::mpsc::UnboundedReceiver<ControlledSave>) {
        let (tx, mut commands) =
            tokio::sync::mpsc::unbounded_channel::<ResourcesPersistenceCommand>();
        let (observed_tx, observed_rx) = tokio::sync::mpsc::unbounded_channel();
        tokio::spawn(async move {
            while let Some(command) = commands.recv().await {
                match command {
                    ResourcesPersistenceCommand::Save(_) => {}
                    ResourcesPersistenceCommand::SaveAndFlush {
                        snapshot,
                        respond_to,
                    } => {
                        let _ = observed_tx.send((snapshot, respond_to));
                    }
                    ResourcesPersistenceCommand::Flush(done) => {
                        let _ = done.send(Ok(()));
                    }
                }
            }
        });
        (
            Self {
                state_path: Some(PathBuf::from("/dev/null")),
                writes_blocked: AtomicBool::new(false),
                lease: None,
                tx,
            },
            observed_rx,
        )
    }

    /// Create a new persistence handle and spawn the background writer task.
    pub fn new(state_path: PathBuf) -> Self {
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let writer_path = state_path.clone();
        let lease = WriterLease::acquire(&state_path, tx.downgrade());
        let writer = lease.clone();
        if let Some(snapshot) = lease.slot.current.lock().latest.clone() {
            let _ = tx.send(ResourcesPersistenceCommand::Save(snapshot));
        }
        tokio::spawn(async move {
            Self::writer_loop(rx, writer_path, writer).await;
        });

        Self {
            state_path: Some(state_path),
            lease: Some(lease),
            writes_blocked: AtomicBool::new(false),
            tx,
        }
    }

    /// Load existing Resources state from disk, if the file exists.
    ///
    /// Reads the JSON, parses it into the nested `HashMap<String, HashMap<String, Value>>`
    /// shape that `Resources::load_from()` expects, and applies it to the given resources.
    ///
    /// Returns `true` if state was loaded, `false` if there is no path, no file, or a parse error.
    pub fn load(&self, resources: &mut Resources) -> bool {
        let Some(state_path) = self.state_path.as_ref() else {
            return false;
        };

        if let Some(lease) = &self.lease {
            let current = lease.slot.current.lock();
            if current.owner != lease.id {
                return false;
            }
            if let Some(snapshot) = current.latest.clone() {
                drop(current);
                return Self::value_to_nested_map(snapshot)
                    .is_some_and(|data| resources.load_from(data));
            }
        }
        let bytes = match std::fs::read(state_path) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == io::ErrorKind::NotFound || state_path.is_dir() => return false,
            Err(error) => {
                tracing::warn!(
                    ?state_path,
                    ?error,
                    "Cannot read resource snapshot, disabling writes"
                );
                self.writes_blocked.store(true, Ordering::Release);
                return false;
            }
        };
        if serde_json::from_slice(&bytes)
            .ok()
            .and_then(Self::value_to_nested_map)
            .is_some_and(|data| resources.load_from(data))
        {
            return true;
        }
        // Preserve the exact input before any default values are published.
        let backup = state_path.with_extension(format!("invalid-{}", uuid::Uuid::new_v4()));
        let saved = std::fs::File::create_new(&backup).and_then(|mut file| {
            std::io::Write::write_all(&mut file, &bytes)?;
            file.sync_all()
        });
        if let Err(error) = saved {
            self.writes_blocked.store(true, Ordering::Release);
            tracing::warn!(
                ?state_path,
                ?error,
                "Invalid resource snapshot, disabling writes"
            );
        } else {
            tracing::warn!(?backup, "Preserved invalid resource snapshot");
        }
        false
    }

    fn capture_pending(&self, snapshot: &serde_json::Value) -> io::Result<()> {
        if let Some(lease) = &self.lease {
            let mut current = lease.slot.current.lock();
            if current.owner != lease.id {
                return Err(WriterLease::stale());
            }
            lease.submitted.store(true, Ordering::Release);
            current.latest = Some(snapshot.clone());
        }
        Ok(())
    }

    fn check_writable(&self) -> io::Result<()> {
        if self
            .lease
            .as_ref()
            .is_some_and(|lease| lease.slot.current.lock().owner != lease.id)
        {
            return Err(WriterLease::stale());
        }
        if self.writes_blocked.load(Ordering::Acquire) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "resource snapshot not recovered",
            ));
        }
        Ok(())
    }

    /// Save the current Resources state (non-blocking).
    /// Sends a serialized snapshot to the background writer.
    pub fn save(&self, resources: &Resources) {
        if self.state_path.is_none() || self.check_writable().is_err() {
            return;
        }
        let snapshot = resources.serialize();
        if self.capture_pending(&snapshot).is_err() {
            return;
        }
        let _ = self.tx.send(ResourcesPersistenceCommand::Save(snapshot));
    }

    /// Replace pending snapshots, write this snapshot, and acknowledge the result.
    pub fn enqueue_save_and_flush(
        &self,
        snapshot: serde_json::Value,
    ) -> io::Result<tokio::sync::oneshot::Receiver<io::Result<()>>> {
        self.check_writable()?;
        if self.state_path.is_none() {
            let (respond_to, response) = tokio::sync::oneshot::channel();
            let _ = respond_to.send(Ok(()));
            return Ok(response);
        }
        self.capture_pending(&snapshot)?;
        let (respond_to, response) = tokio::sync::oneshot::channel();
        self.tx
            .send(ResourcesPersistenceCommand::SaveAndFlush {
                snapshot,
                respond_to,
            })
            .map_err(|_| {
                io::Error::new(
                    io::ErrorKind::BrokenPipe,
                    "resources persistence writer stopped",
                )
            })?;
        Ok(response)
    }

    /// Await an acknowledgement returned by [`Self::enqueue_save_and_flush`].
    pub async fn await_save_and_flush(
        response: tokio::sync::oneshot::Receiver<io::Result<()>>,
    ) -> io::Result<()> {
        response.await.map_err(|_| {
            io::Error::new(
                io::ErrorKind::BrokenPipe,
                "resources persistence writer dropped acknowledgement",
            )
        })?
    }

    /// Replace pending snapshots, write this snapshot, and await the result.
    pub async fn save_and_flush(&self, snapshot: serde_json::Value) -> io::Result<()> {
        Self::await_save_and_flush(self.enqueue_save_and_flush(snapshot)?).await
    }

    /// `None` when this handle writes nothing.
    pub fn state_path(&self) -> Option<&std::path::Path> {
        self.state_path.as_deref()
    }

    /// Flush pending writes. Call on graceful shutdown.
    pub async fn flush(&self) {
        if let Err(error) = self.flush_checked().await {
            tracing::warn!(?error, path=?self.state_path, "Failed to flush resources state");
        }
    }

    pub async fn flush_checked(&self) -> io::Result<()> {
        self.check_writable()?;
        if self.state_path.is_none() {
            return Ok(());
        }
        let (done_tx, done_rx) = tokio::sync::oneshot::channel();
        self.tx
            .send(ResourcesPersistenceCommand::Flush(done_tx))
            .map_err(|_| {
                io::Error::new(
                    io::ErrorKind::BrokenPipe,
                    "resources persistence writer stopped",
                )
            })?;
        Self::await_save_and_flush(done_rx).await
    }

    /// Convert the `serde_json::Value` (from serialize()) into the nested
    /// HashMap structure that `load_from()` expects.
    fn value_to_nested_map(
        val: serde_json::Value,
    ) -> Option<
        std::collections::HashMap<String, std::collections::HashMap<String, serde_json::Value>>,
    > {
        let top = val.as_object()?;
        let mut result = std::collections::HashMap::new();
        for (cat_key, cat_val) in top {
            let inner_obj = cat_val.as_object()?;
            let mut inner = std::collections::HashMap::new();
            for (k, v) in inner_obj {
                inner.insert(k.clone(), v.clone());
            }
            result.insert(cat_key.clone(), inner);
        }
        Some(result)
    }

    async fn writer_loop(
        mut rx: tokio::sync::mpsc::UnboundedReceiver<ResourcesPersistenceCommand>,
        state_path: PathBuf,
        lease: WriterLease,
    ) {
        // Keep a failed barrier retryable, including its fsync requirement.
        // A later snapshot (including a caller's rollback) supersedes it.
        let mut pending = None;
        let mut debounce = tokio::time::interval(Duration::from_millis(500));
        debounce.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        loop {
            tokio::select! {
                cmd = rx.recv() => {
                    match cmd {
                        Some(ResourcesPersistenceCommand::Save(snapshot)) => {
                            pending = Some((snapshot, false));
                        }
                        Some(ResourcesPersistenceCommand::SaveAndFlush {
                            snapshot,
                            respond_to,
                        }) => {
                            pending = Some((snapshot, true));
                            let result = Self::flush_pending(&state_path, &mut pending, &lease).await;
                            let _ = respond_to.send(result);
                        }
                        Some(ResourcesPersistenceCommand::Flush(done)) => {
                            let result = Self::flush_pending(&state_path, &mut pending, &lease).await;
                            let _ = done.send(result);
                        }
                        None => {
                            if let Err(error) = Self::flush_pending(&state_path, &mut pending, &lease).await {
                                tracing::warn!(
                                    ?error,
                                    ?state_path,
                                    "Failed to flush resources state"
                                );
                            }
                            break;
                        }
                    }
                }
                _ = debounce.tick() => {
                    if let Err(error) = Self::flush_pending(&state_path, &mut pending, &lease).await
                    {
                        tracing::warn!(
                            ?error,
                            ?state_path,
                            "Failed to save resources state"
                        );
                    }
                }
            }
        }
    }

    async fn flush_pending(
        path: &Path,
        pending: &mut Option<(serde_json::Value, bool)>,
        lease: &WriterLease,
    ) -> io::Result<()> {
        if let Some((snapshot, durable)) = pending.as_ref() {
            if lease.slot.current.lock().owner != lease.id {
                *pending = None;
                return Err(WriterLease::stale());
            }
            lease.write(path, snapshot, *durable).await?;
            *pending = None;
        }
        Ok(())
    }

    async fn write_json(path: &Path, value: &serde_json::Value) -> io::Result<()> {
        let (tmp_path, json) = Self::prepare_write(path, value)?;
        let mut file = tokio::fs::File::create_new(&tmp_path).await?;
        let result = async {
            file.write_all(&json).await?;
            file.flush().await?;
            drop(file);
            Self::replace_state_path(path, &tmp_path).await
        }
        .await;
        Self::cleanup_temp_on_error(&tmp_path, result).await
    }

    async fn write_json_durable(path: &Path, value: &serde_json::Value) -> io::Result<()> {
        let (tmp_path, json) = Self::prepare_write(path, value)?;
        let mut file = tokio::fs::File::create_new(&tmp_path).await?;
        let result = async {
            file.write_all(&json).await?;
            file.sync_all().await?;
            drop(file);
            Self::publish_durable(path, &tmp_path).await
        }
        .await;
        Self::cleanup_temp_on_error(&tmp_path, result).await
    }

    async fn cleanup_temp_on_error(tmp_path: &Path, result: io::Result<()>) -> io::Result<()> {
        if result.is_err() {
            let _ = tokio::fs::remove_file(tmp_path).await;
        }
        result
    }

    fn prepare_write(path: &Path, value: &serde_json::Value) -> io::Result<(PathBuf, Vec<u8>)> {
        let json = serde_json::to_vec_pretty(value)
            .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
        let tmp = path.with_extension(format!("json.{}.tmp", uuid::Uuid::new_v4()));
        Ok((tmp, json))
    }

    async fn prepare_destination(path: &Path) -> io::Result<()> {
        match tokio::fs::symlink_metadata(path).await {
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error),
            Ok(meta) if meta.is_file() => Ok(()),
            // Only the legacy empty directory is safe to migrate.
            Ok(meta) if meta.is_dir() => tokio::fs::remove_dir(path).await,
            Ok(_) => Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "unexpected resources state file type",
            )),
        }
    }

    async fn replace_state_path(path: &Path, tmp_path: &Path) -> io::Result<()> {
        Self::prepare_destination(path).await?;
        tokio::fs::rename(tmp_path, path).await
    }

    #[cfg(not(windows))]
    async fn publish_durable(path: &Path, tmp_path: &Path) -> io::Result<()> {
        // A bare filename has an empty parent, so the write would land in the server's own directory, shared by every session.
        let parent = path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "resources state has no parent directory",
                )
            })?;

        Self::replace_state_path(path, tmp_path).await?;
        tokio::fs::File::open(parent).await?.sync_all().await
    }

    #[cfg(windows)]
    async fn publish_durable(path: &Path, tmp_path: &Path) -> io::Result<()> {
        use windows::Win32::Storage::FileSystem::MoveFileExW;
        use windows::core::PCWSTR;
        Self::prepare_destination(path).await?;
        let from = Self::windows_extended_path(tmp_path)?;
        let to = Self::windows_extended_path(path)?;
        unsafe {
            MoveFileExW(
                PCWSTR(from.as_ptr()),
                PCWSTR(to.as_ptr()),
                Self::WINDOWS_MOVE_FLAGS,
            )
        }
        .map_err(io::Error::other)
    }

    #[cfg(windows)]
    const WINDOWS_MOVE_FLAGS: windows::Win32::Storage::FileSystem::MOVE_FILE_FLAGS =
        windows::Win32::Storage::FileSystem::MOVE_FILE_FLAGS(1 | 8);

    #[cfg(windows)]
    fn windows_extended_path(path: &Path) -> io::Result<Vec<u16>> {
        use std::os::windows::ffi::OsStrExt;
        let path = std::path::absolute(path)?;
        let mut wide = path.as_os_str().encode_wide().collect::<Vec<_>>();
        if wide.contains(&0) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "path contains NUL",
            ));
        }
        let unc = wide.starts_with(&[92, 92]);
        let mut result = if unc { r"\\?\UNC\" } else { r"\\?\" }
            .encode_utf16()
            .collect::<Vec<_>>();
        if unc {
            wide.drain(..2);
        }
        result.extend(wide);
        result.push(0);
        Ok(result)
    }
}

// Old `PersistenceLayer` / `PersistenceRunner` deleted.
// ToolState persistence replaced by Resources persistence via `ResourcesPersistence`.

#[cfg(test)]
mod tests {
    use super::*;

    // ResourcesPersistence tests
    // -----------------------------------------------------------------------

    use crate::types::resources::{Resources, State, WebCitationCounter};

    #[tokio::test]
    async fn resources_save_and_load_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let state_path = dir.path().join("resources_state.json");

        let persistence = ResourcesPersistence::new(state_path);

        // Build resources with registered state types
        let mut resources = Resources::new();
        resources.register_state::<WebCitationCounter>();

        // Populate WebCitationCounter
        {
            let counter = resources.get_or_default::<State<WebCitationCounter>>();
            counter.counter = 7;
        }

        // Save and flush
        persistence.save(&resources);
        persistence.flush().await;

        // Load into fresh resources (with same registrations)
        let mut restored = Resources::new();
        restored.register_state::<WebCitationCounter>();
        assert!(persistence.load(&mut restored));

        // Verify WebCitationCounter roundtripped
        let counter = restored.get::<State<WebCitationCounter>>().unwrap();
        assert_eq!(counter.counter, 7);
    }

    #[tokio::test]
    async fn resources_load_returns_false_when_no_file() {
        let dir = tempfile::tempdir().unwrap();
        let state_path = dir.path().join("nonexistent.json");

        let persistence = ResourcesPersistence::new(state_path);
        let mut resources = Resources::new();
        assert!(!persistence.load(&mut resources));
    }

    #[tokio::test]
    async fn malformed_registered_resource_is_preserved_before_next_save() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.json");
        let original = r#"{"state":{"echo_agent_build.WebCitation":{"counter":"oops"}}}"#;
        std::fs::write(&path, original).unwrap();
        let persistence = ResourcesPersistence::new(path.clone());
        let mut resources = Resources::new();
        resources.register_state::<WebCitationCounter>();
        assert!(!persistence.load(&mut resources));
        persistence.save(&resources);
        persistence.flush_checked().await.unwrap();
        assert!(dir.path().read_dir().unwrap().flatten().any(|e|
            e.path()!=path && std::fs::read_to_string(e.path()).unwrap()==original));
    }

    #[tokio::test]
    async fn failed_flush_reports_error_and_retries_latest_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("missing/state.json");
        let persistence = ResourcesPersistence::new(path.clone());
        let mut resources = Resources::new();
        resources.register_state::<WebCitationCounter>();
        for counter in [1, 2] {
            resources
                .get_or_default::<State<WebCitationCounter>>()
                .counter = counter;
            persistence.save(&resources);
            assert!(persistence.flush_checked().await.is_err());
        }
        std::fs::create_dir(path.parent().unwrap()).unwrap();
        persistence.flush_checked().await.unwrap();
        let value: serde_json::Value =
            serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        assert_eq!(value["state"]["echo_agent_build.WebCitation"]["counter"], 2);
    }

    #[tokio::test]
    async fn resources_load_returns_false_on_corrupt_json() {
        let dir = tempfile::tempdir().unwrap();
        let state_path = dir.path().join("resources_state.json");
        std::fs::write(&state_path, "{ this is not valid json }").unwrap();

        let persistence = ResourcesPersistence::new(state_path);
        let mut resources = Resources::new();
        assert!(!persistence.load(&mut resources));
    }

    /// Atomic-rename guarantee: a concurrent reader hammering the path while
    /// the writer streams 200 snapshots must never observe torn JSON.
    #[tokio::test]
    async fn writer_atomic_rename_never_exposes_partial_json() {
        use std::sync::atomic::{AtomicBool, Ordering};

        let dir = tempfile::tempdir().unwrap();
        let state_path = dir.path().join("resources_state.json");
        let persistence = ResourcesPersistence::new(state_path.clone());

        let mut resources = Resources::new();
        resources.register_state::<WebCitationCounter>();

        let done = std::sync::Arc::new(AtomicBool::new(false));
        let reader_done = done.clone();
        let reader_path = state_path.clone();
        let reader = tokio::spawn(async move {
            while !reader_done.load(Ordering::Relaxed) {
                if let Ok(s) = tokio::fs::read_to_string(&reader_path).await {
                    assert!(
                        serde_json::from_str::<serde_json::Value>(&s).is_ok(),
                        "reader observed a torn/partial write (atomic-rename violated): {s:?}"
                    );
                }
                tokio::task::yield_now().await;
            }
        });

        for i in 0..200u64 {
            {
                let counter = resources.get_or_default::<State<WebCitationCounter>>();
                counter.counter = i as u32;
            }
            persistence.save(&resources);
            persistence.flush().await;
        }

        done.store(true, Ordering::Relaxed);
        reader.await.unwrap();

        // Final state is intact and reflects the last write.
        let content = std::fs::read_to_string(&state_path).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&content).unwrap();
        assert!(parsed["state"]["echo_agent_build.WebCitation"].is_object());
    }

    #[tokio::test]
    async fn resources_flush_writes_pending() {
        let dir = tempfile::tempdir().unwrap();
        let state_path = dir.path().join("resources_state.json");

        let persistence = ResourcesPersistence::new(state_path.clone());

        let mut resources = Resources::new();
        resources.register_state::<WebCitationCounter>();
        {
            let counter = resources.get_or_default::<State<WebCitationCounter>>();
            counter.counter = 42;
        }

        persistence.save(&resources);
        persistence.flush().await;

        // File should exist with correct structure
        assert!(state_path.exists());
        let content = std::fs::read_to_string(&state_path).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&content).unwrap();
        // Should have "state" category with "echo_agent_build.WebCitation" key
        assert!(parsed["state"]["echo_agent_build.WebCitation"].is_object());
    }

    #[tokio::test]
    async fn failed_rebuild_returns_unpublished_lease_to_resident_writer() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.json");
        let first = ResourcesPersistence::new(path.clone());
        let mut resources = Resources::new();
        resources.register_state::<WebCitationCounter>();
        resources
            .get_or_default::<State<WebCitationCounter>>()
            .counter = 8;
        first.save(&resources);
        let candidate = ResourcesPersistence::new(path.clone());
        assert!(candidate.load(&mut resources));
        drop(candidate);
        first.flush_checked().await.unwrap();
        let saved: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(saved["state"]["echo_agent_build.WebCitation"]["counter"], 8);
        resources
            .get_or_default::<State<WebCitationCounter>>()
            .counter = 9;
        first.save_and_flush(resources.serialize()).await.unwrap();
        let second = ResourcesPersistence::new(path.clone());
        second.save_and_flush(resources.serialize()).await.unwrap();
        drop(second);
        assert!(first.save_and_flush(resources.serialize()).await.is_err());
    }

    #[tokio::test]
    async fn replacement_writer_inherits_pending_snapshot_and_fences_old_saves() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.json");
        let first = ResourcesPersistence::new(path.clone());
        let mut resources = Resources::new();
        resources.register_state::<WebCitationCounter>();
        resources
            .get_or_default::<State<WebCitationCounter>>()
            .counter = 8;
        first.save(&resources);
        let second = ResourcesPersistence::new(path.clone());
        let mut restored = Resources::new();
        restored.register_state::<WebCitationCounter>();
        assert!(second.load(&mut restored));
        assert_eq!(
            restored.get::<State<WebCitationCounter>>().unwrap().counter,
            8
        );
        restored
            .get_or_default::<State<WebCitationCounter>>()
            .counter = 9;
        second.save_and_flush(restored.serialize()).await.unwrap();
        assert!(first.save_and_flush(resources.serialize()).await.is_err());
        drop(first);
        assert!(second.load(&mut restored));
        assert_eq!(
            restored.get::<State<WebCitationCounter>>().unwrap().counter,
            9
        );
    }

    #[tokio::test]
    async fn save_and_flush_supersedes_older_pending_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let state_path = dir.path().join("resources_state.json");
        let persistence = ResourcesPersistence::new(state_path.clone());
        persistence.flush().await;

        let mut resources = Resources::new();
        resources.register_state::<WebCitationCounter>();
        resources
            .get_or_default::<State<WebCitationCounter>>()
            .counter = 1;
        persistence.save(&resources);

        resources
            .get_or_default::<State<WebCitationCounter>>()
            .counter = 2;
        persistence
            .save_and_flush(resources.serialize())
            .await
            .unwrap();
        persistence.flush().await;

        let content = std::fs::read_to_string(state_path).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&content).unwrap();
        assert_eq!(
            parsed["state"]["echo_agent_build.WebCitation"]["counter"],
            2
        );
    }

    #[tokio::test]
    async fn failed_barrier_is_retried_by_flush_without_resubmitting_the_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let parent = dir.path().join("offline");
        let path = parent.join("state.json");
        let writer = ResourcesPersistence::new(path.clone());
        let snapshot = serde_json::json!({"state":{"test":{"value":42}}});
        assert!(writer.save_and_flush(snapshot.clone()).await.is_err());
        assert!(writer.flush_checked().await.is_err());
        std::fs::create_dir(parent).unwrap();
        writer.flush_checked().await.unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&std::fs::read(path).unwrap()).unwrap(),
            snapshot
        );
    }

    #[tokio::test]
    async fn save_and_flush_error_can_be_retried() {
        let dir = tempfile::tempdir().unwrap();
        let parent = dir.path().join("missing");
        let state_path = parent.join("resources_state.json");
        let persistence = ResourcesPersistence::new(state_path.clone());

        let mut resources = Resources::new();
        resources.register_state::<WebCitationCounter>();
        resources
            .get_or_default::<State<WebCitationCounter>>()
            .counter = 7;
        let snapshot = resources.serialize();

        assert!(persistence.save_and_flush(snapshot.clone()).await.is_err());

        std::fs::create_dir(parent).unwrap();
        persistence.save_and_flush(snapshot).await.unwrap();

        let content = std::fs::read_to_string(state_path).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&content).unwrap();
        assert_eq!(
            parsed["state"]["echo_agent_build.WebCitation"]["counter"],
            7
        );
    }

    #[tokio::test]
    async fn enqueued_acknowledged_save_precedes_a_newer_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let state_path = dir.path().join("resources_state.json");
        let persistence = ResourcesPersistence::new(state_path.clone());
        persistence.flush().await;

        let mut resources = Resources::new();
        resources.register_state::<WebCitationCounter>();
        resources
            .get_or_default::<State<WebCitationCounter>>()
            .counter = 1;
        let acknowledgement = persistence
            .enqueue_save_and_flush(resources.serialize())
            .unwrap();

        resources
            .get_or_default::<State<WebCitationCounter>>()
            .counter = 2;
        persistence.save(&resources);

        ResourcesPersistence::await_save_and_flush(acknowledgement)
            .await
            .unwrap();
        persistence.flush().await;

        let content = std::fs::read_to_string(state_path).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&content).unwrap();
        assert_eq!(
            parsed["state"]["echo_agent_build.WebCitation"]["counter"],
            2
        );
    }

    #[tokio::test]
    async fn resources_preserve_nonempty_directories_and_clean_failed_writes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.json");
        std::fs::create_dir(&path).unwrap();
        let user = path.join("keep");
        std::fs::write(&user, b"user data").unwrap();
        let value = serde_json::json!({});
        assert!(
            ResourcesPersistence::write_json(&path, &value)
                .await
                .is_err()
        );
        assert!(
            ResourcesPersistence::write_json_durable(&path, &value)
                .await
                .is_err()
        );
        assert_eq!(std::fs::read(&user).unwrap(), b"user data");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
        std::fs::remove_file(user).unwrap();
        ResourcesPersistence::write_json(&path, &value)
            .await
            .unwrap();
        assert!(path.is_file());
    }

    #[tokio::test]
    async fn post_create_failure_cleans_temp_and_allows_retry() {
        let dir = tempfile::tempdir().unwrap();
        let tmp_path = dir.path().join("resources_state.json.tmp");
        std::fs::write(&tmp_path, "partial").unwrap();
        let error = io::Error::other("publish failed");
        let returned = ResourcesPersistence::cleanup_temp_on_error(&tmp_path, Err(error))
            .await
            .unwrap_err();
        assert_eq!(returned.to_string(), "publish failed");
        assert!(!tmp_path.exists());
        std::fs::write(&tmp_path, "retry").unwrap();
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn windows_publish_supports_long_paths_and_legacy_directory() {
        use windows::Win32::Storage::FileSystem::{
            MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
        };
        assert_eq!(
            ResourcesPersistence::WINDOWS_MOVE_FLAGS.0,
            MOVEFILE_REPLACE_EXISTING.0 | MOVEFILE_WRITE_THROUGH.0
        );
        let long = PathBuf::from(format!(r"C:\{}", "long\\".repeat(60)));
        let wide = ResourcesPersistence::windows_extended_path(&long).unwrap();
        assert!(wide.len() > 260 && String::from_utf16_lossy(&wide).starts_with(r"\\?\"));
        let unc =
            ResourcesPersistence::windows_extended_path(Path::new(r"\\server\share\state.json"))
                .unwrap();
        assert!(String::from_utf16_lossy(&unc).starts_with(r"\\?\UNC\"));
        assert!(ResourcesPersistence::windows_extended_path(Path::new("bad\0path")).is_err());

        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("state.json");
        std::fs::create_dir(&target).unwrap();
        let temp = dir.path().join("state.json.tmp");
        std::fs::write(&temp, "new").unwrap();
        ResourcesPersistence::publish_durable(&target, &temp)
            .await
            .unwrap();
        assert_eq!(std::fs::read_to_string(target).unwrap(), "new");
    }

    /// A bare filename would land in the server's own directory, shared by every session.
    #[cfg(not(windows))]
    #[tokio::test]
    async fn durable_write_refuses_a_path_with_no_directory() {
        let error = ResourcesPersistence::publish_durable(
            Path::new("resources_state.json"),
            Path::new("resources_state.json.tmp"),
        )
        .await
        .expect_err("a bare filename must not publish");

        assert_eq!(error.kind(), io::ErrorKind::InvalidInput);
    }

    #[tokio::test]
    async fn noop_persistence_neither_reads_nor_writes() {
        let noop = ResourcesPersistence::noop();

        noop.save_and_flush(serde_json::json!({"state": {}}))
            .await
            .unwrap();

        assert!(noop.state_path().is_none());
        assert!(!noop.load(&mut Resources::new()));
    }
}
