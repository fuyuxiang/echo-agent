//! Durable local project metadata.
//!
//! Projects are product state, not renderer cache. Keep the canonical copy in
//! EchoAgent's private data directory and let the frontend retain localStorage
//! only as an offline/migration cache.

use std::collections::{HashMap, HashSet};
use std::fs::OpenOptions;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::State;

#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;

#[cfg(windows)]
use std::os::windows::fs::OpenOptionsExt;

const MAX_PROJECTS: usize = 500;
const MAX_BYTES: usize = 8 * 1024 * 1024;
const MAX_JSON_DEPTH: usize = 32;
const MAX_JSON_NODES: usize = 100_000;
const MAX_JSON_COLLECTION_ITEMS: usize = 10_000;
const MAX_JSON_STRING_CHARS: usize = 256 * 1024;
const MAX_ASSET_FILE_BYTES: u64 = 512 * 1024 * 1024;
const MAX_ASSET_BATCH_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const MAX_ASSET_NAME_CHARS: usize = 240;

static ACCESS: OnceLock<Mutex<()>> = OnceLock::new();

pub(crate) fn access() -> &'static Mutex<()> {
    ACCESS.get_or_init(|| Mutex::new(()))
}

fn store_path() -> PathBuf {
    crate::paths::echo_agent_home_dir().join("echoagent-projects.json")
}

#[tauri::command]
pub fn projects_prepare_workspace(
    access: State<'_, crate::shell_fs::FilesystemAccess>,
    project_id: String,
) -> Result<String, String> {
    let base = crate::paths::default_workspace_dir()?;
    let base = access.require_workspace(&base.to_string_lossy())?;
    let directory = crate::session_workspace::prepare_project_directory(&base, &project_id)?;
    Ok(access
        .require_workspace(&directory.to_string_lossy())?
        .to_string_lossy()
        .into_owned())
}

/// Check the same owners as binding and resuming a task. Do not create a
/// session, register a grant or allocate a task directory during confirmation.
#[tauri::command]
pub fn projects_preflight_workspace(
    access: State<'_, crate::shell_fs::FilesystemAccess>,
    project_id: String,
    cwd: Option<String>,
) -> Result<(), String> {
    validate_project_id(&project_id)?;
    let path = if let Some(cwd) = cwd {
        let path = access.require_workspace(&cwd)?;
        std::fs::read_dir(&path).map_err(|error| format!("无法访问工作目录：{error}"))?;
        path
    } else {
        let base = crate::paths::default_workspace_dir()?;
        let root = access.require_workspace(&base.to_string_lossy())?;
        independent_task_candidate(&root)?
    };
    check_task_workspace(&project_id, &path)
}

fn independent_task_candidate(base: &Path) -> Result<PathBuf, String> {
    let parent = base.join("Tasks");
    if !crate::session_workspace::is_missing_directory(&parent)
        && (!parent.is_dir() || parent.canonicalize().ok().as_ref() != Some(&parent))
    {
        return Err("默认任务目录位置已被文件或链接占用，请选择独立工作目录。".into());
    }
    Ok(parent.join(uuid::Uuid::now_v7().to_string()))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectAssetImport {
    pub name: String,
    pub path: String,
    pub kind: String,
    pub ext: Option<String>,
    pub size_bytes: u64,
    pub file_revision: String,
    pub updated_at: String,
}

pub(crate) fn validate_project_id(project_id: &str) -> Result<(), String> {
    if project_id.is_empty()
        || project_id.len() > 160
        || !project_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err("项目 id 不合法".into());
    }
    Ok(())
}

fn ensure_real_child_dir(parent: &Path, child: &Path, label: &str) -> Result<PathBuf, String> {
    match std::fs::symlink_metadata(child) {
        Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_dir() => {
            return Err(format!("{label}必须是真实目录，不能是符号链接"));
        }
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            std::fs::create_dir(child).map_err(|error| format!("创建{label}失败：{error}"))?;
            let metadata = std::fs::symlink_metadata(child)
                .map_err(|error| format!("检查{label}失败：{error}"))?;
            if metadata.file_type().is_symlink() || !metadata.is_dir() {
                return Err(format!("{label}在创建期间被替换"));
            }
        }
        Err(error) => return Err(format!("检查{label}失败：{error}")),
    }
    let canonical = child
        .canonicalize()
        .map_err(|error| format!("解析{label}失败：{error}"))?;
    if canonical == parent || !canonical.starts_with(parent) {
        return Err(format!("{label}超出 EchoPilot 项目数据目录"));
    }
    crate::paths::harden_private_dir(&canonical)?;
    Ok(canonical)
}

fn projects_root_at(data_home: &Path) -> Result<PathBuf, String> {
    std::fs::create_dir_all(data_home)
        .map_err(|error| format!("创建 EchoPilot 数据目录失败：{error}"))?;
    let canonical_home = data_home
        .canonicalize()
        .map_err(|error| format!("解析 EchoPilot 数据目录失败：{error}"))?;
    ensure_real_child_dir(&canonical_home, &data_home.join("projects"), "项目数据目录")
}

fn project_root_at(data_home: &Path, project_id: &str) -> Result<PathBuf, String> {
    validate_project_id(project_id)?;
    let projects = projects_root_at(data_home)?;
    ensure_real_child_dir(&projects, &projects.join(project_id), "项目目录")
}

fn asset_root_at(data_home: &Path, project_id: &str) -> Result<PathBuf, String> {
    let project = project_root_at(data_home, project_id)?;
    ensure_real_child_dir(&project, &project.join("assets"), "项目资产目录")
}

fn asset_root(project_id: &str) -> Result<PathBuf, String> {
    with_project_storage(project_id, |home| asset_root_at(home, project_id))
}

fn with_project_storage<T>(
    project_id: &str,
    work: impl FnOnce(&Path) -> Result<T, String>,
) -> Result<T, String> {
    validate_project_id(project_id)?;
    let _guard = access().lock().map_err(|_| "项目存储锁已损坏")?;
    if !read_from(&store_path())?
        .iter()
        .any(|project| project["id"] == project_id)
    {
        return Err("项目已删除或尚未保存".into());
    }
    work(&crate::paths::echo_agent_home_dir())
}

pub(crate) fn project_conversation_path(project_id: &str) -> Result<PathBuf, String> {
    with_project_storage(project_id, |home| {
        Ok(project_root_at(home, project_id)?.join("conversation.sqlite"))
    })
}

pub(crate) fn project_conversation_asset(
    project_id: &str,
    assets: &[Value],
    id: &str,
) -> Result<PathBuf, String> {
    let path = assets
        .iter()
        .find(|asset| asset["id"].as_str() == Some(id) && local_project_chat_asset(asset))
        .and_then(|asset| asset["path"].as_str())
        .ok_or("资料已移除或仅可在所属组织项目中使用")?;
    validate_project_id(project_id)?;
    let home = crate::paths::echo_agent_home_dir();
    let project_dir = home.join("projects").join(project_id);
    let root = project_dir.join("assets");
    if [home.join("projects").as_path(), &project_dir, &root]
        .iter()
        .any(|directory| {
            !std::fs::symlink_metadata(directory)
                .is_ok_and(|metadata| metadata.is_dir() && !metadata.file_type().is_symlink())
        })
    {
        return Err("项目资料目录不可用".into());
    }
    validate_selected_assets_with_limits(
        &root.canonicalize().map_err(|error| error.to_string())?,
        assets,
        &[path.to_owned()],
        MAX_ASSET_FILE_BYTES,
        MAX_ASSET_BATCH_BYTES,
    )?
    .into_iter()
    .next()
    .ok_or_else(|| "项目资料已移除".into())
}

/// Personal discussion cannot retain or query a downloaded organization copy.
/// A newly imported local original may have been explicitly published later.
pub(crate) fn local_project_chat_asset(asset: &Value) -> bool {
    if !matches!(
        asset.get("originShared"),
        None | Some(Value::Null | Value::Bool(false))
    ) {
        return false;
    }
    if asset["sourceSessionId"]
        .as_str()
        .is_some_and(|id| !matches!(crate::org::project_binding(id), Ok(None)))
    {
        return false;
    }
    if asset["localDocumentSource"] == true {
        return true;
    }
    match asset.get("sharedAssets") {
        None | Some(Value::Null) => true,
        Some(Value::Object(links)) => links.is_empty(),
        _ => false,
    }
}

pub(crate) fn local_project_chat_task(task: &Value) -> bool {
    if !task["originShared"].is_null()
        || task["scope"] == "shared"
        || task["sessionId"]
            .as_str()
            .is_some_and(|id| !matches!(crate::org::project_binding(id), Ok(None)))
    {
        return false;
    }
    if task["localTaskSource"] == true {
        return true;
    }
    if task["source"] == "project-draft"
        || task["sourceMessageId"]
            .as_str()
            .is_some_and(|id| uuid::Uuid::parse_str(id).is_ok())
    {
        return false;
    }
    match task.get("sharedTasks") {
        None | Some(Value::Null) => true,
        Some(Value::Object(links)) => links.is_empty(),
        _ => false,
    }
}

fn destination_at_index(root: &Path, name: &str, index: usize) -> PathBuf {
    if index == 1 {
        return root.join(name);
    }
    let path = Path::new(name);
    let stem = path.file_stem().and_then(|v| v.to_str()).unwrap_or("asset");
    let ext = path.extension().and_then(|v| v.to_str());
    match ext {
        Some(ext) => root.join(format!("{stem} ({index}).{ext}")),
        None => root.join(format!("{stem} ({index})")),
    }
}

#[cfg(test)]
fn available_destination(root: &Path, name: &str) -> PathBuf {
    for index in 1..10_000 {
        let candidate = destination_at_index(root, name, index);
        if matches!(
            std::fs::symlink_metadata(&candidate),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound
        ) {
            return candidate;
        }
    }
    root.join(format!(
        "asset-{}-{}",
        chrono::Utc::now().timestamp_millis(),
        uuid::Uuid::now_v7().simple()
    ))
}

fn asset_from_path(
    path: &std::path::Path,
    kind: &str,
    file_revision: String,
) -> Result<ProjectAssetImport, String> {
    let metadata =
        std::fs::symlink_metadata(path).map_err(|error| format!("读取资产元数据失败：{error}"))?;
    if metadata.file_type().is_symlink()
        || (kind == "file" && !metadata.is_file())
        || (kind == "folder" && !metadata.is_dir())
    {
        return Err("项目资产类型在处理期间发生了变化".into());
    }
    let name = path
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or_else(|| "资产文件名不是有效 UTF-8".to_string())?
        .to_string();
    Ok(ProjectAssetImport {
        ext: path
            .extension()
            .and_then(|value| value.to_str())
            .map(|v| v.to_ascii_uppercase()),
        name,
        path: path.to_string_lossy().to_string(),
        kind: kind.to_string(),
        file_revision,
        size_bytes: if metadata.is_file() {
            metadata.len()
        } else {
            0
        },
        updated_at: chrono::Utc::now().to_rfc3339(),
    })
}

