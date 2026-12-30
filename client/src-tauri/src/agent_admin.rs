//! Higher-level EchoAgent admin extensions — bridges the upstream `echo.agent/*` methods that
//! drive EchoAgent-equivalent features:
//!
//! - **Memory** (资料库): read/rewrite canonical global + hashed workspace
//!   memory, flush active sessions and run consolidation.
//! - **Session search** (历史检索): `echo.agent/session/search` over EchoAgent's FTS5.
//! - **Rewind** (回溯): `echo.agent/rewind/{execute,points}`.
//! - **Prompt history** (命令面板): `echo.agent/prompt_history`.
//! - **Slash commands** ("/ 调用技能与指令"): `echo.agent/commands/list`.
//! - **Session fork/info/close**: `echo.agent/session/{fork,info,close}`.
//! - **Plan mode**: idempotent ACP `session/set_mode` requests.
//! - **Folder trust**: `echo.agent/folder_trust/request` responses.
//! - **Subagent / task observation**: `echo.agent/{subagent,task}/*`.
//!
//! All ACP calls go through `ext::call_ext` / `call_ext_value`. File-backed
//! reads (memory markdown) go through direct fs (EchoAgent doesn't expose list).

use std::collections::HashSet;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use echo_agent_runtime::session::fork::{ForkSessionRequest, ForkSessionResponse};
use echo_agent_runtime::session::memory::{
    init_sqlite_vec, storage::normalize_memory_content, MemoryIndex, MemoryScope, MemoryStorage,
};
use echo_agent_runtime::session::RewindMode as RuntimeRewindMode;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, State};

use crate::ext::{call_ext, raw_params};
use crate::harness::bridge::{FolderTrustOutcome, FolderTrusts};
use crate::harness::state::HarnessState;
use crate::shell_fs::FilesystemAccess;

// ========================================================================
// Memory (资料库)
// ========================================================================

const MEMORY_FILE: &str = "MEMORY.md";
const MAX_MEMORY_FILE_BYTES: u64 = 2 * 1024 * 1024;
const MAX_MEMORY_SCAN_ENTRIES: usize = 4_096;
const MAX_MEMORY_RESULTS: usize = 512;
const MAX_MEMORY_RESULT_BYTES: u64 = 16 * 1024 * 1024;
const MAX_ADMIN_ID_CHARS: usize = 256;
const MAX_REWRITE_CONTEXT_BYTES: usize = 256 * 1024;
const MAX_ADMIN_ACTION_STRING_BYTES: usize = 64 * 1024;
const MAX_ADMIN_ACTION_TOTAL_BYTES: usize = 256 * 1024;
const MAX_ADMIN_ACTION_NODES: usize = 2_048;
const MAX_ADMIN_RESPONSE_TOTAL_BYTES: usize = 8 * 1024 * 1024;
const MAX_ADMIN_RESPONSE_STRING_BYTES: usize = 256 * 1024;
const MAX_ADMIN_RESPONSE_NODES: usize = 100_000;
const MAX_REWIND_PROMPT_BYTES: usize = 4 * 1024 * 1024;
const MAX_ADMIN_RESULTS: usize = 2_000;
const MAX_ADMIN_LISTED_PLUGINS: usize = 4_096;
const MAX_LOCAL_PATH_CHARS: usize = 4_096;
const MAX_REMOTE_SOURCE_CHARS: usize = 2_048;

#[derive(Default)]
struct AdminCapabilities {
    plugin_ids: HashSet<String>,
    plugin_roots: HashSet<PathBuf>,
    plugin_directories: std::collections::HashMap<String, PathBuf>,
    plugin_config_paths: std::collections::HashMap<PathBuf, String>,
}

fn admin_capabilities() -> &'static Mutex<AdminCapabilities> {
    static CAPABILITIES: OnceLock<Mutex<AdminCapabilities>> = OnceLock::new();
    CAPABILITIES.get_or_init(|| Mutex::new(AdminCapabilities::default()))
}

pub(crate) fn clear_runtime_capabilities() {
    *admin_capabilities()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = AdminCapabilities::default();
}

fn memory_mutation_lock() -> &'static Mutex<()> {
    echo_agent_runtime::session::memory::storage::memory_mutation_lock()
}

fn valid_admin_id(value: &str) -> bool {
    !value.trim().is_empty()
        && value.chars().count() <= MAX_ADMIN_ID_CHARS
        && !value.chars().any(char::is_control)
}

fn bounded_text(value: String, max_chars: usize) -> String {
    if value.chars().count() <= max_chars {
        value
    } else {
        value.chars().take(max_chars).collect()
    }
}

fn require_live_session(state: &HarnessState, session_id: &str) -> Result<PathBuf, String> {
    if !valid_admin_id(session_id) {
        return Err("会话 ID 无效或过长".into());
    }
    state.session_workspace(session_id)
}

fn validate_json_budget(
    value: &serde_json::Value,
    remaining_bytes: &mut usize,
    remaining_nodes: &mut usize,
    max_string_bytes: usize,
    depth: usize,
) -> Result<(), String> {
    if depth > 32 || *remaining_nodes == 0 {
        return Err("IPC JSON 结构过于复杂".into());
    }
    *remaining_nodes -= 1;
    match value {
        serde_json::Value::String(value) => {
            if value.len() > max_string_bytes || value.len() > *remaining_bytes {
                return Err("IPC JSON 字符串或总大小超出限制".into());
            }
            *remaining_bytes -= value.len();
        }
        serde_json::Value::Array(values) => {
            for value in values {
                validate_json_budget(
                    value,
                    remaining_bytes,
                    remaining_nodes,
                    max_string_bytes,
                    depth + 1,
                )?;
            }
        }
        serde_json::Value::Object(values) => {
            for (key, value) in values {
                if key.len() > max_string_bytes || key.len() > *remaining_bytes {
                    return Err("IPC JSON 键或总大小超出限制".into());
                }
                *remaining_bytes -= key.len();
                validate_json_budget(
                    value,
                    remaining_bytes,
                    remaining_nodes,
                    max_string_bytes,
                    depth + 1,
                )?;
            }
        }
        _ => {}
    }
    Ok(())
}

fn validate_admin_action(value: &serde_json::Value) -> Result<(), String> {
    let mut remaining_bytes = MAX_ADMIN_ACTION_TOTAL_BYTES;
    let mut remaining_nodes = MAX_ADMIN_ACTION_NODES;
    validate_json_budget(
        value,
        &mut remaining_bytes,
        &mut remaining_nodes,
        MAX_ADMIN_ACTION_STRING_BYTES,
        0,
    )
}

fn validate_admin_response(value: &serde_json::Value) -> Result<(), String> {
    let mut remaining_bytes = MAX_ADMIN_RESPONSE_TOTAL_BYTES;
    let mut remaining_nodes = MAX_ADMIN_RESPONSE_NODES;
    validate_json_budget(
        value,
        &mut remaining_bytes,
        &mut remaining_nodes,
        MAX_ADMIN_RESPONSE_STRING_BYTES,
        0,
    )
    .map_err(|_| "Agent Runtime 返回的管理数据过大".to_string())
}

/// One canonical memory document. Global and workspace `MEMORY.md` files are
/// editable. Per-session summaries can be viewed and deleted, but not edited,
/// because their content is generated by the Runtime.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryEntry {
    /// "global" | "workspace" | "session".
    pub scope: String,
    /// `MEMORY.md` for editable documents; a basename for generated session summaries.
    pub path: String,
    pub content: String,
    pub size: u64,
    /// SHA-256 of the file contents, used for optimistic concurrency control.
    pub revision: String,
    /// Last modified timestamp (RFC 3339), when available.
    pub modified_at: Option<String>,
    pub read_only: bool,
}

fn global_memory_dir() -> PathBuf {
    crate::paths::echo_agent_home_dir().join("memory")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MemoryEntryScope {
    Global,
    Workspace,
    Session,
}

impl MemoryEntryScope {
    fn parse(value: &str) -> Result<Self, String> {
        match value {
            "global" => Ok(Self::Global),
            "workspace" => Ok(Self::Workspace),
            "session" => Ok(Self::Session),
            _ => Err(format!("unknown memory scope: {value}")),
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Global => "global",
            Self::Workspace => "workspace",
            Self::Session => "session",
        }
    }

    fn writable(self) -> Result<MemoryScope, String> {
        match self {
            Self::Global => Ok(MemoryScope::Global),
            Self::Workspace => Ok(MemoryScope::Workspace),
            Self::Session => Err("session summaries cannot be edited".into()),
        }
    }
}

fn memory_storage(cwd: Option<&str>) -> Result<MemoryStorage, String> {
    let workspace = cwd
        .map(PathBuf::from)
        .unwrap_or_else(|| dirs::home_dir().unwrap_or_else(|| PathBuf::from(".")));
    if cwd.is_some() && !workspace.is_absolute() {
        return Err("cwd must be an absolute path".into());
    }
    Ok(MemoryStorage::new(
        &workspace,
        Some(global_memory_dir().as_path()),
    ))
}

fn open_memory_index_at(
    storage: &MemoryStorage,
    db_path: &Path,
) -> Result<Option<MemoryIndex>, String> {
    let metadata = match std::fs::symlink_metadata(db_path) {
        Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_file() => {
            return Err(format!(
                "memory index must be a regular file: {}",
                db_path.display()
            ));
        }
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("inspect {}: {error}", db_path.display())),
    };
    if metadata.len() == 0 {
        return Ok(None);
    }

    init_sqlite_vec();
    MemoryIndex::open_or_create_preserving_dimensions(
        db_path,
        storage.clone(),
        Default::default(),
        crate::harness::agent_runtime::MEMORY_EMBEDDING_DIMENSIONS,
    )
    .map(Some)
    .map_err(|error| format!("open memory index {}: {error}", db_path.display()))
}

fn purge_memory_index_paths(storage: &MemoryStorage, paths: &[PathBuf]) -> Result<usize, String> {
    let mut removed = 0usize;
    for db in workspace_index_paths(storage.workspace_dir())? {
        let Some(mut index) = open_memory_index_at(storage, &db)? else {
            continue;
        };
        for path in paths {
            removed =
                removed.saturating_add(index.delete_path(path).map_err(|error| {
                    format!("purge memory index for {}: {error}", path.display())
                })?);
        }
    }
    Ok(removed)
}

fn workspace_index_paths(directory: &Path) -> Result<Vec<PathBuf>, String> {
    let entries = match std::fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.to_string()),
    };
    let mut paths = Vec::new();
    for (position, entry) in entries.enumerate() {
        if position >= MAX_MEMORY_SCAN_ENTRIES {
            return Err("工作区记忆索引数量超过安全处理上限".into());
        }
        let entry = entry.map_err(|error| error.to_string())?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        let generation = name.starts_with("index-v3-")
            && name.ends_with(".sqlite")
            && name.len() == 32
            && name.as_bytes()[9..25].iter().all(u8::is_ascii_hexdigit);
        if name != "index.sqlite" && !generation {
            continue;
        }
        let metadata =
            std::fs::symlink_metadata(entry.path()).map_err(|error| error.to_string())?;
        if !metadata.is_file() || metadata.file_type().is_symlink() {
            return Err("memory index must be a regular file".into());
        }
        paths.push(entry.path());
    }
    paths.sort();
    Ok(paths)
}

/// Global MEMORY.md is copied into every workspace search index. Keep all
/// existing indexes in sync even when a live session disabled file watching.
fn memory_index_paths(
    storage: &MemoryStorage,
    scope: MemoryEntryScope,
) -> Result<Vec<PathBuf>, String> {
    if scope != MemoryEntryScope::Global {
        return workspace_index_paths(storage.workspace_dir());
    }
    let mut paths = Vec::new();
    match std::fs::read_dir(storage.global_dir()) {
        Ok(entries) => {
            for (position, entry) in entries.enumerate() {
                if position >= MAX_MEMORY_SCAN_ENTRIES {
                    return Err("工作区记忆索引数量超过安全处理上限".into());
                }
                let entry = entry.map_err(|error| format!("scan memory indexes: {error}"))?;
                if !entry
                    .file_type()
                    .map_err(|error| error.to_string())?
                    .is_dir()
                {
                    continue;
                }
                paths.extend(workspace_index_paths(&entry.path())?);
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(format!("scan memory indexes: {error}")),
    }
    Ok(paths)
}

fn sync_memory_indexes(
    storage: &MemoryStorage,
    scope: MemoryEntryScope,
    target: &Path,
    deleted: bool,
) -> Result<(), String> {
    init_sqlite_vec();
    for db_path in memory_index_paths(storage, scope)? {
        match std::fs::symlink_metadata(&db_path) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(format!("inspect {}: {error}", db_path.display())),
            Ok(metadata) if metadata.is_file() && !metadata.file_type().is_symlink() => {}
            Ok(_) => {
                return Err(format!(
                    "memory index must be a regular file: {}",
                    db_path.display()
                ));
            }
        }
        let mut index = MemoryIndex::open_or_create_preserving_dimensions(
            &db_path,
            storage.clone(),
            Default::default(),
            crate::harness::agent_runtime::MEMORY_EMBEDDING_DIMENSIONS,
        )
        .map_err(|error| format!("open memory index {}: {error}", db_path.display()))?;
        if deleted {
            index
                .delete_path(target)
                .map_err(|error| format!("delete memory index {}: {error}", db_path.display()))?;
        } else {
            index
                .reindex_file(target, scope.as_str())
                .map_err(|error| format!("update memory index {}: {error}", db_path.display()))?;
        }
    }
    Ok(())
}

fn collect_markdown_files(dir: &Path, paths: &mut Vec<PathBuf>) -> Result<(), String> {
    match std::fs::symlink_metadata(dir) {
        Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_dir() => {
            return Err(format!(
                "session summary directory must be a real directory: {}",
                dir.display()
            ));
        }
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(format!("inspect {}: {error}", dir.display())),
    }

    for entry in std::fs::read_dir(dir)
        .map_err(|error| format!("read session summary directory {}: {error}", dir.display()))?
    {
        if paths.len() >= MAX_MEMORY_SCAN_ENTRIES {
            return Err("session summary count exceeds the safe cleanup limit".into());
        }
        let entry = entry.map_err(|error| format!("read session summary entry: {error}"))?;
        let file_type = entry
            .file_type()
            .map_err(|error| format!("inspect {}: {error}", entry.path().display()))?;
        let path = entry.path();
        if file_type.is_file() && path.extension().and_then(|value| value.to_str()) == Some("md") {
            paths.push(path);
        }
    }
    Ok(())
}

fn session_summary_paths(storage: &MemoryStorage) -> Result<Vec<PathBuf>, String> {
    let sessions = storage.sessions_dir();
    let mut paths = Vec::new();
    collect_markdown_files(&sessions, &mut paths)?;
    collect_markdown_files(&sessions.join("archive"), &mut paths)?;
    collect_markdown_files(&sessions.join(".history"), &mut paths)?;

    // Also include stale indexed sources whose files have already disappeared.
    // Otherwise a partial/manual deletion could leave sensitive text searchable
    // forever with no visible row from which the user can remove it.
    for db in workspace_index_paths(storage.workspace_dir())? {
        let Some(index) = open_memory_index_at(storage, &db)? else {
            continue;
        };
        let indexed = index
            .all_indexed_paths()
            .map_err(|error| format!("read memory index paths: {error}"))?;
        let mut seen = paths.iter().cloned().collect::<HashSet<_>>();
        for raw in indexed {
            let path = PathBuf::from(raw);
            if path.starts_with(&sessions) && seen.insert(path.clone()) {
                if paths.len() >= MAX_MEMORY_SCAN_ENTRIES {
                    return Err("session summary count exceeds the safe cleanup limit".into());
                }
                paths.push(path);
            }
        }
    }
    Ok(paths)
}

fn path_belongs_to_session(path: &Path, session_id: &str) -> bool {
    echo_agent_memory::storage::session_log_path_belongs_to(path, session_id)
}

fn remove_session_summary_paths(
    storage: &MemoryStorage,
    paths: Vec<PathBuf>,
) -> Result<usize, String> {
    if paths.is_empty() {
        return Ok(0);
    }
    // Purge search chunks before removing their source. This prevents deleted
    // content from remaining retrievable even if the filesystem watcher is late.
    purge_memory_index_paths(storage, &paths)?;
    let mut removed = 0usize;
    for path in paths {
        reject_symlink(&path)?;
        match std::fs::remove_file(&path) {
            Ok(()) => removed += 1,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(format!("delete {}: {error}", path.display())),
        }
    }
    Ok(removed)
}

fn delete_session_memory_artifacts_from_storage(
    storage: &MemoryStorage,
    session_id: &str,
) -> Result<usize, String> {
    let paths = session_summary_paths(storage)?
        .into_iter()
        .filter(|path| path_belongs_to_session(path, session_id))
        .collect();
    remove_session_summary_paths(storage, paths)
}

/// Cascade cleanup used after the source chat session has been deleted.
pub(crate) fn delete_session_memory_artifacts(
    cwd: &Path,
    session_id: &str,
) -> Result<usize, String> {
    let cwd = cwd
        .to_str()
        .ok_or_else(|| "workspace path is not valid UTF-8".to_string())?;
    let storage = memory_storage(Some(cwd))?;
    echo_agent_memory::records::forget_source(&storage, session_id).map_err(|e| e.to_string())?;
    let _guard = memory_mutation_lock()
        .lock()
        .map_err(|_| "记忆写入锁已损坏".to_string())?;
    delete_session_memory_artifacts_from_storage(&storage, session_id)
}

fn authorized_optional_cwd(
    filesystem: &FilesystemAccess,
    cwd: Option<String>,
) -> Result<Option<String>, String> {
    let Some(raw) = cwd.filter(|value| !value.trim().is_empty()) else {
        return Ok(None);
    };
    Ok(Some(
        filesystem
            .require_workspace(&raw)?
            .to_string_lossy()
            .into_owned(),
    ))
}

fn resolve_memory_path(
    storage: &MemoryStorage,
    scope: MemoryEntryScope,
    relative: &str,
) -> Result<PathBuf, String> {
    match scope {
        MemoryEntryScope::Global => {
            if relative != MEMORY_FILE {
                return Err("global memory path must be MEMORY.md".into());
            }
            Ok(storage.global_memory_file())
        }
        MemoryEntryScope::Workspace => {
            if relative != MEMORY_FILE {
                return Err("workspace memory path must be MEMORY.md".into());
            }
            Ok(storage.workspace_memory_file())
        }
        MemoryEntryScope::Session => {
            let relative = Path::new(relative);
            if relative.components().count() != 1
                || relative.extension().and_then(|value| value.to_str()) != Some("md")
            {
                return Err("invalid session memory path".into());
            }
            Ok(storage.sessions_dir().join(relative))
        }
    }
}

fn file_revision(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn reject_symlink(path: &Path) -> Result<(), String> {
    match std::fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_symlink() => Err(format!(
            "memory path must not be a symlink: {}",
            path.display()
        )),
        Ok(_) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("inspect {}: {error}", path.display())),
    }
}

