use std::cell::RefCell;
use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use echo_agent_tools::implementations::read_file::ToolResultSnapshot;
use sha2::{Digest, Sha256};

/// Cache entries created by this actor. Only live tool results qualify for an
/// approval exemption.
#[derive(Default)]
pub(in crate::session) struct ToolResultFiles(RefCell<RecordedResults>);

#[derive(Default)]
struct RecordedResults {
    files: HashMap<PathBuf, RecordedResult>,
    requested_paths: HashMap<PathBuf, PathBuf>,
}

pub(super) struct VerifiedToolResult {
    pub snapshot: ToolResultSnapshot,
    pub executed_here: bool,
}

#[derive(Clone)]
struct RecordedResult {
    executed_by: Option<String>,
    path: PathBuf,
    len: u64,
    digest: blake3::Hash,
}

impl ToolResultFiles {
    pub(super) async fn save(
        &self,
        session_folder: &Path,
        call_id: &str,
        contents: Arc<str>,
        executed_by: Option<&str>,
    ) -> io::Result<PathBuf> {
        self.store(session_folder, call_id, contents, executed_by, true)
            .await?
            .ok_or_else(|| io::Error::other("tool result was not saved"))
    }

    /// Soft trimming can restore a cache even when the request then fits. Leave
    /// results that were never cached to normal budget handling.
    pub(super) async fn restore_existing(
        &self,
        session_folder: &Path,
        call_id: &str,
        contents: Arc<str>,
    ) -> io::Result<Option<PathBuf>> {
        self.store(session_folder, call_id, contents, None, false)
            .await
    }

    async fn store(
        &self,
        session_folder: &Path,
        call_id: &str,
        contents: Arc<str>,
        executed_by: Option<&str>,
        create: bool,
    ) -> io::Result<Option<PathBuf>> {
        let session_folder = session_folder.to_owned();
        let call_id = call_id.to_owned();
        let executed_by = executed_by.map(str::to_owned);
        let stored = tokio::task::spawn_blocking(move || {
            if create {
                std::fs::create_dir_all(&session_folder)?;
            } else if !session_folder.join("tool-results").try_exists()? {
                return Ok(None);
            }
            let mut hash = result_hasher(&call_id);
            hash.update(contents.as_bytes());
            let name = format!("{:x}.txt", hash.finalize());
            let directory = session_folder.canonicalize()?.join("tool-results");
            if create {
                std::fs::create_dir_all(&directory)?;
            }
            if directory.canonicalize()? != directory {
                return Err(io::Error::other(
                    "tool result directory points outside the session",
                ));
            }
            let requested_path = session_folder.join("tool-results").join(&name);
            if !create && !requested_path.try_exists()? {
                return Ok(None);
            }
            let record = RecordedResult {
                executed_by,
                path: directory.join(name),
                len: contents.len() as u64,
                digest: blake3::hash(contents.as_bytes()),
            };
            record.save_original(&requested_path, contents.as_bytes(), &directory)?;
            Ok::<_, io::Error>(Some((requested_path, record)))
        })
        .await
        .map_err(io::Error::other)??;
        let Some((requested_path, record)) = stored else {
            return Ok(None);
        };
        let mut records = self.0.borrow_mut();
        records
            .requested_paths
            .insert(requested_path.clone(), record.path.clone());
        if record.executed_by.is_some() {
            records.files.insert(record.path.clone(), record);
        } else {
            records.files.entry(record.path.clone()).or_insert(record);
        }
        Ok(Some(requested_path))
    }

