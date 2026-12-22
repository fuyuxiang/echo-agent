//! Selective project migration. Only the catalogue links selected by the user
//! may follow a conversation. The archive contains data, never SQLite schemas,
//! file grants, organization links or the original working directory.
use super::work_sessions::Bindings;
use crate::{paths, project_chat, projects, shell_fs};
use rusqlite::{Connection, OpenFlags};
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File},
    io::{self, BufRead, BufReader, BufWriter, Read, Write},
    path::{Path, PathBuf},
};

const CATALOG: &str = "echoagent-projects.json";
const MAX_ASSET: u64 = 512 * 1024 * 1024;
const MAX_LINE: u64 = 1024 * 1024;
const LINKS: [&str; 3] = ["conversations", "tasks", "plans"];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Project {
    pub(super) id: String,
    pub(super) name: String,
    pub(super) session_ids: Vec<String>,
    pub(super) excluded_organization_tasks: usize,
    pub(super) has_discussion: bool,
}

#[derive(Default)]
pub(super) struct Plan {
    pub(super) project_map: HashMap<String, String>,
    pub(super) session_projects: HashMap<String, String>,
    pub(super) added_discussions: usize,
    pub(super) skipped_discussions: usize,
    pub(super) pending_folders: Vec<PendingFolder>,
    pub(super) first_project: Option<String>,
    original: Vec<Value>,
    projects: Vec<Value>,
    additions: Vec<(String, usize, Option<tempfile::TempDir>)>,
}

#[derive(Serialize)]
pub(super) struct PendingFolder {
    pub(super) id: String,
    pub(super) name: String,
}

impl Plan {
    pub(super) fn missing_names(&self) -> Vec<String> {
        self.pending_folders
            .iter()
            .map(|item| item.name.clone())
            .collect()
    }
}

fn error(e: impl std::fmt::Display) -> String {
    format!("项目备份失败：{e}")
}

fn rows<'a>(project: &'a Value, key: &str) -> &'a [Value] {
    project[key]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default()
}

fn id(project: &Value) -> &str {
    // The catalogue reader requires a nonempty, validated id and name.
    project["id"].as_str().unwrap_or_default()
}

fn sessions(project: &Value) -> Vec<String> {
    let mut seen = HashSet::new();
    LINKS
        .into_iter()
        .flat_map(|key| rows(project, key))
        .filter_map(|row| row["sessionId"].as_str())
        .filter(|s| !s.is_empty() && seen.insert(*s))
        .map(str::to_owned)
        .collect()
}

// Task activity can repeat the title and the reviewer's comments. Remove
// those entries together with the task when projecting the personal index.
fn retain_links(p: &mut Value, keep: impl Fn(&str, &Value) -> bool) {
    let mut removed = HashSet::new();
    for key in LINKS {
        if let Some(items) = p.get_mut(key).and_then(Value::as_array_mut) {
            items.retain(|row| {
                if keep(key, row) {
                    return true;
                }
                if let Some(s) = row["sessionId"].as_str() {
                    removed.insert(s.to_owned());
                    removed.insert(format!("session:{s}"));
                }
                if let Some(id) = row["id"].as_str().filter(|id| !id.is_empty()) {
                    removed.insert(id.to_owned());
                }
                false
            });
        }
    }
    if let Some(events) = p.get_mut("activity").and_then(Value::as_array_mut) {
        events.retain(|e| {
            !["resourceId", "sourceSessionId", "sessionId"]
                .iter()
                .any(|key| e[*key].as_str().is_some_and(|id| removed.contains(id)))
        });
    }
}

fn source_projects(
    home: &Path,
    protected: &Bindings,
    mut before_filter: impl FnMut(&Value),
) -> Result<Vec<Value>, String> {
    // Include assistant-created conversations reserved in the state sidecar.
    // Listing a backup must not run the normal project deletion cleanup.
    let mut items = projects::read_from(&home.join(CATALOG))?;
    let metadata = crate::meta::read_state_from(&home.join("echoagent-state.json"), false)?;
    projects::add_unlisted_conversations(&mut items, &metadata);
    items.retain(|p| p["originShared"].is_null());
    for p in &mut items {
        before_filter(p);
        retain_links(p, |key, r| {
            if let Some(s) = r["sessionId"].as_str() {
                if protected.contains_key(s) {
                    return true;
                }
                if uuid::Uuid::parse_str(s).is_ok()
                    && home
                        .join("project-sessions")
                        .join(format!("{s}.json"))
                        .try_exists()
                        .unwrap_or(true)
                {
                    return false;
                }
            }
            if key == "conversations" {
                r["originShared"].is_null()
                    && r["sessionId"]
                        .as_str()
                        .is_some_and(|s| matches!(crate::org::project_binding(s), Ok(None)))
            } else {
                projects::local_project_chat_task(r)
            }
        });
        // These legacy references are not retained in the archive schema, so
        // they would otherwise escape filtering when the two layers split.
        if let Some(events) = p.get_mut("activity").and_then(Value::as_array_mut) {
            events.retain(|event| {
                !["sourceSessionId", "sessionId"].iter().any(|key| {
                    event[*key]
                        .as_str()
                        .is_some_and(|s| protected.contains_key(s))
                })
            });
        }
    }
    Ok(items)
}

fn local_discussion(home: &Path, project: &Value) -> Result<Option<Connection>, String> {
    // SQLite's NOFOLLOW also rejects aliases in parent directories, such as
    // /var on macOS. Resolve the managed directories before opening the file.
    let dir = match paths::canonical_managed_dir(&home.join("projects"))
        .and_then(|root| paths::canonical_managed_dir(&root.join(id(project))))
    {
        Ok(dir) => dir,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(error(e)),
    };
    let path = dir.join("conversation.sqlite");
    let meta = match fs::symlink_metadata(&path) {
        Ok(m) => m,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(error(e)),
    };
    if !meta.is_file() || paths::is_link_or_reparse_point(&meta) {
        return Err("项目讨论必须是本机普通文件".into());
    }
    let db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )
    .map_err(error)?;
    Ok(Some(db))
}

fn has_discussion(home: &Path, project: &Value) -> Result<bool, String> {
    if rows(project, "activity").iter().any(|a| {
        a["kind"] == "comment"
            && a["content"]
                .as_str()
                .is_some_and(|text| !text.trim().is_empty())
    }) {
        return Ok(true);
    }
    match local_discussion(home, project)? {
        Some(db) => db
            .query_row("SELECT EXISTS(SELECT 1 FROM messages)", [], |row| {
                row.get(0)
            })
            .map_err(error),
        None => Ok(false),
    }
}

