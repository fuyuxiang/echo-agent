use std::{
    collections::{HashMap, HashSet},
    sync::LazyLock,
};

use futures::{stream, StreamExt};
use serde_json::Value;
use tauri::{AppHandle, Manager};

use super::{conversation_for_operation, conversation_scope_current, list_local_tasks};
use crate::{
    org::{self, AssistantProjectReader},
    projects::{local_project_chat_task, read_project_catalog},
    sessions::SessionSummary,
    shell_fs::FilesystemAccess,
    weixin::{self, ProjectReplySource},
};

#[derive(Debug, PartialEq, Eq)]
pub(super) struct ProjectQuery {
    target: Option<String>,
    view: ProjectView,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ProjectView {
    Overview,
    Progress,
    Todo,
    Blockers,
    Summary,
}

impl ProjectQuery {
    pub(super) fn parse(message: &str) -> Option<Self> {
        static LIST: LazyLock<regex::Regex> = LazyLock::new(|| {
            regex::Regex::new(concat!(
                r"^(?:请)?(?:帮我)?(?:看一下|看看|查一下|查查|查询一下|查询|列出|告诉我)?",
                r"(?:现在|当前|目前)?(?:(?:还有|有)?哪些项目|项目列表|项目清单)$"
            ))
            .expect("valid project list question pattern")
        });
        static DETAIL: LazyLock<regex::Regex> = LazyLock::new(|| {
            regex::Regex::new(concat!(
                r"^(?:请)?(?:(?:帮我)?(?:看一下|看看|查一下|查查|查询一下|查询|列出|告诉我)\s*)?",
                r"(?:(?:所有|全部|各|当前|哪些)?项目|项目《(?<named>[^《》\r\n]{1,120})》|《(?<quoted>[^《》\r\n]{1,120})》(?:项目)?)",
                r"的?(?:有(?:哪些|什么)?)?(?<view>(?:(?:进度|进展)[、和])?待办(?:事项)?(?:[、和](?:阻塞(?:情况)?))?|进度|进展|阻塞(?:情况)?)",
                r"(?:怎么样|如何|有哪些|有什么|吗)?$"
            )).expect("valid project detail question pattern")
        });
        static NAMED: LazyLock<regex::Regex> = LazyLock::new(|| {
            regex::Regex::new(concat!(
                r"^(?:请)?(?:帮我)?(?:看一下|看看|查一下|查查|查询一下|查询|列出|告诉我)\s*",
                r"(?<plain>[\p{L}\p{N} _·-]{1,120}?)项目的?(?:有(?:哪些|什么)?)?",
                r"(?<view>(?:(?:进度|进展)[、和])?待办(?:事项)?(?:[、和](?:阻塞(?:情况)?))?|进度|进展|阻塞(?:情况)?)(?:怎么样|如何|有哪些|有什么|吗)?$"
            )).expect("valid named project question pattern")
        });
        let message = message
            .trim()
            .trim_end_matches(['？', '?', '。', '！', '!'])
            .trim_end();
        if LIST.is_match(message) {
            return Some(Self {
                target: None,
                view: ProjectView::Overview,
            });
        }
        let captures = DETAIL
            .captures(message)
            .or_else(|| NAMED.captures(message))?;
        let target = ["named", "quoted", "plain"].into_iter().find_map(|name| {
            captures
                .name(name)
                .map(|value| value.as_str().trim().to_owned())
        });
        let view = match &captures["view"] {
            "进度" | "进展" => ProjectView::Progress,
            "待办" | "待办事项" => ProjectView::Todo,
            "阻塞" | "阻塞情况" => ProjectView::Blockers,
            _ => ProjectView::Summary,
        };
        Some(Self { target, view })
    }

    fn matches(&self, project: &Value) -> bool {
        self.target.as_deref().is_none_or(|name| {
            project["name"]
                .as_str()
                .is_some_and(|title| title.to_lowercase() == name.to_lowercase())
        })
    }

