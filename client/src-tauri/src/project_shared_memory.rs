//! Resolve AI-classified team facts from a freshly authorized snapshot. The
//! local pin contains only IDs and versions. It cannot stand in for access.
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{fs, path::Path};

const LIMIT: usize = 8;

fn identifier(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// A module is one source-backed name, not a pattern. A reference to FastAPI
/// does not opt a task into API. Explicit exclusions take priority.
pub(crate) fn matches_module(module: &str, query: &str) -> bool {
    let name = module.trim().to_lowercase();
    if name.is_empty() || name.len() > 240 {
        return false;
    }
    let query = query.to_lowercase();
    let mut found = false;
    for (i, _) in query.match_indices(&name) {
        let before = &query[..i];
        let after = &query[i + name.len()..];
        if (name.starts_with(identifier) && before.ends_with(identifier))
            || (name.ends_with(identifier) && after.starts_with(identifier))
        {
            continue;
        }
        let prefix = before.trim_end();
        if [
            "不涉及",
            "不含",
            "不包括",
            "不用",
            "不改",
            "不改动",
            "不动",
            "不处理",
            "不考虑",
            "不使用",
            "排除",
            "不依赖",
            "忽略",
            "跳过",
            "无需修改",
            "无需改动",
            "without",
            "exclude",
            "excluding",
            "except",
            "not",
        ]
        .iter()
        .any(|word| prefix.ends_with(word))
            || ["除外", "不动", "不改", "无需改动", "不在范围"]
                .iter()
                .any(|word| after.trim_start().starts_with(word))
        {
            return false;
        }
        found = true;
    }
    found
}

#[derive(Serialize, Deserialize, Debug, PartialEq)]
struct Pin {
    id: String,
    revision: u64,
    required: bool,
}

fn active(item: &Value) -> Option<Pin> {
    let id = item["id"].as_str()?;
    let revision = item["revision"].as_u64()?;
    let required = match item["kind"].as_str()? {
        "constraint" => true,
        "experience" => false,
        _ => return None,
    };
    if item["status"] != "active"
        || revision == 0
        || id.is_empty()
        || id.len() > 128
        || (!id.starts_with("decision:")
            && !item["sourceMessageId"]
                .as_str()
                .is_some_and(|s| !s.is_empty()))
        || !item["topic"].as_str().is_some_and(|s| !s.trim().is_empty())
        || !item["content"]
            .as_str()
            .is_some_and(|s| !s.trim().is_empty() && s.len() <= 4096)
        || !matches!(item.get("module"), Some(Value::Null | Value::String(_)))
    {
        return None;
    }
    Some(Pin {
        id: id.into(),
        revision,
        required,
    })
}

fn select(records: &[Value], query: &str) -> Vec<Pin> {
    let mut choices = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for item in records {
        let Some(pin) = active(item) else { continue };
        let scoped = item["module"].as_str();
        if scoped.is_some_and(|m| {
            if pin.id.starts_with("decision:") {
                !m.split([',', '，', '、', '/'])
                    .any(|s| matches_module(s, query))
            } else {
                !matches_module(m, query)
            }
        }) {
            continue;
        }
        let relevant = matches_module(item["topic"].as_str().unwrap_or_default(), query);
        if !pin.required && scoped.is_none() && !relevant {
            continue;
        }
        if seen.insert(pin.id.clone()) {
            choices.push((pin, relevant));
        }
    }
    choices.sort_by_key(|(pin, relevant)| (!pin.required, !*relevant));
    choices
        .into_iter()
        .take(LIMIT)
        .map(|(pin, _)| pin)
        .collect()
}

fn resolve(records: &[Value], pins: &[Pin]) -> Result<Vec<Value>, String> {
    let mut evidence = Vec::new();
    for pin in pins {
        let record = records
            .iter()
            .find(|r| r["id"] == pin.id && active(r).as_ref() == Some(pin));
        if let Some(r) = record {
            evidence.push(json!({
                "id":pin.id, "revision":pin.revision, "sourceMessageId":r["sourceMessageId"],
                "kind":r["kind"], "module":r["module"], "content":r["content"],
                "sourceDecisionId":pin.id.strip_prefix("decision:"),
            }));
        } else if pin.required {
            // An earlier turn can still contain the old requirement. Never
            // substitute, or continue writing under a withdrawn constraint.
            return Err("这次任务引用的项目要求已变化或撤回，请核对后新建任务会话。".into());
        }
    }
    Ok(evidence)
}

// Serialize the first read even across processes. An empty initial selection
// is a real pin: later team messages may not change the ongoing task.
fn frozen(dir: &Path, key: &str, records: &[Value], query: &str) -> Result<Vec<Pin>, String> {
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    crate::paths::harden_private_dir(dir)?;
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(dir.join("selection.lock"))
        .map_err(|e| e.to_string())?;
    lock.lock_exclusive().map_err(|e| e.to_string())?;
    let path = dir.join(format!("{key}.json"));
    match fs::read(&path) {
        Ok(data) => {
            let pins: Vec<Pin> =
                serde_json::from_slice(&data).map_err(|_| "项目依据版本无法读取，请新建会话。")?;
            if pins.len() > LIMIT {
                return Err("项目依据版本异常，请新建会话。".into());
            }
            Ok(pins)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let pins = select(records, query);
            crate::paths::write_private_file(
                &path,
                &serde_json::to_vec(&pins).map_err(|e| e.to_string())?,
            )?;
            Ok(pins)
        }
        Err(e) => Err(e.to_string()),
    }
}

fn key(account: &str, project: &str, task: Option<&str>, owner: &str, group: bool) -> String {
    let identity = json!([account, project, task, owner, group]);
    format!("{:x}", Sha256::digest(identity.to_string().as_bytes()))
}

// Group workers have no individual project conversation row from which to
// obtain manual references. Pin the original project decisions for the group
// as well, instead of passing every /ask answer to every worker on every turn.
fn group_decisions(snapshot: &Value) -> Vec<Value> {
    snapshot["decisions"].as_array().into_iter().flatten().filter_map(|d| {
        if d["status"] != "active" { return None; }
        let text = d["content"].as_str()?.trim();
        let scope = text.strip_prefix("[范围:").or_else(|| text.strip_prefix("[范围："))
            .and_then(|rest| rest.split_once(']').map(|(name, _)| name.trim()));
        let module = match scope {
            Some("全项目") | None => None,
            Some(names) => Some(names),
        };
        let experience = text.split_once(']').filter(|_| scope.is_some()).map_or(text, |(_, s)| s.trim_start()).starts_with("[经验]");
        Some(json!({
            "id":format!("decision:{}", d["id"].as_str()?), "revision":d["revision"],
            "status":"active", "topic":"项目决定", "module":module,
            "kind": if experience { "experience" } else { "constraint" },
            "sourceMessageId":d["sourceMessageId"], "content":text.chars().take(1200).collect::<String>()
        }))
    }).collect()
}

pub(crate) fn context(
    snapshot: &Value,
    account: &str,
    task_id: Option<&str>,
    session: &str,
    group: bool,
    question: &str,
) -> Result<Vec<Value>, String> {
    let dir = crate::paths::echo_agent_home_dir().join("project-memory-pins");
    context_at(&dir, snapshot, account, task_id, session, group, question)
}

fn context_at(
    dir: &Path,
    snapshot: &Value,
    account: &str,
    task_id: Option<&str>,
    session: &str,
    group: bool,
    question: &str,
) -> Result<Vec<Value>, String> {
    let project = snapshot["id"].as_str().ok_or("项目身份不可用")?;
    let query = if let Some(id) = task_id {
        let task = snapshot["tasks"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|t| t["id"] == id)
            .ok_or("任务已不可见，请重新打开项目。")?;
        ["title", "description", "expectedOutputs", "acceptance"]
            .into_iter()
            .filter_map(|field| task[field].as_str())
            .collect::<Vec<_>>()
            .join("\n")
    } else {
        question.chars().take(8000).collect()
    };
    let mut records = if group {
        group_decisions(snapshot)
    } else {
        Vec::new()
    };
    records.extend(
        snapshot["automaticMemories"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|r| {
                !r["id"]
                    .as_str()
                    .is_some_and(|id| id.starts_with("decision:"))
            })
            .cloned(),
    );
    let pins = frozen(
        dir,
        &key(account, project, task_id, session, group),
        &records,
        &query,
    )?;
    resolve(&records, &pins)
}

/// The project Q&A endpoint also returns the rest of the board and unrelated
/// run reports. They must not become a second, unversioned memory channel.
pub(crate) fn citation_in_scope(c: &Value, task_id: Option<&str>) -> bool {
    match c["kind"].as_str() {
        Some("project") => true,
        Some("project_task") => task_id.is_some_and(|id| !id.is_empty() && c["resourceId"] == id),
        Some(
            "pdf" | "docx" | "pptx" | "xlsx" | "md" | "txt" | "image" | "audio" | "video" | "web"
            | "qa" | "meeting",
        ) => c["resourceId"]
            .as_str()
            .is_some_and(|id| !id.trim().is_empty()),
        // A future record type must be reviewed before it can enter a task.
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn note(id: &str, module: Option<&str>, kind: &str) -> Value {
        json!({"id": id, "module":module, "status":"active", "topic":"游标分页", "kind":kind,
            "content":"游标分页在百万行订单上明显更快", "revision":1, "sourceMessageId":"source"})
    }

    #[test]
    fn application_is_scoped_and_ambiguous_inputs_fail_closed() {
        let records = vec![
            note("login", Some("登录"), "experience"),
            note("api", Some("API"), "experience"),
            note("global", None, "constraint"),
            note("tip", None, "experience"),
            note("order", Some("订单"), "experience"),
            note("unknown", None, "draft"),
        ];
        let pins = select(&records, "实现订单导出，不涉及登录，使用 FastAPI");
        assert_eq!(
            pins.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(),
            ["global", "order"]
        );
        assert_eq!(select(&records, "游标分页").len(), 2);
        assert!(matches_module("api", "修复 API 服务"));
        assert!(!matches_module("登录", "登录不改，只修改订单"));
        assert!(!matches_module("API", "exclude API"));
        assert!(!matches_module("login", "login_test"));
        assert!(!matches_module("", "空范围"));
    }

    #[test]
    fn revisions_are_not_silently_replaced() {
        let mut records = vec![
            note("a", Some("订单"), "experience"),
            note("b", None, "constraint"),
        ];
        let pins = select(&records, "订单");
        records[0]["revision"] = json!(2);
        let kept = resolve(&records, &pins).unwrap();
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0]["id"], "b");
        records[1]["status"] = json!("retired");
        assert!(resolve(&records, &pins).is_err());
        assert!(resolve(&[], &pins).is_err());
        assert!(resolve(&[], &[]).unwrap().is_empty());
    }

    #[test]
    fn task_scope_comes_from_the_authorized_task_not_the_next_chat_turn() {
        let dir = tempfile::tempdir().unwrap();
        let context = |snapshot: &Value, user: &str, task: Option<&str>, question: &str| {
            context_at(dir.path(), snapshot, user, task, "session", false, question)
        };
        let mut board = json!({"id":"p","tasks":[{"id":"order","title":"订单查询"}],
            "automaticMemories":[note("login",Some("登录"),"experience"),note("orders",Some("订单"),"constraint")]});
        let shared = context(&board, "alice", Some("order"), "登录").unwrap();
        assert_eq!(shared.len(), 1);
        assert_eq!(shared[0]["id"], "orders");
        assert!(context(&board, "alice", Some("missing"), "订单").is_err());
        let private = context(&board, "alice", None, "登录").unwrap();
        assert_eq!(private[0]["id"], "login");
        assert_eq!(context(&board, "alice", None, "订单").unwrap(), private);
        assert_eq!(context(&board, "bob", None, "订单").unwrap(), shared);
        board["automaticMemories"][1]["revision"] = json!(2);
        assert_eq!(context(&board, "alice", None, "继续").unwrap(), private);
        assert!(context(&board, "alice", Some("order"), "继续").is_err());
        assert!(context(&board, "bob", None, "继续").is_err());
    }

    #[test]
    fn each_task_account_and_project_gets_an_independent_pin() {
        let id = key("alice", "p", Some("t"), "s", false);
        for other in [
            key("bob", "p", Some("t"), "s", false),
            key("alice", "p2", Some("t"), "s", false),
            key("alice", "p", None, "s", false),
            key("alice", "p", Some("t"), "s", true),
            key("alice", "p", Some("t"), "s2", false),
        ] {
            assert_ne!(id, other);
        }
        let dir = tempfile::tempdir().unwrap();
        assert!(frozen(dir.path(), &id, &[], "订单").unwrap().is_empty());
        let records = vec![note("tip", Some("订单"), "experience")];
        assert!(frozen(dir.path(), &id, &records, "订单")
            .unwrap()
            .is_empty());
        assert_eq!(
            frozen(dir.path(), "new", &records, "订单").unwrap().len(),
            1
        );
        let data = fs::read_to_string(dir.path().join("new.json")).unwrap();
        assert!(!data.contains("订单"));
    }

    #[test]
    fn racing_group_workers_share_the_first_selection() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path();
        std::thread::scope(|s| {
            let a = s
                .spawn(|| frozen(path, "group", &[note("first", None, "constraint")], "").unwrap());
            let b = s
                .spawn(|| frozen(path, "group", &[note("other", None, "constraint")], "").unwrap());
            assert_eq!(a.join().unwrap(), b.join().unwrap());
        });
        let board = json!({"decisions":[{"id":"order","revision":2,"status":"active","content":"[范围:订单] [约束] 需脱敏"},
            {"id":"login","revision":3,"status":"active","content":"[范围:登录] [约束] 使用短信"}]});
        let notes = group_decisions(&board);
        let pins = select(&notes, "更新订单");
        assert_eq!(pins.len(), 1);
        assert_eq!(pins[0].id, "decision:order");
    }

    #[test]
    fn unrelated_board_records_cannot_bypass_memory_selection() {
        for kind in [
            "project_run",
            "project_decision",
            "project_memory",
            "private_note",
            "new_unknown_kind",
        ] {
            assert!(!citation_in_scope(
                &json!({"kind":kind,"resourceId":"mine"}),
                Some("mine")
            ));
        }
        let c = json!({"kind":"project_task","resourceId":"mine"});
        assert!(!citation_in_scope(&c, Some("other")));
        assert!(citation_in_scope(&c, Some("mine")));
        assert!(!citation_in_scope(&c, None));
        assert!(citation_in_scope(&json!({"kind":"project"}), None));
        for kind in [
            "pdf", "docx", "pptx", "xlsx", "md", "txt", "image", "audio", "video", "web", "qa",
            "meeting",
        ] {
            assert!(citation_in_scope(
                &json!({"kind":kind,"resourceId":"visible-doc"}),
                Some("mine")
            ));
            assert!(!citation_in_scope(&json!({"kind":kind}), Some("mine")));
        }
    }
}