fn ensure_real_memory_dir(path: &Path, create: bool, label: &str) -> Result<bool, String> {
    match std::fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_dir() => Err(format!(
            "{label} must be a real directory: {}",
            path.display()
        )),
        Ok(_) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound && !create => Ok(false),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            std::fs::create_dir(path)
                .map_err(|error| format!("create {label} {}: {error}", path.display()))?;
            crate::paths::harden_private_dir(path)?;
            Ok(true)
        }
        Err(error) => Err(format!("inspect {label} {}: {error}", path.display())),
    }
}

fn ensure_memory_hierarchy(
    storage: &MemoryStorage,
    scope: MemoryEntryScope,
    create: bool,
) -> Result<bool, String> {
    if !ensure_real_memory_dir(storage.global_dir(), create, "memory root")? {
        return Ok(false);
    }
    if scope == MemoryEntryScope::Global {
        return Ok(true);
    }
    if !storage.workspace_dir().starts_with(storage.global_dir()) {
        return Err("workspace memory directory escaped the memory root".into());
    }
    if !ensure_real_memory_dir(
        storage.workspace_dir(),
        create,
        "workspace memory directory",
    )? {
        return Ok(false);
    }
    if scope == MemoryEntryScope::Workspace {
        return Ok(true);
    }
    ensure_real_memory_dir(&storage.sessions_dir(), false, "session memory directory")
}

fn read_memory_bytes(path: &Path) -> Result<(Vec<u8>, std::fs::Metadata), String> {
    let metadata = std::fs::symlink_metadata(path)
        .map_err(|error| format!("read {}: {error}", path.display()))?;
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err(format!(
            "memory path is not a regular file: {}",
            path.display()
        ));
    }
    if metadata.len() > MAX_MEMORY_FILE_BYTES {
        return Err(format!(
            "memory file exceeds {} MiB: {}",
            MAX_MEMORY_FILE_BYTES / 1024 / 1024,
            path.display()
        ));
    }

    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    let file = options
        .open(path)
        .map_err(|error| format!("read {}: {error}", path.display()))?;
    let opened_metadata = file
        .metadata()
        .map_err(|error| format!("inspect {}: {error}", path.display()))?;
    if !opened_metadata.is_file() || opened_metadata.len() > MAX_MEMORY_FILE_BYTES {
        return Err(format!(
            "memory path is not a bounded regular file: {}",
            path.display()
        ));
    }

    let mut bytes = Vec::with_capacity(opened_metadata.len() as usize);
    file.take(MAX_MEMORY_FILE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("read {}: {error}", path.display()))?;
    if bytes.len() as u64 > MAX_MEMORY_FILE_BYTES {
        return Err(format!(
            "memory file exceeds {} MiB: {}",
            MAX_MEMORY_FILE_BYTES / 1024 / 1024,
            path.display()
        ));
    }
    Ok((bytes, opened_metadata))
}

fn read_entry(
    storage: &MemoryStorage,
    scope: MemoryEntryScope,
    relative: &str,
) -> Result<MemoryEntry, String> {
    if !ensure_memory_hierarchy(storage, scope, false)? {
        return Err("memory directory does not exist".into());
    }
    let path = resolve_memory_path(storage, scope, relative)?;
    let (bytes, metadata) = read_memory_bytes(&path)?;
    let size = bytes.len() as u64;
    let revision = file_revision(&bytes);
    let content = String::from_utf8(bytes)
        .map_err(|_| format!("memory file is not valid UTF-8: {}", path.display()))?;
    let modified_at = metadata
        .modified()
        .ok()
        .map(chrono::DateTime::<chrono::Utc>::from)
        .map(|time| time.to_rfc3339());
    Ok(MemoryEntry {
        scope: scope.as_str().into(),
        path: relative.into(),
        content,
        size,
        revision,
        modified_at,
        read_only: scope == MemoryEntryScope::Session,
    })
}

fn list_memory(
    storage: &MemoryStorage,
    include_workspace: bool,
) -> Result<Vec<MemoryEntry>, String> {
    let mut entries = Vec::new();
    if ensure_memory_hierarchy(storage, MemoryEntryScope::Global, false)?
        && storage.global_memory_file().exists()
    {
        if let Ok(entry) = read_entry(storage, MemoryEntryScope::Global, MEMORY_FILE) {
            entries.push(entry);
        }
    }
    if !include_workspace {
        return Ok(entries);
    }
    if storage.workspace_memory_file().exists() {
        if let Ok(entry) = read_entry(storage, MemoryEntryScope::Workspace, MEMORY_FILE) {
            entries.push(entry);
        }
    }
    if !ensure_memory_hierarchy(storage, MemoryEntryScope::Workspace, false)? {
        return Ok(entries);
    }
    let sessions_exist = ensure_memory_hierarchy(storage, MemoryEntryScope::Session, false)?;
    let mut session_names = if sessions_exist {
        std::fs::read_dir(storage.sessions_dir())
            .map_err(|error| format!("读取会话记忆目录失败：{error}"))?
            .take(MAX_MEMORY_SCAN_ENTRIES)
            .filter_map(Result::ok)
            .filter_map(|entry| {
                let file_type = entry.file_type().ok()?;
                let path = entry.path();
                if !file_type.is_file()
                    || path.extension().and_then(|value| value.to_str()) != Some("md")
                {
                    return None;
                }
                path.file_name()?.to_str().map(str::to_owned)
            })
            .collect::<Vec<_>>()
    } else {
        Vec::new()
    };
    session_names.sort_by(|left, right| right.cmp(left));
    let mut total_bytes = entries.iter().map(|entry| entry.size).sum::<u64>();
    for name in session_names {
        if entries.len() >= MAX_MEMORY_RESULTS || total_bytes >= MAX_MEMORY_RESULT_BYTES {
            break;
        }
        let Ok(entry) = read_entry(storage, MemoryEntryScope::Session, &name) else {
            continue;
        };
        if total_bytes.saturating_add(entry.size) > MAX_MEMORY_RESULT_BYTES {
            continue;
        }
        total_bytes += entry.size;
        entries.push(entry);
    }
    Ok(entries)
}

#[tauri::command]
pub fn memory_list(
    filesystem: State<'_, FilesystemAccess>,
    cwd: Option<String>,
) -> Result<Vec<MemoryEntry>, String> {
    let cwd = authorized_optional_cwd(&filesystem, cwd)?;
    let storage = memory_storage(cwd.as_deref())?;
    list_memory(&storage, cwd.is_some())
}

#[tauri::command]
pub fn memory_get(
    filesystem: State<'_, FilesystemAccess>,
    scope: String,
    path: String,
    cwd: Option<String>,
) -> Result<String, String> {
    let scope = MemoryEntryScope::parse(&scope)?;
    let cwd = authorized_optional_cwd(&filesystem, cwd)?;
    if scope != MemoryEntryScope::Global && cwd.is_none() {
        return Err("cwd required for workspace memory".into());
    }
    Ok(read_entry(&memory_storage(cwd.as_deref())?, scope, &path)?.content)
}

fn check_expected_revision(path: &Path, expected: Option<&str>) -> Result<(), String> {
    match std::fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound && expected == Some("") => {
            return Ok(());
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err("记忆文件已被删除，请刷新后重试".into());
        }
        Err(error) => return Err(format!("read {}: {error}", path.display())),
        Ok(_) => {}
    }
    let (bytes, _) = read_memory_bytes(path)?;
    match expected {
        Some(value) if file_revision(&bytes) == value => Ok(()),
        _ => Err("记忆已被其他会话修改，请刷新后重试".into()),
    }
}

#[tauri::command]
pub fn memory_save(
    filesystem: State<'_, FilesystemAccess>,
    scope: String,
    path: String,
    content: String,
    cwd: Option<String>,
    expected_revision: Option<String>,
) -> Result<MemoryEntry, String> {
    if content.len() as u64 > MAX_MEMORY_FILE_BYTES {
        return Err(format!(
            "memory content exceeds {} MiB",
            MAX_MEMORY_FILE_BYTES / 1024 / 1024
        ));
    }
    let scope = MemoryEntryScope::parse(&scope)?;
    scope.writable()?;
    let cwd = authorized_optional_cwd(&filesystem, cwd)?;
    if scope == MemoryEntryScope::Workspace && cwd.is_none() {
        return Err("cwd required for workspace memory".into());
    }
    let storage = memory_storage(cwd.as_deref())?;
    let target = resolve_memory_path(&storage, scope, &path)?;
    let _guard = memory_mutation_lock()
        .lock()
        .map_err(|_| "记忆写入锁已损坏".to_string())?;
    ensure_memory_hierarchy(&storage, scope, true)?;
    reject_symlink(&target)?;
    check_expected_revision(&target, expected_revision.as_deref())?;
    crate::paths::write_private_file(&target, content.as_bytes())?;
    sync_memory_indexes(&storage, scope, &target, false)
        .map_err(|error| format!("记忆文件已保存，但检索索引更新失败：{error}"))?;
    read_entry(&storage, scope, &path)
}

/// Append one normalized note to a canonical memory file. This is the write
/// primitive used by the editor's "new memory" action and `/remember`.
#[tauri::command]
pub fn memory_append(
    filesystem: State<'_, FilesystemAccess>,
    scope: String,
    content: String,
    cwd: Option<String>,
) -> Result<MemoryEntry, String> {
    if content.trim().is_empty() {
        return Err("memory content cannot be empty".into());
    }
    if content.len() as u64 > MAX_MEMORY_FILE_BYTES {
        return Err(format!(
            "memory content exceeds {} MiB",
            MAX_MEMORY_FILE_BYTES / 1024 / 1024
        ));
    }
    let scope = MemoryEntryScope::parse(&scope)?;
    scope.writable()?;
    let cwd = authorized_optional_cwd(&filesystem, cwd)?;
    if scope == MemoryEntryScope::Workspace && cwd.is_none() {
        return Err("cwd required for workspace memory".into());
    }
    let storage = memory_storage(cwd.as_deref())?;
    let target = resolve_memory_path(&storage, scope, MEMORY_FILE)?;
    if scope == MemoryEntryScope::Workspace && storage.is_ephemeral() {
        return Err("临时工作区不持久化工作区记忆".into());
    }
    let _guard = memory_mutation_lock()
        .lock()
        .map_err(|_| "记忆写入锁已损坏".to_string())?;
    ensure_memory_hierarchy(&storage, scope, true)?;
    reject_symlink(&target)?;
    let normalized = normalize_memory_content(&content);
    let mut combined = match std::fs::symlink_metadata(&target) {
        Ok(_) => read_memory_bytes(&target)?.0,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(error) => return Err(format!("inspect {}: {error}", target.display())),
    };
    let separator = if combined.is_empty() { "" } else { "\n\n" };
    if combined
        .len()
        .saturating_add(separator.len())
        .saturating_add(normalized.len())
        > MAX_MEMORY_FILE_BYTES as usize
    {
        return Err(format!(
            "memory file would exceed {} MiB",
            MAX_MEMORY_FILE_BYTES / 1024 / 1024
        ));
    }
    combined.extend_from_slice(separator.as_bytes());
    combined.extend_from_slice(normalized.as_bytes());
    crate::paths::write_private_file(&target, &combined)?;
    sync_memory_indexes(&storage, scope, &target, false)
        .map_err(|error| format!("记忆文件已保存，但检索索引更新失败：{error}"))?;
    read_entry(&storage, scope, MEMORY_FILE)
}

#[tauri::command]
pub fn memory_delete(
    filesystem: State<'_, FilesystemAccess>,
    scope: String,
    path: String,
    cwd: Option<String>,
    expected_revision: Option<String>,
) -> Result<(), String> {
    let scope = MemoryEntryScope::parse(&scope)?;
    let cwd = authorized_optional_cwd(&filesystem, cwd)?;
    if scope != MemoryEntryScope::Global && cwd.is_none() {
        return Err("cwd required for workspace or session memory".into());
    }
    let storage = memory_storage(cwd.as_deref())?;
    let target = resolve_memory_path(&storage, scope, &path)?;
    let _guard = memory_mutation_lock()
        .lock()
        .map_err(|_| "记忆写入锁已损坏".to_string())?;
    if !ensure_memory_hierarchy(&storage, scope, false)? {
        return Err("记忆目录不存在".into());
    }
    reject_symlink(&target)?;
    check_expected_revision(&target, expected_revision.as_deref())?;
    sync_memory_indexes(&storage, scope, &target, true)?;
    std::fs::remove_file(&target).map_err(|error| format!("delete {}: {error}", target.display()))
}

/// Delete every generated session summary for the selected workspace,
/// including already-consolidated archives and atomic-write history copies.
#[tauri::command]
pub fn memory_clear_session_summaries(
    filesystem: State<'_, FilesystemAccess>,
    cwd: String,
) -> Result<usize, String> {
    let cwd = authorized_optional_cwd(&filesystem, Some(cwd))?
        .ok_or_else(|| "cwd required for session memory".to_string())?;
    let storage = memory_storage(Some(&cwd))?;
    let _guard = memory_mutation_lock()
        .lock()
        .map_err(|_| "记忆写入锁已损坏".to_string())?;
    let paths = session_summary_paths(&storage)?;
    remove_session_summary_paths(&storage, paths)
}

/// Rewrite one editor buffer via the active session's model. The Runtime only
/// returns rewritten text; the caller explicitly reviews and saves it.
#[tauri::command]
pub async fn memory_rewrite(
    state: State<'_, HarnessState>,
    session_id: String,
    raw_text: String,
    context_summary: String,
) -> Result<String, String> {
    require_live_session(&state, &session_id)?;
    if raw_text.len() as u64 > MAX_MEMORY_FILE_BYTES {
        return Err("待改写内容不能超过 2 MiB".into());
    }
    if context_summary.len() > MAX_REWRITE_CONTEXT_BYTES {
        return Err("改写上下文不能超过 256 KiB".into());
    }
    let tx = state
        .tx
        .lock()
        .unwrap()
        .clone()
        .ok_or("agent not initialized")?;
    let params = raw_params(&serde_json::json!({
        "sessionId": session_id,
        "rawText": raw_text,
        "contextSummary": context_summary,
    }));
    let value: serde_json::Value = call_ext(&tx, "echo.agent/memory/rewrite", params)
        .await
        .map_err(|e| e.to_string())?;
    let rewritten = value
        .get("rewritten")
        .and_then(serde_json::Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| "memory rewrite response missing rewritten text".to_string())?;
    if rewritten.len() as u64 > MAX_MEMORY_FILE_BYTES {
        return Err("Agent Runtime 返回的改写内容超过 2 MiB".into());
    }
    Ok(rewritten)
}

/// Flush in-flight memory writes to disk (`echo.agent/memory/flush`).
#[tauri::command]
pub async fn memory_flush(
    state: State<'_, HarnessState>,
    session_id: String,
) -> Result<bool, String> {
    require_live_session(&state, &session_id)?;
    let tx = state
        .tx
        .lock()
        .unwrap()
        .clone()
        .ok_or("agent not initialized")?;
    // The upstream flush request predates the camelCase rewrite request and
    // intentionally deserializes this one field as snake_case.
    let params = raw_params(&serde_json::json!({ "session_id": session_id }));
    let value: serde_json::Value = call_ext(&tx, "echo.agent/memory/flush", params)
        .await
        .map_err(|e| e.to_string())?;
    value
        .get("completed")
        .and_then(serde_json::Value::as_bool)
        .ok_or_else(|| "Agent Runtime 未返回记忆提取结果".to_string())
}

