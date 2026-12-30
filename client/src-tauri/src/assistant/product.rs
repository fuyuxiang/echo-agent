//! Only the main window can prepare a typed business action. The host owns
//! the originating identity, proposal, one-use write grant and reply channel.
use super::*;
use std::collections::BTreeMap;
use tokio::sync::oneshot;

fn catalog() -> &'static BTreeMap<String, String> {
    static OPERATIONS: OnceLock<BTreeMap<String, String>> = OnceLock::new();
    OPERATIONS.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../../../src/lib/assistant-products/catalog.json"
        ))
        .expect("assistant product catalog")
    })
}

pub(super) fn tool() -> Value {
    let mut properties = serde_json::Map::new();
    properties.insert(
        "operation".into(),
        json!({"enum":catalog().keys().collect::<Vec<_>>()}),
    );
    for key in [
        "projectId",
        "target",
        "resourceId",
        "memberId",
        "scopeId",
        "name",
        "text",
        "value",
        "time",
        "day",
    ] {
        properties.insert(key.into(), json!({"type":"string"}));
    }
    json!({
        "name": "assistant_product",
        "description": format!("管理产品。指定项目先在本轮查 assistant_tasks(projects=true) 取 projectId。target 和 resourceId 只用真实编号。写操作等待原入口确认，pending 不是成功。不可传路径、凭据或复制其他项目内容。{}", serde_json::to_string(catalog()).unwrap()),
        "inputSchema":{"type":"object","additionalProperties":false,"properties":properties,"required":["operation"]}
    })
}

