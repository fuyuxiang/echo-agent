//! Bounded, session-owned evidence of office outputs. These rows are display
//! metadata, never a grant to open a path or a reason to scan other projects.
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashMap},
    fs,
    io::{self, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::UNIX_EPOCH,
};

const JOURNAL: &str = "desktop-outputs.json";
const MAX_ROWS: usize = 384;
const MAX_BYTES: u64 = 2 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Output {
    pub path: PathBuf,
    pub prompt_id: String,
    pub size: u64,
    pub produced_at: u64,
    pub removed: bool,
}

// Bind native picker grants to their admitted conversation only for the
// lifetime of the prompt. A workspace authorized for another project is not
// an input. No files, permissions or absolute attachment paths are persisted.
type InputMap = HashMap<(String, PathBuf), usize>;
static INPUTS: OnceLock<Mutex<InputMap>> = OnceLock::new();

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AttachmentSnapshot {
    pub path: String,
    pub sha256: [u8; 32],
}

type AttachmentValidator = dyn Fn(&Path, &[AttachmentSnapshot]) -> Result<(), String> + Send + Sync;
static ATTACHMENT_VALIDATOR: OnceLock<Box<AttachmentValidator>> = OnceLock::new();

/// The desktop host owns file picker grants and safe file opening.
pub fn install_attachment_validator(
    validator: impl Fn(&Path, &[AttachmentSnapshot]) -> Result<(), String> + Send + Sync + 'static,
) {
    let _ = ATTACHMENT_VALIDATOR.set(Box::new(validator));
}

pub fn validate_attachments(root: &Path, attachments: &[AttachmentSnapshot]) -> Result<(), String> {
    if attachments.is_empty() {
        return Ok(());
    }
    ATTACHMENT_VALIDATOR
        .get()
        .ok_or("无法核对原附件，请重新选择原文件后恢复目标")?(
        root,
        attachments,
    )
}
pub struct Inputs(Vec<(String, PathBuf)>);
impl Drop for Inputs {
    fn drop(&mut self) {
        if let Some(map) = INPUTS.get() {
            let mut active = map.lock().unwrap_or_else(|e| e.into_inner());
            for key in &self.0 {
                if let Some(count) = active.get_mut(key) {
                    *count -= 1;
                    if *count == 0 {
                        active.remove(key);
                    }
                }
            }
        }
    }
}
pub fn bind_inputs(session: &str, attachments: &[String]) -> Inputs {
    let keys = attachments
        .iter()
        .filter_map(|path| {
            dunce::canonicalize(path)
                .ok()
                .map(|p| (session.to_owned(), p))
        })
        .collect::<Vec<_>>();
    let mut active = INPUTS
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    for key in &keys {
        *active.entry(key.clone()).or_default() += 1
    }
    Inputs(keys)
}

pub fn is_input(session: &str, canonical: &Path) -> bool {
    INPUTS.get().is_some_and(|m| {
        m.lock()
            .is_ok_and(|map| map.contains_key(&(session.to_owned(), canonical.to_owned())))
    })
}

fn within(root: &Path, path: &Path) -> bool {
    path.starts_with(root)
        && path != root
        && path.strip_prefix(root).is_ok_and(|r| {
            r.components()
                .all(|c| matches!(c, std::path::Component::Normal(_)))
        })
        && dunce::canonicalize(path).is_ok_and(|p| p == path)
}

fn stamp(root: &Path, path: &Path) -> Option<(u64, u128)> {
    if !within(root, path) {
        return None;
    }
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    Some((
        meta.len(),
        meta.modified()
            .ok()?
            .duration_since(UNIX_EPOCH)
            .ok()?
            .as_nanos(),
    ))
}

