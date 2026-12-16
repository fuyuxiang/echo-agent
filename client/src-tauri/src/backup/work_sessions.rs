//! Move only the two conversation logs and user-facing metadata. Never replay
//! saved permissions, workspace paths, queue entries, tools or workflow state.
use crate::{meta, paths, session_workspace, sessions, shell_fs};
use chrono::{DateTime, Utc};
use echo_agent_runtime::{
    sampling::{types::ChatRequestMessage, ConversationItem},
    session::{persistence::Summary, storage::SessionUpdate},
    util::echo_agent_home::{encode_cwd_dirname, ensure_sessions_cwd_dir_in},
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs::{self, File},
    io::{BufRead, BufReader, BufWriter, ErrorKind, Read, Write},
    path::{Path, PathBuf},
};
use uuid::Uuid;

const META: &str = "echoagent-state.json";
const SUMMARY: &str = "summary.json";
const UPDATES: &str = "updates.jsonl";
const CHAT: &str = "chat_history.jsonl";
// The Runtime owns and rewrites summary.json. Keep portable identity separate
// from its mutable title, the new local UUID and the session's permissions.
const ORIGIN: &str = "work-origin.sha256";
const MAX_SUMMARY: u64 = 1024 * 1024;
const MAX_LINE: u64 = 64 * 1024 * 1024;

fn error(e: impl std::fmt::Display) -> String {
    e.to_string()
}

#[derive(Clone)]
pub(super) struct Session {
    pub(super) id: String,
    pub(super) title: String,
    pub(super) archived: bool,
    pinned: bool,
    updated: Option<String>,
    path: PathBuf,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Record {
    id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    origin: Option<[u8; 32]>,
    title: String,
    archived: bool,
    pinned: bool,
    created: DateTime<Utc>,
    updated: DateTime<Utc>,
    version: u8,
}

impl Record {
    fn origin_key(&self) -> [u8; 32] {
        self.origin
            .unwrap_or_else(|| Sha256::digest(self.id.as_bytes()).into())
    }
}

pub(super) struct Plan {
    pub(super) session_map: HashMap<String, String>,
    pub(super) added_ids: Vec<String>,
    added: HashMap<String, (String, Record, [u8; 32])>,
}

fn check_dir(path: &Path) -> Result<bool, String> {
    let m = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(error(e)),
    };
    if !m.is_dir() || paths::is_link_or_reparse_point(&m) {
        return Err("会话目录无效".into());
    }
    Ok(true)
}

fn assistant_sessions(home: &Path) -> Result<HashSet<String>, String> {
    let bytes = match shell_fs::read_regular_file_bounded_io(
        &home.join(crate::assistant::BACKUP_ENTRY),
        MAX_SUMMARY,
    ) {
        Ok(b) => b,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(HashSet::new()),
        Err(e) => return Err(error(e)),
    };
    let store: Value = serde_json::from_slice(&bytes).map_err(error)?;
    Ok(store["conversations"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|c| c["sessionId"].as_str().map(str::to_owned))
        .collect())
}

pub(super) fn list(home: &Path) -> Result<Vec<Session>, String> {
    list_with_exclusions(home, &mut HashSet::new())
}

