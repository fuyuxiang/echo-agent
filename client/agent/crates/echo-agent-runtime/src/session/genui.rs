//! Session-owned GenUI documents. Only a receipt travels in ACP and model history.
//! There are deliberately no paths, URLs or host commands in the public API.
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{fs, io::Write, path::Path, sync::Mutex};
use uuid::Uuid;

pub const FILE: &str = "genui.json";
const MAX_STORE: usize = 16 * 1024 * 1024;
const MAX_SPEC: usize = 512 * 1024;
const MAX_STATE: usize = 32 * 1024;
static LOCK: Mutex<()> = Mutex::new(());

pub const GUIDANCE: &str = r#"Render an interactive answer directly in this conversation. Use when interaction helps compare, calculate, explore, simulate, prototype or edit; otherwise answer normally. Give a brief text conclusion too. Do not use for permission prompts or external actions. No credentials, network, external assets or files.
declarative content is a node {type, ...props, children?:node[]}. Types: column,row,grid (columns),card,title,text,metric (label,value),badge,divider,table (rows:object[], searchable and sortable),chart (kind:bar|line|pie, rows:[{label,value}]),input,number,slider,select,checkbox,textarea (key,label,min,max,step,options:string[]),button (label,set:object or prompt:string drafted for user review). Initialize keys via initialState. Values can reference "$key" or nested expressions ["add"|"sub"|"mul"|"div"|"pow"|"round"|"min"|"max"|"eq"|"gt"|"if"|"concat", ...args]. Use visible for conditions.
sandbox content is a complete self-contained HTML string with embedded CSS and plain JS. Runs offline in an isolated virtual DOM with events, SVG, basic canvas 2d, timers; no browser layout APIs or imports. window.echo.widgetState, echo.setWidgetState(object) for reload; echo.sendFollowUpMessage(text) drafts only. Bind handlers after markup. Use responsive widths. For a requested change supply baseWidgetId and baseRevision from the referenced receipt, and the complete updated content. Never print source or repeat a successful call."#;

