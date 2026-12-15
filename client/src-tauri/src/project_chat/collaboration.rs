use super::{
    definition, items, project_database, read_message, require_pending_job, Expert, ExpertMode,
    Job, Message,
};
use crate::groups::{self, CreateInput, Knowledge, SendInput};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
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

/// The sender already validated the selected IDs and removed duplicates.
pub(super) fn from_selection(ids: &[String]) -> Result<Link, String> {
    if ids.len() < 2 || ids.iter().any(|id| id == super::ECHO) {
        return Err("协作执行需要至少两位项目专家，请检查提及的成员".into());
    }
    Ok(Link {
        group_id: uuid::Uuid::now_v7().to_string(),
        expert_ids: ids.to_vec(),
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
    let (group, is_new) = groups::prepare_project_group(app, project_id, CreateInput {
        expected_organization_generation: None,
        project_id: None,
        project_task_id: None,
        request_id: Some(link.group_id.clone()),
        name: source.text.chars().take(64).collect(),
        goal: None,
        cwd: cwd.into(),
        model_id,
        members: names,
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