fn extension(path: &Path) -> String {
    path.extension()
        .and_then(|e| e.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase()
}

/// Check container structure, not merely a PK header. Do not extract archives.
pub fn readable(path: &Path) -> bool {
    let Ok(mut file) = fs::File::open(path) else {
        return false;
    };
    let Ok(meta) = file.metadata() else {
        return false;
    };
    if !meta.is_file() || meta.len() == 0 {
        return false;
    }
    let ext = extension(path);
    if ext == "pdf" {
        let mut head = [0; 5];
        let mut tail = vec![0; meta.len().min(4096) as usize];
        return file.read_exact(&mut head).is_ok()
            && &head == b"%PDF-"
            && file.seek(SeekFrom::End(-(tail.len() as i64))).is_ok()
            && file.read_exact(&mut tail).is_ok()
            && tail.windows(5).any(|w| w == b"%%EOF");
    }
    let main = match ext.as_str() {
        "docx" => "word/document.xml",
        "xlsx" => "xl/workbook.xml",
        "pptx" => "ppt/presentation.xml",
        "json" if meta.len() <= MAX_BYTES => {
            return serde_json::from_reader::<_, serde_json::Value>(file.take(MAX_BYTES)).is_ok();
        }
        _ => return file.read_exact(&mut [0]).is_ok(),
    };
    let Ok(mut zip) = zip::ZipArchive::new(file) else {
        return false;
    };
    if zip.index_for_name("[Content_Types].xml").is_none() {
        return false;
    }
    if ext == "xlsx"
        && !zip
            .file_names()
            .flatten()
            .any(|p| p.starts_with("xl/worksheets/") && p.ends_with(".xml"))
    {
        return false;
    }
    if ext == "pptx"
        && !zip
            .file_names()
            .flatten()
            .any(|p| p.starts_with("ppt/slides/slide") && p.ends_with(".xml"))
    {
        return false;
    }
    let Ok(part) = zip.by_name(main) else {
        return false;
    };
    let mut xml = Vec::new();
    if part
        .take(16 * 1024 * 1024 + 1)
        .read_to_end(&mut xml)
        .is_err()
        || xml.len() > 16 * 1024 * 1024
    {
        return false;
    }
    let mut reader = quick_xml::Reader::from_reader(xml.as_slice());
    use quick_xml::events::Event;
    let mut depth = 0usize;
    let mut fields = 0usize;
    let mut root = false;
    loop {
        match reader.read_event() {
            Ok(Event::Eof) => return root && depth == 0 && fields == 0,
            Ok(e @ (Event::Start(_) | Event::Empty(_))) => {
                let (Event::Start(ref tag) | Event::Empty(ref tag)) = e else {
                    unreachable!()
                };
                if depth == 0 {
                    if root
                        || tag.local_name().as_ref()
                            != match ext.as_str() {
                                "docx" => b"document".as_slice(),
                                "xlsx" => b"workbook",
                                _ => b"presentation",
                            }
                    {
                        return false;
                    }
                    root = true;
                }
                if matches!(e, Event::Start(_)) {
                    depth += 1
                }
                if ext == "docx" && tag.local_name().as_ref() == b"fldChar" {
                    for attr in tag
                        .attributes()
                        .flatten()
                        .filter(|a| a.key.local_name().as_ref() == b"fldCharType")
                    {
                        match attr.value.as_ref() {
                            b"begin" => fields += 1,
                            b"end" if fields > 0 => fields -= 1,
                            b"end" => return false,
                            _ => {}
                        }
                    }
                }
            }
            Ok(Event::End(_)) if depth > 0 => depth -= 1,
            Ok(Event::End(_)) | Err(_) => return false,
            _ => {}
        }
    }
}

fn snapshot(root: &Path, declared: &[PathBuf]) -> BTreeMap<PathBuf, (u64, u128)> {
    let mut files = BTreeMap::new();
    let mut add = |path: PathBuf| {
        if let Some(s) = stamp(root, &path) {
            files.insert(path, s);
        }
    };
    for p in declared {
        add(p.clone())
    }
    // A shared project may be edited by another session. Never attribute its
    // ambient changes. Only scan the desktop's private Tasks/<uuid> workspace.
    if root
        .parent()
        .and_then(Path::file_name)
        .is_some_and(|p| p == "Tasks")
        && root
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| uuid::Uuid::parse_str(n).is_ok())
    {
        for sub in ["", "output", "outputs", "输出", "成果", "EchoAgent成果"] {
            let dir = root.join(sub);
            if !sub.is_empty() && !within(root, &dir) {
                continue;
            }
            let Ok(entries) = fs::read_dir(dir) else {
                continue;
            };
            for e in entries.take(512).flatten() {
                let p = e.path();
                if e.file_name()
                    .to_str()
                    .is_some_and(|n| !n.starts_with(['.', '~']))
                    && matches!(
                        extension(&p).as_str(),
                        "docx"
                            | "xlsx"
                            | "pptx"
                            | "pdf"
                            | "csv"
                            | "tsv"
                            | "odt"
                            | "ods"
                            | "odp"
                            | "rtf"
                            | "md"
                            | "txt"
                            | "html"
                            | "png"
                            | "jpg"
                            | "jpeg"
                            | "webp"
                            | "zip"
                    )
                {
                    add(p)
                }
            }
        }
    }
    files
}

