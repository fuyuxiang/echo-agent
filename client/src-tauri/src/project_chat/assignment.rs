//! Read-only task proposals. The model never receives project paths, file contents,
//! personal memory or a tool handle. Only a subsequent user action can create tasks.
use super::{
    current_document_signature, experts, invalidate_document_evidence, model_client,
    project_database, project_record, read_message, ExpertMode, LocalEvidence, ProjectModelCall,
    MAX_CONTEXT_CHARS, USER,
};
use rusqlite::Connection;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashSet;
use tauri::AppHandle;

const PROMPT: &str = include_str!("../../../src/lib/project-assignment-prompt.txt");

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Source {
    id: String,
    revision: u32,
}

fn selected_context(
    connection: &Connection,
    project: &Value,
    sources: &[Source],
) -> Result<Value, String> {
    let mut seen = HashSet::new();
    if !(1..=20).contains(&sources.len()) || sources.iter().any(|s| !seen.insert(&s.id)) {
        return Err("请选取 1 至 20 条不同的消息。".into());
    }
    let allowed = LocalEvidence::from_project(project);
    let mut messages = Vec::new();
    for source in sources {
        let mut value = read_message(connection, &source.id)?
            .filter(|m| !m.retracted && m.revision == source.revision && m.author.kind != "system")
            .ok_or("所选消息已变更或撤回，请重新选择。")?;
        if allowed.project_message(&mut value) {
            return Err("部分消息引用的资料已移除，请重新选择。".into());
        }
        messages.push(json!({
            "id": value.id, "text": value.text, "author": value.author,
            "attachments": value.attachments, "references": value.references,
            "mentionIds": value.mention_ids,
        }));
    }
    let experts = experts(connection)?
        .into_iter()
        .filter(|e| e.profile.mode != ExpertMode::Paused)
        .map(|e| json!({"id": e.id, "name": e.profile.name}))
        .collect::<Vec<_>>();
    let data = json!({
        "today": chrono::Local::now().date_naive().to_string(),
        "members": [{"id": USER, "name": "我"}],
        "experts": experts, "messages": messages
    });
    if data.to_string().chars().count() > MAX_CONTEXT_CHARS {
        return Err("所选讨论过长，请减少消息数量。".into());
    }
    Ok(data)
}

fn local_context(project_id: &str, sources: &[Source]) -> Result<Value, String> {
    let project = project_record(project_id)?;
    let mut connection = project_database(project_id)?;
    invalidate_document_evidence(&mut connection, |id| {
        current_document_signature(project_id, &project, id)
    })?;
    selected_context(&connection, &project, sources)
}

#[tauri::command]
pub async fn project_conversation_plan_tasks(
    app: AppHandle,
    project_id: String,
    sources: Vec<Source>,
    model_id: String,
) -> Result<String, String> {
    let data = local_context(&project_id, &sources)?;
    let call = ProjectModelCall {
        app: &app,
        project_id: &project_id,
        client: model_client()?,
    };
    let result = call.complete(&model_id, PROMPT, data.clone()).await?;
    if local_context(&project_id, &sources)? != data {
        return Err("讨论内容或专家已变更，请重新提取。".into());
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::project_chat::{author, insert_message, open, Message};

    #[test]
    fn planning_reads_only_selected_visible_revisions() {
        let dir = tempfile::tempdir().unwrap();
        let connection = open(&dir.path().join("chat.db")).unwrap();
        for (id, text, retracted) in [
            ("a", "选择", false),
            ("b", "其他消息", false),
            ("c", "已撤回", true),
        ] {
            let message = Message {
                id: id.into(),
                sequence: 1,
                author: author(USER, "我", "human"),
                text: text.into(),
                created_at: 1,
                revision: 2,
                retracted,
                edited_at: None,
                reply_to: None,
                references: vec![],
                attachments: vec![],
                mention_ids: vec![],
                collaboration: None,
            };
            insert_message(&connection, &message, id).unwrap();
        }
        let project = json!({"cwd": "/private/secret"});
        let source = |id: &str, revision| Source {
            id: id.to_string(),
            revision,
        };
        let context = selected_context(&connection, &project, &[source("a", 2)]).unwrap();
        assert_eq!(context["messages"][0]["text"], "选择");
        assert!(!context.to_string().contains("其他消息"));
        assert!(!context.to_string().contains("secret"));
        for invalid in [source("a", 1), source("c", 2), source("missing", 1)] {
            assert!(selected_context(&connection, &project, &[invalid]).is_err());
        }
    }
}
