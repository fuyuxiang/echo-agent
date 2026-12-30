//! Project identities come from this Echo turn's verified catalog, never
//! from a model-supplied account, project name or filesystem path.
use super::{local_project_target, task_workspace, RUNNING};
use crate::{harness::commands, org, projects, shell_fs::FilesystemAccess};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Destination {
    pub id: String,
    pub name: String,
    pub team: Option<org::ProjectSessionBinding>,
    pub writable: bool,
}

fn find(catalog: &[Destination], id: &str) -> Result<Destination, String> {
    let mut matches = catalog.iter().filter(|entry| entry.id == id);
    let project = matches
        .next()
        .ok_or("请先在本轮查询项目列表，使用返回的项目编号")?;
    if matches.next().is_some() {
        return Err("项目编号不唯一，请先核对目标项目".into());
    }
    Ok(project.clone())
}

fn require_writable(project: Destination) -> Result<Destination, String> {
    if !project.writable {
        return Err("当前项目只读或无法确认执行权限，任务未创建".into());
    }
    Ok(project)
}

pub(super) fn selected(session_id: &str, id: &str) -> Result<Destination, String> {
    require_writable(for_operation(session_id, id)?)
}

pub(super) fn for_operation(session_id: &str, id: &str) -> Result<Destination, String> {
    let running = RUNNING.get_or_init(Default::default).lock().unwrap();
    let live = running.get(session_id).ok_or("当前回合已结束")?;
    let target = find(&live.projects, id)?;
    if live
        .projects
        .iter()
        .filter(|item| item.name.to_lowercase() == target.name.to_lowercase())
        .count()
        > 1
        && !super::handoff::explicit_project(
            session_id,
            live.active.as_deref().ok_or("当前回合已结束")?,
            id,
        )
    {
        return Err("有多个同名项目，请列出候选编号并由用户在消息中指定 #项目编号".into());
    }
    Ok(target)
}

pub(crate) fn project_permission_label(session_id: &str, id: &str) -> Option<String> {
    selected(session_id, id).ok().map(|target| target.label())
}

impl Destination {
    pub(super) fn label(&self) -> String {
        let name = crate::weixin::weixin_list_label(&self.name, 120);
        if self.team.is_some() {
            format!("团队项目《{name}》（仅自己可见）")
        } else {
            format!("个人项目《{name}》")
        }
    }

    pub(super) async fn prepare(&self, app: &AppHandle, text: &str) -> Result<Prepared, String> {
        if !self.writable {
            return Err("无法确认项目执行权限".into());
        }
        let (row, team) = if let Some(binding) = &self.team {
            org::require_shared_project_prompt(text)?;
            let generation = org::authorize_assistant_project(app, binding).await?;
            let row = projects::assistant_project_shortcut(binding, &self.name)?;
            (row, Some((binding.clone(), generation)))
        } else {
            let row = projects::load_local_project(&self.id)?.ok_or("目标项目不存在")?;
            if local_project_target(&row)? != self.name {
                return Err("项目名称已变化，请重新确认".into());
            }
            (row, None)
        };
        Ok(Prepared {
            local_id: row["id"].as_str().ok_or("项目编号无效")?.to_owned(),
            model: row["defaultModelId"]
                .as_str()
                .filter(|id| !id.is_empty())
                .map(str::to_owned),
            row,
            team,
        })
    }
}

pub(super) struct Prepared {
    pub local_id: String,
    pub model: Option<String>,
    row: Value,
    team: Option<(org::ProjectSessionBinding, u64)>,
}

impl Prepared {
    pub(super) async fn register(
        &self,
        app: &AppHandle,
        id: &str,
        text: &str,
    ) -> Result<(), String> {
        if let Some((binding, generation)) = &self.team {
            org::bind_assistant_project(app, id, binding, *generation).await?;
        }
        projects::register_assistant_conversation(
            &self.local_id,
            id,
            text,
            self.team.as_ref().map(|(binding, _)| binding),
        )?;
        let _ = app.emit("projects://assistant-updated", ());
        Ok(())
    }
}

fn directory<'a>(requested: &'a str, row: Option<&'a Value>) -> Result<Option<&'a str>, String> {
    if !requested.is_empty() {
        return Ok(Some(requested));
    }
    let project = row.ok_or("请指定项目或任务工作区")?;
    Ok(project["cwd"].as_str().filter(|cwd| !cwd.is_empty()))
}

pub(super) fn workspace(
    app: &AppHandle,
    requested: &str,
    project: Option<&Prepared>,
) -> Result<String, String> {
    let cwd = match directory(requested, project.map(|item| &item.row))? {
        Some(cwd) => task_workspace(&app.state::<FilesystemAccess>(), cwd)?
            .to_string_lossy()
            .into_owned(),
        None => {
            commands::agent_prepare_task_workspace(app.clone(), uuid::Uuid::now_v7().to_string())?
        }
    };
    if let Some(project) = project {
        projects::check_task_workspace(&project.local_id, std::path::Path::new(&cwd))?;
    }
    if let Some(project) = project.filter(|item| item.team.is_none()) {
        if let Some(experts) = project.row.get("experts").filter(|value| !value.is_null()) {
            let refs =
                serde_json::from_value(experts.clone()).map_err(|_| "项目默认专家配置无效")?;
            crate::agents_store::agents_validate_references(app.state(), cwd.clone(), refs)?;
        }
    }
    Ok(cwd)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn project_name_is_not_an_id_and_the_confirmed_scope_is_preserved() {
        let local = Destination {
            id: "proj_1".into(),
            name: "月报".into(),
            team: None,
            writable: true,
        };
        let team = Destination {
            id: "server-id".into(),
            team: Some(org::ProjectSessionBinding {
                account_id: "account".into(),
                project_id: "server-id".into(),
                task_id: None,
            }),
            ..local.clone()
        };
        let catalog = [local.clone(), team.clone()];
        let lookup = |items: &[Destination], id: &str| find(items, id).and_then(require_writable);
        assert!(lookup(&catalog, "月报").is_err());
        assert!(lookup(&catalog, "missing").is_err());
        assert_eq!(
            lookup(&catalog, "proj_1").unwrap().label(),
            "个人项目《月报》"
        );
        assert_eq!(
            lookup(&catalog, "server-id").unwrap().label(),
            "团队项目《月报》（仅自己可见）"
        );
        assert!(lookup(&[local.clone(), local], "proj_1").is_err());
        let viewer = Destination {
            writable: false,
            ..team
        };
        assert!(lookup(&[viewer], "server-id").is_err());
    }

    #[test]
    fn projects_without_prior_sessions_use_their_directory_or_an_isolated_fallback() {
        let row = json!({"id":"proj_empty", "cwd":"/work/empty", "conversations":[]});
        assert_eq!(directory("", Some(&row)).unwrap(), Some("/work/empty"));
        assert_eq!(
            directory("/selected", Some(&row)).unwrap(),
            Some("/selected")
        );
        assert_eq!(directory("", Some(&json!({}))).unwrap(), None);
        assert!(directory("", None).is_err());
        let parsed = serde_json::from_value::<super::super::Action>(
            json!({"kind":"new","projectId":"proj_empty","text":"整理本周任务"}),
        )
        .unwrap();
        assert!(
            matches!(parsed, super::super::Action::New { project_id: Some(id), cwd, .. } if id == "proj_empty" && cwd.is_empty())
        );
    }
}