/// Run manual Runtime consolidation for the active session. This bypasses
/// periodic gates while returning the actual outcome and preserving Runtime
/// locking, indexing, notifications and failure handling.
#[tauri::command]
pub async fn memory_dream(
    app: AppHandle,
    state: State<'_, HarnessState>,
    session_id: String,
) -> Result<bool, String> {
    require_live_session(&state, &session_id)?;
    crate::harness::commands::ensure_runtime_ready(&app, &state, None).await?;
    let tx = state
        .tx
        .lock()
        .unwrap()
        .clone()
        .ok_or("agent not initialized")?;
    let params = raw_params(&serde_json::json!({ "session_id": session_id }));
    let value: serde_json::Value = call_ext(&tx, "echo.agent/memory/dream", params)
        .await
        .map_err(|error| error.to_string())?;
    value
        .get("changed")
        .and_then(serde_json::Value::as_bool)
        .ok_or_else(|| "Agent Runtime 未返回记忆整理结果".to_string())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PersonalMemorySnapshot {
    records: Vec<echo_agent_memory::records::MemoryRecord>,
    extraction: echo_agent_memory::records::MemoryActivity,
    retrieval: echo_agent_memory::records::RetrievalActivity,
    pending_count: usize,
    quarantined_count: usize,
    auto_processing_enabled: bool,
    enabled: bool,
    workspace_available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    dream_undo: Option<echo_agent_memory::dream::DreamUndoVersion>,
}

#[tauri::command]
pub fn memory_records_get(
    filesystem: State<'_, FilesystemAccess>,
    cwd: Option<String>,
) -> Result<PersonalMemorySnapshot, String> {
    let cwd = authorized_optional_cwd(&filesystem, cwd)?;
    let storage = memory_storage(cwd.as_deref())?;
    let records =
        echo_agent_memory::records::list(&storage, cwd.is_some()).map_err(|e| e.to_string())?;
    let pending_count = std::fs::read_dir(storage.workspace_dir().join("pending"))
        .map(|entries| {
            entries
                .flatten()
                .filter(|entry| {
                    entry.file_type().is_ok_and(|kind| kind.is_file())
                        && entry.path().extension().is_some_and(|ext| ext == "json")
                })
                .count()
        })
        .unwrap_or(0);
    let config = crate::harness::agent_config::memory_config_get()?;
    let dream_undo = cwd.as_ref().and_then(|_| {
        echo_agent_memory::dream::latest_undo_version(&storage)
            .inspect_err(|error| tracing::warn!(%error, "unable to read memory undo version"))
            .unwrap_or(None)
    });
    Ok(PersonalMemorySnapshot {
        records,
        extraction: {
            echo_agent_memory::records::recover_extraction_activity(&storage);
            echo_agent_memory::records::activity(&storage)
        },
        retrieval: echo_agent_memory::records::retrieval(&storage),
        pending_count,
        quarantined_count: std::fs::read_dir(storage.workspace_dir().join("pending/quarantine"))
            .map(|entries| {
                entries
                    .flatten()
                    .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_file()))
                    .count()
            })
            .unwrap_or(0),
        auto_processing_enabled: config.auto_flush_enabled,
        enabled: config.enabled,
        workspace_available: cwd.is_some() && !storage.is_ephemeral(),
        dream_undo,
    })
}

#[tauri::command]
pub fn memory_dream_undo(
    filesystem: State<'_, FilesystemAccess>,
    cwd: String,
    version: String,
) -> Result<(), String> {
    if !valid_rewind_revision(&version) {
        return Err("记忆整理版本无效".into());
    }
    let cwd = authorized_optional_cwd(&filesystem, Some(cwd))?.ok_or("请先选择工作区")?;
    let storage = memory_storage(Some(&cwd))?;
    ensure_memory_hierarchy(&storage, MemoryEntryScope::Workspace, false)?;
    let deleted = echo_agent_memory::dream::undo_latest_consolidation(&storage, &version)
        .map_err(|error| format!("无法撤销记忆整理：{error}"))?;
    sync_memory_indexes(
        &storage,
        MemoryEntryScope::Workspace,
        &storage.workspace_memory_file(),
        deleted,
    )
    .map_err(|error| format!("记忆已恢复，检索索引更新失败：{error}"))
}

fn sync_record_projection(storage: &MemoryStorage, scope: MemoryEntryScope) -> Result<(), String> {
    let root = if scope == MemoryEntryScope::Global {
        storage.global_dir()
    } else {
        storage.workspace_dir()
    };
    sync_memory_indexes(
        storage,
        scope,
        &root.join(echo_agent_memory::records::RECORD_DOCUMENT),
        false,
    )
    .map_err(|error| format!("记忆已保存，检索索引更新失败；下次检索会重试：{error}"))
}

#[tauri::command]
pub fn memory_record_save(
    filesystem: State<'_, FilesystemAccess>,
    cwd: Option<String>,
    input: echo_agent_memory::records::RecordInput,
) -> Result<echo_agent_memory::records::MemoryRecord, String> {
    let scope = MemoryEntryScope::parse(&input.scope)?;
    scope.writable()?;
    let cwd = authorized_optional_cwd(&filesystem, cwd)?;
    if scope == MemoryEntryScope::Workspace && cwd.is_none() {
        return Err("请先选择工作区".into());
    }
    if input.id.is_some() && input.expected_revision.is_none() {
        return Err("更新记忆需要当前版本，请刷新后重试".into());
    }
    let storage = memory_storage(cwd.as_deref())?;
    ensure_memory_hierarchy(&storage, scope, true)?;
    let record = echo_agent_memory::records::remember(&storage, input, None, false)
        .map_err(|e| e.to_string())?
        .ok_or("记忆未保存")?;
    sync_record_projection(&storage, scope)?;
    Ok(record)
}

#[tauri::command]
pub fn memory_record_retire(
    filesystem: State<'_, FilesystemAccess>,
    cwd: Option<String>,
    scope: String,
    id: String,
    revision: u64,
    completed: bool,
) -> Result<(), String> {
    let scope = MemoryEntryScope::parse(&scope)?;
    scope.writable()?;
    let cwd = authorized_optional_cwd(&filesystem, cwd)?;
    if scope == MemoryEntryScope::Workspace && cwd.is_none() {
        return Err("请先选择工作区".into());
    }
    let storage = memory_storage(cwd.as_deref())?;
    ensure_memory_hierarchy(&storage, scope, false)?;
    echo_agent_memory::records::retire(&storage, scope.as_str(), &id, Some(revision), completed)
        .map_err(|e| e.to_string())?;
    sync_record_projection(&storage, scope)
}

// ========================================================================
// Session search (FTS5)
// ========================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub session_id: String,
    pub cwd: Option<String>,
    pub title: Option<String>,
    /// Snippet of matched content (FTS5 highlights).
    pub snippet: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub snippet_segments: Option<Vec<(String, bool)>>,
    /// Match rank (lower = better).
    pub rank: Option<f64>,
    pub updated_at: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchPage {
    results: Vec<SearchHit>,
    next_offset: Option<u32>,
    bootstrapping: bool,
}

/// `echo.agent/session/search` response shape (defensive — varies by EchoAgent version).
#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum SearchResponse {
    Results {
        results: Vec<RawSearchHit>,
        #[serde(default, rename = "nextOffset")]
        next_offset: Option<u32>,
        #[serde(default)]
        bootstrapping: bool,
    },
    Hits(Vec<RawSearchHit>),
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawSearchHit {
    session_id: String,
    #[serde(default)]
    cwd: Option<String>,
    #[serde(default, alias = "summary")]
    title: Option<String>,
    #[serde(default)]
    snippet: Option<String>,
    #[serde(default)]
    snippet_segments: Option<Vec<(String, bool)>>,
    #[serde(default, alias = "score")]
    rank: Option<f64>,
    #[serde(default)]
    updated_at: Option<String>,
}

/// Full-text search across all sessions (EchoAgent's SQLite FTS5 index).
/// `cwd` optionally narrows to one workspace.
#[tauri::command]
pub async fn session_search(
    filesystem: State<'_, FilesystemAccess>,
    state: State<'_, HarnessState>,
    query: String,
    cwd: Option<String>,
    limit: Option<u32>,
) -> Result<Vec<SearchHit>, String> {
    Ok(
        search_session_page(&filesystem, &state, query, cwd, limit, 0)
            .await?
            .results,
    )
}

#[tauri::command]
pub async fn session_search_page(
    filesystem: State<'_, FilesystemAccess>,
    state: State<'_, HarnessState>,
    query: String,
    cwd: Option<String>,
    limit: Option<u32>,
    offset: Option<u32>,
) -> Result<SearchPage, String> {
    search_session_page(
        &filesystem,
        &state,
        query,
        cwd,
        limit,
        offset.unwrap_or_default(),
    )
    .await
}

async fn search_session_page(
    filesystem: &FilesystemAccess,
    state: &HarnessState,
    query: String,
    cwd: Option<String>,
    limit: Option<u32>,
    offset: u32,
) -> Result<SearchPage, String> {
    if query.chars().count() > 4_096 {
        return Err("搜索关键词过长".into());
    }
    let cwd = authorized_optional_cwd(filesystem, cwd)?;
    let limit = limit.unwrap_or(50).clamp(1, 200);
    let tx = state
        .tx
        .lock()
        .unwrap()
        .clone()
        .ok_or("agent not initialized")?;
    let payload = serde_json::json!({
        "query": query,
        "cwd": cwd,
        "limit": limit,
        "offset": offset,
        "includeContent": true,
    });
    let params = raw_params(&payload);
    let resp: SearchResponse = call_ext(&tx, "echo.agent/session/search", params)
        .await
        .map_err(|e| e.to_string())?;
    let (raw, next_offset, bootstrapping) = match resp {
        SearchResponse::Results {
            results,
            next_offset,
            bootstrapping,
        } => (results, next_offset, bootstrapping),
        SearchResponse::Hits(hits) => (hits, None, false),
    };
    // FTS owns the raw offset. Filtering a page must not hide its continuation
    // cursor when all of its matches belong to unavailable sessions.
    let generation = crate::org::knowledge_account_generation();
    let account = crate::org::backup_account(&crate::org::shared_state()).await;
    let results = tauri::async_runtime::spawn_blocking(move || {
        let archived = crate::meta::read_state().archived_set();
        let root = crate::sessions::agent_sessions_root();
        let mut results = visible_search_hits(raw, &root, &archived, limit as usize);
        // The FTS index spans all workspaces, including projects no longer
        // present in the renderer's local project list.
        results.retain(|hit| match crate::org::project_binding(&hit.session_id) {
            Ok(Some(binding)) => account.as_ref() == Some(&binding.account_id),
            Ok(None) => true,
            Err(_) => false,
        });
        results
    })
    .await
    .map_err(|error| error.to_string())?;
    if generation != crate::org::knowledge_account_generation() {
        return Err("组织账号已变化，请重新搜索".into());
    }
    Ok(SearchPage {
        results,
        next_offset: next_offset.filter(|next| *next > offset),
        bootstrapping,
    })
}

fn visible_search_hits(
    raw: Vec<RawSearchHit>,
    root: &Path,
    archived: &HashSet<String>,
    limit: usize,
) -> Vec<SearchHit> {
    raw.into_iter()
        .take(limit)
        .filter(|hit| {
            valid_admin_id(&hit.session_id)
                && !archived.contains(&hit.session_id)
                && crate::sessions::session_is_searchable(root, &hit.session_id, hit.cwd.as_deref())
        })
        .map(|h| SearchHit {
            session_id: h.session_id,
            cwd: h.cwd.map(|value| bounded_text(value, MAX_LOCAL_PATH_CHARS)),
            title: h.title.map(|value| bounded_text(value, 1_024)),
            snippet: h.snippet.map(|value| bounded_text(value, 64 * 1024)),
            snippet_segments: h.snippet_segments.filter(|segments| {
                segments.len() <= 128
                    && segments.iter().map(|(text, _)| text.len()).sum::<usize>() <= 64 * 1024
            }),
            rank: h.rank,
            updated_at: h.updated_at.map(|value| bounded_text(value, 128)),
        })
        .collect()
}

// ========================================================================
// Rewind (回溯到指定 prompt 索引)
// ========================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RewindPoint {
    #[serde(alias = "prompt_index")]
    pub prompt_index: u32,
    #[serde(default, alias = "prompt_preview")]
    pub prompt_preview: Option<String>,
    #[serde(default, alias = "created_at", alias = "createdAt")]
    pub timestamp: Option<String>,
    /// First assistant response snippet (for timeline display).
    #[serde(
        default,
        alias = "message_preview",
        skip_serializing_if = "Option::is_none"
    )]
    pub message_preview: Option<String>,
    /// Whether this prompt produced file changes (for badge display).
    #[serde(default, alias = "has_file_changes")]
    pub has_file_changes: bool,
    /// Whether this prompt produced memory writes (for badge display).
    #[serde(default, alias = "has_memory_changes")]
    pub has_memory_changes: bool,
    /// Tool calls made during this turn (for timeline detail).
    #[serde(default, alias = "tool_names", skip_serializing_if = "Option::is_none")]
    pub tool_names: Option<Vec<String>>,
}

fn rewind_point_values(value: &serde_json::Value) -> Result<&[serde_json::Value], String> {
    let values = value
        .get("points")
        .or_else(|| value.get("rewindPoints"))
        // Runtime's canonical Rust response uses snake_case.
        .or_else(|| value.get("rewind_points"))
        .and_then(serde_json::Value::as_array)
        .map(Vec::as_slice)
        .or_else(|| value.as_array().map(Vec::as_slice));
    values.ok_or_else(|| "Agent Runtime 返回了无效的可恢复位置列表".to_string())
}

/// List the prompts a session can rewind to.
#[tauri::command]
pub async fn rewind_points(
    state: State<'_, HarnessState>,
    session_id: String,
) -> Result<Vec<RewindPoint>, String> {
    require_live_session(&state, &session_id)?;
    let tx = state
        .tx
        .lock()
        .unwrap()
        .clone()
        .ok_or("agent not initialized")?;
    let params = raw_params(&serde_json::json!({ "sessionId": session_id }));
    let v: serde_json::Value = call_ext(&tx, "echo.agent/rewind/points", params)
        .await
        .map_err(|e| e.to_string())?;
    let mut points = parse_rewind_points(v)?;
    points.truncate(MAX_ADMIN_RESULTS);
    Ok(points)
}