    pub(super) async fn reply(
        self,
        app: &AppHandle,
        session_id: &str,
        prompt_id: &str,
        audience: Option<&str>,
    ) -> Result<String, String> {
        let scope = conversation_for_operation(session_id, audience)?;
        if !conversation_scope_current(app, &scope).await? {
            return Err("微信或组织项目范围已变化，无法查询项目".into());
        }

        let weixin = scope.audience != "local";
        let workspaces = weixin
            .then(|| weixin::assistant_workspaces(&scope.audience))
            .transpose()?;
        let sessions = if weixin {
            weixin::assistant_sessions(app, &scope.audience)?
        } else {
            list_local_tasks(app, true)?
        };
        let sessions: HashMap<_, _> = sessions
            .iter()
            .map(|task| (task.session_id.as_str(), task))
            .collect();
        let access = app.state::<FilesystemAccess>();
        let reader = AssistantProjectReader::current(app).await;
        let account = reader.as_ref().map(AssistantProjectReader::account_id);
        let mut projects: Vec<_> = read_project_catalog()?
            .into_iter()
            .filter(|project| self.matches(project))
            .filter_map(|project| {
                let full_workspace = workspaces.as_ref().is_none_or(|roots| {
                    project["cwd"].as_str().is_some_and(|cwd| {
                        access.require_workspace(cwd).is_ok_and(|path| {
                            roots.iter().any(|root| path == std::path::Path::new(root))
                        })
                    })
                });
                personal_project(&project, &sessions, full_workspace, weixin, account)
            })
            .collect();

        let mut incomplete = false;
        if let Some(reader) = reader {
            let mut grants = HashMap::<String, Vec<ProjectReplySource>>::new();
            if weixin {
                for id in sessions.keys() {
                    if let Ok(Some(binding)) = org::project_binding(id) {
                        if binding.account_id == reader.account_id() {
                            grants.entry(binding.project_id.clone()).or_default().push(
                                ProjectReplySource {
                                    session_id: (*id).into(),
                                    binding,
                                },
                            );
                        }
                    }
                }
            }
            if !weixin || !grants.is_empty() {
                match reader.list().await {
                    Ok(list) => {
                        let ids: Vec<_> = list
                            .iter()
                            .filter(|project| self.matches(project))
                            .filter_map(|project| project["id"].as_str())
                            .filter(|id| !weixin || grants.contains_key(*id))
                            .map(str::to_owned)
                            .collect();
                        let reader = &reader;
                        let mut snapshots = stream::iter(
                            ids.into_iter()
                                .map(|id| async move { reader.snapshot(&id).await }),
                        )
                        .buffered(4);
                        while let Some(snapshot) = snapshots.next().await {
                            match snapshot {
                                Ok(snapshot) => {
                                    let sources =
                                        grants.get(snapshot["id"].as_str().unwrap_or_default());
                                    if let Some(project) =
                                        team_project(&snapshot, sources.map(Vec::as_slice))
                                    {
                                        merge_team_project(&mut projects, project);
                                    }
                                }
                                Err(_) => incomplete = true,
                            }
                        }
                    }
                    Err(_) => incomplete = true,
                }
                reader.check_current().await?;
            }
        }

        let (reply, displayed) = self.format(&projects, incomplete);
        if weixin {
            let team_sources = projects[..displayed]
                .iter()
                .flat_map(|project| project.sources.iter().cloned())
                .collect();
            weixin::scope_project_reply(app, session_id, prompt_id, &scope.audience, team_sources)?;
        }
        Ok(reply)
    }