pub(super) fn list_with_exclusions(
    home: &Path,
    organization_sessions: &mut HashSet<String>,
) -> Result<Vec<Session>, String> {
    let root = home.join("sessions");
    if !check_dir(&root)? {
        return Ok(vec![]);
    }
    let state = meta::read_state_from(&home.join(META), true)?;
    let archived = state.archived_set();
    let pinned = state.pinned_set();
    let assistant = assistant_sessions(home)?;
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for cwd in fs::read_dir(root).map_err(error)? {
        let cwd = cwd.map_err(error)?;
        if !cwd.file_type().map_err(error)?.is_dir() || !check_dir(&cwd.path())? {
            continue;
        }
        for entry in fs::read_dir(cwd.path()).map_err(error)? {
            let entry = entry.map_err(error)?;
            if !entry.file_type().map_err(error)?.is_dir() || !check_dir(&entry.path())? {
                continue;
            }
            let Some(s) = sessions::backup_summary(&entry.path(), &state).map_err(error)? else {
                continue;
            };
            let id = s.session_id;
            if s.hidden || assistant.contains(&id) || state.prepared_session_creations.contains(&id)
            {
                continue;
            }
            if Uuid::parse_str(&id).is_ok()
                && home
                    .join("project-sessions")
                    .join(format!("{id}.json"))
                    .try_exists()
                    .map_err(error)?
            {
                organization_sessions.insert(id);
                continue;
            }
            if !seen.insert(id.clone()) {
                return Err(format!("会话 ID 重复，请检查本机数据：{id}"));
            }
            out.push(Session {
                archived: archived.contains(&id),
                pinned: pinned.contains(&id),
                id,
                title: s.title,
                updated: s.updated_at,
                path: entry.path(),
            });
        }
    }
    out.sort_by(|a, b| {
        b.pinned
            .cmp(&a.pinned)
            .then(b.updated.cmp(&a.updated))
            .then(b.id.cmp(&a.id))
    });
    Ok(out)
}

impl Session {
    fn record(&self) -> Result<Record, String> {
        let bytes = shell_fs::read_regular_file_bounded(&self.path.join(SUMMARY), MAX_SUMMARY)?;
        let value: Value = serde_json::from_slice(&bytes).map_err(error)?;
        let updated = self
            .updated
            .as_deref()
            .and_then(|s| s.parse().ok())
            .unwrap_or(DateTime::<Utc>::UNIX_EPOCH);
        let created = value["created_at"]
            .as_str()
            .and_then(|s| s.parse().ok())
            .unwrap_or(updated);
        Ok(Record {
            id: self.id.clone(),
            origin: read_origin(&self.path)?,
            title: self.title.clone(),
            archived: self.archived,
            pinned: self.pinned,
            created,
            updated,
            version: value["chat_format_version"]
                .as_u64()
                .unwrap_or_default()
                .try_into()
                .map_err(error)?,
        })
    }
}

fn read_origin(dir: &Path) -> Result<Option<[u8; 32]>, String> {
    match shell_fs::read_regular_file_bounded_io(&dir.join(ORIGIN), 32) {
        Ok(bytes) => bytes
            .try_into()
            .map(Some)
            .map_err(|_| "导入会话的来源标识无效".into()),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(error(e)),
    }
}

pub(super) fn allowed(name: &str) -> bool {
    matches!(
        name.split('/').collect::<Vec<_>>().as_slice(),
        ["sessions", index, "summary.json" | "updates.jsonl" | "chat_history.jsonl"]
            if index.parse::<u32>().is_ok_and(|i| i.to_string() == *index)
    )
}

fn private_writer(path: &Path) -> Result<BufWriter<File>, String> {
    let file = File::create_new(path).map_err(error)?;
    paths::harden_private_file(path)?;
    Ok(BufWriter::new(file))
}

