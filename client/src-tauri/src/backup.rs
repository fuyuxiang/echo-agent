//! Versioned, streaming backups. Restore is staged and applied before services
//! start, with a rollback journal so an interrupted restore is recoverable.
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    borrow::Cow,
    collections::{BTreeMap, HashSet},
    fs::{self, File},
    io::{Read, Write},
    path::{Component, Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
};
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;
use zip::{write::SimpleFileOptions, ZipArchive, ZipWriter};

pub(crate) mod work;
mod work_projects;
mod work_sessions;

const MAX_MANIFEST_BYTES: u64 = 16 * 1024 * 1024;
const MAX_TOTAL: u64 = 8 * 1024 * 1024 * 1024;
const MAX_UI_BYTES: u64 = 8 * 1024 * 1024;
const MAX_UI_ARCHIVE_BYTES: u64 = 32 * 1024 * 1024;
const LEGACY_UI_DIR: &str = "legacy-workspace-archive";
const RECOVERY_UI_DIR: &str = "ui-recovery";
const RESTORED_UI: &str = "restore-ui.json";
pub(crate) const PORTABLE_ARTIFACTS: &str = "restored-artifacts";
const MAX_PORTABLE_ARTIFACTS: usize = 64;
const MAX_PORTABLE_FILE_BYTES: u64 = 256 * 1024 * 1024;
const FILES: &[&str] = &[
    "echoagent-projects.json",
    "echoagent-state.json",
    "echoagent-automations.json",
    "echoagent-automation-records.json",
    "echoagent-notifications.json",
    "echoagent-teams.json",
    "collaboration.sqlite",
    crate::legacy_workspace::LEASE_FILE,
    "coding-external-tool-leases.recoveries.jsonl",
    crate::desktop_preferences::BACKUP_ENTRY,
    crate::assistant::BACKUP_ENTRY,
];
const DIRS: &[&str] = &[
    "knowledge-traces",
    "automation-terminal-outbox",
    "session-artifacts",
    PORTABLE_ARTIFACTS,
    "document-workspaces",
    "sessions",
    "memory",
    "group-memory",
    "projects",
    "meetings",
    crate::legacy_workflow_skills::DIRECTORY,
    "coding",
    "clipboard-images",
    LEGACY_UI_DIR,
    RECOVERY_UI_DIR,
];
pub const UI_KEYS: &[&str] = &[
    "echoagent.projects",
    "echoagent.drafts.v1",
    "echoagent.side-chats.v1",
    "echoagent.recovery-session.v1",
    "echoagent.group-drafts.v1",
    "echoagent.group-read.v1",
    "echoagent.group-outbox.v1",
    "echoagent.outbox.v1",
    "echoagent.group-read.v3",
    "echoagent.draft-attachments.v1",
    "echoagent.draft-reply-quotes.v1",
    "echoagent.task-artifacts.v1",
    "echo.meeting-drafts.v1",
    "echo.meeting-drafts.v1.recovery",
    "echoagent.usage",
    "echoagent.quota",
    "echoagent.usage-snapshots.v1",
    "echoagent.theme",
    "echoagent.fontSize",
];
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    name: String,
    bytes: u64,
    sha256: String,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    version: u32,
    created_at: String,
    files: Vec<Entry>,
    ui_state: BTreeMap<String, String>,
    home: String,
    app_data: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    portable_artifacts: BTreeMap<String, String>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    token: String,
    created_at: String,
    file_count: usize,
    total_bytes: u64,
    ui_keys: Vec<String>,
    portable_artifact_count: usize,
}
#[derive(Default)]
pub struct BackupState(Mutex<Option<(String, PathBuf)>>, AtomicBool);

struct RestoreOperation<'a> {
    flag: &'a AtomicBool,
    release: bool,
}

impl<'a> RestoreOperation<'a> {
    fn begin(flag: &'a AtomicBool) -> Result<Self, String> {
        if flag
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return Err("备份恢复正在进行，请稍候".into());
        }
        Ok(Self {
            flag,
            release: true,
        })
    }

    fn keep_until_restart(mut self) {
        self.release = false;
    }
}

impl Drop for RestoreOperation<'_> {
    fn drop(&mut self) {
        if self.release {
            self.flag.store(false, Ordering::Release);
        }
    }
}

/// Create the pending file without replacing another restore. Keep the
/// validated candidate intact until restart has actually been scheduled.
fn stage_restore_candidate(source: &Path, pending: &Path) -> Result<(), String> {
    match fs::hard_link(source, pending) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            Err("已有待恢复备份，不能覆盖；请先处理或重启应用".into())
        }
        Err(_) => {
            let parent = pending.parent().ok_or("备份恢复目录无效")?;
            let mut copy = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
            copy_hash(
                File::open(source).map_err(|e| e.to_string())?,
                &mut copy,
                MAX_TOTAL,
            )?;
            copy.as_file().sync_all().map_err(|e| e.to_string())?;
            crate::paths::harden_private_file(copy.path())?;
            copy.persist_noclobber(pending)
                .map_err(|e| format!("无法准备恢复备份（不会覆盖已有文件）：{e}"))?;
            Ok(())
        }
    }
}
impl Drop for BackupState {
    fn drop(&mut self) {
        if let Ok(candidate) = self.0.get_mut() {
            if let Some((_, path)) = candidate.take() {
                let _ = fs::remove_file(path);
            }
        }
    }
}

fn source_path(home: &Path, app_data: &Path, name: &str) -> PathBuf {
    if let Some(name) = name.strip_prefix("desktop/") {
        app_data.join(name)
    } else if name == "clipboard-images" || name.starts_with("clipboard-images/") {
        app_data.join(name)
    } else {
        home.join(name)
    }
}

fn workflow_backup_path(name: &str) -> Option<(&str, Option<&str>)> {
    let (key, tail) = name.strip_prefix("workflow-library/")?.split_once('/')?;
    if key.len() != 64 || !key.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    if tail == "library.json" {
        return Some((key, None));
    }
    let id = tail
        .strip_prefix("skills/echo-workflow-")?
        .strip_suffix("/SKILL.md")?;
    (id.len() == 36 && uuid::Uuid::parse_str(id).is_ok()).then_some((key, Some(id)))
}

fn workflow_backup_key(cwd: &str) -> String {
    echo_agent_core::prompt::skills::workflow_skill_dir(Path::new(""), Path::new(cwd))
        .file_name()
        .expect("workflow directory contains a workspace key")
        .to_string_lossy()
        .into_owned()
}

pub(crate) fn portable_artifact_entry(name: &str) -> bool {
    let Some((id, file)) = name
        .strip_prefix(PORTABLE_ARTIFACTS)
        .and_then(|tail| tail.strip_prefix('/'))
        .and_then(|tail| tail.split_once('/'))
    else {
        return false;
    };
    uuid::Uuid::parse_str(id).is_ok()
        && file.starts_with("file-")
        && !file.contains(['/', '\\', ':', '<', '>', '"', '|', '?', '*'])
        && !file.ends_with(['.', ' '])
        && !file.chars().any(char::is_control)
        && file.len() <= 240
}

fn allowed(name: &str) -> bool {
    if name.contains('\\')
        || name.len() > 4096
        || name.split('/').any(|part| {
            part.is_empty()
                || part == "."
                || part == ".."
                || part.contains(':')
                || part.chars().any(char::is_control)
        })
    {
        return false;
    }
    let path = Path::new(name);
    let parts: Vec<_> = path.components().collect();
    if parts.is_empty()
        || parts
            .iter()
            .any(|part| !matches!(part, Component::Normal(_)))
    {
        return false;
    }
    if let Some(record) = name.split_once('/').and_then(|(directory, record)| {
        ["document-workspaces", LEGACY_UI_DIR, RECOVERY_UI_DIR]
            .contains(&directory)
            .then_some(record)
    }) {
        return record
            .strip_suffix(".json")
            .is_some_and(|id| id.len() == 64 && id.bytes().all(|byte| byte.is_ascii_hexdigit()));
    }
    if path.starts_with(crate::legacy_workflow_skills::DIRECTORY) {
        return workflow_backup_path(name).is_some();
    }
    if path.starts_with(PORTABLE_ARTIFACTS) {
        return portable_artifact_entry(name);
    }
    FILES.contains(&name) || (parts.len() > 1 && DIRS.iter().any(|dir| path.starts_with(dir)))
}

fn is_legacy_ui_key(key: &str) -> bool {
    matches!(
        key,
        "echo-coding-workspaces" | "echo-coding-active-cwd" | "echo-coding-archive-v1"
    ) || [
        "echo-coding-intent-v1:",
        "echo-coding-hot-exit-v1:task-draft:",
        "echo-coding-hot-exit-v1:task-context:",
        "echo-coding-followup-v1:",
        "echo-coding-plan-v1:",
    ]
    .iter()
    .any(|prefix| key.starts_with(prefix))
}

fn validate_ui_snapshot(
    records: &BTreeMap<String, String>,
    legacy_only: bool,
    limit: u64,
) -> Result<Vec<u8>, String> {
    let allowed = |key: &str| {
        is_legacy_ui_key(key)
            || if legacy_only {
                key == "echoagent.outbox.v1"
            } else {
                UI_KEYS.contains(&key)
            }
    };
    let bytes = serde_json::to_vec(records).map_err(|error| error.to_string())?;
    if records.keys().any(|key| !allowed(key)) || bytes.len() as u64 > limit {
        return Err("界面备份范围或大小无效".into());
    }
    Ok(bytes)
}

fn validate(manifest: &Manifest) -> Result<(), String> {
    if manifest.version != 1 || manifest.files.len() > 100_000 {
        return Err("不支持的备份版本或文件过多".into());
    }
    let mut seen = HashSet::new();
    let mut total = 0u64;
    for entry in &manifest.files {
        if !allowed(&entry.name) || !seen.insert(&entry.name) || entry.sha256.len() != 64 {
            return Err("备份包含无效或重复路径".into());
        }
        total = total.checked_add(entry.bytes).ok_or("备份大小溢出")?;
        if total > MAX_TOTAL {
            return Err("备份超过 8GB 恢复上限".into());
        }
    }
    if manifest.portable_artifacts.len() > MAX_PORTABLE_ARTIFACTS
        || manifest.portable_artifacts.iter().any(|(original, entry)| {
            original.len() > 4096
                || original.chars().any(char::is_control)
                || !portable_artifact_entry(entry)
                || !seen.contains(entry)
        })
    {
        return Err("备份中的外部成果清单无效".into());
    }
    validate_ui_snapshot(&manifest.ui_state, false, MAX_UI_BYTES)?;
    Ok(())
}
fn copy_hash(
    mut input: impl Read,
    mut output: impl Write,
    limit: u64,
) -> Result<(u64, String), String> {
    let mut buffer = [0u8; 64 * 1024];
    let mut size = 0u64;
    let mut hash = Sha256::new();
    loop {
        let count = input.read(&mut buffer).map_err(|e| e.to_string())?;
        if count == 0 {
            break;
        }
        size += count as u64;
        if size > limit {
            return Err("文件大小超出备份清单或上限".into());
        }
        hash.update(&buffer[..count]);
        output
            .write_all(&buffer[..count])
            .map_err(|e| e.to_string())?;
    }
    Ok((size, format!("{:x}", hash.finalize())))
}
fn backup_sources(home: &Path, app_data: &Path) -> Result<Vec<(&'static str, PathBuf)>, String> {
    let mut sources = Vec::new();
    let mut linked = Vec::new();
    for &name in FILES.iter().chain(DIRS.iter()) {
        let path = source_path(home, app_data, name);
        match fs::symlink_metadata(&path) {
            Ok(metadata) if crate::paths::is_link_or_reparse_point(&metadata) => linked.push(name),
            Ok(_) => sources.push((name, path)),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(format!("无法读取备份数据 {name}：{error}")),
        }
    }
    if !linked.is_empty() {
        return Err(format!(
            "无法备份链接中的应用数据（{}）。请将数据移回应用数据目录后重试。",
            linked.join("、")
        ));
    }
    Ok(sources)
}

#[cfg(test)]
fn export(
    home: &Path,
    app_data: &Path,
    destination: &Path,
    ui_state: BTreeMap<String, String>,
) -> Result<(), String> {
    export_with_artifacts(home, app_data, destination, ui_state, &[])
}

fn validate_export_size(manifest_bytes: u64, archive_bytes: u64) -> Result<(), String> {
    if manifest_bytes > MAX_MANIFEST_BYTES {
        return Err("备份清单过大".into());
    }
    if archive_bytes > MAX_TOTAL {
        return Err("备份文件过大".into());
    }
    Ok(())
}