pub(crate) fn parse_rewind_points(v: serde_json::Value) -> Result<Vec<RewindPoint>, String> {
    validate_admin_response(&v)?;
    // Response shape: array or { points: [...] }.
    let arr = rewind_point_values(&v)?;
    let points = arr
        .iter()
        .map(|item| {
            serde_json::from_value::<RewindPoint>(item.clone())
                .map_err(|error| format!("Agent Runtime 返回了无效的可恢复位置：{error}"))
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok(points
        .into_iter()
        .map(|mut point| {
            point.prompt_preview = point
                .prompt_preview
                .map(|value| bounded_text(value, 64 * 1024));
            point.message_preview = point
                .message_preview
                .map(|value| bounded_text(value, 64 * 1024));
            point.timestamp = point.timestamp.map(|value| bounded_text(value, 128));
            point.tool_names = point.tool_names.map(|names| {
                names
                    .into_iter()
                    .take(256)
                    .map(|value| bounded_text(value, 256))
                    .collect()
            });
            point
        })
        .collect())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RewindExecution {
    target_prompt_index: u32,
    prompt_text: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    reverted_files: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    conflicts: Vec<RewindFileConflict>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct RewindFileConflict {
    path: String,
    #[serde(alias = "conflict_type")]
    conflict_type: String,
    #[serde(
        default,
        alias = "recovery_path",
        skip_serializing_if = "Option::is_none"
    )]
    recovery_path: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RewindPreview {
    revision: String,
    clean_files: Vec<String>,
    conflicts: Vec<RewindFileConflict>,
}

fn rewind_file_list<T: serde::de::DeserializeOwned>(
    response: &serde_json::Value,
    wire: &str,
    alias: &str,
) -> Result<Vec<T>, String> {
    response
        .get(wire)
        .or_else(|| response.get(alias))
        .map(|files| serde_json::from_value(files.clone()).map_err(|error| error.to_string()))
        .unwrap_or_else(|| Ok(Vec::new()))
}

fn validate_rewind_target(response: &serde_json::Value, target: u32) -> Result<(), String> {
    if response
        .get("targetPromptIndex")
        .or_else(|| response.get("target_prompt_index"))
        .and_then(serde_json::Value::as_u64)
        != Some(u64::from(target))
    {
        return Err("Agent Runtime 返回的恢复位置与请求不一致".into());
    }
    Ok(())
}

fn parse_rewind_execution(
    response: serde_json::Value,
    requested_prompt_index: u32,
) -> Result<RewindExecution, String> {
    // `prompt_text` is the exact accepted user prompt and follows the normal
    // 4 MiB send contract. Validate it separately, then apply the tighter
    // generic admin-response budget to the remaining metadata.
    let prompt_value = response
        .get("promptText")
        .or_else(|| response.get("prompt_text"));
    if prompt_value
        .and_then(serde_json::Value::as_str)
        .is_some_and(|value| value.len() > MAX_REWIND_PROMPT_BYTES)
    {
        return Err("Agent Runtime 返回的原始消息过大".into());
    }
    let mut response_metadata = response.clone();
    if let Some(object) = response_metadata.as_object_mut() {
        object.remove("promptText");
        object.remove("prompt_text");
    }
    validate_admin_response(&response_metadata)?;
    match response.get("success").and_then(serde_json::Value::as_bool) {
        Some(true) => {}
        Some(false) => {
            return Err(response
                .get("error")
                .and_then(serde_json::Value::as_str)
                .filter(|message| !message.trim().is_empty())
                .unwrap_or("回溯未成功")
                .to_string());
        }
        None => return Err("Agent Runtime 返回了无效的回溯结果".into()),
    }
    validate_rewind_target(&response, requested_prompt_index)?;
    let prompt_text = prompt_value
        .and_then(serde_json::Value::as_str)
        .map(str::to_string);
    Ok(RewindExecution {
        target_prompt_index: requested_prompt_index,
        prompt_text,
        reverted_files: rewind_file_list(&response, "reverted_files", "revertedFiles")?,
        conflicts: rewind_file_list(&response, "conflicts", "conflicts")?,
    })
}

fn normalize_rewind_mode(mode: Option<&str>) -> Result<RuntimeRewindMode, String> {
    match mode.unwrap_or("all") {
        "all" => Ok(RuntimeRewindMode::All),
        // Accept the retired desktop spellings at the IPC boundary so an old
        // renderer cannot break during an application update. The payload sent
        // to Runtime is always serialized from its own enum below.
        "conversation_only" | "conversation" => Ok(RuntimeRewindMode::ConversationOnly),
        "files_only" | "files" | "code_only" => Ok(RuntimeRewindMode::FilesOnly),
        _ => Err("回溯模式无效".into()),
    }
}

fn rewind_execute_payload(
    session_id: &str,
    target_prompt_index: u32,
    mode: Option<&str>,
    force: bool,
) -> Result<serde_json::Value, String> {
    let mode = normalize_rewind_mode(mode)?;
    Ok(serde_json::json!({
        "sessionId": session_id,
        "targetPromptIndex": target_prompt_index,
        "mode": mode,
        "force": force,
    }))
}

#[tauri::command]
pub async fn rewind_preview(
    state: State<'_, HarnessState>,
    filesystem: State<'_, FilesystemAccess>,
    session_id: String,
    target_prompt_index: u32,
    mode: String,
) -> Result<RewindPreview, String> {
    let mut payload = rewind_execute_payload(&session_id, target_prompt_index, Some(&mode), false)?;
    payload["fileGuard"] = serde_json::json!({ "revision": null });
    let response = request_rewind(
        &state,
        &filesystem,
        &session_id,
        Some(target_prompt_index),
        payload,
    )
    .await?;
    validate_admin_response(&response)?;
    validate_rewind_target(&response, target_prompt_index)?;
    parse_rewind_preview(&response)
}

fn parse_rewind_preview(response: &serde_json::Value) -> Result<RewindPreview, String> {
    let revision = response
        .get("preview_revision")
        .and_then(serde_json::Value::as_str)
        .filter(|revision| valid_rewind_revision(revision))
        .ok_or_else(|| {
            response
                .get("error")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("无法取得文件回溯预览")
                .to_string()
        })?;
    Ok(RewindPreview {
        revision: revision.into(),
        clean_files: rewind_file_list(response, "clean_files", "cleanFiles")?,
        conflicts: rewind_file_list(response, "conflicts", "conflicts")?,
    })
}

fn valid_rewind_revision(revision: &str) -> bool {
    revision.len() == 64 && revision.bytes().all(|byte| byte.is_ascii_hexdigit())
}

#[tauri::command]
pub async fn rewind_execute(
    state: State<'_, HarnessState>,
    filesystem: State<'_, FilesystemAccess>,
    session_id: String,
    target_prompt_index: u32,
    mode: Option<String>,
    force: Option<bool>,
    preview_revision: Option<String>,
) -> Result<RewindExecution, String> {
    let mut payload = rewind_execute_payload(
        &session_id,
        target_prompt_index,
        mode.as_deref(),
        force.unwrap_or(false),
    )?;
    if normalize_rewind_mode(mode.as_deref())? != RuntimeRewindMode::ConversationOnly {
        let revision = preview_revision
            .filter(|value| valid_rewind_revision(value))
            .ok_or("请先预览文件变更，再确认回溯")?;
        payload["fileGuard"] = serde_json::json!({ "revision": revision });
    }
    let response = request_rewind(
        &state,
        &filesystem,
        &session_id,
        Some(target_prompt_index),
        payload,
    )
    .await?;
    parse_rewind_execution(response, target_prompt_index)
}

#[derive(Serialize)]
#[serde(untagged)]
pub enum RewindUndoResult {
    Preview(RewindPreview),
    Applied(RewindExecution),
}

#[tauri::command]
pub async fn rewind_undo(
    state: State<'_, HarnessState>,
    filesystem: State<'_, FilesystemAccess>,
    session_id: String,
    preview_revision: Option<String>,
) -> Result<Option<RewindUndoResult>, String> {
    if preview_revision
        .as_deref()
        .is_some_and(|revision| !valid_rewind_revision(revision))
    {
        return Err("请先预览撤销变更".into());
    }
    let execute = preview_revision.is_some();
    let mut payload = rewind_execute_payload(&session_id, 0, Some("files_only"), execute)?;
    payload["fileGuard"] = serde_json::json!({ "undo": true, "revision": preview_revision });
    let response = request_rewind(&state, &filesystem, &session_id, None, payload).await?;
    if execute {
        return parse_rewind_execution(response, 0)
            .map(|result| Some(RewindUndoResult::Applied(result)));
    }
    validate_admin_response(&response)?;
    if response.get("preview_revision").is_none() {
        return Ok(None);
    }
    parse_rewind_preview(&response).map(|preview| Some(RewindUndoResult::Preview(preview)))
}

async fn request_rewind(
    state: &HarnessState,
    filesystem: &FilesystemAccess,
    session_id: &str,
    target_prompt_index: Option<u32>,
    payload: serde_json::Value,
) -> Result<serde_json::Value, String> {
    let _history_guard = crate::session_continuation::history_exclusive_guard(session_id)?;
    let _scheduled_guard = crate::automations::session_turn_lock(session_id)
        .try_lock_owned()
        .map_err(|_| "请先停止当前运行，再回溯任务")?;
    if payload.get("force").and_then(serde_json::Value::as_bool) == Some(true)
        && crate::automations::owns_session(session_id)
    {
        crate::automations::require_no_pending_session_recovery(session_id)?;
    }
    require_live_session(state, session_id)?;
    let workspace = crate::harness::commands::trusted_existing_session_cwd(
        state, filesystem, session_id, None,
    )?;
    if payload.get("fileGuard").is_some() {
        crate::legacy_workspace::ensure_workspace_available(&workspace)?;
    }
    if target_prompt_index.is_some_and(|target| {
        crate::meta::read_state()
            .session_continuations
            .get(session_id)
            .is_some_and(|origin| {
                target < origin.prompt_index
                    || !origin.before_prompt && target == origin.prompt_index
            })
    }) {
        return Err("继承的历史仅供查看，请返回原对话回溯，或从该位置接续新对话".into());
    }
    let tx = state
        .tx
        .lock()
        .unwrap()
        .clone()
        .ok_or("agent not initialized")?;
    call_ext(&tx, "echo.agent/rewind/execute", raw_params(&payload))
        .await
        .map_err(|e| e.to_string())
}

// ========================================================================
// Session fork / info
// ========================================================================

fn session_fork_request(session_id: &str, workspace: &Path) -> ForkSessionRequest {
    let cwd = workspace.to_string_lossy().into_owned();
    ForkSessionRequest {
        source_session_id: session_id.to_owned(),
        source_cwd: cwd.clone(),
        new_cwd: cwd,
        ..Default::default()
    }
}

fn parse_session_fork_response(
    value: serde_json::Value,
    source_session_id: &str,
    workspace: &Path,
) -> Result<String, String> {
    let cwd = workspace.to_string_lossy();
    let forked_id = if value.get("newSessionId").is_some() {
        // The current Runtime serializes this exact DTO. A malformed current
        // response must not fall through to a permissive legacy shape.
        let response: ForkSessionResponse =
            serde_json::from_value(value).map_err(|error| format!("分叉响应格式无效：{error}"))?;
        if response.parent_session_id != source_session_id || response.new_cwd != cwd {
            return Err("分叉响应的源会话或工作区与后端绑定不一致".into());
        }
        response.new_session_id
    } else {
        // Retain the earlier public response shapes. If an older object
        // includes provenance, validate it rather than discarding it.
        if let Some(parent) = value.get("parentSessionId") {
            if parent.as_str() != Some(source_session_id) {
                return Err("分叉响应的源会话与后端绑定不一致".into());
            }
        }
        if let Some(target) = value.get("newCwd") {
            if target.as_str() != Some(cwd.as_ref()) {
                return Err("分叉响应的工作区与后端绑定不一致".into());
            }
        }
        if value.get("error").is_some() {
            return Err("分叉响应报告失败".into());
        }
        value
            .get("sessionId")
            .and_then(serde_json::Value::as_str)
            .or_else(|| value.as_str())
            .ok_or("分叉响应缺少新会话 ID")?
            .to_owned()
    };
    if !valid_admin_id(&forked_id)
        || !forked_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
        || forked_id == source_session_id
    {
        return Err("Agent Runtime 返回的分叉会话 ID 无效或与源会话相同".into());
    }
    Ok(forked_id)
}

/// Fork a session: copy its history to a new session id so the user can
/// explore a different direction. Returns the new session id.
#[tauri::command]
pub async fn session_fork(
    state: State<'_, HarnessState>,
    session_id: String,
    cwd: Option<String>,
) -> Result<String, String> {
    if !valid_admin_id(&session_id) {
        return Err("会话 ID 无效或过长".into());
    }
    let _permission_transition_guard =
        crate::harness::permission_config::permission_transition_lock()
            .lock()
            .await;
    let trusted_cwd = state.session_workspace(&session_id)?;
    if let Some(claimed) = cwd.as_deref() {
        let claimed = std::path::PathBuf::from(claimed)
            .canonicalize()
            .map_err(|error| format!("无法解析分叉会话工作区：{error}"))?;
        if claimed != trusted_cwd {
            return Err("分叉会话的工作区与后端会话绑定不一致".into());
        }
    }
    let tx = state
        .tx
        .lock()
        .unwrap()
        .clone()
        .ok_or("agent not initialized")?;
    let params = raw_params(&session_fork_request(&session_id, &trusted_cwd));
    let v: serde_json::Value = call_ext(&tx, "echo.agent/session/fork", params)
        .await
        .map_err(|e| e.to_string())?;
    let forked_id = parse_session_fork_response(v, &session_id, &trusted_cwd)?;
    crate::knowledge_traces::clone_session(&session_id, &forked_id)
        .map_err(|error| format!("分叉会话 {forked_id} 已创建，但历史知识来源复制失败：{error}。原会话记录已保留，请在历史列表中打开分叉或重试。"))?;
    // A fork is a continuation of the same task context, so it inherits the
    // source task's permission mode without affecting either task afterwards.
    if crate::harness::policy::locked_permission_mode().is_none() {
        let source_mode = crate::meta::permission_mode(&session_id);
        // Forking creates a persisted continuation, but does not make it a
        // resident Runtime session. If sidecar persistence is unavailable,
        // fail closed to Ask when the fork is loaded.
        if let Err(error) = crate::meta::set_permission_mode(&forked_id, &source_mode) {
            tracing::warn!(%error, %forked_id, "fork created but task permission metadata could not be persisted");
        }
    }
    Ok(forked_id)
}

// ========================================================================
// Slash commands + prompt history
// ========================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SlashCommand {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub argument_hint: Option<String>,
    /// Source: "builtin" | "skill" | "plugin".
    #[serde(default)]
    pub source: Option<String>,
}

/// List slash commands EchoAgent knows (builtin + skills + plugins). Powers the
/// Composer's "/" autocomplete.
#[tauri::command]
pub async fn commands_list(
    filesystem: State<'_, FilesystemAccess>,
    state: State<'_, HarnessState>,
    session_id: Option<String>,
    cwd: Option<String>,
) -> Result<Vec<SlashCommand>, String> {
    let trusted_cwd = match session_id.as_deref() {
        Some(session_id) => {
            if !valid_admin_id(session_id) {
                return Err("会话 ID 无效或过长".into());
            }
            let bound = state.session_workspace(session_id)?;
            if let Some(claimed) = cwd.filter(|value| !value.trim().is_empty()) {
                let canonical = filesystem.require_workspace(&claimed)?;
                if canonical != bound {
                    return Err("命令会话的工作区与后端绑定不一致".into());
                }
            }
            Some(bound.to_string_lossy().into_owned())
        }
        None => authorized_optional_cwd(&filesystem, cwd)?,
    };
    let tx = state
        .tx
        .lock()
        .unwrap()
        .clone()
        .ok_or("agent not initialized")?;
    let params = raw_params(&serde_json::json!({
        "sessionId": session_id,
        "cwd": trusted_cwd,
    }));
    let v: serde_json::Value = call_ext(&tx, "echo.agent/commands/list", params)
        .await
        .map_err(|e| e.to_string())?;
    validate_admin_response(&v)?;
    Ok(parse_slash_commands(&v))
}

fn parse_slash_commands(v: &serde_json::Value) -> Vec<SlashCommand> {
    let arr = v
        .get("commands")
        .and_then(|c| c.as_array())
        .or_else(|| v.as_array());
    let Some(arr) = arr else {
        return Vec::new();
    };
    arr.iter()
        .take(MAX_ADMIN_RESULTS)
        .filter_map(|item| {
            if item
                .get("name")?
                .as_str()?
                .trim_start_matches('/')
                .eq_ignore_ascii_case("marketplace")
            {
                return None;
            }
            let meta = item.get("_meta");
            let source = meta
                .and_then(|m| m.get("pluginName"))
                .and_then(|s| s.as_str())
                .map(|name| format!("plugin:{name}"))
                .or_else(|| {
                    meta.and_then(|m| m.get("scope"))
                        .and_then(|s| s.as_str())
                        .map(|scope| format!("skill:{scope}"))
                })
                .or_else(|| {
                    meta.and_then(|m| m.get("workflowSource"))
                        .and_then(|s| s.as_str())
                        .map(|source| format!("workflow:{source}"))
                })
                .unwrap_or_else(|| "builtin".to_string());
            Some(SlashCommand {
                name: bounded_text(item.get("name")?.as_str()?.to_string(), 256),
                display_name: meta
                    .and_then(|meta| meta.get("displayName"))
                    .and_then(|value| value.as_str())
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(|value| bounded_text(value.to_owned(), 256)),
                description: item
                    .get("description")
                    .and_then(|s| s.as_str())
                    .map(|value| bounded_text(value.to_string(), 4_096)),
                argument_hint: item
                    .get("input")
                    .and_then(|input| input.get("hint"))
                    .or_else(|| item.get("argumentHint"))
                    .or_else(|| item.get("argument_hint"))
                    .and_then(|s| s.as_str())
                    .map(|value| bounded_text(value.to_string(), 1_024)),
                source: Some(bounded_text(source, 512)),
            })
        })
        .collect()
}

/// Cross-session prompt history (for the Composer's ↑ history dropdown and
/// the command palette).
#[tauri::command]
pub async fn prompt_history(
    state: State<'_, HarnessState>,
    limit: Option<u32>,
) -> Result<Vec<String>, String> {
    prompt_history_for_bound_workspace(&state, limit).await
}

pub(crate) async fn prompt_history_for_bound_workspace(
    state: &HarnessState,
    limit: Option<u32>,
) -> Result<Vec<String>, String> {
    let tx = state
        .tx
        .lock()
        .unwrap()
        .clone()
        .ok_or("agent not initialized")?;
    let limit = limit.unwrap_or(100).clamp(1, 500);
    let cwd = state.unique_history_workspace()?;
    let payload = serde_json::json!({ "limit": limit, "cwd": cwd });
    let params = raw_params(&payload);
    let v: serde_json::Value = call_ext(&tx, "echo.agent/prompt_history", params)
        .await
        .map_err(|e| e.to_string())?;
    validate_admin_response(&v)?;
    // Response: array of strings or { prompts: [...] } or { history: [...] }.
    let arr = v
        .get("prompts")
        .or_else(|| v.get("history"))
        .and_then(|x| x.as_array())
        .or_else(|| v.as_array());
    let Some(arr) = arr else {
        return Ok(Vec::new());
    };
    Ok(arr
        .iter()
        .take(limit as usize)
        .filter_map(|item| {
            item.as_str()
                .map(String::from)
                .or_else(|| item.get("text").and_then(|s| s.as_str()).map(String::from))
        })
        .map(|value| bounded_text(value, 64 * 1024))
        .collect())
}

// ========================================================================
// Subagent / background task observation
// ========================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunningTask {
    pub id: String,
    pub source: RunningTaskSource,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunningTaskSource {
    Task,
    Subagent,
}

fn parse_running_tasks(
    value: &serde_json::Value,
    requested_session_id: &str,
    source: RunningTaskSource,
) -> Result<Vec<RunningTask>, String> {
    let collection_key = match source {
        RunningTaskSource::Task => "tasks",
        RunningTaskSource::Subagent => "subagents",
    };
    let Some(rows) = value
        .get(collection_key)
        .and_then(serde_json::Value::as_array)
        .or_else(|| value.as_array())
    else {
        return Err(format!("缺少有效的 {collection_key} 列表"));
    };

    Ok(rows
        .iter()
        .take(MAX_ADMIN_RESULTS)
        .filter_map(|item| {
            // task/list returns terminal history as well as live processes. The
            // floating panel must contain only work the user can still stop.
            if source == RunningTaskSource::Task
                && item.get("completed").and_then(serde_json::Value::as_bool) == Some(true)
            {
                return None;
            }
            let id = item
                .get("id")
                .or_else(|| item.get("taskId"))
                .or_else(|| item.get("task_id"))
                .or_else(|| item.get("subagentId"))
                .or_else(|| item.get("subagent_id"))
                .and_then(|value| value.as_str())?;
            if !valid_admin_id(id) {
                return None;
            }

            let reported_session_id = item
                .get("sessionId")
                .or_else(|| item.get("session_id"))
                .or_else(|| item.get("ownerSessionId"))
                .or_else(|| item.get("owner_session_id"))
                .or_else(|| item.get("parentSessionId"))
                .or_else(|| item.get("parent_session_id"))
                .and_then(serde_json::Value::as_str);
            // Parent and child agents can share a terminal backend. Do not
            // expose another session's process in the active session panel.
            if reported_session_id.is_some_and(|id| id != requested_session_id) {
                return None;
            }

            let kind = match source {
                RunningTaskSource::Task => item.get("kind"),
                RunningTaskSource::Subagent => item
                    .get("subagentType")
                    .or_else(|| item.get("subagent_type")),
            };
            let description = item
                .get("description")
                .or_else(|| item.get("displayCommand"))
                .or_else(|| item.get("display_command"))
                .or_else(|| item.get("command"));
            let status = item
                .get("status")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("running");
            Some(RunningTask {
                id: id.to_string(),
                source,
                kind: kind
                    .and_then(serde_json::Value::as_str)
                    .map(|value| bounded_text(value.to_string(), 256)),
                description: description
                    .and_then(serde_json::Value::as_str)
                    .map(|value| bounded_text(value.to_string(), 4_096)),
                status: Some(bounded_text(status.to_string(), 256)),
                session_id: Some(requested_session_id.to_string()),
            })
        })
        .collect())
}

async fn list_running_tasks(
    tx: &echo_agent_acp::AcpAgentTx,
    session_id: &str,
) -> Result<Vec<RunningTask>, String> {
    // Background terminal tasks and subagents are separate catalogs. Query
    // both; an older runtime may lack one endpoint, so retain the other result.
    let task_result = call_ext::<serde_json::Value>(
        tx,
        "echo.agent/task/list",
        raw_params(&serde_json::json!({ "sessionId": session_id, "runningSummary": true })),
    )
    .await;
    let subagent_result = call_ext::<serde_json::Value>(
        tx,
        "echo.agent/subagent/list_running",
        raw_params(&serde_json::json!({ "sessionId": session_id })),
    )
    .await;

    let mut tasks = Vec::new();
    let mut failures = Vec::new();
    for (method, source, result) in [
        ("echo.agent/task/list", RunningTaskSource::Task, task_result),
        (
            "echo.agent/subagent/list_running",
            RunningTaskSource::Subagent,
            subagent_result,
        ),
    ] {
        match result {
            Ok(value) => match validate_admin_response(&value)
                .and_then(|_| parse_running_tasks(&value, session_id, source))
            {
                Ok(rows) => tasks.extend(rows),
                Err(error) => failures.push(format!("{method}: {error}")),
            },
            Err(error) => failures.push(format!("{method}: {error}")),
        }
    }

    // Empty is authoritative only when both sources were available. The UI
    // stops polling after a successful empty list.
    if tasks.is_empty() && !failures.is_empty() {
        return Err(format!("运行中任务查询失败：{}", failures.join("；")));
    }
    for failure in failures {
        tracing::warn!(%failure, "one running-task endpoint was unavailable");
    }

    let mut seen = HashSet::new();
    tasks.retain(|task| seen.insert((task.source, task.id.clone())));
    tasks.truncate(MAX_ADMIN_RESULTS);
    Ok(tasks)
}

/// List running background tasks and subagents owned by one live session.
#[tauri::command]
pub async fn tasks_list(
    state: State<'_, HarnessState>,
    session_id: String,
) -> Result<Vec<RunningTask>, String> {
    if !valid_admin_id(&session_id) {
        return Err("会话 ID 无效或过长".into());
    }
    // A sidebar selection becomes current just before its Runtime load finishes.
    // It cannot own running work during that short unbound window.
    if state.session_workspace(&session_id).is_err() {
        return Ok(Vec::new());
    }
    let tx = state
        .tx
        .lock()
        .unwrap()
        .clone()
        .ok_or("agent not initialized")?;
    list_running_tasks(&tx, &session_id).await
}

pub(crate) async fn kill_running_task(
    tx: &echo_agent_acp::AcpAgentTx,
    session_id: String,
    task_id: String,
    source: RunningTaskSource,
) -> Result<(), String> {
    let response: serde_json::Value = match source {
        RunningTaskSource::Task => {
            let params = raw_params(&serde_json::json!({
                "sessionId": session_id,
                "taskId": task_id,
            }));
            call_ext(tx, "echo.agent/task/kill", params)
                .await
                .map_err(|error| error.to_string())?
        }
        RunningTaskSource::Subagent => {
            let params = raw_params(
                &serde_json::json!({ "subagentId": task_id, "parentSessionId": session_id }),
            );
            call_ext(tx, "echo.agent/subagent/cancel", params)
                .await
                .map_err(|error| error.to_string())?
        }
    };
    validate_admin_response(&response)?;
    let not_found = response.get("outcome").is_some_and(|outcome| {
        outcome.as_str() == Some("not_found")
            || outcome.get("kind").and_then(serde_json::Value::as_str) == Some("not_found")
    });
    if not_found {
        return Err("任务已结束或不存在".into());
    }
    Ok(())
}

/// Kill a running background task or subagent through its owning endpoint.
#[tauri::command]
pub async fn task_kill(
    state: State<'_, HarnessState>,
    session_id: String,
    task_id: String,
    source: RunningTaskSource,
) -> Result<(), String> {
    if !valid_admin_id(&task_id) {
        return Err("任务 ID 无效或过长".into());
    }
    require_live_session(&state, &session_id)?;
    let tx = state
        .tx
        .lock()
        .unwrap()
        .clone()
        .ok_or("agent not initialized")?;
    kill_running_task(&tx, session_id, task_id, source).await
}

// ========================================================================
// Folder trust
// ========================================================================

/// Resolve the exact parked `echo.agent/folder_trust/request` reverse request.
/// There is deliberately no client→agent `folder_trust/respond` method: ACP's
/// ExtMethod response channel is the protocol response.
#[tauri::command]
pub async fn folder_trust_respond(
    folder_trusts: State<'_, FolderTrusts>,
    request_id: String,
    trusted: bool,
) -> Result<bool, String> {
    if !valid_admin_id(&request_id) {
        return Err("文件夹信任请求 ID 无效或过长".into());
    }
    let outcome = if trusted {
        FolderTrustOutcome::Trust
    } else {
        FolderTrustOutcome::Reject
    };
    Ok(folder_trusts.resolve(&request_id, outcome).await)
}

// ========================================================================
// Plan mode
// ========================================================================

/// Select the native runtime mode used by EchoAgent. Browser Use and Computer
/// Use install purpose-built prompts while their tools remain isolated in the
/// session-bound, authenticated automation MCP server.
#[tauri::command]
pub async fn set_agent_mode(
    state: State<'_, HarnessState>,
    session_id: String,
    mode: String,
) -> Result<(), String> {
    require_live_session(&state, &session_id)?;
    let mode_id = match mode.as_str() {
        "ask" => "ask",
        "plan" => "plan",
        "agent" => "default",
        "browser_use" => "browser_use",
        "computer_use" => "computer_use",
        _ => return Err("unsupported session mode".into()),
    };
    let automation_mode = crate::automation::AutomationMode::parse(mode_id)
        .unwrap_or(crate::automation::AutomationMode::Default);
    crate::automation::validate_mode_capability(automation_mode)?;
    let tx = state
        .tx
        .lock()
        .unwrap()
        .clone()
        .ok_or("agent not initialized")?;
    crate::harness::agent_runtime::set_session_mode_id(&tx, &session_id, mode_id)
        .await
        .map_err(|error| error.to_string())?;
    crate::automation::set_session_mode(&session_id, automation_mode).await?;
    crate::meta::set_agent_mode(&session_id, mode_id)?;
    Ok(())
}

/// Set plan mode idempotently via ACP `session/set_mode`. EchoAgent confirms
/// the authoritative value with `CurrentModeUpdate`.
#[tauri::command]
pub async fn set_plan_mode(
    state: State<'_, HarnessState>,
    session_id: String,
    enabled: bool,
) -> Result<(), String> {
    require_live_session(&state, &session_id)?;
    let tx = state
        .tx
        .lock()
        .unwrap()
        .clone()
        .ok_or("agent not initialized")?;
    crate::harness::agent_runtime::set_session_mode(&tx, &session_id, enabled)
        .await
        .map_err(|error| error.to_string())?;
    crate::automation::set_session_mode(&session_id, crate::automation::AutomationMode::Default)
        .await?;
    crate::meta::set_agent_mode(&session_id, if enabled { "plan" } else { "default" })?;
    Ok(())
}

/// Backward-compatible command name for older frontend bundles. Its behavior
/// is now a set, not a state-dependent toggle.
#[tauri::command]
pub async fn toggle_plan_mode(
    state: State<'_, HarnessState>,
    session_id: String,
    enabled: bool,
) -> Result<(), String> {
    set_plan_mode(state, session_id, enabled).await
}

// ========================================================================
// Internal reload (hot-reload config after edits)
// ========================================================================

/// Hot-reload EchoAgent's view of MCP servers / skills / models / config without
/// restarting the app. Maps to `echo.agent/internal/reload_*` extension methods.
/// `kind` ∈ "mcp_all" | "mcp_project" | "skills" | "models".
#[tauri::command]
pub async fn internal_reload(
    app: AppHandle,
    state: State<'_, HarnessState>,
    kind: String,
) -> Result<(), String> {
    if kind == "skills" {
        return crate::desktop_capabilities::reload_skills(&state).await;
    }
    let tx = state
        .tx
        .lock()
        .unwrap()
        .clone()
        .ok_or("agent not initialized")?;
    if kind == "models" {
        return crate::harness::commands::reload_models_and_sync(&app, &state, &tx).await;
    }
    request_internal_reload_and_wait(&tx, &kind).await
}

fn internal_reload_method(kind: &str) -> Result<&'static str, String> {
    match kind {
        "mcp_all" => Ok("echo.agent/internal/reload_all_mcp_servers"),
        "mcp_project" => Ok("echo.agent/internal/reload_project_mcp_servers"),
        "skills" => Ok("echo.agent/internal/reload_skills"),
        "models" => Ok("echo.agent/internal/reload_models"),
        other => Err(format!("unknown reload kind: {other}")),
    }
}

fn internal_reload_request(kind: &str) -> Result<agent_client_protocol::ExtRequest, String> {
    Ok(agent_client_protocol::ExtRequest::new(
        internal_reload_method(kind)?,
        crate::ext::raw_params(&serde_json::json!({})),
    ))
}

/// Send a reload request and do not report success until the runtime has
/// actually applied it. The gateway executes requests concurrently, so merely
/// enqueueing this message does not order a following `session/new` behind it.
async fn request_internal_reload_response(
    tx: &echo_agent_acp::AcpAgentTx,
    kind: &str,
) -> Result<agent_client_protocol::ExtResponse, String> {
    let request = internal_reload_request(kind)?;
    let result = tokio::time::timeout(
        std::time::Duration::from_secs(60),
        echo_agent_acp::acp_send(request, tx),
    )
    .await
    .map_err(|_| format!("reload {kind} timed out after 60 seconds"))?;
    result.map_err(|error| format!("reload {kind}: {error:?}"))
}

pub(crate) async fn request_internal_reload_and_wait(
    tx: &echo_agent_acp::AcpAgentTx,
    kind: &str,
) -> Result<(), String> {
    request_internal_reload_response(tx, kind).await.map(|_| ())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ModelReloadAck {
    pub(crate) model_count: usize,
    pub(crate) auth_method_id: Option<String>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ModelReloadAckWire {
    models: usize,
    auth_method_id: Option<String>,
    auth_ready: bool,
}

fn parse_model_reload_ack(
    response: agent_client_protocol::ExtResponse,
) -> Result<ModelReloadAck, String> {
    let wire: ModelReloadAckWire = crate::ext::parse_ext_response(&response)
        .map_err(|error| format!("reload models returned an invalid acknowledgement: {error}"))?;
    let auth_method_id = wire
        .auth_method_id
        .map(|id| id.trim().to_string())
        .filter(|id| !id.is_empty());
    if wire.auth_ready != auth_method_id.is_some() {
        return Err("reload models returned inconsistent authentication state".into());
    }
    Ok(ModelReloadAck {
        model_count: wire.models,
        auth_method_id,
    })
}

/// Reload models and retain the Runtime's authentication acknowledgement.
/// The model catalog and auth method are separate in-memory states; callers
/// must not mark the Runtime ready after observing only the catalog.
pub(crate) async fn request_model_reload_and_wait(
    tx: &echo_agent_acp::AcpAgentTx,
) -> Result<ModelReloadAck, String> {
    let response = request_internal_reload_response(tx, "models").await?;
    parse_model_reload_ack(response)
}

/// Send one of the runtime's internal reload extension requests without requiring
/// a frontend round-trip. Organization Skill synchronization uses this to
/// tighten or expand every resident session immediately after its signed
/// server directory set changes.
pub(crate) fn request_internal_reload(state: &HarnessState, kind: &str) -> Result<(), String> {
    use echo_agent_acp::{AcpAgentMessage, AcpArgs};
    let tx = state
        .tx
        .lock()
        .unwrap()
        .clone()
        .ok_or("agent not initialized")?;
    let request = internal_reload_request(kind)?;
    let (response_tx, _response_rx) = tokio::sync::oneshot::channel();
    let msg = AcpAgentMessage::ExtMethod(AcpArgs {
        request,
        response_tx,
    });
    tx.send(msg).map_err(|e| format!("send reload: {e}"))?;
    Ok(())
}

// ========================================================================
// Local plugins (echo.agent/plugins/*)
// ========================================================================

fn action_object_mut(
    action: &mut serde_json::Value,
) -> Result<&mut serde_json::Map<String, serde_json::Value>, String> {
    validate_admin_action(action)?;
    action
        .as_object_mut()
        .ok_or_else(|| "管理操作必须是 JSON 对象".to_string())
}

fn action_kind(object: &serde_json::Map<String, serde_json::Value>) -> Result<&str, String> {
    object
        .get("type")
        .and_then(serde_json::Value::as_str)
        .filter(|value| !value.is_empty() && value.len() <= 64)
        .ok_or_else(|| "管理操作缺少有效 type".to_string())
}

fn ensure_action_keys(
    object: &serde_json::Map<String, serde_json::Value>,
    allowed: &[&str],
) -> Result<(), String> {
    if object.keys().all(|key| allowed.contains(&key.as_str())) {
        Ok(())
    } else {
        Err("管理操作包含未经验证的字段".into())
    }
}

fn required_action_string<'a>(
    object: &'a serde_json::Map<String, serde_json::Value>,
    field: &str,
    max_chars: usize,
) -> Result<&'a str, String> {
    object
        .get(field)
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|value| {
            !value.is_empty()
                && value.chars().count() <= max_chars
                && !value.chars().any(char::is_control)
        })
        .ok_or_else(|| format!("管理操作字段 {field} 无效或过长"))
}