// Bound allocations per JSONL record and normalize only the envelope's routing
// identity. Prompt text, timestamps and tool outputs remain conversation data.
fn transfer_log(
    source: &Path,
    kind: &str,
    mut output: impl Write,
    target_id: Option<&str>,
    required: bool,
    max_records: usize,
) -> Result<usize, String> {
    let path = source.join(kind);
    if !required && !path.try_exists().map_err(error)? {
        return Ok(0);
    }
    let input = shell_fs::open_regular_file_no_follow(&path)?;
    let length = input.metadata().map_err(error)?.len();
    if length > super::MAX_TOTAL {
        return Err("单个会话超过备份大小限制".into());
    }
    let mut reader = BufReader::new(input.take(length));
    let mut buffer = Vec::new();
    let mut count = 0;
    while count < max_records {
        buffer.clear();
        let n = reader
            .by_ref()
            .take(MAX_LINE + 1)
            .read_until(b'\n', &mut buffer)
            .map_err(error)?;
        if n == 0 {
            break;
        }
        if n as u64 > MAX_LINE {
            return Err("单条聊天记录过大".into());
        }
        let raw = buffer.trim_ascii();
        if raw.is_empty() {
            continue;
        }
        if kind == UPDATES {
            let mut msg: Value = serde_json::from_slice(raw).map_err(error)?;
            let params = if msg.get("method").is_some() {
                &mut msg["params"]
            } else {
                &mut msg
            };
            if !params.is_object() {
                return Err("会话更新格式无效".into());
            }
            params["sessionId"] = json!(target_id.unwrap_or("normalized"));
            serde_json::to_writer(&mut output, &msg).map_err(error)?;
            serde_json::from_value::<SessionUpdate>(msg)
                .map_err(|e| format!("会话更新无法读取：{e}"))?;
        } else {
            if serde_json::from_slice::<ConversationItem>(raw).is_err()
                && serde_json::from_slice::<ChatRequestMessage>(raw).is_err()
            {
                return Err(format!("对话上下文格式无效，第 {} 行", count + 1));
            }
            // Switching models regenerates the opening system prompt. Ignore its
            // text only for comparisons, retaining the original on disk.
            if target_id.is_none() && count == 0 {
                let mut msg: Value = serde_json::from_slice(raw).map_err(error)?;
                if msg["type"] == "system" || msg["role"] == "system" {
                    msg["content"] = Value::Null;
                }
                serde_json::to_writer(&mut output, &msg).map_err(error)?;
            } else {
                output.write_all(raw).map_err(error)?;
            }
        }
        output.write_all(b"\n").map_err(error)?;
        count += 1;
    }
    output.flush().map_err(error)?;
    Ok(count)
}

pub(super) fn export(home: &Path, stage: &Path, ids: &[String]) -> Result<(), String> {
    if ids.is_empty() {
        return Ok(());
    }
    let sessions: HashMap<_, _> = list(home)?.into_iter().map(|s| (s.id.clone(), s)).collect();
    for (i, id) in ids.iter().enumerate() {
        let s = sessions.get(id).ok_or("备份期间会话已变更，请重新选择")?;
        let dir = stage.join("sessions").join(i.to_string());
        fs::create_dir_all(&dir).map_err(error)?;
        let rec = s.record()?;
        paths::write_private_file(
            &dir.join(SUMMARY),
            &serde_json::to_vec(&rec).map_err(error)?,
        )?;
        for kind in [UPDATES, CHAT] {
            transfer_log(
                &s.path,
                kind,
                private_writer(&dir.join(kind))?,
                Some(id),
                false,
                usize::MAX,
            )
            .map_err(|e| format!("导出「{}」失败：{e}", s.title))?;
        }
    }
    Ok(())
}

const FULL_LOGS: [usize; 2] = [usize::MAX; 2];

fn fingerprint(
    path: &Path,
    rec: &Record,
    required: bool,
    limits: [usize; 2],
) -> Result<([u8; 32], [usize; 2]), String> {
    let mut hash = Sha256::new();
    hash.update(serde_json::to_vec(&(rec.origin_key(), rec.created, rec.version)).map_err(error)?);
    let mut counts = [0, 0];
    for (i, kind) in [UPDATES, CHAT].into_iter().enumerate() {
        hash.update(kind.as_bytes());
        counts[i] = transfer_log(path, kind, &mut hash, None, required, limits[i])?;
    }
    Ok((hash.finalize().into(), counts))
}

