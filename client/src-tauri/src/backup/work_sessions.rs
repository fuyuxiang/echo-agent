//! Move conversation logs, GenUI snapshots and user-facing metadata. Never replay
//! saved permissions, workspace paths, queue entries, tools or workflow state.
use crate::{meta, org::ProjectSessionBinding, paths, session_workspace, sessions, shell_fs};
use chrono::{DateTime, Utc};
use echo_agent_runtime::{
    sampling::{types::ChatRequestMessage, ConversationItem},
    session::{genui, persistence::Summary, storage::SessionUpdate},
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
// If a migrated session ever loses its account sidecar, it must not silently
// reappear in a later personal export.
const ORGANIZATION: &str = "work-organization.sha256";
const MAX_SUMMARY: u64 = 1024 * 1024;
const MAX_LINE: u64 = 64 * 1024 * 1024;
const BINDING_DIR: &str = "project-sessions";
const MAX_BINDING: u64 = 4096;

pub(super) type SideChats = BTreeMap<String, Vec<String>>;
pub(super) type Bindings = BTreeMap<String, ProjectSessionBinding>;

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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    organization: Option<[u8; 32]>,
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
    bindings: Bindings,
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

pub(super) fn valid_binding(binding: &ProjectSessionBinding) -> bool {
    let account = &binding.account_id;
    !account.is_empty()
        && account.len() <= 256
        && account.trim() == account
        && !account.chars().any(char::is_control)
        && Uuid::parse_str(&binding.project_id).is_ok()
        && binding
            .task_id
            .as_ref()
            .is_none_or(|id| Uuid::parse_str(id).is_ok())
}

fn read_binding(path: &Path) -> Option<ProjectSessionBinding> {
    if paths::is_link_or_reparse_point(&fs::symlink_metadata(path).ok()?) {
        return None;
    }
    let bytes = shell_fs::read_regular_file_bounded(path, MAX_BINDING).ok()?;
    serde_json::from_slice(&bytes).ok().filter(valid_binding)
}

fn binding_digest(binding: Option<&ProjectSessionBinding>) -> Result<Option<[u8; 32]>, String> {
    binding
        .map(|b| Ok(Sha256::digest(serde_json::to_vec(b).map_err(error)?).into()))
        .transpose()
}

fn matches_guard(dir: &Path, expected: Option<&ProjectSessionBinding>) -> Result<bool, String> {
    match shell_fs::read_regular_file_bounded_io(&dir.join(ORGANIZATION), 32) {
        Ok(bytes) => Ok(binding_digest(expected)?.is_some_and(|digest| bytes == digest)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(true),
        Err(_) => Ok(false),
    }
}

pub(super) fn bindings(home: &Path) -> Result<Bindings, String> {
    let root = home.join(BINDING_DIR);
    let mut found = Bindings::new();
    if !check_dir(&root)? {
        return Ok(found);
    }
    for entry in fs::read_dir(root).map_err(error)? {
        let entry = entry.map_err(error)?;
        let name = entry.file_name();
        let Some(id) = name.to_str().and_then(|s| s.strip_suffix(".json")) else {
            continue;
        };
        if Uuid::parse_str(id).is_err() {
            continue;
        }
        if let Some(binding) = read_binding(&entry.path()) {
            found.insert(id.to_owned(), binding);
        }
    }
    Ok(found)
}

// Absence is different from a malformed, unreadable or stale binding.
// Only a genuinely unbound session can enter the personal archive.
fn binding_matches(
    home: &Path,
    id: &str,
    expected: Option<&ProjectSessionBinding>,
) -> Result<bool, String> {
    if Uuid::parse_str(id).is_err() {
        return Ok(expected.is_none());
    }
    let path = home.join(BINDING_DIR).join(format!("{id}.json"));
    match fs::symlink_metadata(&path) {
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(expected.is_none()),
        Err(e) => Err(error(e)),
        Ok(_) => Ok(expected.is_some() && read_binding(&path).as_ref() == expected),
    }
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
    list_including(home, organization_sessions, &Bindings::new())
}

pub(super) fn list_including(
    home: &Path,
    excluded: &mut HashSet<String>,
    bindings: &Bindings,
) -> Result<Vec<Session>, String> {
    let root = home.join("sessions");
    if !check_dir(&root)? {
        return Ok(vec![]);
    }
    check_dir(&home.join(BINDING_DIR))?;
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
            let binding = bindings.get(&id);
            if !binding_matches(home, &id, binding)? || !matches_guard(&entry.path(), binding)? {
                excluded.insert(id);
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
    fn record(&self, binding: Option<&ProjectSessionBinding>) -> Result<Record, String> {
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
            organization: binding_digest(binding)?,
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

pub(super) fn resolve_execution(
    home: &Path,
    source: &str,
    project: &str,
    task: &str,
    account: &str,
) -> Result<Option<String>, String> {
    let mut eligible = bindings(home)?;
    eligible.retain(|_, b| {
        b.account_id == account && b.project_id == project && b.task_id.as_deref() == Some(task)
    });
    if eligible.is_empty() {
        return Ok(None);
    }
    let origin: [u8; 32] = Sha256::digest(source.as_bytes()).into();
    let mut found = None;
    for s in list_including(home, &mut HashSet::new(), &eligible)? {
        if eligible.contains_key(&s.id) && read_origin(&s.path)? == Some(origin) {
            if found.is_some() {
                return Err("本机有多个版本，请从项目中选择要继续的对话。".into());
            }
            found = Some(s.id);
        }
    }
    Ok(found)
}

pub(super) fn allowed(name: &str) -> bool {
    matches!(
        name.split('/').collect::<Vec<_>>().as_slice(),
        ["sessions", index, "summary.json" | "updates.jsonl" | "chat_history.jsonl" | "genui.json"]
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
    export_records(home, stage, ids, &Bindings::new(), 0)
}

pub(super) fn export_organization(
    home: &Path,
    stage: &Path,
    ids: &[String],
    bindings: &Bindings,
    offset: usize,
) -> Result<(), String> {
    if ids.iter().any(|id| !bindings.contains_key(id)) {
        return Err("组织会话缺少授权绑定，请重新选择".into());
    }
    export_records(home, stage, ids, bindings, offset)
}

fn export_records(
    home: &Path,
    stage: &Path,
    ids: &[String],
    bindings: &Bindings,
    offset: usize,
) -> Result<(), String> {
    if ids.is_empty() {
        return Ok(());
    }
    let available = if bindings.is_empty() {
        list(home)?
    } else {
        list_including(home, &mut HashSet::new(), bindings)?
    };
    let sessions: HashMap<_, _> = available.into_iter().map(|s| (s.id.clone(), s)).collect();
    let root = stage.join("sessions");
    fs::create_dir_all(&root).map_err(error)?;
    check_dir(&root)?;
    for (i, id) in ids.iter().enumerate() {
        let s = sessions.get(id).ok_or("备份期间会话已变更，请重新选择")?;
        let dir = root.join(offset.checked_add(i).ok_or("会话数量过多")?.to_string());
        fs::create_dir(&dir).map_err(error)?;
        let rec = s.record(bindings.get(id))?;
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
        if let Some(snapshot) = genui::snapshot(&s.path)? {
            paths::write_private_file(&dir.join(genui::FILE), &snapshot)?;
        }
        if !binding_matches(home, id, bindings.get(id))? {
            return Err("备份期间会话的组织关联已变更，请重新选择".into());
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
    hash.update(
        serde_json::to_vec(&(rec.origin_key(), rec.organization, rec.created, rec.version))
            .map_err(error)?,
    );
    let mut counts = [0, 0];
    for (i, kind) in [UPDATES, CHAT].into_iter().enumerate() {
        hash.update(kind.as_bytes());
        counts[i] = transfer_log(path, kind, &mut hash, None, required, limits[i])?;
    }
    if let Some(snapshot) = genui::snapshot(path)? {
        hash.update(genui::FILE.as_bytes());
        hash.update(snapshot);
    }
    Ok((hash.finalize().into(), counts))
}

#[cfg(test)]
pub(super) fn plan(home: &Path, stage: &Path, links: &SideChats) -> Result<Plan, String> {
    plan_including(home, stage, links, &Bindings::new())
}

pub(super) fn plan_including(
    home: &Path,
    stage: &Path,
    links: &SideChats,
    incoming_bindings: &Bindings,
) -> Result<Plan, String> {
    let mut plan = Plan {
        session_map: HashMap::new(),
        added_ids: vec![],
        added: HashMap::new(),
        bindings: incoming_bindings.clone(),
    };
    let root = stage.join("sessions");
    if !check_dir(&root)? {
        if !incoming_bindings.is_empty() {
            return Err("备份缺少组织会话".into());
        }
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
        if rec.organization != binding_digest(incoming_bindings.get(&rec.id))? {
            return Err("备份中的组织会话与账号或任务不匹配".into());
        }
        let (hash, counts) = fingerprint(&dir.path(), &rec, true, FULL_LOGS)?;
        incoming.insert(rec.id.clone(), (name, rec, hash, counts));
    }
    if incoming_bindings.iter().any(|(id, binding)| {
        Uuid::parse_str(id).is_err() || !incoming.contains_key(id) || !valid_binding(binding)
    }) {
        return Err("备份中的组织会话绑定无效".into());
    }

    // Never re-parent a pre-existing side conversation to an unrelated task.
    // Match the main conversation and all its side conversations as a group.
    let mut children = HashSet::new();
    for (parent, side_chats) in links {
        if !incoming.contains_key(parent)
            || side_chats.is_empty()
            || side_chats.iter().any(|child| {
                !incoming.contains_key(child)
                    || incoming_bindings.get(parent) != incoming_bindings.get(child)
                    || links.contains_key(child)
                    || !children.insert(child)
            })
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
                .entry((r.origin_key(), r.organization))
                .and_modify(|entry| *entry = None)
                .or_insert(Some((*hash, *counts)));
        }
        let local_bindings = if incoming_bindings.is_empty() {
            Bindings::new()
        } else {
            bindings(home)?
        };
        for s in list_including(home, &mut HashSet::new(), &local_bindings)? {
            let binding = local_bindings.get(&s.id);
            let origin =
                read_origin(&s.path)?.unwrap_or_else(|| Sha256::digest(s.id.as_bytes()).into());
            let Some(snapshot) = snapshots.get(&(origin, binding_digest(binding)?)) else {
                continue;
            };
            let rec = s.record(binding)?;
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
    for (parent, side_chats) in links {
        let parents = candidates.get(&incoming[parent].2).into_iter().flatten();
        let group = parents.filter(|p| !used.contains(&p.id)).find_map(|p| {
            let mut matched = HashSet::from([&p.id]);
            let sides = side_chats
                .iter()
                .map(|child| {
                    candidates.get(&incoming[child].2)?.iter().find(|c| {
                        c.path.parent() == p.path.parent()
                            && !used.contains(&c.id)
                            && matched.insert(&c.id)
                    })
                })
                .collect::<Option<Vec<_>>>()?;
            Some(std::iter::once((parent, p)).chain(side_chats.iter().zip(sides)))
        });
        if let Some(group) = group {
            for (source, local) in group {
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

fn install_binding(home: &Path, id: &str, binding: &ProjectSessionBinding) -> Result<(), String> {
    let root = home.join(BINDING_DIR);
    fs::create_dir_all(&root).map_err(error)?;
    let root = paths::canonical_managed_dir(&root).map_err(error)?;
    paths::harden_private_dir(&root)?;
    let mut staged = tempfile::NamedTempFile::new_in(&root).map_err(error)?;
    paths::harden_private_file(staged.path())?;
    serde_json::to_writer(&mut staged, binding).map_err(error)?;
    staged.as_file().sync_all().map_err(error)?;
    staged
        .persist_noclobber(root.join(format!("{id}.json")))
        .map_err(error)?;
    Ok(())
}

fn discard(home: &Path, plan: &Plan, dirs: &[(String, PathBuf)]) {
    for (source, dir) in dirs {
        if check_dir(dir) != Ok(true) {
            continue;
        }
        // The runtime may have created lock files of its own. Only remove
        // files we installed, and retain the binding if any journal survives.
        let mut removed = true;
        for name in [SUMMARY, UPDATES, CHAT, genui::FILE, ORIGIN, ORGANIZATION] {
            if let Err(e) = fs::remove_file(dir.join(name)) {
                removed &= e.kind() == ErrorKind::NotFound;
            }
        }
        let _ = fs::remove_dir(dir);
        if !removed {
            continue;
        }
        let Some(binding) = plan.bindings.get(source) else {
            continue;
        };
        let root = home.join(BINDING_DIR);
        let id = &plan.session_map[source];
        if check_dir(&root) == Ok(true) && binding_matches(home, id, Some(binding)) == Ok(true) {
            if let Err(e) = fs::remove_file(root.join(format!("{id}.json"))) {
                tracing::error!(%e, "unable to roll back imported session binding");
            }
        }
    }
}

pub(super) fn apply(
    home: &Path,
    stage: &Path,
    plan: &Plan,
    base: &Path,
    owners: &HashMap<String, String>,
    links: &SideChats,
) -> Result<(), String> {
    if plan.added_ids.is_empty() {
        return Ok(());
    }
    check_dir(&home.join(BINDING_DIR))?;
    let parents: HashMap<_, _> = links
        .iter()
        .flat_map(|(parent, children)| children.iter().map(move |child| (child, parent)))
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
            // Publish the binding before writing any session data and before
            // recording ownership for rollback. Never adopt an existing file.
            let binding = plan.bindings.get(source);
            if let Some(binding) = binding {
                if let Err(e) = install_binding(home, id, binding) {
                    let _ = fs::remove_dir(&dir);
                    return Err(e);
                }
            }
            dirs.push((source.clone(), dir.clone()));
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
            if let Some(snapshot) = genui::snapshot(&path)? {
                paths::write_private_file(&dir.join(genui::FILE), &snapshot)?;
            }
            if fingerprint(&dir, rec, true, FULL_LOGS)?.0 != *expected
                || !binding_matches(home, id, binding)?
            {
                return Err("会话内容已变化，无法导入".into());
            }
            paths::write_private_file(&dir.join(ORIGIN), &rec.origin_key())?;
            if let Some(organization) = rec.organization {
                paths::write_private_file(&dir.join(ORGANIZATION), &organization)?;
            }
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
        discard(home, plan, &dirs)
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
        for source in &plan.added_ids {
            let id = &plan.session_map[source];
            if let Some(cwd) = state.session_workspaces.remove(id) {
                dirs.push((source.clone(), directory(home, &cwd, id)))
            }
            state.session_projects.remove(id);
        }
        state.pinned_sessions.retain(|i| !ids.contains(i));
        state.archived_sessions.retain(|i| !ids.contains(i));
        Ok((dirs, true))
    });
    match result {
        Ok(dirs) => discard(home, plan, &dirs),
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
        append_turn(&storage, &info, text).await;
        id
    }

    async fn append_turn(storage: &JsonlStorageAdapter, info: &Info, text: &str) {
        storage
            .append_chat_message(info, &ConversationItem::user(text))
            .await
            .unwrap();
        storage
            .append_update(
                info,
                &SessionUpdate::Acp(Box::new(acp::SessionNotification::new(
                    info.id.clone(),
                    acp::SessionUpdate::UserMessageChunk(acp::ContentChunk::new(
                        acp::ContentBlock::Text(acp::TextContent::new(text.to_owned())),
                    )),
                ))),
            )
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn genui_backup_roundtrip_checks_receipt_and_mutable_state() {
        let source = tempdir().unwrap();
        let stage = tempdir().unwrap();
        let home = tempdir().unwrap();
        let base = tempdir().unwrap();
        let id = seed(source.path(), source.path(), "交互面板").await;
        let dir = list(source.path())
            .unwrap()
            .into_iter()
            .find(|s| s.id == id)
            .unwrap()
            .path;
        let receipt = serde_json::json!({"schemaVersion":1,"widgetId":Uuid::now_v7().to_string(),"revision":1,
            "promptId":"p","toolCallId":"c","mode":"declarative","title":"结果","fallbackText":"摘要"});
        let record = serde_json::json!({"receipt":receipt,"promptIndex":0,"stateVersion":2,"state":{"k":4},
            "spec":{"title":"结果","fallbackText":"摘要","mode":"declarative","content":{"type":"metric","value":"$k"}}});
        fs::write(
            dir.join(genui::FILE),
            serde_json::to_vec(&vec![record]).unwrap(),
        )
        .unwrap();
        export(source.path(), stage.path(), std::slice::from_ref(&id)).unwrap();
        let links = SideChats::new();
        let first = plan(home.path(), stage.path(), &links).unwrap();
        apply(
            home.path(),
            stage.path(),
            &first,
            base.path(),
            &HashMap::new(),
            &links,
        )
        .unwrap();
        let restored = list(home.path())
            .unwrap()
            .into_iter()
            .find(|s| s.id == first.session_map[&id])
            .unwrap()
            .path;
        let current = genui::access(&restored, &receipt, None).unwrap();
        assert_eq!(current.state["k"], 4);
        assert_eq!(current.state_version, 2);
        assert!(genui::access(&restored, &receipt, Some((0, serde_json::json!({})))).is_err());
        assert!(allowed("sessions/0/genui.json"));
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
        let links = SideChats::from([(parent.clone(), vec![child.clone()])]);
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

    fn test_binding(account: &str) -> ProjectSessionBinding {
        ProjectSessionBinding {
            account_id: account.into(),
            project_id: Uuid::now_v7().to_string(),
            task_id: Some(Uuid::now_v7().to_string()),
        }
    }

    #[tokio::test]
    async fn organization_dedup_is_scoped_and_preserves_follow_up_and_binding() {
        let source = tempdir().unwrap();
        let personal = tempdir().unwrap();
        let protected = tempdir().unwrap();
        let home = tempdir().unwrap();
        let base = tempdir().unwrap();
        let source = source.path();
        let home = home.path();
        let links = BTreeMap::new();
        let owners = HashMap::new();
        let id = seed(source, source, "同一份历史").await;
        let ids = std::slice::from_ref(&id);
        // Even a previously imported unbound copy with identical content
        // must never be reused as a bound session.
        export(source, personal.path(), ids).unwrap();
        let unbound = plan(home, personal.path(), &links).unwrap();
        apply(
            home,
            personal.path(),
            &unbound,
            base.path(),
            &owners,
            &links,
        )
        .unwrap();

        let binding = test_binding("account-a");
        install_binding(source, &id, &binding).unwrap();
        let permitted = bindings(source).unwrap();
        assert_eq!(permitted[&id], binding);
        assert!(export(source, protected.path(), ids).is_err());
        export_organization(source, protected.path(), ids, &permitted, 1).unwrap();
        assert!(protected.path().join("sessions/1/summary.json").is_file());
        assert!(plan(home, protected.path(), &links).is_err());
        let prepare = || plan_including(home, protected.path(), &links, &permitted).unwrap();
        let first = prepare();
        assert_eq!(first.added_ids, ids);
        let local = &first.session_map[&id];
        assert_ne!(local, &unbound.session_map[&id]);
        apply(home, protected.path(), &first, base.path(), &owners, &links).unwrap();
        assert_eq!(bindings(home).unwrap()[local], binding);
        assert_eq!(list(home).unwrap().len(), 1);
        assert_eq!(prepare().session_map, first.session_map);
        assert_eq!(
            plan(home, personal.path(), &links).unwrap().session_map,
            unbound.session_map
        );

        let state = meta::read_state_from(&home.join(META), true).unwrap();
        let info = Info {
            id: acp::SessionId::new(local.clone()),
            cwd: state.session_workspaces[local].clone(),
        };
        let store = JsonlStorageAdapter::with_root(home.to_owned());
        append_turn(&store, &info, "续聊").await;
        let retry = prepare();
        assert!(retry.added_ids.is_empty());
        assert_eq!(retry.session_map[&id], *local);
        apply(home, protected.path(), &retry, base.path(), &owners, &links).unwrap();
        assert_eq!(
            store.load_session(&info).await.unwrap().chat_history.len(),
            2
        );

        let path = home.join(BINDING_DIR).join(format!("{local}.json"));
        fs::remove_file(&path).unwrap();
        let mut excluded = HashSet::new();
        assert_eq!(list_with_exclusions(home, &mut excluded).unwrap().len(), 1);
        assert!(excluded.contains(local));
        assert!(export(home, personal.path(), std::slice::from_ref(local)).is_err());
        let mut other = binding.clone();
        other.account_id = "account-b".into();
        fs::write(&path, serde_json::to_vec(&other).unwrap()).unwrap();
        assert_eq!(prepare().added_ids, ids);
        fs::write(&path, serde_json::to_vec(&binding).unwrap()).unwrap();
        rollback(home, &first);
        assert!(!path.exists());
        assert_eq!(list(home).unwrap().len(), 1);
    }

    #[tokio::test]
    async fn organization_export_rejects_stale_bindings_and_import_never_clobbers() {
        let source = tempdir().unwrap();
        let stage = tempdir().unwrap();
        let home = tempdir().unwrap();
        let base = tempdir().unwrap();
        let source = source.path();
        let home = home.path();
        let stage = stage.path();
        let id = seed(source, source, "受保护").await;
        let ids = std::slice::from_ref(&id);
        let binding = test_binding("account-a");
        let other = test_binding("account-b");
        let permitted = Bindings::from([(id.clone(), binding.clone())]);
        let mut excluded = HashSet::new();
        assert!(list_including(source, &mut excluded, &permitted)
            .unwrap()
            .is_empty());
        assert!(excluded.contains(&id));
        assert!(export_organization(source, stage, ids, &permitted, 0).is_err());
        install_binding(source, &id, &other).unwrap();
        assert!(export_organization(source, stage, ids, &permitted, 0).is_err());
        let path = source.join(BINDING_DIR).join(format!("{id}.json"));
        fs::write(&path, vec![0u8; MAX_BINDING as usize + 1]).unwrap();
        assert!(bindings(source).unwrap().is_empty());
        assert!(list(source).unwrap().is_empty());
        fs::write(&path, serde_json::to_vec(&binding).unwrap()).unwrap();
        export_organization(source, stage, ids, &permitted, 0).unwrap();

        let links = BTreeMap::new();
        let plan = plan_including(home, stage, &links, &permitted).unwrap();
        let local = &plan.session_map[&id];
        install_binding(home, local, &other).unwrap();
        assert!(apply(home, stage, &plan, base.path(), &HashMap::new(), &links).is_err());
        assert_eq!(bindings(home).unwrap()[local], other);
        fs::remove_file(home.join(BINDING_DIR).join(format!("{local}.json"))).unwrap();
        fs::write(stage.join("sessions/0/updates.jsonl"), b"{}\n").unwrap();
        assert!(apply(home, stage, &plan, base.path(), &HashMap::new(), &links).is_err());
        assert!(bindings(home).unwrap().is_empty());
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