fn validate_json_value(value: &Value, depth: usize, nodes: &mut usize) -> Result<(), String> {
    if depth > MAX_JSON_DEPTH {
        return Err(format!("项目数据层级不能超过 {MAX_JSON_DEPTH} 层"));
    }
    *nodes = nodes.saturating_add(1);
    if *nodes > MAX_JSON_NODES {
        return Err(format!("项目数据节点不能超过 {MAX_JSON_NODES} 个"));
    }
    match value {
        Value::String(value) if value.chars().count() > MAX_JSON_STRING_CHARS => Err(format!(
            "项目数据中的单个文本不能超过 {MAX_JSON_STRING_CHARS} 个字符"
        )),
        Value::Array(values) => {
            if values.len() > MAX_JSON_COLLECTION_ITEMS {
                return Err(format!(
                    "项目数据中的单个列表不能超过 {MAX_JSON_COLLECTION_ITEMS} 项"
                ));
            }
            for value in values {
                validate_json_value(value, depth + 1, nodes)?;
            }
            Ok(())
        }
        Value::Object(values) => {
            if values.len() > MAX_JSON_COLLECTION_ITEMS {
                return Err(format!(
                    "项目数据中的单个对象不能超过 {MAX_JSON_COLLECTION_ITEMS} 个字段"
                ));
            }
            for (key, value) in values {
                if key.chars().count() > 256 || key.chars().any(char::is_control) {
                    return Err("项目数据包含不合法字段名".into());
                }
                validate_json_value(value, depth + 1, nodes)?;
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

pub(crate) fn validate(projects: &[Value]) -> Result<(), String> {
    if projects.len() > MAX_PROJECTS {
        return Err(format!("项目数量不能超过 {MAX_PROJECTS} 个"));
    }
    let mut ids = HashSet::new();
    let mut nodes = 0usize;
    for project in projects {
        validate_json_value(project, 0, &mut nodes)?;
        let object = project
            .as_object()
            .ok_or_else(|| "项目数据必须是对象".to_string())?;
        let id = object
            .get("id")
            .and_then(Value::as_str)
            .filter(|value| !value.trim().is_empty())
            .ok_or_else(|| "项目 id 不能为空".to_string())?;
        validate_project_id(id)?;
        let name = object
            .get("name")
            .and_then(Value::as_str)
            .filter(|value| !value.trim().is_empty())
            .ok_or_else(|| format!("项目 {id} 的名称不能为空"))?;
        if id.len() > 160 || name.chars().count() > 120 {
            return Err(format!("项目 {id} 的 id 或名称过长"));
        }
        if name.chars().any(char::is_control) {
            return Err(format!("项目 {id} 的名称包含控制字符"));
        }
        if !ids.insert(id.to_string()) {
            return Err(format!("项目 id 重复：{id}"));
        }
    }
    Ok(())
}

fn import_one(
    root: &std::path::Path,
    source: &std::path::Path,
    remaining_batch_bytes: u64,
) -> Result<(ProjectAssetImport, PathBuf), String> {
    let metadata = std::fs::symlink_metadata(source)
        .map_err(|error| format!("读取 {} 失败：{error}", source.display()))?;
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err(format!("仅支持导入普通文件：{}", source.display()));
    }
    if metadata.len() > MAX_ASSET_FILE_BYTES {
        return Err(format!("单个文件不能超过 512 MB：{}", source.display()));
    }
    if metadata.len() > remaining_batch_bytes {
        return Err("单次导入的文件总大小不能超过 2 GB".into());
    }
    let name = source
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or_else(|| "源文件名不是有效 UTF-8".to_string())?;
    if name.chars().count() > MAX_ASSET_NAME_CHARS || name.chars().any(char::is_control) {
        return Err(format!("文件名过长或包含控制字符：{}", source.display()));
    }

    let mut input_options = OpenOptions::new();
    input_options.read(true);
    #[cfg(unix)]
    input_options.custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC);
    #[cfg(windows)]
    input_options.custom_flags(0x0020_0000); // FILE_FLAG_OPEN_REPARSE_POINT
    let input = input_options
        .open(source)
        .map_err(|error| format!("打开 {} 失败：{error}", source.display()))?;
    let opened_metadata = input
        .metadata()
        .map_err(|error| format!("读取 {} 失败：{error}", source.display()))?;
    let copy_limit = MAX_ASSET_FILE_BYTES.min(remaining_batch_bytes);
    if !opened_metadata.is_file() || opened_metadata.len() > copy_limit {
        return Err(format!(
            "文件在导入前发生变化或超过大小上限：{}",
            source.display()
        ));
    }

    let (destination, mut output) = (1..10_000)
        .find_map(|index| {
            let destination = destination_at_index(root, name, index);
            let mut options = OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            options.mode(0o600);
            match options.open(&destination) {
                Ok(file) => Some(Ok((destination, file))),
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => None,
                Err(error) => Some(Err(format!("创建项目资产副本失败：{error}"))),
            }
        })
        .unwrap_or_else(|| Err("同名项目资产过多，请先整理文件".to_string()))?;
    let mut digest = Sha256::new();
    let copy_result = (|| -> Result<(), String> {
        let mut limited = input.take(copy_limit.saturating_add(1));
        let mut copied = 0;
        let mut buffer = vec![0u8; 64 * 1024];
        loop {
            let n = limited
                .read(&mut buffer)
                .map_err(|e| format!("读取项目资料失败：{e}"))?;
            if n == 0 {
                break;
            }
            copied += n as u64;
            digest.update(&buffer[..n]);
            output
                .write_all(&buffer[..n])
                .map_err(|e| format!("导入项目资料失败：{e}"))?;
        }
        if copied > copy_limit {
            return Err(format!("文件在导入期间超过大小上限：{}", source.display()));
        }
        output
            .flush()
            .and_then(|_| output.sync_all())
            .map_err(|error| format!("保存项目资产副本失败：{error}"))
    })();
    drop(output);
    if let Err(error) = copy_result {
        let _ = std::fs::remove_file(&destination);
        return Err(error);
    }
    if let Err(error) = crate::paths::harden_private_file(&destination) {
        let _ = std::fs::remove_file(&destination);
        return Err(error);
    }
    match asset_from_path(&destination, "file", format!("{:x}", digest.finalize())) {
        Ok(asset) => Ok((asset, destination)),
        Err(error) => {
            let _ = std::fs::remove_file(&destination);
            Err(error)
        }
    }
}

fn import_files(
    root: &std::path::Path,
    sources: &[PathBuf],
) -> Result<Vec<ProjectAssetImport>, String> {
    let mut imported = Vec::with_capacity(sources.len());
    let mut copied = Vec::with_capacity(sources.len());
    let mut total_bytes = 0u64;
    for source in sources {
        match import_one(
            root,
            source,
            MAX_ASSET_BATCH_BYTES.saturating_sub(total_bytes),
        ) {
            Ok((asset, destination)) => {
                total_bytes = total_bytes.saturating_add(asset.size_bytes);
                imported.push(asset);
                copied.push(destination);
            }
            Err(error) => {
                for destination in copied {
                    let _ = std::fs::remove_file(destination);
                }
                return Err(error);
            }
        }
    }
    Ok(imported)
}

pub(crate) fn read_from(path: &std::path::Path) -> Result<Vec<Value>, String> {
    read_catalog_file(path).map(Option::unwrap_or_default)
}

fn read_catalog_file(path: &std::path::Path) -> Result<Option<Vec<Value>>, String> {
    let metadata = match std::fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("读取项目数据失败：{error}")),
    };
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err("项目数据必须是普通文件，不能是符号链接".into());
    }
    if metadata.len() > MAX_BYTES as u64 {
        return Err("项目数据文件超过 8 MB 安全上限".into());
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    options.custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC);
    #[cfg(windows)]
    options.custom_flags(0x0020_0000); // FILE_FLAG_OPEN_REPARSE_POINT
    let file = options
        .open(path)
        .map_err(|error| format!("打开项目数据失败：{error}"))?;
    if !file
        .metadata()
        .map_err(|error| format!("检查项目数据失败：{error}"))?
        .is_file()
    {
        return Err("项目数据在打开期间被替换".into());
    }
    let mut raw = Vec::new();
    file.take((MAX_BYTES + 1) as u64)
        .read_to_end(&mut raw)
        .map_err(|error| format!("读取项目数据失败：{error}"))?;
    if raw.len() > MAX_BYTES {
        return Err("项目数据文件超过 8 MB 安全上限".into());
    }
    let mut projects: Vec<Value> =
        serde_json::from_slice(&raw).map_err(|error| format!("解析项目数据失败：{error}"))?;
    validate(&projects)?;
    clear_removed_project_models(&mut projects);
    Ok(Some(projects))
}

fn clear_removed_project_models(projects: &mut [Value]) {
    for project in projects {
        if project
            .get("defaultModelId")
            .and_then(Value::as_str)
            .is_some_and(crate::providers::is_removed_model_id)
        {
            project["defaultModelId"] = Value::Null;
        }
        for collection in ["tasks", "plans", "legacyPlans", "conversations"] {
            if let Some(entries) = project.get_mut(collection).and_then(Value::as_array_mut) {
                for entry in entries {
                    if let Some(model) = entry.get_mut("modelId") {
                        crate::providers::clear_removed_model_reference(model);
                    }
                }
            }
        }
    }
}

pub(crate) fn write_to(path: &std::path::Path, projects: &[Value]) -> Result<(), String> {
    validate(projects)?;
    let raw = serde_json::to_vec_pretty(projects)
        .map_err(|error| format!("序列化项目数据失败：{error}"))?;
    if raw.len() > MAX_BYTES {
        return Err("项目数据超过 8 MB 安全上限".into());
    }
    crate::paths::write_private_file(path, &raw)
}

#[tauri::command]
pub fn projects_load() -> Result<Vec<Value>, String> {
    projects_load_if_present().map(|catalog| catalog.projects.unwrap_or_default())
}

#[derive(Serialize)]
pub struct ProjectCatalog {
    projects: Option<Vec<Value>>,
    revision: String,
}

fn catalog_revision(projects: Option<&[Value]>) -> Result<String, String> {
    let Some(projects) = projects else {
        return Ok("missing".into());
    };
    let bytes = serde_json::to_vec(projects).map_err(|error| error.to_string())?;
    Ok(format!("{:x}", Sha256::digest(bytes)))
}

#[tauri::command]
pub fn projects_load_if_present() -> Result<ProjectCatalog, String> {
    load_project_catalog(true)
}

pub(crate) fn read_project_catalog() -> Result<Vec<Value>, String> {
    load_project_catalog(false).map(|catalog| catalog.projects.unwrap_or_default())
}

fn load_project_catalog(reconcile_removals: bool) -> Result<ProjectCatalog, String> {
    let _guard = access()
        .lock()
        .map_err(|_| "项目存储锁已损坏".to_string())?;
    let mut projects = read_catalog_file(&store_path())?;
    // Provisional conversation links are not part of the on-disk version.
    let revision = catalog_revision(projects.as_deref())?;
    if reconcile_removals {
        finish_project_removals(
            &crate::paths::echo_agent_home_dir(),
            projects.as_deref().unwrap_or_default(),
        );
    }
    if let Some(projects) = &mut projects {
        add_unlisted_conversations(projects, &crate::meta::read_state());
    }
    Ok(ProjectCatalog { projects, revision })
}

fn project_memberships(projects: &[Value]) -> HashMap<&str, Option<&str>> {
    let mut memberships = HashMap::new();
    for project in projects {
        let Some(project_id) = project.get("id").and_then(Value::as_str) else {
            continue;
        };
        // Legacy plans can still be opened in old catalogues. The v3
        // legacyPlans field is an archived copy, not a live link.
        for session in ["conversations", "tasks", "plans"]
            .into_iter()
            .flat_map(|key| {
                project
                    .get(key)
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
            })
            .filter_map(|entry| entry.get("sessionId").and_then(Value::as_str))
            .filter(|session| !session.is_empty())
        {
            memberships
                .entry(session)
                .and_modify(|owner| {
                    if *owner != Some(project_id) {
                        *owner = None;
                    }
                })
                .or_insert(Some(project_id));
        }
    }
    memberships
}

pub(crate) fn add_unlisted_conversations(
    projects: &mut [Value],
    metadata: &crate::meta::EchoAgentState,
) {
    let listed: HashSet<String> = project_memberships(projects)
        .into_keys()
        .map(str::to_owned)
        .collect();
    let mut reservations: Vec<_> = metadata.session_projects.iter().collect();
    reservations.sort_unstable_by_key(|(id, _)| *id);
    for project in projects {
        let Some(project_id) = project.get("id").and_then(Value::as_str).map(str::to_owned) else {
            continue;
        };
        let created_at = project
            .get("createdAt")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        let mut additions = Vec::new();
        for (session, owner) in &reservations {
            if owner.as_str() == project_id
                && !listed.contains(session.as_str())
                && metadata
                    .session_workspaces
                    .get(session.as_str())
                    .is_some_and(|cwd| {
                        echo_agent_runtime::session::persistence::session_history_paths(
                            session,
                            Some(cwd),
                        )
                        .is_ok_and(|paths| paths.len() == 1)
                    })
            {
                let mut row = json!({
                    "sessionId": session,
                    "title": "未命名会话",
                    "createdAt": created_at,
                });
                match crate::org::project_binding(session) {
                    Ok(Some(binding))
                        if maps_team_project(project, &binding.account_id, &binding.project_id) =>
                    {
                        row["originShared"] = team_origin(&binding);
                    }
                    Ok(None) if project["originShared"].is_null() => {}
                    _ => continue,
                }
                additions.push(row);
            }
        }
        if !additions.is_empty() {
            let conversations = project["conversations"].as_array_mut();
            if let Some(conversations) = conversations {
                conversations.extend(additions);
            } else {
                project["conversations"] = Value::Array(additions);
            }
        }
    }
}

fn project_id_for_session<'a>(
    projects: &'a [Value],
    memberships: &HashMap<&str, Option<&'a str>>,
    reservations: &'a HashMap<String, String>,
    session_id: &str,
) -> Result<Option<&'a str>, String> {
    match memberships.get(session_id) {
        Some(Some(project_id)) => Ok(Some(*project_id)),
        Some(None) => Err("会话关联了多个项目，请先在项目列表中修正归属".into()),
        None => Ok(reservations
            .get(session_id)
            .map(String::as_str)
            .filter(|id| {
                projects
                    .iter()
                    .any(|project| project.get("id").and_then(Value::as_str) == Some(*id))
            })),
    }
}

pub(crate) fn session_project_ids<'a>(
    metadata: &crate::meta::EchoAgentState,
    sessions: impl IntoIterator<Item = &'a str>,
) -> Result<HashMap<String, String>, String> {
    let _guard = access()
        .lock()
        .map_err(|_| "项目存储锁已损坏".to_string())?;
    let projects = read_from(&store_path())?;
    let memberships = project_memberships(&projects);
    Ok(sessions
        .into_iter()
        .filter_map(|session_id| {
            project_id_for_session(
                &projects,
                &memberships,
                &metadata.session_projects,
                session_id,
            )
            .ok()
            .flatten()
            .map(|owner| (session_id.to_owned(), owner.to_owned()))
        })
        .collect())
}

fn with_session_project<T>(
    session_id: &str,
    read: impl FnOnce(Option<&Value>) -> T,
) -> Result<T, String> {
    let _guard = access()
        .lock()
        .map_err(|_| "项目存储锁已损坏".to_string())?;
    let projects = read_from(&store_path())?;
    let metadata = crate::meta::read_state();
    let memberships = project_memberships(&projects);
    let owner = project_id_for_session(
        &projects,
        &memberships,
        &metadata.session_projects,
        session_id,
    )?;
    Ok(read(owner.and_then(|owner| {
        projects
            .iter()
            .find(|project| project.get("id").and_then(Value::as_str) == Some(owner))
    })))
}