pub(super) fn plan(
    home: &Path,
    stage: &Path,
    links: &BTreeMap<String, String>,
) -> Result<Plan, String> {
    let mut plan = Plan {
        session_map: HashMap::new(),
        added_ids: vec![],
        added: HashMap::new(),
    };
    let root = stage.join("sessions");
    if !check_dir(&root)? {
        return Ok(plan);
    }
    let mut dirs = fs::read_dir(&root)
        .map_err(error)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(error)?;
    dirs.sort_by_key(|d| d.file_name());
    let mut incoming = BTreeMap::new();
    for dir in dirs {
        let name = dir.file_name().to_string_lossy().into_owned();
        if !allowed(&format!("sessions/{name}/{SUMMARY}")) || !check_dir(&dir.path())? {
            return Err("备份会话路径无效".into());
        }
        let bytes = shell_fs::read_regular_file_bounded(&dir.path().join(SUMMARY), MAX_SUMMARY)?;
        let rec: Record = serde_json::from_slice(&bytes).map_err(error)?;
        if rec.id.trim().is_empty()
            || rec.id.chars().count() > 256
            || rec.id.contains(['/', '\\'])
            || rec.id.chars().any(char::is_control)
            || rec.title.trim().is_empty()
            || rec.title.chars().count() > 512
            || rec.version > 1
            || incoming.contains_key(&rec.id)
        {
            return Err("备份会话 ID、标题或格式无效".into());
        }
        let (hash, counts) = fingerprint(&dir.path(), &rec, true, FULL_LOGS)?;
        incoming.insert(rec.id.clone(), (name, rec, hash, counts));
    }

    // Never re-parent a pre-existing side conversation to an unrelated task.
    // If one side has changed, bring both in as a separate, consistent pair.
    let mut children = HashSet::new();
    for (parent, child) in links {
        if !incoming.contains_key(parent)
            || !incoming.contains_key(child)
            || links.contains_key(child)
            || !children.insert(child)
        {
            return Err("备份中的侧边对话关系无效".into());
        }
    }
    let mut candidates: HashMap<[u8; 32], Vec<Session>> = HashMap::new();
    {
        // Only compare a prefix for an unambiguous snapshot. A matching title
        // or an older timestamp alone is never enough to discard a conversation.
        let mut snapshots = HashMap::new();
        for (_, r, hash, counts) in incoming.values() {
            snapshots
                .entry(r.origin_key())
                .and_modify(|entry| *entry = None)
                .or_insert(Some((*hash, *counts)));
        }
        for s in list(home)? {
            let origin =
                read_origin(&s.path)?.unwrap_or_else(|| Sha256::digest(s.id.as_bytes()).into());
            let Some(snapshot) = snapshots.get(&origin) else {
                continue;
            };
            let rec = s.record()?;
            let (mut hash, counts) = fingerprint(&s.path, &rec, false, FULL_LOGS)?;
            // A subsequent turn appends to the existing journals. Re-importing
            // the older archive must leave that extended local task intact.
            if let Some((older, limits)) = snapshot {
                if limits[0] > 0
                    && counts[0] > limits[0]
                    && counts[1] >= limits[1]
                    && fingerprint(&s.path, &rec, false, *limits)?.0 == *older
                {
                    hash = *older;
                }
            }
            candidates.entry(hash).or_default().push(s);
        }
    }
    let mut used = HashSet::new();
    for (parent, child) in links {
        let parents = candidates.get(&incoming[parent].2).into_iter().flatten();
        let side = candidates.get(&incoming[child].2);
        let pair = parents.filter(|p| !used.contains(&p.id)).find_map(|p| {
            side?
                .iter()
                .find(|c| {
                    !used.contains(&c.id) && c.id != p.id && c.path.parent() == p.path.parent()
                })
                .map(|c| (p, c))
        });
        if let Some((p, c)) = pair {
            for (source, local) in [(parent, p), (child, c)] {
                used.insert(local.id.clone());
                plan.session_map.insert(source.clone(), local.id.clone());
            }
        }
    }
    for (source, entry) in incoming {
        if plan.session_map.contains_key(&source) {
            continue;
        }
        if !links.contains_key(&source) && !children.contains(&source) {
            if let Some(s) = candidates
                .get(&entry.2)
                .into_iter()
                .flatten()
                .find(|s| !used.contains(&s.id))
            {
                used.insert(s.id.clone());
                plan.session_map.insert(source, s.id.clone());
                continue;
            }
        }
        plan.session_map
            .insert(source.clone(), Uuid::now_v7().to_string());
        plan.added_ids.push(source.clone());
        plan.added.insert(source, (entry.0, entry.1, entry.2));
    }
    Ok(plan)
}