fn export_with_artifacts(
    home: &Path,
    app_data: &Path,
    destination: &Path,
    ui_state: BTreeMap<String, String>,
    artifacts: &[PathBuf],
) -> Result<(), String> {
    let mut manifest = Manifest {
        version: 1,
        created_at: chrono::Utc::now().to_rfc3339(),
        files: vec![],
        ui_state,
        home: home.to_string_lossy().into_owned(),
        app_data: app_data.to_string_lossy().into_owned(),
        portable_artifacts: BTreeMap::new(),
    };
    validate(&manifest)?;
    let sources = backup_sources(home, app_data)?;
    let mut temporary =
        tempfile::NamedTempFile::new_in(destination.parent().ok_or("保存位置无效")?)
            .map_err(|e| e.to_string())?;
    let previous_archive = match fs::symlink_metadata(destination) {
        Ok(metadata) if metadata.is_file() => {
            Some(destination.canonicalize().map_err(|e| e.to_string())?)
        }
        _ => None,
    };
    let outputs = [
        Some(temporary.path().canonicalize().map_err(|e| e.to_string())?),
        previous_archive,
    ];
    let mut zip = ZipWriter::new(temporary.as_file_mut());
    let options = SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated)
        .unix_permissions(0o600);
    let mut total = 0;
    for (root, source) in sources {
        for file in walkdir::WalkDir::new(&source)
            .follow_links(false)
            .follow_root_links(false)
        {
            let file = file.map_err(|e| e.to_string())?;
            if file.depth() == 0 && file.file_type().is_symlink() {
                return Err(format!("备份期间应用数据位置发生变化：{root}。请重试。"));
            }
            if !file.file_type().is_file() {
                continue;
            }
            // A save dialog can select a folder included in the backup.
            // Skip both the live writer and the archive being replaced.
            if outputs.iter().flatten().any(|output| {
                file.path().file_name() == output.file_name()
                    && file.path().canonicalize().is_ok_and(|path| path == *output)
            }) {
                continue;
            }
            let relative = file
                .path()
                .strip_prefix(&source)
                .map_err(|e| e.to_string())?;
            let name = if relative.as_os_str().is_empty() {
                root.to_string()
            } else {
                Path::new(root)
                    .join(relative)
                    .to_string_lossy()
                    .replace('\\', "/")
            };
            if project_conversation_entry(&name, "conversation.sqlite-journal") {
                continue;
            }
            if !allowed(&name) {
                if [
                    "document-workspaces",
                    LEGACY_UI_DIR,
                    RECOVERY_UI_DIR,
                    crate::legacy_workflow_skills::DIRECTORY,
                ]
                .contains(&root)
                {
                    // Only committed identity-named records belong in the backup.
                    continue;
                }
                return Err("备份路径超出数据范围".into());
            }
            zip.start_file(&name, options).map_err(|e| e.to_string())?;
            // Read a consistent SQLite snapshot, including committed WAL data.
            // Copying the live main file alone can lose the latest messages.
            let sqlite_snapshot = if name == "collaboration.sqlite"
                || project_conversation_entry(&name, "conversation.sqlite")
            {
                let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
                // SQLite propagates NOFOLLOW to VACUUM INTO. The system temp
                // directory can be exposed through /var on macOS.
                let destination = dir
                    .path()
                    .canonicalize()
                    .map_err(|e| e.to_string())?
                    .join("snapshot.sqlite");
                let parent = file.path().parent().ok_or("备份数据库路径无效")?;
                let safe_path = parent
                    .canonicalize()
                    .map_err(|e| e.to_string())?
                    .join(file.file_name());
                let connection = rusqlite::Connection::open_with_flags(
                    safe_path,
                    rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY
                        | rusqlite::OpenFlags::SQLITE_OPEN_NOFOLLOW,
                )
                .map_err(|e| e.to_string())?;
                connection
                    .busy_timeout(std::time::Duration::from_secs(3))
                    .map_err(|e| e.to_string())?;
                connection
                    .execute("VACUUM INTO ?1", [destination.to_string_lossy().as_ref()])
                    .map_err(|e| e.to_string())?;
                Some((dir, destination))
            } else {
                None
            };
            let (bytes, sha256) = if name == crate::desktop_preferences::BACKUP_ENTRY {
                let portable = crate::desktop_preferences::backup_payload(file.path())?;
                copy_hash(portable.as_slice(), &mut zip, MAX_TOTAL - total)?
            } else if name == crate::assistant::BACKUP_ENTRY {
                let portable = crate::assistant::portable_preferences(file.path())?;
                copy_hash(portable.as_slice(), &mut zip, MAX_TOTAL - total)?
            } else {
                let path = sqlite_snapshot
                    .as_ref()
                    .map(|(_, path)| path.as_path())
                    .unwrap_or(file.path());
                copy_hash(
                    File::open(path).map_err(|e| e.to_string())?,
                    &mut zip,
                    MAX_TOTAL - total,
                )?
            };
            total += bytes;
            manifest.files.push(Entry {
                name,
                bytes,
                sha256,
            });
        }
    }
    for source in artifacts {
        if outputs.iter().flatten().any(|output| output == source) {
            return Err("备份保存位置与所选成果相同，请选择另一个保存位置".into());
        }
        let basename = source
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or("所选成果文件名无效")?;
        let name = portable_filename(basename);
        let name = format!("{PORTABLE_ARTIFACTS}/{}/{}", uuid::Uuid::now_v7(), name);
        let input = crate::shell_fs::open_regular_file_no_follow(source)?;
        zip.start_file(&name, options).map_err(|e| e.to_string())?;
        let (bytes, sha256) = copy_hash(
            input,
            &mut zip,
            MAX_PORTABLE_FILE_BYTES.min(MAX_TOTAL - total),
        )
        .map_err(|error| format!("备份成果 {basename} 失败：{error}"))?;
        total += bytes;
        manifest.portable_artifacts.insert(
            portable_source_key(&source.to_string_lossy()).into_owned(),
            name.clone(),
        );
        manifest.files.push(Entry {
            name,
            bytes,
            sha256,
        });
    }
    validate(&manifest)?;
    zip.start_file("manifest.json", options)
        .map_err(|e| e.to_string())?;
    let body = serde_json::to_vec(&manifest).map_err(|e| e.to_string())?;
    validate_export_size(body.len() as u64, 0)?;
    zip.write_all(&body).map_err(|e| e.to_string())?;
    zip.finish().map_err(|e| e.to_string())?;
    validate_export_size(
        body.len() as u64,
        temporary
            .as_file()
            .metadata()
            .map_err(|e| e.to_string())?
            .len(),
    )?;
    temporary.as_file().sync_all().map_err(|e| e.to_string())?;
    crate::paths::replace_file_atomically(temporary.path(), destination)?;
    Ok(())
}

fn portable_filename(basename: &str) -> String {
    let mut name = String::from("file-");
    let (stem, extension) = basename
        .rsplit_once('.')
        .filter(|(stem, ext)| {
            !stem.is_empty()
                && !ext.is_empty()
                && ext.len() <= 32
                && ext.chars().all(|ch| ch.is_ascii_alphanumeric())
        })
        .map_or((basename, ""), |(stem, _)| (stem, &basename[stem.len()..]));
    for ch in stem.chars() {
        let ch = if ch.is_control() || ['/', '\\', ':', '<', '>', '"', '|', '?', '*'].contains(&ch)
        {
            '_'
        } else {
            ch
        };
        if name.len() + ch.len_utf8() + extension.len() > 225 {
            break;
        }
        name.push(ch);
    }
    name.push_str(extension);
    name.trim_end_matches(['.', ' ']).to_owned()
}

fn portable_source_key(value: &str) -> Cow<'_, str> {
    let Some(path) = value.strip_prefix(r"\\?\") else {
        return Cow::Borrowed(value);
    };
    match path.strip_prefix(r"UNC\") {
        Some(share) => format!(r"\\{share}").into(),
        None => Cow::Borrowed(path),
    }
}

fn windows_archive_path(value: &str) -> bool {
    value.as_bytes().get(1) == Some(&b':') || value.starts_with("\\\\") || value.starts_with("//")
}

// Resolve archive paths without consulting the destination machine's filesystem.
// Windows archive paths must compare the same whether restored on Windows or Unix.
fn portable_path_identity(path: &str, cwd: Option<&str>) -> Option<String> {
    let path = portable_source_key(path);
    let windows = windows_archive_path(&path)
        || (!path.starts_with('/') && cwd.is_some_and(windows_archive_path));
    let path = if windows {
        path.replace('\\', "/")
    } else {
        path.into_owned()
    };
    let absolute = if path.starts_with('/') || (windows && path.as_bytes().get(1..3) == Some(b":/"))
    {
        path
    } else {
        if path.is_empty() || (windows && path.contains(':')) {
            return None;
        }
        let base = portable_path_identity(cwd?, None)?;
        format!("{}/{path}", base.trim_end_matches('/'))
    };
    let (mut identity, rest) = if let Some(unc) = absolute.strip_prefix("//").filter(|_| windows) {
        let mut parts = unc.splitn(3, '/');
        let server = parts.next().filter(|value| !value.is_empty())?;
        let share = parts.next().filter(|value| !value.is_empty())?;
        (
            format!("//{server}/{share}/"),
            parts.next().unwrap_or_default(),
        )
    } else if windows && absolute.as_bytes().get(1..3) == Some(b":/") {
        (absolute[..3].to_owned(), &absolute[3..])
    } else {
        ("/".into(), absolute.strip_prefix('/')?)
    };
    let mut components = Vec::new();
    for part in rest.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                components.pop()?;
            }
            normal => components.push(normal),
        }
    }
    identity.push_str(&components.join("/"));
    Some(if windows {
        identity.to_lowercase()
    } else {
        identity
    })
}

fn relink_session_artifacts(
    value: &mut serde_json::Value,
    old_cwd: &str,
    sources: &BTreeMap<String, String>,
    home: &Path,
) {
    let Some(update) = value.pointer_mut("/params/update") else {
        return;
    };
    if !matches!(
        update
            .get("sessionUpdate")
            .and_then(serde_json::Value::as_str),
        Some("tool_call" | "tool_call_update")
    ) {
        return;
    }
    let relink = |value: &mut serde_json::Value| {
        if let Some(entry) = value
            .as_str()
            .and_then(|path| portable_path_identity(path, Some(old_cwd)))
            .and_then(|identity| sources.get(&identity))
        {
            *value = serde_json::Value::String(home.join(entry).to_string_lossy().into_owned());
        }
    };
    if let Some(content) = update
        .get_mut("content")
        .and_then(serde_json::Value::as_array_mut)
    {
        for item in content {
            if item.get("type").and_then(serde_json::Value::as_str) == Some("diff") {
                if let Some(path) = item.get_mut("path") {
                    relink(path);
                }
                if let Some(path) = item.pointer_mut("/diff/path") {
                    relink(path);
                }
            }
        }
    }
    for input_key in ["rawInput", "raw_input"] {
        let Some(input) = update.get_mut(input_key) else {
            continue;
        };
        for key in [
            "path",
            "file",
            "file_path",
            "filepath",
            "target",
            "filename",
            "destination",
            "dest",
            "to",
            "output",
            "output_path",
            "outputPath",
            "new_path",
            "newPath",
            "source",
            "source_path",
            "sourcePath",
            "from",
        ] {
            if let Some(value) = input.get_mut(key) {
                relink(value);
            }
        }
        for key in ["outputs", "output_paths", "generated_files"] {
            if let Some(items) = input.get_mut(key).and_then(serde_json::Value::as_array_mut) {
                for item in items {
                    relink(item);
                }
            }
        }
    }
}