fn load(folder: &Path) -> io::Result<Vec<Output>> {
    let p = folder.join(JOURNAL);
    match fs::symlink_metadata(&p) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(vec![]),
        Ok(m) if m.is_file() && m.len() <= MAX_BYTES => {}
        _ => return Err(io::Error::other("无效的交付记录")),
    }
    serde_json::from_reader(fs::File::open(p)?.take(MAX_BYTES)).map_err(io::Error::other)
}

pub fn list(folder: &Path, cwd: &Path) -> io::Result<Vec<Output>> {
    let root = dunce::canonicalize(cwd)?;
    let mut rows = load(folder)?;
    rows.retain_mut(|r| {
        if !r.path.starts_with(&root)
            || r.path
                .components()
                .any(|c| matches!(c, std::path::Component::ParentDir))
        {
            return false;
        }
        if let Some((size, modified)) = stamp(&root, &r.path) {
            let millis = (modified / 1_000_000) as u64;
            r.removed |= size != r.size || millis != r.produced_at;
            r.size = size;
            r.produced_at = millis;
        } else {
            r.removed = true;
            r.size = 0;
        }
        true
    });
    Ok(rows)
}

pub struct Observation {
    root: PathBuf,
    declared: Vec<PathBuf>,
    before: BTreeMap<PathBuf, (u64, u128)>,
}
impl Observation {
    pub fn begin(cwd: &Path, paths: &[PathBuf]) -> io::Result<Self> {
        let root = dunce::canonicalize(cwd)?;
        let declared = paths
            .iter()
            .filter_map(|p| p.strip_prefix(cwd).ok().map(|r| root.join(r)))
            .collect::<Vec<_>>();
        let before = snapshot(&root, &declared);
        Ok(Self {
            root,
            declared,
            before,
        })
    }
    pub fn publish(self, folder: &Path, prompt: &str) -> io::Result<()> {
        self.publish_written(folder, prompt, &[]).map(|_| ())
    }

