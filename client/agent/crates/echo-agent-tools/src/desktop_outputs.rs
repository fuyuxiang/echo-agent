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
const REVIEW: &str = "desktop-output-review.json";
const MAX_ROWS: usize = 384;
const MAX_BYTES: u64 = 2 * 1024 * 1024;
const JSON_VALIDATION_BYTES: u64 = 16 * 1024 * 1024;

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

/// Validate only a caller-authorized write target. The digest comes from
/// the tool postimage or the host receipt, never from the observed directory.
pub fn matches_write(root: &Path, path: &Path, expected: &str) -> bool {
    file_digest(root, path, u64::MAX).as_deref() == Some(expected)
}

fn file_digest(root: &Path, path: &Path, limit: u64) -> Option<String> {
    use sha2::{Digest, Sha256};
    let before = stamp(root, path)?;
    if before.0 > limit {
        return None;
    }
    let id = identity(path)?;
    let file = fs::File::open(path).ok()?;
    if !file
        .metadata()
        .is_ok_and(|m| m.is_file() && m.len() == before.0)
    {
        return None;
    }
    let mut hash = Sha256::new();
    (io::copy(&mut file.take(before.0.saturating_add(1)), &mut hash).ok() == Some(before.0)
        && stamp(root, path) == Some(before)
        && identity(path).as_ref() == Some(&id))
    .then(|| format!("{:x}", hash.finalize()))
}

fn extension(path: &Path) -> String {
    path.extension()
        .and_then(|e| e.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase()
}

// IgnoredAny skips decoding strings, accepting invalid UTF-8 and unpaired
// surrogates. Decode every key and value without retaining a whole JSON tree.
struct CheckedJson;

impl<'de> Deserialize<'de> for CheckedJson {
    fn deserialize<D: serde::Deserializer<'de>>(de: D) -> Result<Self, D::Error> {
        de.deserialize_any(Self)
    }
}

impl<'de> serde::de::Visitor<'de> for CheckedJson {
    type Value = Self;

    fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("a JSON value")
    }

    fn visit_unit<E>(self) -> Result<Self, E> {
        Ok(self)
    }
    fn visit_bool<E>(self, _: bool) -> Result<Self, E> {
        Ok(self)
    }
    fn visit_i64<E>(self, _: i64) -> Result<Self, E> {
        Ok(self)
    }
    fn visit_u64<E>(self, _: u64) -> Result<Self, E> {
        Ok(self)
    }
    fn visit_f64<E>(self, _: f64) -> Result<Self, E> {
        Ok(self)
    }
    fn visit_str<E>(self, _: &str) -> Result<Self, E> {
        Ok(self)
    }
    fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<Self, A::Error> {
        while seq.next_element::<Self>()?.is_some() {}
        Ok(self)
    }
    fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<Self, A::Error> {
        while map.next_entry::<Self, Self>()?.is_some() {}
        Ok(self)
    }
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
        "json" => {
            if meta.len() > JSON_VALIDATION_BYTES {
                return false;
            }
            let mut reader = std::io::BufReader::new(file.take(JSON_VALIDATION_BYTES + 1));
            return serde_json::from_reader::<_, CheckedJson>(&mut reader).is_ok()
                && reader.get_ref().limit() > 0;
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
    files
}

// Preserve the public Tauri response shape. Extra identity data stays in
// the local journal so history can detect replacements without rereading files.
#[derive(Serialize, Deserialize)]
struct JournalRow {
    #[serde(flatten)]
    row: Output,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    identity: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    observed: bool,
}

fn is_false(value: &bool) -> bool {
    !*value
}

fn identity(path: &Path) -> Option<String> {
    let meta = fs::symlink_metadata(path).ok().filter(|m| m.is_file())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Some(format!(
            "{}:{}:{}:{}",
            meta.dev(),
            meta.ino(),
            meta.ctime(),
            meta.ctime_nsec()
        ))
    }
    #[cfg(not(unix))]
    {
        Some(format!(
            "{:?}:{:?}",
            meta.created().ok(),
            meta.modified().ok()?
        ))
    }
}