fn relink_artifact_catalog(
    value: &mut serde_json::Value,
    sources: &BTreeMap<String, String>,
    home: &Path,
) {
    let Some(artifacts) = value.as_array_mut() else {
        return;
    };
    for artifact in artifacts {
        let Some(fields) = artifact.as_object_mut() else {
            continue;
        };
        let path = |key| fields.get(key).and_then(serde_json::Value::as_str);
        let restored = path("canonicalPath")
            .and_then(|value| portable_path_identity(value, None))
            .and_then(|identity| sources.get(&identity))
            .or_else(|| {
                path("path")
                    .and_then(|value| portable_path_identity(value, path("cwd")))
                    .and_then(|identity| sources.get(&identity))
            });
        let Some(entry) = restored else { continue };
        let path = serde_json::Value::String(home.join(entry).to_string_lossy().into_owned());
        for key in ["path", "canonicalPath"] {
            fields.insert(key.into(), path.clone());
        }
        fields.insert("restoredCopy".into(), serde_json::Value::Bool(true));
    }
}
fn unpack(archive: &Path, staging: &Path) -> Result<Manifest, String> {
    let mut zip = ZipArchive::new(File::open(archive).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    let mut raw = Vec::new();
    zip.by_name("manifest.json")
        .map_err(|e| e.to_string())?
        .take(MAX_MANIFEST_BYTES + 1)
        .read_to_end(&mut raw)
        .map_err(|e| e.to_string())?;
    if raw.len() as u64 > MAX_MANIFEST_BYTES {
        return Err("备份清单过大".into());
    }
    let manifest: Manifest =
        serde_json::from_slice(&raw).map_err(|e| format!("备份清单损坏：{e}"))?;
    validate(&manifest)?;
    unpack_entries(&mut zip, &manifest.files, staging)?;
    Ok(manifest)
}

// Only called after the format-specific path allowlist and size limits pass.
fn unpack_entries(
    zip: &mut ZipArchive<File>,
    files: &[Entry],
    staging: &Path,
) -> Result<(), String> {
    if zip.len() != files.len() + 1 {
        return Err("备份清单与实际文件数不符".into());
    }
    let mut names = HashSet::new();
    for index in 0..zip.len() {
        let file = zip.by_index(index).map_err(|e| e.to_string())?;
        if !names.insert(
            file.name()
                .map_err(|error| format!("备份 ZIP 文件名无效：{error}"))?
                .into_owned(),
        ) {
            return Err("备份包含重复 ZIP 条目".into());
        }
    }
    for entry in files {
        let source = zip.by_name(&entry.name).map_err(|e| e.to_string())?;
        if source.is_symlink() || source.size() != entry.bytes {
            return Err("备份文件类型或大小不符".into());
        }
        let target = staging.join(&entry.name);
        fs::create_dir_all(target.parent().ok_or("备份路径无效")?).map_err(|e| e.to_string())?;
        // Reject aliases on the target filesystem (including case collisions)
        // instead of letting a later ZIP entry overwrite a validated entry.
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&target)
            .map_err(|e| format!("备份路径冲突或无法创建 {}：{e}", entry.name))?;
        let (bytes, hash) = copy_hash(source, &mut file, entry.bytes)?;
        file.sync_all().map_err(|e| e.to_string())?;
        crate::paths::harden_private_file(&target)?;
        if bytes != entry.bytes || hash != entry.sha256 {
            return Err(format!("文件校验失败：{}", entry.name));
        }
    }
    Ok(())
}
fn destination(home: &Path, app_data: &Path, name: &str) -> Result<PathBuf, String> {
    // Sidecars are journal-only entries. `validate` never accepts them from an
    // archive: the exported database is already a consistent single-file copy.
    if !allowed(name)
        && !matches!(
            name,
            "collaboration.sqlite-wal" | "collaboration.sqlite-shm"
        )
    {
        return Err("恢复路径无效".into());
    }
    let target = source_path(home, app_data, name);
    // System aliases such as macOS /var -> /private/var are legitimate. Only
    // reject links at or below the application-controlled data roots.
    let root = if name.starts_with("desktop/") || name.starts_with("clipboard-images/") {
        app_data
    } else {
        home
    };
    for ancestor in target.ancestors().take_while(|path| path.starts_with(root)) {
        match fs::symlink_metadata(ancestor) {
            Ok(meta) if meta.file_type().is_symlink() => {
                return Err("恢复目标包含符号链接，已停止恢复".into())
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.to_string()),
        }
    }
    Ok(target)
}
fn atomic_copy(source: &Path, target: &Path) -> Result<(), String> {
    let parent = target.parent().ok_or("恢复路径无效")?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let mut temporary = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
    std::io::copy(
        &mut File::open(source).map_err(|e| e.to_string())?,
        &mut temporary,
    )
    .map_err(|e| e.to_string())?;
    temporary.as_file().sync_all().map_err(|e| e.to_string())?;
    crate::paths::harden_private_file(temporary.path())?;
    crate::paths::replace_file_atomically(temporary.path(), target)?;
    Ok(())
}
#[derive(Serialize, Deserialize)]
struct Journal {
    files: Vec<(String, bool)>,
    previous: String,
    committed: bool,
    old_ui: Option<Vec<u8>>,
}
fn rollback(home: &Path, app_data: &Path) -> Result<(), String> {
    let journal_path = home.join("restore-journal.json");
    if !journal_path.exists() {
        return Ok(());
    }
    let journal: Journal =
        serde_json::from_slice(&fs::read(&journal_path).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
    if !journal.previous.starts_with("restore-previous-") || journal.previous.contains(['/', '\\'])
    {
        return Err("恢复日志目录无效".into());
    }
    if !journal.committed {
        for (name, existed) in journal.files {
            let path = destination(home, app_data, &name)?;
            if existed {
                atomic_copy(&home.join(&journal.previous).join(&name), &path)?;
            } else if path.exists() {
                fs::remove_file(path).map_err(|e| e.to_string())?;
            }
        }
        let ui_path = home.join(RESTORED_UI);
        if let Some(bytes) = journal.old_ui {
            crate::paths::write_private_file(&ui_path, &bytes)?;
        } else if ui_path.exists() {
            fs::remove_file(ui_path).map_err(|e| e.to_string())?;
        }
    } else {
        // A crash after commit must finish cleanup, never revert committed data.
        let pending = home.join("restore-pending.zip");
        if pending.exists() {
            fs::remove_file(pending).map_err(|e| e.to_string())?;
        }
    }
    fs::remove_file(journal_path).map_err(|e| e.to_string())
}
fn rebase_path(value: &mut serde_json::Value, manifest: &Manifest, home: &Path, app_data: &Path) {
    match value {
        serde_json::Value::String(text) => {
            if let Some(entry) = manifest
                .portable_artifacts
                .get(portable_source_key(text).as_ref())
            {
                *text = home.join(entry).to_string_lossy().into_owned();
                return;
            }
            if Path::new(text.as_str())
                .strip_prefix(home)
                .is_ok_and(|relative| relative.starts_with(PORTABLE_ARTIFACTS))
            {
                return;
            }
            for (old, new) in [(&manifest.app_data, app_data), (&manifest.home, home)] {
                if !old.is_empty()
                    && (text == old
                        || text
                            .strip_prefix(old)
                            .is_some_and(|tail| tail.starts_with(['/', '\\'])))
                {
                    let suffix = &text[old.len()..];
                    *text = if !cfg!(windows) && windows_archive_path(old) {
                        format!("{}{}", new.display(), suffix.replace('\\', "/"))
                    } else {
                        format!("{}{suffix}", new.display())
                    };
                    break;
                }
            }
        }
        serde_json::Value::Array(items) => {
            for item in items {
                rebase_path(item, manifest, home, app_data);
            }
        }
        serde_json::Value::Object(_) => rebase_value(value, manifest, home, app_data),
        _ => {}
    }
}

// Message text, prompts and arbitrary strings can literally quote a path.
// Only structured path fields have filesystem semantics.
fn rebase_value(value: &mut serde_json::Value, manifest: &Manifest, home: &Path, app_data: &Path) {
    match value {
        serde_json::Value::Array(items) => {
            for item in items {
                rebase_value(item, manifest, home, app_data);
            }
        }
        serde_json::Value::Object(items) => {
            for (key, item) in items {
                match key.as_str() {
                    "path"
                    | "cwd"
                    | "cwds"
                    | "workspacePath"
                    | "workspace_path"
                    | "filePath"
                    | "file_path"
                    | "attachments"
                    | "attachmentPaths"
                    | "attachment_paths"
                    | "sourceAttachmentPaths"
                    | "source_attachment_paths"
                    | "outputPath"
                    | "output_path"
                    | "newPath"
                    | "new_path"
                    | "sourcePath"
                    | "source_path"
                    | "defaultWorkspace" => rebase_path(item, manifest, home, app_data),
                    "sessionWorkspaces" | "session_workspaces" => {
                        if let Some(paths) = item.as_object_mut() {
                            for path in paths.values_mut() {
                                rebase_path(path, manifest, home, app_data);
                            }
                        }
                    }
                    "rawInput" | "raw_input" => {
                        if let Some(inputs) = item.as_object_mut() {
                            for (name, path) in inputs {
                                if matches!(
                                    name.as_str(),
                                    "path"
                                        | "file"
                                        | "file_path"
                                        | "filepath"
                                        | "target"
                                        | "filename"
                                        | "destination"
                                        | "dest"
                                        | "to"
                                        | "output"
                                        | "output_path"
                                        | "outputPath"
                                        | "new_path"
                                        | "newPath"
                                        | "source"
                                        | "source_path"
                                        | "sourcePath"
                                        | "from"
                                ) {
                                    rebase_path(path, manifest, home, app_data);
                                }
                            }
                        }
                    }
                    _ => rebase_value(item, manifest, home, app_data),
                }
            }
        }
        _ => {}
    }
}
/// Keep the authoritative encoded CWD directory consistent with the paths in
/// restored summaries. Rewriting JSON alone makes discovery reject every row.
#[derive(Default)]
struct RestoredSessionDirectories {
    managed: Vec<PathBuf>,
    source_workspaces: BTreeMap<String, String>,
}

fn rebase_session_directories(
    staging: &Path,
    manifest: &mut Manifest,
    home: &Path,
    app_data: &Path,
) -> Result<RestoredSessionDirectories, String> {
    use echo_agent_runtime::util::echo_agent_home::encode_cwd_dirname;
    let mut directories = BTreeMap::new();
    let mut workflow_directories = BTreeMap::new();
    for entry in &manifest.files {
        let Some(rest) = entry.name.strip_prefix("sessions/") else {
            continue;
        };
        let Some((directory, _)) = rest.split_once('/') else {
            continue;
        };
        if directories.contains_key(directory) {
            continue;
        }
        let decoded = urlencoding::decode(directory).map_err(|e| e.to_string())?;
        let old_cwd = if portable_path_identity(&decoded, None).is_some() {
            decoded.into_owned()
        } else {
            let sidecar = staging.join("sessions").join(directory).join(".cwd");
            if !sidecar.is_file() {
                continue;
            }
            String::from_utf8(crate::shell_fs::read_regular_file_bounded(
                &sidecar,
                16 * 1024,
            )?)
            .map_err(|e| e.to_string())?
            .trim()
            .to_string()
        };
        // Do not let a forged sidecar redirect another directory's records.
        let encoded = encode_cwd_dirname(&old_cwd);
        let foreign_hash_match = !cfg!(windows)
            && windows_archive_path(&old_cwd)
            && encoded.rsplit_once('-').is_some_and(|(_, hash)| {
                hash.len() == 16
                    && directory
                        .rsplit_once('-')
                        .is_some_and(|(_, archived)| hash == archived)
            });
        if old_cwd.chars().count() > 4096 || (encoded != directory && !foreign_hash_match) {
            continue;
        }
        let mut value = serde_json::Value::String(old_cwd.clone());
        rebase_path(&mut value, manifest, home, app_data);
        let new_cwd = value.as_str().ok_or("会话工作区无效")?.to_string();
        workflow_directories.insert(workflow_backup_key(&old_cwd), workflow_backup_key(&new_cwd));
        // A reinstall can restore into exactly the original data-home path.
        // Collect every verified CWD so missing application-owned task folders
        // are recreated even when no archive path needs to move.
        directories.insert(
            directory.to_string(),
            (encode_cwd_dirname(&new_cwd), new_cwd, old_cwd),
        );
    }
    // A workflow library can outlive every source session.
    for index in 0..manifest.files.len() {
        let Some((key, None)) = workflow_backup_path(&manifest.files[index].name) else {
            continue;
        };
        let root = staging
            .join(crate::legacy_workflow_skills::DIRECTORY)
            .join(key);
        let (workspace, shared_default) =
            crate::legacy_workflow_skills::backup_library_identity(&root)?;
        let Some(workspace) = workspace else { continue };
        if !Path::new(&workspace).is_absolute() || workflow_backup_key(&workspace) != key {
            return Err("备份中的流程工作区与索引不一致".into());
        }
        let mut value = serde_json::Value::String(workspace);
        rebase_path(&mut value, manifest, home, app_data);
        if shared_default {
            if let Some(default) = echo_agent_core::prompt::skills::default_workflow_workspace() {
                value = serde_json::Value::String(default.to_string_lossy().into_owned());
            }
        }
        let cwd = value.as_str().ok_or("流程工作区路径无效")?;
        workflow_directories.insert(key.to_owned(), workflow_backup_key(cwd));
        let path = root.join("library.json");
        let mut library: serde_json::Value =
            serde_json::from_slice(&crate::shell_fs::read_regular_file_bounded(
                &path,
                crate::legacy_workflow_skills::MAX_LIBRARY_BYTES,
            )?)
            .map_err(|error| error.to_string())?;
        library["workspace"] = value;
        if let Some(workflows) = library["workflows"].as_array_mut() {
            for workflow in workflows {
                if let Some(versions) = workflow["versions"].as_array_mut() {
                    for version in versions {
                        if let Some(cwd) = version.pointer_mut("/source/cwd") {
                            rebase_path(cwd, manifest, home, app_data);
                        }
                    }
                }
            }
        }
        let body = serde_json::to_vec(&library).map_err(|error| error.to_string())?;
        if body.len() as u64 > crate::legacy_workflow_skills::MAX_LIBRARY_BYTES {
            return Err("恢复后的工作区流程库超过大小上限".into());
        }
        crate::paths::write_private_file(&path, &body)?;
        manifest.files[index].bytes = body.len() as u64;
        manifest.files[index].sha256 = format!("{:x}", Sha256::digest(&body));
    }
    if directories.is_empty() && workflow_directories.is_empty() {
        return Ok(RestoredSessionDirectories::default());
    }
    let mut targets = HashSet::new();
    let mut moves = Vec::new();
    for entry in &manifest.files {
        let mut name = entry.name.clone();
        if let Some((directory, tail)) = entry
            .name
            .strip_prefix("sessions/")
            .and_then(|s| s.split_once('/'))
        {
            if let Some((replacement, _, _)) = directories.get(directory) {
                name = format!("sessions/{replacement}/{tail}");
            }
        }
        if let Some((directory, tail)) = entry
            .name
            .strip_prefix("workflow-library/")
            .and_then(|rest| rest.split_once('/'))
        {
            if let Some(replacement) = workflow_directories.get(directory) {
                name = format!("workflow-library/{replacement}/{tail}");
            }
        }
        if !allowed(&name) || !targets.insert(name.clone()) {
            return Err("恢复后的会话路径冲突".into());
        }
        moves.push((entry.name.clone(), name));
    }
    // Snapshot all moving files first, so two source directories cannot clobber
    // one another while the verified archive is normalized in private staging.
    let snapshot = tempfile::tempdir_in(staging).map_err(|e| e.to_string())?;
    for (old, new) in &moves {
        if old != new {
            atomic_copy(&staging.join(old), &snapshot.path().join(new))?;
        }
    }
    for (entry, (old, new)) in manifest.files.iter_mut().zip(&moves) {
        if old != new {
            atomic_copy(&snapshot.path().join(new), &staging.join(new))?;
            entry.name = new.clone();
        }
    }
    let mut restored = RestoredSessionDirectories::default();
    for (original, (directory, cwd, source_cwd)) in &directories {
        restored
            .source_workspaces
            .insert(directory.clone(), source_cwd.clone());
        if original != directory {
            let name = format!("sessions/{directory}/.cwd");
            crate::paths::write_private_file(&staging.join(&name), cwd.as_bytes())?;
            let metadata = Entry {
                name: name.clone(),
                bytes: cwd.len() as u64,
                sha256: format!("{:x}", Sha256::digest(cwd.as_bytes())),
            };
            if let Some(entry) = manifest.files.iter_mut().find(|e| e.name == name) {
                *entry = metadata;
            } else {
                manifest.files.push(metadata);
            }
        }
        // Only application-owned task folders may be recreated. External
        // projects remain references and require the original workspace.
        let root = home.join("workspaces/default/Tasks");
        if let Ok(relative) = Path::new(cwd).strip_prefix(&root) {
            if relative.components().count() == 1
                && uuid::Uuid::parse_str(&relative.to_string_lossy()).is_ok()
            {
                restored.managed.push(PathBuf::from(cwd));
            }
        }
    }
    validate(manifest)?;
    Ok(restored)
}

fn rebase_document_workspaces(
    staging: &Path,
    manifest: &mut Manifest,
    home: &Path,
    app_data: &Path,
) -> Result<(), String> {
    use crate::document_store;
    let mut rewritten = None;
    let mut targets = HashSet::new();
    for index in 0..manifest.files.len() {
        let entry = &manifest.files[index];
        let Some(id) = entry
            .name
            .strip_prefix("document-workspaces/")
            .and_then(|name| name.strip_suffix(".json"))
        else {
            continue;
        };
        let mut record = document_store::read(staging, id)?.ok_or("备份中缺少文档编辑稿")?;
        if record.session_id.is_empty()
            || document_store::identity(&record.session_id, Path::new(&record.path)) != id
        {
            return Err("备份中的编辑稿归属无效".into());
        }
        for version in &record.history {
            document_store::validate(&version.document)?;
        }
        let mut path = serde_json::Value::String(record.path);
        rebase_path(&mut path, manifest, home, app_data);
        record.path = path.as_str().ok_or("编辑稿工作区路径无效")?.to_string();
        record.id = document_store::identity(&record.session_id, Path::new(&record.path));
        if !targets.insert(record.id.clone()) {
            return Err("恢复后的文档编辑稿路径冲突".into());
        }

        let snapshot = if let Some(ref snapshot) = rewritten {
            snapshot
        } else {
            rewritten.insert(tempfile::tempdir_in(staging).map_err(|error| error.to_string())?)
        };
        document_store::write(snapshot.path(), &record)?;
        manifest.files[index].name = format!("document-workspaces/{}.json", record.id);
    }
    if let Some(snapshot) = rewritten {
        for entry in manifest
            .files
            .iter_mut()
            .filter(|entry| entry.name.starts_with("document-workspaces/"))
        {
            let path = staging.join(&entry.name);
            atomic_copy(&snapshot.path().join(&entry.name), &path)?;
            let bytes = crate::shell_fs::read_regular_file_bounded(
                &path,
                crate::document_store::MAX_DOCUMENT_RECORD_BYTES,
            )?;
            entry.bytes = bytes.len() as u64;
            entry.sha256 = format!("{:x}", Sha256::digest(&bytes));
        }
    }
    validate(manifest)
}

fn obsolete_workflow_skills(
    staging: &Path,
    manifest: &mut Manifest,
    home: &Path,
    app_data: &Path,
) -> Result<Vec<String>, String> {
    let scopes: HashSet<String> = manifest
        .files
        .iter()
        .filter_map(|entry| {
            let (key, skill) = workflow_backup_path(&entry.name)?;
            skill.is_none().then(|| key.to_string())
        })
        .collect();
    let mut invalid = HashSet::new();
    for entry in &manifest.files {
        let Some((key, Some(id))) = workflow_backup_path(&entry.name) else {
            continue;
        };
        let root = staging
            .join(crate::legacy_workflow_skills::DIRECTORY)
            .join(key);
        if !scopes.contains(key) || !crate::legacy_workflow_skills::backup_skill_matches(&root, id)?
        {
            invalid.insert(entry.name.clone());
        }
    }
    manifest
        .files
        .retain(|entry| !invalid.contains(&entry.name));
    let mut obsolete = Vec::new();
    for key in scopes {
        let prefix = format!("workflow-library/{key}/skills");
        let probe = format!("{prefix}/echo-workflow-00000000-0000-0000-0000-000000000000/SKILL.md");
        let target = destination(home, app_data, &probe)?;
        let directory = target
            .parent()
            .and_then(Path::parent)
            .ok_or("流程技能路径无效")?;
        let entries = match fs::read_dir(directory) {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error.to_string()),
        };
        for entry in entries {
            let entry = entry.map_err(|error| error.to_string())?;
            let name = format!("{prefix}/{}/SKILL.md", entry.file_name().to_string_lossy());
            if workflow_backup_path(&name).is_none()
                || manifest.files.iter().any(|file| file.name == name)
            {
                continue;
            }
            let target = destination(home, app_data, &name)?;
            if target.is_file() {
                obsolete.push(name);
            }
        }
    }
    Ok(obsolete)
}