    pub(super) async fn snapshot(
        &self,
        session: &str,
        path: &Path,
    ) -> io::Result<Option<VerifiedToolResult>> {
        let exact = {
            let records = self.0.borrow();
            if records.files.is_empty() {
                return Ok(None);
            }
            records
                .requested_paths
                .get(path)
                .and_then(|key| records.files.get(key))
                .cloned()
        };
        let exact_request = exact.is_some();
        let record = if let Some(record) = exact {
            record
        } else {
            let requested = path.to_owned();
            // Resolve the parent independently so a missing or replaced cache
            // entry still matches its recorded location through parent aliases.
            let (location, target) = tokio::task::spawn_blocking(move || {
                let location =
                    requested
                        .parent()
                        .zip(requested.file_name())
                        .and_then(|(parent, leaf)| {
                            parent.canonicalize().ok().map(|parent| parent.join(leaf))
                        });
                (location, requested.canonicalize().ok())
            })
            .await
            .map_err(io::Error::other)?;
            let records = self.0.borrow();
            let Some(record) = location
                .iter()
                .chain(target.iter())
                .find_map(|key| records.files.get(key))
                .cloned()
            else {
                return Ok(None);
            };
            record
        };
        if record
            .executed_by
            .as_deref()
            .is_some_and(|owner| owner != session)
        {
            return Ok(None);
        }
        // Recognizing aliases enforces integrity but adds no approval exemption.
        let executed_here = exact_request && record.executed_by.is_some();
        let requested_path = path.to_owned();
        let canonical_path = dunce::simplified(&record.path).to_owned();
        let contents = tokio::task::spawn_blocking(move || record.read(&requested_path))
            .await
            .map_err(io::Error::other)??;
        Ok(Some(VerifiedToolResult {
            snapshot: ToolResultSnapshot::new(
                session.to_owned(),
                path.to_owned(),
                canonical_path,
                contents,
            ),
            executed_here,
        }))
    }
}

fn result_hasher(call_id: &str) -> Sha256 {
    let mut hash = Sha256::new();
    hash.update(call_id.as_bytes());
    hash.update(b"\n");
    hash
}

/// Pre-metadata previews are only recognized when the stored original proves
/// the reference belongs to this call and matches the retained text.
pub(super) async fn verify_legacy_reference(
    session_folder: PathBuf,
    path: PathBuf,
    len: u64,
    call_id: String,
    prefix: String,
) -> io::Result<bool> {
    tokio::task::spawn_blocking(move || {
        let directory = session_folder.canonicalize()?.join("tool-results");
        let Some(name) = path.file_name() else {
            return Ok(false);
        };
        let canonical = directory.join(name);
        let file = open_cache_file(&path, &canonical)?;
        if file.metadata()?.len() != len || prefix.len() as u64 >= len {
            return Ok(false);
        }
        let mut file = file.take(len.saturating_add(1));
        let mut head = vec![0; prefix.len()];
        file.read_exact(&mut head)?;
        if head != prefix.as_bytes() {
            return Ok(false);
        }
        let mut hash = result_hasher(&call_id);
        hash.update(head);
        let tail_len = io::copy(&mut file, &mut hash)?;
        Ok(prefix.len() as u64 + tail_len == len
            && format!("{:x}.txt", hash.finalize()) == name.to_string_lossy())
    })
    .await
    .map_err(io::Error::other)?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn tool_result_snapshots_verify_bytes_and_distinguish_history() {
        let session = tempfile::tempdir().unwrap();
        let files = ToolResultFiles::default();
        let recorded = files
            .save(
                session.path(),
                "recorded",
                "original".into(),
                Some("session"),
            )
            .await
            .unwrap();
        let historical_path = files
            .save(session.path(), "history", "original".into(), None)
            .await
            .unwrap();
        let verified = files.snapshot("session", &recorded).await.unwrap().unwrap();
        assert!(verified.executed_here);
        assert!(verified.snapshot.matches("session", &recorded));
        assert!(!verified.snapshot.matches("other-session", &recorded));
        assert!(
            files
                .snapshot("other-session", &recorded)
                .await
                .unwrap()
                .is_none()
        );
        let historical = files
            .snapshot("session", &historical_path)
            .await
            .unwrap()
            .unwrap();
        assert!(!historical.executed_here);
        assert!(
            ToolResultFiles::default()
                .snapshot("other-session", &recorded)
                .await
                .unwrap()
                .is_none()
        );

        std::fs::write(&recorded, "modified").unwrap();
        assert!(files.snapshot("session", &recorded).await.is_err());
        std::fs::remove_file(&recorded).unwrap();
        assert!(files.snapshot("session", &recorded).await.is_err());

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&historical_path, &recorded).unwrap();
            assert!(files.snapshot("session", &recorded).await.is_err());
        }
    }

    #[tokio::test]
    async fn tool_result_cache_recovers_corruption_when_original_bytes_are_available() {
        let session = tempfile::tempdir().unwrap();
        let files = ToolResultFiles::default();
        let save = |executed_by| files.save(session.path(), "call", "original".into(), executed_by);
        let path = save(Some("session")).await.unwrap();
        assert_eq!(save(None).await.unwrap(), path);
        assert!(
            files
                .snapshot("session", &path)
                .await
                .unwrap()
                .unwrap()
                .executed_here
        );

        std::fs::write(&path, "modified").unwrap();
        assert_eq!(save(None).await.unwrap(), path);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "original");
        assert!(
            files
                .snapshot("session", &path)
                .await
                .unwrap()
                .unwrap()
                .executed_here
        );

        #[cfg(unix)]
        {
            let other = session.path().join("ordinary.txt");
            std::fs::write(&other, "modified").unwrap();
            std::fs::remove_file(&path).unwrap();
            std::os::unix::fs::symlink(&other, &path).unwrap();
            assert_eq!(
                save(None).await.unwrap_err().kind(),
                io::ErrorKind::PermissionDenied
            );
            assert_eq!(std::fs::read_to_string(&other).unwrap(), "modified");
        }
    }

    #[tokio::test]
    async fn tool_result_snapshot_checks_equivalent_cache_paths() {
        let session = tempfile::tempdir().unwrap();
        let files = ToolResultFiles::default();
        let path = files
            .save(session.path(), "call", "original".into(), Some("session"))
            .await
            .unwrap();
        let equivalent = path
            .parent()
            .unwrap()
            .join("../tool-results")
            .join(path.file_name().unwrap());
        let verified = files
            .snapshot("session", &equivalent)
            .await
            .unwrap()
            .unwrap();
        assert!(verified.snapshot.matches("session", &equivalent));
        assert!(!verified.executed_here);
        #[cfg(unix)]
        let alias = {
            let alias = session.path().join("result-alias.txt");
            std::os::unix::fs::symlink(&path, &alias).unwrap();
            assert!(files.snapshot("session", &alias).await.unwrap().is_some());
            alias
        };
        std::fs::write(&path, "modified").unwrap();
        assert!(files.snapshot("session", &equivalent).await.is_err());
        #[cfg(unix)]
        assert!(files.snapshot("session", &alias).await.is_err());
        std::fs::remove_file(&path).unwrap();
        assert!(files.snapshot("session", &equivalent).await.is_err());
    }
}

