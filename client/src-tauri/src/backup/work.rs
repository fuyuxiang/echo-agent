//! Portable conversation backups. This format never replaces the local profile.
//! Only typed, selected records are rebuilt. Application state, credentials,
//! pending actions and workspace permissions are not part of this archive.
use super::{
    copy_hash, selected_artifacts, unpack_entries, work_projects as projects,
    work_sessions as sessions, BackupState, Entry, RestoreOperation, MAX_PORTABLE_ARTIFACTS,
    MAX_PORTABLE_FILE_BYTES, MAX_TOTAL,
};
use crate::{paths, shell_fs};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use sessions::{Bindings, SideChats};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs::File,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;
use tempfile::TempDir;
use zeroize::Zeroizing;
use zip::{write::SimpleFileOptions, ZipArchive, ZipWriter};

mod organization;
mod sealed;
#[cfg(test)]
mod tests;

const MANIFEST: &str = "echo-work.json";
const MAX_MANIFEST: u64 = 16 * 1024 * 1024;
const VERSION: u32 = 1;
const MIXED: u32 = 2;
const ENCRYPTED: &str = "organization.enc";

#[derive(Deserialize)]
#[serde(untagged)]
enum SideChatChildren {
    One(String),
    Many(Vec<String>),
}

fn deserialize_side_chats<'de, D>(deserializer: D) -> Result<SideChats, D::Error>
where
    D: Deserializer<'de>,
{
    let stored = BTreeMap::<String, SideChatChildren>::deserialize(deserializer)?;
    Ok(stored
        .into_iter()
        .map(|(parent, children)| {
            let children = match children {
                SideChatChildren::One(child) => vec![child],
                SideChatChildren::Many(children) => children,
            };
            (parent, children)
        })
        .collect())
}

fn side_chat_link_count(links: &SideChats) -> usize {
    links.values().map(Vec::len).sum()
}