pub fn schema() -> Value {
    json!({"type":"object","additionalProperties":false,
    "required":["title","mode","content","fallbackText"],
    "properties":{
        "title":{"type":"string","maxLength":100},
        "description":{"type":"string","maxLength":500},
        "mode":{"type":"string","enum":["declarative","sandbox"]},
        "content":{"description":"Declarative node or self-contained HTML string","anyOf":[{"type":"object"},{"type":"string"}]},
        "initialState":{"type":"object"},
        "preferredHeight":{"type":"integer","minimum":160,"maximum":1200},
        "fallbackText":{"type":"string","maxLength":2000},
        "baseWidgetId":{"type":"string"},"baseRevision":{"type":"integer","minimum":1}
    }})
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Record {
    pub receipt: Value,
    pub spec: Value,
    pub state: Value,
    pub state_version: u64,
    prompt_index: usize,
}

fn valid_state(state: &Value) -> bool {
    state.is_object() && state.to_string().len() <= MAX_STATE
}

fn validate_node(node: &Value, depth: usize, count: &mut usize) -> Result<(), String> {
    *count += 1;
    if depth > 24 || *count > 512 {
        return Err("组件层级或数量超限".into());
    }
    let kind = node["type"].as_str().unwrap_or_default();
    if !matches!(
        kind,
        "column"
            | "row"
            | "grid"
            | "card"
            | "title"
            | "text"
            | "metric"
            | "badge"
            | "divider"
            | "table"
            | "chart"
            | "input"
            | "number"
            | "slider"
            | "select"
            | "checkbox"
            | "textarea"
            | "button"
    ) {
        return Err("未知组件类型，请使用工具声明的 type".into());
    }
    if matches!(
        kind,
        "input" | "number" | "slider" | "select" | "checkbox" | "textarea"
    ) && !node["key"].as_str().is_some_and(safe_key)
    {
        return Err("输入控件需要 key".into());
    }
    if let Some(children) = node.get("children") {
        for child in children.as_array().ok_or("children 必须是数组")? {
            validate_node(child, depth + 1, count)?;
        }
    }
    Ok(())
}

fn safe_key(key: &str) -> bool {
    !key.is_empty() && key.len() <= 128 && !matches!(key, "__proto__" | "prototype" | "constructor")
}

fn validate(spec: &Value) -> Result<(), String> {
    if spec.to_string().len() > MAX_SPEC {
        return Err("组件超过 512 KiB".into());
    }
    let properties = &schema()["properties"];
    if spec
        .as_object()
        .is_none_or(|s| s.keys().any(|k| properties.get(k).is_none()))
    {
        return Err("组件含未知字段".into());
    }
    for (key, max) in [("title", 100), ("fallbackText", 2000), ("description", 500)] {
        if key == "description" && spec.get(key).is_none() {
            continue;
        }
        if !spec[key]
            .as_str()
            .is_some_and(|s| !s.trim().is_empty() && s.chars().count() <= max)
        {
            return Err(format!("{key} 不能为空且不能超过 {max} 字"));
        }
    }
    if spec.get("initialState").is_some_and(|s| !valid_state(s))
        || spec
            .get("preferredHeight")
            .is_some_and(|h| !h.as_u64().is_some_and(|n| (160..=1200).contains(&n)))
    {
        return Err("初始状态或高度无效".into());
    }
    match spec["mode"].as_str() {
        Some("declarative") => validate_node(&spec["content"], 0, &mut 0),
        Some("sandbox")
            if spec["content"]
                .as_str()
                .is_some_and(|s| !s.trim().is_empty()) =>
        {
            Ok(())
        }
        _ => Err("mode 和 content 类型不匹配".into()),
    }
}

fn io_error(_: impl std::fmt::Display) -> String {
    "无法读写会话交互内容".into()
}

fn read(dir: &Path) -> Result<Vec<Record>, String> {
    let path = dir.join(FILE);
    let meta = match path.symlink_metadata() {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
        other => other.map_err(io_error)?,
    };
    if !meta.is_file() || meta.len() > MAX_STORE as u64 {
        return Err("交互内容文件无效".into());
    }
    let records: Vec<Record> =
        serde_json::from_slice(&fs::read(path).map_err(io_error)?).map_err(io_error)?;
    for r in &records {
        validate(&r.spec)?;
        if !valid_state(&r.state)
            || r.receipt["schemaVersion"] != 1
            || r.receipt["widgetId"]
                .as_str()
                .and_then(|id| Uuid::parse_str(id).ok())
                .is_none()
            || r.receipt["revision"].as_u64().unwrap_or_default() == 0
            || r.receipt["title"] != r.spec["title"]
            || r.receipt["mode"] != r.spec["mode"]
            || r.receipt["fallbackText"] != r.spec["fallbackText"]
        {
            return Err("交互内容校验失败".into());
        }
    }
    Ok(records)
}

fn write(dir: &Path, records: &[Record]) -> Result<(), String> {
    let bytes = serde_json::to_vec(records).map_err(io_error)?;
    if bytes.len() > MAX_STORE {
        return Err("该会话的交互内容已达 16 MiB 上限".into());
    }
    let mut temp = tempfile::NamedTempFile::new_in(dir).map_err(io_error)?;
    temp.write_all(&bytes).map_err(io_error)?;
    temp.as_file().sync_all().map_err(io_error)?;
    temp.persist(dir.join(FILE)).map_err(io_error)?;
    Ok(())
}

pub(crate) fn publish(
    dir: &Path,
    prompt: &str,
    index: usize,
    call: &str,
    args: &str,
) -> Result<Value, String> {
    if args.len() > MAX_SPEC {
        return Err("请缩小组件大小至 512 KiB 以内".into());
    }
    let spec: Value = serde_json::from_str(args).map_err(|_| "请提供合法的 JSON 组件")?;
    validate(&spec)?;
    let _lock = LOCK.lock().map_err(io_error)?;
    let mut records = read(dir)?;
    if let Some(old) = records
        .iter()
        .find(|r| r.receipt["toolCallId"] == call && r.receipt["promptId"] == prompt)
    {
        return if old.spec == spec {
            Ok(old.receipt.clone())
        } else {
            Err("工具调用标识重复".into())
        };
    }
    let (id, revision) = match (spec.get("baseWidgetId"), spec.get("baseRevision")) {
        (None, None) => (json!(Uuid::now_v7().to_string()), 1),
        (Some(id), Some(base)) => {
            let latest = records
                .iter()
                .rev()
                .find(|r| r.receipt["widgetId"] == *id)
                .ok_or("当前会话没有这个组件")?;
            if latest.receipt["revision"] != *base {
                return Err(format!(
                    "组件已更新，最新版本 {}",
                    latest.receipt["revision"]
                ));
            }
            (
                id.clone(),
                base.as_u64()
                    .and_then(|v| v.checked_add(1))
                    .ok_or("无效版本")?,
            )
        }
        _ => return Err("修改组件需要同时指定 baseWidgetId 和 baseRevision".into()),
    };
    let receipt = json!({"schemaVersion":1,"widgetId":id,"revision":revision,"toolCallId":call,"promptId":prompt,
        "title":spec["title"],"mode":spec["mode"],"fallbackText":spec["fallbackText"]});
    let state = spec.get("initialState").cloned().unwrap_or(json!({}));
    records.push(Record {
        receipt: receipt.clone(),
        spec,
        state,
        state_version: 0,
        prompt_index: index,
    });
    write(dir, &records)?;
    Ok(receipt)
}

pub fn access(dir: &Path, receipt: &Value, update: Option<(u64, Value)>) -> Result<Record, String> {
    let _lock = LOCK.lock().map_err(io_error)?;
    let mut records = read(dir)?;
    let index = records
        .iter()
        .position(|r| r.receipt == *receipt)
        .ok_or("该组件已失效或不属于此会话")?;
    if let Some((version, state)) = update {
        let r = &mut records[index];
        if !valid_state(&state) {
            return Err("状态必须是 32 KiB 以内的对象".into());
        }
        if r.state_version != version {
            return Err("组件状态已变化，请重新加载".into());
        }
        r.state = state;
        r.state_version = version.checked_add(1).ok_or("状态版本无效")?;
        write(dir, &records)?;
    }
    Ok(records.swap_remove(index))
}

pub fn snapshot(dir: &Path) -> Result<Option<Vec<u8>>, String> {
    let _lock = LOCK.lock().map_err(io_error)?;
    let records = read(dir)?;
    if records.is_empty() {
        return Ok(None);
    }
    serde_json::to_vec(&records).map(Some).map_err(io_error)
}

pub(crate) fn branch(source: &Path, target: &Path, limit: Option<usize>) -> Result<(), String> {
    let _lock = LOCK.lock().map_err(io_error)?;
    let mut records = read(source)?;
    if records.is_empty() {
        return Ok(());
    }
    records.retain(|r| limit.is_none_or(|n| r.prompt_index < n));
    write(target, &records)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn genui_session_versions_state_and_branches() {
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        let dir = a.path();
        let mut spec = json!({"title":"参数","fallbackText":"摘要","mode":"declarative","content":{"type":"slider","key":"k"}});
        let first = publish(dir, "p", 0, "c", &spec.to_string()).unwrap();
        assert_eq!(publish(dir, "p", 0, "c", &spec.to_string()).unwrap(), first);
        assert!(access(b.path(), &first, None).is_err());
        access(dir, &first, Some((0, json!({"k":5})))).unwrap();
        assert!(access(dir, &first, Some((0, json!({})))).is_err());
        spec["baseWidgetId"] = first["widgetId"].clone();
        spec["baseRevision"] = json!(1);
        let second = publish(dir, "q", 1, "d", &spec.to_string()).unwrap();
        assert_eq!(second["revision"], 2);
        assert!(publish(dir, "r", 2, "e", &spec.to_string()).is_err());
        branch(dir, b.path(), Some(1)).unwrap();
        assert_eq!(access(b.path(), &first, None).unwrap().state["k"], 5);
        assert!(access(b.path(), &second, None).is_err());
        branch(dir, dir, Some(0)).unwrap();
        assert!(snapshot(dir).unwrap().is_none());
    }
    #[test]
    fn genui_rejects_unsupported_and_oversized_content() {
        let dir = tempfile::tempdir().unwrap();
        let mut spec = json!({"title":"组件","fallbackText":"text","mode":"declarative","content":{"type":"exec"}});
        assert!(validate(&spec).is_err());
        spec["mode"] = json!("sandbox");
        spec["content"] = json!("<div>ok</div>");
        let receipt = publish(dir.path(), "p", 0, "id", &spec.to_string()).unwrap();
        assert!(
            access(
                dir.path(),
                &receipt,
                Some((0, json!({"x":"a".repeat(MAX_STATE)})))
            )
            .is_err()
        );
        spec["command"] = json!("open");
        assert!(validate(&spec).is_err());
    }
}
