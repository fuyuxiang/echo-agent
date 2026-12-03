use super::{
    definition, items, project_database, read_message, require_pending_job, Expert, ExpertMode,
    Job, Message,
};
use crate::groups::{self, CreateInput, Knowledge, SendInput};
use regex::{Regex, RegexSet};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;
use tauri::{AppHandle, Manager};

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Link {
    group_id: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    expert_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    state: Option<String>,
}

struct Intent {
    quotes: Regex,
    exclusions: RegexSet,
    assignment: Regex,
    joint_assignment: Regex,
    unnamed_assignment: Regex,
}

fn intent() -> &'static Intent {
    static INTENT: OnceLock<Intent> = OnceLock::new();
    INTENT.get_or_init(|| {
        let prefix = r"^(?:(?:请|麻烦|帮我|先|再|然后|接着|同时|并|最后|接下来|现在)\s*)*";
        let name = r"@?\x1f";
        let action = r"(?:修|改|验证|核对|复核|编写|撰写|整理|检查|审查|测试|运行|执行|分析|调研|调查|排查|实现|生成|汇总|处理|完成|评估|设计|回归|交付|查|做)";
        Intent {
            quotes: Regex::new(r"(?ms)```.*?(?:```|$)|`[^`]*`|「[^」]*」|『[^』]*』|“[^”]*”|^\s*>[^\n]*").unwrap(),
            exclusions: RegexSet::new([
                r"[?？]",
                r"(?:怎么|如何|是否|能否|能不能|可不可以|会不会)(?:让|请|安排|叫|把|由|分工)",
                r"(?:先别|暂不|不要|不必|不用|不允许)(?:安排|让|启动|派发|执行|动手)",
                r"(?:只是|只要|只需|仅需|仅做|先做|只做|只|仅|先)(?:讨论|评审|分析方案|给建议|给方案)",
                r"(?:吗|么|怎么样|是否可行|是否合适)\s*[。！!]?\s*$",
            ]).unwrap(),
            assignment: Regex::new(&format!(
                r"{prefix}(?P<delegate>让|叫|请|交给|由|安排)?\s*{name}\s*(?P<responsible>负责)?\s*(?:(?:先|再|来|去|帮我|直接|马上)\s*)*{action}"
            )).unwrap(),
            joint_assignment: Regex::new(&format!(
                r"{prefix}(?:让|叫|请|交给|由|安排)?\s*(?P<names>{name}(?:\s*(?:和|与|及|、|以及|跟|还有|\s+)\s*{name})+)\s*(?:分别|一起|共同|分工|协作)\s*{action}"
            )).unwrap(),
            unnamed_assignment: Regex::new(&format!(
                r"{prefix}(?:让|叫|安排|召集|请)\s*(?:几个|几位|两位|多位|多个|这些|项目里的|项目中|项目内|项目成员中的)?\s*(?:AI\s*)?专家\s*(?:一起|共同|分工|协作|分别)\s*{action}"
            )).unwrap(),
        }
    })
}

fn assigned_experts(text: &str, experts: &[Expert]) -> Vec<String> {
    let rules = intent();
    let body = rules.quotes.replace_all(text, " ");
    if body.contains('\x1f')
        || groups::discussion_only_request(&body)
        || rules.exclusions.is_match(&body)
    {
        return Vec::new();
    }
    let mut experts = experts.iter().collect::<Vec<_>>();
    // Match longer names first so a shorter expert name cannot claim a prefix.
    experts.sort_by_key(|expert| std::cmp::Reverse(expert.profile.name.len()));
    if experts.is_empty() {
        return Vec::new();
    }
    let pattern = Regex::new(
        &experts
            .iter()
            .map(|expert| regex::escape(&expert.profile.name))
            .collect::<Vec<_>>()
            .join("|"),
    )
    .expect("escaped expert names form a valid pattern");
    let mut selected = HashSet::new();
    let mut explicit = false;
    for clause in body.split(['，', ',', '。', '；', ';', '！', '!', '\n']) {
        let clause = clause.trim();
        let names = pattern
            .find_iter(clause)
            .map(|name| name.as_str())
            .collect::<Vec<_>>();
        let masked = pattern.replace_all(clause, "\x1f");
        if rules.unnamed_assignment.is_match(clause) {
            return experts
                .into_iter()
                .filter(|expert| expert.profile.mode != ExpertMode::Paused)
                .map(|expert| expert.id.clone())
                .collect();
        }
        let joint = rules
            .joint_assignment
            .captures(&masked)
            .and_then(|matched| matched.name("names"))
            .map(|names| names.as_str().matches('\x1f').count());
        let assignment = rules.assignment.captures(&masked);
        if joint.is_none() && assignment.is_none() {
            continue;
        }
        explicit |= joint.is_some()
            || clause.contains('@')
            || assignment.is_some_and(|matched| {
                matched.name("delegate").is_some() || matched.name("responsible").is_some()
            })
            || clause.starts_with(['请', '先', '由']);
        for name in names.into_iter().take(joint.unwrap_or(1)) {
            selected.insert(name);
        }
    }
    if !explicit {
        return Vec::new();
    }
    if selected.iter().any(|name| {
        experts
            .iter()
            .filter(|expert| expert.profile.name == *name)
            .count()
            != 1
    }) {
        return Vec::new();
    }
    experts
        .into_iter()
        .filter(|expert| selected.contains(expert.profile.name.as_str()))
        .map(|expert| expert.id.clone())
        .collect()
}