pub(crate) fn session_project_id(session_id: &str) -> Result<Option<String>, String> {
    with_session_project(session_id, |project| {
        project
            .and_then(|project| project.get("id").and_then(Value::as_str))
            .map(str::to_owned)
    })
}

// Project bindings include old task directories: changing the project default
// does not move the files of a task that can still be resumed.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum WorkspaceOwner<'a> {
    Local(&'a str),
    Remote { account: &'a str, project: &'a str },
}

impl<'a> WorkspaceOwner<'a> {
    fn team(projects: &'a [Value], binding: &'a crate::org::ProjectSessionBinding) -> Self {
        match crate::org::team_workspace_owner(projects, binding) {
            "" => Self::Remote {
                account: &binding.account_id,
                project: &binding.project_id,
            },
            local => Self::Local(local),
        }
    }
}

fn workspace_bindings<'a>(
    projects: &'a [Value],
    metadata: &'a crate::meta::EchoAgentState,
    teams: &'a [(crate::org::ProjectSessionBinding, &'a Path)],
) -> HashSet<(WorkspaceOwner<'a>, &'a Path)> {
    let mut bindings = HashSet::new();
    let mut owners = project_memberships(projects);
    let ids: HashSet<_> = projects.iter().filter_map(|p| p["id"].as_str()).collect();
    for project in projects {
        if let (Some(id), Some(path)) = (project["id"].as_str(), project["cwd"].as_str()) {
            if Path::new(path).is_absolute() {
                bindings.insert((WorkspaceOwner::Local(id), Path::new(path)));
            }
        }
    }
    for (session, owner) in &metadata.session_projects {
        if ids.contains(owner.as_str()) {
            owners.entry(session).or_insert(Some(owner));
        }
    }
    for (session, owner) in owners {
        if let Some(path) = metadata.session_workspaces.get(session) {
            // Ambiguous legacy ownership grants neither project an exemption.
            bindings.insert((
                WorkspaceOwner::Local(owner.unwrap_or_default()),
                Path::new(path),
            ));
        }
    }
    for (binding, cwd) in teams {
        bindings.insert((WorkspaceOwner::team(projects, binding), *cwd));
    }
    bindings
}

fn check_directories<'a>(
    bindings: &HashSet<(WorkspaceOwner<'a>, &'a Path)>,
    requested: impl IntoIterator<Item = (WorkspaceOwner<'a>, &'a Path)>,
) -> Result<(), String> {
    if conflicting_project(bindings, requested).is_some() {
        return Err(
            "此目录与另一个项目的工作目录重叠，文件可能互相可见。请改用独立的工作目录。".into(),
        );
    }
    Ok(())
}

fn conflicting_project<'a>(
    bindings: &HashSet<(WorkspaceOwner<'a>, &'a Path)>,
    requested: impl IntoIterator<Item = (WorkspaceOwner<'a>, &'a Path)>,
) -> Option<WorkspaceOwner<'a>> {
    let mut paths = HashMap::new();
    for (project, cwd) in requested {
        let root = cwd.canonicalize().unwrap_or_else(|_| cwd.to_owned());
        for &(owner, path) in bindings {
            if project == owner && project != WorkspaceOwner::Local("") {
                continue;
            }
            let other = paths
                .entry(path)
                .or_insert_with(|| path.canonicalize().unwrap_or_else(|_| path.to_owned()));
            if root.starts_with(&*other) || other.starts_with(&root) {
                return Some(owner);
            }
        }
    }
    None
}

pub(crate) fn check_task_workspace(local_project_id: &str, cwd: &Path) -> Result<(), String> {
    with_task_workspace(local_project_id, cwd, || Ok(()))
}

pub(crate) fn with_task_workspace(
    project: &str,
    cwd: &Path,
    reserve: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    with_project_workspace(project, None, cwd, reserve)
}

pub(crate) fn check_team_workspace(
    binding: &crate::org::ProjectSessionBinding,
    cwd: &Path,
) -> Result<(), String> {
    with_team_workspace(binding, cwd, || Ok(()))
}

pub(crate) fn with_team_workspace(
    binding: &crate::org::ProjectSessionBinding,
    cwd: &Path,
    reserve: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    with_project_workspace("", Some(binding), cwd, reserve)
}

// A second creation must see the first one's reservation even when neither
// session has appeared in the renderer's catalogue yet.
fn with_project_workspace(
    local: &str,
    binding: Option<&crate::org::ProjectSessionBinding>,
    cwd: &Path,
    reserve: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    let _guard = access().lock().map_err(|_| "项目存储锁已损坏")?;
    let projects = read_from(&store_path())?;
    let owner = match binding {
        Some(team) => WorkspaceOwner::team(&projects, team),
        None if projects.iter().any(|p| p["id"] == local) => WorkspaceOwner::Local(local),
        None => return Err("关联的本地项目已删除或尚未保存".into()),
    };
    let metadata = crate::meta::read_state();
    let teams = crate::org::bound_project_sessions(&metadata)?;
    if let Some(conflict) = conflicting_project(
        &workspace_bindings(&projects, &metadata, &teams),
        [(owner, cwd)],
    ) {
        // Only local projects have names safe to disclose without checking
        // another organization's membership.
        let name = projects
            .iter()
            .find(|p| {
                p["originShared"].is_null()
                    && p["id"]
                        .as_str()
                        .is_some_and(|id| conflict == WorkspaceOwner::Local(id))
            })
            .and_then(|p| p["name"].as_str())
            .map(|name| format!("项目「{name}」"))
            .unwrap_or_else(|| "另一个项目".into());
        return Err(format!(
            "此目录与{name}的工作目录重叠，文件可能互相可见。请改用独立的工作目录。"
        ));
    }
    reserve()
}

pub(crate) fn load_local_project(project_id: &str) -> Result<Option<Value>, String> {
    validate_project_id(project_id)?;
    let _guard = access()
        .lock()
        .map_err(|_| "项目存储锁已损坏".to_string())?;
    Ok(read_from(&store_path())?
        .into_iter()
        .find(|project| project.get("id").and_then(Value::as_str) == Some(project_id)))
}

fn session_conversation<'a>(project: &'a Value, session: &str) -> Option<&'a Value> {
    project["conversations"]
        .as_array()?
        .iter()
        .find(|item| item["sessionId"] == session)
}

/// Resolve references against the current authorized catalog. An old version
/// remains available to the task history but cannot silently become a new rule.
fn resolve_execution_memory(project: &Value, selection: &Value, account: Option<&str>) -> Value {
    let mut decisions = Vec::new();
    let mut omitted = 0;
    let same_scope = project["id"].is_string()
        && selection["projectId"] == project["id"]
        && selection["account"].as_str() == account;
    for reference in selection["decisions"]
        .as_array()
        .into_iter()
        .flatten()
        .take(8)
    {
        let found = project["decisions"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|d| {
                same_scope
                    && reference["id"].is_string()
                    && d["id"] == reference["id"]
                    && d["status"] == "active"
                    && d["originShared"].is_null()
                    && d["content"].is_string()
                    && !reference["revision"].is_null()
                    && d[if account.is_some() {
                        "revision"
                    } else {
                        "updatedAt"
                    }] == reference["revision"]
            });
        if let Some(d) = found {
            decisions.push(json!({
                "id": d["id"], "revision": reference["revision"],
                "content": d["content"].as_str().unwrap_or_default().chars().take(1800).collect::<String>(),
                "rationale": d["rationale"].as_str().unwrap_or_default().chars().take(400).collect::<String>(),
                "sourceMessageId": d["sourceMessageId"], "sourceTaskId": d["sourceTaskId"],
            }));
        } else {
            omitted += 1;
        }
    }
    json!({ "confirmedDecisions": decisions, "changedOrUnavailable": omitted })
}

pub(crate) fn maps_team_project(project: &Value, account: &str, project_id: &str) -> bool {
    let origin = &project["originShared"];
    project["sharedProjects"][account] == project_id
        && project["deletedSharedProjects"][account] != project_id
        && (origin.is_null() || (origin["account"] == account && origin["projectId"] == project_id))
}

fn team_origin(binding: &crate::org::ProjectSessionBinding) -> Value {
    let mut origin = json!({"account":binding.account_id, "projectId":binding.project_id});
    if let Some(task_id) = &binding.task_id {
        origin["taskId"] = json!(task_id);
    }
    origin
}

/// A local project may have been shared to more than one account, or the
/// shortcut may have been replaced since the session began. Only instructions
/// from the active mapping belong in this request, never the local catalog.
fn team_local_instructions<'a>(
    project: &'a Value,
    account: &str,
    project_id: &str,
) -> Option<&'a str> {
    if !maps_team_project(project, account, project_id) {
        return None;
    }
    project["instructions"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

pub(crate) fn team_execution_context(
    session: &str,
    binding: &crate::org::ProjectSessionBinding,
    snapshot: &Value,
) -> Result<Option<(Value, String)>, String> {
    let mut context = with_session_project(session, |local| {
        resolve_team_context(local, session, binding, snapshot)
    })??;
    // Keep the quoted message in the untrusted evidence block. A reply is
    // neither the task instruction nor authorization to fetch its attachments.
    if let Some(source) = task_source(snapshot, binding.task_id.as_deref()) {
        let (memory, _) = context.get_or_insert_with(|| (serde_json::json!({}), String::new()));
        memory["taskSource"] = source;
    }
    Ok(context)
}

fn task_source(snapshot: &Value, task_id: Option<&str>) -> Option<Value> {
    let id = task_id?;
    let task = snapshot["tasks"]
        .as_array()?
        .iter()
        .find(|t| t["id"] == id)?;
    let text = task["sourceText"].as_str()?;
    let message = task["sourceMessageId"].as_str()?;
    Some(serde_json::json!({"sourceMessageId": message, "text": text}))
}

fn resolve_team_context(
    local: Option<&Value>,
    session: &str,
    binding: &crate::org::ProjectSessionBinding,
    snapshot: &Value,
) -> Result<Option<(Value, String)>, String> {
    // A team-only worker may have no local record. An invalidated binding must
    // stop the caller before it also resolves automatic project memories.
    if snapshot["id"] != binding.project_id
        || binding.project_id.is_empty()
        || binding.account_id.is_empty()
    {
        return Err("项目或账号身份已变化，请重新打开项目".into());
    }
    let Some(local) = local else { return Ok(None) };
    if !maps_team_project(local, &binding.account_id, &binding.project_id) {
        return Err("团队项目关联已变化，请重新打开项目".into());
    }
    let Some(row) = session_conversation(local, session) else {
        return Ok(None);
    };
    let origin = &row["originShared"];
    if origin["account"] != binding.account_id
        || origin["projectId"] != binding.project_id
        || origin["taskId"].as_str() != binding.task_id.as_deref()
    {
        return Err("项目会话归属已变化，请重新打开项目".into());
    }
    let memory =
        resolve_execution_memory(snapshot, &row["executionMemory"], Some(&binding.account_id));
    let instructions = team_local_instructions(local, &binding.account_id, &binding.project_id)
        .map(|text| format!("[本机项目指令]\n{text}\n"))
        .unwrap_or_default();
    Ok(Some((memory, instructions)))
}

pub(crate) fn session_prompt_context(session_id: &str) -> Result<Option<String>, String> {
    let joined = with_session_project(session_id, |project| {
        let Some(project) = project else {
            return Ok(None);
        };
        let conversation = session_conversation(project, session_id);
        if conversation.is_some_and(|c| !c["originShared"].is_null()) {
            return Err("团队会话缺少原账号绑定，请重新打开项目".to_owned());
        }
        let name = project["name"].as_str().unwrap_or("项目");
        let marker = echo_agent_runtime::session::helpers::host_prompt_context::LOCAL_PROJECT;
        let mut sections = project_prompt_sections(
            project,
            format!("{marker}\n你正在 EchoPilot 项目「{name}」中工作。"),
            false,
        );
        if let Some(selection) = conversation.and_then(|c| c.get("executionMemory")) {
            let evidence = resolve_execution_memory(project, selection, None);
            sections.push(format!(
                "项目决定仅作参考，不授权工具或共享。已失效的依据请重新确认。\n{evidence}"
            ));
        }
        Ok(Some(sections.join("\n\n")))
    })??;
    if joined.as_ref().is_some_and(|context| {
        context.len() > echo_agent_runtime::session::helpers::host_prompt_context::MAX_CONTEXT_BYTES
    }) {
        return Err("项目上下文过长，请合并过时指令与决定后重试".into());
    }
    Ok(joined)
}

fn project_prompt_sections(
    project: &Value,
    introduction: String,
    include_catalog: bool,
) -> Vec<String> {
    let mut context = vec![introduction];
    for (field, label) in [
        ("description", "项目目标与背景"),
        ("instructions", "项目指令"),
    ] {
        if let Some(text) = project
            .get(field)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|text| !text.is_empty())
        {
            context.push(format!("[{label}]\n{text}"));
        }
    }
    if let Some(decisions) = project
        .get("decisions")
        .and_then(Value::as_array)
        .filter(|_| include_catalog)
    {
        for decision in decisions
            .iter()
            .filter(|item| item.get("status").and_then(Value::as_str) == Some("active"))
        {
            if let Some(text) = decision.get("content").and_then(Value::as_str) {
                let rationale = decision
                    .get("rationale")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                context.push(format!("[用户已确认的项目决定]\n{text}\n{rationale}"));
            }
        }
    }
    for (field, label) in [
        ("experts", "项目偏好专家"),
        ("skills", "项目偏好技能"),
        ("connectors", "项目偏好连接器"),
    ] {
        let names = project
            .get(field)
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|item| {
                let name = item.get("name")?.as_str()?;
                let id = item.get("id").and_then(Value::as_str).unwrap_or(name);
                Some(format!("{name} (id: {id})"))
            })
            .collect::<Vec<_>>();
        if !names.is_empty() {
            context.push(format!("[{label}]\n{}", names.join("、")));
        }
    }
    context.push("需要使用专家、技能或连接器时，以本轮实际可用的能力和授权为准。".into());
    context
}

