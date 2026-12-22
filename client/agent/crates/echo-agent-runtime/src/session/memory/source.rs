//! A live session owns its extraction queue. Other sessions can take over
//! after exit or a crash, without relying on a timestamp or PID.
use std::{collections::VecDeque, fs, io, path::PathBuf};

pub(crate) struct SourceLease {
    pub(super) path: PathBuf,
    // Keep the lock inode stable. Receipts are atomically replaced separately.
    _lock: fs::File,
}

impl SourceLease {
    pub(super) fn try_acquire(path: PathBuf) -> io::Result<Option<Self>> {
        let dir = path
            .parent()
            .ok_or_else(|| io::Error::other("invalid lease path"))?;
        fs::create_dir_all(dir)?;
        if !fs::symlink_metadata(dir)?.is_dir()
            || fs::symlink_metadata(&path).is_ok_and(|m| !m.is_file())
        {
            return Err(io::Error::other("invalid memory source lease"));
        }
        let file = fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(&path)?;
        match fs2::FileExt::try_lock_exclusive(&file) {
            Ok(()) => Ok(Some(Self { path, _lock: file })),
            Err(error) if error.raw_os_error() == fs2::lock_contended_error().raw_os_error() => {
                Ok(None)
            }
            Err(error) => Err(error),
        }
    }

    // Separate live-owner and worker locks: if a session reopens during
    // orphan recovery it can immediately reserve all remaining work.
    pub(crate) fn try_worker(&self) -> io::Result<Option<Self>> {
        Self::try_acquire(self.path.with_extension("worker"))
    }

    // Share the previous 32 exact identities across owners. No transcript
    // content or raw source identifier is written to this directory.
    fn receipts(&self) -> io::Result<VecDeque<String>> {
        let path = self.path.with_extension("json");
        match fs::symlink_metadata(&path) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(VecDeque::new()),
            Err(e) => Err(e),
            Ok(m) if m.is_file() && m.len() <= 4096 => {
                serde_json::from_slice(&fs::read(path)?).map_err(io::Error::other)
            }
            Ok(_) => Err(io::Error::other("invalid memory extraction receipts")),
        }
    }

    pub(crate) fn completed(&self, identity: &str) -> bool {
        self.receipts()
            .is_ok_and(|ids| ids.iter().any(|id| id == identity))
    }

    pub(crate) fn mark_completed(&self, identity: String) -> io::Result<()> {
        let mut ids = self.receipts().unwrap_or_default();
        ids.push_front(identity);
        ids.truncate(32);
        echo_agent_memory::records::write_json(&self.path.with_extension("json"), &ids)
    }
}