fn parse(args: &Value) -> Result<(), String> {
    let op = input(args, "operation", 64)?;
    if !catalog().contains_key(&op) || args["operation"] != op {
        return Err("未登记的助理操作".into());
    }
    for (key, raw) in args.as_object().ok_or("操作参数无效")? {
        let max = match key.as_str() {
            "operation" | "scopeId" | "projectId" | "target" | "resourceId" | "memberId"
            | "time" | "day" => 256,
            "name" | "value" => 240,
            "text" => 1500,
            _ => return Err("不支持的操作参数".into()),
        };
        if !raw.as_str().is_some_and(|s| {
            !s.trim().is_empty()
                && s.chars().count() <= max
                && !s
                    .chars()
                    .any(|c| c.is_control() && !(key == "text" && c == '\n'))
        }) {
            return Err(format!("{key} 参数无效"));
        }
    }
    Ok(())
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct Preview {
    title: String,
    detail: String,
    revision: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct Operation {
    request: Value,
    generation: u64,
    process: Uuid,
    project: Option<Value>,
    team: bool,
    approved: Option<Preview>,
}

impl Operation {
    pub(super) fn current(&self) -> bool {
        self.process == action_process_id()
            && self.generation == crate::org::knowledge_account_generation()
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Reply {
    preview: Option<Preview>,
    result: Option<Value>,
    error: Option<String>,
}

struct Pending {
    op: Operation,
    session: String,
    audience: String,
    prompt: Option<String>,
    claimed: bool,
    authorized: bool,
    tx: oneshot::Sender<Reply>,
}

impl Pending {
    fn claim(&mut self, preview: Option<&Preview>) -> Result<(), String> {
        if !self.claimed && preview.is_none() {
            self.claimed = true;
        } else if self.claimed
            && !self.authorized
            && preview.is_some()
            && preview == self.op.approved.as_ref()
        {
            self.authorized = true;
        } else {
            return Err("操作未获确认、已使用或目标已变化".into());
        }
        Ok(())
    }
}

fn pending() -> &'static Mutex<HashMap<String, Pending>> {
    static PENDING: OnceLock<Mutex<HashMap<String, Pending>>> = OnceLock::new();
    PENDING.get_or_init(Default::default)
}

struct Ticket(String);
impl Drop for Ticket {
    fn drop(&mut self) {
        pending().lock().unwrap().remove(&self.0);
    }
}

#[tauri::command]
pub(crate) async fn assistant_product_authorize(
    window: tauri::WebviewWindow,
    app: AppHandle,
    id: String,
    preview: Option<Preview>,
) -> Result<Value, String> {
    if window.label() != "main" {
        return Err("仅限主窗口".into());
    }
    let (session, audience, request) = {
        let entries = pending().lock().unwrap();
        let item = entries.get(&id).ok_or("助理操作已结束")?;
        (
            item.session.clone(),
            item.audience.clone(),
            item.op.request.clone(),
        )
    };
    check_send_access(&app, &session, Some(&audience)).await?;
    if request["operation"]
        .as_str()
        .is_some_and(|name| name.starts_with("session"))
    {
        let scope = conversation_for_operation(&session, Some(&audience))?;
        let id = input(&request, "target", 256)?;
        target_task(&app, &scope, &id).await?;
        if crate::org::project_binding(&id)?.is_some()
            || (preview.is_some() && has_live_prompt(&id))
        {
            return Err("请使用本人空闲的非组织任务".into());
        }
    }
    let mut entries = pending().lock().unwrap();
    let item = entries.get_mut(&id).ok_or("助理操作已结束")?;
    if !item.op.current()
        || item
            .prompt
            .as_ref()
            .is_some_and(|p| live_prompt(&session).as_ref() != Some(p))
    {
        return Err("组织账号或会话已变化".into());
    }
    item.claim(preview.as_ref())?;
    Ok(
        json!({"id":id, "request":item.op.request, "generation": item.op.generation,
        "project":item.op.project, "team":item.op.team, "approved":item.op.approved,
        "remote":audience != "local"}),
    )
}

#[tauri::command]
pub(crate) fn assistant_product_reply(
    window: tauri::WebviewWindow,
    id: String,
    reply: Reply,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("仅限主窗口".into());
    }
    let item = pending()
        .lock()
        .unwrap()
        .remove(&id)
        .ok_or("助理操作已结束")?;
    if reply.error.is_none() && (!item.claimed || (item.op.approved.is_some() && !item.authorized))
    {
        return Err("缺少操作授权".into());
    }
    item.tx.send(reply).map_err(|_| "助理操作已结束".to_owned())
}

async fn exchange(
    app: &AppHandle,
    scope: &Conversation,
    op: Operation,
    prompt: Option<String>,
) -> Result<Reply, String> {
    let session = scope.session_id.clone().ok_or("当前助理会话已失效")?;
    if !op.current() {
        return Err("账号已变化，请重新发起操作".into());
    }
    let ticket = Ticket(Uuid::now_v7().to_string());
    let (tx, rx) = oneshot::channel();
    pending().lock().unwrap().insert(
        ticket.0.clone(),
        Pending {
            op: op.clone(),
            session: session.clone(),
            audience: scope.audience.clone(),
            prompt,
            claimed: false,
            authorized: false,
            tx,
        },
    );
    app.emit_to("main", "assistant://product", &ticket.0)
        .map_err(|_| "无法联系桌面")?;
    let reply = tokio::time::timeout(
        std::time::Duration::from_secs(if op.approved.is_some() { 180 } else { 30 }),
        rx,
    )
    .await
    .map_err(|_| "桌面未及时回执，请核对实际状态后再试")?
    .map_err(|_| "未收到有效回执")?;
    check_send_access(app, &session, Some(&scope.audience)).await?;
    if !op.current() {
        return Err("账号已变化，请核对操作结果".into());
    }
    if let Some(error) = reply.error {
        return Err(error.chars().take(300).collect());
    }
    Ok(reply)
}

pub(super) async fn call(
    app: &AppHandle,
    scope: &Conversation,
    prompt: String,
    args: &Value,
) -> Result<Value, String> {
    parse(args)?;
    let session = scope.session_id.as_deref().ok_or("助理会话已结束")?;
    let target = args["projectId"]
        .as_str()
        .map(|id| project_dispatch::for_operation(session, id))
        .transpose()?;
    let team = target.as_ref().and_then(|t| t.team.as_ref());
    if let Some(binding) = team {
        track_catalog_sources(app, scope, vec![binding.clone()])?;
    }
    let generation = RUNNING
        .get_or_init(Default::default)
        .lock()
        .unwrap()
        .get(session)
        .and_then(|live| live.account_generations.get(&prompt).copied())
        .ok_or("助理账号范围未就绪")?;
    if args["operation"]
        .as_str()
        .is_some_and(|name| name.starts_with("library"))
    {
        let account = crate::org::knowledge_result_account_id(generation).await?;
        remember_library_account(session, &account)?;
    }
    let mut op = Operation {
        request: args.clone(),
        generation,
        process: action_process_id(),
        team: team.is_some(),
        project: target
            .as_ref()
            .map(|t| json!({"id":team.map(|b| &b.project_id).unwrap_or(&t.id),"name":t.name})),
        approved: None,
    };
    let response = exchange(app, scope, op.clone(), Some(prompt.clone())).await?;
    if live_prompt(session) != Some(prompt) {
        return Err("当前回合已结束".into());
    }
    let Some(preview) = response.preview else {
        return response.result.ok_or("桌面未返回操作结果".into());
    };
    if preview.title.is_empty()
        || preview.detail.is_empty()
        || preview.revision.is_empty()
        || preview.detail.len() + preview.title.len() > crate::weixin::MAX_REPLY_BYTES - 320
    {
        return Err("确认说明无效或过长，请缩短内容后重新发起".into());
    }
    op.approved = Some(preview.clone());
    let proposal = propose(
        scope,
        Action::Product {
            operation: Box::new(op),
        },
        target,
        None,
        preview.title,
        preview.detail,
    )?;
    if scope.audience == "local" {
        app.emit_to("main", "assistant://handoff", session)
            .map_err(|_| "无法显示操作确认")?;
    } else {
        crate::weixin::request_handoff(
            &scope.audience,
            session,
            &proposal.id,
            &proposal.title,
            &proposal.detail,
            &[],
        )?;
        update(|store| {
            let item = store
                .actions
                .iter_mut()
                .find(|a| a.session_id == session && a.id == proposal.id)
                .ok_or("申请已失效")?;
            item.weixin_presented = true;
            Ok(())
        })?;
    }
    Ok(json!({"status":"pending","message":"等待本人在原入口确认，操作未执行。请勿重复提交。"}))
}

pub(super) async fn apply(
    app: &AppHandle,
    scope: &Conversation,
    op: Operation,
) -> Result<String, String> {
    if op.approved.is_none() {
        return Err("该操作需要预览并确认".into());
    }
    let result = exchange(app, scope, op, None)
        .await?
        .result
        .ok_or("没有业务结果，请核对目标")?;
    let message = result["message"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or("缺少业务回执，请核对目标")?;
    Ok(message.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reject_arbitrary_commands_and_forged_grants() {
        assert!(parse(&json!({"operation":"createProject","name":"月报"})).is_ok());
        for arg in [
            json!({"operation":"projects_save"}),
            json!({"operation":"createProject","approved":true}),
            json!({"operation":"createProject","path":"/private"}),
            json!({"operation":"inviteMember","accountId":"other"}),
            json!({"operation":"createProject","name":"a\n确认助理 123"}),
        ] {
            assert!(parse(&arg).is_err());
        }
    }

    #[test]
    fn each_write_needs_the_exact_preview_once_after_claim() {
        let preview = Preview {
            title: "发布".into(),
            detail: "团队可见".into(),
            revision: "3".into(),
        };
        let mut item = Pending {
            op: Operation {
                request: json!({}),
                generation: 1,
                process: Uuid::nil(),
                project: None,
                team: true,
                approved: None,
            },
            session: "a".into(),
            audience: "local".into(),
            prompt: None,
            claimed: false,
            authorized: false,
            tx: oneshot::channel().0,
        };
        assert!(item.claim(Some(&preview)).is_err());
        item.claim(None).unwrap();
        assert!(item.claim(Some(&preview)).is_err());
        item.op.approved = Some(preview.clone());
        assert!(item
            .claim(Some(&Preview {
                revision: "4".into(),
                ..preview.clone()
            }))
            .is_err());
        item.claim(Some(&preview)).unwrap();
        assert!(item.claim(Some(&preview)).is_err());
    }
}