fn load(folder: &Path) -> io::Result<Vec<JournalRow>> {
    load_file(folder, JOURNAL)
}

fn load_file(folder: &Path, name: &str) -> io::Result<Vec<JournalRow>> {
    let p = folder.join(name);
    match fs::symlink_metadata(&p) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(vec![]),
        Ok(m) if m.is_file() && m.len() <= MAX_BYTES => {}
        _ => return Err(io::Error::other("无效的交付记录")),
    }
    let reader = io::BufReader::new(fs::File::open(p)?.take(MAX_BYTES));
    serde_json::from_reader(reader).map_err(io::Error::other)
}

pub fn list(folder: &Path, cwd: &Path) -> io::Result<Vec<Output>> {
    let root = dunce::canonicalize(cwd)?;
    Ok(current_rows(&root, load(folder)?)?
        .into_iter()
        .map(|entry| entry.row)
        .collect())
}

fn current_rows(root: &Path, mut rows: Vec<JournalRow>) -> io::Result<Vec<JournalRow>> {
    rows.retain_mut(|entry| {
        let r = &mut entry.row;
        if !r.path.starts_with(&root)
            || r.path
                .components()
                .any(|c| matches!(c, std::path::Component::ParentDir))
        {
            return false;
        }
        if let Some((size, modified)) = stamp(root, &r.path) {
            let millis = (modified / 1_000_000) as u64;
            r.removed |= size != r.size
                || millis != r.produced_at
                || entry
                    .identity
                    .as_ref()
                    .is_some_and(|id| identity(&r.path).as_ref() != Some(id));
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

// Review entries are display hints. Never put them in the delivery journal:
// its readers also include automation and external delivery consumers.
#[derive(Serialize, Debug, Copy, Clone, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum OutputSource {
    Receipt,
    Observation,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayOutput {
    #[serde(flatten)]
    pub output: Output,
    pub source: OutputSource,
    /// Keep older clients from promoting display-only observations.
    pub pending_verification: bool,
}

pub fn list_for_display(folder: &Path, cwd: &Path) -> io::Result<Vec<DisplayOutput>> {
    let root = dunce::canonicalize(cwd)?;
    let mut rows = list(folder, &root)?
        .into_iter()
        .map(|output| DisplayOutput {
            source: OutputSource::Receipt,
            pending_verification: output.removed,
            output,
        })
        .collect::<Vec<_>>();
    let review = match load_file(folder, REVIEW) {
        Ok(rows) => rows,
        Err(error) => {
            tracing::warn!(%error, "Could not read pending output review");
            return Ok(rows);
        }
    };
    for entry in current_rows(&root, review)? {
        // Unobserved declarations and legacy hints are never user-facing states.
        if !entry.observed {
            continue;
        }
        if rows.iter().any(|existing| {
            !existing.output.removed
                && existing.output.path == entry.row.path
                && existing.output.prompt_id == entry.row.prompt_id
        }) {
            continue;
        }
        rows.push(DisplayOutput {
            source: OutputSource::Observation,
            pending_verification: true,
            output: entry.row,
        });
    }
    Ok(rows)
}

/// Per-turn evidence only, never serialized as an authority to write.
#[derive(Clone, Default)]
pub struct ReviewBaseline(BTreeMap<PathBuf, PriorFile>);

#[derive(Clone)]
enum PriorFile {
    Missing,
    Content(String),
    Unknown,
}

const REVIEW_DIGEST_LIMIT: u64 = 64 * 1024 * 1024;

pub fn readable_declaration(root: &Path, path: &Path) -> bool {
    within(root, path) && readable(path)
}

impl ReviewBaseline {
    pub fn track(&mut self, root: &Path, paths: &[PathBuf]) {
        self.0.retain(|path, _| paths.contains(path));
        for path in paths.iter().take(20) {
            if self.0.contains_key(path)
                || !path.strip_prefix(root).is_ok_and(|p| {
                    p.components()
                        .all(|c| matches!(c, std::path::Component::Normal(_)))
                })
            {
                continue;
            }
            let prior = match fs::symlink_metadata(path) {
                Err(e) if e.kind() == io::ErrorKind::NotFound => PriorFile::Missing,
                Ok(meta) if meta.is_file() => file_digest(root, path, REVIEW_DIGEST_LIMIT)
                    .map_or(PriorFile::Unknown, PriorFile::Content),
                _ => PriorFile::Unknown,
            };
            self.0.insert(path.clone(), prior);
        }
    }

    fn changed(&self, root: &Path, path: &Path) -> bool {
        match self.0.get(path) {
            Some(PriorFile::Missing) => true,
            Some(PriorFile::Content(original)) => file_digest(root, path, REVIEW_DIGEST_LIMIT)
                .is_some_and(|digest| digest != *original),
            _ => false,
        }
    }
}

/// Keep observed deliverables attached to their original reply across later turns.
/// Inspect only explicitly declared, non-refused paths, never the workspace.
/// Files changed since the turn started stay display hints, never verified
/// receipts. Returns the declared paths observed changing during the turn.
pub fn publish_review(
    folder: &Path,
    cwd: &Path,
    session: &str,
    prompt: &str,
    candidates: &[PathBuf],
    baseline: &ReviewBaseline,
) -> io::Result<Vec<PathBuf>> {
    if candidates.is_empty() {
        return Ok(Vec::new());
    }
    let root = dunce::canonicalize(cwd)?;
    let mut rows: Vec<JournalRow> = Vec::new();
    let mut observed = Vec::new();
    for path in candidates.iter().take(20) {
        if rows.iter().any(|entry| entry.row.path == *path)
            || is_input(session, path)
            || !path.strip_prefix(&root).is_ok_and(|relative| {
                relative
                    .components()
                    .all(|c| matches!(c, std::path::Component::Normal(_)))
            })
        {
            continue;
        }
        let Some((size, modified)) = stamp(&root, path) else {
            continue;
        };
        if size == 0 {
            continue;
        }
        let Some(id) = identity(path) else { continue };
        if !readable(path) || identity(path).as_ref() != Some(&id) {
            continue;
        }
        if !baseline.changed(&root, path) || identity(path).as_ref() != Some(&id) {
            continue;
        }
        observed.push(path.clone());
        rows.push(JournalRow {
            row: Output {
                path: path.clone(),
                prompt_id: prompt.into(),
                size,
                produced_at: (modified / 1_000_000) as u64,
                removed: false,
            },
            identity: Some(id),
            observed: true,
        });
    }
    merge_review(folder, rows, &[])?;
    Ok(observed)
}

fn merge_review(folder: &Path, updates: Vec<JournalRow>, verified: &[PathBuf]) -> io::Result<()> {
    if updates.is_empty() && verified.is_empty() {
        return Ok(());
    }
    // Serialize only the short read/modify/replace, never file verification.
    static LOCK: Mutex<()> = Mutex::new(());
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut rows = load_file(folder, REVIEW)?;
    let previous_len = rows.len();
    rows.retain(|entry| {
        !verified.contains(&entry.row.path)
            && !updates.iter().any(|new| new.row.path == entry.row.path)
    });
    if updates.is_empty() && rows.len() == previous_len {
        return Ok(());
    }
    rows.extend(updates);
    rows.drain(0..rows.len().saturating_sub(MAX_ROWS));
    // Bound both the number of hints and the serialized size for long paths.
    let mut bytes = serde_json::to_vec(&rows)?;
    if bytes.len() > MAX_BYTES as usize {
        let mut excess = bytes.len() - MAX_BYTES as usize;
        let mut start = 0;
        while excess > 0 && start + 1 < rows.len() {
            excess = excess.saturating_sub(serde_json::to_vec(&rows[start])?.len() + 1);
            start += 1;
        }
        if excess > 0 {
            return Err(io::Error::other("待核实记录过大"));
        }
        bytes = serde_json::to_vec(&rows[start..])?;
    }
    fs::create_dir_all(folder)?;
    let mut temp = tempfile::NamedTempFile::new_in(folder)?;
    io::Write::write_all(&mut temp, &bytes)?;
    temp.persist(folder.join(REVIEW))?;
    Ok(())
}

pub struct Observation {
    root: PathBuf,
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
        Ok(Self { root, before })
    }
    pub fn publish(self, folder: &Path, prompt: &str) -> io::Result<()> {
        self.publish_written(folder, prompt, &[]).map(|_| ())
    }

    /// Only the runtime supplies successfully executed workspace write targets.
    /// A proposed plan or a path appearing in conversation is not evidence.
    pub fn publish_written(
        self,
        folder: &Path,
        prompt: &str,
        written: &[PathBuf],
    ) -> io::Result<Vec<PathBuf>> {
        self.publish_inner(folder, prompt, written, None)
    }

    pub fn publish_bound(
        self,
        folder: &Path,
        prompt: &str,
        written: &[PathBuf],
        hashes: &BTreeMap<PathBuf, String>,
    ) -> io::Result<Vec<PathBuf>> {
        self.publish_inner(folder, prompt, written, Some(hashes))
    }

    fn publish_inner(
        mut self,
        folder: &Path,
        prompt: &str,
        written: &[PathBuf],
        hashes: Option<&BTreeMap<PathBuf, String>>,
    ) -> io::Result<Vec<PathBuf>> {
        // The caller supplies confirmed, non-refused write targets. Ambient
        // changes (including in Tasks/<uuid>) have no trustworthy author.
        self.before.retain(|path, _| written.contains(path));
        let after = snapshot(&self.root, written);
        let mut changes = Vec::new();
        for (path, &(size, time)) in &after {
            if self.before.get(path) == after.get(path) {
                continue;
            }
            let bound_identity = identity(path);
            let mismatched = hashes.is_some_and(|m| {
                !m.get(path)
                    .is_some_and(|hash| matches_write(&self.root, path, hash))
            });
            changes.push(JournalRow {
                row: Output {
                    path: path.clone(),
                    prompt_id: prompt.into(),
                    size,
                    produced_at: (time / 1_000_000) as u64,
                    removed: mismatched
                        || bound_identity.is_none()
                        || !readable(path)
                        || stamp(&self.root, path) != after.get(path).copied()
                        || identity(path) != bound_identity,
                },
                identity: bound_identity,
                observed: false,
            });
        }
        for p in self.before.keys().filter(|p| !after.contains_key(*p)) {
            changes.push(JournalRow {
                row: Output {
                    path: p.clone(),
                    prompt_id: prompt.into(),
                    size: 0,
                    produced_at: 0,
                    removed: true,
                },
                identity: None,
                observed: false,
            });
        }
        if changes.is_empty() {
            return Ok(Vec::new());
        }
        let mut rows = load(folder)?;
        let mut verified = Vec::new();
        for change in &mut changes {
            if !change.row.removed {
                change.row.removed = identity(&change.row.path) != change.identity;
                if !change.row.removed {
                    verified.push(change.row.path.clone());
                }
            }
        }
        rows.retain(|r| !changes.iter().any(|other| other.row.path == r.row.path));
        rows.extend(changes);
        rows.drain(0..rows.len().saturating_sub(MAX_ROWS));
        let mut temp = tempfile::NamedTempFile::new_in(folder)?;
        serde_json::to_writer(&mut temp, &rows)?;
        if temp.as_file().metadata()?.len() > MAX_BYTES {
            return Err(io::Error::other("交付记录过大"));
        }
        temp.persist(folder.join(JOURNAL))?;
        // Only a committed, verified write resolves a previous hint. Failure
        // to clean up display metadata must not invalidate the real receipt.
        if let Err(error) = merge_review(folder, Vec::new(), &verified) {
            tracing::warn!(%error, "Could not clear verified output review");
        }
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
        let output = dunce::canonicalize(&workspace).unwrap().join("summary.txt");
        let before = Observation::begin(&workspace, &[]).unwrap();
        fs::write(&output, "one").unwrap();
        fs::write(workspace.join("script.py"), "print(1)").unwrap();
        before
            .publish_written(tmp.path(), "first", std::slice::from_ref(&output))
            .unwrap();
        let rows = list(tmp.path(), &workspace).unwrap();
        assert_eq!(rows.len(), 1);
        assert!(!rows[0].removed);
        let before = Observation::begin(&workspace, &[]).unwrap();
        fs::write(&output, "revised").unwrap();
        before
            .publish_written(tmp.path(), "edit", std::slice::from_ref(&output))
            .unwrap();
        let rows = list(tmp.path(), &workspace).unwrap();
        assert_eq!(rows[0].prompt_id, "edit");
        assert_eq!(rows[0].size, 7);
        fs::remove_file(output).unwrap();
        assert!(list(tmp.path(), &workspace).unwrap()[0].removed);
    }

    #[test]
    fn ambient_task_changes_are_not_output_evidence_and_json_needs_valid_eof() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp
            .path()
            .join("Tasks")
            .join(uuid::Uuid::now_v7().to_string());
        fs::create_dir_all(&root).unwrap();
        let file = root.join("report.json");
        let observation = Observation::begin(&root, std::slice::from_ref(&file)).unwrap();
        fs::write(&file, "{}").unwrap();
        assert!(
            observation
                .publish_written(tmp.path(), "p", &[])
                .unwrap()
                .is_empty()
        );
        assert!(list(tmp.path(), &root).unwrap().is_empty());
        let large = format!("{{}}{}", " ".repeat(MAX_BYTES as usize));
        fs::write(&file, &large).unwrap();
        assert!(readable(&file));
        fs::write(&file, format!("{large}invalid")).unwrap();
        assert!(!readable(&file));
    }

    #[test]
    fn json_checks_nested_strings_and_keys_even_with_a_matching_write_hash() {
        use sha2::{Digest, Sha256};
        let tmp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(tmp.path()).unwrap();
        let path = root.join("report.json");
        for data in [
            b"{\"label\":\"\xff\"}".as_slice(),
            b"{\"\xff\":1}",
            br#"{"nested":[{"label":"\uD800"}]}"#,
            br#"{"\uDC00":null}"#,
            br#"{"value":"\uD800\uD800"}"#,
            br#"[1e500]"#,
        ] {
            fs::write(&path, data).unwrap();
            let verified = Observation::begin(&root, &[])
                .unwrap()
                .publish_bound(
                    &root,
                    "invalid",
                    std::slice::from_ref(&path),
                    &BTreeMap::from([(path.clone(), format!("{:x}", Sha256::digest(data)))]),
                )
                .unwrap();
            assert!(verified.is_empty(), "{data:?}");
            publish_review(
                &root,
                &root,
                "s",
                "invalid",
                std::slice::from_ref(&path),
                &ReviewBaseline::default(),
            )
            .unwrap();
            assert!(load_file(&root, REVIEW).unwrap().is_empty());
        }
        let mut valid = r#"{"标题":["\uD83D\uDE00",true,null,0,-2,1.25,{}]}"#
            .as_bytes()
            .to_vec();
        valid.resize(JSON_VALIDATION_BYTES as usize, b' ');
        fs::write(&path, &valid).unwrap();
        assert!(readable(&path));
        valid.push(b' ');
        fs::write(&path, valid).unwrap();
        assert!(!readable(&path));
    }

    #[test]
    fn review_candidates_are_never_verified_and_expire_on_replacement() {
        let tmp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(tmp.path()).unwrap();
        let path = root.join("report.csv");
        let mut baseline = ReviewBaseline::default();
        baseline.track(&root, std::slice::from_ref(&path));
        fs::write(&path, "col1,col2").unwrap();
        let publish = || {
            publish_review(
                &root,
                &root,
                "s",
                "p",
                std::slice::from_ref(&path),
                &baseline,
            )
            .unwrap();
        };
        let inputs = bind_inputs("s", &[path.to_string_lossy().into_owned()]);
        publish();
        assert!(list_for_display(&root, &root).unwrap().is_empty());
        drop(inputs);
        publish();
        assert!(list(&root, &root).unwrap().is_empty());
        let visible = list_for_display(&root, &root).unwrap();
        assert_eq!(visible.len(), 1);
        assert!(visible[0].pending_verification);
        assert_eq!(visible[0].source, OutputSource::Observation);
        fs::write(&path, "replacement").unwrap();
        let changed = list_for_display(&root, &root).unwrap();
        assert!(changed[0].output.removed && changed[0].pending_verification);
        fs::remove_file(&path).unwrap();
        publish();
        let missing = list_for_display(&root, &root).unwrap();
        assert!(missing[0].output.removed && missing[0].pending_verification);
        assert_eq!(missing[0].output.size, 0);
        publish_review(&root, &root, "s", "next", &[], &ReviewBaseline::default()).unwrap();
        let retained = list_for_display(&root, &root).unwrap();
        assert_eq!(retained.len(), 1);
        assert_eq!(retained[0].output, missing[0].output);
    }

    #[test]
    fn only_files_changed_during_the_turn_become_displayable_deliverables() {
        let tmp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(tmp.path()).unwrap();
        let path = root.join("report.png");
        fs::write(&path, "png").unwrap();
        let mut baseline = ReviewBaseline::default();
        baseline.track(&root, std::slice::from_ref(&path));
        let modified = fs::metadata(&path).unwrap().modified().unwrap();
        let publish = |baseline: &ReviewBaseline| {
            publish_review(
                &root,
                &root,
                "s",
                "turn",
                std::slice::from_ref(&path),
                baseline,
            )
            .unwrap()
        };
        assert!(publish(&baseline).is_empty());
        // A metadata refresh alone is not evidence of a changed deliverable.
        fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(modified - std::time::Duration::from_secs(2))
            .unwrap();
        assert!(publish(&baseline).is_empty());
        assert!(list_for_display(&root, &root).unwrap().is_empty());
        fs::write(&path, "new").unwrap();
        fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(modified)
            .unwrap();
        baseline.track(&root, std::slice::from_ref(&path));
        assert_eq!(publish(&baseline), vec![path.clone()]);
        let visible = list_for_display(&root, &root).unwrap();
        assert_eq!(visible.len(), 1);
        assert!(visible[0].pending_verification && !visible[0].output.removed);
        let wire = serde_json::to_value(&visible[0]).unwrap();
        assert_eq!(wire["source"], "observation");
        assert_eq!(wire["pendingVerification"], true);
        assert!(list(&root, &root).unwrap().is_empty());
        fs::write(&path, "replacement").unwrap();
        let changed = list_for_display(&root, &root).unwrap();
        assert!(changed[0].pending_verification && changed[0].output.removed);

        let missing = root.join("missing.png");
        assert!(
            publish_review(
                &root,
                &root,
                "s",
                "turn",
                std::slice::from_ref(&missing),
                &baseline,
            )
            .unwrap()
            .is_empty()
        );
        assert!(
            list_for_display(&root, &root)
                .unwrap()
                .iter()
                .all(|row| row.output.path != missing)
        );
    }

    #[test]
    fn legacy_unobserved_review_rows_are_not_displayed() {
        let tmp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(tmp.path()).unwrap();
        let path = root.join("legacy.csv");
        fs::write(&path, "col1,col2").unwrap();
        let legacy = JournalRow {
            row: Output {
                path: path.clone(),
                prompt_id: "legacy".into(),
                size: 9,
                produced_at: 1,
                removed: false,
            },
            identity: identity(&path),
            observed: false,
        };
        fs::write(root.join(REVIEW), serde_json::to_vec(&[legacy]).unwrap()).unwrap();
        assert!(list_for_display(&root, &root).unwrap().is_empty());
    }

    #[test]
    fn reviews_survive_unrelated_turns_and_only_verified_writes_resolve_them() {
        let tmp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(tmp.path()).unwrap();
        let a = root.join("a.csv");
        let b = root.join("b.csv");
        let mut baseline = ReviewBaseline::default();
        baseline.track(&root, &[a.clone(), b.clone()]);
        fs::write(&a, "pending").unwrap();
        fs::write(&b, "pending").unwrap();
        let publish = |id, paths: &[PathBuf]| {
            publish_review(&root, &root, "s", id, paths, &baseline).unwrap();
        };
        publish("first", std::slice::from_ref(&a));
        publish("chat", &[]);
        publish("second", &[b.clone(), b.clone()]);
        let visible = list_for_display(&root, &root).unwrap();
        assert_eq!(visible.len(), 2);
        assert!(visible.iter().all(|row| row.pending_verification));
        assert_eq!(visible[0].output.prompt_id, "first");
        assert_eq!(visible[1].output.prompt_id, "second");
        assert!(list(&root, &root).unwrap().is_empty());

        publish("retry", std::slice::from_ref(&a));
        let write = || Observation::begin(&root, &[]).unwrap();
        write()
            .publish_bound(&root, "failed", std::slice::from_ref(&a), &BTreeMap::new())
            .unwrap();
        let pending = load_file(&root, REVIEW).unwrap();
        assert_eq!(pending.len(), 2);
        assert_eq!(pending[1].row.prompt_id, "retry");
        write()
            .publish_written(&root, "success", std::slice::from_ref(&a))
            .unwrap();
        let visible = list_for_display(&root, &root).unwrap();
        assert_eq!(visible.len(), 2);
        assert_eq!(visible[0].output.prompt_id, "success");
        assert!(!visible[0].pending_verification);
        assert_eq!(visible[1].output.path, b);
        assert_eq!(visible[0].source, OutputSource::Receipt);
        assert!(visible[1].pending_verification);
        assert_eq!(visible[1].source, OutputSource::Observation);
        assert_eq!(list(&root, &root).unwrap().len(), 1);
    }

    #[test]
    fn review_history_evicts_oldest_hints_first() {
        let tmp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(tmp.path()).unwrap();
        let paths = (0..=MAX_ROWS)
            .map(|i| root.join(format!("{i}.csv")))
            .collect::<Vec<_>>();
        let mut baseline = ReviewBaseline::default();
        for batch in paths.chunks(20) {
            baseline.track(&root, batch);
            for path in batch {
                fs::write(path, "x").unwrap();
            }
            publish_review(&root, &root, "s", "prompt", batch, &baseline).unwrap();
        }
        let rows = load_file(&root, REVIEW).unwrap();
        assert_eq!(rows.len(), MAX_ROWS);
        assert_eq!(rows.first().unwrap().row.path, paths[1]);
        assert_eq!(rows.last().unwrap().row.path, paths[MAX_ROWS]);

        baseline.track(&root, &paths[..2]);
        for path in &paths[..2] {
            fs::write(path, "updated").unwrap();
        }
        let long_id = "p".repeat(MAX_BYTES as usize / 2);
        publish_review(&root, &root, "s", &long_id, &paths[..2], &baseline).unwrap();
        let rows = load_file(&root, REVIEW).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].row.path, paths[1]);
        assert!(fs::metadata(root.join(REVIEW)).unwrap().len() <= MAX_BYTES);
    }

    #[test]
    fn shared_projects_only_register_requested_outputs() {
        let tmp = tempfile::tempdir().unwrap();
        let output = dunce::canonicalize(tmp.path()).unwrap().join("final.txt");
        let before = Observation::begin(tmp.path(), std::slice::from_ref(&output)).unwrap();
        fs::write(tmp.path().join("private.txt"), "other work").unwrap();
        fs::write(&output, "done").unwrap();
        before
            .publish_written(tmp.path(), "p", std::slice::from_ref(&output))
            .unwrap();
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
        before
            .publish_written(tmp.path(), "p", std::slice::from_ref(&link))
            .unwrap();
        assert!(list(tmp.path(), &dir).unwrap().is_empty());
    }
}