#[cfg(test)]
pub(super) fn list(home: &Path, excluded: &HashSet<String>) -> Result<Vec<Project>, String> {
    list_including(home, excluded, &Bindings::new())
}

pub(super) fn list_including(
    home: &Path,
    organization_sessions: &HashSet<String>,
    protected: &Bindings,
) -> Result<Vec<Project>, String> {
    let mut excluded = HashMap::new();
    // Each task can occur under both conversations and tasks. Count once,
    // before organization links are stripped from the portable projection.
    source_projects(home, protected, |p| {
        if !organization_sessions.is_empty() {
            let count = sessions(p)
                .iter()
                .filter(|s| organization_sessions.contains(*s))
                .count();
            excluded.insert(id(p).to_owned(), count);
        }
    })?
    .iter()
    .map(|p| {
        Ok(Project {
            id: id(p).to_owned(),
            name: p["name"].as_str().unwrap_or_default().to_owned(),
            session_ids: sessions(p),
            excluded_organization_tasks: excluded.get(id(p)).copied().unwrap_or_default(),
            has_discussion: has_discussion(home, p)?,
        })
    })
    .collect()
}

fn discussion_digest(
    home: &Path,
    project: &Value,
    full: bool,
    output: impl Write,
    mut limit: usize,
) -> Result<String, String> {
    let db = local_discussion(home, project)?;
    let mut hash = Sha256::new();
    let mut writer = BufWriter::new(output);
    let mut bytes = 0;
    project_chat::visit_backup_messages(db.as_ref(), project, full, |root, message| {
        if limit == 0 {
            return Ok(());
        }
        limit -= 1;
        let mut line = serde_json::to_vec(&(root, message)).map_err(error)?;
        line.push(b'\n');
        bytes += line.len() as u64;
        if line.len() as u64 > MAX_LINE || bytes > super::MAX_TOTAL {
            return Err("项目讨论超出备份大小上限".into());
        }
        hash.update(&line);
        writer.write_all(&line).map_err(error)
    })?;
    writer.flush().map_err(error)?;
    Ok(format!("{:x}", hash.finalize()))
}

fn restore_discussion(path: &Path, db: &mut Connection) -> Result<(String, usize), String> {
    let mut reader = BufReader::new(shell_fs::open_regular_file_no_follow(path)?);
    let mut hash = Sha256::new();
    let tx = db.transaction().map_err(error)?;
    let mut line = Vec::new();
    let mut count = 0;
    loop {
        line.clear();
        if reader
            .by_ref()
            .take(MAX_LINE + 1)
            .read_until(b'\n', &mut line)
            .map_err(error)?
            == 0
        {
            break;
        }
        if line.len() as u64 > MAX_LINE {
            return Err("备份中的项目讨论单条消息过长".into());
        }
        let (root, message): (String, project_chat::Message) =
            serde_json::from_slice(&line).map_err(error)?;
        project_chat::restore_backup_message(&tx, &root, &message)?;
        hash.update(&line);
        count += 1;
    }
    if count == 0 {
        return Err("备份中的项目讨论为空".into());
    }
    tx.commit().map_err(error)?;
    Ok((format!("{:x}", hash.finalize()), count))
}

fn fields(value: &Value, names: &[&str]) -> Value {
    Value::Object(
        names
            .iter()
            .filter_map(|&name| {
                let v = value.get(name)?;
                let valid = match name {
                    "sizeBytes" | "version" => v.is_u64(),
                    "sessionArchived" => v.is_boolean(),
                    _ => v.is_string(),
                };
                valid.then(|| (name.to_owned(), v.clone()))
            })
            .collect(),
    )
}

// A full personal backup preserves data references, never access grants or remote request IDs.
fn assignment_fields(row: &Value, item: &mut Value) {
    for key in [
        "assignmentId",
        "assignmentItemId",
        "dueAt",
        "expectedOutputs",
        "submittedAt",
        "sourceAuthorId",
        "sourceAuthorName",
    ] {
        if let Some(text) = row[key].as_str() {
            item[key] = json!(text);
        }
    }
    for key in ["creatorId", "assigneeId", "reviewerId"] {
        if row[key] == "self" {
            item[key] = json!("self");
        }
    }
    if matches!(row["executor"].as_str(), Some("human" | "echo")) {
        item["executor"] = row["executor"].clone();
    }
    for key in [
        "sourceMessageIds",
        "dependencyIds",
        "expertIds",
        "collaboratorIds",
    ] {
        if let Some(values) = row[key]
            .as_array()
            .filter(|v| v.iter().all(Value::is_string))
        {
            item[key] = json!(values);
        }
    }
    let document = |v: &Value| fields(v, &["id", "title", "version"]);
    if row["delivery"]["id"].is_string() && row["delivery"]["title"].is_string() {
        item["delivery"] = document(&row["delivery"]);
    }
    if let Some(inputs) = row["inputResources"].as_array() {
        item["inputResources"] = Value::Array(
            inputs
                .iter()
                .filter(|v| v["id"].is_string() && v["title"].is_string())
                .map(document)
                .collect(),
        );
        if let Some(revisions) = row["inputRevisions"].as_object() {
            item["inputRevisions"] = Value::Object(
                revisions
                    .iter()
                    .filter(|(k, v)| v.is_string() && inputs.iter().any(|r| id(r) == k.as_str()))
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect(),
            );
        }
    }
    if let Some(inputs) = row["executionInputs"].as_array() {
        item["executionInputs"] = Value::Array(
            inputs
                .iter()
                .filter(|v| v["id"].is_string() && v["title"].is_string())
                .map(|v| fields(v, &["id", "title", "version", "fileRevision"]))
                .collect(),
        );
    }
    if let Some(references) = row["sourceReferenceIds"].as_array() {
        item["sourceReferenceIds"] = Value::Array(
            references
                .iter()
                .filter(|v| {
                    matches!(
                        v["kind"].as_str(),
                        Some("message" | "decision" | "task" | "document")
                    ) && v["id"].is_string()
                        && v["title"].is_string()
                })
                .map(|v| fields(v, &["kind", "id", "title"]))
                .collect(),
        );
    }
    if let Some(history) = row["reviewHistory"].as_array() {
        item["reviewHistory"] = Value::Array(
            history
                .iter()
                .filter_map(|v| {
                    let ids = v["assetIds"].as_array()?;
                    if !ids.iter().all(Value::is_string)
                        || !v["at"].is_string()
                        || !matches!(
                            v["action"].as_str(),
                            Some("submitted" | "accepted" | "returned")
                        )
                    {
                        return None;
                    }
                    let mut review = fields(v, &["at", "action", "note"]);
                    review["assetIds"] = json!(ids);
                    Some(review)
                })
                .collect(),
        );
    }
}

