//! Execution guard for narrowly scoped workspace edits admitted without a prompt.
use std::{
    collections::HashMap,
    fs,
    future::Future,
    io::{self, Read, Write},
    path::{Component, Path, PathBuf},
    sync::Arc,
};

use sha2::{Digest, Sha256};

const MAX_EDIT_BYTES: u64 = 16 * 1024 * 1024;
const MAX_EDIT_FILES: usize = 256;

tokio::task_local! {
    static WORKSPACE_EDIT: Arc<WorkspaceEdit>;
}

#[derive(Debug)]
pub struct WorkspaceEdit {
    root: PathBuf,
    files: HashMap<PathBuf, Option<[u8; 32]>>,
}

impl WorkspaceEdit {
    pub fn new(root: &Path) -> io::Result<Self> {
        let canonical = dunce::canonicalize(root)?;
        if canonical != dunce::simplified(root) {
            return Err(invalid_edit(
                "The bound workspace root no longer resolves to itself",
            ));
        }
        Ok(Self {
            root: canonical,
            files: HashMap::new(),
        })
    }

    /// Capture a file before agreeing to edit it. A missing file is distinct
    /// from a failed read and can only be created without clobbering anything.
    pub fn add_file(&mut self, path: &Path) -> io::Result<Option<Vec<u8>>> {
        let path = dunce::simplified(path);
        self.check_path(path, false)?;
        if self
            .files
            .keys()
            .any(|other| other.starts_with(path) || path.starts_with(other))
        {
            return Err(invalid_edit("Overlapping targets in workspace edit"));
        }
        if self.files.len() >= MAX_EDIT_FILES {
            return Err(invalid_edit(
                "Too many files for an unprompted workspace edit",
            ));
        }
        let before = read_file(path)?;
        self.files
            .insert(path.to_path_buf(), before.as_deref().map(file_digest));
        Ok(before)
    }

    pub async fn run<F: Future>(self: Arc<Self>, operation: F) -> io::Result<F::Output> {
        // A patch must pass this check for every file before it starts writing.
        for (path, before) in &self.files {
            self.read_current(path, *before)?;
        }
        Ok(WORKSPACE_EDIT.scope(self, operation).await)
    }

    fn check_path(&self, path: &Path, create_parents: bool) -> io::Result<()> {
        if dunce::canonicalize(&self.root)? != self.root {
            return Err(invalid_edit("Workspace root changed"));
        }
        let suffix = path
            .strip_prefix(&self.root)
            .map_err(|_| invalid_edit("File is outside the workspace"))?;
        let mut current = self.root.clone();
        let mut parts = suffix.components().peekable();
        if parts.peek().is_none() {
            return Err(invalid_edit("Expected a file inside the workspace"));
        }
        while let Some(Component::Normal(part)) = parts.peek().copied() {
            #[cfg(windows)]
            if windows_path_alias(part) {
                return Err(invalid_edit(
                    "Windows device paths and file aliases require approval",
                ));
            }
            let _ = parts.next();
            current.push(part);
            let needs_directory = parts.peek().is_some();
            match fs::symlink_metadata(&current) {
                Ok(meta)
                    if !is_link(&meta)
                        && if needs_directory {
                            meta.is_dir()
                        } else {
                            meta.is_file()
                        } => {}
                Ok(_) => {
                    return Err(invalid_edit(
                        "Workspace file or parent is a link or special file",
                    ));
                }
                Err(e) if e.kind() == io::ErrorKind::NotFound => {
                    if needs_directory && create_parents {
                        match fs::create_dir(&current) {
                            Ok(()) => {}
                            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
                            Err(e) => return Err(e),
                        }
                        let meta = fs::symlink_metadata(&current)?;
                        if is_link(&meta) || !meta.is_dir() {
                            return Err(invalid_edit("Workspace parent changed"));
                        }
                    }
                }
                Err(e) => return Err(e),
            }
        }
        if parts.peek().is_some() {
            return Err(invalid_edit(
                "Workspace edit contains an unresolved path component",
            ));
        }
        Ok(())
    }

    fn read_current(&self, path: &Path, expected: Option<[u8; 32]>) -> io::Result<Option<Vec<u8>>> {
        self.check_path(path, false)?;
        let current = read_file(path)?;
        if current.as_deref().map(file_digest) != expected {
            return Err(invalid_edit(
                "File changed after permission check; read it again before editing",
            ));
        }
        Ok(current)
    }

    fn read(&self, path: &Path) -> io::Result<Vec<u8>> {
        let path = dunce::simplified(path);
        let before = self
            .files
            .get(path)
            .ok_or_else(|| invalid_edit("Edit attempted to read a different file"))?;
        self.read_current(path, *before)?
            .ok_or_else(|| io::Error::from(io::ErrorKind::NotFound))
    }

