//! Session-scoped file storage with crash-safe atomic writes and budgets.
//!
//! Each [`SessionFileWriter`] manages a single subdirectory and file
//! extension, producing files named `1.jpg`, `2.mp4`, `3.pdf`, etc.
//! All writers sharing a directory serialize budget checks and reservations
//! under its allocation lock, including after a restart.

use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use anyhow::Context;
use fs2::FileExt;

pub(super) const ALLOCATION_FILE: &str = ".allocation";
const COUNTER_WIDTH: usize = 10;

const IMAGE_MAX_BYTES: u64 = 1024 * 1024 * 1024; // 1 GB
const VIDEO_MAX_BYTES: u64 = 2 * 1024 * 1024 * 1024; // 2 GB
const DEFAULT_MAX_BYTES: u64 = 1024 * 1024 * 1024; // 1 GB

fn budget_for(dir_name: &str) -> u64 {
    match dir_name {
        "images" => IMAGE_MAX_BYTES,
        "videos" => VIDEO_MAX_BYTES,
        _ => DEFAULT_MAX_BYTES,
    }
}

/// Persists numbered files to `<session_folder>/<dir_name>/<N>.<ext>`.
///
/// Writes are crash-safe: data is written to a temp file, fsynced, then
/// published without replacing an existing destination.
#[derive(Clone, Debug)]
pub(crate) struct SessionFileWriter {
    dir_name: &'static str,
    ext: &'static str,
    max_total_bytes: u64,
}

impl SessionFileWriter {
    pub(crate) fn new(dir_name: &'static str, ext: &'static str) -> Self {
        let max_total_bytes = budget_for(dir_name);
        Self {
            dir_name,
            ext,
            max_total_bytes,
        }
    }

    /// Save `bytes` to the next numbered file, returning the absolute path.
    ///
    /// `ext_override` writes a different file type without needing a
    /// separate writer (e.g. saving a PNG from a JPG-default writer).
    #[tracing::instrument(skip_all, fields(dir = self.dir_name))]
    pub(crate) async fn save(
        &self,
        session_folder: &Path,
        bytes: &[u8],
        ext_override: Option<&str>,
    ) -> anyhow::Result<PathBuf> {
        let dir = session_folder.join(self.dir_name);

        if !dir.exists() {
            tokio::fs::create_dir_all(&dir).await?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                tokio::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).await?;
            }
        }

        let data = bytes.to_vec();
        let extension = ext_override.unwrap_or(self.ext).to_owned();
        let budget = self.max_total_bytes;
        tokio::task::spawn_blocking(move || save_locked(&dir, &data, &extension, budget))
            .await
            .context("spawn_blocking panicked")?
    }
}

pub(super) fn save_locked(
    dir: &Path,
    data: &[u8],
    extension: &str,
    budget: u64,
) -> anyhow::Result<PathBuf> {
    let mut allocation = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(dir.join(ALLOCATION_FILE))
        .context("open allocation file")?;
    allocation
        .lock_exclusive()
        .context("lock allocation file")?;

    for attempt in 0..=1 {
        let (max_existing, total_bytes) = scan_dir_stats(dir)?;
        let number = reserve_number(&mut allocation, max_existing)?;
        let new_total = total_bytes
            .checked_add(u64::try_from(data.len()).context("artifact size exceeds u64")?)
            .context("artifact byte count overflow")?;
        if new_total > budget {
            anyhow::bail!("byte budget exceeded: {new_total}/{budget} bytes");
        }

        anyhow::ensure!(!extension.contains(['/', '\\']), "invalid extension");
        let path = dir.join(format!("{number}.{extension}"));
        let mut tmp = tempfile::NamedTempFile::new_in(dir).context("create temp file")?;
        tmp.write_all(data).context("write temp file")?;
        tmp.as_file().sync_all().context("fsync temp file")?;
        match tmp.persist_noclobber(&path) {
            Ok(_) => return Ok(path),
            // Recheck the full directory budget once if a non-cooperating writer won.
            Err(e) if attempt == 0 && e.error.kind() == std::io::ErrorKind::AlreadyExists => {
                continue;
            }
            Err(error) => {
                return Err(error).with_context(|| format!("persist to {}", path.display()));
            }
        }
    }
    unreachable!()
}

fn reserve_number(file: &mut std::fs::File, max_existing: u32) -> anyhow::Result<u32> {
    let stored = read_reserved_number(file)?.unwrap_or(max_existing);
    let next = stored
        .max(max_existing)
        .checked_add(1)
        .context("artifact number exhausted")?;
    file.seek(SeekFrom::Start(0))
        .context("seek allocation file")?;
    write!(file, "{next:0width$}", width = COUNTER_WIDTH).context("write allocation file")?;
    file.set_len(COUNTER_WIDTH as u64)
        .context("truncate allocation file")?;
    file.sync_all().context("fsync allocation file")?;
    Ok(next)
}

fn read_reserved_number(file: &mut std::fs::File) -> anyhow::Result<Option<u32>> {
    let len = file.metadata().context("stat allocation file")?.len();
    if len == 0 {
        return Ok(Some(0));
    }
    if len != COUNTER_WIDTH as u64 {
        return Ok(None);
    }
    file.seek(SeekFrom::Start(0))
        .context("seek allocation file")?;
    let mut bytes = [0; COUNTER_WIDTH];
    file.read_exact(&mut bytes)
        .context("read allocation file")?;
    Ok(std::str::from_utf8(&bytes)
        .ok()
        .and_then(|stored| stored.parse().ok()))
}