/// Applying the same projection at both ends stops a crafted archive from
/// registering automation IDs, device paths or links to organization records.
fn projection(p: &Value, selected: Option<&HashSet<&str>>, full: bool, discussion: bool) -> Value {
    let mut out = fields(p, &["id", "name", "createdAt"]);
    out["fullProject"] = json!(full);
    out["hasDiscussion"] = json!(discussion);
    out["needsWorkspaceLink"] = json!(p["needsWorkspaceLink"] == true);
    out["schemaVersion"] = json!(3);
    for key in LINKS {
        let mut records = Vec::new();
        for row in rows(p, key) {
            let include = match row["sessionId"].as_str() {
                Some(session) => selected.is_none_or(|ids| ids.contains(session)),
                None => full && key != "conversations",
            };
            if !include {
                continue;
            }
            let mut item = fields(row, &["sessionId", "title", "createdAt", "modelId"]);
            if key == "conversations" {
                for k in ["archived", "projectWeeklyReport"] {
                    if row[k] == true {
                        item[k] = json!(true);
                    }
                }
            } else {
                let details = fields(
                    row,
                    &[
                        "id",
                        "description",
                        "acceptance",
                        "status",
                        "source",
                        "acceptedAt",
                        "reviewNote",
                        "returnedAt",
                        "sessionArchived",
                        "sourceMessageId",
                    ],
                );
                if let (Some(obj), Value::Object(extra)) = (item.as_object_mut(), details) {
                    obj.extend(extra);
                }
                if full && key == "tasks" && row["originShared"].is_null() {
                    assignment_fields(row, &mut item);
                }
                item["scope"] = json!("personal");
                item["localTaskSource"] = json!(true);
            }
            records.push(item);
        }
        out[key] = Value::Array(records);
    }
    out["assets"] = json!([]);
    if full {
        for key in ["description", "instructions", "defaultModelId"] {
            if let Some(s) = p[key].as_str() {
                out[key] = json!(s);
            }
        }
        out["decisions"] = Value::Array(
            rows(p, "decisions")
                .iter()
                .map(|r| {
                    fields(
                        r,
                        &[
                            "id",
                            "content",
                            "rationale",
                            "status",
                            "createdAt",
                            "updatedAt",
                            "sourceMessageId",
                            "sourceTaskId",
                        ],
                    )
                })
                .collect(),
        );
        // Old comments are already projected into the discussion transcript.
        out["activity"] = Value::Array(
            rows(p, "activity")
                .iter()
                .filter(|r| r["kind"] != "comment")
                .map(|r| fields(r, &["id", "content", "createdAt", "kind", "resourceId"]))
                .collect(),
        );
        out["assets"] = Value::Array(
            rows(p, "assets")
                .iter()
                .filter(|asset| {
                    asset["kind"] == "file"
                        && (selected.is_none()
                            || (asset["path"].is_string()
                                && projects::local_project_chat_asset(asset)))
                })
                .map(|asset| {
                    fields(
                        asset,
                        &[
                            "id",
                            "name",
                            "kind",
                            "ext",
                            "sizeBytes",
                            "updatedAt",
                            "sizeLabel",
                            "purpose",
                            "sha256",
                            "fileRevision",
                        ],
                    )
                })
                .collect(),
        );
    }
    out
}

fn asset_path(home: &Path, project: &Value, asset: &Value) -> Result<PathBuf, String> {
    let root = home.join("projects");
    let dir = root.join(id(project));
    paths::canonical_managed_dir(&root).map_err(error)?;
    paths::canonical_managed_dir(&dir).map_err(error)?;
    let assets = paths::canonical_managed_dir(&dir.join("assets")).map_err(error)?;
    let file = rows(project, "assets")
        .iter()
        .find(|a| a["id"] == asset["id"] && projects::local_project_chat_asset(a))
        .and_then(|a| a["path"].as_str())
        .ok_or("备份的项目资料已不可用")?;
    let path = Path::new(file);
    let meta = fs::symlink_metadata(path).map_err(error)?;
    if !meta.is_file()
        || paths::is_link_or_reparse_point(&meta)
        || path.canonicalize().map_err(error)?.parent() != Some(&assets)
    {
        return Err("项目资料必须是本机项目目录内的普通文件".into());
    }
    Ok(path.to_owned())
}

fn copy_asset(path: &Path, out: impl Write, limit: u64) -> Result<(u64, String), String> {
    super::copy_hash(
        shell_fs::open_regular_file_no_follow(path)?,
        out,
        limit.min(MAX_ASSET),
    )
}

#[cfg(test)]
pub(super) fn export(
    home: &Path,
    stage: &Path,
    ids: &[String],
    discussions: &[String],
    selected: &[String],
    available: &HashSet<String>,
) -> Result<(), String> {
    export_including(
        home,
        stage,
        ids,
        discussions,
        selected,
        available,
        &Bindings::new(),
    )
}