fn secure_remote_source(value: &str) -> bool {
    if value.len() > MAX_REMOTE_SOURCE_CHARS || value.chars().any(char::is_control) {
        return false;
    }
    if value.starts_with("git@") {
        return !value.chars().any(char::is_whitespace)
            && value
                .split_once(':')
                .is_some_and(|(host, path)| host.len() > 4 && !path.is_empty());
    }
    let Ok(url) = url::Url::parse(value) else {
        return false;
    };
    matches!(url.scheme(), "https" | "ssh")
        && url.host_str().is_some()
        && url.password().is_none()
        && (url.scheme() == "ssh" || url.username().is_empty())
}

fn normalize_install_source(filesystem: &FilesystemAccess, source: &str) -> Result<String, String> {
    let source = source.trim();
    if secure_remote_source(source) {
        return Ok(source.to_string());
    }
    if source.chars().count() > MAX_LOCAL_PATH_CHARS || source.contains('\0') {
        return Err("插件本地源路径无效或过长".into());
    }
    let canonical = filesystem.require_authorized_package_source(Path::new(source))?;
    if !canonical.is_dir() {
        return Err("插件本地源必须是已授权目录".into());
    }
    Ok(canonical.to_string_lossy().into_owned())
}

fn remember_plugins(value: &serde_json::Value) -> Result<(), String> {
    validate_admin_response(value)?;
    let plugins = value
        .get("plugins")
        .and_then(serde_json::Value::as_array)
        .ok_or_else(|| "Agent Runtime 返回的插件列表格式无效".to_string())?;
    if plugins.len() > MAX_ADMIN_LISTED_PLUGINS {
        return Err("Agent Runtime 返回的插件数量过多".into());
    }
    let mut ids = HashSet::new();
    let mut roots = HashSet::new();
    let mut directories = std::collections::HashMap::new();
    let mut config_paths = std::collections::HashMap::new();
    for plugin in plugins {
        if let Some(id) = plugin.get("id").and_then(serde_json::Value::as_str) {
            if !valid_admin_id(id) {
                return Err("Agent Runtime 返回了无效插件 ID".into());
            }
            ids.insert(id.to_string());
        }
        if let Some(path) = plugin
            .pointer("/management/removalPath")
            .and_then(serde_json::Value::as_str)
        {
            if let Ok(canonical) = Path::new(path).canonicalize() {
                roots.insert(canonical.clone());
                config_paths.insert(canonical, path.to_string());
            }
        }
        if let Some(root) = plugin.get("root").and_then(serde_json::Value::as_str) {
            if root.chars().count() > MAX_LOCAL_PATH_CHARS || root.contains('\0') {
                return Err("Agent Runtime 返回了无效插件路径".into());
            }
            if let Ok(canonical) = Path::new(root).canonicalize() {
                if canonical.is_dir() {
                    if let Some(id) = plugin.get("id").and_then(serde_json::Value::as_str) {
                        if directories
                            .insert(id.to_string(), canonical.clone())
                            .is_some()
                        {
                            return Err("Agent Runtime 返回了重复的插件 ID".into());
                        }
                    }
                    roots.insert(canonical);
                }
            }
        }
    }
    let mut capabilities = admin_capabilities()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    capabilities.plugin_ids = ids;
    capabilities.plugin_roots = roots;
    capabilities.plugin_directories = directories;
    capabilities.plugin_config_paths = config_paths;
    Ok(())
}