    fn format(&self, projects: &[ProjectOverview], incomplete: bool) -> (String, usize) {
        use std::fmt::Write;

        let mut reply = String::new();
        if incomplete {
            reply.push_str("部分团队项目暂时无法核验，以下仅显示已确认的信息。\n\n");
        }
        if projects.is_empty() {
            reply.push_str("当前没有符合条件、可查看的项目。");
            return (reply, 0);
        }
        let _ = write!(reply, "可查看的项目共 {} 个。", projects.len());
        for (index, project) in projects.iter().enumerate() {
            let mut section = format!("\n\n**{}**（{}）", label(&project.name), project.scope);
            let accepted = project.count(WorkState::Accepted);
            let active = project.count(WorkState::Running);
            let remaining = project
                .tasks
                .iter()
                .filter(|task| task.state.todo())
                .count();
            let blocked = project
                .tasks
                .iter()
                .filter(|task| task.state.blocker())
                .count();
            let _ = write!(section, "\n已验收 {accepted}/{} 项 · 进行中 {active} 项 · 待办 {remaining} 项 · 阻塞或等待处理 {blocked} 项", project.tasks.len());
            match self.view {
                ProjectView::Overview => {}
                ProjectView::Progress => {
                    for state in [WorkState::Review, WorkState::Paused, WorkState::Unknown] {
                        let _ = write!(section, " · {} {} 项", state.label(), project.count(state));
                    }
                }
                ProjectView::Todo | ProjectView::Blockers | ProjectView::Summary => {
                    for task in project.tasks.iter().filter(|task| match self.view {
                        ProjectView::Todo => task.state.todo(),
                        ProjectView::Blockers => task.state.blocker(),
                        _ => task.state.todo() || task.state.blocker(),
                    }) {
                        let mut row =
                            format!("\n- {}（{}）", label(&task.title), task.state.label());
                        if let Some(detail) = &task.detail {
                            let _ = write!(row, " · {}", label(detail));
                        }
                        if reply.len() + section.len() + row.len() > weixin::MAX_REPLY_BYTES - 256 {
                            section.push_str("\n其余明细因回复长度未展开。");
                            break;
                        }
                        section.push_str(&row);
                    }
                }
            }
            if reply.len() + section.len() > weixin::MAX_REPLY_BYTES - 128 {
                let _ = write!(reply, "\n\n本次显示前 {index} 个项目。");
                return (reply, index);
            }
            reply.push_str(&section);
        }
        (reply, projects.len())
    }
}

struct ProjectOverview {
    name: String,
    scope: &'static str,
    team_id: Option<String>,
    tasks: Vec<ProjectWorkItem>,
    sources: Vec<ProjectReplySource>,
}

impl ProjectOverview {
    fn count(&self, state: WorkState) -> usize {
        self.tasks.iter().filter(|task| task.state == state).count()
    }
}

struct ProjectWorkItem {
    title: String,
    state: WorkState,
    detail: Option<String>,
    team_task_id: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum WorkState {
    Pending,
    Running,
    Attention,
    Review,
    Accepted,
    Paused,
    Blocked,
    Unknown,
}

impl WorkState {
    fn label(self) -> &'static str {
        match self {
            Self::Pending => "待开始",
            Self::Running => "进行中",
            Self::Attention => "需要处理",
            Self::Review => "待验收",
            Self::Accepted => "已验收",
            Self::Paused => "已暂停",
            Self::Blocked => "有阻塞",
            Self::Unknown => "状态待核对",
        }
    }

    fn todo(self) -> bool {
        matches!(
            self,
            Self::Pending | Self::Attention | Self::Review | Self::Paused
        )
    }

    fn blocker(self) -> bool {
        matches!(self, Self::Blocked | Self::Attention)
    }
}

fn label(text: &str) -> String {
    weixin::weixin_list_label(text, 160).replace(['<', '>'], " ")
}

fn items<'a>(value: &'a Value, key: &str) -> impl Iterator<Item = &'a Value> {
    value[key].as_array().into_iter().flatten()
}