pub(super) fn export_including(
    home: &Path,
    stage: &Path,
    project_ids: &[String],
    discussions: &[String],
    sessions_selected: &[String],
    available_sessions: &HashSet<String>,
    protected: &Bindings,
) -> Result<(), String> {
    // Linked side chats travel with their parent. They are not a second
    // top-level task even if the native sidecar knows their project.
    let selected: HashSet<_> = sessions_selected
        .iter()
        .filter(|id| available_sessions.contains(*id))
        .map(String::as_str)
        .collect();
    let mut archive = Vec::new();
    let mut remaining = super::MAX_TOTAL;
    let mut wanted: HashSet<_> = project_ids.iter().map(String::as_str).collect();
    if discussions.iter().any(|id| !wanted.contains(id.as_str())) {
        return Err("所选讨论不属于备份项目".into());
    }
    for p in source_projects(home, protected, |_| {})? {
        let pid = id(&p);
        if !wanted.remove(pid) {
            continue;
        }
        let discussion = discussions.iter().any(|d| d == pid);
        // A deleted task may leave a stale catalogue reference. Only records
        // present in the same history snapshot can be selected by the user.
        let full = (discussion || !has_discussion(home, &p)?)
            && sessions(&p)
                .iter()
                .filter(|s| available_sessions.contains(*s))
                .all(|s| selected.contains(s.as_str()));
        let mut item = projection(&p, Some(&selected), full, discussion);
        if !full && !discussion && sessions(&item).is_empty() {
            return Err("项目所选内容已变更，请重新选择".into());
        }
        if let Some(cwd) = p["cwd"].as_str().filter(|v| !v.is_empty()) {
            let base = if home == paths::echo_agent_home_dir() {
                paths::default_workspace_dir()?
            } else {
                home.join("workspaces").join("default")
            };
            let managed = base.join("Projects").join(pid);
            if Path::new(cwd) != managed {
                item["needsWorkspaceLink"] = json!(true);
            }
        }
        let root = stage.join("projects").join(pid);
        if discussion {
            fs::create_dir_all(&root).map_err(error)?;
            let path = root.join("discussion.jsonl");
            discussion_digest(
                home,
                &p,
                full,
                File::create_new(&path).map_err(error)?,
                usize::MAX,
            )?;
            let size = fs::metadata(path).map_err(error)?.len();
            if size == 0 {
                return Err("所选讨论已不存在，请重新选择".into());
            }
            remaining = remaining.checked_sub(size).ok_or("项目备份超过大小上限")?;
        }
        if let Some(assets) = item["assets"].as_array_mut().filter(|a| !a.is_empty()) {
            let dir = root.join("assets");
            fs::create_dir_all(&dir).map_err(error)?;
            for (index, asset) in assets.iter_mut().enumerate() {
                let src = asset_path(home, &p, asset)?;
                let dest = File::create_new(dir.join(format!("{index}.bin"))).map_err(error)?;
                let (size, digest) = copy_asset(&src, dest, remaining)?;
                remaining -= size;
                asset["sizeBytes"] = json!(size);
                asset["sha256"] = json!(digest);
            }
        }
        validate_item(&item)?;
        archive.push(item);
    }
    if !wanted.is_empty() {
        return Err("所选项目已不存在，请重新选择".into());
    }
    projects::write_to(&stage.join("projects.json"), &archive)
}

/// Only the encrypted layer gets a project index containing organization links.
/// The public index can still be used independently, before sign-in.
pub(super) fn split_index(
    stage: &Path,
    private: &Path,
    protected: &Bindings,
) -> Result<(), String> {
    let index = stage.join("projects.json");
    let mut public = projects::read_from(&index)?;
    projects::write_to(&private.join("projects.json"), &public)?;
    public.retain_mut(|p| {
        let had_organization = sessions(p).iter().any(|s| protected.contains_key(s));
        retain_links(p, |_, r| {
            !r["sessionId"]
                .as_str()
                .is_some_and(|id| protected.contains_key(id))
        });
        // A project containing only protected work must not appear as an
        // empty, importable personal project before it is unlocked.
        !had_organization
            || p["hasDiscussion"] == true
            || LINKS
                .into_iter()
                .chain(["assets", "decisions", "activity"])
                .any(|k| !rows(p, k).is_empty())
    });
    projects::write_to(&index, &public)
}

// Build the sharing fields from reauthorized bindings only, never from arbitrary
// project JSON in a ZIP. Legacy tasks can have scope=personal and still be bound.
fn restore_organization_links(
    p: &mut Value,
    protected: &Bindings,
    owners: &HashMap<String, String>,
) -> Result<(), String> {
    let mut shared = serde_json::Map::new();
    for key in LINKS {
        let Some(rows) = p[key].as_array_mut() else {
            continue;
        };
        for row in rows {
            let Some(s) = row["sessionId"].as_str() else {
                continue;
            };
            let Some(b) = protected.get(s) else {
                continue;
            };
            let project = json!(b.project_id);
            if !owners.contains_key(s)
                && shared
                    .insert(b.account_id.clone(), project.clone())
                    .is_some_and(|old| old != project)
            {
                return Err("一个本机项目包含冲突的组织项目关联".into());
            }
            let mut origin = json!({"account": b.account_id, "projectId": b.project_id});
            if let Some(task) = &b.task_id {
                origin["taskId"] = json!(task);
                if key != "conversations" {
                    row["sharedTasks"] =
                        json!({(b.account_id.clone()): {"projectId": b.project_id, "taskId":task}});
                }
            }
            row["originShared"] = origin;
            if let Some(obj) = row.as_object_mut() {
                obj.remove("localTaskSource");
            }
        }
    }
    if !shared.is_empty() {
        p["sharedProjects"] = Value::Object(shared);
    }
    Ok(())
}

/// Refuse surplus files too: an archive cannot smuggle unselected data into a
/// project, or provide another project's assets by a relative path.
fn validate_files(stage: &Path, items: &[Value]) -> Result<(), String> {
    let mut paths = HashSet::new();
    for p in items {
        let root = stage.join("projects").join(id(p));
        if p["hasDiscussion"] == true {
            paths.insert(root.join("discussion.jsonl"));
        }
        for i in 0..rows(p, "assets").len() {
            paths.insert(root.join("assets").join(format!("{i}.bin")));
        }
    }
    let projects_dir = stage.join("projects");
    if projects_dir.try_exists().map_err(error)? {
        for e in walkdir::WalkDir::new(projects_dir).follow_root_links(false) {
            let e = e.map_err(error)?;
            let metadata = fs::symlink_metadata(e.path()).map_err(error)?;
            if paths::is_link_or_reparse_point(&metadata)
                || !metadata.is_dir() && (!metadata.is_file() || !paths.remove(e.path()))
            {
                return Err("备份中包含未登记的项目文件".into());
            }
        }
    }
    if !paths.is_empty() {
        return Err("备份缺少项目资料或讨论文件".into());
    }
    Ok(())
}

fn validate_item(p: &Value) -> Result<(), String> {
    let full = p["fullProject"] == true;
    let discussion = p["hasDiscussion"] == true;
    if projection(p, None, full, discussion) != *p
        || (!full && !discussion && sessions(p).is_empty())
    {
        return Err("备份中包含无效的项目字段或空选择".into());
    }
    for key in LINKS {
        let mut seen = HashSet::new();
        for r in rows(p, key) {
            if !r["title"].is_string()
                || key != "conversations" && id(r).is_empty()
                || r["sessionId"]
                    .as_str()
                    .is_some_and(|s| s.is_empty() || !seen.insert(s))
            {
                return Err("备份中包含无效的项目任务或对话".into());
            }
        }
    }
    let mut seen = HashSet::new();
    for a in rows(p, "assets") {
        if id(a).is_empty()
            || !seen.insert(id(a))
            || !a["name"].as_str().is_some_and(|s| !s.is_empty())
        {
            return Err("备份中包含无效的项目资料".into());
        }
    }
    Ok(())
}