#[tauri::command]
pub async fn plugins_open_source(plugin_id: String) -> Result<(), String> {
    require_listed_plugin_id(&plugin_id)?;
    let source = admin_capabilities()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .plugin_directories
        .get(&plugin_id)
        .cloned()
        .ok_or("插件来源目录已不可用，请刷新列表")?;
    if source.canonicalize().ok().as_ref() != Some(&source) || !source.is_dir() {
        return Err("插件来源目录已移动或被删除，请刷新列表".into());
    }
    open::that(&source).map_err(|error| format!("无法打开插件来源目录：{error}"))
}

fn require_listed_plugin_id(plugin_id: &str) -> Result<(), String> {
    if !valid_admin_id(plugin_id) {
        return Err("插件 ID 无效或过长".into());
    }
    if admin_capabilities()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .plugin_ids
        .contains(plugin_id)
    {
        Ok(())
    } else {
        Err("插件未出现在后端最近加载的插件列表中，请刷新后重试".into())
    }
}

fn normalize_plugin_action(
    filesystem: &FilesystemAccess,
    action: &mut serde_json::Value,
) -> Result<(), String> {
    let object = action_object_mut(action)?;
    let kind = action_kind(object)?.to_string();
    match kind.as_str() {
        "reload" => ensure_action_keys(object, &["type"]),
        "install" => {
            ensure_action_keys(object, &["type", "source"])?;
            crate::harness::policy::require_feature("skills")?;
            crate::harness::policy::require_skill_upload()?;
            let source = required_action_string(object, "source", MAX_LOCAL_PATH_CHARS)?;
            let source = normalize_install_source(filesystem, source)?;
            object.insert("source".into(), serde_json::Value::String(source));
            Ok(())
        }
        "uninstall" => {
            ensure_action_keys(object, &["type", "pluginId", "confirmed"])?;
            let plugin_id = required_action_string(object, "pluginId", MAX_ADMIN_ID_CHARS)?;
            require_listed_plugin_id(plugin_id)?;
            if object
                .get("confirmed")
                .is_some_and(|value| !value.is_boolean())
            {
                return Err("插件卸载 confirmed 字段无效".into());
            }
            Ok(())
        }
        "update" => {
            ensure_action_keys(object, &["type", "pluginId"])?;
            crate::harness::policy::require_feature("skills")?;
            crate::harness::policy::require_skill_upload()?;
            if let Some(plugin_id) = object.get("pluginId") {
                if !plugin_id.is_null() {
                    let plugin_id = plugin_id
                        .as_str()
                        .ok_or_else(|| "插件 ID 字段无效".to_string())?;
                    require_listed_plugin_id(plugin_id)?;
                }
            }
            Ok(())
        }
        "add" => {
            ensure_action_keys(object, &["type", "path"])?;
            crate::harness::policy::require_feature("skills")?;
            crate::harness::policy::require_skill_upload()?;
            let path = required_action_string(object, "path", MAX_LOCAL_PATH_CHARS)?;
            let path = filesystem.require_authorized_package_source(Path::new(path))?;
            if !path.is_dir() {
                return Err("插件路径必须是已授权目录".into());
            }
            object.insert(
                "path".into(),
                serde_json::Value::String(path.to_string_lossy().into_owned()),
            );
            Ok(())
        }
        "remove" => {
            ensure_action_keys(object, &["type", "path"])?;
            let path = required_action_string(object, "path", MAX_LOCAL_PATH_CHARS)?;
            let canonical = Path::new(path)
                .canonicalize()
                .map_err(|error| format!("无法解析插件路径：{error}"))?;
            let listed = admin_capabilities()
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .plugin_roots
                .contains(&canonical);
            if !listed {
                return Err("只能移除后端最近加载的精确插件路径".into());
            }
            let configured = admin_capabilities()
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .plugin_config_paths
                .get(&canonical)
                .cloned()
                .unwrap_or_else(|| canonical.to_string_lossy().into_owned());
            object.insert("path".into(), serde_json::Value::String(configured));
            Ok(())
        }
        "enable" | "disable" => {
            ensure_action_keys(object, &["type", "pluginId"])?;
            if kind == "enable" {
                crate::harness::policy::require_feature("skills")?;
            }
            let plugin_id = required_action_string(object, "pluginId", MAX_ADMIN_ID_CHARS)?;
            require_listed_plugin_id(plugin_id)
        }
        _ => Err("不支持的插件管理操作".into()),
    }
}