fn directory(home: &Path, cwd: &str, id: &str) -> PathBuf {
    home.join("sessions").join(encode_cwd_dirname(cwd)).join(id)
}

fn discard(paths: &[PathBuf]) {
    for dir in paths {
        for name in [SUMMARY, UPDATES, CHAT, ORIGIN] {
            let _ = fs::remove_file(dir.join(name));
        }
        let _ = fs::remove_dir(dir);
    }
}

pub(super) fn apply(
    home: &Path,
    stage: &Path,
    plan: &Plan,
    base: &Path,
    owners: &HashMap<String, String>,
    links: &BTreeMap<String, String>,
) -> Result<(), String> {
    if plan.added_ids.is_empty() {
        return Ok(());
    }
    let parents: HashMap<_, _> = links
        .iter()
        .map(|(parent, child)| (child, parent))
        .collect();
    let mut dirs = Vec::new();
    let mut workspaces: HashMap<String, String> = HashMap::new();
    let result = (|| -> Result<(), String> {
        for source in &plan.added_ids {
            let id = &plan.session_map[source];
            let (name, rec, expected) = &plan.added[source];
            let path = stage.join("sessions").join(name);
            let cwd = if let Some(owner) = owners.get(source) {
                session_workspace::prepare_project_directory(base, owner)?
            } else {
                let parent = parents.get(source).copied().unwrap_or(source);
                session_workspace::prepare_task_directory(base, &plan.session_map[parent])?
            }
            .to_string_lossy()
            .into_owned();
            check_dir(&home.join("sessions"))?;
            check_dir(&home.join("sessions").join(encode_cwd_dirname(&cwd)))?;
            let bucket = ensure_sessions_cwd_dir_in(home, &cwd).map_err(error)?;
            let dir = bucket.join(id);
            fs::create_dir(&dir).map_err(error)?;
            dirs.push(dir.clone());
            paths::harden_private_dir(&dir)?;
            let updates = transfer_log(
                &path,
                UPDATES,
                private_writer(&dir.join(UPDATES))?,
                Some(id),
                true,
                usize::MAX,
            )?;
            let chats = transfer_log(
                &path,
                CHAT,
                private_writer(&dir.join(CHAT))?,
                Some(id),
                true,
                usize::MAX,
            )?;
            if fingerprint(&dir, rec, true, FULL_LOGS)?.0 != *expected {
                return Err("会话内容已变化，无法导入".into());
            }
            paths::write_private_file(&dir.join(ORIGIN), &rec.origin_key())?;
            let summary = json!({
                "info":{"id":id,"cwd":cwd},"session_summary":rec.title,"generated_title":rec.title,
                "title_is_manual":true,"created_at":rec.created,"updated_at":rec.updated,
                "num_messages":updates,"num_chat_messages":chats,"chat_format_version":rec.version,
                "current_model_id":""
            });
            serde_json::from_value::<Summary>(summary.clone()).map_err(error)?;
            paths::write_private_file(
                &dir.join(SUMMARY),
                &serde_json::to_vec(&summary).map_err(error)?,
            )?;
            workspaces.insert(id.clone(), cwd);
        }
        meta::update_state_at(&home.join(META), |state| {
            for source in &plan.added_ids {
                let id = &plan.session_map[source];
                let (_, rec, _) = &plan.added[source];
                meta::bind_session_scope_in_state(
                    state,
                    id,
                    &workspaces[id],
                    owners
                        .get(source)
                        .filter(|_| !parents.contains_key(source))
                        .map(String::as_str),
                )?;
                if rec.archived {
                    state.archived_sessions.push(id.clone())
                }
                if rec.pinned {
                    state.pinned_sessions.push(id.clone())
                }
            }
            Ok(((), true))
        })
    })();
    if result.is_err() {
        discard(&dirs)
    }
    result
}