fn restore_managed_task_directory(home: &Path, cwd: &Path) -> Result<(), String> {
    let root = home.join("workspaces/default/Tasks");
    let relative = cwd.strip_prefix(&root).map_err(|_| "恢复工作区超出范围")?;
    if relative.components().count() != 1
        || uuid::Uuid::parse_str(&relative.to_string_lossy()).is_err()
    {
        return Err("恢复工作区标识无效".into());
    }
    for ancestor in cwd.ancestors().take_while(|p| p.starts_with(home)) {
        match fs::symlink_metadata(ancestor) {
            Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_dir() => {
                return Err("恢复工作区包含链接或非目录".into())
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.to_string()),
        }
    }
    fs::create_dir_all(cwd).map_err(|e| e.to_string())?;
    crate::paths::harden_private_dir(cwd)
}

fn project_conversation_entry(name: &str, filename: &str) -> bool {
    name.strip_prefix("projects/")
        .and_then(|path| path.split_once('/'))
        .is_some_and(|(project_id, file)| {
            file == filename && crate::projects::validate_project_id(project_id).is_ok()
        })
}

fn prepare_file(
    path: &Path,
    name: &str,
    manifest: &Manifest,
    home: &Path,
    app_data: &Path,
    source_workspace: Option<&str>,
    portable_sources: &BTreeMap<String, String>,
) -> Result<(), String> {
    if portable_artifact_entry(name) {
        return Ok(());
    }
    if name == "collaboration.sqlite" {
        return prepare_group_database(path, manifest, home, app_data);
    }
    if project_conversation_entry(name, "conversation.sqlite") {
        return crate::project_chat::prepare_restore(path);
    }
    if name == crate::assistant::BACKUP_ENTRY {
        return crate::assistant::prepare_restore(path, &source_path(home, app_data, name));
    }
    if name == crate::desktop_preferences::BACKUP_ENTRY {
        return crate::desktop_preferences::prepare_restore(
            path,
            &source_path(home, app_data, name),
        );
    }
    if name.starts_with("sessions/") && name.ends_with(".jsonl") {
        use std::io::{BufRead, BufReader};
        let mut reader = BufReader::new(File::open(path).map_err(|e| e.to_string())?);
        let mut output = tempfile::NamedTempFile::new_in(path.parent().ok_or("恢复路径无效")?)
            .map_err(|e| e.to_string())?;
        loop {
            let mut line = String::new();
            let count = reader
                .by_ref()
                .take(64 * 1024 * 1024 + 1)
                .read_line(&mut line)
                .map_err(|e| e.to_string())?;
            if count == 0 {
                break;
            }
            if count > 64 * 1024 * 1024 {
                return Err("会话记录单行超过恢复上限".into());
            }
            if let Ok(mut value) = serde_json::from_str::<serde_json::Value>(&line) {
                if let Some(cwd) = source_workspace.filter(|_| !portable_sources.is_empty()) {
                    relink_session_artifacts(&mut value, cwd, portable_sources, home);
                }
                rebase_value(&mut value, manifest, home, app_data);
                serde_json::to_writer(&mut output, &value).map_err(|e| e.to_string())?;
                output.write_all(b"\n").map_err(|e| e.to_string())?;
            } else {
                output
                    .write_all(line.as_bytes())
                    .map_err(|e| e.to_string())?;
            }
        }
        // Windows cannot replace the transcript while its read handle is open.
        drop(reader);
        output.as_file().sync_all().map_err(|e| e.to_string())?;
        crate::paths::harden_private_file(output.path())?;
        crate::paths::replace_file_atomically(output.path(), path)?;
        return Ok(());
    }
    if let Some((directory, file)) = name.split_once('/') {
        let kind = match directory {
            LEGACY_UI_DIR => Some(UiArchiveKind::LegacyWorkspace),
            RECOVERY_UI_DIR => Some(UiArchiveKind::DeferredRestore),
            _ => None,
        };
        if let Some(kind) = kind {
            read_ui_archive(path, file, kind)?;
            return Ok(());
        }
    }
    if !name.ends_with(".json")
        || name.starts_with("clipboard-images/")
        || name.starts_with("projects/")
        || name.starts_with("document-workspaces/")
        || name.starts_with("coding/")
        || name.starts_with("workflow-library/")
    {
        return Ok(());
    }
    let bytes = crate::shell_fs::read_regular_file_bounded(path, 64 * 1024 * 1024)?;
    let mut value = match serde_json::from_slice::<serde_json::Value>(&bytes) {
        Ok(value) => value,
        Err(error) if FILES.contains(&name) => {
            return Err(format!("备份中的应用记录无法解析 {name}：{error}"))
        }
        Err(_) => return Ok(()),
    };
    rebase_value(&mut value, manifest, home, app_data);
    if let Some(id) = name
        .strip_prefix("meetings/")
        .and_then(|s| s.strip_suffix("/manifest.json"))
    {
        if uuid::Uuid::parse_str(id).is_ok() && value["id"].as_str() == Some(id) {
            value["audioPath"] =
                serde_json::json!(home.join("meetings").join(id).join("recording.wav"));
        }
    }
    if name == "echoagent-automations.json" {
        if let Some(items) = value.get_mut("automations").and_then(|v| v.as_array_mut()) {
            for item in items {
                item["status"] = serde_json::json!("PAUSED");
            }
        }
    }
    crate::paths::write_private_file(
        path,
        &serde_json::to_vec(&value).map_err(|e| e.to_string())?,
    )
}

/// The database is restored before services open it. Rebase structured paths
/// in the same transaction and reject malformed archives before replacing data.
fn prepare_group_database(
    path: &Path,
    manifest: &Manifest,
    home: &Path,
    app_data: &Path,
) -> Result<(), String> {
    let mut connection =
        rusqlite::Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE)
            .map_err(|e| format!("专家团备份数据库无效：{e}"))?;
    let integrity: String = connection
        .query_row("PRAGMA integrity_check", [], |row| row.get(0))
        .map_err(|e| format!("无法验证专家团数据库：{e}"))?;
    if integrity != "ok" {
        return Err("专家团数据库完整性验证失败".into());
    }
    let transaction = connection.transaction().map_err(|e| e.to_string())?;
    for table in ["groups", "messages", "work_items", "team_templates"] {
        let rows = {
            let mut statement = transaction
                .prepare(&format!("SELECT id,data FROM {table}"))
                .map_err(|e| format!("专家团备份表不完整：{e}"))?;
            let result = statement
                .query_map([], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })
                .map_err(|e| e.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?;
            result
        };
        for (id, data) in rows {
            let mut value: serde_json::Value =
                serde_json::from_str(&data).map_err(|e| format!("专家团备份记录损坏：{e}"))?;
            rebase_value(&mut value, manifest, home, app_data);
            transaction
                .execute(
                    &format!("UPDATE {table} SET data=?1 WHERE id=?2"),
                    rusqlite::params![value.to_string(), id],
                )
                .map_err(|e| e.to_string())?;
        }
    }
    let has_deletions: bool = transaction.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='group_deletions')", [], |row| row.get(0)).map_err(|e| e.to_string())?;
    if has_deletions {
        let entries = {
            let mut query = transaction
                .prepare("SELECT group_id,session_id,cwd FROM group_deletions")
                .map_err(|e| e.to_string())?;
            let rows = query
                .query_map([], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                })
                .map_err(|e| e.to_string())?;
            rows.collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?
        };
        for (group, session, cwd) in entries {
            let mut value = serde_json::Value::String(cwd);
            rebase_path(&mut value, manifest, home, app_data);
            transaction
                .execute(
                    "UPDATE group_deletions SET cwd=?1 WHERE group_id=?2 AND session_id=?3",
                    rusqlite::params![value.as_str().ok_or("删除重试路径无效")?, group, session],
                )
                .map_err(|e| e.to_string())?;
        }
    }
    // Derived metadata is rebuilt from rebased records when the store opens.
    let has_previews: bool = transaction.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='group_previews')", [], |row| row.get(0)).map_err(|e| e.to_string())?;
    if has_previews {
        transaction
            .execute("DELETE FROM group_previews", [])
            .map_err(|e| e.to_string())?;
    }
    transaction.commit().map_err(|e| e.to_string())?;
    connection
        .execute_batch("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE;")
        .map_err(|e| e.to_string())?;
    Ok(())
}
fn apply_pending_at(home: &Path, app_data: &Path) -> Result<(), String> {
    rollback(home, app_data)?;
    let pending = home.join("restore-pending.zip");
    if !pending.exists() {
        return Ok(());
    }
    let staging = tempfile::tempdir_in(home).map_err(|e| e.to_string())?;
    let mut manifest = unpack(&pending, staging.path())?;
    let session_directories =
        rebase_session_directories(staging.path(), &mut manifest, home, app_data)?;
    let portable_sources = manifest
        .portable_artifacts
        .iter()
        .filter_map(|(source, entry)| {
            portable_path_identity(source, None).map(|identity| (identity, entry.clone()))
        })
        .collect();
    rebase_document_workspaces(staging.path(), &mut manifest, home, app_data)?;
    let obsolete_skills = obsolete_workflow_skills(staging.path(), &mut manifest, home, app_data)?;
    let retaining_target_history = !manifest
        .files
        .iter()
        .any(|entry| entry.name == "echoagent-automation-records.json")
        && home.join("echoagent-automation-records.json").exists();
    // Overlay backups can predate the first automation. Existing target work
    // still needs the same pause/close treatment as work in the archive.
    for name in [
        "echoagent-automations.json",
        "echoagent-automation-records.json",
    ] {
        let target = home.join(name);
        if !manifest.files.iter().any(|entry| entry.name == name) && target.exists() {
            let bytes = crate::shell_fs::read_regular_file_bounded(&target, 64 * 1024 * 1024)?;
            crate::paths::write_private_file(&staging.path().join(name), &bytes)?;
            manifest.files.push(Entry {
                name: name.into(),
                bytes: bytes.len() as u64,
                sha256: format!("{:x}", Sha256::digest(&bytes)),
            });
        }
    }
    if retaining_target_history && home.join("automation-terminal-outbox").exists() {
        let history: serde_json::Value =
            serde_json::from_slice(&crate::shell_fs::read_regular_file_bounded(
                &staging.path().join("echoagent-automation-records.json"),
                64 * 1024 * 1024,
            )?)
            .map_err(|e| e.to_string())?;
        let names: HashSet<String> = history["records"]
            .as_array()
            .ok_or("自动化历史格式无效")?
            .iter()
            .filter_map(|record| record["id"].as_str())
            .map(|id| format!("{:x}.json", Sha256::digest(id.as_bytes())))
            .collect();
        for entry in
            fs::read_dir(home.join("automation-terminal-outbox")).map_err(|e| e.to_string())?
        {
            let entry = entry.map_err(|e| e.to_string())?;
            let filename = entry
                .file_name()
                .into_string()
                .map_err(|_| "无效完成事实文件名")?;
            let name = format!("automation-terminal-outbox/{filename}");
            if !names.contains(&filename) || manifest.files.iter().any(|file| file.name == name) {
                continue;
            }
            // Retained target history has the same authoritative terminal
            // facts as archived history. Reconcile before closing its queue.
            let bytes = crate::shell_fs::read_regular_file_bounded(&entry.path(), 4 * 1024 * 1024)?;
            crate::paths::write_private_file(&staging.path().join(&name), &bytes)?;
            manifest.files.push(Entry {
                name,
                bytes: bytes.len() as u64,
                sha256: format!("{:x}", Sha256::digest(&bytes)),
            });
        }
    }
    let previous_name = format!("restore-previous-{}", uuid::Uuid::now_v7());
    let previous = home.join(&previous_name);
    let ui_path = home.join(RESTORED_UI);
    let mut journal = Journal {
        files: vec![],
        previous: previous_name,
        committed: false,
        old_ui: if ui_path.exists() {
            Some(fs::read(&ui_path).map_err(|e| e.to_string())?)
        } else {
            None
        },
    };
    for entry in &manifest.files {
        let target = destination(home, app_data, &entry.name)?;
        let existed = target.exists();
        if existed {
            atomic_copy(&target, &previous.join(&entry.name))?;
        }
        prepare_file(
            &staging.path().join(&entry.name),
            &entry.name,
            &manifest,
            home,
            app_data,
            entry
                .name
                .strip_prefix("sessions/")
                .and_then(|name| name.split_once('/'))
                .and_then(|(directory, _)| session_directories.source_workspaces.get(directory))
                .map(String::as_str),
            &portable_sources,
        )?;
        if entry.name == crate::legacy_workspace::LEASE_FILE && existed {
            crate::legacy_workspace::merge_restored_operations(
                &staging.path().join(&entry.name),
                &target,
            )?;
        }
        journal.files.push((entry.name.clone(), existed));
    }
    crate::automations::prepare_restored_terminals(staging.path())?;
    // Overlay restore must not leave target-only completion jobs available to
    // the next scheduler. Include removals in the existing rollback journal.
    let mut obsolete_terminals = Vec::new();
    let old_outbox = home.join("automation-terminal-outbox");
    if old_outbox.exists() {
        for entry in fs::read_dir(&old_outbox).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            let name = format!(
                "automation-terminal-outbox/{}",
                entry.file_name().to_str().ok_or("无效完成事实文件名")?
            );
            if manifest.files.iter().any(|file| file.name == name) {
                continue;
            }
            if !entry.file_type().map_err(|e| e.to_string())?.is_file() {
                return Err("自动化完成事实目录存在非普通文件".into());
            }
            atomic_copy(&entry.path(), &previous.join(&name))?;
            journal.files.push((name.clone(), true));
            obsolete_terminals.push(name);
        }
    }
    for name in &obsolete_skills {
        atomic_copy(&destination(home, app_data, name)?, &previous.join(name))?;
        journal.files.push((name.clone(), true));
    }
    let restoring_groups = manifest
        .files
        .iter()
        .any(|e| e.name == "collaboration.sqlite");
    if restoring_groups {
        for name in ["collaboration.sqlite-wal", "collaboration.sqlite-shm"] {
            let target = destination(home, app_data, name)?;
            let existed = target.exists();
            if existed {
                atomic_copy(&target, &previous.join(name))?;
            }
            journal.files.push((name.into(), existed));
        }
    }
    let journal_path = home.join("restore-journal.json");
    crate::paths::write_private_file(
        &journal_path,
        &serde_json::to_vec(&journal).map_err(|e| e.to_string())?,
    )?;
    let result = (|| {
        for name in obsolete_terminals.iter().chain(&obsolete_skills) {
            fs::remove_file(destination(home, app_data, name)?).map_err(|e| e.to_string())?;
        }
        if restoring_groups {
            for name in ["collaboration.sqlite-wal", "collaboration.sqlite-shm"] {
                let target = destination(home, app_data, name)?;
                if target.exists() {
                    fs::remove_file(target).map_err(|e| e.to_string())?;
                }
            }
        }
        for entry in &manifest.files {
            atomic_copy(
                &staging.path().join(&entry.name),
                &destination(home, app_data, &entry.name)?,
            )?;
        }
        let mut ui_state = manifest.ui_state.clone();
        for (key, raw) in &mut ui_state {
            if let Ok(mut value) = serde_json::from_str::<serde_json::Value>(raw) {
                if key == "echoagent.task-artifacts.v1" {
                    relink_artifact_catalog(&mut value, &portable_sources, home);
                }
                if key == "echoagent.draft-attachments.v1" {
                    if let Some(paths) = value
                        .get_mut("data")
                        .and_then(serde_json::Value::as_object_mut)
                    {
                        for path in paths.values_mut() {
                            rebase_path(path, &manifest, home, app_data);
                        }
                    }
                } else {
                    rebase_value(&mut value, &manifest, home, app_data);
                }
                *raw = serde_json::to_string(&value).map_err(|e| e.to_string())?;
            }
        }
        crate::paths::write_private_file(
            &ui_path,
            &validate_ui_snapshot(&ui_state, false, MAX_UI_BYTES)?,
        )?;
        for cwd in &session_directories.managed {
            restore_managed_task_directory(home, cwd)?;
        }
        journal.committed = true;
        crate::paths::write_private_file(
            &journal_path,
            &serde_json::to_vec(&journal).map_err(|e| e.to_string())?,
        )?;
        Ok(())
    })();
    rollback(home, app_data)?; // Revert a failure, or finish committed cleanup.
    result
}
/// Runs after single-instance acquisition, before any background service starts.
pub fn apply_pending(app: &AppHandle) -> Result<(), String> {
    let home = crate::paths::echo_agent_home_dir();
    let app_data = crate::paths::desktop_data_dir(app)?;
    if let Err(error) = apply_pending_at(&home, &app_data) {
        // If rollback itself failed, stop startup to avoid using partial data.
        if home.join("restore-journal.json").exists() {
            return Err(error);
        }
        let pending = home.join("restore-pending.zip");
        if pending.exists() {
            fs::rename(
                pending,
                home.join(format!("restore-failed-{}.zip", uuid::Uuid::now_v7())),
            )
            .map_err(|e| e.to_string())?;
        }
        crate::paths::write_private_file(&home.join("restore-error.txt"), error.as_bytes())?;
        tracing::error!(%error, "backup restore rolled back; previous data preserved");
    }
    Ok(())
}