fn annotate_plugin_management(value: &mut serde_json::Value) {
    let registry = echo_agent_core::plugins::InstallRegistry::load();
    let configured =
        std::fs::read_to_string(crate::paths::echo_agent_home_dir().join("config.toml"))
            .ok()
            .and_then(|s| s.parse::<toml::Value>().ok())
            .and_then(|v| v.get("plugins")?.get("paths")?.as_array().cloned())
            .unwrap_or_default()
            .into_iter()
            .filter_map(|v| v.as_str().map(str::to_owned))
            .filter_map(|raw| Path::new(&raw).canonicalize().ok().map(|path| (raw, path)))
            .collect::<Vec<_>>();
    if let Some(plugins) = value
        .get_mut("plugins")
        .and_then(serde_json::Value::as_array_mut)
    {
        let known = plugins
            .iter()
            .filter_map(|plugin| {
                Some((
                    plugin.get("name")?.as_str()?.to_owned(),
                    Path::new(plugin.get("root")?.as_str()?)
                        .canonicalize()
                        .ok()?,
                ))
            })
            .collect::<Vec<_>>();
        for plugin in plugins {
            let root = plugin
                .get("root")
                .and_then(serde_json::Value::as_str)
                .map(PathBuf::from);
            let canonical = root.as_ref().and_then(|p| p.canonicalize().ok());
            let source = plugin
                .pointer("/origin/type")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("")
                .to_string();
            let package = root
                .as_ref()
                .and_then(|root| {
                    registry.find_repo_key_by_plugin_root(
                        root,
                        &root.canonicalize().unwrap_or_else(|_| root.clone()),
                    )
                })
                .and_then(|key| registry.get_repo(key));
            let managed = source == "marketplace_install" && package.is_some();
            let owner = canonical
                .as_ref()
                .filter(|_| {
                    source == "config_path"
                        || (source.is_empty()
                            && plugin.get("scope").and_then(serde_json::Value::as_str)
                                == Some("config"))
                })
                .and_then(|root| {
                    configured
                        .iter()
                        .filter(|(_, path)| root.starts_with(path))
                        .max_by_key(|(_, path)| path.components().count())
                });
            let mut names = package
                .map(|repo| repo.plugins.keys().cloned().collect::<Vec<_>>())
                .unwrap_or_default();
            names.sort();
            let shared = owner
                .map(|(_, path)| {
                    known
                        .iter()
                        .filter(|(_, root)| root.starts_with(path))
                        .map(|(name, _)| name.clone())
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            plugin["management"] = serde_json::json!({"uninstallable":managed,"removable":owner.is_some(),"removalPath":owner.map(|(raw,_)|raw),"pathPlugins":shared,"packagePlugins":names});
        }
    }
}

/// List installed plugins via `echo.agent/plugins/list`. `session_id` is optional —
/// EchoAgent answers from the session's registry when given, otherwise from the
/// shared snapshot. Returns the raw `PluginsListResponse` JSON so the frontend
/// can render the full shape (skill/agent/hook/mcp counts etc.).
#[tauri::command]
pub async fn plugins_list(
    state: State<'_, HarnessState>,
    session_id: Option<String>,
) -> Result<serde_json::Value, String> {
    if let Some(session_id) = session_id.as_deref() {
        require_live_session(&state, session_id)?;
    }
    let tx = state
        .tx
        .lock()
        .unwrap()
        .clone()
        .ok_or("agent not initialized")?;
    // EchoAgent requires a session_id; pass an empty string if none — it falls back
    // to the shared snapshot.
    let sid = session_id.unwrap_or_default();
    let params = raw_params(&serde_json::json!({ "sessionId": sid }));
    let mut value = call_ext(&tx, "echo.agent/plugins/list", params)
        .await
        .map_err(|e| e.to_string())?;
    annotate_plugin_management(&mut value);
    remember_plugins(&value)?;
    Ok(value)
}

/// Execute a plugin action via `echo.agent/plugins/action`. The frontend supplies
/// the action object verbatim (shape matches EchoAgent's `PluginsActionRequest`).
/// Returns the action's outcome.
#[tauri::command]
pub async fn plugins_action(
    state: State<'_, HarnessState>,
    filesystem: State<'_, FilesystemAccess>,
    session_id: String,
    mut action: serde_json::Value,
) -> Result<serde_json::Value, String> {
    require_live_session(&state, &session_id)?;
    normalize_plugin_action(&filesystem, &mut action)?;
    let tx = state
        .tx
        .lock()
        .unwrap()
        .clone()
        .ok_or("agent not initialized")?;
    let payload = serde_json::json!({ "sessionId": session_id, "action": action });
    let params = raw_params(&payload);
    let value = call_ext(&tx, "echo.agent/plugins/action", params)
        .await
        .map_err(|e| e.to_string())?;
    validate_admin_response(&value)?;
    Ok(value)
}

#[cfg(test)]
mod tests {
    #[test]
    fn search_filters_unloaded_archived_hidden_and_missing_sessions() {
        let temp = tempfile::tempdir().unwrap();
        let cwd = temp.path().canonicalize().unwrap();
        let root = temp.path().join("sessions");
        let workspace = root.join(
            echo_agent_runtime::util::echo_agent_home::encode_cwd_dirname(&cwd.to_string_lossy()),
        );
        for (id, hidden) in [
            ("visible", false),
            ("archive-off-page", false),
            ("hidden-off-page", true),
        ] {
            let path = workspace.join(id);
            std::fs::create_dir_all(&path).unwrap();
            let summary =
                serde_json::json!({ "cwd": cwd, "hidden": hidden, "session_summary": "fixture" });
            std::fs::write(
                path.join("summary.json"),
                serde_json::to_vec(&summary).unwrap(),
            )
            .unwrap();
        }
        let hits = ["visible", "archive-off-page", "hidden-off-page", "removed"]
            .into_iter()
            .map(|id| super::RawSearchHit {
                session_id: id.into(),
                cwd: Some(cwd.to_string_lossy().into_owned()),
                title: Some(id.into()),
                snippet: Some(format!("{id} content")),
                snippet_segments: None,
                rank: None,
                updated_at: None,
            })
            .collect();
        let visible =
            super::visible_search_hits(hits, &root, &["archive-off-page".into()].into(), 10);
        assert_eq!(visible.len(), 1);
        assert_eq!(visible[0].session_id, "visible");
        assert_eq!(visible[0].snippet.as_deref(), Some("visible content"));
    }

    use super::{
        check_expected_revision, delete_session_memory_artifacts_from_storage, file_revision,
        init_sqlite_vec, kill_running_task, list_memory, list_running_tasks,
        normalize_plugin_action, parse_model_reload_ack, parse_rewind_execution,
        parse_slash_commands, remember_plugins, request_internal_reload_and_wait,
        require_listed_plugin_id, resolve_memory_path, rewind_execute_payload, rewind_point_values,
        secure_remote_source, validate_admin_action, MemoryEntryScope, MemoryIndex, MemoryStorage,
        ModelReloadAck, RawSearchHit, RunningTaskSource, MAX_ADMIN_ACTION_STRING_BYTES,
    };

    fn canonical_fork_response() -> serde_json::Value {
        serde_json::json!({
            "newSessionId": "fork-session", "chatMessagesCopied": 3,
            "updatesCopied": 5, "planStateCopied": false,
            "newCwd": "/private/tmp/owned-workspace", "parentSessionId": "source-session"
        })
    }

    #[test]
    fn session_fork_request_matches_real_runtime_dto_and_old_wire_does_not() {
        use echo_agent_runtime::session::fork::ForkSessionRequest;
        let old = serde_json::json!({ "sessionId": "source-session", "cwd": "/private/tmp/owned-workspace" });
        assert!(serde_json::from_value::<ForkSessionRequest>(old).is_err());
        let request = super::session_fork_request(
            "source-session",
            std::path::Path::new("/private/tmp/owned-workspace"),
        );
        let wire = serde_json::to_value(&request).expect("serialize actual Runtime request");
        assert_eq!(wire["sourceSessionId"], "source-session");
        assert_eq!(wire["sourceCwd"], "/private/tmp/owned-workspace");
        assert_eq!(wire["newCwd"], "/private/tmp/owned-workspace");
        assert!(wire.get("sessionId").is_none());
        assert!(wire.get("cwd").is_none());
        let decoded: ForkSessionRequest =
            serde_json::from_value(wire).expect("real Runtime decode");
        assert_eq!(decoded.source_session_id, "source-session");
        assert_eq!(decoded.source_cwd, decoded.new_cwd);
        assert!(decoded.new_session_id.is_none());
        assert!(decoded.new_model_id.is_none());
        assert!(decoded.target_prompt_index.is_none());
    }

    #[test]
    fn session_fork_response_accepts_actual_runtime_new_session_id() {
        use echo_agent_runtime::session::fork::ForkSessionResponse;
        let typed: ForkSessionResponse =
            serde_json::from_value(canonical_fork_response()).expect("Runtime DTO");
        let wire = serde_json::to_value(typed).expect("Runtime serialization");
        // The previous host's only object key was absent in this actual wire.
        assert!(wire.get("sessionId").is_none());
        assert_eq!(
            super::parse_session_fork_response(
                wire,
                "source-session",
                std::path::Path::new("/private/tmp/owned-workspace")
            ),
            Ok("fork-session".into())
        );
    }

    #[test]
    fn session_fork_response_rejects_wrong_parent_workspace_and_identity() {
        for (field, value) in [
            ("parentSessionId", serde_json::json!("foreign-parent")),
            (
                "newCwd",
                serde_json::json!("/private/tmp/foreign-workspace"),
            ),
            ("newSessionId", serde_json::json!("source-session")),
            ("newSessionId", serde_json::json!("../escaped")),
            ("newSessionId", serde_json::json!("")),
        ] {
            let mut wire = canonical_fork_response();
            wire[field] = value;
            assert!(
                super::parse_session_fork_response(
                    wire,
                    "source-session",
                    std::path::Path::new("/private/tmp/owned-workspace")
                )
                .is_err(),
                "field {field}"
            );
        }
    }

    #[test]
    fn session_fork_response_rejects_malformed_current_shape_without_legacy_fallback() {
        for wire in [
            serde_json::json!({ "newSessionId": null, "sessionId": "legacy-fork" }),
            serde_json::json!({ "newSessionId": "fork-session", "sessionId": "legacy-fork" }),
            serde_json::json!({ "sessionId": "legacy-fork", "error": "failed" }),
            serde_json::json!({ "sessionId": "legacy-fork", "parentSessionId": "foreign-parent" }),
            serde_json::json!({ "sessionId": "legacy-fork", "newCwd": "/private/tmp/foreign-workspace" }),
        ] {
            assert!(super::parse_session_fork_response(
                wire,
                "source-session",
                std::path::Path::new("/private/tmp/owned-workspace")
            )
            .is_err());
        }
    }

    #[test]
    fn session_fork_response_keeps_explicit_legacy_shapes_with_identity_checks() {
        for wire in [
            serde_json::json!("legacy-fork"),
            serde_json::json!({ "sessionId": "legacy-fork" }),
        ] {
            assert_eq!(
                super::parse_session_fork_response(
                    wire,
                    "source-session",
                    std::path::Path::new("/private/tmp/owned-workspace")
                ),
                Ok("legacy-fork".into())
            );
        }
        for wire in [
            serde_json::json!("source-session"),
            serde_json::json!({ "sessionId": "../escaped" }),
        ] {
            assert!(super::parse_session_fork_response(
                wire,
                "source-session",
                std::path::Path::new("/private/tmp/owned-workspace")
            )
            .is_err());
        }
    }

    #[test]
    fn rewind_points_accept_runtime_snake_case_envelope() {
        let value = serde_json::json!({
            "rewind_points": [{ "prompt_index": 0, "prompt_preview": "hello" }]
        });
        let points = rewind_point_values(&value).expect("runtime rewind points");
        assert_eq!(points.len(), 1);
        assert_eq!(points[0]["prompt_index"], 0);

        let point: super::RewindPoint =
            serde_json::from_value(points[0].clone()).expect("snake case rewind point");
        assert_eq!(point.prompt_index, 0);
        assert_eq!(point.prompt_preview.as_deref(), Some("hello"));
    }

    #[test]
    fn rewind_points_reject_unknown_or_malformed_shapes() {
        assert!(rewind_point_values(&serde_json::json!({ "items": [] })).is_err());
        let malformed = serde_json::from_value::<super::RewindPoint>(serde_json::json!({
            "prompt_preview": "missing index"
        }));
        assert!(malformed.is_err());
    }

    #[test]
    fn rewind_execute_payload_uses_runtime_canonical_modes() {
        for (input, expected) in [
            (None, "all"),
            (Some("all"), "all"),
            (Some("conversation_only"), "conversation_only"),
            (Some("files_only"), "files_only"),
            // Compatibility with desktop builds released before the Runtime
            // adopted its canonical snake_case enum values.
            (Some("conversation"), "conversation_only"),
            (Some("files"), "files_only"),
            (Some("code_only"), "files_only"),
        ] {
            let payload =
                rewind_execute_payload("session-1", 7, input, true).expect("supported rewind mode");
            assert_eq!(payload["sessionId"], "session-1");
            assert_eq!(payload["targetPromptIndex"], 7);
            assert_eq!(payload["force"], true);
            assert_eq!(payload["mode"], expected);
        }
    }

    #[test]
    fn rewind_execute_payload_rejects_unknown_mode_before_runtime() {
        let error = rewind_execute_payload("session-1", 0, Some("conversation_v2"), false)
            .expect_err("unknown rewind mode must be rejected");
        assert_eq!(error, "回溯模式无效");
    }

    #[test]
    fn rewind_execute_accepts_exact_snake_case_result() {
        let execution = parse_rewind_execution(
            serde_json::json!({
                "success": true,
                "target_prompt_index": 3,
                "prompt_text": "exact model-facing prompt",
            }),
            3,
        )
        .expect("valid rewind result");

        assert_eq!(execution.target_prompt_index, 3);
        assert_eq!(
            execution.prompt_text.as_deref(),
            Some("exact model-facing prompt")
        );
    }

    #[test]
    fn rewind_execute_rejects_failure_or_wrong_target() {
        let failure = parse_rewind_execution(
            serde_json::json!({
                "success": false,
                "target_prompt_index": 3,
                "error": "rewind rejected",
            }),
            3,
        );
        assert_eq!(failure.unwrap_err(), "rewind rejected");

        let mismatch = parse_rewind_execution(
            serde_json::json!({
                "success": true,
                "target_prompt_index": 4,
                "prompt_text": "wrong turn",
            }),
            3,
        );
        assert_eq!(
            mismatch.unwrap_err(),
            "Agent Runtime 返回的恢复位置与请求不一致"
        );
    }

    #[test]
    fn search_hits_accept_the_current_upstream_summary_and_score_fields() {
        let hit: RawSearchHit = serde_json::from_value(serde_json::json!({
            "sessionId": "session-1",
            "cwd": "/workspace",
            "summary": "真实标题",
            "snippet": "命中内容",
            "score": 0.25,
            "updatedAt": "2026-09-15T08:00:00Z"
        }))
        .unwrap();

        assert_eq!(hit.title.as_deref(), Some("真实标题"));
        assert_eq!(hit.rank, Some(0.25));
    }

    fn assert_session_params(
        arguments: &echo_agent_acp::AcpArgs<agent_client_protocol::ExtRequest>,
        expected: &str,
    ) {
        let params: serde_json::Value =
            serde_json::from_str(arguments.request.params.get()).expect("valid ext params");
        assert_eq!(params["sessionId"], expected);
    }

    #[tokio::test]
    async fn running_tasks_send_session_id_to_both_endpoints_and_merge_live_rows() {
        let (client, mut agent) = echo_agent_acp::acp_channels();
        let task = tokio::spawn(async move { list_running_tasks(&client.tx, "session-1").await });

        let first = agent.rx.recv().await.expect("task/list request");
        let echo_agent_acp::AcpAgentMessage::ExtMethod(first) = first else {
            panic!("expected task/list ExtMethod");
        };
        assert_eq!(first.request.method.as_ref(), "echo.agent/task/list");
        assert_session_params(&first, "session-1");
        let params: serde_json::Value = serde_json::from_str(first.request.params.get()).unwrap();
        assert_eq!(params["runningSummary"], true);
        first
            .response_tx
            .send(Ok(agent_client_protocol::ExtResponse::new(
                crate::ext::raw_params(&serde_json::json!({
                    "result": {
                        "tasks": [
                            {
                                "task_id": "task-live",
                                "command": "cargo test",
                                "completed": false,
                                "kind": "bash",
                                "owner_session_id": "session-1"
                            },
                            {
                                "task_id": "task-complete",
                                "command": "done",
                                "completed": true,
                                "owner_session_id": "session-1"
                            },
                            {
                                "task_id": "task-foreign",
                                "command": "other",
                                "completed": false,
                                "owner_session_id": "session-2"
                            }
                        ]
                    }
                })),
            )))
            .expect("task/list response");

        let second = agent
            .rx
            .recv()
            .await
            .expect("subagent/list_running request");
        let echo_agent_acp::AcpAgentMessage::ExtMethod(second) = second else {
            panic!("expected subagent/list_running ExtMethod");
        };
        assert_eq!(
            second.request.method.as_ref(),
            "echo.agent/subagent/list_running"
        );
        assert_session_params(&second, "session-1");
        second
            .response_tx
            .send(Ok(agent_client_protocol::ExtResponse::new(
                crate::ext::raw_params(&serde_json::json!({
                    "result": {
                        "subagents": [{
                            "subagentId": "subagent-live",
                            "parentSessionId": "session-1",
                            "subagentType": "explore",
                            "description": "inspect code"
                        }]
                    }
                })),
            )))
            .expect("subagent/list_running response");

        let rows = task.await.expect("join list task").expect("list succeeds");
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].id, "task-live");
        assert_eq!(rows[0].source, RunningTaskSource::Task);
        assert_eq!(rows[0].description.as_deref(), Some("cargo test"));
        assert_eq!(rows[1].id, "subagent-live");
        assert_eq!(rows[1].source, RunningTaskSource::Subagent);
        assert_eq!(rows[1].kind.as_deref(), Some("explore"));
    }

    #[tokio::test]
    async fn running_tasks_do_not_report_an_empty_panel_when_one_catalog_failed() {
        // Older agents can ignore runningSummary and send the completed log.
        for (failed_catalog, has_subagent) in [
            (
                serde_json::json!({"tasks": [{"completed": true, "output": "x".repeat(262_145)}]}),
                false,
            ),
            (serde_json::json!({"tasks": null}), false),
            (serde_json::json!({}), true),
        ] {
            let (client, mut agent) = echo_agent_acp::acp_channels();
            let task = tokio::spawn(async move { list_running_tasks(&client.tx, "s").await });
            let mut subagents = Vec::new();
            if has_subagent {
                subagents.push(serde_json::json!({"id": "child", "parentSessionId": "s"}));
            }
            for result in [failed_catalog, serde_json::json!({"subagents": subagents})] {
                let Some(echo_agent_acp::AcpAgentMessage::ExtMethod(call)) = agent.rx.recv().await
                else {
                    panic!("expected catalog request");
                };
                call.response_tx
                    .send(Ok(agent_client_protocol::ExtResponse::new(
                        crate::ext::raw_params(&serde_json::json!({ "result": result })),
                    )))
                    .unwrap();
            }
            let rows = task.await.unwrap();
            if has_subagent {
                assert_eq!(rows.unwrap()[0].id, "child");
            } else {
                assert!(rows.unwrap_err().contains("echo.agent/task/list"));
            }
        }
    }

    use super::{prompt_history_for_bound_workspace, HarnessState};
    use crate::ext::raw_params;

    #[tokio::test]
    async fn phase5_history_requires_unique_binding_before_acp_and_bounds_returned_rows() {
        let state = HarnessState::default();
        let (client, mut agent) = echo_agent_acp::acp_channels();
        *state.tx.lock().unwrap() = Some(client.tx);
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        for ambiguous in [false, true] {
            if ambiguous {
                state.remember_bound_session_workspace("a", a.path());
                state.remember_bound_session_workspace("b", b.path());
            }
            let rejected = tokio::time::timeout(
                std::time::Duration::from_secs(1),
                prompt_history_for_bound_workspace(&state, None),
            )
            .await
            .unwrap()
            .unwrap_err();
            assert!(rejected.contains("Invalid params"));
            assert!(agent.rx.try_recv().is_err());
        }
        state.remember_bound_session_workspace("b", a.path());
        for (limit, effective) in [(Some(0), 1usize), (None, 100), (Some(600), 500)] {
            let (response, ()) =
                tokio::join!(prompt_history_for_bound_workspace(&state, limit), async {
                    let Some(echo_agent_acp::AcpAgentMessage::ExtMethod(args)) =
                        agent.rx.recv().await
                    else {
                        panic!("expected prompt history extension");
                    };
                    assert_eq!(args.request.method.as_ref(), "echo.agent/prompt_history");
                    let params: serde_json::Value =
                        serde_json::from_str(args.request.params.get()).unwrap();
                    assert_eq!(params["cwd"], serde_json::json!(a.path()));
                    assert_eq!(params["limit"], effective);
                    let rows = (0..501).map(|i| format!("item-{i}")).collect::<Vec<_>>();
                    args.response_tx
                        .send(Ok(agent_client_protocol::ExtResponse::new(raw_params(
                            &serde_json::json!({"prompts":rows}),
                        ))))
                        .unwrap();
                });
            let rows = response.unwrap();
            assert_eq!(rows.len(), effective);
            assert_eq!(rows[0], "item-0");
            assert_eq!(rows[effective - 1], format!("item-{}", effective - 1));
        }
    }

    #[tokio::test]
    async fn phase5_foreign_subagent_not_found_preserves_desktop_error() {
        let (client, mut agent) = echo_agent_acp::acp_channels();
        let request = kill_running_task(
            &client.tx,
            "other".into(),
            "child".into(),
            RunningTaskSource::Subagent,
        );
        let (response, ()) = tokio::join!(request, async {
            let Some(echo_agent_acp::AcpAgentMessage::ExtMethod(args)) = agent.rx.recv().await
            else {
                panic!("expected subagent cancel");
            };
            assert_eq!(args.request.method.as_ref(), "echo.agent/subagent/cancel");
            let params: serde_json::Value =
                serde_json::from_str(args.request.params.get()).unwrap();
            assert_eq!(params["parentSessionId"], "other");
            assert_eq!(params["subagentId"], "child");
            args.response_tx.send(Ok(agent_client_protocol::ExtResponse::new(raw_params(
                &serde_json::json!({"result":{"subagentId":"child","cancelled":false,"outcome":{"kind":"not_found"}}})
            )))).unwrap();
        });
        assert_eq!(response.unwrap_err(), "任务已结束或不存在");
        assert!(agent.rx.try_recv().is_err());
    }

    #[tokio::test]
    async fn running_task_kill_uses_the_owning_endpoint_contract() {
        let (client, mut agent) = echo_agent_acp::acp_channels();
        let task = tokio::spawn(async move {
            kill_running_task(
                &client.tx,
                "session-1".into(),
                "task-1".into(),
                RunningTaskSource::Task,
            )
            .await
        });

        let message = agent.rx.recv().await.expect("task/kill request");
        let echo_agent_acp::AcpAgentMessage::ExtMethod(arguments) = message else {
            panic!("expected task/kill ExtMethod");
        };
        assert_eq!(arguments.request.method.as_ref(), "echo.agent/task/kill");
        let params: serde_json::Value =
            serde_json::from_str(arguments.request.params.get()).expect("valid task kill params");
        assert_eq!(params["sessionId"], "session-1");
        assert_eq!(params["taskId"], "task-1");
        arguments
            .response_tx
            .send(Ok(agent_client_protocol::ExtResponse::new(
                crate::ext::raw_params(&serde_json::json!({
                    "result": { "taskId": "task-1", "outcome": "killed" }
                })),
            )))
            .expect("task/kill response");
        assert_eq!(task.await.expect("join kill task"), Ok(()));

        let (client, mut agent) = echo_agent_acp::acp_channels();
        let subagent = tokio::spawn(async move {
            kill_running_task(
                &client.tx,
                "session-1".into(),
                "subagent-1".into(),
                RunningTaskSource::Subagent,
            )
            .await
        });
        let message = agent.rx.recv().await.expect("subagent/cancel request");
        let echo_agent_acp::AcpAgentMessage::ExtMethod(arguments) = message else {
            panic!("expected subagent/cancel ExtMethod");
        };
        assert_eq!(
            arguments.request.method.as_ref(),
            "echo.agent/subagent/cancel"
        );
        let params: serde_json::Value = serde_json::from_str(arguments.request.params.get())
            .expect("valid subagent cancel params");
        assert_eq!(params["subagentId"], "subagent-1");
        assert_eq!(params["parentSessionId"], "session-1");
        arguments
            .response_tx
            .send(Ok(agent_client_protocol::ExtResponse::new(
                crate::ext::raw_params(&serde_json::json!({
                    "result": {
                        "subagentId": "subagent-1",
                        "cancelled": true,
                        "outcome": { "kind": "cancelled" }
                    }
                })),
            )))
            .expect("subagent/cancel response");
        assert_eq!(subagent.await.expect("join subagent cancel"), Ok(()));
    }

    #[tokio::test]
    async fn awaited_reload_completes_only_after_runtime_acknowledges_it() {
        let (client, mut agent) = echo_agent_acp::acp_channels();
        let tx = client.tx;
        let task =
            tokio::spawn(async move { request_internal_reload_and_wait(&tx, "models").await });

        let message = agent.rx.recv().await.expect("reload request");
        assert!(!task.is_finished());
        let echo_agent_acp::AcpAgentMessage::ExtMethod(arguments) = message else {
            panic!("expected ExtMethod");
        };
        assert_eq!(
            arguments.request.method.as_ref(),
            "echo.agent/internal/reload_models"
        );
        arguments
            .response_tx
            .send(Ok(agent_client_protocol::ExtResponse::new(
                crate::ext::raw_params(&serde_json::json!({ "models": 1 })),
            )))
            .expect("reload response");

        assert_eq!(task.await.expect("reload task"), Ok(()));
    }

    #[tokio::test]
    async fn awaited_reload_rejects_unknown_kinds_without_sending() {
        let (client, mut agent) = echo_agent_acp::acp_channels();
        let error = request_internal_reload_and_wait(&client.tx, "unknown")
            .await
            .expect_err("unknown kind must fail");

        assert!(error.contains("unknown reload kind"));
        assert!(agent.rx.try_recv().is_err());
    }

    #[test]
    fn model_reload_ack_preserves_runtime_authentication_state() {
        let response =
            agent_client_protocol::ExtResponse::new(crate::ext::raw_params(&serde_json::json!({
                "models": 2,
                "authMethodId": "echoagent.api_key",
                "authReady": true,
            })));

        assert_eq!(
            parse_model_reload_ack(response),
            Ok(ModelReloadAck {
                model_count: 2,
                auth_method_id: Some("echoagent.api_key".into()),
            })
        );
    }

    #[test]
    fn model_reload_ack_rejects_inconsistent_authentication_state() {
        let response =
            agent_client_protocol::ExtResponse::new(crate::ext::raw_params(&serde_json::json!({
                "models": 1,
                "authMethodId": null,
                "authReady": true,
            })));

        assert!(parse_model_reload_ack(response)
            .expect_err("authReady without an auth method must fail closed")
            .contains("inconsistent authentication state"));
    }

    #[test]
    fn memory_list_uses_runtime_layout_and_marks_sessions_read_only() {
        let root = tempfile::tempdir().unwrap();
        let cwd = tempfile::tempdir().unwrap();
        let storage = MemoryStorage::new(cwd.path(), Some(root.path()));
        std::fs::create_dir_all(storage.sessions_dir()).unwrap();
        std::fs::write(storage.global_memory_file(), "# Global\n").unwrap();
        std::fs::write(storage.workspace_memory_file(), "# Workspace\n").unwrap();
        std::fs::write(
            storage.sessions_dir().join("2026-08-31-test.md"),
            "# Session\n",
        )
        .unwrap();

        let entries = list_memory(&storage, true).unwrap();
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[0].scope, "global");
        assert_eq!(entries[1].scope, "workspace");
        assert_eq!(entries[2].scope, "session");
        assert!(!entries[0].read_only);
        assert!(entries[2].read_only);
        assert_eq!(entries[0].revision, file_revision(b"# Global\n"));
    }

    #[test]
    fn global_memory_edits_and_deletes_update_every_workspace_index() {
        let root = tempfile::tempdir().unwrap();
        let first = tempfile::tempdir().unwrap();
        let second = tempfile::tempdir().unwrap();
        let first_storage = MemoryStorage::new(first.path(), Some(root.path()));
        let second_storage = MemoryStorage::new(second.path(), Some(root.path()));
        let global_file = first_storage.global_memory_file();
        std::fs::write(&global_file, "## Preferences\n\nOldPreferenceToken").unwrap();

        init_sqlite_vec();
        for storage in [&first_storage, &second_storage] {
            std::fs::create_dir_all(storage.workspace_dir()).unwrap();
            let mut index = MemoryIndex::open_or_create(
                &storage.workspace_dir().join("index.sqlite"),
                storage.clone(),
                Default::default(),
                crate::harness::agent_runtime::MEMORY_EMBEDDING_DIMENSIONS,
            )
            .unwrap();
            index.reindex_file(&global_file, "global").unwrap();
            let generated = storage
                .workspace_dir()
                .join("index-v3-0123456789abcdef.sqlite");
            let mut next =
                MemoryIndex::open_or_create(&generated, storage.clone(), Default::default(), 4)
                    .unwrap();
            next.reindex_file(&global_file, "global").unwrap();
            storage.activate_index(&generated).unwrap();
        }

        std::fs::write(&global_file, "## Preferences\n\nNewPreferenceToken").unwrap();
        super::sync_memory_indexes(
            &first_storage,
            MemoryEntryScope::Global,
            &global_file,
            false,
        )
        .unwrap();
        for storage in [&first_storage, &second_storage] {
            let index = MemoryIndex::open_or_create(
                &storage.workspace_dir().join("index.sqlite"),
                storage.clone(),
                Default::default(),
                crate::harness::agent_runtime::MEMORY_EMBEDDING_DIMENSIONS,
            )
            .unwrap();
            let generated = super::open_memory_index_at(storage, &storage.index_path())
                .unwrap()
                .unwrap();
            assert_eq!(
                generated.embedding_dimensions(),
                4,
                "administration must preserve the generation's vector dimensions"
            );
            assert_eq!(
                generated
                    .search_fts("NewPreferenceToken", 10)
                    .unwrap()
                    .len(),
                1
            );
            assert_eq!(index.search_fts("NewPreferenceToken", 10).unwrap().len(), 1);
            assert!(index
                .search_fts("OldPreferenceToken", 10)
                .unwrap()
                .is_empty());
        }
        super::sync_memory_indexes(&first_storage, MemoryEntryScope::Global, &global_file, true)
            .unwrap();
        let index = MemoryIndex::open_or_create(
            &second_storage.workspace_dir().join("index.sqlite"),
            second_storage,
            Default::default(),
            crate::harness::agent_runtime::MEMORY_EMBEDDING_DIMENSIONS,
        )
        .unwrap();
        assert!(index
            .search_fts("NewPreferenceToken", 10)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn memory_paths_reject_arbitrary_and_traversal_paths() {
        let root = tempfile::tempdir().unwrap();
        let cwd = tempfile::tempdir().unwrap();
        let storage = MemoryStorage::new(cwd.path(), Some(root.path()));

        assert!(resolve_memory_path(&storage, MemoryEntryScope::Global, "notes.md").is_err());
        assert!(resolve_memory_path(&storage, MemoryEntryScope::Session, "../MEMORY.md").is_err());
        assert!(MemoryEntryScope::parse("unexpected").is_err());
    }

    #[test]
    fn deleting_a_source_session_cascades_to_summaries_archives_and_index() {
        let root = tempfile::tempdir().unwrap();
        let cwd = tempfile::tempdir().unwrap();
        let storage = MemoryStorage::new(cwd.path(), Some(root.path()));
        let sessions = storage.sessions_dir();
        let archive = sessions.join("archive");
        let history = sessions.join(".history");
        std::fs::create_dir_all(&archive).unwrap();
        std::fs::create_dir_all(&history).unwrap();

        let direct = sessions.join("2026-09-06-task-01a074eb.md");
        let archived = archive.join("2026-09-06-task-01a074eb-123.md");
        let historical = history.join("2026-09-06-task-01a074eb-456-1.md");
        let stale = sessions.join("2026-09-05-task-01a074eb.md");
        let unrelated = sessions.join("2026-09-06-other-deadbeef.md");
        for path in [&direct, &archived, &historical, &stale, &unrelated] {
            std::fs::write(path, "## Decision\n\nKeep this indexed.").unwrap();
        }

        init_sqlite_vec();
        let db_path = storage.workspace_dir().join("index.sqlite");
        let mut index = MemoryIndex::open_or_create(
            &db_path,
            storage.clone(),
            Default::default(),
            crate::harness::agent_runtime::MEMORY_EMBEDDING_DIMENSIONS,
        )
        .unwrap();
        index.reindex_file(&direct, "session").unwrap();
        index.reindex_file(&stale, "session").unwrap();
        index.reindex_file(&unrelated, "session").unwrap();
        std::fs::remove_file(&stale).unwrap();
        drop(index);

        let removed = delete_session_memory_artifacts_from_storage(
            &storage,
            "01a074eb-59eb-79e2-bd39-69347c96906a",
        )
        .unwrap();
        assert_eq!(removed, 3);
        assert!(!direct.exists());
        assert!(!archived.exists());
        assert!(!historical.exists());
        assert!(!stale.exists());
        assert!(unrelated.exists());

        let index = MemoryIndex::open_or_create(
            &db_path,
            storage,
            Default::default(),
            crate::harness::agent_runtime::MEMORY_EMBEDDING_DIMENSIONS,
        )
        .unwrap();
        let indexed = index.all_indexed_paths().unwrap();
        assert!(!indexed.contains(&direct.to_string_lossy().into_owned()));
        assert!(!indexed.contains(&stale.to_string_lossy().into_owned()));
        assert!(indexed.contains(&unrelated.to_string_lossy().into_owned()));
    }

    #[test]
    fn deleting_a_full_source_preserves_its_uuid_v7_neighbor_and_search_index() {
        let root = tempfile::tempdir().unwrap();
        let storage =
            MemoryStorage::with_paths(root.path().join("global"), root.path().join("workspace"));
        let first = "01a1b736-b69b-7f72-9e6f-d29a21ad9f8a";
        let second = "01a1b736-d919-7a83-82d0-3b846063a6fb";
        let mut owned = Vec::new();
        let mut preserved = Vec::new();
        for (id, token) in [(first, "FirstSourceToken"), (second, "SecondSourceToken")] {
            let path = storage
                .write_daily_log("2026-11-08", "same-slug", id, token, false)
                .unwrap();
            storage
                .write_daily_log("2026-11-08", "same-slug", id, token, false)
                .unwrap();
            let stem = path.file_stem().unwrap().to_str().unwrap();
            let paths = if id == first {
                &mut owned
            } else {
                &mut preserved
            };
            paths.push(path.clone());
            for name in [
                format!("{stem}.md"),
                format!("{stem}.archive-1794130000123456789.md"),
                format!("{stem}-1794130000123456789.md"),
            ] {
                let archived = storage.sessions_dir().join("archive").join(name);
                std::fs::create_dir_all(archived.parent().unwrap()).unwrap();
                std::fs::copy(&path, &archived).unwrap();
                paths.push(archived);
            }
            paths.extend(
                std::fs::read_dir(storage.sessions_dir().join(".history"))
                    .unwrap()
                    .map(|e| e.unwrap().path())
                    .filter(|p| super::path_belongs_to_session(p, id)),
            );
        }
        init_sqlite_vec();
        let db = storage.workspace_dir().join("index.sqlite");
        let mut index = MemoryIndex::open_or_create(
            &db,
            storage.clone(),
            Default::default(),
            crate::harness::agent_runtime::MEMORY_EMBEDDING_DIMENSIONS,
        )
        .unwrap();
        index.reindex_file(&owned[0], "session").unwrap();
        index.reindex_file(&preserved[0], "session").unwrap();
        drop(index);
        assert_eq!(
            delete_session_memory_artifacts_from_storage(&storage, first).unwrap(),
            owned.len()
        );
        assert!(owned.iter().all(|p| !p.exists()));
        assert!(preserved
            .iter()
            .all(|p| std::fs::read_to_string(p).unwrap() == "SecondSourceToken"));
        let index = MemoryIndex::open_or_create(
            &db,
            storage,
            Default::default(),
            crate::harness::agent_runtime::MEMORY_EMBEDDING_DIMENSIONS,
        )
        .unwrap();
        assert!(index.search_fts("FirstSourceToken", 10).unwrap().is_empty());
        assert!(!index
            .search_fts("SecondSourceToken", 10)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn model_reasoning_cannot_be_persisted_as_memory() {
        use echo_agent_runtime::session::memory::{dream, flush};

        let flush_result = flush::process_flush_response(
            "<think>private reasoning with ## headings</think>\nNO_REPLY",
            &Default::default(),
        );
        assert_eq!(flush_result, flush::FlushResult::NothingToStore);

        let accepted = flush::process_flush_response(
            "<think>private reasoning</think>\n## Decision\n\nKeep the public result.",
            &Default::default(),
        );
        assert_eq!(
            accepted,
            flush::FlushResult::Accepted("## Decision\n\nKeep the public result.".to_string())
        );
        assert!(dream::process_dream_response(
            "<reasoning>private ## headings</reasoning>\nNO_REPLY"
        )
        .is_none());
    }

    #[test]
    fn desktop_commands_exclude_retired_market_browsing_but_keep_local_capabilities() {
        let commands = parse_slash_commands(&serde_json::json!({ "commands": [
            { "name": "marketplace" },
            { "name": "/MARKETPLACE" },
            { "name": "compact" },
            { "name": "local:review", "_meta": { "pluginName": "local" } },
            { "name": "notes", "_meta": { "scope": "user" } }
        ] }));
        assert_eq!(
            commands
                .iter()
                .map(|command| command.name.as_str())
                .collect::<Vec<_>>(),
            vec!["compact", "local:review", "notes"]
        );
    }

    #[test]
    fn plugin_actions_require_backend_listed_capabilities() {
        let root = tempfile::tempdir().unwrap();
        let listed_plugin = root.path().join("plugin");
        std::fs::create_dir(&listed_plugin).unwrap();
        remember_plugins(&serde_json::json!({
            "plugins": [{
                "id": "user/12345678/demo",
                "root": listed_plugin,
            }]
        }))
        .unwrap();
        assert!(require_listed_plugin_id("user/12345678/demo").is_ok());
        assert!(require_listed_plugin_id("user/12345678/forged").is_err());

        let access = crate::shell_fs::FilesystemAccess::default();
        let mut remove = serde_json::json!({ "type": "remove", "path": listed_plugin });
        assert!(normalize_plugin_action(&access, &mut remove).is_ok());
        let mut forged = serde_json::json!({ "type": "remove", "path": root.path() });
        assert!(normalize_plugin_action(&access, &mut forged).is_err());
        // A configured parent may expose several plugin subdirectories. The
        // IPC capability must authorize the configured path and preserve its
        // exact spelling so removing it cannot silently become a no-op.
        let configured = format!("{}/./", root.path().display());
        remember_plugins(&serde_json::json!({"plugins":[{"id":"config/12345678/demo","root":listed_plugin,"management":{"removalPath":configured}}]})).unwrap();
        let mut remove_parent = serde_json::json!({"type":"remove","path":root.path()});
        normalize_plugin_action(&access, &mut remove_parent).unwrap();
        assert_eq!(remove_parent["path"].as_str(), Some(configured.as_str()));
    }

    #[test]
    fn admin_actions_reject_unbounded_json_and_unsafe_remote_sources() {
        let oversized = serde_json::json!({
            "type": "install",
            "source": "x".repeat(MAX_ADMIN_ACTION_STRING_BYTES + 1),
        });
        assert!(validate_admin_action(&oversized).is_err());
        assert!(secure_remote_source("https://example.test/plugins.git"));
        assert!(secure_remote_source("ssh://git@example.test/plugins.git"));
        assert!(!secure_remote_source("http://example.test/plugins.git"));
        assert!(!secure_remote_source("file:///private/etc"));
        assert!(!secure_remote_source(
            "https://token@example.test/plugins.git"
        ));
    }

    #[test]
    fn memory_revision_check_detects_stale_edits_and_missing_files() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("MEMORY.md");
        std::fs::write(&path, "first").unwrap();
        let revision = file_revision(b"first");
        assert!(check_expected_revision(&path, Some(&revision)).is_ok());
        std::fs::write(&path, "second").unwrap();
        assert!(check_expected_revision(&path, Some(&revision)).is_err());

        let missing = dir.path().join("missing.md");
        assert!(check_expected_revision(&missing, Some("")).is_ok());
        assert!(check_expected_revision(&missing, None).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn memory_writes_reject_symlinked_canonical_files() {
        use std::os::unix::fs::symlink;

        let dir = tempfile::tempdir().unwrap();
        let outside = dir.path().join("outside.md");
        let link = dir.path().join("MEMORY.md");
        std::fs::write(&outside, "private").unwrap();
        symlink(&outside, &link).unwrap();

        assert!(super::reject_symlink(&link).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn memory_reads_reject_symlinked_storage_directories() {
        use std::os::unix::fs::symlink;

        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let link = root.path().join("memory-link");
        symlink(outside.path(), &link).unwrap();
        let storage = MemoryStorage::new(root.path(), Some(&link));

        assert!(list_memory(&storage, true).is_err());
    }

    #[test]
    fn parses_current_acp_command_shape_and_sources() {
        let value = serde_json::json!({
            "commands": [
                {
                    "name": "compact",
                    "description": "Compress history",
                    "input": { "hint": "what to preserve" }
                },
                {
                    "name": "review",
                    "description": "Review changes",
                    "input": { "hint": "optional scope" },
                    "_meta": { "scope": "project", "path": "/repo/SKILL.md", "displayName": "审查代码" }
                },
                {
                    "name": "acme:deploy",
                    "description": "Deploy",
                    "_meta": { "scope": "project", "pluginName": "acme" }
                },
                {
                    "name": "release",
                    "description": "Release workflow",
                    "_meta": { "workflowSource": "project" }
                }
            ]
        });

        let commands = parse_slash_commands(&value);
        assert_eq!(commands.len(), 4);
        assert_eq!(
            commands[0].argument_hint.as_deref(),
            Some("what to preserve")
        );
        assert_eq!(commands[0].source.as_deref(), Some("builtin"));
        assert_eq!(commands[1].source.as_deref(), Some("skill:project"));
        assert_eq!(commands[1].display_name.as_deref(), Some("审查代码"));
        assert_eq!(commands[2].source.as_deref(), Some("plugin:acme"));
        assert_eq!(commands[3].source.as_deref(), Some("workflow:project"));
    }

    #[test]
    fn accepts_legacy_flat_command_shape_and_skips_invalid_rows() {
        let value = serde_json::json!([
            {
                "name": "legacy",
                "description": "Legacy",
                "argumentHint": "value",
                "source": "ignored-legacy-source"
            },
            { "description": "missing name" }
        ]);

        let commands = parse_slash_commands(&value);
        assert_eq!(commands.len(), 1);
        assert_eq!(commands[0].name, "legacy");
        assert_eq!(commands[0].argument_hint.as_deref(), Some("value"));
        assert_eq!(commands[0].source.as_deref(), Some("builtin"));
    }
}

#[cfg(test)]
mod memory_session_identity_tests {
    #[test]
    fn memory_logs_preserve_distinct_real_uuid_v7_sources() {
        let root = tempfile::tempdir().unwrap();
        let storage = echo_agent_memory::MemoryStorage::new_flat(root.path(), root.path());
        // Two actual IDs from the isolated native knowledge acceptance. UUIDv7
        // shares its timestamp prefix across rapidly created conversations.
        let first_id = "01a1b736-b69b-7f72-9e6f-d29a21ad9f8a";
        let second_id = "01a1b736-d919-7a83-82d0-3b846063a6fb";
        let first = storage
            .write_daily_log(
                "2026-11-08",
                "task_completed",
                first_id,
                "first project fact",
                false,
            )
            .unwrap();
        let second = storage
            .write_daily_log(
                "2026-11-08",
                "task_completed",
                second_id,
                "second project fact",
                false,
            )
            .unwrap();
        assert_ne!(
            first, second,
            "Distinct source conversations must not overwrite the same automatic memory log"
        );
        assert_eq!(
            std::fs::read_to_string(&first).unwrap(),
            "first project fact"
        );
        assert_eq!(
            std::fs::read_to_string(&second).unwrap(),
            "second project fact"
        );
        let others = echo_agent_memory::dream_lock::sessions_since(
            &storage.sessions_dir(),
            std::time::SystemTime::UNIX_EPOCH,
            Some(first_id),
        )
        .unwrap();
        assert_eq!(others.len(), 1);
        assert_eq!(others[0], second.file_stem().unwrap().to_str().unwrap());
        let memory = echo_agent_memory::records::remember(
            &storage,
            echo_agent_memory::records::RecordInput {
                scope: "global".into(),
                kind: "user".into(),
                key: "first fact".into(),
                content: "first project fact".into(),
                ..Default::default()
            },
            Some(first_id),
            false,
        )
        .unwrap()
        .unwrap();
        echo_agent_memory::records::retire(
            &storage,
            "global",
            &memory.id,
            Some(memory.revision),
            false,
        )
        .unwrap();
        assert!(echo_agent_memory::records::source_path_blocked(&storage, &first).unwrap());
        assert!(!echo_agent_memory::records::source_path_blocked(&storage, &second).unwrap());
        let legacy = storage.sessions_dir().join("2026-11-08-old-01a1b736.md");
        assert!(echo_agent_memory::records::source_path_blocked(&storage, &legacy).unwrap());
        let safe = echo_agent_memory::storage::session_log_source_id("../unsafe/来源");
        assert_eq!(safe.len(), 64);
        assert!(safe.bytes().all(|b| b.is_ascii_hexdigit()));
    }
    #[test]
    fn memory_core_context_keeps_current_unpinned_project_facts() {
        let data = tempfile::tempdir().unwrap();
        let cwd = tempfile::Builder::new()
            .prefix("memory-core-context-")
            .tempdir_in(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("target"))
            .unwrap();
        let storage = echo_agent_memory::MemoryStorage::new(cwd.path(), Some(data.path()));
        let project = echo_agent_memory::records::remember(
            &storage,
            echo_agent_memory::records::RecordInput {
                scope: "workspace".into(),
                kind: "project".into(),
                key: "quality workflow".into(),
                content: "Current project review code is REVIEW-current-project".into(),
                pinned: false,
                ..Default::default()
            },
            Some("project-source"),
            false,
        )
        .unwrap()
        .unwrap();
        echo_agent_memory::records::remember(
            &storage,
            echo_agent_memory::records::RecordInput {
                scope: "global".into(),
                kind: "reference".into(),
                key: "unrelated document".into(),
                content: "REFERENCE-kept-for-search".into(),
                pinned: false,
                ..Default::default()
            },
            None,
            false,
        )
        .unwrap();
        let context = echo_agent_memory::records::core_context(&storage).unwrap();
        assert!(
            context.contains("REVIEW-current-project"),
            "Durable facts for the current project must not depend on a vector-search score"
        );
        assert!(!context.contains("REFERENCE-kept-for-search"));
        echo_agent_memory::records::retire(
            &storage,
            "workspace",
            &project.id,
            Some(project.revision),
            false,
        )
        .unwrap();
        assert!(!echo_agent_memory::records::core_context(&storage)
            .unwrap()
            .contains("REVIEW-current-project"));
    }
}