fn serialize_side_chats<S>(links: &SideChats, serializer: S) -> Result<S::Ok, S::Error>
where
    S: Serializer,
{
    #[derive(Serialize)]
    #[serde(untagged)]
    enum Children<'a> {
        One(&'a str),
        Many(&'a [String]),
    }
    links
        .iter()
        .map(|(parent, children)| {
            let children = match children.as_slice() {
                [child] => Children::One(child),
                children => Children::Many(children),
            };
            (parent, children)
        })
        .collect::<BTreeMap<_, _>>()
        .serialize(serializer)
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkArchive {
    version: u32,
    created_at: String,
    files: Vec<Entry>,
    #[serde(
        serialize_with = "serialize_side_chats",
        deserialize_with = "deserialize_side_chats"
    )]
    side_chats: SideChats,
    #[serde(default)]
    organization_count: usize,
    #[serde(default, skip_serializing_if = "Bindings::is_empty")]
    bindings: Bindings,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Selection {
    all: bool,
    project_ids: Vec<String>,
    discussion_ids: Vec<String>,
    session_ids: Vec<String>,
}

#[derive(Serialize, Clone)]
struct Conversation {
    id: String,
    title: String,
    archived: bool,
    organization: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Group {
    id: String,
    name: String,
    excluded_organization_tasks: usize,
    discussion: bool,
    sessions: Vec<Conversation>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Catalog {
    projects: Vec<Group>,
    excluded_organization_tasks: usize,
    sessions: Vec<Conversation>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    token: String,
    file_name: String,
    projects: usize,
    conversations: usize,
    files: usize,
    added: usize,
    skipped: usize,
    missing_folders: Vec<String>,
    organization_count: usize,
    organization_locked: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportResult {
    added: usize,
    skipped: usize,
    session_id: Option<String>,
    project_id: Option<String>,
    files_directory: Option<String>,
    pending_folders: Vec<projects::PendingFolder>,
    side_chats: SideChats,
}

struct Candidate {
    stage: TempDir,
    manifest: WorkArchive,
    preview: Preview,
}

#[derive(Default)]
pub struct WorkState(Mutex<Option<Arc<Candidate>>>);

fn error(e: impl std::fmt::Display) -> String {
    e.to_string()
}

fn stage_dir(home: &Path) -> Result<TempDir, String> {
    let d = tempfile::Builder::new()
        .prefix(".work-backup-")
        .tempdir_in(home)
        .map_err(error)?;
    paths::harden_private_dir(d.path())?;
    Ok(d)
}

// Side chats belong to the parent, never to the independent task list.
// Ignore stale browser references (e.g. after permanent deletion).
#[cfg(test)]
fn catalog(home: &Path, links: &mut SideChats) -> Result<Catalog, String> {
    catalog_with(home, links, &sessions::bindings(home)?)
}

fn catalog_with(
    home: &Path,
    links: &mut SideChats,
    protected: &Bindings,
) -> Result<Catalog, String> {
    let mut organization_sessions = HashSet::new();
    let records: Vec<Conversation> =
        sessions::list_including(home, &mut organization_sessions, protected)?
            .into_iter()
            .map(|s| Conversation {
                organization: protected.contains_key(&s.id),
                id: s.id,
                title: s.title,
                archived: s.archived,
            })
            .collect();
    let mut index: HashMap<_, _> = records.iter().map(|s| (s.id.as_str(), s)).collect();
    for (parent, children) in links.iter() {
        if !index.contains_key(parent.as_str()) {
            for child in children {
                index.remove(child.as_str());
            }
        }
    }
    links.iter_mut().for_each(|(parent, children)| {
        children.retain(|child| index.contains_key(child.as_str()) && child != parent);
    });
    links.retain(|parent, children| index.contains_key(parent.as_str()) && !children.is_empty());
    let mut children = HashSet::new();
    for id in links.values().flatten() {
        if !children.insert(id) || links.contains_key(id) {
            return Err("侧边对话关联无效，请检查记录".into());
        }
        index.remove(id.as_str());
    }
    let mut groups = vec![];
    for p in projects::list_including(home, &organization_sessions, protected)? {
        groups.push(Group {
            id: p.id,
            name: p.name,
            excluded_organization_tasks: p.excluded_organization_tasks,
            discussion: p.has_discussion,
            sessions: p
                .session_ids
                .iter()
                .filter_map(|id| index.remove(id.as_str()).cloned())
                .collect(),
        });
    }
    let sessions = records
        .iter()
        .filter(|s| index.contains_key(s.id.as_str()))
        .cloned()
        .collect();
    Ok(Catalog {
        projects: groups,
        excluded_organization_tasks: organization_sessions.len(),
        sessions,
    })
}

fn resolve_selection(
    catalog: &Catalog,
    mut scope: Selection,
    links: &mut SideChats,
) -> Result<Selection, String> {
    let groups: HashSet<_> = catalog.projects.iter().map(|g| g.id.clone()).collect();
    let discussions: HashSet<_> = catalog
        .projects
        .iter()
        .filter(|g| g.discussion)
        .map(|g| g.id.clone())
        .collect();
    let sessions: HashSet<_> = catalog
        .sessions
        .iter()
        .chain(catalog.projects.iter().flat_map(|g| &g.sessions))
        .map(|s| s.id.clone())
        .collect();
    if scope.all {
        scope.project_ids = groups.into_iter().collect();
        scope.discussion_ids = discussions.into_iter().collect();
        scope.session_ids = sessions.into_iter().collect();
    } else if scope.project_ids.iter().any(|id| !groups.contains(id))
        || scope
            .discussion_ids
            .iter()
            .any(|id| !discussions.contains(id))
        || scope.session_ids.iter().any(|id| !sessions.contains(id))
    {
        return Err("所选项目或对话已变更，请重新打开备份窗口".into());
    }
    let selected: HashSet<_> = scope.session_ids.iter().cloned().collect();
    scope
        .project_ids
        .extend(scope.discussion_ids.iter().cloned());
    for group in &catalog.projects {
        if group.sessions.iter().any(|s| selected.contains(&s.id)) {
            scope.project_ids.push(group.id.clone());
        }
    }
    links.retain(|id, _| selected.contains(id));
    scope.session_ids.extend(links.values().flatten().cloned());
    for ids in [
        &mut scope.project_ids,
        &mut scope.discussion_ids,
        &mut scope.session_ids,
    ] {
        ids.sort();
        ids.dedup();
    }
    if scope.project_ids.is_empty() && scope.session_ids.is_empty() {
        return Err("请先选择要备份的项目或对话".into());
    }
    Ok(scope)
}

fn allowed(name: &str) -> bool {
    if name == ENCRYPTED {
        return true;
    }
    if super::portable_artifact_entry(name) || sessions::allowed(name) {
        return true;
    }
    match name.split('/').collect::<Vec<_>>().as_slice() {
        ["projects.json"] => true,
        ["projects", id, "discussion.jsonl"] => crate::projects::validate_project_id(id).is_ok(),
        ["projects", id, "assets", file] => {
            crate::projects::validate_project_id(id).is_ok()
                && file
                    .strip_suffix(".bin")
                    .is_some_and(|s| s.parse::<usize>().is_ok_and(|i| i.to_string() == s))
        }
        _ => false,
    }
}

fn validate(m: &WorkArchive) -> Result<(), String> {
    if !matches!(m.version, VERSION | MIXED) {
        return Err("此备份版本不受支持，请更新 EchoPilot".into());
    }
    let mut names = HashSet::new();
    let mut remaining = MAX_TOTAL;
    let mut files = 0;
    for e in &m.files {
        if e.name.len() > 512
            || !allowed(&e.name)
            || !names.insert(e.name.as_str())
            || e.bytes > remaining
        {
            return Err("备份包含无效条目、重复路径或超过大小限制".into());
        }
        remaining -= e.bytes;
        if super::portable_artifact_entry(&e.name) {
            files += 1;
            if files > MAX_PORTABLE_ARTIFACTS || e.bytes > MAX_PORTABLE_FILE_BYTES {
                return Err("附带文件超出限制".into());
            }
        }
    }
    if !names.contains("projects.json") {
        return Err("工作记录备份缺失项目清单".into());
    }
    if (m.version == MIXED) != (m.organization_count > 0)
        || names.contains(ENCRYPTED) != (m.organization_count > 0 && m.bindings.is_empty())
        || (!m.bindings.is_empty()
            && (m
                .bindings
                .len()
                .checked_sub(side_chat_link_count(&m.side_chats))
                != Some(m.organization_count)
                || m.files
                    .iter()
                    .any(|e| e.name != "projects.json" && !sessions::allowed(&e.name))))
    {
        return Err("组织备份清单无效".into());
    }
    Ok(())
}

#[cfg(test)]
fn write_archive(
    stage: &Path,
    destination: &Path,
    links: SideChats,
    files: &[PathBuf],
) -> Result<(), String> {
    pack(stage, destination, links, files, 0, Bindings::new(), None)
}

fn pack(
    stage: &Path,
    destination: &Path,
    links: SideChats,
    files: &[PathBuf],
    organization_count: usize,
    bindings: Bindings,
    generation: Option<u64>,
) -> Result<(), String> {
    let mut manifest = WorkArchive {
        version: if organization_count > 0 {
            MIXED
        } else {
            VERSION
        },
        organization_count,
        bindings,
        created_at: chrono::Utc::now().to_rfc3339(),
        files: vec![],
        side_chats: links,
    };
    let mut output = tempfile::NamedTempFile::new_in(destination.parent().ok_or("保存位置无效")?)
        .map_err(error)?;
    let mut zip = ZipWriter::new(output.as_file_mut());
    let opt = SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated)
        .unix_permissions(0o600);
    let mut remaining = MAX_TOTAL;
    let mut add = |name: String, path: &Path, limit: u64| -> Result<(), String> {
        if !allowed(&name) {
            return Err(format!("无法收录备份文件 {name}"));
        }
        let input = shell_fs::open_regular_file_no_follow(path)?;
        zip.start_file(&name, opt).map_err(error)?;
        let (bytes, sha256) = copy_hash(input, &mut zip, limit.min(remaining))?;
        remaining -= bytes;
        manifest.files.push(Entry {
            name,
            bytes,
            sha256,
        });
        Ok(())
    };
    for f in walkdir::WalkDir::new(stage).follow_links(false) {
        let f = f.map_err(error)?;
        if f.file_type().is_dir() {
            continue;
        }
        let name = f
            .path()
            .strip_prefix(stage)
            .map_err(error)?
            .to_string_lossy()
            .replace('\\', "/");
        add(name, f.path(), MAX_TOTAL)?;
    }
    let existing = destination.canonicalize().ok();
    for path in files {
        if existing.as_ref() == Some(path) {
            return Err("备份保存位置与所选文件相同，请选择其他位置".into());
        }
        let basename = path
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or("文件名无效")?;
        let name = format!(
            "{}/{}/{}",
            super::PORTABLE_ARTIFACTS,
            uuid::Uuid::now_v7(),
            super::portable_filename(basename)
        );
        add(name, path, MAX_PORTABLE_FILE_BYTES)?;
    }
    validate(&manifest)?;
    let raw = serde_json::to_vec(&manifest).map_err(error)?;
    if raw.len() as u64 > MAX_MANIFEST {
        return Err("备份清单过大，请分批导出".into());
    }
    zip.start_file(MANIFEST, opt).map_err(error)?;
    zip.write_all(&raw).map_err(error)?;
    zip.finish().map_err(error)?;
    output.as_file().sync_all().map_err(error)?;
    paths::harden_private_file(output.path())?;
    organization::check_generation(generation)?;
    paths::replace_file_atomically(output.path(), destination)
}

fn unpack(path: &Path, stage: &Path) -> Result<WorkArchive, String> {
    unpack_layer(path, stage, false)
}

fn unpack_layer(path: &Path, stage: &Path, protected: bool) -> Result<WorkArchive, String> {
    let mut zip = ZipArchive::new(shell_fs::open_regular_file_no_follow(path)?)
        .map_err(|_| "无法打开 ZIP，请检查文件是否完整")?;
    let mut raw = vec![];
    if zip.by_name(MANIFEST).is_err() {
        if zip.by_name("manifest.json").is_ok() {
            return Err("这是完整数据备份，请在「完整数据备份与恢复」中打开".into());
        }
        return Err("这不是 EchoPilot 工作记录备份".into());
    }
    zip.by_name(MANIFEST)
        .map_err(error)?
        .take(MAX_MANIFEST + 1)
        .read_to_end(&mut raw)
        .map_err(error)?;
    if raw.len() as u64 > MAX_MANIFEST {
        return Err("备份清单过大".into());
    }
    let manifest: WorkArchive = serde_json::from_slice(&raw).map_err(|_| "工作记录清单损坏")?;
    validate(&manifest)?;
    if protected == manifest.bindings.is_empty() {
        return Err("工作记录备份层无效".into());
    }
    unpack_entries(&mut zip, &manifest.files, stage)?;
    Ok(manifest)
}

fn import_plan(
    home: &Path,
    stage: &Path,
    m: &WorkArchive,
) -> Result<(sessions::Plan, projects::Plan), String> {
    let s = sessions::plan_including(home, stage, &m.side_chats, &m.bindings)?;
    let p = projects::plan_including(home, stage, &s.session_map, &m.bindings)?;
    if m.side_chats.iter().any(|(parent, children)| {
        !s.session_map.contains_key(parent)
            || children.is_empty()
            || children.iter().any(|child| {
                !s.session_map.contains_key(child) || p.session_projects.contains_key(child)
            })
    }) {
        return Err("备份中的侧边对话关系无效".into());
    }
    if s.session_map.is_empty() && p.project_map.is_empty() && m.organization_count == 0 {
        return Err("备份中没有可导入的工作记录".into());
    }
    Ok((s, p))
}

fn counts(s: &sessions::Plan, p: &projects::Plan, m: &WorkArchive) -> (usize, usize) {
    let children: HashSet<_> = m.side_chats.values().flatten().collect();
    let added = s
        .added_ids
        .iter()
        .filter(|id| !children.contains(id))
        .count()
        + p.added_discussions;
    let total = s.session_map.len() - children.len() + p.added_discussions + p.skipped_discussions;
    (added, total - added)
}

fn inspect(home: &Path, path: &Path) -> Result<Candidate, String> {
    let stage = stage_dir(home)?;
    let manifest = unpack(path, stage.path())?;
    preview(home, path, stage, manifest)
}

fn preview(
    home: &Path,
    path: &Path,
    stage: TempDir,
    manifest: WorkArchive,
) -> Result<Candidate, String> {
    let (s, p) = import_plan(home, stage.path(), &manifest)?;
    let (added, skipped) = counts(&s, &p, &manifest);
    let preview = Preview {
        file_name: path
            .file_name()
            .ok_or("无效文件名")?
            .to_string_lossy()
            .into_owned(),
        token: uuid::Uuid::now_v7().to_string(),
        projects: p.project_map.len(),
        conversations: added + skipped,
        files: manifest
            .files
            .iter()
            .filter(|e| super::portable_artifact_entry(&e.name))
            .count(),
        added,
        skipped,
        missing_folders: p.missing_names(),
        organization_count: manifest.organization_count,
        organization_locked: manifest.organization_count > 0 && manifest.bindings.is_empty(),
    };
    Ok(Candidate {
        stage,
        manifest,
        preview,
    })
}

fn import_files(base: &Path, stage: &Path, m: &WorkArchive) -> Result<Option<TempDir>, String> {
    let mut files = m
        .files
        .iter()
        .filter(|e| super::portable_artifact_entry(&e.name))
        .peekable();
    if files.peek().is_none() {
        return Ok(None);
    }
    // No file extracted from the archive is written into an existing project.
    let dir = tempfile::Builder::new()
        .prefix("Echo-导入文件-")
        .tempdir_in(base)
        .map_err(error)?;
    for (i, entry) in files.enumerate() {
        let name = entry
            .name
            .rsplit('/')
            .next()
            .and_then(|n| n.strip_prefix("file-"))
            .ok_or("文件名无效")?;
        let dest = dir.path().join(format!("{:02}-{}", i + 1, name));
        let mut output = File::create_new(dest).map_err(error)?;
        let (size, sha) = copy_hash(
            shell_fs::open_regular_file_no_follow(&stage.join(&entry.name))?,
            &mut output,
            entry.bytes,
        )?;
        if size != entry.bytes || sha != entry.sha256 {
            return Err("附带文件已变更".into());
        }
        output.sync_all().map_err(error)?;
    }
    Ok(Some(dir))
}

#[cfg(test)]
fn apply(home: &Path, base: &Path, candidate: &Candidate) -> Result<ImportResult, String> {
    apply_checked(home, base, candidate, None)
}

fn apply_checked(
    home: &Path,
    base: &Path,
    candidate: &Candidate,
    generation: Option<u64>,
) -> Result<ImportResult, String> {
    let stage = candidate.stage.path();
    let m = &candidate.manifest;
    if !m.bindings.is_empty() && generation.is_none() {
        return Err("请先核验组织权限".into());
    }
    if candidate.preview.organization_locked
        && candidate.preview.projects == 0
        && candidate.preview.conversations == 0
        && candidate.preview.files == 0
    {
        return Err("请先解锁组织任务。".into());
    }
    for entry in &m.files {
        let input = shell_fs::open_regular_file_no_follow(&stage.join(&entry.name))?;
        let (bytes, hash) = copy_hash(input, std::io::sink(), entry.bytes)?;
        if bytes != entry.bytes || hash != entry.sha256 {
            return Err("备份内容已变化，请重新选择备份".into());
        }
    }
    // The user can keep the preview open while a local task finishes.
    // Re-evaluate collisions and fail closed if the confirmed counts changed.
    let (s, mut p) = import_plan(home, stage, m)?;
    let (added, skipped) = counts(&s, &p, m);
    if added != candidate.preview.added
        || skipped != candidate.preview.skipped
        || p.missing_names() != candidate.preview.missing_folders
    {
        return Err("本机记录已变化，请重新选择备份并核对导入数量".into());
    }
    let children: HashSet<_> = m.side_chats.values().flatten().collect();
    let first = s.added_ids.iter().find(|id| !children.contains(id));
    let session_id = first
        .or_else(|| s.session_map.keys().find(|id| !children.contains(id)))
        .and_then(|id| s.session_map.get(id))
        .cloned();
    let project_id = p.first_project.clone();
    let pending_folders = std::mem::take(&mut p.pending_folders);
    let side_chats = m
        .side_chats
        .iter()
        .map(|(parent, children)| {
            (
                s.session_map[parent].clone(),
                children
                    .iter()
                    .map(|child| s.session_map[child].clone())
                    .collect(),
            )
        })
        .collect();
    let mut owners = p.session_projects.clone();
    for (parent, children) in &m.side_chats {
        if let Some(id) = owners.get(parent).cloned() {
            owners.extend(children.iter().map(|child| (child.clone(), id.clone())));
        }
    }
    let files = import_files(base, stage, m)?;
    organization::check_generation(generation)?;
    sessions::apply(home, stage, &s, base, &owners, &m.side_chats)?;
    if let Err(e) = organization::check_generation(generation)
        .and_then(|_| projects::apply(home, stage, p, base))
    {
        sessions::rollback(home, &s);
        return Err(e);
    }
    Ok(ImportResult {
        added,
        skipped,
        pending_folders,
        session_id,
        project_id,
        side_chats,
        files_directory: files.map(|d| d.keep().to_string_lossy().into_owned()),
    })
}

async fn blocking<T: Send + 'static>(
    task: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(error)?
}

#[tauri::command]
pub async fn work_backup_catalog(
    org: State<'_, crate::org::OrgState>,
    mut side_chats: SideChats,
) -> Result<Catalog, String> {
    let account = crate::org::backup_account(&org).await;
    blocking(move || {
        let home = paths::echo_agent_home_dir();
        let protected = sessions::bindings(&home)?;
        let mut data = catalog_with(&home, &mut side_chats, &protected)?;
        for row in data.sessions.iter_mut().chain(
            data.projects
                .iter_mut()
                .flat_map(|group| &mut group.sessions),
        ) {
            if protected
                .get(&row.id)
                .is_some_and(|b| Some(&b.account_id) != account.as_ref())
            {
                row.title = "组织任务（请登录原账号）".into();
            }
        }
        Ok(data)
    })
    .await
}

#[tauri::command]
pub async fn work_backup_resolve_execution(
    org: State<'_, crate::org::OrgState>,
    session_id: String,
    project_id: String,
    task_id: String,
) -> Result<Option<String>, String> {
    let Some((account, generation)) =
        crate::org::backup_execution_account(&org, &project_id, &task_id, &session_id).await?
    else {
        return Ok(None);
    };
    let found = blocking(move || {
        sessions::resolve_execution(
            &paths::echo_agent_home_dir(),
            &session_id,
            &project_id,
            &task_id,
            &account,
        )
    })
    .await?;
    organization::check_generation(Some(generation))?;
    Ok(found)
}

#[tauri::command]
pub async fn work_backup_export(
    app: AppHandle,
    state: State<'_, BackupState>,
    access: State<'_, shell_fs::FilesystemAccess>,
    selection: Selection,
    artifact_paths: Vec<String>,
    side_chats: SideChats,
    password: Option<String>,
) -> Result<Option<String>, String> {
    let _guard = RestoreOperation::begin(&state.1)?;
    let password = Zeroizing::new(password.unwrap_or_default());
    let request = blocking(move || {
        organization::Export::prepare(&paths::echo_agent_home_dir(), selection, side_chats)
    })
    .await?;
    if !request.bindings.is_empty() {
        sealed::validate_password(&password)?;
    }
    let org = app.state::<crate::org::OrgState>();
    let generation = crate::org::authorize_work_backup(&org, &request.bindings).await?;
    let home = paths::echo_agent_home_dir();
    let files = selected_artifacts(
        &home,
        &paths::desktop_data_dir(&app)?,
        &access,
        artifact_paths,
    )?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("导出项目和对话")
        .add_filter("ZIP", &["zip"])
        .set_file_name(format!(
            "Echo-工作记录-{}.zip",
            chrono::Local::now().format("%Y%m%d-%H%M%S")
        ))
        .save_file(move |path| {
            let _ = tx.send(path);
        });
    let Some(path) = rx.await.map_err(error)? else {
        return Ok(None);
    };
    let path = path.into_path().map_err(error)?;
    let saved = blocking(move || {
        request.save(&home, &path, &files, &password, generation)?;
        Ok(path)
    })
    .await?;
    // Reveal the saved archive without granting access to its whole directory.
    if let Err(e) = access.authorize_file(&saved) {
        tracing::warn!(%e, "cannot reveal saved work backup");
    }
    Ok(Some(saved.to_string_lossy().into_owned()))
}

#[tauri::command]
pub async fn work_backup_inspect(
    app: AppHandle,
    state: State<'_, BackupState>,
    pending: State<'_, WorkState>,
) -> Result<Option<Preview>, String> {
    let _guard = RestoreOperation::begin(&state.1)?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("选择工作记录备份")
        .add_filter("ZIP", &["zip"])
        .pick_file(move |path| {
            let _ = tx.send(path);
        });
    let Some(path) = rx.await.map_err(error)? else {
        return Ok(None);
    };
    let path = path.into_path().map_err(error)?;
    let c = blocking(move || inspect(&paths::echo_agent_home_dir(), &path)).await?;
    let preview = c.preview.clone();
    *pending.0.lock().map_err(error)? = Some(Arc::new(c));
    Ok(Some(preview))
}

#[tauri::command]
pub async fn work_backup_unlock(
    org: State<'_, crate::org::OrgState>,
    state: State<'_, BackupState>,
    pending: State<'_, WorkState>,
    token: String,
    password: String,
) -> Result<Preview, String> {
    let _guard = RestoreOperation::begin(&state.1)?;
    let password = Zeroizing::new(password);
    let current = pending
        .0
        .lock()
        .map_err(error)?
        .as_ref()
        .filter(|c| c.preview.token == token)
        .cloned()
        .ok_or("预览已过期，请重新选择备份")?;
    let locked = current.clone();
    let private = blocking(move || {
        organization::Opened::decrypt(&paths::echo_agent_home_dir(), &locked, &password)
    })
    .await?;
    let generation = crate::org::authorize_work_backup(&org, &private.manifest.bindings).await?;
    let next = blocking(move || private.combine(&paths::echo_agent_home_dir(), &current)).await?;
    organization::check_generation(generation)?;
    let preview = next.preview.clone();
    let mut slot = pending.0.lock().map_err(error)?;
    if !slot.as_ref().is_some_and(|c| c.preview.token == token) {
        return Err("预览已取消".into());
    }
    *slot = Some(Arc::new(next));
    Ok(preview)
}

#[tauri::command]
pub fn work_backup_discard(pending: State<'_, WorkState>, token: String) -> Result<(), String> {
    let mut slot = pending.0.lock().map_err(error)?;
    if slot.as_ref().is_some_and(|c| c.preview.token == token) {
        slot.take();
    }
    Ok(())
}

#[tauri::command]
pub async fn work_backup_import(
    org: State<'_, crate::org::OrgState>,
    state: State<'_, BackupState>,
    pending: State<'_, WorkState>,
    token: String,
) -> Result<ImportResult, String> {
    let _guard = RestoreOperation::begin(&state.1)?;
    let preview = pending
        .0
        .lock()
        .map_err(error)?
        .as_ref()
        .filter(|c| c.preview.token == token)
        .cloned()
        .ok_or("预览已过期，请重新选择备份")?;
    let generation = crate::org::authorize_work_backup(&org, &preview.manifest.bindings).await?;
    let candidate = pending
        .0
        .lock()
        .map_err(error)?
        .take_if(|c| c.preview.token == token)
        .ok_or("预览已过期，请重新选择备份")?;
    let (result, candidate) = blocking(move || {
        let result = paths::default_workspace_dir()
            .and_then(|p| apply_checked(&paths::echo_agent_home_dir(), &p, &candidate, generation));
        Ok((result, candidate))
    })
    .await?;
    if result.is_err() {
        *pending.0.lock().map_err(error)? = Some(candidate);
    }
    result
}

#[tauri::command]
pub async fn work_backup_link_folder(
    state: State<'_, BackupState>,
    access: State<'_, shell_fs::FilesystemAccess>,
    project_id: String,
    cwd: String,
) -> Result<(), String> {
    let _guard = RestoreOperation::begin(&state.1)?;
    let root = access.require_workspace(&cwd)?;
    // Existing live sessions are deliberately pinned to their original grants.
    // The newly authorized folder applies to future tasks in this project.
    blocking(move || projects::relink(&paths::echo_agent_home_dir(), &project_id, &root)).await
}