pub(super) fn from_message(text: &str, experts: &[Expert]) -> Option<Link> {
    let expert_ids = assigned_experts(text, experts);
    (expert_ids.len() >= 2).then(|| Link {
        group_id: uuid::Uuid::now_v7().to_string(),
        expert_ids,
        state: None,
    })
}

pub(super) fn read_state(connection: &Connection, message: &mut Message) -> Result<(), String> {
    if let Some(link) = &mut message.collaboration {
        link.state = connection
            .query_row(
                "SELECT state FROM replies WHERE message_id=?1",
                [&message.id],
                |row| row.get(0),
            )
            .optional()
            .map_err(super::error)?;
        link.expert_ids.clear();
    }
    Ok(())
}

fn roster(connection: &Connection, link: &Link) -> Result<Vec<(Expert, String)>, String> {
    link.expert_ids
        .iter()
        .map(|id| {
            definition(connection, id)?
                .filter(|(expert, _)| expert.profile.mode != ExpertMode::Paused)
                .ok_or_else(|| "派发前有项目专家已暂停或移除，请检查成员后再继续".into())
        })
        .collect()
}

pub(super) async fn launch(
    app: &AppHandle,
    project_id: &str,
    project: &serde_json::Value,
    job: &Job,
    source: &Message,
    link: &Link,
    model_id: String,
) -> Result<(), String> {
    let cwd = project["cwd"]
        .as_str()
        .filter(|cwd| !cwd.trim().is_empty())
        .ok_or("请先在项目设置中选择协作使用的工作区，再重试")?;
    let members = {
        let connection = project_database(project_id)?;
        require_pending_job(&connection, job)?;
        roster(&connection, link)?
    };
    let profiles = members
        .iter()
        .map(|(expert, raw)| (expert.profile.name.clone(), raw.clone()))
        .collect::<HashMap<_, _>>();
    let roles = members
        .iter()
        .filter_map(|(expert, _)| Some((expert.profile.name.clone(), expert.profile.role.clone()?)))
        .collect();
    let names = members
        .iter()
        .map(|(expert, _)| expert.profile.name.clone())
        .collect();
    let (group, is_new) = groups::prepare_project_group(app, CreateInput {
        expected_organization_generation: None,
        project_id: None,
        project_task_id: None,
        request_id: Some(link.group_id.clone()),
        name: source.text.chars().take(64).collect(),
        goal: None,
        cwd: cwd.into(),
        model_id,
        members: names,
        source_session_id: None,
        source_team_id: None,
        reference_text: None,
        roles: Some(roles),
        models: None,
        coordinator_name: None,
        coordinator_role: Some("按用户明确的分工调用专家执行。等待真实结果再汇总；有前置依赖时，先完成前置工作再派发后续工作。".into()),
    }, &profiles).await?;

    let current_project = super::project_record(project_id)?;
    if current_project["cwd"].as_str() != Some(cwd) {
        return Err("协作工作区已更改，请核对项目设置后重试".into());
    }
    let mut connection = project_database(project_id)?;
    let tx = connection
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(super::error)?;
    require_pending_job(&tx, job)?;
    let current_members = roster(&tx, link)?;
    if current_members
        .iter()
        .zip(&members)
        .any(|((current, _), (previous, _))| current.revision != previous.revision)
    {
        return Err("项目专家配置已更新，请重试协作".into());
    }
    let assets = items(&current_project, "assets");
    let filesystem = app.state::<crate::shell_fs::FilesystemAccess>();
    let attachment_ids = source
        .attachments
        .iter()
        .map(|item| item.id.as_str())
        .chain(
            source
                .references
                .iter()
                .filter(|item| item.kind == "document")
                .map(|item| item.id.as_str()),
        )
        .collect::<HashSet<_>>();
    let attachments = attachment_ids
        .into_iter()
        .map(|id| {
            let path = crate::projects::project_conversation_asset(project_id, assets, id)?;
            filesystem
                .authorize_file(&path)
                .map(|path| path.to_string_lossy().into_owned())
        })
        .collect::<Result<Vec<_>, String>>()?;
    let context = source
        .reply_to
        .as_deref()
        .map(|id| {
            read_message(&tx, id)?
                .filter(|message| !message.retracted)
                .map(|message| format!("来源项目消息（仅供参考）：\n{}", message.text))
                .ok_or_else(|| "被引用的项目消息已撤回或删除".to_string())
        })
        .transpose()?
        .unwrap_or_default();
    let coordinator = group.coordinator_id.clone();
    let admission = groups::admit_project_group(
        app,
        group,
        is_new,
        &SendInput {
            new_request: true,
            request_id: None,
            source_request_id: None,
            source_attachment_paths: None,
            id: source.id.clone(),
            text: source.text.clone(),
            member_ids: vec![coordinator],
            discussion: false,
            attachments,
            reply_to: None,
            knowledge: Knowledge {
                context,
                ..Knowledge::default()
            },
        },
    )?;
    tx.commit().map_err(super::error)?;
    if admission {
        groups::kick_project_group(app.clone(), link.group_id.clone());
    }
    Ok(())
}