    /// Only the runtime supplies successfully executed workspace write targets.
    /// A proposed plan or a path appearing in conversation is not evidence.
    pub fn publish_written(
        mut self,
        folder: &Path,
        prompt: &str,
        written: &[PathBuf],
    ) -> io::Result<Vec<PathBuf>> {
        for path in written {
            if path.starts_with(&self.root) && !self.declared.contains(path) {
                self.declared.push(path.clone());
            }
        }
        let after = snapshot(&self.root, &self.declared);
        let mut changes = Vec::new();
        for (path, &(size, time)) in &after {
            if self.before.get(path) == after.get(path) {
                continue;
            }
            changes.push(Output {
                path: path.clone(),
                prompt_id: prompt.into(),
                size,
                produced_at: (time / 1_000_000) as u64,
                removed: !readable(path) || stamp(&self.root, path) != after.get(path).copied(),
            });
        }
        for p in self.before.keys().filter(|p| !after.contains_key(*p)) {
            changes.push(Output {
                path: p.clone(),
                prompt_id: prompt.into(),
                size: 0,
                produced_at: 0,
                removed: true,
            });
        }
        if changes.is_empty() {
            return Ok(Vec::new());
        }
        let verified = changes
            .iter()
            .filter(|row| !row.removed)
            .map(|row| row.path.clone())
            .collect();
        let mut rows = load(folder)?;
        rows.retain(|r| !changes.iter().any(|other| other.path == r.path));
        rows.extend(changes);
        rows.drain(0..rows.len().saturating_sub(MAX_ROWS));
        let mut temp = tempfile::NamedTempFile::new_in(folder)?;
        serde_json::to_writer(&mut temp, &rows)?;
        if temp.as_file().metadata()?.len() > MAX_BYTES {
            return Err(io::Error::other("交付记录过大"));
        }
        temp.persist(folder.join(JOURNAL))?;
        Ok(verified)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn submitted_inputs_are_scoped_to_the_active_session_and_expire() {
        let temp = tempfile::tempdir().unwrap();
        let attachment = temp.path().join("attachment.docx");
        fs::write(&attachment, "source").unwrap();
        let source = dunce::canonicalize(&attachment).unwrap();
        let session = uuid::Uuid::now_v7().to_string();
        let guard = bind_inputs(&session, &[attachment.to_string_lossy().into_owned()]);
        assert!(is_input(&session, &source));
        assert!(!is_input("other", &source));
        drop(guard);
        assert!(!is_input(&session, &source));
    }

    #[test]
    fn isolates_inputs_and_tracks_new_changed_and_removed_files() {
        let tmp = tempfile::tempdir().unwrap();
        let workspace = tmp
            .path()
            .join("Tasks")
            .join(uuid::Uuid::now_v7().to_string());
        fs::create_dir_all(&workspace).unwrap();
        fs::write(workspace.join("input.txt"), "original").unwrap();
        let output = workspace.join("summary.txt");
        let before = Observation::begin(&workspace, &[]).unwrap();
        fs::write(&output, "one").unwrap();
        fs::write(workspace.join("script.py"), "print(1)").unwrap();
        before.publish(tmp.path(), "first").unwrap();
        let rows = list(tmp.path(), &workspace).unwrap();
        assert_eq!(rows.len(), 1);
        assert!(!rows[0].removed);
        let before = Observation::begin(&workspace, &[]).unwrap();
        fs::write(&output, "revised").unwrap();
        before.publish(tmp.path(), "edit").unwrap();
        let rows = list(tmp.path(), &workspace).unwrap();
        assert_eq!(rows[0].prompt_id, "edit");
        assert_eq!(rows[0].size, 7);
        fs::remove_file(output).unwrap();
        assert!(list(tmp.path(), &workspace).unwrap()[0].removed);
    }

    #[test]
    fn shared_projects_only_register_requested_outputs() {
        let tmp = tempfile::tempdir().unwrap();
        let output = tmp.path().join("final.txt");
        let before = Observation::begin(tmp.path(), std::slice::from_ref(&output)).unwrap();
        fs::write(tmp.path().join("private.txt"), "other work").unwrap();
        fs::write(&output, "done").unwrap();
        before.publish(tmp.path(), "p").unwrap();
        assert_eq!(list(tmp.path(), tmp.path()).unwrap().len(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn symlinks_never_become_attachments() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("project");
        fs::create_dir(&dir).unwrap();
        let outside = tmp.path().join("other.txt");
        fs::write(&outside, "protected").unwrap();
        let link = dir.join("output.txt");
        let before = Observation::begin(&dir, std::slice::from_ref(&link)).unwrap();
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        before.publish(tmp.path(), "p").unwrap();
        assert!(list(tmp.path(), &dir).unwrap().is_empty());
    }
}