fn selected_artifacts(
    home: &Path,
    app_data: &Path,
    access: &crate::shell_fs::FilesystemAccess,
    paths: Vec<String>,
) -> Result<Vec<PathBuf>, String> {
    if paths.len() > MAX_PORTABLE_ARTIFACTS {
        return Err("一次最多备份 64 个外部成果".into());
    }
    let canonical_home = home.canonicalize().unwrap_or_else(|_| home.to_owned());
    let canonical_app_data = app_data
        .canonicalize()
        .unwrap_or_else(|_| app_data.to_owned());
    let managed_workspace = crate::paths::default_workspace_dir().ok();
    let mut selected = std::collections::BTreeSet::new();
    for path in paths {
        let path = access.require_authorized_file(Path::new(&path))?;
        if (path.starts_with(&canonical_home) || path.starts_with(&canonical_app_data))
            && !managed_workspace
                .as_ref()
                .is_some_and(|root| path.starts_with(root))
        {
            return Err("请选择工作目录中的成果文件。应用内部记录由备份自动管理。".into());
        }
        selected.insert(path);
    }
    Ok(selected.into_iter().collect())
}

#[tauri::command]
pub async fn backup_export(
    app: AppHandle,
    access: State<'_, crate::shell_fs::FilesystemAccess>,
    ui_state: BTreeMap<String, String>,
    artifact_paths: Option<Vec<String>>,
) -> Result<Option<String>, String> {
    let home = crate::paths::echo_agent_home_dir();
    let app_data = crate::paths::desktop_data_dir(&app)?;
    let paths = artifact_paths.unwrap_or_default();
    let selected = selected_artifacts(&home, &app_data, &access, paths)?;
    let (home, app_data) = tauri::async_runtime::spawn_blocking(move || {
        backup_sources(&home, &app_data)?;
        Ok::<_, String>((home, app_data))
    })
    .await
    .map_err(|e| e.to_string())??;
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("备份 EchoPilot 数据")
        .set_file_name("echoagent-backup.zip")
        .add_filter("ZIP", &["zip"])
        .save_file(move |path| {
            let _ = tx.send(path);
        });
    let Some(path) = rx.await.map_err(|e| e.to_string())? else {
        return Ok(None);
    };
    let path = path.into_path().map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        export_with_artifacts(&home, &app_data, &path, ui_state, &selected)?;
        Ok(Some(path.to_string_lossy().into_owned()))
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn backup_inspect(
    app: AppHandle,
    state: State<'_, BackupState>,
) -> Result<Option<Preview>, String> {
    if state.1.load(Ordering::Acquire) {
        return Err("备份恢复正在进行，请稍候".into());
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("选择要恢复的备份")
        .add_filter("ZIP", &["zip"])
        .pick_file(move |path| {
            let _ = tx.send(path);
        });
    let Some(path) = rx.await.map_err(|e| e.to_string())? else {
        return Ok(None);
    };
    let path = path.into_path().map_err(|e| e.to_string())?;
    let (preview, copy) = tauri::async_runtime::spawn_blocking(move || {
        let home = crate::paths::echo_agent_home_dir();
        let token = uuid::Uuid::now_v7().to_string();
        let copy = home.join(format!("restore-candidate-{token}.zip"));
        let mut output = tempfile::NamedTempFile::new_in(&home).map_err(|e| e.to_string())?;
        copy_hash(
            File::open(path).map_err(|e| e.to_string())?,
            &mut output,
            MAX_TOTAL,
        )?;
        output.as_file().sync_all().map_err(|e| e.to_string())?;
        crate::paths::harden_private_file(output.path())?;
        let temporary = tempfile::tempdir_in(home).map_err(|e| e.to_string())?;
        let manifest = match unpack(output.path(), temporary.path()) {
            Ok(value) => value,
            Err(error) => {
                let _ = fs::remove_file(copy);
                return Err(error);
            }
        };
        crate::paths::replace_file_atomically(output.path(), &copy)?;
        Ok::<_, String>((
            Preview {
                token,
                created_at: manifest.created_at,
                file_count: manifest.files.len(),
                total_bytes: manifest.files.iter().map(|entry| entry.bytes).sum(),
                ui_keys: manifest.ui_state.keys().cloned().collect(),
                portable_artifact_count: manifest
                    .files
                    .iter()
                    .filter(|entry| portable_artifact_entry(&entry.name))
                    .count(),
            },
            copy,
        ))
    })
    .await
    .map_err(|e| e.to_string())??;
    let mut guard = state.0.lock().map_err(|e| e.to_string())?;
    if state.1.load(Ordering::Acquire) {
        let _ = fs::remove_file(copy);
        return Err("备份恢复已开始，当前选择不会替换正在恢复的备份".into());
    }
    if let Some((_, old)) = guard.take() {
        let _ = fs::remove_file(old);
    }
    *guard = Some((preview.token.clone(), copy));
    Ok(Some(preview))
}
#[tauri::command]
pub async fn backup_restore(
    app: AppHandle,
    state: State<'_, BackupState>,
    token: String,
) -> Result<(), String> {
    let operation = RestoreOperation::begin(&state.1)?;
    let source = {
        let mut guard = state.0.lock().map_err(|e| e.to_string())?;
        let (expected, path) = guard.as_ref().ok_or("请先选择并校验备份")?;
        if expected != &token {
            return Err("备份预览已过期，请重新选择".into());
        }
        let path = path.clone();
        guard.take();
        path
    };
    let pending = crate::paths::echo_agent_home_dir().join("restore-pending.zip");
    // Recording confirmation must succeed before a pending restore is made
    // visible to the next startup; a refused exit never schedules restoration.
    if let Err(error) = crate::prepare_application_exit(&app).await {
        *state.0.lock().map_err(|e| e.to_string())? = Some((token, source));
        return Err(error);
    }
    if let Err(error) = stage_restore_candidate(&source, &pending) {
        crate::abort_prepared_exit(&app, error.clone(), false);
        let mut guard = state.0.lock().map_err(|e| e.to_string())?;
        if guard.is_none() {
            *guard = Some((token, source));
        }
        return Err(error);
    }
    if let Err(error) = crate::restart_prepared_application(app).await {
        if let Err(rollback) = fs::remove_file(&pending) {
            operation.keep_until_restart();
            return Err(format!(
                "{error}；待恢复文件撤销失败：{rollback}。原备份已保留，请先修复目录权限"
            ));
        }
        let mut guard = state.0.lock().map_err(|e| e.to_string())?;
        if guard.is_none() {
            *guard = Some((token, source));
        }
        return Err(error);
    }
    if let Err(error) = fs::remove_file(&source) {
        tracing::warn!(%error, "validated backup candidate retained after scheduling restart");
    }
    operation.keep_until_restart();
    Ok(())
}
#[tauri::command]
pub fn backup_restored_ui() -> Result<Option<BTreeMap<String, String>>, String> {
    read_restored_ui(&crate::paths::echo_agent_home_dir())
}

fn read_restored_ui(home: &Path) -> Result<Option<BTreeMap<String, String>>, String> {
    match crate::shell_fs::read_regular_file_bounded_io(&home.join(RESTORED_UI), MAX_UI_BYTES) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|e| e.to_string()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}
#[tauri::command]
pub fn backup_acknowledge_ui() -> Result<(), String> {
    let home = crate::paths::echo_agent_home_dir();
    let path = home.join(RESTORED_UI);
    if path.exists() {
        let error = home.join("restore-error.txt");
        if error.exists() {
            fs::remove_file(error).map_err(|e| e.to_string())?;
        }
        fs::remove_file(path).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum UiArchiveKind {
    LegacyWorkspace,
    DeferredRestore,
}

impl UiArchiveKind {
    fn directory(self) -> &'static str {
        match self {
            Self::LegacyWorkspace => LEGACY_UI_DIR,
            Self::DeferredRestore => RECOVERY_UI_DIR,
        }
    }

    fn filename(self) -> &'static str {
        match self {
            Self::LegacyWorkspace => "旧版工作台档案.json",
            Self::DeferredRestore => "待恢复的界面数据.json",
        }
    }
}

fn archive_ui_snapshot(
    home: &Path,
    kind: UiArchiveKind,
    records: &BTreeMap<String, String>,
) -> Result<(), String> {
    let bytes = validate_ui_snapshot(
        records,
        matches!(kind, UiArchiveKind::LegacyWorkspace),
        MAX_UI_ARCHIVE_BYTES,
    )?;
    if !records.is_empty() {
        let root = home.join(kind.directory());
        if let Ok(metadata) = fs::symlink_metadata(&root) {
            if !metadata.is_dir() || metadata.file_type().is_symlink() {
                return Err("界面档案目录无效".into());
            }
        }
        let name = format!("{:x}.json", Sha256::digest(&bytes));
        crate::paths::write_private_file(&root.join(name), &bytes)?;
    }
    Ok(())
}

fn read_ui_archive(path: &Path, name: &str, kind: UiArchiveKind) -> Result<Vec<u8>, String> {
    let bytes = crate::shell_fs::read_regular_file_bounded(path, MAX_UI_ARCHIVE_BYTES)?;
    if name != format!("{:x}.json", Sha256::digest(&bytes)) {
        return Err("界面档案内容与标识不一致".into());
    }
    let records = serde_json::from_slice(&bytes).map_err(|error| error.to_string())?;
    validate_ui_snapshot(
        &records,
        matches!(kind, UiArchiveKind::LegacyWorkspace),
        MAX_UI_ARCHIVE_BYTES,
    )?;
    Ok(bytes)
}

#[tauri::command]
pub(crate) fn backup_archive_legacy_ui(records: BTreeMap<String, String>) -> Result<(), String> {
    archive_ui_snapshot(
        &crate::paths::echo_agent_home_dir(),
        UiArchiveKind::LegacyWorkspace,
        &records,
    )
}

#[tauri::command]
pub(crate) fn backup_defer_restored_ui() -> Result<(), String> {
    defer_restored_ui(&crate::paths::echo_agent_home_dir())
}

fn defer_restored_ui(home: &Path) -> Result<(), String> {
    if let Some(records) = read_restored_ui(home)? {
        archive_ui_snapshot(home, UiArchiveKind::DeferredRestore, &records)?;
        fs::remove_file(home.join(RESTORED_UI)).map_err(|error| error.to_string())?;
    }
    Ok(())
}

fn archived_ui_paths(home: &Path, kind: UiArchiveKind) -> Result<Vec<PathBuf>, String> {
    let root = home.join(kind.directory());
    let metadata = match fs::symlink_metadata(&root) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.to_string()),
    };
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return Err("界面档案目录无效".into());
    }
    let mut paths = Vec::new();
    for entry in fs::read_dir(&root).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        if entry
            .file_type()
            .map_err(|error| error.to_string())?
            .is_file()
            && allowed(&format!(
                "{}/{}",
                kind.directory(),
                entry.file_name().to_string_lossy()
            ))
        {
            paths.push(entry.path());
        }
    }
    paths.sort_unstable();
    Ok(paths)
}

#[tauri::command]
pub(crate) fn backup_has_legacy_ui() -> Result<bool, String> {
    Ok(!archived_ui_paths(
        &crate::paths::echo_agent_home_dir(),
        UiArchiveKind::LegacyWorkspace,
    )?
    .is_empty())
}

#[tauri::command]
pub(crate) fn backup_has_deferred_ui() -> Result<bool, String> {
    Ok(!archived_ui_paths(
        &crate::paths::echo_agent_home_dir(),
        UiArchiveKind::DeferredRestore,
    )?
    .is_empty())
}