pub(super) fn rollback(home: &Path, plan: &Plan) {
    if plan.added_ids.is_empty() {
        return;
    }
    let ids: HashSet<_> = plan
        .added_ids
        .iter()
        .map(|i| plan.session_map[i].clone())
        .collect();
    let result = meta::update_state_at(&home.join(META), |state| {
        let mut dirs = Vec::new();
        for id in &ids {
            if let Some(cwd) = state.session_workspaces.remove(id) {
                dirs.push(directory(home, &cwd, id))
            }
            state.session_projects.remove(id);
        }
        state.pinned_sessions.retain(|i| !ids.contains(i));
        state.archived_sessions.retain(|i| !ids.contains(i));
        Ok((dirs, true))
    });
    match result {
        Ok(dirs) => discard(&dirs),
        Err(e) => tracing::error!(%e,"unable to roll back imported session metadata"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use agent_client_protocol as acp;
    use echo_agent_runtime::session::{
        info::Info,
        storage::{JsonlStorageAdapter, StorageAdapter},
    };
    use tempfile::tempdir;

    async fn seed(home: &Path, cwd: &Path, text: &str) -> String {
        let id = Uuid::now_v7().to_string();
        let info = Info {
            id: acp::SessionId::new(id.clone()),
            cwd: cwd.canonicalize().unwrap().to_string_lossy().into_owned(),
        };
        let storage = JsonlStorageAdapter::with_root(home.to_owned());
        storage
            .init_session(&info, acp::ModelId::new("review/mock"))
            .await
            .unwrap();
        storage
            .append_chat_message(&info, &ConversationItem::user(text))
            .await
            .unwrap();
        storage
            .append_update(
                &info,
                &SessionUpdate::Acp(Box::new(acp::SessionNotification::new(
                    info.id.clone(),
                    acp::SessionUpdate::UserMessageChunk(acp::ContentChunk::new(
                        acp::ContentBlock::Text(acp::TextContent::new(text.to_owned())),
                    )),
                ))),
            )
            .await
            .unwrap();
        id
    }

    #[tokio::test]
    async fn runtime_reloads_both_logs_in_an_isolated_workspace_and_retries_as_one_pair() {
        let source = tempdir().unwrap();
        let stage = tempdir().unwrap();
        let home = tempdir().unwrap();
        let base = tempdir().unwrap();
        let parent = seed(source.path(), source.path(), "原始对话").await;
        let child = seed(source.path(), source.path(), "侧边对话").await;
        let ids = [parent.clone(), child.clone()];
        let links = BTreeMap::from([(parent.clone(), child.clone())]);
        let owners: HashMap<_, _> = ids
            .iter()
            .map(|id| (id.clone(), "project-1".to_owned()))
            .collect();
        meta::update_state_at(&source.path().join(META), |state| {
            state.archived_sessions.push(parent.clone());
            state
                .session_permission_modes
                .insert(parent.clone(), "always-approve".into());
            Ok(((), true))
        })
        .unwrap();
        export(source.path(), stage.path(), &ids).unwrap();
        let first = plan(home.path(), stage.path(), &links).unwrap();
        apply(
            home.path(),
            stage.path(),
            &first,
            base.path(),
            &owners,
            &links,
        )
        .unwrap();
        let state = meta::read_state_from(&home.path().join(META), true).unwrap();
        let pid = &first.session_map[&parent];
        let cid = &first.session_map[&child];
        assert_ne!(pid, &parent);
        assert_eq!(state.session_workspaces[pid], state.session_workspaces[cid]);
        assert_eq!(state.session_projects[pid], "project-1");
        assert!(!state.session_projects.contains_key(cid));
        assert!(state.archived_sessions.contains(pid));
        assert!(!state.session_permission_modes.contains_key(pid));
        let store = JsonlStorageAdapter::with_root(home.path().to_owned());
        let info = Info {
            id: acp::SessionId::new(pid.clone()),
            cwd: state.session_workspaces[pid].clone(),
        };
        let persisted = store.load_session(&info).await.unwrap();
        assert_eq!(persisted.summary.info.cwd, info.cwd);
        assert_eq!(persisted.chat_history.len(), 1);
        assert_eq!(persisted.updates.len(), 1);
        let event = serde_json::to_value(&persisted.updates[0]).unwrap();
        assert_eq!(event["params"]["sessionId"], pid.as_str());
        assert_eq!(event["params"]["update"]["content"]["text"], "原始对话");
        let retry = plan(home.path(), stage.path(), &links).unwrap();
        assert!(retry.added_ids.is_empty());
        assert_eq!(retry.session_map, first.session_map);

        let side = Info {
            id: acp::SessionId::new(cid.clone()),
            cwd: info.cwd,
        };
        store
            .append_chat_message(&side, &ConversationItem::user("新内容"))
            .await
            .unwrap();
        let changed = plan(home.path(), stage.path(), &links).unwrap();
        assert_eq!(changed.added_ids.len(), 2);
        assert_ne!(changed.session_map[&parent], *pid);
        assert_ne!(changed.session_map[&child], *cid);
        apply(
            home.path(),
            stage.path(),
            &changed,
            base.path(),
            &owners,
            &links,
        )
        .unwrap();
        rollback(home.path(), &changed);
        assert_eq!(list(home.path()).unwrap().len(), 2);
        assert_eq!(
            store.load_session(&side).await.unwrap().chat_history.len(),
            2
        );
    }

    #[tokio::test]
    async fn excludes_hidden_assistant_and_organization_records_and_rejects_bad_history() {
        let source = tempdir().unwrap();
        let stage = tempdir().unwrap();
        let hidden = seed(source.path(), source.path(), "子代理").await;
        let assistant = seed(source.path(), source.path(), "助理").await;
        let bound = seed(source.path(), source.path(), "组织").await;
        let visible = seed(source.path(), source.path(), "应当保留").await;
        let h = source.path();
        let file = directory(h, h.canonicalize().unwrap().to_str().unwrap(), &hidden).join(SUMMARY);
        let mut value: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
        value["hidden"] = json!(true);
        fs::write(file, value.to_string()).unwrap();
        fs::write(
            h.join(crate::assistant::BACKUP_ENTRY),
            json!({"conversations":[{"sessionId":assistant}]}).to_string(),
        )
        .unwrap();
        fs::create_dir(h.join("project-sessions")).unwrap();
        fs::write(
            h.join("project-sessions").join(format!("{bound}.json")),
            b"{}",
        )
        .unwrap();
        let items = list(h).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].id, visible);
        assert!(export(h, stage.path(), &[bound]).is_err());
        export(h, stage.path(), &[visible]).unwrap();
        fs::write(stage.path().join("sessions/0/updates.jsonl"), b"{}\n").unwrap();
        assert!(plan(h, stage.path(), &BTreeMap::new()).is_err());
        assert!(allowed("sessions/0/summary.json"));
        for path in [
            "sessions/../summary.json",
            "sessions/01/updates.jsonl",
            "sessions/0/plan.json",
            "sessions/1/updates.jsonl:stream",
        ] {
            assert!(!allowed(path));
        }
    }
}