fn personal_project(
    project: &Value,
    sessions: &HashMap<&str, &SessionSummary>,
    full_workspace: bool,
    weixin: bool,
    account: Option<&str>,
) -> Option<ProjectOverview> {
    if !project["originShared"].is_null() {
        return None;
    }
    let mut tasks = Vec::new();
    let team_id = account.and_then(|account| {
        let id = project["sharedProjects"][account].as_str()?;
        (project["deletedSharedProjects"][account].as_str() != Some(id)).then_some(id)
    });
    let mut has_visible_session = false;
    let mut seen = HashSet::new();
    for (collection, entry) in ["tasks", "plans", "conversations"]
        .into_iter()
        .flat_map(|field| items(project, field).map(move |item| (field, item)))
    {
        let id = entry["sessionId"].as_str().filter(|id| !id.is_empty());
        if !local_project_chat_task(entry) {
            continue;
        }
        if collection == "conversations" && id.is_some_and(|id| !seen.insert(id)) {
            continue;
        }
        seen.extend(id);
        let summary = id.and_then(|id| sessions.get(id)).copied();
        if summary.is_some_and(|summary| summary.archived == Some(true))
            || summary.is_none() && (entry["sessionArchived"] == true || entry["archived"] == true)
            || weixin && (id.is_some() && summary.is_none() || id.is_none() && !full_workspace)
        {
            continue;
        }
        has_visible_session |= summary.is_some();
        let title = if collection == "conversations" {
            summary
                .map(|summary| summary.title.as_str())
                .or_else(|| entry["title"].as_str())
        } else {
            entry["title"].as_str()
        };
        let state = personal_state(entry, id.is_some(), summary);
        let detail = match (state, summary.and_then(|summary| summary.status.as_deref())) {
            (WorkState::Blocked, Some("failed")) => Some("最近一次执行失败"),
            (WorkState::Attention, Some("awaiting_permission")) => Some("等待权限审批"),
            (WorkState::Attention, Some("awaiting_answer")) => Some("等待回答"),
            (WorkState::Attention, Some("awaiting_approval")) => Some("等待批准方案"),
            (WorkState::Blocked, _) => entry["reviewNote"].as_str(),
            _ => None,
        };
        tasks.push(ProjectWorkItem {
            title: title.unwrap_or("未命名任务").into(),
            state,
            detail: detail.map(str::to_owned),
            team_task_id: account.zip(team_id).and_then(|(account, project_id)| {
                let link = &entry["sharedTasks"][account];
                (link["projectId"].as_str() == Some(project_id))
                    .then(|| link["taskId"].as_str().map(str::to_owned))
                    .flatten()
            }),
        });
    }
    if weixin && !full_workspace && !has_visible_session {
        return None;
    }
    // Older mirrors can carry a previous organization's project name without a local workspace.
    if tasks.is_empty()
        && project["cwd"].as_str().is_none()
        && ["sharedProjects", "deletedSharedProjects"]
            .iter()
            .any(|key| {
                project[*key]
                    .as_object()
                    .is_some_and(|links| !links.is_empty())
            })
    {
        return None;
    }
    Some(ProjectOverview {
        name: project["name"].as_str()?.into(),
        scope: if weixin {
            "个人项目，仅已授权任务"
        } else {
            "个人项目"
        },
        tasks,
        team_id: team_id.map(str::to_owned),
        sources: Vec::new(),
    })
}

fn personal_state(task: &Value, has_session: bool, session: Option<&SessionSummary>) -> WorkState {
    let status = session.and_then(|summary| summary.status.as_deref());
    let parse = |text: &str| chrono::DateTime::parse_from_rfc3339(text).ok();
    let updated = session
        .and_then(|summary| summary.updated_at.as_deref())
        .and_then(parse);
    let returned = task["returnedAt"].as_str().and_then(parse);
    let accepted = task["acceptedAt"].as_str().and_then(parse);
    match status {
        Some("working" | "planning" | "pausing" | "stopping") => WorkState::Running,
        Some("awaiting_permission" | "awaiting_answer" | "awaiting_approval") => {
            WorkState::Attention
        }
        Some("failed") => WorkState::Blocked,
        Some("paused" | "stopped") => WorkState::Paused,
        _ if task["status"] == "completed"
            && returned.is_none_or(|time| accepted.is_some_and(|accepted| accepted >= time))
            && accepted.is_none_or(|time| updated.is_none_or(|updated| updated <= time)) =>
        {
            WorkState::Accepted
        }
        _ if returned.is_some_and(|time| updated.is_none_or(|updated| updated <= time)) => {
            WorkState::Blocked
        }
        Some("completed") => WorkState::Review,
        None if has_session => WorkState::Unknown,
        _ if task["status"] == "in_progress" => WorkState::Running,
        _ if task["status"] == "paused" => WorkState::Paused,
        _ => WorkState::Pending,
    }
}