fn check_asset(asset: &Value, path: &Path, output: impl Write) -> Result<(), String> {
    let (bytes, hash) = copy_asset(path, output, MAX_ASSET)?;
    if asset["sha256"] != hash || asset["sizeBytes"] != bytes {
        return Err("项目资料校验失败，文件内容已变化".into());
    }
    Ok(())
}

fn same_assets(home: &Path, local: &Value, imported: &Value) -> bool {
    rows(imported, "assets").iter().all(|item| {
        asset_path(home, local, item)
            .and_then(|file| check_asset(item, &file, io::sink()))
            .is_ok()
    })
}

fn remap_links(
    p: &mut Value,
    map: &HashMap<String, String>,
    owners: &HashMap<String, String>,
    target: &str,
) -> Result<(), String> {
    for key in LINKS {
        let rows = p[key].as_array_mut().ok_or("项目对话列表无效")?;
        for row in rows.iter_mut() {
            if let Some(s) = row["sessionId"].as_str() {
                let mapped = map.get(s).ok_or("项目引用了备份以外的会话")?;
                row["sessionId"] = json!(mapped);
            }
        }
        // A duplicate already attached to another project stays with its owner.
        rows.retain(|row| {
            row["sessionId"]
                .as_str()
                .and_then(|s| owners.get(s))
                .is_none_or(|v| v == target)
        });
    }
    Ok(())
}

fn extend_links(local: &mut Value, imported: &Value) -> Result<(), String> {
    for key in LINKS {
        let mut seen: HashSet<_> = rows(local, key)
            .iter()
            .filter_map(|n| n["sessionId"].as_str().map(str::to_owned))
            .collect();
        let mut seen_ids: HashSet<_> = rows(local, key).iter().map(|r| id(r).to_owned()).collect();
        for row in rows(imported, key) {
            let mut row = row.clone();
            if let Some(s) = row["sessionId"].as_str() {
                if !seen.insert(s.to_owned()) {
                    continue;
                }
                if key != "conversations" && !seen_ids.insert(id(&row).to_owned()) {
                    row["id"] = json!(uuid::Uuid::now_v7().to_string());
                }
            } else if !seen_ids.insert(id(&row).to_owned()) {
                continue;
            }
            if local[key].is_null() {
                local[key] = json!([]);
            }
            local[key]
                .as_array_mut()
                .ok_or("本机项目任务格式无效")?
                .push(row);
        }
    }
    Ok(())
}

// Carry the original project's identity through successive device transfers,
// but allocate a fresh local suffix for every genuine conflict. This also
// recognizes a backup exported from the new computer on its way back.
fn project_prefix(source: &str) -> String {
    if let Some((key, suffix)) = source
        .strip_prefix("import-")
        .and_then(|s| s.split_once('-'))
    {
        if key.len() == 24
            && key.bytes().all(|b| b.is_ascii_hexdigit())
            && suffix.len() == 32
            && uuid::Uuid::parse_str(suffix).is_ok()
        {
            return format!("import-{key}-");
        }
    }
    let hash = format!("{:x}", Sha256::digest(source.as_bytes()));
    format!("import-{hash:.24}-")
}

#[cfg(test)]
pub(super) fn plan(
    home: &Path,
    stage: &Path,
    session_map: &HashMap<String, String>,
) -> Result<Plan, String> {
    plan_including(home, stage, session_map, &Bindings::new())
}

pub(super) fn plan_including(
    home: &Path,
    stage: &Path,
    session_map: &HashMap<String, String>,
    protected: &Bindings,
) -> Result<Plan, String> {
    let file = stage.join("projects.json");
    if !file.is_file() {
        return Err("备份缺少项目目录".into());
    }
    let incoming = projects::read_from(&file)?;
    validate_files(stage, &incoming)?;
    let original = projects::read_from(&home.join(CATALOG))?;
    let mapped_bindings: Bindings = protected
        .iter()
        .filter_map(|(id, b)| {
            session_map
                .get(id)
                .map(|mapped| (mapped.clone(), b.clone()))
        })
        .collect();
    let owners = original
        .iter()
        .flat_map(|p| sessions(p).into_iter().map(move |s| (s, id(p).to_owned())))
        .collect::<HashMap<_, _>>();
    let mut plan = Plan {
        projects: original.clone(),
        original,
        ..Default::default()
    };
    for mut item in incoming {
        validate_item(&item)?;
        let source = id(&item).to_owned();
        let full = item["fullProject"] == true;
        let root = stage.join("projects").join(&source);
        let discussion = if item["hasDiscussion"] == true {
            let dir = tempfile::tempdir().map_err(error)?;
            let mut db = project_chat::open(&dir.path().join("conversation.sqlite"))?;
            let digest = restore_discussion(&root.join("discussion.jsonl"), &mut db)?;
            drop(db);
            Some((dir, digest))
        } else {
            None
        };
        for (i, asset) in rows(&item, "assets").iter().enumerate() {
            check_asset(
                asset,
                &root.join("assets").join(format!("{i}.bin")),
                io::sink(),
            )?;
        }
        let prefix = project_prefix(&source);
        let mut matching = None;
        for (index, local) in plan.original.iter().enumerate() {
            if !local["originShared"].is_null()
                || local["createdAt"] != item["createdAt"]
                || project_prefix(id(local)) != prefix
            {
                continue;
            }
            // Local messages appended after migration must not turn an older
            // copy of the same discussion into a second project.
            if let Some((_, (digest, count))) = &discussion {
                if discussion_digest(home, local, full, io::sink(), *count)? != *digest {
                    continue;
                }
            }
            if !same_assets(home, local, &item) {
                continue;
            }
            matching = Some(index);
            break;
        }
        let target = matching
            .map(|i| id(&plan.original[i]).to_owned())
            .unwrap_or_else(|| format!("{prefix}{}", uuid::Uuid::now_v7().simple()));
        for source_session in sessions(&item) {
            let mapped = session_map
                .get(&source_session)
                .ok_or("项目引用了备份以外的会话")?;
            let owner = owners.get(mapped).unwrap_or(&target);
            if plan
                .session_projects
                .insert(source_session, owner.clone())
                .is_some()
            {
                return Err("同一会话关联了多个备份项目".into());
            }
        }
        remap_links(&mut item, session_map, &owners, &target)?;
        restore_organization_links(&mut item, &mapped_bindings, &owners)?;
        if let Some(index) = matching {
            if discussion.is_some() {
                plan.skipped_discussions += 1;
            }
            let local = &mut plan.projects[index];
            if let Some(shared) = item["sharedProjects"].as_object() {
                if !local["sharedProjects"].is_null() && !local["sharedProjects"].is_object() {
                    return Err("本机项目的组织关联格式无效，未更改本机记录".into());
                }
                for (account, project) in shared {
                    if !local["sharedProjects"][account].is_null()
                        && local["sharedProjects"][account] != *project
                    {
                        return Err("本机项目已关联其他组织项目，未更改本机记录".into());
                    }
                    local["sharedProjects"][account] = project.clone();
                }
            }
            extend_links(local, &item)?;
        } else {
            if discussion.is_some() {
                if plan.added_discussions == 0 {
                    plan.first_project = Some(target.clone());
                }
                plan.added_discussions += 1;
            }
            item["id"] = json!(target);
            let obj = item.as_object_mut().ok_or("项目格式无效")?;
            obj.remove("fullProject");
            obj.remove("hasDiscussion");
            plan.additions
                .push((source.clone(), plan.projects.len(), discussion.map(|d| d.0)));
            plan.projects.push(item);
        }
        // Use the actual destination id. A repeated import may refer to an
        // existing project whose folder was already linked on this device.
        let local = &plan.projects[matching.unwrap_or(plan.projects.len() - 1)];
        if local["needsWorkspaceLink"] == true {
            plan.pending_folders.push(PendingFolder {
                id: target.clone(),
                name: local["name"].as_str().unwrap_or_default().to_owned(),
            });
        }
        plan.first_project.get_or_insert_with(|| target.clone());
        plan.project_map.insert(source, target);
    }
    projects::validate(&plan.projects)?;
    Ok(plan)
}