    fn write(&self, path: &Path, data: &[u8]) -> io::Result<()> {
        let path = dunce::simplified(path);
        let before = self
            .files
            .get(path)
            .ok_or_else(|| invalid_edit("Tool attempted an unreviewed workspace write"))?;
        self.read_current(path, *before)?;
        self.check_path(path, true)?;
        let parent = path
            .parent()
            .ok_or_else(|| invalid_edit("Missing workspace parent"))?;
        let mut staged = tempfile::NamedTempFile::new_in(parent)?;
        self.check_path(path, false)?;
        staged.write_all(data)?;
        self.read_current(path, *before)?;
        if before.is_some() {
            // Check the target's own write permission before replacing its
            // directory entry, which otherwise only needs directory access.
            let permissions = file_open_options()
                .write(true)
                .open(path)?
                .metadata()?
                .permissions();
            if permissions.readonly() {
                return Err(invalid_edit("Workspace file is read-only"));
            }
            staged.as_file().set_permissions(permissions)?;
            staged.persist(path)?;
        } else {
            staged.persist_noclobber(path)?;
        }
        Ok(())
    }
}

pub(crate) fn is_active() -> bool {
    WORKSPACE_EDIT.try_with(|_| ()).is_ok()
}

pub(super) fn write_if_guarded(path: &Path, data: &[u8]) -> Option<io::Result<()>> {
    WORKSPACE_EDIT.try_with(|edit| edit.write(path, data)).ok()
}

pub(super) fn read_if_guarded(path: &Path) -> Option<io::Result<Vec<u8>>> {
    WORKSPACE_EDIT.try_with(|edit| edit.read(path)).ok()
}

pub(super) fn guard_delete() -> io::Result<()> {
    if is_active() {
        return Err(invalid_edit("File deletion requires approval"));
    }
    Ok(())
}

fn invalid_edit(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::PermissionDenied, message)
}

fn file_digest(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

#[cfg(windows)]
fn windows_path_alias(part: &std::ffi::OsStr) -> bool {
    let part = part.to_string_lossy().to_ascii_uppercase();
    let stem = part.split('.').next().unwrap_or_default();
    part.contains(':')
        || part.ends_with([' ', '.'])
        || matches!(stem, "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$")
        || ["COM", "LPT"].iter().any(|prefix| {
            stem.strip_prefix(*prefix).is_some_and(|suffix| {
                matches!(
                    suffix,
                    "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                )
            })
        })
}

fn is_link(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

fn file_open_options() -> fs::OpenOptions {
    let mut options = fs::OpenOptions::new();
    #[cfg(unix)]
    {
        use nix::libc::{O_NOFOLLOW, O_NONBLOCK};
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(O_NOFOLLOW | O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x00200000;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    options
}

fn read_file(path: &Path) -> io::Result<Option<Vec<u8>>> {
    let file = match file_open_options().read(true).open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    let meta = file.metadata()?;
    if is_link(&meta) || !meta.is_file() || meta.len() > MAX_EDIT_BYTES {
        return Err(invalid_edit(
            "Expected a regular text file of a supported size",
        ));
    }
    let mut bytes = Vec::new();
    file.take(MAX_EDIT_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_EDIT_BYTES
        || bytes.contains(&0)
        || std::str::from_utf8(&bytes).is_err()
    {
        return Err(invalid_edit(
            "Expected a regular text file of a supported size",
        ));
    }
    Ok(Some(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::computer::{local::LocalFs, types::AsyncFileSystem};

    #[tokio::test]
    async fn stale_second_target_blocks_the_entire_guarded_dispatch() {
        let directory = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(directory.path()).unwrap();
        let new_file = root.join("doc/new.txt");
        let existing = root.join("existing.txt");
        fs::write(&existing, "original").unwrap();
        let mut edit = WorkspaceEdit::new(&root).unwrap();
        assert!(edit.add_file(&new_file).unwrap().is_none());
        assert_eq!(
            edit.add_file(&existing).unwrap().as_deref(),
            Some(b"original".as_slice())
        );
        fs::write(&existing, "editor save").unwrap();

        let result = Arc::new(edit)
            .run(LocalFs.write_file(&new_file, b"new"))
            .await;
        assert!(result.is_err());
        assert!(!new_file.parent().unwrap().exists());
        assert_eq!(fs::read(&existing).unwrap(), b"editor save");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn guarded_write_rechecks_parent_after_dispatch_started() {
        use std::os::unix::fs::symlink;
        let directory = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(directory.path()).unwrap();
        let parent = root.join("docs");
        let file = parent.join("new.txt");
        let mut edit = WorkspaceEdit::new(&root).unwrap();
        edit.add_file(&file).unwrap();

        let result = Arc::new(edit)
            .run(async {
                symlink(outside.path(), &parent).unwrap();
                LocalFs.write_file(&file, b"new").await
            })
            .await
            .unwrap();
        assert!(result.is_err());
        assert!(!outside.path().join("new.txt").exists());
    }

    #[cfg(unix)]
    #[test]
    fn changed_workspace_root_cannot_grant_access_to_its_new_destination() {
        use std::os::unix::fs::symlink;
        let directory = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(directory.path())
            .unwrap()
            .join("workspace");
        symlink(outside.path(), &root).unwrap();
        assert!(WorkspaceEdit::new(&root).is_err());
    }
}