fn team_project(project: &Value, grants: Option<&[ProjectReplySource]>) -> Option<ProjectOverview> {
    let mut sources = Vec::new();
    let tasks = project["tasks"]
        .as_array()?
        .iter()
        .filter_map(|task| {
            if let Some(grants) = grants {
                let id = task["id"].as_str()?;
                let source = grants
                    .iter()
                    .find(|source| source.binding.task_id.as_deref() == Some(id))?;
                sources.push(source.clone());
            }
            Some(ProjectWorkItem {
                title: task["title"].as_str().unwrap_or("未命名任务").into(),
                state: match task["status"].as_str() {
                    Some("pending") => WorkState::Pending,
                    Some("in_progress") => WorkState::Running,
                    Some("blocked") => WorkState::Blocked,
                    Some("review") => WorkState::Review,
                    Some("accepted") => WorkState::Accepted,
                    _ => WorkState::Unknown,
                },
                detail: (task["status"] == "blocked")
                    .then(|| task["reviewNote"].as_str().map(str::to_owned))
                    .flatten(),
                team_task_id: task["id"].as_str().map(str::to_owned),
            })
        })
        .collect();
    // A shared project-level conversation authorizes the project name, not unrelated team tasks.
    if let Some(grants) = grants {
        if sources.is_empty() {
            sources.push(
                grants
                    .iter()
                    .find(|source| source.binding.task_id.is_none())?
                    .clone(),
            );
        }
    }
    Some(ProjectOverview {
        name: project["name"].as_str()?.into(),
        scope: if grants.is_some() {
            "团队项目，仅已授权任务"
        } else {
            "团队项目"
        },
        tasks,
        team_id: project["id"].as_str().map(str::to_owned),
        sources,
    })
}