#[tauri::command]
pub(crate) async fn backup_export_ui_archive(
    app: AppHandle,
    kind: UiArchiveKind,
    records: BTreeMap<String, String>,
) -> Result<Option<String>, String> {
    let home = crate::paths::echo_agent_home_dir();
    let archives = archived_ui_paths(&home, kind)?;
    if archives.is_empty() && records.is_empty() {
        return Err(match kind {
            UiArchiveKind::LegacyWorkspace => "没有可导出的旧版工作台草稿或队列",
            UiArchiveKind::DeferredRestore => "没有待恢复的界面数据",
        }
        .into());
    }
    let local_bytes = validate_ui_snapshot(&records, true, MAX_UI_ARCHIVE_BYTES)?;
    let Some(path) =
        crate::meeting_minutes::choose_save_path(&app, "导出界面档案", kind.filename(), "json")
            .await?
    else {
        return Ok(None);
    };
    tauri::async_runtime::spawn_blocking(move || {
        crate::legacy_workspace::ensure_workspace_available(&path)?;
        let parent = path.parent().ok_or("无效的档案保存目录")?;
        let mut output =
            tempfile::NamedTempFile::new_in(parent).map_err(|error| error.to_string())?;
        crate::paths::harden_private_file(output.path())?;
        let write = |err: std::io::Error| format!("导出档案失败：{err}");
        output
            .write_all(b"{\"version\":1,\"snapshots\":[\n")
            .map_err(write)?;
        let mut separator: &[u8] = b"";
        for archive in archives {
            let name = archive
                .file_name()
                .and_then(|name| name.to_str())
                .ok_or("界面档案名称无效")?;
            let bytes = read_ui_archive(&archive, name, kind)?;
            output.write_all(separator).map_err(write)?;
            output.write_all(&bytes).map_err(write)?;
            separator = b",\n";
        }
        if !records.is_empty() {
            output.write_all(separator).map_err(write)?;
            output.write_all(&local_bytes).map_err(write)?;
        }
        output.write_all(b"\n]}\n").map_err(write)?;
        output.as_file().sync_all().map_err(write)?;
        crate::paths::replace_file_atomically(output.path(), &path)?;
        Ok(Some(path.to_string_lossy().into_owned()))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn desktop_permission_stays_local_through_export_and_legacy_restore() {
        let root = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        let entry = crate::desktop_preferences::BACKUP_ENTRY;
        let existing =
            br#"{"automationEnabled":true,"closeToTray":false,"showNotificationTaskTitle":true}"#;
        let preferences = |dir: &Path| source_path(dir, dir, entry);
        fs::write(preferences(source.path()), existing).unwrap();
        let exported = root.path().join("export.zip");
        export(source.path(), source.path(), &exported, BTreeMap::new()).unwrap();
        let staging = tempfile::tempdir().unwrap();
        unpack(&exported, staging.path()).unwrap();
        let portable: serde_json::Value =
            serde_json::from_slice(&fs::read(staging.path().join(entry)).unwrap()).unwrap();
        assert!(portable.get("automationEnabled").is_none());
        assert_eq!(portable["closeToTray"], false);
        assert_eq!(portable["showNotificationTaskTitle"], true);

        for local in [None, Some(false), Some(true)] {
            let target = tempfile::tempdir().unwrap();
            if let Some(enabled) = local {
                fs::write(
                    preferences(target.path()),
                    serde_json::json!({"automationEnabled": enabled, "closeToTray": true})
                        .to_string(),
                )
                .unwrap();
            }
            let mut archive =
                ZipWriter::new(File::create(target.path().join("restore-pending.zip")).unwrap());
            let options = SimpleFileOptions::default();
            archive.start_file(entry, options).unwrap();
            archive.write_all(existing).unwrap();
            archive.start_file("manifest.json", options).unwrap();
            let manifest = Manifest {
                version: 1,
                created_at: chrono::Utc::now().to_rfc3339(),
                files: vec![Entry {
                    name: entry.to_owned(),
                    bytes: existing.len() as u64,
                    sha256: format!("{:x}", Sha256::digest(existing)),
                }],
                ui_state: BTreeMap::new(),
                home: source.path().to_string_lossy().into_owned(),
                app_data: source.path().to_string_lossy().into_owned(),
                portable_artifacts: BTreeMap::new(),
            };
            serde_json::to_writer(&mut archive, &manifest).unwrap();
            archive.finish().unwrap();
            apply_pending_at(target.path(), target.path()).unwrap();
            let restored: serde_json::Value =
                serde_json::from_slice(&fs::read(preferences(target.path())).unwrap()).unwrap();
            assert_eq!(
                restored["automationEnabled"].as_bool().unwrap_or(false),
                local.unwrap_or(false)
            );
            assert_eq!(restored["closeToTray"], false);
            assert_eq!(restored["showNotificationTaskTitle"], true);
        }
    }

    #[test]
    fn export_inside_backed_up_directory_excludes_its_own_output() {
        let home = tempfile::tempdir().unwrap();
        let projects = home.path().join("projects");
        fs::create_dir(&projects).unwrap();
        fs::write(projects.join("季度总结.txt"), "retained project data").unwrap();
        // The same save location can use a different spelling (for example a
        // macOS system alias or a path selected through a linked directory).
        let archive = projects.canonicalize().unwrap().join("备份.zip");

        for _ in 0..2 {
            export(home.path(), home.path(), &archive, BTreeMap::new()).unwrap();

            let staging = tempfile::tempdir().unwrap();
            let manifest = unpack(&archive, staging.path()).unwrap();
            let names: Vec<_> = manifest.files.into_iter().map(|file| file.name).collect();
            assert_eq!(names, ["projects/季度总结.txt"]);
            assert_eq!(
                fs::read_to_string(staging.path().join("projects/季度总结.txt")).unwrap(),
                "retained project data"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn export_refuses_linked_data_roots_and_preserves_the_previous_backup() {
        let home = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let archive = home.path().join("backup.zip");
        fs::write(&archive, b"previous backup").unwrap();
        std::os::unix::fs::symlink(outside.path(), home.path().join("projects")).unwrap();
        std::os::unix::fs::symlink(outside.path().join("missing"), home.path().join("sessions"))
            .unwrap();

        let error = export(home.path(), home.path(), &archive, BTreeMap::new()).unwrap_err();

        assert!(error.contains("projects") && error.contains("sessions"));
        assert_eq!(fs::read(&archive).unwrap(), b"previous backup");
    }

    #[cfg(unix)]
    #[test]
    fn export_excludes_nested_links_without_copying_external_files() {
        let home = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        fs::write(
            outside.path().join("outside.txt"),
            "outside the backup scope",
        )
        .unwrap();
        fs::create_dir(home.path().join("sessions")).unwrap();
        fs::write(home.path().join("sessions/ordinary.json"), "{}").unwrap();
        std::os::unix::fs::symlink(outside.path(), home.path().join("sessions/nested")).unwrap();
        let archive = home.path().join("backup.zip");

        export(home.path(), home.path(), &archive, BTreeMap::new()).unwrap();

        let staging = tempfile::tempdir().unwrap();
        let manifest = unpack(&archive, staging.path()).unwrap();
        let names: Vec<_> = manifest.files.into_iter().map(|file| file.name).collect();
        assert_eq!(names, ["sessions/ordinary.json"]);
    }

    #[test]
    fn archived_draft_versions_and_deferred_ui_survive_full_backup_restore() {
        let source = tempfile::tempdir().unwrap();
        let target = tempfile::tempdir().unwrap();
        let draft = "echo-coding-plan-v1:repo:task";
        let legacy = UiArchiveKind::LegacyWorkspace;
        for text in ["用户编辑的计划", "备份里的计划"] {
            let records = BTreeMap::from([(draft.to_owned(), text.to_owned())]);
            archive_ui_snapshot(source.path(), legacy, &records).unwrap();
            archive_ui_snapshot(source.path(), legacy, &records).unwrap();
        }
        let deferred = BTreeMap::from([("echoagent.drafts.v1".into(), "待恢复的消息草稿".into())]);
        crate::paths::write_private_file(
            &source.path().join(RESTORED_UI),
            &validate_ui_snapshot(&deferred, false, MAX_UI_BYTES).unwrap(),
        )
        .unwrap();
        defer_restored_ui(source.path()).unwrap();
        assert!(read_restored_ui(source.path()).unwrap().is_none());

        export(
            source.path(),
            source.path(),
            &target.path().join("restore-pending.zip"),
            BTreeMap::new(),
        )
        .unwrap();
        apply_pending_at(target.path(), target.path()).unwrap();
        let read_archives = |kind: UiArchiveKind| {
            archived_ui_paths(target.path(), kind)
                .unwrap()
                .iter()
                .map(|path| {
                    serde_json::from_slice::<BTreeMap<String, String>>(&fs::read(path).unwrap())
                        .unwrap()
                })
                .collect::<Vec<_>>()
        };
        let mut plans = read_archives(legacy)
            .into_iter()
            .map(|snapshot| snapshot[draft].clone())
            .collect::<Vec<_>>();
        plans.sort();
        assert_eq!(plans, ["备份里的计划", "用户编辑的计划"]);
        assert_eq!(read_archives(UiArchiveKind::DeferredRestore), [deferred]);
    }

    #[test]
    fn backup_restores_document_revisions_under_rebased_identity() {
        use crate::document_store::{self, DocumentVersion, EditableDocument};
        let source = tempfile::tempdir().unwrap();
        let target = tempfile::tempdir().unwrap();
        let app_data = tempfile::tempdir().unwrap();
        let source_home = source.path().canonicalize().unwrap();
        let target_home = target.path().canonicalize().unwrap();
        let old_path = source_home.join("projects/report.docx");
        let new_path = target_home.join("projects/report.docx");
        let original = serde_json::json!({"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"原稿"}]}]});
        let edited = serde_json::json!({"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"已保存但未导出"}]}]});
        let mut record = EditableDocument {
            id: document_store::identity("task-a", &old_path),
            session_id: "task-a".into(),
            path: old_path.to_string_lossy().into_owned(),
            title: "report".into(),
            revision: 2,
            exported_revision: 1,
            file_sha256: format!("{:x}", Sha256::digest(b"original")),
            byte_size: 8,
            document: edited.clone(),
            saved_at: 2,
            actor: "fixture".into(),
            history: vec![DocumentVersion {
                revision: 1,
                saved_at: 1,
                actor: "fixture".into(),
                document: original.clone(),
            }],
            pending_export: None,
            external_change: false,
        };
        document_store::write(&source_home, &record).unwrap();
        let old_id = record.id.clone();
        fs::write(
            source_home.join("document-workspaces/.tmp-live-write"),
            b"not committed",
        )
        .unwrap();
        let pending = target_home.join("restore-pending.zip");
        export(&source_home, app_data.path(), &pending, BTreeMap::new()).unwrap();
        apply_pending_at(&target_home, app_data.path()).unwrap();

        record.id = document_store::identity("task-a", &new_path);
        assert!(document_store::read(&target_home, &old_id)
            .unwrap()
            .is_none());
        let restored = crate::document_workspace::recovered_draft_at(
            &target_home,
            "task-a",
            &target_home,
            &new_path,
        )
        .unwrap()
        .unwrap();
        assert_eq!(restored.id, record.id);
        assert_eq!(Path::new(&restored.path), new_path);
        assert_eq!((restored.revision, restored.exported_revision), (2, 1));
        assert_eq!(restored.document, edited);
        assert_eq!(restored.history[0].document, original);
        assert!(!new_path.exists());
        assert!(!target
            .path()
            .join("document-workspaces/.tmp-live-write")
            .exists());
    }

    #[test]
    fn same_home_restore_recreates_missing_managed_tasks_without_fabricating_files() {
        use echo_agent_runtime::util::echo_agent_home::encode_cwd_dirname;
        for long_home in [false, true] {
            let base = tempfile::tempdir().unwrap();
            // Long paths use several legal components, rather than a single
            // component exceeding the filesystem's 255-byte name limit.
            let home = if long_home {
                base.path()
                    .join("profile".repeat(20))
                    .join("nested".repeat(20))
            } else {
                base.path().join("profile")
            };
            let cwd = home.join("workspaces/default/Tasks/00000000-0000-4000-8000-000000000001");
            fs::create_dir_all(&cwd).unwrap();
            fs::write(cwd.join("business.txt"), "not part of the history backup").unwrap();
            let directory = encode_cwd_dirname(&cwd.to_string_lossy());
            let session_root = home.join("sessions").join(&directory);
            fs::create_dir_all(session_root.join("saved-session")).unwrap();
            if long_home {
                fs::write(session_root.join(".cwd"), cwd.to_string_lossy().as_bytes()).unwrap();
            }
            fs::write(
                session_root.join("saved-session/summary.json"),
                serde_json::json!({
                    "session_id":"saved-session", "cwd":cwd, "generated_title":"同路径恢复"
                })
                .to_string(),
            )
            .unwrap();
            let archive = home.join("restore-pending.zip");
            export(&home, &home, &archive, BTreeMap::new()).unwrap();
            fs::remove_dir_all(home.join("sessions")).unwrap();
            fs::remove_dir_all(home.join("workspaces")).unwrap();
            apply_pending_at(&home, &home).unwrap();
            assert!(
                cwd.is_dir(),
                "restoring to the same home must produce an openable task"
            );
            assert!(fs::read_dir(&cwd).unwrap().next().is_none());
            let sessions =
                crate::sessions::list_all_sessions_from_root(&home.join("sessions")).unwrap();
            assert_eq!(sessions.len(), 1);
            assert_eq!(Path::new(&sessions[0].cwd), cwd.canonicalize().unwrap());
        }
    }

    #[test]
    fn same_home_restore_preserves_existing_managed_workspace_files() {
        let home = tempfile::tempdir().unwrap();
        let cwd = home
            .path()
            .join("workspaces/default/Tasks/00000000-0000-4000-8000-000000000001");
        fs::create_dir_all(&cwd).unwrap();
        let directory =
            echo_agent_runtime::util::echo_agent_home::encode_cwd_dirname(&cwd.to_string_lossy());
        let session = home
            .path()
            .join("sessions")
            .join(directory)
            .join("saved-session");
        fs::create_dir_all(&session).unwrap();
        fs::write(
            session.join("summary.json"),
            serde_json::json!({"session_id":"saved-session","cwd":cwd}).to_string(),
        )
        .unwrap();
        export(
            home.path(),
            home.path(),
            &home.path().join("restore-pending.zip"),
            BTreeMap::new(),
        )
        .unwrap();
        let business = cwd.join("business.txt");
        fs::write(&business, "newer workspace content").unwrap();
        apply_pending_at(home.path(), home.path()).unwrap();
        assert_eq!(
            fs::read_to_string(business).unwrap(),
            "newer workspace content"
        );
    }

    #[test]
    fn restored_sessions_rebase_authoritative_directories_and_openable_managed_cwds() {
        use echo_agent_runtime::util::echo_agent_home::encode_cwd_dirname;
        // Exercise both URL-encoded -> hashed and hashed -> URL-encoded paths.
        for long_source in [false, true] {
            let source_base = tempfile::tempdir().unwrap();
            let target_base = tempfile::tempdir().unwrap();
            let deep = "long-profile-".repeat(13);
            let source = if long_source {
                source_base.path().join(&deep)
            } else {
                source_base.path().join("source")
            };
            let target = if long_source {
                target_base.path().join("target")
            } else {
                target_base.path().join(&deep)
            };
            fs::create_dir_all(&source).unwrap();
            fs::create_dir_all(&target).unwrap();
            let task = "00000000-0000-4000-8000-000000000001";
            let old_cwd = source.join("workspaces/default/Tasks").join(task);
            let new_cwd = target.join("workspaces/default/Tasks").join(task);
            fs::create_dir_all(&old_cwd).unwrap();
            let old_directory = encode_cwd_dirname(&old_cwd.to_string_lossy());
            let directory = source.join("sessions").join(&old_directory);
            fs::create_dir_all(directory.join("saved-session")).unwrap();
            fs::write(directory.join(".cwd"), old_cwd.to_string_lossy().as_bytes()).unwrap();
            fs::write(
                directory.join("saved-session/summary.json"),
                serde_json::json!({
                    "session_id":"saved-session", "cwd":old_cwd, "generated_title":"恢复验收"
                })
                .to_string(),
            )
            .unwrap();
            // Control reproduces the old JSON-only rewrite: the catalog rejects
            // the mismatch between the CWD and its authoritative directory.
            let control = tempfile::tempdir().unwrap();
            let wrong = control.path().join(&old_directory).join("saved-session");
            fs::create_dir_all(&wrong).unwrap();
            fs::write(
                wrong.join("summary.json"),
                serde_json::json!({"session_id":"saved-session", "cwd":new_cwd}).to_string(),
            )
            .unwrap();
            assert!(crate::sessions::list_all_sessions_from_root(control.path())
                .unwrap()
                .is_empty());
            export(
                &source,
                &source,
                &target.join("restore-pending.zip"),
                BTreeMap::new(),
            )
            .unwrap();
            apply_pending_at(&target, &target).unwrap();
            let rows =
                crate::sessions::list_all_sessions_from_root(&target.join("sessions")).unwrap();
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0].session_id, "saved-session");
            assert_eq!(Path::new(&rows[0].cwd), new_cwd.canonicalize().unwrap());
            let new_directory = target
                .join("sessions")
                .join(encode_cwd_dirname(&new_cwd.to_string_lossy()));
            assert_eq!(
                fs::read_to_string(new_directory.join(".cwd")).unwrap(),
                new_cwd.to_string_lossy()
            );
            assert!(new_cwd.is_dir());
            assert!(
                fs::read_dir(&new_cwd).unwrap().next().is_none(),
                "History recovery must not fabricate business files"
            );
        }
    }

    #[test]
    fn restore_rebases_workflow_library_without_sessions_and_removes_obsolete_publication() {
        use echo_agent_core::prompt::skills::workflow_skill_dir;
        let source = tempfile::tempdir().unwrap();
        let target = tempfile::tempdir().unwrap();
        let source_root = source.path().canonicalize().unwrap();
        let target_root = target.path().canonicalize().unwrap();
        let old_cwd = source_root.join("workspaces/default");
        let new_cwd = target_root.join("workspaces/default");
        fs::create_dir_all(&old_cwd).unwrap();
        fs::create_dir_all(&new_cwd).unwrap();
        let archived = workflow_skill_dir(&source_root, &old_cwd);
        fs::create_dir_all(&archived).unwrap();
        fs::write(
            archived.join("library.json"),
            serde_json::json!({
                "workspace": old_cwd.canonicalize().unwrap(),
                "workflows": []
            })
            .to_string(),
        )
        .unwrap();
        let destination = workflow_skill_dir(&target_root, &new_cwd);
        let stale =
            destination.join("skills/echo-workflow-00000000-0000-0000-0000-000000000001/SKILL.md");
        fs::create_dir_all(stale.parent().unwrap()).unwrap();
        fs::write(&stale, "stale publication").unwrap();
        let unrelated = workflow_skill_dir(&target_root, &target_root)
            .join("skills/echo-workflow-00000000-0000-0000-0000-000000000002/SKILL.md");
        fs::create_dir_all(unrelated.parent().unwrap()).unwrap();
        fs::write(&unrelated, "unrelated workspace").unwrap();

        export(
            &source_root,
            &source_root,
            &target_root.join("restore-pending.zip"),
            BTreeMap::new(),
        )
        .unwrap();
        apply_pending_at(&target_root, &target_root).unwrap();

        assert!(!stale.exists());
        assert!(unrelated.exists());
        let (workspace, _) =
            crate::legacy_workflow_skills::backup_library_identity(&destination).unwrap();
        assert_eq!(
            workflow_backup_key(workspace.as_deref().unwrap()),
            workflow_backup_key(&new_cwd.to_string_lossy())
        );
    }

    #[test]
    fn restore_does_not_create_external_or_forged_workspaces() {
        let source = tempfile::tempdir().unwrap();
        let target = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let cwd = outside.path().join("missing-repository");
        let directory =
            echo_agent_runtime::util::echo_agent_home::encode_cwd_dirname(&cwd.to_string_lossy());
        let session = source
            .path()
            .join("sessions")
            .join(directory)
            .join("external-session");
        fs::create_dir_all(&session).unwrap();
        fs::write(
            session.join("summary.json"),
            serde_json::json!({"session_id":"external-session", "cwd":cwd}).to_string(),
        )
        .unwrap();
        export(
            source.path(),
            source.path(),
            &target.path().join("restore-pending.zip"),
            BTreeMap::new(),
        )
        .unwrap();
        apply_pending_at(target.path(), target.path()).unwrap();
        assert!(!cwd.exists());
        assert_eq!(
            crate::sessions::list_all_sessions_from_root(&target.path().join("sessions"))
                .unwrap()
                .len(),
            1
        );
        assert!(restore_managed_task_directory(
            target.path(),
            &target.path().join("workspaces/default/Tasks/../../escape")
        )
        .is_err());
    }

    #[cfg(unix)]
    #[test]
    fn restored_managed_task_rejects_a_linked_ancestor() {
        let target = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(outside.path(), target.path().join("workspaces")).unwrap();
        let cwd = target
            .path()
            .join("workspaces/default/Tasks/00000000-0000-4000-8000-000000000001");
        assert!(restore_managed_task_directory(target.path(), &cwd).is_err());
        assert!(fs::read_dir(outside.path()).unwrap().next().is_none());
    }

    #[test]
    fn group_restore_accepts_legacy_database_without_cleanup_tables() {
        let source = tempfile::tempdir().unwrap();
        let target = tempfile::tempdir().unwrap();
        let c = rusqlite::Connection::open(source.path().join("collaboration.sqlite")).unwrap();
        c.execute_batch("CREATE TABLE groups(id TEXT PRIMARY KEY,data TEXT); CREATE TABLE messages(id TEXT PRIMARY KEY,data TEXT); CREATE TABLE work_items(id TEXT PRIMARY KEY,data TEXT); CREATE TABLE team_templates(id TEXT PRIMARY KEY,data TEXT);").unwrap();
        let archive = target.path().join("restore-pending.zip");
        export(source.path(), source.path(), &archive, BTreeMap::new()).unwrap();
        apply_pending_at(target.path(), target.path()).unwrap();
        assert!(target.path().join("collaboration.sqlite").exists());
    }

    #[test]
    fn group_database_backup_includes_wal_and_restore_rebases_paths_and_removes_old_sidecars() {
        let source = tempfile::tempdir().unwrap();
        let target = tempfile::tempdir().unwrap();
        let connection =
            rusqlite::Connection::open(source.path().join("collaboration.sqlite")).unwrap();
        connection.execute_batch("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE groups(id TEXT PRIMARY KEY,data TEXT); CREATE TABLE messages(id TEXT PRIMARY KEY,data TEXT); CREATE TABLE work_items(id TEXT PRIMARY KEY,data TEXT); CREATE TABLE team_templates(id TEXT PRIMARY KEY,data TEXT);").unwrap();
        let path = source.path().join("projects/shared/file.md");
        connection.execute_batch("CREATE TABLE group_deletions(group_id TEXT,session_id TEXT,cwd TEXT,PRIMARY KEY(group_id,session_id)); CREATE TABLE group_previews(id TEXT PRIMARY KEY,data TEXT,updated INTEGER); INSERT INTO group_previews VALUES('cached','{}',1);").unwrap();
        connection
            .execute(
                "INSERT INTO group_deletions VALUES('group','native',?1)",
                [source
                    .path()
                    .join("projects/shared")
                    .to_string_lossy()
                    .as_ref()],
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO messages VALUES('latest',?1)",
                [serde_json::json!({"attachments":[path]}).to_string()],
            )
            .unwrap();
        let archive = target.path().join("restore-pending.zip");
        export(source.path(), source.path(), &archive, BTreeMap::new()).unwrap();
        fs::write(
            target.path().join("collaboration.sqlite-wal"),
            "unrelated old WAL",
        )
        .unwrap();
        fs::write(
            target.path().join("collaboration.sqlite-shm"),
            "unrelated old SHM",
        )
        .unwrap();
        apply_pending_at(target.path(), target.path()).unwrap();
        assert!(!target.path().join("collaboration.sqlite-wal").exists());
        assert!(!target.path().join("collaboration.sqlite-shm").exists());
        let restored =
            rusqlite::Connection::open(target.path().join("collaboration.sqlite")).unwrap();
        let data: String = restored
            .query_row("SELECT data FROM messages WHERE id='latest'", [], |r| {
                r.get(0)
            })
            .unwrap();
        let data: serde_json::Value = serde_json::from_str(&data).unwrap();
        let retry_cwd: String = restored
            .query_row(
                "SELECT cwd FROM group_deletions WHERE group_id='group'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            retry_cwd,
            target.path().join("projects/shared").to_string_lossy()
        );
        assert_eq!(
            restored
                .query_row("SELECT count(*) FROM group_previews", [], |row| row
                    .get::<_, usize>(0))
                .unwrap(),
            0
        );
        assert_eq!(
            data["attachments"][0],
            target
                .path()
                .join("projects/shared/file.md")
                .to_string_lossy()
                .as_ref()
        );
    }

    #[test]
    fn restoration_is_exclusive_and_failures_release_the_lease() {
        let flag = AtomicBool::new(false);
        let operation = RestoreOperation::begin(&flag).unwrap();
        assert!(RestoreOperation::begin(&flag).is_err());
        drop(operation);
        assert!(RestoreOperation::begin(&flag).is_ok());
    }

    #[test]
    fn successful_restore_lease_stays_exclusive_until_restart() {
        let flag = AtomicBool::new(false);
        RestoreOperation::begin(&flag).unwrap().keep_until_restart();
        assert!(RestoreOperation::begin(&flag).is_err());
    }

    #[test]
    fn restore_staging_preserves_candidate_and_never_replaces_another_pending_backup() {
        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("candidate.zip");
        let another = root.path().join("another.zip");
        let pending = root.path().join("restore-pending.zip");
        fs::write(&source, b"validated candidate").unwrap();
        fs::write(&another, b"different backup").unwrap();
        stage_restore_candidate(&source, &pending).unwrap();
        assert_eq!(fs::read(&source).unwrap(), b"validated candidate");
        assert!(stage_restore_candidate(&another, &pending).is_err());
        assert_eq!(fs::read(&pending).unwrap(), b"validated candidate");
        fs::remove_file(&pending).unwrap();
        assert_eq!(fs::read(&source).unwrap(), b"validated candidate");
    }
    #[test]
    fn archive_round_trip_excludes_credentials_and_detects_corruption() {
        let home = tempfile::tempdir().unwrap();
        fs::write(home.path().join("config.toml"), "secret").unwrap();
        fs::write(home.path().join("echoagent-projects.json"), "[]").unwrap();
        let output = tempfile::tempdir().unwrap();
        let archive = output.path().join("backup.zip");
        export(home.path(), home.path(), &archive, BTreeMap::new()).unwrap();
        let staged = tempfile::tempdir().unwrap();
        let manifest = unpack(&archive, staged.path()).unwrap();
        assert_eq!(manifest.files.len(), 1);
        assert!(!staged.path().join("config.toml").exists());
        assert_eq!(
            fs::read_to_string(staged.path().join("echoagent-projects.json")).unwrap(),
            "[]"
        );
        let mut bad = manifest;
        bad.files[0].name = "sessions/../../config.toml".into();
        assert!(validate(&bad).is_err());
        assert!(!allowed("/tmp/escape"));
        assert!(!allowed("sessions/../config.toml"));
        assert!(!allowed("sessions/./alias"));
        assert!(!allowed("sessions//alias"));
        assert!(!allowed("sessions/data:stream"));
    }

    #[test]
    fn selected_external_artifact_is_restored_and_project_reference_is_relinked() {
        use echo_agent_runtime::util::echo_agent_home::encode_cwd_dirname;
        let home = tempfile::tempdir().unwrap();
        let external = tempfile::tempdir().unwrap();
        let target = tempfile::tempdir().unwrap();
        let artifact = external.path().join("report.md");
        let unrelated = external.path().join("private.txt");
        fs::write(&artifact, "portable report").unwrap();
        fs::write(&unrelated, "not selected").unwrap();
        let cwd = external.path().to_string_lossy();
        let session_root = home.path().join("sessions").join(encode_cwd_dirname(&cwd));
        let updates = session_root.join("original/updates.jsonl");
        fs::create_dir_all(updates.parent().unwrap()).unwrap();
        fs::write(session_root.join(".cwd"), cwd.as_bytes()).unwrap();
        let transcript = serde_json::json!({"method":"session/update","params":{"sessionId":"original","update":{
            "sessionUpdate":"tool_call_update", "toolCallId":"export", "status":"completed",
            "content":[{"type":"diff","path":"./report.md"}, {"type":"text","text":"report.md"}],
            "rawInput":{"path":"report.md","source":"private.txt"}
        }}});
        fs::write(&updates, format!("{transcript}\n")).unwrap();
        let project = serde_json::json!([{"id":"project","assets":[{"path": artifact}]}]);
        fs::write(
            home.path().join("echoagent-projects.json"),
            project.to_string(),
        )
        .unwrap();
        let archive = target.path().join("restore-pending.zip");
        let catalog = serde_json::json!([{"toolCallId":"export", "path":"report.md", "cwd":cwd}]);
        let ui_state =
            BTreeMap::from([("echoagent.task-artifacts.v1".into(), catalog.to_string())]);
        export_with_artifacts(
            home.path(),
            home.path(),
            &archive,
            ui_state,
            std::slice::from_ref(&artifact),
        )
        .unwrap();
        let staging = tempfile::tempdir().unwrap();
        let manifest = unpack(&archive, staging.path()).unwrap();
        let entry = manifest
            .portable_artifacts
            .get(portable_source_key(&artifact.to_string_lossy()).as_ref())
            .unwrap();
        assert!(portable_artifact_entry(entry));
        assert_eq!(manifest.portable_artifacts.len(), 1);
        assert_eq!(
            fs::read(staging.path().join(entry)).unwrap(),
            b"portable report"
        );
        assert!(!manifest
            .files
            .iter()
            .any(|entry| entry.name.contains("private.txt")));

        apply_pending_at(target.path(), target.path()).unwrap();
        assert_eq!(
            fs::read(target.path().join(entry)).unwrap(),
            b"portable report"
        );
        let recovered: serde_json::Value = serde_json::from_slice(
            &fs::read(target.path().join("echoagent-projects.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(
            recovered[0]["assets"][0]["path"],
            target.path().join(entry).to_string_lossy().as_ref()
        );
        let recovered_ui: BTreeMap<String, String> =
            serde_json::from_slice(&fs::read(target.path().join(RESTORED_UI)).unwrap()).unwrap();
        let recovered_catalog: serde_json::Value =
            serde_json::from_str(&recovered_ui["echoagent.task-artifacts.v1"]).unwrap();
        assert_eq!(
            recovered_catalog[0]["path"],
            target.path().join(entry).to_string_lossy().as_ref()
        );
        assert_eq!(recovered_catalog[0]["restoredCopy"], true);
        let restored_updates = target
            .path()
            .join(updates.strip_prefix(home.path()).unwrap());
        let restored: serde_json::Value =
            serde_json::from_slice(&fs::read(restored_updates).unwrap()).unwrap();
        let tool = &restored["params"]["update"];
        let expected = target.path().join(entry);
        assert_eq!(
            tool["rawInput"]["path"],
            expected.to_string_lossy().as_ref()
        );
        assert_eq!(
            tool["content"][0]["path"],
            expected.to_string_lossy().as_ref()
        );
        assert_eq!(tool["rawInput"]["source"], "private.txt");
        assert_eq!(tool["content"][1]["text"], "report.md");
        assert_eq!(fs::read(artifact).unwrap(), b"portable report");
    }

    #[test]
    fn portable_artifact_paths_resolve_windows_archive_spelling_on_any_host() {
        assert_eq!(
            portable_path_identity(r"Reports\..\Report.DOCX", Some(r"\\?\C:\Work")),
            Some("c:/work/report.docx".into())
        );
        assert_eq!(
            portable_path_identity(r"\\?\UNC\Server\Share\Report.md", None),
            portable_path_identity("//server/share/report.md", None)
        );
        assert_eq!(portable_path_identity("../report.md", Some("/")), None);
    }
}

#[tauri::command]
pub fn backup_last_error() -> Result<Option<String>, String> {
    let path = crate::paths::echo_agent_home_dir().join("restore-error.txt");
    if !path.exists() {
        return Ok(None);
    }
    fs::read_to_string(path)
        .map(Some)
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod recovery_tests {
    use super::*;

    #[test]
    fn current_group_read_progress_and_legacy_snapshot_survive_restore() {
        let source = tempfile::tempdir().unwrap();
        let target = tempfile::tempdir().unwrap();
        let records = BTreeMap::from([
            (
                "echoagent.group-read.v1".into(),
                r#"{"version":1,"data":{"legacy":4}}"#.into(),
            ),
            (
                "echoagent.group-read.v3".into(),
                r#"{"version":1,"data":{"current":18}}"#.into(),
            ),
        ]);
        export(
            source.path(),
            source.path(),
            &target.path().join("restore-pending.zip"),
            records.clone(),
        )
        .unwrap();
        apply_pending_at(target.path(), target.path()).unwrap();
        let restored = read_restored_ui(target.path()).unwrap().unwrap();
        assert_eq!(restored.len(), records.len());
        for (key, raw) in records {
            let expected: serde_json::Value = serde_json::from_str(&raw).unwrap();
            let actual: serde_json::Value = serde_json::from_str(&restored[&key]).unwrap();
            assert_eq!(actual, expected);
        }
    }

    #[test]
    fn overlay_without_automation_files_pauses_existing_target_work() {
        let source = tempfile::tempdir().unwrap();
        let target = tempfile::tempdir().unwrap();
        fs::write(
            target.path().join("echoagent-automations.json"),
            r#"{"automations":[{"id":"keep","status":"ACTIVE"}]}"#,
        )
        .unwrap();
        fs::write(target.path().join("echoagent-automation-records.json"), r#"{"records":[{"id":"queued","status":"queued","automationSnapshot":{}},{"id":"completed","status":"success"},{"id":"durable","automationId":"keep","automationName":"finished","status":"running","startedAt":"start","sessionId":"session","promptId":"prompt"}]}"#).unwrap();
        fs::create_dir_all(target.path().join("automation-terminal-outbox")).unwrap();
        let fact_name = format!("{:x}.json", Sha256::digest(b"durable"));
        fs::write(target.path().join("automation-terminal-outbox").join(&fact_name), r#"{"record_id":"durable","session_id":"session","prompt_id":"prompt","ok":true,"error":null,"finished_at":"original-end"}"#).unwrap();
        export(
            source.path(),
            source.path(),
            &target.path().join("restore-pending.zip"),
            BTreeMap::new(),
        )
        .unwrap();
        apply_pending_at(target.path(), target.path()).unwrap();
        let schedules: serde_json::Value = serde_json::from_slice(
            &fs::read(target.path().join("echoagent-automations.json")).unwrap(),
        )
        .unwrap();
        let records: serde_json::Value = serde_json::from_slice(
            &fs::read(target.path().join("echoagent-automation-records.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(schedules["automations"][0]["id"], "keep");
        assert_eq!(schedules["automations"][0]["status"], "PAUSED");
        assert_eq!(records["records"][0]["status"], "failed");
        assert_eq!(records["records"][1]["status"], "success");
        assert_eq!(records["records"][2]["status"], "success");
        assert_eq!(records["records"][2]["finishedAt"], "original-end");
        let fact: serde_json::Value = serde_json::from_slice(
            &fs::read(
                target
                    .path()
                    .join("automation-terminal-outbox")
                    .join(fact_name),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(fact["external_claimed"], true);
        assert_eq!(fact["completion"]["push"], false);
    }

    #[test]
    fn zip_restore_retains_completed_fact_and_removes_target_only_jobs() {
        let source = tempfile::tempdir().unwrap();
        let target = tempfile::tempdir().unwrap();
        fs::write(source.path().join("echoagent-automation-records.json"), serde_json::to_vec(&serde_json::json!({"records":[{
            "id":"run", "automationId":"automation", "automationName":"finished", "status":"running", "startedAt":"start", "sessionId":"session", "promptId":"prompt"
        }]})).unwrap()).unwrap();
        let outbox = source.path().join("automation-terminal-outbox");
        fs::create_dir_all(&outbox).unwrap();
        let name = format!("{:x}.json", Sha256::digest(b"run"));
        fs::write(outbox.join(&name), serde_json::to_vec(&serde_json::json!({"record_id":"run","session_id":"session","prompt_id":"prompt","ok":true,"error":null,"finished_at":"original-end"})).unwrap()).unwrap();
        fs::create_dir_all(target.path().join("automation-terminal-outbox")).unwrap();
        fs::write(
            target
                .path()
                .join("automation-terminal-outbox/obsolete.json"),
            b"old-target-job",
        )
        .unwrap();
        export(
            source.path(),
            source.path(),
            &target.path().join("restore-pending.zip"),
            BTreeMap::new(),
        )
        .unwrap();
        apply_pending_at(target.path(), target.path()).unwrap();
        assert!(!target
            .path()
            .join("automation-terminal-outbox/obsolete.json")
            .exists());
        let history: serde_json::Value = serde_json::from_slice(
            &fs::read(target.path().join("echoagent-automation-records.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(history["records"][0]["status"], "success");
        assert_eq!(history["records"][0]["finishedAt"], "original-end");
        let fact: serde_json::Value = serde_json::from_slice(
            &fs::read(target.path().join("automation-terminal-outbox").join(name)).unwrap(),
        )
        .unwrap();
        assert_eq!(fact["external_claimed"], true);
        assert_eq!(fact["completion"]["push"], false);
        apply_pending_at(target.path(), target.path()).unwrap();
    }

    #[test]
    fn export_limits_match_manifest_and_archive_readers() {
        assert!(validate_export_size(MAX_MANIFEST_BYTES, MAX_TOTAL).is_ok());
        assert!(validate_export_size(MAX_MANIFEST_BYTES + 1, MAX_TOTAL - 1).is_err());
        assert!(validate_export_size(MAX_MANIFEST_BYTES - 1, MAX_TOTAL + 1).is_err());
    }

    #[test]
    fn restore_rebases_paths_without_editing_prompts_messages_and_drafts() {
        let manifest = Manifest {
            version: 1,
            created_at: String::new(),
            files: vec![],
            ui_state: BTreeMap::new(),
            home: "/old".into(),
            app_data: "/old/app".into(),
            portable_artifacts: BTreeMap::from([(
                "/old/report".into(),
                "restored-artifacts/report".into(),
            )]),
        };
        let mut value = serde_json::json!({
            "automations": [{"prompt":"/old/请原样保留", "cwds":["/old/task"]}],
            "messages":[{"text":"/old/report", "attachments":["/old/app/a"]}],
            "drafts": ["保留", "/old/report"],
            "session_workspaces": {"one":"/old/task"}
        });
        rebase_value(
            &mut value,
            &manifest,
            Path::new("/new"),
            Path::new("/new/app"),
        );
        assert_eq!(value["automations"][0]["prompt"], "/old/请原样保留");
        assert_eq!(value["messages"][0]["text"], "/old/report");
        assert_eq!(value["drafts"][1], "/old/report");
        assert_eq!(value["messages"][0]["attachments"][0], "/new/app/a");
        assert_eq!(value["automations"][0]["cwds"][0], "/new/task");
        assert_eq!(value["session_workspaces"]["one"], "/new/task");
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("manifest.json");
        let id = uuid::Uuid::new_v4().to_string();
        let old = format!("/old/meetings/{id}/recording.wav");
        let record = serde_json::json!({"id":id,"audioPath":old,"transcript":old});
        fs::write(&file, record.to_string()).unwrap();
        prepare_file(
            &file,
            &format!("meetings/{id}/manifest.json"),
            &manifest,
            dir.path(),
            Path::new("/new/app"),
            None,
            &BTreeMap::new(),
        )
        .unwrap();
        let restored: serde_json::Value = serde_json::from_slice(&fs::read(file).unwrap()).unwrap();
        assert_eq!(
            restored["audioPath"],
            serde_json::json!(dir.path().join("meetings").join(id).join("recording.wav"))
        );
        assert_eq!(restored["transcript"], old);
    }

    #[test]
    fn recording_restore_uses_the_new_copy_even_if_the_origin_changes_or_disappears() {
        let source = tempfile::tempdir().unwrap();
        let target = tempfile::tempdir().unwrap();
        let id = uuid::Uuid::now_v7().to_string();
        let relative = Path::new("meetings").join(&id);
        let old = source.path().join(&relative);
        fs::create_dir_all(&old).unwrap();
        let audio = old.join("recording.wav");
        fs::write(&audio, b"archived recording").unwrap();
        let record = serde_json::json!({"id":id, "audioPath":audio, "transcript":audio});
        fs::write(old.join("manifest.json"), record.to_string()).unwrap();
        export(
            source.path(),
            source.path(),
            &target.path().join("restore-pending.zip"),
            BTreeMap::new(),
        )
        .unwrap();
        fs::write(&audio, b"different recording").unwrap();
        apply_pending_at(target.path(), target.path()).unwrap();
        let new = target.path().join(relative);
        let record: serde_json::Value =
            serde_json::from_slice(&fs::read(new.join("manifest.json")).unwrap()).unwrap();
        let restored = Path::new(record["audioPath"].as_str().unwrap());
        assert_eq!(restored, new.join("recording.wav"));
        assert_eq!(record["transcript"], serde_json::json!(audio));
        assert_eq!(fs::read(restored).unwrap(), b"archived recording");
        drop(source);
        assert_eq!(fs::read(restored).unwrap(), b"archived recording");
    }

    #[test]
    fn restore_is_committed_once_and_pauses_work_without_replaying_it() {
        let source = tempfile::tempdir().unwrap();
        fs::write(
            source.path().join("echoagent-automations.json"),
            r#"{"automations":[{"status":"ACTIVE"}]}"#,
        )
        .unwrap();
        fs::write(source.path().join("echoagent-automation-records.json"), r#"{"records":[{"status":"queued","automationSnapshot":{}},{"status":"running"},{"status":"success"}]}"#).unwrap();
        fs::create_dir_all(source.path().join("clipboard-images/item")).unwrap();
        fs::write(
            source.path().join("clipboard-images/item/image.png"),
            b"image",
        )
        .unwrap();
        let target = tempfile::tempdir().unwrap();
        let ui = BTreeMap::from([(
            "echoagent.draft-attachments.v1".into(),
            serde_json::json!({"version":1,"data":{"s":[source.path().join("clipboard-images/item/image.png")]}}).to_string(),
        )]);
        export(
            source.path(),
            source.path(),
            &target.path().join("restore-pending.zip"),
            ui,
        )
        .unwrap();
        apply_pending_at(target.path(), target.path()).unwrap();
        assert!(!target.path().join("restore-pending.zip").exists());
        assert!(!target.path().join("restore-journal.json").exists());
        let automations: serde_json::Value = serde_json::from_slice(
            &fs::read(target.path().join("echoagent-automations.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(automations["automations"][0]["status"], "PAUSED");
        let records: serde_json::Value = serde_json::from_slice(
            &fs::read(target.path().join("echoagent-automation-records.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(records["records"][0]["status"], "failed");
        assert_eq!(records["records"][1]["status"], "failed");
        assert_eq!(records["records"][2]["status"], "success");
        assert_eq!(
            fs::read(target.path().join("clipboard-images/item/image.png")).unwrap(),
            b"image"
        );
        let ui: BTreeMap<String, String> =
            serde_json::from_slice(&fs::read(target.path().join("restore-ui.json")).unwrap())
                .unwrap();
        let attachments: serde_json::Value =
            serde_json::from_str(&ui["echoagent.draft-attachments.v1"]).unwrap();
        assert_eq!(
            Path::new(attachments["data"]["s"][0].as_str().unwrap()),
            target.path().join("clipboard-images/item/image.png")
        );
        apply_pending_at(target.path(), target.path()).unwrap();
        assert!(target.path().join("restore-ui.json").exists());
    }

    #[test]
    fn interrupted_restore_rolls_back_but_committed_restore_does_not() {
        for committed in [false, true] {
            let home = tempfile::tempdir().unwrap();
            fs::create_dir(home.path().join("restore-previous-test")).unwrap();
            fs::write(
                home.path()
                    .join("restore-previous-test/echoagent-projects.json"),
                b"old",
            )
            .unwrap();
            fs::write(home.path().join("echoagent-projects.json"), b"new").unwrap();
            fs::write(home.path().join("restore-ui.json"), b"new-ui").unwrap();
            let journal = Journal {
                files: vec![("echoagent-projects.json".into(), true)],
                previous: "restore-previous-test".into(),
                committed,
                old_ui: Some(b"old-ui".to_vec()),
            };
            fs::write(
                home.path().join("restore-journal.json"),
                serde_json::to_vec(&journal).unwrap(),
            )
            .unwrap();
            rollback(home.path(), home.path()).unwrap();
            assert_eq!(
                fs::read(home.path().join("echoagent-projects.json")).unwrap(),
                if committed { b"new" } else { b"old" }
            );
            assert_eq!(
                fs::read(home.path().join("restore-ui.json")).unwrap(),
                if committed { b"new-ui" } else { b"old-ui" }
            );
        }
    }

    #[test]
    fn damaged_archive_never_replaces_existing_data() {
        let home = tempfile::tempdir().unwrap();
        fs::write(home.path().join("echoagent-projects.json"), b"keep").unwrap();
        let manifest = Manifest {
            version: 1,
            created_at: "now".into(),
            home: String::new(),
            app_data: String::new(),
            ui_state: BTreeMap::new(),
            portable_artifacts: BTreeMap::new(),
            files: vec![Entry {
                name: "echoagent-projects.json".into(),
                bytes: 4,
                sha256: "0".repeat(64),
            }],
        };
        let mut zip =
            ZipWriter::new(File::create(home.path().join("restore-pending.zip")).unwrap());
        zip.start_file("echoagent-projects.json", SimpleFileOptions::default())
            .unwrap();
        zip.write_all(b"evil").unwrap();
        zip.start_file("manifest.json", SimpleFileOptions::default())
            .unwrap();
        zip.write_all(&serde_json::to_vec(&manifest).unwrap())
            .unwrap();
        zip.finish().unwrap();
        assert!(apply_pending_at(home.path(), home.path())
            .unwrap_err()
            .contains("校验失败"));
        assert_eq!(
            fs::read(home.path().join("echoagent-projects.json")).unwrap(),
            b"keep"
        );
    }
}