fn new_project_data(home: &Path, project_id: &str) -> Result<PathBuf, String> {
    let projects = home.join("projects");
    fs::create_dir_all(&projects).map_err(error)?;
    let projects = paths::canonical_managed_dir(&projects).map_err(error)?;
    paths::harden_private_dir(&projects)?;
    let dir = projects.join(project_id);
    fs::create_dir(&dir).map_err(error)?;
    Ok(dir)
}

fn restore_assets(stage: &Path, root: &Path, project: &mut Value) -> Result<(), String> {
    let assets = project["assets"].as_array_mut().ok_or("项目资料列表无效")?;
    if assets.is_empty() {
        return Ok(());
    }
    let dest = root.join("assets");
    fs::create_dir(&dest).map_err(error)?;
    paths::harden_private_dir(&dest)?;
    for (index, asset) in assets.iter_mut().enumerate() {
        // Imported display names never select output paths. Use an app-owned
        // basename and keep a simple extension for file type detection.
        let ext = Path::new(asset["name"].as_str().unwrap_or_default())
            .extension()
            .and_then(|s| s.to_str())
            .filter(|s| s.len() <= 20 && s.bytes().all(|b| b.is_ascii_alphanumeric()));
        let file = dest.join(match ext {
            Some(ext) => format!("document-{index}.{ext}"),
            None => format!("document-{index}"),
        });
        let output = File::create_new(&file).map_err(error)?;
        check_asset(
            asset,
            &stage.join("assets").join(format!("{index}.bin")),
            &output,
        )?;
        output.sync_all().map_err(error)?;
        paths::harden_private_file(&file)?;
        asset["path"] = json!(file.to_string_lossy());
        asset["localDocumentSource"] = json!(true);
        if let Some(obj) = asset.as_object_mut() {
            obj.remove("sha256");
        }
    }
    Ok(())
}

pub(super) fn apply(home: &Path, stage: &Path, mut plan: Plan, base: &Path) -> Result<(), String> {
    let _guard = projects::access().lock().map_err(|_| "项目存储锁已损坏")?;
    let catalog = home.join(CATALOG);
    if projects::read_from(&catalog)? != plan.original {
        return Err("本机项目已变更，请重新预览备份".into());
    }
    if plan.original == plan.projects {
        return Ok(());
    }
    let mut private_dirs = Vec::new();
    let mut workspaces = Vec::new();
    let result = (|| {
        for (source, index, db) in &plan.additions {
            let project = &mut plan.projects[*index];
            let pid = id(project).to_owned();
            // A session may already have allocated this exact destination as
            // its working directory during the same import transaction.
            let exists = base
                .join("Projects")
                .join(&pid)
                .try_exists()
                .map_err(error)?;
            let cwd = crate::session_workspace::prepare_project_directory(base, &pid)?;
            project["cwd"] = json!(cwd.to_string_lossy());
            if !exists {
                workspaces.push(cwd);
            }
            if db.is_none() && rows(project, "assets").is_empty() {
                continue;
            }
            let directory = new_project_data(home, &pid)?;
            private_dirs.push(directory.clone());
            paths::harden_private_dir(&directory)?;
            if let Some(temp) = db {
                let dest = directory.join("conversation.sqlite");
                let mut output = File::create_new(&dest).map_err(error)?;
                let mut input =
                    File::open(temp.path().join("conversation.sqlite")).map_err(error)?;
                io::copy(&mut input, &mut output).map_err(error)?;
                output.sync_all().map_err(error)?;
                paths::harden_private_file(&dest)?;
            }
            restore_assets(&stage.join("projects").join(source), &directory, project)?;
        }
        // Publish only after every new private directory is complete.
        projects::write_to(&catalog, &plan.projects)
    })();
    if result.is_err() {
        for path in private_dirs {
            let _ = fs::remove_dir_all(path);
        }
        for path in workspaces {
            let _ = fs::remove_dir(path);
        }
    }
    result
}