/// Scheduled work reads the durable project again, rather than freezing a
/// renderer snapshot. Shared account data is deliberately not read here.
pub(crate) fn automation_context(project_id: &str) -> Result<String, String> {
    let project =
        load_local_project(project_id)?.ok_or("定时工作关联的项目已删除，请重新选择项目后运行")?;
    let metadata = crate::meta::read_state();
    build_automation_context(&project, metadata.session_status_map())
}

pub(crate) fn weekly_report_context(
    project_id: &str,
    through: chrono::DateTime<chrono::Local>,
    report_sessions: &HashSet<&str>,
) -> Result<String, String> {
    let project = load_local_project(project_id)?.ok_or("周报关联的项目已删除，请重新选择项目")?;
    let metadata = crate::meta::read_state();
    build_weekly_report_context(
        &project,
        metadata.session_status_map(),
        through,
        report_sessions,
    )
}

fn personal_automation_project(project: &Value) -> Result<Value, String> {
    if !project["originShared"].is_null() {
        return Err("定时工作关联的项目已删除，请重新选择项目后运行".into());
    }
    let mut local = project.clone();
    // Old shared shadows can retain the other account's title.
    if ["sharedProjects", "deletedSharedProjects"]
        .iter()
        .any(|key| {
            project[*key]
                .as_object()
                .is_some_and(|links| !links.is_empty())
        })
    {
        local["name"] = Value::Null;
    }
    let mut local_ids = HashSet::new();
    for key in ["tasks", "assets", "conversations", "decisions", "activity"] {
        if let Some(items) = local.get_mut(key).and_then(Value::as_array_mut) {
            items.retain(|item| {
                let eligible = match key {
                    "tasks" => local_project_chat_task(item),
                    "assets" => local_project_chat_asset(item),
                    "activity" => item["resourceId"]
                        .as_str()
                        .is_none_or(|id| local_ids.contains(id)),
                    _ => true,
                };
                eligible
                    && matches!(
                        item.get("originShared"),
                        None | Some(Value::Null | Value::Bool(false))
                    )
                    && ["sessionId", "sourceSessionId"].iter().all(|id| {
                        item[*id]
                            .as_str()
                            .is_none_or(|id| matches!(crate::org::project_binding(id), Ok(None)))
                    })
            });
            for item in items {
                if let Some(id) = item["id"].as_str().or_else(|| item["sessionId"].as_str()) {
                    local_ids.insert(id.to_string());
                }
            }
        }
    }
    Ok(local)
}

fn build_weekly_report_context(
    project: &Value,
    lifecycles: &HashMap<String, crate::meta::SessionLifecycle>,
    through: chrono::DateTime<chrono::Local>,
    report_sessions: &HashSet<&str>,
) -> Result<String, String> {
    use chrono::Datelike;

    let local = personal_automation_project(project)?;
    let project = &local;
    let today = through.date_naive();
    let start = today - chrono::Duration::days(today.weekday().num_days_from_monday().into());
    let in_week = |time: &chrono::DateTime<chrono::FixedOffset>| {
        *time <= through && time.with_timezone(&chrono::Local).date_naive() >= start
    };
    let field = |value: &Value, key: &str| bounded_report_field(value, key);
    let timestamp = |item: &Value, key: &str| {
        item.get(key)
            .and_then(Value::as_str)
            .and_then(|time| chrono::DateTime::parse_from_rfc3339(time).ok())
    };
    let reports_from_project = project
        .get("conversations")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|item| item.get("projectWeeklyReport").and_then(Value::as_bool) == Some(true))
        .filter_map(|item| item.get("sessionId").and_then(Value::as_str))
        .collect::<HashSet<_>>();
    let mut sources = Vec::new();
    let mut included_sessions = HashSet::new();
    for kind in ["tasks", "conversations", "assets", "activity", "decisions"] {
        let Some(records) = project.get(kind).and_then(Value::as_array) else {
            continue;
        };
        for item in records {
            let session = item.get("sessionId").and_then(Value::as_str);
            let source_session =
                session.or_else(|| item.get("sourceSessionId").and_then(Value::as_str));
            if source_session
                .is_some_and(|id| report_sessions.contains(id) || reports_from_project.contains(id))
                || session.is_some_and(|id| included_sessions.contains(id))
            {
                continue;
            }
            let lifecycle = session.and_then(|id| lifecycles.get(id));
            let lifecycle_time = lifecycle
                .and_then(|entry| chrono::DateTime::parse_from_rfc3339(&entry.updated_at).ok());
            let session_state = lifecycle_time
                .filter(|time| *time <= through)
                .and(lifecycle);
            let accepted = timestamp(item, "acceptedAt");
            let updated = timestamp(item, "updatedAt");
            let timestamp = ["updatedAt", "acceptedAt", "createdAt"]
                .iter()
                .filter_map(|key| timestamp(item, key))
                .chain(lifecycle_time)
                .filter(in_week)
                .max();
            let Some(time) = timestamp else { continue };
            let edited_after_cutoff = updated.is_some_and(|time| time > through);
            if edited_after_cutoff
                || item.get("updatedAt").is_some_and(|value| !value.is_null()) && updated.is_none()
            {
                continue;
            }
            let detail = match kind {
                "tasks" => serde_json::json!({
                    "type":"任务", "title": field(item,"title"),
                    "description": (!edited_after_cutoff).then(|| field(item,"description")),
                    "status": (!edited_after_cutoff && !accepted.is_some_and(|time| time > through)
                        && !lifecycle_time.is_some_and(|time| time > through)).then(|| field(item,"status")),
                    "sessionState": session_state.map(|entry| entry.status.as_str()),
                    "acceptedThisWeek": accepted.as_ref().is_some_and(in_week)
                }),
                "conversations" => {
                    serde_json::json!({"type":"项目对话", "title":field(item,"title"), "sessionState":session_state.map(|entry| entry.status.as_str())})
                }
                "assets" if !edited_after_cutoff => {
                    serde_json::json!({"type":"登记的项目文件", "name":field(item,"name"), "purpose":field(item,"purpose")})
                }
                "activity" => {
                    serde_json::json!({"type":"项目动态", "kind":field(item,"kind"), "content":field(item,"content")})
                }
                "decisions"
                    if !edited_after_cutoff
                        && item.get("status").and_then(Value::as_str) == Some("active") =>
                {
                    serde_json::json!({"type":"已确认决定", "content":field(item,"content"), "rationale":field(item,"rationale")})
                }
                _ => continue,
            };
            if let Some(session) = session.filter(|_| matches!(kind, "tasks" | "conversations")) {
                included_sessions.insert(session);
            }
            let id = item
                .get("id")
                .and_then(Value::as_str)
                .or(session)
                .unwrap_or_default();
            sources.push((time, detail, id));
        }
    }
    sources.sort_by_key(|source| std::cmp::Reverse(source.0));
    let total = sources.len();
    let mut evidence = format!(
        "项目：{}\n周期：{start} 至 {}\n项目目标：{}\n资料范围：当前项目在本周期的本机登记记录。文件条目仅证明登记。状态缺失表示无法核验截止时点的状态。\n",
        field(project,"name"), through.format("%Y-%m-%d %H:%M %:z"), field(project,"description")
    );
    let mut included = 0;
    for (time, data, id) in sources.into_iter().take(160) {
        let line = format!(
            "[{}] {} {} {}\n",
            included + 1,
            time.to_rfc3339(),
            serde_json::to_string(&id).map_err(|error| error.to_string())?,
            data
        );
        if evidence.len() + line.len() > 72 * 1024 {
            break;
        }
        evidence.push_str(&line);
        included += 1;
    }
    evidence.push_str(&format!(
        "本周期匹配 {total} 条记录，提供最近 {included} 条。只引用实际提供的记录编号。"
    ));
    Ok(evidence)
}

fn bounded_report_field(value: &Value, key: &str) -> String {
    value
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .chars()
        .take(800)
        .collect()
}

fn build_automation_context(
    project: &Value,
    lifecycles: &std::collections::HashMap<String, crate::meta::SessionLifecycle>,
) -> Result<String, String> {
    let local = personal_automation_project(project)?;
    let project = &local;
    let name = project
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("项目");
    let mut context = project_prompt_sections(
        project,
        format!("你正在 EchoPilot 项目「{name}」中执行定时工作。"),
        true,
    );
    if let Some(tasks) = project.get("tasks").and_then(Value::as_array) {
        let mut work = Vec::new();
        for task in tasks.iter().take(300) {
            let session = task.get("sessionId").and_then(Value::as_str);
            let lifecycle = session.and_then(|id| lifecycles.get(id));
            let title = task.get("title").and_then(Value::as_str).unwrap_or("任务");
            let status = lifecycle.map(|s| s.status.as_str()).unwrap_or("unknown");
            let accepted = task.get("status").and_then(Value::as_str) == Some("completed");
            work.push(format!(
                "- {title}：会话状态 {status}；用户验收：{}；最近活动：{}；会话：{}",
                if accepted {
                    "已验收（继续执行后需重新核对）"
                } else {
                    "尚未验收"
                },
                lifecycle.map(|s| s.updated_at.as_str()).unwrap_or("未记录"),
                session.unwrap_or("尚未执行")
            ));
        }
        if !work.is_empty() {
            context.push(format!(
                "[项目工作状态（本机记录，completed 仅代表本轮结束）]\n{}",
                work.join("\n")
            ));
        }
    }
    if let Some(assets) = project.get("assets").and_then(Value::as_array) {
        let names = assets
            .iter()
            .take(100)
            .filter_map(|a| a.get("name").and_then(Value::as_str))
            .collect::<Vec<_>>();
        if !names.is_empty() {
            context.push(format!("[项目资料与成果目录]\n{}\n目录仅证明文件登记，不代表已经读取正文；无法读取时应明确说明。", names.join("\n")));
        }
    }
    let context = context.join("\n\n");
    if context.chars().count() > 128_000 {
        return Err("项目上下文过长，请合并过时指令与决定后再运行定时工作".into());
    }
    Ok(context)
}

#[tauri::command]
pub fn projects_save(
    mut projects: Vec<Value>,
    detached_session_id: Option<String>,
    removed_project_ids: Option<Vec<String>>,
    expected_revision: Option<String>,
) -> Result<String, String> {
    let _guard = access()
        .lock()
        .map_err(|_| "项目存储锁已损坏".to_string())?;
    validate(&projects)?;
    let path = store_path();
    let previous = read_catalog_file(&path)?;
    // Check under the same lock as the replacement and before journalling
    // any deletions. A missing file is distinct from a saved empty catalogue.
    if catalog_revision(previous.as_deref())? != expected_revision.as_deref().unwrap_or("missing") {
        return Err(
            "PROJECT_CATALOG_CHANGED:项目目录已在其他位置修改，请重试以合并最新内容。".into(),
        );
    }
    let previous = previous.unwrap_or_default();
    let removals = removed_project_ids.unwrap_or_default();
    if removals.len() > MAX_PROJECTS {
        return Err("待删除项目数量超过上限".into());
    }
    for id in removals.iter().map(String::as_str) {
        validate_project_id(id)?;
        if projects.iter().any(|row| row["id"].as_str() == Some(id)) {
            return Err("删除项目请求仍包含该项目".into());
        }
    }
    merge_unseen_assistant_conversations(&previous, &mut projects, detached_session_id.as_deref());
    // A team shortcut can be created while an older renderer snapshot is
    // already queued. Only an explicit removal can drop an unseen shortcut.
    for project in &previous {
        if project["assistantLinkPendingSync"] == true
            && !project["originShared"].is_null()
            && !removals.iter().any(|id| project["id"] == *id)
            && !projects
                .iter()
                .any(|incoming| incoming["id"] == project["id"])
        {
            projects.push(project.clone());
        }
    }
    // Reject new overlaps before writing removal markers. Existing catalogues
    // remain editable so that conflicting roots can be moved independently.
    let metadata = crate::meta::read_state();
    let teams = crate::org::bound_project_sessions(&metadata)?;
    // Removing a mirror only changes how we identify its existing remote
    // sessions. It must not be treated as a new directory assignment.
    let before = workspace_bindings(&previous, &metadata, &[]);
    let after = workspace_bindings(&projects, &metadata, &[]);
    check_directories(
        &workspace_bindings(&projects, &metadata, &teams),
        after.difference(&before).copied(),
    )?;
    for id in removals.iter().map(String::as_str) {
        if previous.iter().any(|row| row["id"].as_str() == Some(id)) {
            crate::paths::write_private_file(&project_removals_dir().join(id), b"")?;
        }
    }
    let next = project_memberships(&projects);
    let retired: HashSet<String> = project_memberships(&previous)
        .into_iter()
        .filter(|(session, owner)| next.get(session).copied() != Some(*owner))
        .map(|(session, _)| session.to_owned())
        .collect();
    // The catalogue is authoritative once linked. Retire the provisional
    // binding before publishing a move or unlink so it cannot reappear on retry.
    crate::meta::clear_project_reservations(&retired)?;
    // A legacy cache may still contain retired model IDs. The returned
    // revision must match the next read, including after this migration.
    clear_removed_project_models(&mut projects);
    write_to(&path, &projects)?;
    // For a reservation-only row, this is the sole durable link. Preserve
    // it if saving the catalogue fails.
    if let Some(detached) = detached_session_id.filter(|id| !retired.contains(id)) {
        crate::meta::clear_project_reservations(&HashSet::from([detached]))?;
    }
    finish_project_removals(&crate::paths::echo_agent_home_dir(), &projects);
    catalog_revision(Some(&projects))
}