fn scan_dir_stats(dir: &Path) -> Result<(u32, u64), std::io::Error> {
    let mut max = 0u32;
    let mut total_bytes = 0u64;
    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name == ALLOCATION_FILE {
            continue;
        }
        if let Some(stem) = name.split_once('.').map(|(stem, _)| stem)
            && let Ok(number) = stem.parse::<u32>()
        {
            max = max.max(number);
        }
        let metadata = entry.metadata()?;
        if metadata.is_file() {
            total_bytes = total_bytes
                .checked_add(metadata.len())
                .ok_or_else(|| std::io::Error::other("artifact byte count overflow"))?;
        }
    }
    Ok((max, total_bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn save_creates_numbered_files() {
        let tmp = tempfile::tempdir().unwrap();
        let writer = SessionFileWriter::new("images", "jpg");

        let p1 = writer.save(tmp.path(), b"img1", None).await.unwrap();
        let p2 = writer.save(tmp.path(), b"img2", None).await.unwrap();

        assert_eq!(p1.file_name().unwrap(), "1.jpg");
        assert_eq!(p2.file_name().unwrap(), "2.jpg");
        assert_eq!(tokio::fs::read(&p1).await.unwrap(), b"img1");
        assert_eq!(tokio::fs::read(&p2).await.unwrap(), b"img2");
    }

    #[tokio::test]
    async fn independent_media_writers_share_numbers_and_budget() {
        let tmp = tempfile::tempdir().unwrap();
        let mut a = SessionFileWriter::new("images", "jpg");
        a.max_total_bytes = 3;
        let b = SessionFileWriter::new("images", "jpg");
        let first = a.save(tmp.path(), b"a", None).await.unwrap();
        let second = b.save(tmp.path(), b"b", None).await.unwrap();
        let third = a.save(tmp.path(), b"c", None).await.unwrap();
        assert_ne!(second, third);
        assert_eq!(std::fs::read(first).unwrap(), b"a");
        assert_eq!(std::fs::read(second).unwrap(), b"b");
        assert_eq!(std::fs::read(third).unwrap(), b"c");
        assert!(a.save(tmp.path(), b"d", None).await.is_err());
    }

    #[tokio::test]
    async fn save_resumes_counter_from_existing_files() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("downloads");
        tokio::fs::create_dir_all(&dir).await.unwrap();
        tokio::fs::write(dir.join("1.pdf"), b"").await.unwrap();
        tokio::fs::write(dir.join("5.pdf"), b"").await.unwrap();
        tokio::fs::write(dir.join("readme.txt"), b"").await.unwrap();

        let writer = SessionFileWriter::new("downloads", "pdf");
        let path = writer.save(tmp.path(), b"new", None).await.unwrap();

        assert_eq!(path.file_name().unwrap(), "6.pdf");
    }

    #[tokio::test]
    async fn save_uses_ext_override() {
        let tmp = tempfile::tempdir().unwrap();
        let writer = SessionFileWriter::new("downloads", "pdf");

        let p1 = writer.save(tmp.path(), b"doc", Some("docx")).await.unwrap();
        assert_eq!(p1.file_name().unwrap(), "1.docx");
    }

    #[tokio::test]
    async fn scan_dir_stats_empty_dir() {
        let tmp = tempfile::tempdir().unwrap();
        let (max, bytes) = scan_dir_stats(tmp.path()).unwrap();
        assert_eq!(max, 0);
        assert_eq!(bytes, 0);
    }

    #[tokio::test]
    async fn scan_dir_stats_finds_max_and_bytes() {
        let tmp = tempfile::tempdir().unwrap();
        tokio::fs::write(tmp.path().join("1.mp4"), b"aaaa")
            .await
            .unwrap();
        tokio::fs::write(tmp.path().join("3.mp4"), b"bbbbbb")
            .await
            .unwrap();
        tokio::fs::write(tmp.path().join("2.mp4"), b"cc")
            .await
            .unwrap();
        tokio::fs::write(tmp.path().join("hero.mp4"), b"")
            .await
            .unwrap();
        let (max, bytes) = scan_dir_stats(tmp.path()).unwrap();
        assert_eq!(max, 3);
        assert_eq!(bytes, 4 + 6 + 2); // aaaa + bbbbbb + cc
    }

    #[tokio::test]
    async fn scan_dir_stats_preserves_unowned_temp_files() {
        let tmp = tempfile::tempdir().unwrap();
        tokio::fs::write(tmp.path().join(".tmp123"), b"orphan")
            .await
            .unwrap();
        tokio::fs::write(tmp.path().join("1.jpg"), b"keep")
            .await
            .unwrap();
        let (max, _) = scan_dir_stats(tmp.path()).unwrap();
        assert_eq!(max, 1);
        assert!(tmp.path().join(".tmp123").exists());
    }

    #[tokio::test]
    async fn scan_dir_stats_missing_dir() {
        let dir = Path::new("/nonexistent/path/that/does/not/exist");
        assert!(scan_dir_stats(dir).is_err());
    }
}