fn merge_team_project(projects: &mut Vec<ProjectOverview>, team: ProjectOverview) {
    let local = team.team_id.as_ref().and_then(|id| {
        projects
            .iter_mut()
            .find(|project| project.team_id.as_ref() == Some(id))
    });
    if let Some(local) = local {
        let shared_tasks: HashSet<_> = team
            .tasks
            .iter()
            .filter_map(|task| task.team_task_id.as_deref())
            .collect();
        local.tasks.retain(|task| {
            task.team_task_id
                .as_deref()
                .is_none_or(|id| !shared_tasks.contains(id))
        });
        local.tasks.extend(team.tasks);
        local.sources = team.sources;
        local.scope = team.scope;
    } else {
        projects.push(team);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn original_project_question_lists_visible_projects_with_real_work_status() {
        let question = "帮我看看有哪些项目";
        assert!(matches!(
            super::super::ReadQuery::parse(question),
            Some(super::super::ReadQuery(
                super::super::ReadQueryKind::Projects(_)
            ))
        ));
        let query = ProjectQuery::parse(question).unwrap();
        let projects = [personal_project(
            &json!({
                "name": "月报整理", "tasks": [
                    {"title":"核对数据", "status":"completed"},
                    {"title":"写摘要", "status":"pending"},
                    {"title":"复查指标", "status":"pending", "returnedAt":"2026-12-19T00:00:00Z"}
                ]
            }),
            &HashMap::new(),
            true,
            false,
            None,
        )
        .unwrap()];
        assert_eq!(query.format(&projects, false), (
            "可查看的项目共 1 个。\n\n**月报整理**（个人项目）\n已验收 1/3 项 · 进行中 0 项 · 待办 1 项 · 阻塞或等待处理 1 项".into(), 1,
        ));
        let detail = ProjectQuery::parse("帮我看看《月报整理》项目的进度、待办和阻塞").unwrap();
        assert_eq!(detail.target.as_deref(), Some("月报整理"));
        let (reply, _) = detail.format(&projects, false);
        assert!(reply.contains("写摘要（待开始）"));
        assert!(reply.contains("复查指标（有阻塞）"));
        for mutation in [
            "创建一个项目",
            "把任务移到月报项目",
            "归档月报项目",
            "给项目添加成员",
            "帮我看看有哪些项目，然后归档它们",
            "查看项目待办，再添加成员",
        ] {
            assert!(
                super::super::ReadQuery::parse(mutation).is_none(),
                "{mutation}"
            );
        }
    }

    #[test]
    fn weixin_personal_project_keeps_individual_and_workspace_grants_distinct() {
        let session: SessionSummary = serde_json::from_value(json!({
            "sessionId":"allowed", "title":"已授权任务", "cwd":"/work", "permissionMode":"ask", "status":"awaiting_answer"
        })).unwrap();
        let project = json!({"name":"月报", "tasks":[
            {"sessionId":"allowed", "title":"已授权任务"},
            {"sessionId":"private", "title":"其他目录任务"},
            {"title":"还未分配会话的待办", "status":"pending"},
            {"title":"旧团队缓存", "originShared":{"account":"other", "projectId":"remote"}}
        ], "legacyPlans":[{"title":"已经迁移的历史副本"}]});
        let sessions = HashMap::from([("allowed", &session)]);
        let single = personal_project(&project, &sessions, false, true, None).unwrap();
        assert_eq!(single.tasks.len(), 1);
        assert_eq!(single.tasks[0].state, WorkState::Attention);
        let workspace = personal_project(&project, &sessions, true, true, None).unwrap();
        let titles: Vec<_> = workspace
            .tasks
            .iter()
            .map(|task| task.title.as_str())
            .collect();
        assert_eq!(titles, ["已授权任务", "还未分配会话的待办"]);
        assert!(personal_project(&project, &HashMap::new(), false, true, None).is_none());
    }

    #[test]
    fn weixin_team_projection_excludes_unshared_rows_and_their_counts() {
        let snapshot = json!({"name":"发布准备", "tasks":[
            {"id":"shared-task", "title":"发布说明", "status":"blocked", "reviewNote":"等待版本号"},
            {"id":"private-task", "title":"未交接的计划", "status":"accepted"}
        ]});
        let source = ProjectReplySource {
            session_id: "shared-session".into(),
            binding: org::ProjectSessionBinding {
                account_id: "team".into(),
                project_id: "launch".into(),
                task_id: Some("shared-task".into()),
            },
        };
        let desktop = team_project(&snapshot, None).unwrap();
        assert_eq!(desktop.count(WorkState::Accepted), 1);
        let phone = team_project(&snapshot, Some(&[source])).unwrap();
        assert_eq!(phone.tasks.len(), 1);
        assert_eq!(phone.count(WorkState::Accepted), 0);
        assert_eq!(phone.sources.len(), 1);
        let (reply, _) = ProjectQuery::parse("哪些项目有阻塞")
            .unwrap()
            .format(&[phone], false);
        assert!(reply.contains("发布说明（有阻塞） · 等待版本号"));
        assert!(!reply.contains("未交接的计划"));
        assert!(team_project(&snapshot, Some(&[])).is_none());
    }

    #[test]
    fn published_project_does_not_count_a_shared_work_item_twice() {
        let personal = json!({"name":"发布准备", "sharedProjects":{"team":"launch"}, "tasks":[
            {"title":"本地待办", "status":"pending"},
            {"title":"已发布项目任务", "status":"pending", "localTaskSource":true,
             "sharedTasks":{"team":{"projectId":"launch","taskId":"shared-task"}}}
        ]});
        let snapshot = json!({"id":"launch", "name":"发布准备", "tasks":[
            {"id":"shared-task", "title":"团队验收", "status":"accepted"}
        ]});
        let mut projects =
            vec![personal_project(&personal, &HashMap::new(), true, false, Some("team")).unwrap()];
        merge_team_project(&mut projects, team_project(&snapshot, None).unwrap());
        assert_eq!(projects.len(), 1);
        assert_eq!(projects[0].tasks.len(), 2);
        assert_eq!(projects[0].count(WorkState::Accepted), 1);
        let other =
            personal_project(&personal, &HashMap::new(), true, false, Some("other")).unwrap();
        assert!(other.team_id.is_none());
    }
}