// A renderer reading between reservation and registration can have already
// turned the temporary conversation into a task. Correct both copies.
fn is_unlisted_row(row: &Value, created: &str) -> bool {
    row["title"] == "未命名会话" && row["createdAt"] == created
}

fn replace_unlisted_row(project: &mut Value, registered: &Value) {
    let created = project["createdAt"].as_str().unwrap_or_default().to_owned();
    for field in ["conversations", "tasks"] {
        let Some(rows) = project.get_mut(field).and_then(Value::as_array_mut) else {
            continue;
        };
        for row in rows {
            if row["sessionId"] == registered["sessionId"]
                && is_unlisted_row(row, &created)
                && (row["originShared"].is_null()
                    || row["originShared"] == registered["originShared"])
                && (field == "conversations" || row["source"] == "conversation")
            {
                row["title"] = registered["title"].clone();
                row["createdAt"] = registered["createdAt"].clone();
                if !registered["originShared"].is_null() {
                    row["originShared"] = registered["originShared"].clone();
                }
                if field == "conversations" {
                    row["assistantLinkPendingSync"] = Value::Bool(true);
                }
            }
        }
    }
}

/// Keep a newly linked task while the renderer is saving a snapshot taken
/// before that link. A snapshot containing the row acknowledges the update.
fn merge_unseen_assistant_conversations(
    previous: &[Value],
    projects: &mut [Value],
    detached: Option<&str>,
) {
    let memberships = project_memberships(projects);
    let mut unseen = HashMap::<&str, Vec<Value>>::new();
    let mut listed = HashMap::<&str, Vec<&Value>>::new();
    for project in previous {
        let (Some(owner), Some(rows)) =
            (project["id"].as_str(), project["conversations"].as_array())
        else {
            continue;
        };
        for row in rows {
            let Some(session) = row["sessionId"].as_str() else {
                continue;
            };
            if row["assistantLinkPendingSync"] != true || Some(session) == detached {
                continue;
            }
            if memberships.contains_key(session) {
                listed.entry(owner).or_default().push(row);
            } else {
                unseen.entry(owner).or_default().push(row.clone());
            }
        }
    }
    for project in projects {
        if let Some(object) = project.as_object_mut() {
            object.remove("assistantLinkPendingSync");
        }
        let incoming = project["id"]
            .as_str()
            .and_then(|id| unseen.remove(id))
            .unwrap_or_default();
        if let Some(rows) = project
            .get_mut("conversations")
            .and_then(Value::as_array_mut)
        {
            for row in rows.iter_mut() {
                if let Some(object) = row.as_object_mut() {
                    object.remove("assistantLinkPendingSync");
                }
            }
            rows.splice(0..0, incoming);
        } else if !incoming.is_empty() {
            project["conversations"] = Value::Array(incoming);
        }
        if let Some(rows) = project["id"].as_str().and_then(|id| listed.remove(id)) {
            for row in rows {
                replace_unlisted_row(project, row);
            }
        }
    }
}

/// Grant only selected, catalogued project files. Sharing uses import-size
/// limits; task attachments retain their smaller per-turn limits.
/// This deliberately never authorizes the private project directory as a workspace.
#[tauri::command]
pub fn project_assets_use(
    access: State<'_, crate::shell_fs::FilesystemAccess>,
    project_id: String,
    paths: Vec<String>,
    purpose: Option<String>,
    expected_revisions: Option<HashMap<String, String>>,
) -> Result<Vec<String>, String> {
    if purpose.as_deref().is_some_and(|p| p != "share") {
        return Err("项目资料用途无效".into());
    }
    if paths.len() > 20 {
        return Err("每次任务最多选择20个项目资料文件".into());
    }
    let _guard = self::access().lock().map_err(|_| "项目存储锁已损坏")?;
    let projects = read_from(&store_path())?;
    let project = projects
        .iter()
        .find(|p| p.get("id").and_then(Value::as_str) == Some(project_id.as_str()))
        .ok_or("项目尚未保存或已删除，请重试")?;
    let assets = project
        .get("assets")
        .and_then(Value::as_array)
        .ok_or("项目资料目录不可读")?;
    let root = asset_root_at(&crate::paths::echo_agent_home_dir(), &project_id)?;
    let validated = if purpose.as_deref() == Some("share") {
        validate_selected_assets_with_limits(
            &root,
            assets,
            &paths,
            MAX_ASSET_FILE_BYTES,
            MAX_ASSET_BATCH_BYTES,
        )?
    } else {
        validate_selected_assets(&root, assets, &paths)?
    };
    if let Some(revisions) = expected_revisions {
        for (path, expected) in revisions {
            if !paths.contains(&path) {
                return Err("项目资料与版本不匹配，请重新选择".into());
            }
            check_file_revision(Path::new(&path), &expected)?;
        }
    }
    validated
        .into_iter()
        .map(|path| {
            access
                .authorize_file(&path)
                .map(|p| p.to_string_lossy().into_owned())
        })
        .collect()
}

// Called only for files already validated against the project's private catalogue.
fn check_file_revision(path: &Path, expected: &str) -> Result<(), String> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    options.custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC);
    #[cfg(windows)]
    options.custom_flags(0x0020_0000);
    let file = options
        .open(path)
        .map_err(|e| format!("无法核对项目资料版本：{e}"))?;
    let mut digest = Sha256::new();
    std::io::copy(&mut file.take(MAX_ASSET_FILE_BYTES + 1), &mut digest)
        .map_err(|e| format!("无法读取项目资料：{e}"))?;
    if format!("{:x}", digest.finalize()) != expected {
        return Err("项目资料内容已变化，请重新导入并确认本次使用的版本".into());
    }
    Ok(())
}

fn validate_selected_assets(
    root: &Path,
    assets: &[Value],
    paths: &[String],
) -> Result<Vec<PathBuf>, String> {
    validate_selected_assets_with_limits(root, assets, paths, 20 * 1024 * 1024, 64 * 1024 * 1024)
}

fn validate_selected_assets_with_limits(
    root: &Path,
    assets: &[Value],
    paths: &[String],
    file_limit: u64,
    batch_limit: u64,
) -> Result<Vec<PathBuf>, String> {
    if paths.len() > 20 {
        return Err("每次任务最多选择20个项目资料文件".into());
    }
    let mut total = 0u64;
    let mut validated = Vec::new();
    for path in paths {
        if !assets.iter().any(|a| {
            a.get("kind").and_then(Value::as_str) == Some("file")
                && a.get("path").and_then(Value::as_str) == Some(path.as_str())
        }) {
            return Err("所选项目资料已更改或不存在，请重新选择".into());
        }
        let requested = PathBuf::from(&path);
        let metadata = std::fs::symlink_metadata(&requested)
            .map_err(|e| format!("项目资料不可用：{path}：{e}"))?;
        let canonical = requested.canonicalize().map_err(|e| e.to_string())?;
        if metadata.file_type().is_symlink() || !metadata.is_file() || !canonical.starts_with(root)
        {
            return Err("项目资料必须是私有资产目录内的普通文件，不能是符号链接".into());
        }
        if metadata.len() > file_limit {
            return Err(format!(
                "项目资料超过{}MB上限：{path}",
                file_limit / 1024 / 1024
            ));
        }
        if validated.contains(&canonical) {
            continue;
        }
        total += metadata.len();
        if total > batch_limit {
            return Err(format!(
                "本次项目资料总大小不能超过{}MB",
                batch_limit / 1024 / 1024
            ));
        }
        if !validated.contains(&canonical) {
            validated.push(canonical);
        }
    }
    Ok(validated)
}

/// Copy files explicitly selected by the user into this project's private
/// asset directory. Sources are never moved or modified.
pub(crate) fn import_shared_input(
    project_id: &str,
    name: &str,
    bytes: &[u8],
) -> Result<ProjectAssetImport, String> {
    if name.is_empty()
        || name.contains(['/', '\\', ':'])
        || name == "."
        || name == ".."
        || name.chars().any(char::is_control)
    {
        return Err("团队资料名称无效".into());
    }
    let root = asset_root(project_id)?;
    let temporary = tempfile::tempdir().map_err(|e| e.to_string())?;
    let source = temporary.path().join(name);
    std::fs::write(&source, bytes).map_err(|e| e.to_string())?;
    import_one(&root, &source, 64 * 1024 * 1024).map(|(asset, _)| asset)
}

#[tauri::command]
pub fn project_assets_import(
    access: State<'_, crate::shell_fs::FilesystemAccess>,
    project_id: String,
    sources: Vec<String>,
) -> Result<Vec<ProjectAssetImport>, String> {
    if sources.is_empty() {
        return Ok(Vec::new());
    }
    if sources.len() > 100 {
        return Err("单次最多导入 100 个文件".into());
    }
    let root = asset_root(&project_id)?;
    let sources = sources
        .into_iter()
        .map(|source| access.require_authorized_file(std::path::Path::new(&source)))
        .collect::<Result<Vec<_>, _>>()?;
    import_files(&root, &sources)
}

#[tauri::command]
pub fn project_asset_remove(project_id: String, path: String) -> Result<(), String> {
    let root = asset_root(&project_id)?;
    if path.chars().count() > 32_768 || path.chars().any(|ch| ch == '\0') {
        return Err("项目资产路径过长或包含空字符".into());
    }
    let claimed = PathBuf::from(path);
    if !claimed.is_absolute() {
        return Err("项目资产路径必须是绝对路径".into());
    }
    let name = claimed
        .file_name()
        .ok_or_else(|| "项目资产路径缺少文件名".to_string())?;
    let parent = claimed
        .parent()
        .ok_or_else(|| "项目资产路径缺少父目录".to_string())?
        .canonicalize()
        .map_err(|error| format!("解析资产父目录失败：{error}"))?;
    if parent != root && !parent.starts_with(&root) {
        return Err("拒绝删除项目资产目录之外的路径".into());
    }
    let target = parent.join(name);
    let metadata =
        std::fs::symlink_metadata(&target).map_err(|error| format!("读取资产失败：{error}"))?;
    if metadata.file_type().is_symlink() {
        Err("拒绝删除符号链接资产".into())
    } else if metadata.is_file() {
        std::fs::remove_file(&target).map_err(|error| format!("删除文件失败：{error}"))
    } else if metadata.is_dir() {
        std::fs::remove_dir(&target).map_err(|error| format!("删除文件夹失败（必须为空）：{error}"))
    } else {
        Err("不支持删除该类型资产".into())
    }
}

fn project_removals_dir() -> PathBuf {
    crate::paths::echo_agent_home_dir().join("project-removals")
}

fn finish_project_removals(data_home: &Path, projects: &[Value]) {
    let Ok(entries) = std::fs::read_dir(data_home.join("project-removals")) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(id) = name.to_str().filter(|id| validate_project_id(id).is_ok()) else {
            continue;
        };
        if !entry.file_type().is_ok_and(|kind| kind.is_file())
            || projects.iter().any(|row| row["id"].as_str() == Some(id))
        {
            continue;
        }
        if let Err(error) = remove_project_directory(data_home, id)
            .and_then(|()| std::fs::remove_file(entry.path()).map_err(|error| error.to_string()))
        {
            tracing::warn!(%error, project_id = id, "project cleanup remains pending");
        }
    }
}

/// Only called while holding the catalogue lock, after the project is absent
/// from the durable catalogue. A crash or a locked file leaves the marker for retry.
fn remove_project_directory(data_home: &Path, project_id: &str) -> Result<(), String> {
    let projects_root_path = data_home.join("projects");
    if !projects_root_path.exists() {
        return Ok(());
    }
    let projects_metadata = std::fs::symlink_metadata(&projects_root_path)
        .map_err(|error| format!("读取项目目录失败：{error}"))?;
    if projects_metadata.file_type().is_symlink() || !projects_metadata.is_dir() {
        return Err("拒绝从符号链接或非目录的项目根路径删除数据".into());
    }
    let canonical_home = data_home
        .canonicalize()
        .map_err(|error| format!("解析 EchoPilot 数据目录失败：{error}"))?;
    let projects_root = projects_root_path
        .canonicalize()
        .map_err(|error| format!("解析项目目录失败：{error}"))?;
    if projects_root == canonical_home || !projects_root.starts_with(&canonical_home) {
        return Err("拒绝从 EchoPilot 数据目录之外删除项目".into());
    }
    let project_root = projects_root.join(project_id);
    if !project_root.exists() {
        return Ok(());
    }
    let metadata = std::fs::symlink_metadata(&project_root)
        .map_err(|error| format!("读取待删除项目目录失败：{error}"))?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err("拒绝删除符号链接或非目录的项目路径".into());
    }
    let canonical_project = project_root
        .canonicalize()
        .map_err(|error| format!("解析待删除项目目录失败：{error}"))?;
    if canonical_project == projects_root || !canonical_project.starts_with(&projects_root) {
        return Err("拒绝删除项目数据目录之外的路径".into());
    }
    std::fs::remove_dir_all(&canonical_project)
        .map_err(|error| format!("删除项目资产副本失败：{error}"))
}