pub(super) fn relink(home: &Path, project_id: &str, cwd: &Path) -> Result<(), String> {
    let _guard = projects::access().lock().map_err(|_| "项目存储锁已损坏")?;
    let catalog = home.join(CATALOG);
    let mut projects = projects::read_from(&catalog)?;
    let project = projects
        .iter_mut()
        .find(|p| id(p) == project_id)
        .ok_or("待关联的项目已不存在")?;
    if project["needsWorkspaceLink"] != true || !cwd.is_dir() {
        return Err("该项目不需要重新关联，或所选文件夹不可用".into());
    }
    project["cwd"] = json!(cwd.to_string_lossy());
    project["needsWorkspaceLink"] = json!(false);
    projects::write_to(&catalog, &projects)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(home: &Path) {
        let dir = home.join("projects/website");
        fs::create_dir_all(dir.join("assets")).unwrap();
        let asset = dir.join("assets/note.txt");
        fs::write(&asset, "project material").unwrap();
        let p = json!({
            "id":"website","name":"官网改版","createdAt":"2026-01-01T00:00:00Z",
            "cwd":"D:/old-computer/private-folder","instructions":"whole project only",
            "sharedProjects":{"org-secret":"remote-id"},"automationIds":["schedule-id"],
            "tasks":[
                {"id":"draft","title":"首页调整","sessionId":"s1","status":"pending",
                 "sourceMessageIds":["msg-1"],"dependencyIds":["waiting"],"assignmentId":"plan",
                 "inputResources":[{"id":"one","title":"note.txt","path":"old-computer"}],
                 "inputRevisions":{"one":"rev1"},"executor":"echo",
                 "reviewHistory":[{"at":"2026-01-01T00:00:00Z","action":"returned","assetIds":["one"]}]},
                {"id":"waiting","title":"unassigned","status":"pending"},
                {"id":"remote","title":"secret-task","scope":"shared","sessionId":"s3"}
            ],
            "conversations":[
                {"title":"首页调整","sessionId":"s1","archived":true},
                {"title":"用户访谈","sessionId":"s2"},
                {"title":"org-only","sessionId":"s3","originShared":{"account":"secret"}}
            ],
            "activity":[{"id":"note","kind":"comment","content":"legacy discussion"}],
            "assets":[
                {"id":"one","path":asset,"kind":"file","name":"note.txt"},
                {"id":"shared","originShared":{"account":"secret"},"path":"missing","name":"hidden","kind":"file"}
            ]
        });
        projects::write_to(&home.join(CATALOG), &[p]).unwrap();
        let db = project_chat::open(&dir.join("conversation.sqlite")).unwrap();
        let payload = json!({
            "id":"msg-1","sequence":0,"author":{"id":"self","name":"我","kind":"human"},
            "text":"current discussion","createdAt":123,"collaboration":{"groupId":"not-portable"}
        });
        db.execute(
            "INSERT INTO messages(id,author_id,root_id,text,payload)
            VALUES ('msg-1','self','msg-1','current discussion',?1)",
            [payload.to_string()],
        )
        .unwrap();
        db.execute(
            "INSERT INTO replies(message_id,input,state) VALUES ('msg-1','{}','queued')",
            [],
        )
        .unwrap();
    }

    fn fixture() -> (tempfile::TempDir, tempfile::TempDir, tempfile::TempDir) {
        let source = tempfile::tempdir().unwrap();
        let stage = tempfile::tempdir().unwrap();
        let target = tempfile::tempdir().unwrap();
        sample(source.path());
        (source, stage, target)
    }

    fn mapping() -> HashMap<String, String> {
        HashMap::from([("s1".into(), "new1".into()), ("s2".into(), "new2".into())])
    }

    fn available() -> HashSet<String> {
        mapping().into_keys().collect()
    }

    // Match an isolated desktop profile. On case-insensitive filesystems
    // using home itself would alias the writable Projects/ workspace with
    // the private projects/ directory containing the database and assets.
    fn workspace(home: &Path) -> PathBuf {
        let base = home.join("workspaces/default");
        fs::create_dir_all(&base).unwrap();
        base
    }

    #[cfg(unix)]
    #[test]
    fn discussion_accepts_a_data_home_alias_and_rejects_a_database_symlink() {
        use std::os::unix::fs::symlink;

        let container = tempfile::tempdir().unwrap();
        let home = container.path().join("home");
        let alias = container.path().join("alias");
        sample(&home);
        symlink(&home, &alias).unwrap();
        let project = json!({"id": "website"});
        assert!(local_discussion(&alias, &project).unwrap().is_some());

        let database = home.join("projects/website/conversation.sqlite");
        let moved = database.with_file_name("other.sqlite");
        fs::rename(&database, &moved).unwrap();
        symlink(&moved, &database).unwrap();
        assert!(local_discussion(&alias, &project).is_err());
    }

    #[test]
    fn full_project_roundtrip_only_restores_local_history() {
        let (src, stage, target) = fixture();
        let (src, stage, home) = (src.path(), stage.path(), target.path());
        let projects = list(src, &HashSet::new()).unwrap();
        assert_eq!(projects.len(), 1);
        assert_eq!(projects[0].session_ids, ["s1", "s2"]);
        assert!(projects[0].has_discussion);
        let ids = ["website".to_owned()];
        export(
            src,
            stage,
            &ids,
            &ids,
            &projects[0].session_ids,
            &available(),
        )
        .unwrap();
        let data = fs::read_to_string(stage.join("projects.json")).unwrap();
        for omitted in [
            "org-secret",
            "schedule-id",
            "secret-task",
            "org-only",
            "old-computer",
            "hidden",
        ] {
            assert!(!data.contains(omitted));
        }
        let transcript =
            fs::read_to_string(stage.join("projects/website/discussion.jsonl")).unwrap();
        assert!(transcript.contains("legacy discussion"));
        assert!(transcript.contains("current discussion"));
        assert!(!transcript.contains("not-portable"));
        let prepared = plan(home, stage, &mapping()).unwrap();
        assert_eq!(prepared.added_discussions, 1);
        assert_eq!(prepared.missing_names(), ["官网改版"]);
        let pid = prepared.project_map["website"].clone();
        assert_eq!(prepared.session_projects["s1"], pid);
        assert_eq!(prepared.first_project.as_deref(), Some(pid.as_str()));
        let base = workspace(home);
        let cwd = crate::session_workspace::prepare_project_directory(&base, &pid).unwrap();
        apply(home, stage, prepared, &base).unwrap();
        let local = projects::read_from(&home.join(CATALOG)).unwrap();
        let p = &local[0];
        assert_eq!(p["cwd"], json!(cwd));
        assert_eq!(p["needsWorkspaceLink"], true);
        assert_eq!(p["tasks"][0]["sessionId"], "new1");
        let task = &p["tasks"][0];
        assert_eq!(task["assignmentId"], "plan");
        assert_eq!(task["dependencyIds"], json!(["waiting"]));
        assert_eq!(task["sourceMessageIds"], json!(["msg-1"]));
        assert_eq!(task["inputResources"][0]["id"], "one");
        assert_eq!(task["inputRevisions"]["one"], "rev1");
        assert_eq!(task["reviewHistory"][0]["action"], "returned");
        assert_eq!(p["conversations"][0]["archived"], true);
        assert_eq!(sessions(p), ["new1", "new2"]);
        assert_eq!(
            fs::read_to_string(p["assets"][0]["path"].as_str().unwrap()).unwrap(),
            "project material"
        );
        let db = local_discussion(home, p).unwrap().unwrap();
        assert_eq!(
            db.query_row("SELECT count(*) FROM messages", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            2
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM replies", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            0
        );
        drop(db);

        let repeated = plan(home, stage, &mapping()).unwrap();
        assert_eq!(repeated.added_discussions, 0);
        assert_eq!(repeated.skipped_discussions, 1);
        assert_eq!(repeated.project_map["website"], pid);
        apply(home, stage, repeated, &base).unwrap();
        assert_eq!(projects::read_from(&home.join(CATALOG)).unwrap(), local);

        let reverse = tempfile::tempdir().unwrap();
        let selected = sessions(p);
        let ids = [pid.clone()];
        export(
            home,
            reverse.path(),
            &ids,
            &ids,
            &selected,
            &selected.iter().cloned().collect(),
        )
        .unwrap();
        let returning = projects::read_from(&reverse.path().join("projects.json")).unwrap();
        assert_eq!(returning[0]["needsWorkspaceLink"], true);
        let reverse_map = mapping().into_iter().map(|(src, dst)| (dst, src)).collect();
        let roundtrip = plan(src, reverse.path(), &reverse_map).unwrap();
        assert_eq!(roundtrip.project_map[&pid], "website");
        assert_eq!(roundtrip.skipped_discussions, 1);

        let new_folder = home.join("chosen");
        fs::create_dir(&new_folder).unwrap();
        relink(home, &pid, &new_folder).unwrap();
        let updated = projects::read_from(&home.join(CATALOG)).unwrap();
        assert_eq!(updated[0]["cwd"], json!(new_folder));
        assert_eq!(updated[0]["needsWorkspaceLink"], false);
        assert!(relink(home, &pid, &base).is_err());
    }

    #[test]
    fn local_edits_are_preserved_and_matching_copy_is_reused() {
        let (src, stage, target) = fixture();
        let (src, stage, home) = (src.path(), stage.path(), target.path());
        let ids = ["website".to_owned()];
        let selected = ["s1".into()];
        // s2 no longer has a transcript and must not hide the project assets.
        export(
            src,
            stage,
            &ids,
            &ids,
            &selected,
            &HashSet::from(selected.clone()),
        )
        .unwrap();
        let prepared = plan(home, stage, &mapping()).unwrap();
        let first_id = prepared.project_map["website"].clone();
        let base = workspace(home);
        apply(home, stage, prepared, &base).unwrap();
        assert!(!base
            .join("Projects")
            .join(&first_id)
            .join("conversation.sqlite")
            .exists());
        let mut local = projects::read_from(&home.join(CATALOG)).unwrap();
        assert_eq!(sessions(&local[0]), ["new1"]);
        assert_eq!(rows(&local[0], "assets").len(), 1);
        let db = project_chat::open(
            &home
                .join("projects")
                .join(&first_id)
                .join("conversation.sqlite"),
        )
        .unwrap();
        db.execute("UPDATE messages SET text='local edit',payload=replace(payload,'current discussion','local edit') WHERE id='msg-1'",[]).unwrap();
        drop(db);
        let prepared = plan(home, stage, &mapping()).unwrap();
        let second_id = prepared.project_map["website"].clone();
        assert_eq!(prepared.added_discussions, 1);
        assert_ne!(first_id, second_id);
        assert_eq!(prepared.session_projects["s1"], first_id);
        apply(home, stage, prepared, &base).unwrap();
        local = projects::read_from(&home.join(CATALOG)).unwrap();
        assert_eq!(local.len(), 2);
        assert!(sessions(&local[1]).is_empty());
        for (p, expected) in local.iter().zip(["local edit", "current discussion"]) {
            let db = local_discussion(home, p).unwrap().unwrap();
            let text: String = db
                .query_row("SELECT text FROM messages WHERE id='msg-1'", [], |r| {
                    r.get(0)
                })
                .unwrap();
            assert_eq!(text, expected);
        }
        let prepared = plan(home, stage, &mapping()).unwrap();
        assert_eq!(prepared.skipped_discussions, 1);
        assert_eq!(prepared.project_map["website"], second_id);
    }

    #[test]
    fn partial_export_excludes_other_task_and_discussion() {
        let (src, stage, target) = fixture();
        let (src, stage, home) = (src.path(), stage.path(), target.path());
        export(
            src,
            stage,
            &["website".into()],
            &[],
            &["s1".into()],
            &available(),
        )
        .unwrap();
        assert!(!stage.join("projects").exists());
        let raw = fs::read_to_string(stage.join("projects.json")).unwrap();
        for other in [
            "用户访谈",
            "unassigned",
            "s2",
            "legacy discussion",
            "whole project only",
            "note.txt",
        ] {
            assert!(!raw.contains(other));
        }
        assert!(plan(home, stage, &HashMap::new()).is_err());
        let preview = plan(home, stage, &mapping()).unwrap();
        assert_eq!(preview.added_discussions, 0);
        assert_eq!(preview.session_projects.len(), 1);
        projects::write_to(
            &home.join(CATALOG),
            &[json!({"id":"new","name":"并发创建"})],
        )
        .unwrap();
        assert!(apply(home, stage, preview, &workspace(home))
            .unwrap_err()
            .contains("本机项目已变更"));
        assert_eq!(
            projects::read_from(&home.join(CATALOG)).unwrap()[0]["id"],
            "new"
        );
    }

    #[test]
    fn rejects_surplus_files_unsafe_memberships_and_tampered_assets() {
        let (src, stage, target) = fixture();
        let (src, stage, home) = (src.path(), stage.path(), target.path());
        let project = ["website".to_owned()];
        export(
            src,
            stage,
            &project,
            &project,
            &["s1".into(), "s2".into()],
            &available(),
        )
        .unwrap();
        let extra = stage.join("projects/website/other");
        fs::write(&extra, "unexpected").unwrap();
        assert!(plan(home, stage, &mapping()).is_err());
        fs::remove_file(extra).unwrap();
        let catalog = stage.join("projects.json");
        let original = projects::read_from(&catalog).unwrap();
        let mut changed = original.clone();
        changed[0]["cwd"] = json!("/untrusted");
        projects::write_to(&catalog, &changed).unwrap();
        assert!(plan(home, stage, &mapping()).is_err());
        projects::write_to(&catalog, &original).unwrap();
        let validated = plan(home, stage, &mapping()).unwrap();
        fs::write(stage.join("projects/website/assets/0.bin"), "corrupt").unwrap();
        assert!(plan(home, stage, &mapping()).is_err());
        let base = workspace(home);
        let failure = apply(home, stage, validated, &base).unwrap_err();
        assert!(failure.contains("项目资料校验失败"), "{failure}");
        assert_eq!(fs::read_dir(base.join("Projects")).unwrap().count(), 0);
        assert!(!home.join(CATALOG).exists());
        assert_eq!(fs::read_dir(home.join("projects")).unwrap().count(), 0);
    }
}