impl RecordedResult {
    fn save_original(
        &self,
        requested_path: &Path,
        contents: &[u8],
        directory: &Path,
    ) -> io::Result<()> {
        let missing = match self.read(requested_path) {
            Ok(_) => return Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => true,
            Err(error) if error.kind() == io::ErrorKind::InvalidData => false,
            Err(error) => return Err(error),
        };

        let mut staged = tempfile::NamedTempFile::new_in(directory)?;
        staged.write_all(contents)?;
        if missing {
            staged = match staged.persist_noclobber(&self.path) {
                Ok(_) => return Ok(()),
                Err(error) if error.error.kind() == io::ErrorKind::AlreadyExists => {
                    match self.read(requested_path) {
                        Ok(_) => return Ok(()),
                        Err(read_error) if read_error.kind() == io::ErrorKind::InvalidData => {
                            error.file
                        }
                        Err(read_error) => return Err(read_error),
                    }
                }
                Err(error) => return Err(error.error),
            };
        }

        // Repair only the owned regular cache entry, publishing the original
        // bytes atomically at the existing reference.
        drop(open_cache_file(requested_path, &self.path)?);
        staged.persist(&self.path).map_err(|error| error.error)?;
        Ok(())
    }

    fn read(&self, requested_path: &Path) -> io::Result<Vec<u8>> {
        let mismatch = || {
            io::Error::new(
                io::ErrorKind::InvalidData,
                "tool result cache no longer matches its recorded output",
            )
        };
        let file = open_cache_file(requested_path, &self.path)?;
        if file.metadata()?.len() != self.len {
            return Err(mismatch());
        }
        let mut bytes = Vec::new();
        file.take(self.len.saturating_add(1))
            .read_to_end(&mut bytes)?;
        if bytes.len() as u64 != self.len || blake3::hash(&bytes) != self.digest {
            return Err(mismatch());
        }
        Ok(bytes)
    }
}

fn open_cache_file(requested: &Path, target: &Path) -> io::Result<std::fs::File> {
    let unexpected_target = || {
        io::Error::new(
            io::ErrorKind::PermissionDenied,
            "tool result cache target has changed",
        )
    };
    if !target.symlink_metadata()?.is_file() || requested.canonicalize()? != target {
        return Err(unexpected_target());
    }
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0020_0000); // FILE_FLAG_OPEN_REPARSE_POINT
    }
    let file = options.open(target)?;
    if !file.metadata()?.is_file() {
        return Err(unexpected_target());
    }
    Ok(file)
}