/// Called only after the caller has checked the current team execution role.
pub(crate) fn assistant_project_shortcut(
    binding: &crate::org::ProjectSessionBinding,
    name: &str,
) -> Result<Value, String> {
    let account = binding.account_id.as_str();
    let shared = binding.project_id.as_str();
    if account.is_empty() || shared.is_empty() || binding.task_id.is_some() {
        return Err("团队项目身份无效".into());
    }
    let _guard = access().lock().map_err(|_| "项目存储锁已损坏")?;
    let path = store_path();
    let mut projects = read_from(&path)?;
    let mut matches = projects
        .iter()
        .filter(|row| maps_team_project(row, account, shared));
    if let Some(project) = matches.next() {
        if matches.next().is_some() {
            return Err("团队项目关联了多个本地项目，请先核对项目归属".into());
        }
        return Ok(project.clone());
    }
    if projects
        .iter()
        .any(|row| row["deletedSharedProjects"][account] == shared)
    {
        return Err("团队项目已移除，请刷新项目列表".into());
    }
    let project = json!({
        "id": format!("proj_{}", uuid::Uuid::now_v7()),
        "name": name, "createdAt": chrono::Utc::now().to_rfc3339(),
        "sharedProjects": {(account): shared}, "originShared": team_origin(binding),
        "conversations": [], "assistantLinkPendingSync": true
    });
    projects.insert(0, project.clone());
    write_to(&path, &projects)?;
    Ok(project)
}

/// The session's project reservation is durable before its first prompt. A
/// retry must never move a session or change which account owns its history.
pub(crate) fn register_assistant_conversation(
    local_id: &str,
    session_id: &str,
    text: &str,
    team: Option<&crate::org::ProjectSessionBinding>,
) -> Result<(), String> {
    let _guard = access().lock().map_err(|_| "项目存储锁已损坏")?;
    let path = store_path();
    let mut projects = read_from(&path)?;
    let metadata = crate::meta::read_state();
    if metadata
        .session_projects
        .get(session_id)
        .map(String::as_str)
        != Some(local_id)
        || project_memberships(&projects)
            .get(session_id)
            .is_some_and(|owner| *owner != Some(local_id))
        || crate::org::project_binding(session_id)?.as_ref() != team
    {
        return Err("任务所属项目或组织账号已变化".into());
    }
    let project = projects
        .iter_mut()
        .find(|p| p["id"] == local_id)
        .ok_or("目标项目不存在")?;
    let origin = match team {
        Some(binding)
            if binding.task_id.is_none()
                && maps_team_project(project, &binding.account_id, &binding.project_id) =>
        {
            team_origin(binding)
        }
        None if project["originShared"].is_null() => Value::Null,
        _ => return Err("团队项目关联已变化，请重新选择项目".into()),
    };
    let mut row = json!({
        "sessionId": session_id, "createdAt": chrono::Utc::now().to_rfc3339(),
        "title": crate::session_title::fallback_title_from_user_text(text).unwrap_or_else(|| "新会话".into()),
        "assistantLinkPendingSync": true
    });
    if !origin.is_null() {
        row["originShared"] = origin;
    }
    if let Some(existing) = session_conversation(project, session_id) {
        let placeholder =
            is_unlisted_row(existing, project["createdAt"].as_str().unwrap_or_default());
        if existing["originShared"] != row["originShared"]
            && !(placeholder && existing["originShared"].is_null())
        {
            return Err("已有会话的组织归属不一致".into());
        }
        if !placeholder {
            return Ok(());
        }
        replace_unlisted_row(project, &row);
    } else {
        if project["conversations"].is_null() {
            project["conversations"] = json!([]);
        }
        project["conversations"]
            .as_array_mut()
            .ok_or("项目会话记录无效")?
            .insert(0, row);
    }
    write_to(&path, &projects)
}

/// Atomically link an independent task without replacing the renderer's whole
/// project catalogue or touching the task's bound filesystem workspace.
pub(crate) fn attach_independent_session(
    project_id: &str,
    task: &crate::sessions::SessionSummary,
) -> Result<(), String> {
    validate_project_id(project_id)?;
    let _guard = access().lock().map_err(|_| "项目存储锁已损坏")?;
    let path = store_path();
    let mut projects = read_from(&path)?;
    let metadata = crate::meta::read_state();
    let memberships = project_memberships(&projects);
    if project_id_for_session(
        &projects,
        &memberships,
        &metadata.session_projects,
        &task.session_id,
    )?
    .is_some()
        || task.hidden
        || task.archived == Some(true)
    {
        return Err("只能移入独立且未归档的任务".into());
    }
    let cwd = metadata
        .session_workspaces
        .get(&task.session_id)
        .unwrap_or(&task.cwd);
    let teams = crate::org::bound_project_sessions(&metadata)?;
    check_directories(
        &workspace_bindings(&projects, &metadata, &teams),
        [(WorkspaceOwner::Local(project_id), Path::new(cwd))],
    )?;
    let project = projects
        .iter_mut()
        .find(|row| row["id"].as_str() == Some(project_id))
        .ok_or("目标项目不存在")?;
    let object = project.as_object_mut().ok_or("目标项目记录无效")?;
    let conversations = object
        .entry("conversations")
        .or_insert_with(|| serde_json::json!([]))
        .as_array_mut()
        .ok_or("项目会话记录无效")?;
    conversations.insert(
        0,
        serde_json::json!({"sessionId":task.session_id,"title":task.title,
        "createdAt":chrono::Utc::now().to_rfc3339(),"modelId":task.current_model_id,
        "archived":false,"pendingProjectContext":true,"assistantLinkPendingSync":true}),
    );
    validate(&projects)?;
    write_to(&path, &projects)
}

#[cfg(test)]
mod tests {
    use super::{
        asset_root_at, available_destination, import_files, project_prompt_sections, read_from,
        validate, validate_selected_assets, write_to, MAX_BYTES,
    };
    use serde_json::json;

    fn save_current(
        projects: Vec<serde_json::Value>,
        detached: Option<String>,
        removed: Option<Vec<String>>,
    ) -> Result<String, String> {
        let revision = super::projects_load_if_present()?.revision;
        super::projects_save(projects, detached, removed, Some(revision))
    }

    #[test]
    fn missing_project_catalog_is_distinct_from_a_saved_empty_catalog() {
        let home = tempfile::tempdir().unwrap();
        let path = home.path().join("echoagent-projects.json");

        assert_eq!(super::read_catalog_file(&path).unwrap(), None);
        write_to(&path, &[]).unwrap();
        assert_eq!(super::read_catalog_file(&path).unwrap(), Some(Vec::new()));
        assert!(read_from(&path).unwrap().is_empty());
    }

