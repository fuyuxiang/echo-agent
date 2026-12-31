//! Only directories created by this process family carry the lock marker.
//! Keep the lease until the last consumer drops, including on cancellation.
use std::{fs::File, io, path::Path};
use tempfile::TempDir;

const PREFIX: &str = "echo-doc-render-";
const LEASE: &str = ".echopilot-document.lock";

pub(crate) struct Scratch {
    _lease: File,
    directory: TempDir,
}

impl Scratch {
    pub(crate) fn new() -> io::Result<Self> {
        Self::create_in(&std::env::temp_dir())
    }
    fn create_in(root: &Path) -> io::Result<Self> {
        let mut builder = tempfile::Builder::new();
        builder.prefix(PREFIX);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            builder.permissions(std::fs::Permissions::from_mode(0o700));
        }
        let directory = builder.tempdir_in(root)?;
        let file = File::create_new(directory.path().join(LEASE))?;
        file.try_lock()?;
        Ok(Self {
            _lease: file,
            directory,
        })
    }
    pub(crate) fn path(&self) -> &Path {
        self.directory.path()
    }
}

pub(crate) fn recover() {
    recover_in(&std::env::temp_dir())
}

fn recover_in(root: &Path) {
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        if !entry.file_name().to_string_lossy().starts_with(PREFIX)
            || !entry.file_type().is_ok_and(|kind| kind.is_dir())
        {
            continue;
        }
        let path = entry.path();
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let Ok(meta) = entry.metadata() else { continue };
            if meta.mode() & 0o777 != 0o700 || meta.uid() != unsafe { libc::geteuid() } {
                continue;
            }
        }
        let marker = path.join(LEASE);
        if !std::fs::symlink_metadata(&marker).is_ok_and(|m| m.is_file() && m.len() == 0) {
            continue;
        }
        let Ok(lease) = File::options().write(true).open(marker) else {
            continue;
        };
        if lease.try_lock().is_ok() {
            let _ = std::fs::remove_dir_all(path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn recovery_removes_only_abandoned_document_snapshots() {
        let root = tempfile::tempdir().unwrap();
        let live = Scratch::create_in(root.path()).unwrap();
        let current = live.path().to_path_buf();
        let old = Scratch::create_in(root.path()).unwrap();
        let abandoned = old.directory.keep();
        drop(old._lease);
        let unrelated = root.path().join(format!("{PREFIX}other"));
        std::fs::create_dir(&unrelated).unwrap();
        std::fs::write(abandoned.join("input.pdf"), b"stale").unwrap();
        recover_in(root.path());
        assert!(!abandoned.exists());
        assert!(current.exists() && unrelated.exists());
        drop(live);
        assert!(!current.exists());
    }
}