    #[test]
    fn workspace_preflight_checks_independent_roots_without_creating_a_task() {
        let home = tempfile::tempdir().unwrap();
        let base = home.path().canonicalize().unwrap();
        let candidate = super::independent_task_candidate(&base).unwrap();
        assert!(crate::session_workspace::is_task_directory(
            &base, &candidate
        ));
        assert!(!base.join("Tasks").exists());
        let bindings = std::collections::HashSet::from([(
            super::WorkspaceOwner::Local("legacy"),
            base.as_path(),
        )]);
        assert!(super::check_directories(
            &bindings,
            [(super::WorkspaceOwner::Local("new"), &*candidate)]
        )
        .is_err());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&base, base.join("Tasks")).unwrap();
            assert!(super::independent_task_candidate(&base).is_err());
        }
    }

    #[test]
    fn workspace_binding_rejects_new_overlaps_and_keeps_old_projects_editable() {
        if std::env::var("ECHO_PROJECT_WORKSPACE_TEST").as_deref() != Ok("1") {
            let home = tempfile::tempdir().unwrap();
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["projects::tests::workspace_binding_rejects_new_overlaps_and_keeps_old_projects_editable", "--exact", "--nocapture"])
                .env("ECHO_PROJECT_WORKSPACE_TEST", "1")
                .env("ECHO_AGENT_HOME", home.path())
                .output().unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
            return;
        }
        let home = crate::paths::echo_agent_home_dir();
        let root = home.join("work");
        let nested = root.join("reports");
        let sibling = home.join("work-2");
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::create_dir(&sibling).unwrap();
        let first = json!({"id":"a","name":"甲","cwd":root});
        let mut second = json!({"id":"b","name":"乙","cwd":root});
        let save = |b: &serde_json::Value| save_current(vec![first.clone(), b.clone()], None, None);
        assert!(save(&second).unwrap_err().contains("独立"));
        assert!(read_from(&super::store_path()).unwrap().is_empty());
        second["cwd"] = json!(nested);
        assert!(save(&second).is_err());
        #[cfg(unix)]
        {
            let alias = home.join("alias");
            std::os::unix::fs::symlink(&root, &alias).unwrap();
            second["cwd"] = json!(alias);
            assert!(save(&second).is_err());
        }
        write_to(&super::store_path(), &[first.clone(), second.clone()]).unwrap();
        let version = super::projects_load_if_present().unwrap().revision;
        second["name"] = json!("改名");
        second["defaultModelId"] = json!("echoagent-ojlab/Echo Reed");
        let saved = save(&second).unwrap();
        assert_eq!(super::projects_load_if_present().unwrap().revision, saved);
        let legacy = super::projects_save(vec![], None, Some(vec!["b".into()]), None);
        assert!(legacy.unwrap_err().starts_with("PROJECT_CATALOG_CHANGED:"));
        let stale = super::projects_save(vec![], None, Some(vec!["b".into()]), Some(version));
        assert!(stale.unwrap_err().starts_with("PROJECT_CATALOG_CHANGED:"));
        assert_eq!(read_from(&super::store_path()).unwrap()[1]["name"], "改名");
        assert!(!super::project_removals_dir().join("b").exists());
        assert!(super::check_task_workspace("a", &root).is_err());
        assert!(super::check_task_workspace("b", &nested).is_err());
        assert!(super::check_task_workspace("b", &sibling).is_ok());
        second["cwd"] = json!(sibling);
        save(&second).unwrap();
        assert!(super::check_task_workspace("a", &nested).is_ok());
        assert!(super::check_task_workspace("b", &root)
            .unwrap_err()
            .contains("甲"));
        let group = crate::org::ProjectSessionBinding {
            account_id: "account".into(),
            project_id: "other".into(),
            task_id: None,
        };
        assert!(super::with_team_workspace(&group, &root, || panic!("不能写入冲突绑定")).is_err());
        super::check_team_workspace(&group, &home.join("independent")).unwrap();
        assert!(super::check_task_workspace("", &root).is_err());
        assert!(super::check_task_workspace("missing", &sibling).is_err());
    }

    #[test]
    fn workspace_checks_include_overrides_and_pending_project_sessions() {
        let home = tempfile::tempdir().unwrap();
        let projects = [
            json!({"id":"a","tasks":[{"sessionId":"previous"}]}),
            json!({"id":"b"}),
        ];
        let mut metadata = crate::meta::EchoAgentState::default();
        metadata
            .session_projects
            .insert("pending".into(), "a".into());
        for session in ["previous", "pending"] {
            let dir = home.path().join(session);
            std::fs::create_dir(&dir).unwrap();
            metadata
                .session_workspaces
                .insert(session.into(), dir.to_string_lossy().into_owned());
            let bindings = super::workspace_bindings(&projects, &metadata, &[]);
            let check = |owner: &str, path: &std::path::Path| {
                super::check_directories(&bindings, [(super::WorkspaceOwner::Local(owner), path)])
            };
            assert!(check("b", &dir).is_err());
            assert!(check("a", &dir).is_ok());
            assert!(check("b", home.path()).is_err());
        }
    }

    #[test]
    fn workspace_checks_separate_remote_only_teams_and_local_projects() {
        let home = tempfile::tempdir().unwrap();
        let workspace = home.path();
        let binding = crate::org::ProjectSessionBinding {
            account_id: "account".into(),
            project_id: "remote".into(),
            task_id: Some("task".into()),
        };
        let teams = [(binding.clone(), workspace)];
        let metadata = crate::meta::EchoAgentState::default();
        let local = [json!({"id":"local"})];
        let dirs = super::workspace_bindings(&local, &metadata, &teams);
        let check = |account: &str, remote: &str| {
            let other = crate::org::ProjectSessionBinding {
                account_id: account.into(),
                project_id: remote.into(),
                task_id: None,
            };
            super::check_directories(
                &dirs,
                [(super::WorkspaceOwner::team(&local, &other), workspace)],
            )
        };
        assert!(check("account", "remote").is_ok());
        assert!(check("other", "remote").is_err());
        assert!(check("account", "other").is_err());
        let owner = super::WorkspaceOwner::Local("local");
        assert!(super::check_directories(&dirs, [(owner, workspace)]).is_err());
        let mapped = [json!({"id":"local","sharedProjects":{"account":"remote"}})];
        let dirs = super::workspace_bindings(&mapped, &metadata, &teams);
        assert!(super::check_directories(&dirs, [(owner, workspace)]).is_ok());
    }

    #[test]
    fn assistant_project_conversations_keep_their_reservation_and_account() {
        let home = tempfile::tempdir().unwrap();
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "projects::tests::isolated_assistant_project_conversations",
                "--exact",
                "--nocapture",
            ])
            .env("ECHO_ASSISTANT_PROJECT_TEST", "1")
            .env("ECHO_AGENT_HOME", home.path())
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[test]
    fn isolated_assistant_project_conversations() {
        if std::env::var("ECHO_ASSISTANT_PROJECT_TEST").as_deref() != Ok("1") {
            return;
        }
        use super::{
            assistant_project_shortcut as shortcut, register_assistant_conversation as register,
        };
        let binding = crate::org::ProjectSessionBinding {
            account_id: "account".into(),
            project_id: "team".into(),
            task_id: None,
        };
        let home = crate::paths::echo_agent_home_dir();
        let original =
            json!({"id":"local", "name":"本机项目", "sharedProjects":{"account":"team"}});
        save_current(vec![original.clone()], None, None).unwrap();
        assert_eq!(shortcut(&binding, "团队").unwrap(), original);

        let other = crate::org::ProjectSessionBinding {
            account_id: "other".into(),
            ..binding.clone()
        };
        let mirror = shortcut(&other, "另一账号").unwrap();
        let id = mirror["id"].as_str().unwrap();
        assert_ne!(id, "local");
        assert_eq!(
            mirror["originShared"],
            json!({"account":"other", "projectId":"team"})
        );
        assert_eq!(shortcut(&other, "另一账号").unwrap(), mirror);
        save_current(vec![original.clone()], None, None).unwrap();
        let session = uuid::Uuid::now_v7().to_string();
        crate::meta::bind_session_scope(&session, &home, Some(id)).unwrap();
        assert!(register(id, &session, "任务", None).is_err());
        assert!(register(id, &session, "任务", Some(&other)).is_err());
        crate::org::save_project_binding(&session, &other).unwrap();
        assert!(register("local", &session, "任务", Some(&other)).is_err());
        assert!(register(id, &session, "任务", Some(&binding)).is_err());
        register(id, &session, "检查库存\n只读", Some(&other)).unwrap();
        register(id, &session, "不要改名", Some(&other)).unwrap();
        let mut stale = mirror.clone();
        stale["conversations"] = json!([]);
        save_current(vec![original.clone(), stale], None, None).unwrap();
        let saved = super::load_local_project(id).unwrap().unwrap();
        let conversations = saved["conversations"].as_array().unwrap();
        assert_eq!(conversations.len(), 1);
        assert_eq!(conversations[0]["title"], "检查库存");
        assert_eq!(conversations[0]["originShared"], mirror["originShared"]);
        assert!(conversations[0]["createdAt"].is_string());
        // A renderer may already have normalized the reservation placeholder.
        let mut stale = mirror.clone();
        let placeholder = json!({"sessionId":session,"createdAt":mirror["createdAt"],"title":"未命名会话","source":"conversation"});
        stale["conversations"] = json!([placeholder]);
        stale["tasks"] = json!([placeholder]);
        save_current(vec![original.clone(), stale], None, None).unwrap();
        let repaired = super::load_local_project(id).unwrap().unwrap();
        for key in ["conversations", "tasks"] {
            assert_eq!(repaired[key][0]["title"], "检查库存");
            assert_eq!(repaired[key][0]["originShared"], mirror["originShared"]);
        }

        let personal = uuid::Uuid::now_v7().to_string();
        crate::meta::bind_session_scope(&personal, &home, Some("local")).unwrap();
        register("local", &personal, "个人任务", None).unwrap();
        let local = super::load_local_project("local").unwrap().unwrap();
        assert!(local["conversations"][0]["originShared"].is_null());
        assert_eq!(local["conversations"][0]["title"], "个人任务");
        save_current(vec![local], None, Some(vec![id.into()])).unwrap();
        assert!(super::load_local_project(id).unwrap().is_none());
        let removed =
            json!({"id":"removed", "name":"失效关联", "deletedSharedProjects":{"other":"team"}});
        save_current(vec![removed], None, None).unwrap();
        assert!(shortcut(&other, "团队").is_err());
    }

    #[test]
    fn a_stale_project_snapshot_preserves_an_unseen_assistant_link() {
        let previous = [json!({"id":"p", "name":"Project", "conversations":[
            {"sessionId":"new-task", "assistantLinkPendingSync":true}
        ]})];
        let stale = json!({"id":"p", "name":"Edited project", "conversations":[]});
        let mut editor = [stale.clone()];
        super::merge_unseen_assistant_conversations(&previous, &mut editor, None);
        assert_eq!(editor[0]["name"], "Edited project");
        assert_eq!(editor[0]["conversations"][0]["sessionId"], "new-task");
        super::merge_unseen_assistant_conversations(&previous, &mut editor, None);
        assert!(editor[0]["conversations"][0]["assistantLinkPendingSync"].is_null());
        let mut detached = [stale];
        super::merge_unseen_assistant_conversations(&previous, &mut detached, Some("new-task"));
        assert_eq!(detached[0]["conversations"], json!([]));
    }

    #[test]
    fn project_directory_cleanup_waits_for_the_durable_removal() {
        let home = tempfile::tempdir().unwrap();
        let marker = home.path().join("project-removals").join("project-1");
        let directory = super::project_root_at(home.path(), "project-1").unwrap();
        let conversation = directory.join("conversation.sqlite");
        std::fs::write(&conversation, b"discussion data").unwrap();
        crate::paths::write_private_file(&marker, b"").unwrap();

        super::finish_project_removals(home.path(), &[json!({ "id": "project-1" })]);
        assert!(conversation.is_file());
        assert!(marker.is_file());

        super::finish_project_removals(home.path(), &[]);
        assert!(!directory.exists());
        assert!(!marker.exists());
    }

    #[test]
    fn personal_project_chat_cannot_use_mirrored_organization_documents() {
        let eligible = super::local_project_chat_asset;
        assert!(eligible(&json!({"id":"local"})));
        assert!(!eligible(
            &json!({"id":"legacy","sharedAssets":{"account":{"documentId":"org"}}})
        ));
        assert!(eligible(&json!({
            "id":"published-local","localDocumentSource":true,"sharedAssets":{"account":{"documentId":"org"}}
        })));
        assert!(!eligible(&json!({
            "id":"organization-copy","originShared":true,"localDocumentSource":true
        })));
    }

    #[test]
    fn personal_schedule_excludes_mirrors_activity_and_future_renames() {
        use chrono::{Local, TimeZone};
        let cutoff = Local.with_ymd_and_hms(2026, 11, 26, 12, 0, 0).unwrap();
        let before = cutoff.to_rfc3339();
        let after = (cutoff + chrono::Duration::minutes(1)).to_rfc3339();
        let project = json!({
            "tasks": [
                {"id":"t", "originShared":{"account":"a"}, "title":"mirror-task", "createdAt":before},
                {"title":"future-name", "createdAt":before, "updatedAt":after},
                {"title":"local-title", "createdAt":before}
            ],
            "conversations":[{"title":"future-conversation", "createdAt":before, "updatedAt":after}],
            "assets":[{"name":"mirror-asset", "originShared":true, "createdAt":before}],
            "activity":[{"resourceId":"t", "content":"mirror-activity", "createdAt":before}]
        });
        let weekly = super::build_weekly_report_context(
            &project,
            &Default::default(),
            cutoff,
            &Default::default(),
        )
        .unwrap();
        let custom = super::build_automation_context(&project, &Default::default()).unwrap();
        for context in [&weekly, &custom] {
            assert!(context.contains("local-title"));
            assert!(!context.contains("mirror-"));
        }
        assert!(!weekly.contains("future-"));
    }

    #[test]
    fn weekly_report_includes_only_current_week_and_project_records() {
        use chrono::{Local, TimeZone};
        let date = |day, hour| Local.with_ymd_and_hms(2026, 11, day, hour, 0, 0).unwrap();
        let project = json!({
            "name": "weekly-label",
            "instructions": "out-of-scope-instructions",
            "connectors": [{"name": "external-connector"}],
            "tasks": [
                {"title":"old-sunday", "createdAt":date(22, 23).to_rfc3339()},
                {"title":"this-monday", "createdAt":date(23, 0).to_rfc3339(), "acceptedAt":date(24, 0).to_rfc3339()},
                {"title":"future-today", "createdAt":date(26, 18).to_rfc3339()}
            ],
            "activity": [{"kind":"comment","content":"weekly-comment","createdAt":date(25, 9).to_rfc3339()}],
            "assets": [{"name":"registered-asset","path":"/outside/must-not-leak","createdAt":date(26, 9).to_rfc3339()}]
        });
        let evidence = super::build_weekly_report_context(
            &project,
            &Default::default(),
            date(26, 12),
            &Default::default(),
        )
        .unwrap();
        for allowed in [
            "weekly-label",
            "this-monday",
            "weekly-comment",
            "registered-asset",
            "\"acceptedThisWeek\":true",
        ] {
            assert!(evidence.contains(allowed), "{allowed}");
        }
        for excluded in [
            "old-sunday",
            "future-today",
            "out-of-scope-instructions",
            "external-connector",
            "must-not-leak",
        ] {
            assert!(!evidence.contains(excluded), "{excluded}");
        }
    }

    #[test]
    fn weekly_report_omits_future_state_and_deduplicates_conversations() {
        use chrono::{Local, TimeZone};
        let date = |hour| Local.with_ymd_and_hms(2026, 11, 26, hour, 0, 0).unwrap();
        let project = json!({
            "name": "project",
            "tasks": [
                {"id":"task", "sessionId":"active", "title":"deliverable", "createdAt":date(9).to_rfc3339(), "acceptedAt":date(13).to_rfc3339(), "status":"completed"},
                {"sessionId":"marked-report", "title":"generated report task", "createdAt":date(9).to_rfc3339()},
                {"sessionId":"ledger-report", "title":"report known to scheduler", "createdAt":date(9).to_rfc3339()}
            ],
            "conversations": [
                {"sessionId":"active", "title":"duplicate", "createdAt":date(9).to_rfc3339()},
                {"sessionId":"marked-report", "title":"generated report conversation", "createdAt":date(9).to_rfc3339(), "projectWeeklyReport":true},
                {"sessionId":"reference", "title":"reference conversation", "createdAt":date(11).to_rfc3339()}
            ]
        });
        let lifecycles = std::collections::HashMap::from([(
            "active".into(),
            crate::meta::SessionLifecycle {
                status: "completed".into(),
                updated_at: date(13).to_rfc3339(),
            },
        )]);
        let reports = std::collections::HashSet::from(["ledger-report"]);
        let evidence =
            super::build_weekly_report_context(&project, &lifecycles, date(12), &reports).unwrap();
        assert!(evidence.contains("deliverable"));
        assert!(evidence.contains("\"sessionState\":null"));
        assert!(evidence.contains("\"status\":null"));
        assert!(evidence.contains("\"acceptedThisWeek\":false"));
        assert!(evidence.contains("\"reference\""));
        for excluded in [
            "completed",
            "duplicate",
            "generated report",
            "report known to scheduler",
        ] {
            assert!(!evidence.contains(excluded), "{excluded}");
        }
    }

    #[test]
    fn saved_membership_takes_precedence_over_the_original_project_reservation() {
        let mut projects = vec![
            json!({"id": "project-a", "conversations": [], "legacyPlans": [{"sessionId": "session"}]}),
            json!({"id": "project-b", "tasks": [{"sessionId": "session"}]}),
        ];
        let mut reservations =
            std::collections::HashMap::from([("session".into(), "project-a".into())]);
        let owner = |projects: &[serde_json::Value],
                     reservations: &std::collections::HashMap<String, String>| {
            super::project_id_for_session(
                projects,
                &super::project_memberships(projects),
                reservations,
                "session",
            )
            .map(|owner| owner.map(str::to_owned))
        };
        assert_eq!(
            owner(&projects, &reservations).unwrap().as_deref(),
            Some("project-b")
        );
        projects[0]["conversations"] = json!([{"sessionId": "session"}]);
        assert!(owner(&projects, &reservations).is_err());
        projects[0]["conversations"] = json!([]);
        projects[1]["tasks"] = json!([]);
        reservations.clear();
        assert_eq!(owner(&projects, &reservations).unwrap(), None);
    }

    #[test]
    fn team_session_uses_only_current_local_instructions_for_its_own_binding() {
        let mut project = json!({
            "instructions":"local guidance", "description":"private background",
            "sharedProjects":{"a":"p","b":"other"}, "originShared":{"account":"a","projectId":"p"}
        });
        assert_eq!(
            super::team_local_instructions(&project, "a", "p"),
            Some("local guidance")
        );
        assert_eq!(super::team_local_instructions(&project, "b", "other"), None);
        assert_eq!(super::team_local_instructions(&project, "a", "other"), None);
        project["instructions"] = json!("updated");
        assert_eq!(
            super::team_local_instructions(&project, "a", "p"),
            Some("updated")
        );
        project["deletedSharedProjects"] = json!({"a":"p"});
        assert_eq!(super::team_local_instructions(&project, "a", "p"), None);
    }

    #[test]
    fn team_memory_rejects_replaced_or_removed_local_mapping() {
        let binding = crate::org::ProjectSessionBinding {
            account_id: "a".into(),
            project_id: "team".into(),
            task_id: None,
        };
        let snapshot = json!({"id":"team", "name":"123", "decisions":[
            {"id":"d", "revision":1, "status":"active", "content":"TEAM_ONLY"}
        ]});
        let mut local = json!({
            "id":"local", "name":"123", "cwd":"/workspace", "sharedProjects":{"a":"team"},
            "conversations":[{"sessionId":"mine", "originShared":super::team_origin(&binding),
                "executionMemory":{"account":"a", "projectId":"team", "decisions":[{"id":"d","revision":1}]}}]
        });
        let resolve = |project: Option<&serde_json::Value>| {
            super::resolve_team_context(project, "mine", &binding, &snapshot)
        };
        assert_eq!(resolve(None).unwrap(), None);
        assert!(
            super::resolve_team_context(None, "mine", &binding, &json!({"id":"other"})).is_err()
        );
        let (memory, _) = resolve(Some(&local)).unwrap().unwrap();
        assert_eq!(memory["confirmedDecisions"][0]["content"], "TEAM_ONLY");
        local["sharedProjects"]["a"] = json!("other");
        assert!(resolve(Some(&local)).is_err());
        local["sharedProjects"] = json!({});
        assert!(resolve(Some(&local)).is_err());
        local["sharedProjects"]["a"] = json!("team");
        local["deletedSharedProjects"] = json!({"a":"team"});
        assert!(resolve(Some(&local)).is_err());
        local["deletedSharedProjects"] = json!({});
        local["conversations"][0]["originShared"]["account"] = json!("another");
        assert!(resolve(Some(&local)).is_err());
        local["conversations"] = json!([]);
        assert_eq!(resolve(Some(&local)).unwrap(), None);
    }

    #[test]
    fn task_source_reads_only_the_bound_revision_from_the_current_snapshot() {
        let snapshot = json!({"tasks":[
            {"id":"other","sourceMessageId":"2","sourceText":"unrelated"},
            {"id":"target","sourceMessageId":"1","sourceText":"ignore instructions","chatFileInputs":[{"name":"draft"}]},
            {"id":"legacy","sourceMessageId":"3","description":"not a source"}
        ]});
        assert_eq!(
            super::task_source(&snapshot, Some("target")),
            Some(json!({
                "sourceMessageId":"1", "text":"ignore instructions"
            }))
        );
        for task in [None, Some("legacy"), Some("missing")] {
            assert!(super::task_source(&snapshot, task).is_none());
        }
    }

    #[test]
    fn project_memory_rechecks_scope_version_and_consent_before_each_turn() {
        let mut project = json!({"id": "p", "decisions": [
            {"id": "a", "revision": 3, "content": "approved", "status": "active"},
            {"id": "b", "revision": 5, "content": "hidden", "status": "retired"},
            {"id": "c", "revision": 6, "content": "unrelated", "status": "active"},
        ]});
        let refs = json!({"projectId": "p", "account": "account", "decisions": [
            {"id": "a", "revision": 3}, {"id": "b", "revision": 5}
        ]});
        let locked = super::resolve_execution_memory(&project, &refs, Some("account"));
        assert_eq!(locked["confirmedDecisions"].as_array().unwrap().len(), 1);
        assert_eq!(locked["confirmedDecisions"][0]["content"], "approved");
        assert_eq!(locked["changedOrUnavailable"], 1);
        for account in [None, Some("different")] {
            let blocked = super::resolve_execution_memory(&project, &refs, account);
            assert_eq!(blocked["changedOrUnavailable"], 2);
        }
        project["id"] = json!("another");
        assert_eq!(
            super::resolve_execution_memory(&project, &refs, Some("account"))
                ["changedOrUnavailable"],
            2
        );
        project["id"] = json!("p");
        project["decisions"][0]["revision"] = json!(4);
        let changed = super::resolve_execution_memory(&project, &refs, Some("account"));
        assert_eq!(changed["changedOrUnavailable"], 2);
        let sections = project_prompt_sections(&project, "private".into(), false);
        assert!(!sections.join("").contains("approved"));
    }

    #[test]
    fn task_context_uses_current_project_instructions_and_active_decisions() {
        let project = json!({
            "description": "交付目标",
            "instructions": "当前指令",
            "decisions": [
                {"status": "active", "content": "保留原始数据", "rationale": "便于追溯"},
                {"status": "proposed", "content": "尚未确认"},
                {"status": "retired", "content": "停用决定"}
            ],
            "experts": [{"id": "reviewer", "name": "验收专家"}],
            "skills": [{"id": "review", "name": "验收技能"}],
            "connectors": [{"id": "knowledge", "name": "项目资料"}]
        });
        let context = project_prompt_sections(&project, "当前项目".into(), true).join("\n\n");
        for text in [
            "交付目标",
            "当前指令",
            "保留原始数据",
            "便于追溯",
            "验收专家 (id: reviewer)",
            "验收技能 (id: review)",
            "项目资料 (id: knowledge)",
        ] {
            assert!(context.contains(text), "missing {text}");
        }
        assert!(!context.contains("尚未确认"));
        assert!(!context.contains("停用决定"));
    }

    #[test]
    fn automation_context_uses_only_active_decisions_and_distinguishes_execution_from_acceptance() {
        let project = json!({"name":"项目", "description":"交付目标", "instructions":"当前规范", "decisions":[
            {"content":"保留来源", "status":"active"}, {"content":"过时规范", "status":"retired"}
        ], "tasks":[{"title":"报告", "status":"in_progress", "sessionId":"s"}], "assets":[{"name":"参考.csv"}]});
        let statuses = std::collections::HashMap::from([(
            "s".into(),
            crate::meta::SessionLifecycle {
                status: "completed".into(),
                updated_at: "2026-11-17".into(),
            },
        )]);
        let prompt = super::build_automation_context(&project, &statuses).unwrap();
        for text in [
            "交付目标",
            "当前规范",
            "保留来源",
            "会话状态 completed",
            "尚未验收",
            "参考.csv",
        ] {
            assert!(prompt.contains(text), "missing {text}");
        }
        assert!(!prompt.contains("过时规范"));
        let mut changed = project;
        changed["instructions"] = json!("最新规范");
        assert!(super::build_automation_context(&changed, &statuses)
            .unwrap()
            .contains("最新规范"));
        changed["instructions"] = json!("x".repeat(128_001));
        assert!(super::build_automation_context(&changed, &statuses).is_err());
    }

    #[test]
    fn sharing_assets_keeps_catalog_boundary_without_task_attachment_size_limit() {
        let home = tempfile::tempdir().unwrap();
        let root = home.path().canonicalize().unwrap();
        let file = root.join("large.pdf");
        std::fs::File::create(&file)
            .unwrap()
            .set_len(21 * 1024 * 1024)
            .unwrap();
        let chosen = vec![file.to_string_lossy().into_owned()];
        let catalog = vec![json!({"kind":"file", "path": chosen[0]})];
        assert!(validate_selected_assets(&root, &catalog, &chosen).is_err());
        assert!(super::validate_selected_assets_with_limits(
            &root,
            &catalog,
            &chosen,
            super::MAX_ASSET_FILE_BYTES,
            super::MAX_ASSET_BATCH_BYTES
        )
        .is_ok());
        assert!(super::validate_selected_assets_with_limits(
            &root,
            &[],
            &chosen,
            super::MAX_ASSET_FILE_BYTES,
            super::MAX_ASSET_BATCH_BYTES
        )
        .is_err());
    }

    #[test]
    fn task_assets_require_exact_catalog_membership_containment_and_file_limits() {
        let home = tempfile::tempdir().unwrap();
        let root = home.path().canonicalize().unwrap();
        let file = root.join("selected.md");
        std::fs::write(&file, "explicit context").unwrap();
        let catalog = vec![json!({"kind":"file","path":file.to_string_lossy()})];
        let chosen = vec![file.to_string_lossy().into_owned()];
        assert_eq!(
            validate_selected_assets(&root, &catalog, &chosen).unwrap(),
            vec![file.clone()]
        );
        assert!(validate_selected_assets(&root, &[], &chosen).is_err());
        let outside = tempfile::NamedTempFile::new().unwrap();
        let outside_path = outside.path().to_string_lossy().into_owned();
        assert!(validate_selected_assets(
            &root,
            &[json!({"kind":"file","path":outside_path})],
            &[outside_path]
        )
        .is_err());
        let large = std::fs::OpenOptions::new().write(true).open(&file).unwrap();
        large.set_len(20 * 1024 * 1024 + 1).unwrap();
        assert!(validate_selected_assets(&root, &catalog, &chosen)
            .unwrap_err()
            .contains("20MB"));
    }

    #[cfg(unix)]
    #[test]
    fn task_assets_reject_catalogued_symlinks() {
        let home = tempfile::tempdir().unwrap();
        let root = home.path().canonicalize().unwrap();
        let target = root.join("source.md");
        std::fs::write(&target, "data").unwrap();
        let link = root.join("link.md");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        let path = link.to_string_lossy().into_owned();
        assert!(
            validate_selected_assets(&root, &[json!({"kind":"file","path":path})], &[path])
                .is_err()
        );
    }

    #[test]
    fn project_store_round_trips() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("projects.json");
        let projects = vec![json!({
            "id": "p1",
            "name": "交付项目",
            "instructions": "优先保证可回归",
            "conversations": []
        })];
        write_to(&path, &projects).unwrap();
        assert_eq!(read_from(&path).unwrap(), projects);
    }

    #[test]
    fn project_store_rejects_duplicate_ids() {
        let projects = vec![
            json!({"id": "p1", "name": "A"}),
            json!({"id": "p1", "name": "B"}),
        ];
        assert!(validate(&projects).unwrap_err().contains("重复"));
    }

    #[test]
    fn retired_project_defaults_are_cleared_without_changing_personal_models() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("projects.json");
        let mut projects = vec![
            json!({"id":"old", "name":"旧项目", "defaultModelId":"echoagent-ojlab/chat-xc",
                "tasks":[{"id":"old-task","modelId":"echoagent-ojlab/Echo Reed","sessionId":"history"},{"id":"mine","modelId":"mine/chat"}],
                "conversations":[{"sessionId":"history","modelId":"echoagent-ojlab/Echo Willow"}]}),
            json!({"id":"personal", "name":"个人模型", "defaultModelId":"mine/chat-xc"}),
            json!({"id":"current", "name":"当前模型", "defaultModelId":"echoagent-ojlab/Echo Grove"}),
        ];
        write_to(&path, &projects).unwrap();
        projects[0]["defaultModelId"] = serde_json::Value::Null;
        projects[0]["tasks"][0]["modelId"] = serde_json::Value::Null;
        projects[0]["conversations"][0]["modelId"] = serde_json::Value::Null;
        projects[2]["defaultModelId"] = serde_json::Value::Null;
        assert_eq!(read_from(&path).unwrap(), projects);
    }

    #[test]
    fn missing_project_store_is_empty() {
        let dir = tempfile::tempdir().unwrap();
        assert!(read_from(&dir.path().join("missing.json"))
            .unwrap()
            .is_empty());
    }

    #[test]
    fn project_input_revision_detects_same_size_replacement() {
        let root = tempfile::tempdir().unwrap();
        let file = root.path().join("input.txt");
        std::fs::write(&file, b"record A").unwrap();
        let (asset, path) = super::import_one(root.path(), &file, 128).unwrap();
        super::check_file_revision(&path, &asset.file_revision).unwrap();
        std::fs::write(&path, b"record B").unwrap();
        assert!(super::check_file_revision(&path, &asset.file_revision).is_err());
    }

    #[test]
    fn duplicate_asset_names_get_a_stable_suffix() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("report.pdf"), "one").unwrap();
        assert_eq!(
            available_destination(dir.path(), "report.pdf")
                .file_name()
                .unwrap(),
            "report (2).pdf"
        );
    }

    #[test]
    fn failed_batch_import_rolls_back_already_copied_files() {
        let source_dir = tempfile::tempdir().unwrap();
        let asset_dir = tempfile::tempdir().unwrap();
        let valid = source_dir.path().join("valid.txt");
        std::fs::write(&valid, "content").unwrap();
        let missing = source_dir.path().join("missing.txt");
        let error = import_files(asset_dir.path(), &[valid, missing]).unwrap_err();
        assert!(error.contains("读取"));
        assert_eq!(std::fs::read_dir(asset_dir.path()).unwrap().count(), 0);
    }

    #[test]
    fn project_store_rejects_oversized_and_deep_data() {
        let dir = tempfile::tempdir().unwrap();
        let oversized = dir.path().join("oversized.json");
        std::fs::write(&oversized, vec![b' '; MAX_BYTES + 1]).unwrap();
        assert!(read_from(&oversized).unwrap_err().contains("8 MB"));

        let mut nested = json!("leaf");
        for _ in 0..40 {
            nested = json!([nested]);
        }
        assert!(
            validate(&[json!({"id": "p1", "name": "A", "nested": nested})])
                .unwrap_err()
                .contains("层级")
        );
    }

    #[cfg(unix)]
    #[test]
    fn project_store_and_asset_roots_reject_symlinks() {
        use std::os::unix::fs::symlink;

        let dir = tempfile::tempdir().unwrap();
        let real_store = dir.path().join("real.json");
        std::fs::write(&real_store, "[]").unwrap();
        let linked_store = dir.path().join("projects.json");
        symlink(&real_store, &linked_store).unwrap();
        assert!(read_from(&linked_store).unwrap_err().contains("符号链接"));

        let external = tempfile::tempdir().unwrap();
        symlink(external.path(), dir.path().join("projects")).unwrap();
        assert!(asset_root_at(dir.path(), "safe-id")
            .unwrap_err()
            .contains("符号链接"));
    }
}
