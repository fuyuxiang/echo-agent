use std::{
    collections::{HashMap, HashSet},
    sync::LazyLock,
};

use futures::{stream, StreamExt};
use serde_json::Value;
use tauri::AppHandle;

use super::{check_catalog_audience, conversation_for_operation, list_local_tasks};
use crate::{
    org::{AssistantProjectReader, ProjectSessionBinding},
    projects::{local_project_chat_task, read_project_catalog},
    sessions::SessionSummary,
    weixin,
};

#[derive(Debug, PartialEq, Eq)]
pub(super) struct ProjectQuery {
    target: Option<String>,
    view: ProjectView,
    page: usize,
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
                r"^(?:请)?(?:帮我)?(?:看一下|看看|查看|查一下|查查|查询一下|查询|列出|告诉我)?\s*",
                r"(?:现在|当前|目前)?(?:(?:我(?:现在|当前|目前)?)?(?:还有|有)?哪些项目|",
                r"(?:我的)?(?:所有|全部)的?项目(?:列表|清单|有哪些)?|",
                r"(?:我的)?项目(?:(?:列表|清单)(?:\s*(?<page>[1-9][0-9]{0,8}))?|有哪些)|我的项目)$"
            ))
            .expect("valid project list question pattern")
        });
        static DETAIL: LazyLock<regex::Regex> = LazyLock::new(|| {
            regex::Regex::new(concat!(
                r"^(?:请)?(?:(?:帮我)?(?:看一下|看看|查看|查一下|查查|查询一下|查询|列出|告诉我)\s*)?",
                r"(?:(?:所有|全部|各|当前|哪些)?项目|项目《(?<named>[^《》\r\n]{1,120})》|《(?<quoted>[^《》\r\n]{1,120})》(?:项目)?)",
                r"的?(?:有(?:哪些|什么|多少(?:个|项)?(?:任务)?)?)?(?<view>(?:(?:进度|进展)[、和])?待办(?:事项)?(?:[、和](?:阻塞(?:情况)?))?|进度|进展|阻塞(?:情况)?)",
                r"(?:怎么样|如何|有哪些|有什么|吗)?$"
            )).expect("valid project detail question pattern")
        });
        static NAMED: LazyLock<regex::Regex> = LazyLock::new(|| {
            regex::Regex::new(concat!(
                r"^(?:请)?(?:帮我)?(?:看一下|看看|查看|查一下|查查|查询一下|查询|列出|告诉我)\s*",
                r"(?<plain>[\p{L}\p{N} _·-]{1,120}?)项目的?(?:有(?:哪些|什么)?)?",
                r"(?<view>(?:(?:进度|进展)[、和])?待办(?:事项)?(?:[、和](?:阻塞(?:情况)?))?|进度|进展|阻塞(?:情况)?)(?:怎么样|如何|有哪些|有什么|吗)?$"
            )).expect("valid named project question pattern")
        });
        let message = message
            .trim()
            .trim_end_matches(['？', '?', '。', '！', '!'])
            .trim_end();
        if let Some(list) = LIST.captures(message) {
            return Some(Self {
                target: None,
                view: ProjectView::Overview,
                page: list.name("page").map_or("1", |p| p.as_str()).parse().ok()?,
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
        Some(Self {
            target,
            view,
            page: 1,
        })
    }

    fn matches(&self, project: &Value) -> bool {
        self.target.as_deref().is_none_or(|name| {
            if let Some(id) = name.strip_prefix('#') {
                return project["id"] == id;
            }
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
    ) -> Result<(String, Option<Value>), String> {
        let scope = conversation_for_operation(session_id, audience)?;
        check_catalog_audience(&scope)?;
        let (projects, incomplete) = self.catalog(app, true).await?;
        check_catalog_audience(&scope)?;
        let (reply, displayed) = self.format(&projects, incomplete);
        let widget = (scope.audience == "local" && !displayed.is_empty()).then(|| {
            let rows=projects[displayed.clone()].iter().map(|project| serde_json::json!({
                "项目":label(&project.name),"范围":project.scope,"任务":project.tasks.len(),
                "已验收":project.count(WorkState::Accepted),"执行中":project.count(WorkState::Running)
            })).collect();
            super::catalog_widget("项目概览",&reply,rows)
        });
        if scope.audience != "local" {
            let team_sources = projects[displayed]
                .iter()
                .filter_map(|project| project.team_source.clone())
                .collect();
            weixin::scope_project_reply(
                app,
                session_id,
                prompt_id,
                &scope.audience,
                team_sources,
                true,
            )?;
        }
        Ok((reply, widget))
    }

    async fn catalog(
        &self,
        app: &AppHandle,
        details: bool,
    ) -> Result<(Vec<ProjectOverview>, bool), String> {
        let local_tasks = list_local_tasks(app, true)?;
        let sessions: HashMap<_, _> = local_tasks
            .iter()
            .map(|task| (task.session_id.as_str(), task))
            .collect();
        let reader = AssistantProjectReader::current(app).await;
        let account = reader.as_ref().map(AssistantProjectReader::account_id);
        let mut projects: Vec<_> = read_project_catalog()?
            .into_iter()
            .filter(|project| self.matches(project))
            .filter_map(|project| personal_project(&project, &sessions, account))
            .collect();

        let mut incomplete = false;
        if let Some(reader) = reader {
            match reader.list().await {
                Ok(list) => {
                    // The directory endpoint is capped at 500 visible projects.
                    incomplete |= list.len() == 500 && self.target.is_none();
                    let selected: Vec<_> = list
                        .into_iter()
                        .filter(|project| {
                            self.matches(project)
                                || projects.iter().any(|local| {
                                    local
                                        .team_id
                                        .as_deref()
                                        .is_some_and(|id| project["id"] == id)
                                })
                        })
                        .collect();
                    let mut verified = Vec::new();
                    let reader = &reader;
                    if details && !selected.is_empty() {
                        let ids: Vec<_> = selected
                            .iter()
                            .filter_map(|item| item["id"].as_str().map(str::to_owned))
                            .collect();
                        let mut snapshots = stream::iter(
                            ids.into_iter()
                                .map(|id| async move { reader.snapshot(&id).await }),
                        )
                        .buffered(4);
                        while let Some(snapshot) = snapshots.next().await {
                            match snapshot {
                                Ok(snapshot) => verified.push(snapshot),
                                Err(_) => incomplete = true,
                            }
                        }
                        // A person can be removed from an early project while later reads are in flight.
                        // Recheck the directory once, before adding any team work to the local rows.
                        let current = reader.list().await.unwrap_or_default();
                        incomplete |= retain_current_projects(&mut verified, &current);
                    } else {
                        for mut row in selected {
                            row["tasks"] = serde_json::json!([]);
                            verified.push(row);
                        }
                    }
                    for snapshot in verified {
                        if let Some(project) = team_project(&snapshot, reader.account_id()) {
                            merge_team_project(&mut projects, project);
                        } else {
                            incomplete = true;
                        }
                    }
                }
                Err(_) => incomplete = true,
            }
            if reader.check_current().await.is_err() {
                // Rebuild from local originals if the account changed during the query.
                projects = read_project_catalog()?
                    .into_iter()
                    .filter(|project| self.matches(project))
                    .filter_map(|project| personal_project(&project, &sessions, None))
                    .collect();
                incomplete = true;
            } else if details {
                // The server only lists shared work items. Include this account's
                // private sessions without also counting those work items locally.
                for task in local_tasks.iter().filter(|task| {
                    task.project_account.as_deref() == Some(reader.account_id())
                        && super::matches_task_state(task, false)
                }) {
                    if let Ok(Some(binding)) = crate::org::project_binding(&task.session_id) {
                        include_private_task(&mut projects, &binding, task);
                    }
                }
            }
        }
        projects.retain(|project| {
            if project.team_id.is_some() && project.team_source.is_none() {
                incomplete = true;
                return false;
            }
            self.target.as_ref().is_none_or(|name| {
                if let Some(id) = name.strip_prefix('#') {
                    project.id.as_deref() == Some(id) || project.team_id.as_deref() == Some(id)
                } else {
                    name.to_lowercase() == project.name.to_lowercase()
                }
            })
        });
        Ok((projects, incomplete))
    }

    fn format(
        &self,
        projects: &[ProjectOverview],
        incomplete: bool,
    ) -> (String, std::ops::Range<usize>) {
        use std::fmt::Write;

        let mut reply = String::new();
        if incomplete {
            reply.push_str("部分团队项目暂时无法核验，以下仅显示已确认的信息。\n\n");
        }
        if projects.is_empty() {
            reply.push_str("当前没有符合条件、可查看的项目。");
            return (reply, 0..0);
        }
        if self.target.is_some() && projects.len() > 1 {
            reply.push_str("找到多个同名项目，请按编号查询，例如“查看《#编号》项目待办”。");
            for (index, project) in projects.iter().enumerate() {
                let row = format!(
                    "\n- {}（{}） #{}",
                    label(&project.name),
                    project.scope,
                    label(project.id.as_deref().unwrap_or("编号缺失"))
                );
                if reply.len() + row.len() > weixin::MAX_REPLY_BYTES - 128 {
                    reply.push_str("\n其余项目请从项目列表核对。");
                    return (reply, 0..index);
                }
                reply.push_str(&row);
            }
            return (reply, 0..projects.len());
        }
        let _ = write!(reply, "可查看的项目共 {} 个。", projects.len());
        if self.view != ProjectView::Overview && projects.len() > 1 {
            let tasks = projects.iter().flat_map(|p| &p.tasks);
            let total = tasks.clone().count();
            let todo = tasks.clone().filter(|task| task.state.todo()).count();
            let blocked = tasks.clone().filter(|task| task.state.blocker()).count();
            let accepted = tasks
                .clone()
                .filter(|task| task.state == WorkState::Accepted)
                .count();
            let running = tasks
                .filter(|task| task.state == WorkState::Running)
                .count();
            let _ = write!(reply, "\n合计 {total} 项 · 已验收 {accepted} 项 · 进行中 {running} 项 · 待办 {todo} 项 · 阻塞或等待处理 {blocked} 项");
        }
        let header_len = reply.len();
        let mut page = 1;
        let mut start = 0;
        for (index, project) in projects.iter().enumerate() {
            let mut section = format!("\n\n**{}**（{}）", label(&project.name), project.scope);
            if project.team_source.is_some() && !project.writable {
                section.push_str(" · 只读");
            }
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
                if self.view != ProjectView::Overview {
                    let _ = write!(reply, "\n\n本次显示前 {index} 个项目。");
                    // The totals above include even those projects whose details did not fit.
                    return (reply, 0..projects.len());
                }
                if page == self.page {
                    let _ = write!(reply, "\n\n下一页请发送“项目列表 {}”。", page + 1);
                    return (reply, start..index);
                }
                page += 1;
                start = index;
                reply.truncate(header_len);
            }
            reply.push_str(&section);
        }
        if page < self.page {
            reply.truncate(header_len);
            let _ = write!(reply, "\n页码超出范围，最后一页请发送“项目列表 {page}”。");
            return (reply, 0..0);
        }
        (reply, start..projects.len())
    }
}

fn retain_current_projects(snapshots: &mut Vec<Value>, current: &[Value]) -> bool {
    let before = snapshots.len();
    snapshots.retain(|snapshot| {
        current.iter().any(|project| {
            project["id"] == snapshot["id"]
                && project["role"] == snapshot["role"]
                && project["name"] == snapshot["name"]
                && project["revision"] == snapshot["revision"]
        })
    });
    snapshots.len() < before
}

pub(super) async fn catalog_metadata(
    app: &AppHandle,
    include_stats: bool,
) -> Result<(Value, Vec<super::project_dispatch::Destination>), String> {
    let query = ProjectQuery {
        target: None,
        view: ProjectView::Overview,
        page: 1,
    };
    let (projects, incomplete) = query.catalog(app, include_stats).await?;
    let targets = projects
        .iter()
        .filter_map(ProjectOverview::destination)
        .collect::<Vec<_>>();
    let metadata = projects
        .iter()
        .filter(|project| project.id.is_some())
        .zip(&targets)
        .map(|(project, target)| {
            let mut entry = serde_json::json!({
                "id": target.id, "name": target.name, "canDispatch": target.writable,
                "scope": if target.team.is_some() { "团队项目" } else { "个人项目" }
            });
            if include_stats {
                entry["stats"] = project.stats();
            }
            entry
        })
        .collect::<Vec<_>>();
    Ok((
        serde_json::json!({"projects":metadata,"incomplete":incomplete}),
        targets,
    ))
}

struct ProjectOverview {
    id: Option<String>,
    name: String,
    scope: &'static str,
    team_id: Option<String>,
    tasks: Vec<ProjectWorkItem>,
    team_source: Option<ProjectSessionBinding>,
    writable: bool,
}

impl ProjectOverview {
    fn stats(&self) -> Value {
        serde_json::json!({
            "total":self.tasks.len(), "pending":self.count(WorkState::Pending),
            "running":self.count(WorkState::Running), "blocked":self.count(WorkState::Blocked),
            "review":self.count(WorkState::Review), "accepted":self.count(WorkState::Accepted),
            "paused":self.count(WorkState::Paused), "attention":self.count(WorkState::Attention),
            "unknown":self.count(WorkState::Unknown)
        })
    }

    fn destination(&self) -> Option<super::project_dispatch::Destination> {
        let id = self.id.clone()?;
        Some(super::project_dispatch::Destination {
            id,
            name: self.name.clone(),
            team: self.team_source.clone(),
            // Never silently fall back to a local task when the current
            // account's published project could not be verified.
            writable: self.writable && (self.team_id.is_none() || self.team_source.is_some()),
        })
    }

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
        {
            continue;
        }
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
        id: project["id"].as_str().map(str::to_owned),
        name: project["name"].as_str()?.into(),
        scope: "个人项目",
        tasks,
        team_id: team_id.map(str::to_owned),
        team_source: None,
        writable: true,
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

fn team_project(project: &Value, account_id: &str) -> Option<ProjectOverview> {
    let project_id = project["id"].as_str()?.to_owned();
    let tasks = project["tasks"]
        .as_array()?
        .iter()
        .map(|task| ProjectWorkItem {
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
        .collect();
    Some(ProjectOverview {
        id: Some(project_id.clone()),
        name: project["name"].as_str()?.into(),
        scope: "团队项目",
        tasks,
        team_id: Some(project_id.clone()),
        writable: matches!(project["role"].as_str(), Some("admin" | "collaborator")),
        team_source: Some(ProjectSessionBinding {
            account_id: account_id.into(),
            project_id,
            task_id: None,
        }),
    })
}

fn include_private_task(
    projects: &mut [ProjectOverview],
    binding: &ProjectSessionBinding,
    session: &SessionSummary,
) {
    if let Some(project) = projects
        .iter_mut()
        .find(|project| project.writable && project.team_source.as_ref() == Some(binding))
    {
        project.tasks.push(ProjectWorkItem {
            title: session.title.clone(),
            state: personal_state(&Value::Null, true, Some(session)),
            detail: Some("仅自己可见".into()),
            team_task_id: None,
        });
    }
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
        local.name = team.name;
        local.writable = team.writable;
        local.team_source = team.team_source;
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
    fn named_query_clarifies_before_showing_either_projects_private_work() {
        let projects: Vec<_> = ["first", "second"]
            .into_iter()
            .map(|id| {
                team_project(
                    &json!({"id":id, "name":"123", "tasks":[
                        {"title":format!("SECRET_{id}"),"status":"pending"}
                    ]}),
                    "account",
                )
                .unwrap()
            })
            .collect();
        let query = ProjectQuery::parse("查看《123》项目待办").unwrap();
        let (text, shown) = query.format(&projects, false);
        assert!(
            text.contains("同名") && text.contains("#first") && text.contains("#second"),
            "{text}"
        );
        assert!(!text.contains("SECRET_"));
        assert_eq!(shown, 0..2);
        let selected = ProjectQuery::parse("查看《#second》项目待办").unwrap();
        assert!(selected.matches(&json!({"id":"second","name":"123"})));
        assert!(!selected.matches(&json!({"id":"first","name":"#second"})));
    }

    #[test]
    fn losing_membership_or_role_drops_only_affected_sources_before_aggregation() {
        let mut snapshots: Vec<_> = ["revoked", "viewer", "renamed", "changed", "ok"]
            .into_iter()
            .map(|id| {
                json!({"id":id, "name":"123","role":"admin","revision":1,"tasks":[
                    {"title":format!("marker_{id}"),"status":"pending"}
                ]})
            })
            .collect();
        let mut latest = snapshots[1..].to_vec();
        latest[0]["role"] = json!("viewer");
        latest[1]["name"] = json!("456");
        latest[2]["revision"] = json!(2);
        assert!(retain_current_projects(&mut snapshots, &latest));
        assert_eq!(snapshots, latest[3..]);
        let project = team_project(&snapshots[0], "team").unwrap();
        let (text, _) = ProjectQuery::parse("所有项目待办")
            .unwrap()
            .format(&[project], true);
        assert!(text.contains("暂时无法核验") && text.contains("marker_ok"));
        assert!(!text.contains("marker_revoked"));
    }

    #[test]
    fn cross_project_totals_cover_every_verified_project_even_when_details_are_cut() {
        let projects: Vec<_> = (0..300)
            .map(|n| {
                team_project(
                    &json!({"id":n.to_string(), "name":format!("项目{n}"), "tasks":[
                        {"title":"待确认","status":"pending"},
                        {"title":"等待发布","status":"blocked"}
                    ]}),
                    "account",
                )
                .unwrap()
            })
            .collect();
        let query = ProjectQuery::parse("所有项目的进度").unwrap();
        let (text, _) = query.format(&projects, false);
        assert!(
            text.contains("合计 600 项")
                && text.contains("待办 300 项")
                && text.contains("阻塞或等待处理 300 项")
        );
        assert!(text.len() <= weixin::MAX_REPLY_BYTES);
        assert!(ProjectQuery::parse("所有项目有多少任务阻塞？").is_some());
        let stats = projects[0].stats();
        assert_eq!(stats["total"], 2);
        assert_eq!(stats["blocked"], 1);
        assert!(!stats.to_string().contains("等待发布"));
    }

    #[test]
    fn project_lists_accept_common_questions_but_not_instructions() {
        for question in [
            "查看所有项目",
            "请帮我列出全部项目。",
            "我现在有哪些项目？",
            "我的项目",
            "看看我的所有项目",
            "项目有哪些",
            "我有哪些项目",
        ] {
            assert_eq!(
                ProjectQuery::parse(question),
                Some(ProjectQuery {
                    target: None,
                    view: ProjectView::Overview,
                    page: 1,
                }),
                "{question}"
            );
        }
        let detail = ProjectQuery::parse("查看《新品》项目的进展").unwrap();
        assert_eq!(detail.target.as_deref(), Some("新品"));
        assert_eq!(detail.view, ProjectView::Progress);
        for instruction in [
            "查看所有项目，然后给《新品》发任务",
            "列出所有项目的文件",
            "给《新品》项目发任务：查看所有项目",
            "为项目生成文档",
        ] {
            assert!(ProjectQuery::parse(instruction).is_none(), "{instruction}");
        }
    }

    #[test]
    fn overview_pages_return_only_the_displayed_projects_for_delivery_checks() {
        let projects: Vec<_> = (0..400)
            .map(|i| {
                let id = format!("项目{i}");
                team_project(&json!({"id": id, "name": id, "tasks": []}), "team").unwrap()
            })
            .collect();
        let mut start = 0;
        let mut page = 1;
        while start < projects.len() {
            let query = ProjectQuery::parse(&format!("项目列表 {page}")).unwrap();
            let (reply, shown) = query.format(&projects, false);
            assert!(reply.len() <= weixin::MAX_REPLY_BYTES);
            assert_eq!(shown.start, start);
            assert!(!shown.is_empty());
            for (index, project) in projects.iter().enumerate() {
                let id = &project.team_source.as_ref().unwrap().project_id;
                assert_eq!(reply.contains(&format!("**{id}**")), shown.contains(&index));
            }
            start = shown.end;
            page += 1;
            assert_eq!(
                reply.contains(&format!("项目列表 {page}")),
                start < projects.len()
            );
        }
        assert!(page > 2);
        let beyond = ProjectQuery::parse(&format!("项目列表 {page}")).unwrap();
        let (reply, shown) = beyond.format(&projects, false);
        assert!(shown.is_empty());
        assert!(reply.contains("页码超出范围"));
        assert!(!reply.contains("**项目"));
    }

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
            None,
        )
        .unwrap()];
        assert_eq!(query.format(&projects, false), (
            "可查看的项目共 1 个。\n\n**月报整理**（个人项目）\n已验收 1/3 项 · 进行中 0 项 · 待办 1 项 · 阻塞或等待处理 1 项".into(), 0..1,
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
    fn empty_project_is_visible_in_the_echo_catalog() {
        let query = ProjectQuery::parse("帮我查查有哪些项目").unwrap();
        let project = personal_project(
            &json!({"name":"123", "cwd":"/work/123", "tasks":[], "conversations":[]}),
            &HashMap::new(),
            None,
        )
        .unwrap();
        let (reply, shown) = query.format(&[project], false);
        assert_eq!(shown, 0..1);
        assert!(reply.contains("**123**（个人项目）"));
        assert!(reply.contains("已验收 0/0 项"));
    }

    #[test]
    fn personal_catalog_includes_local_work_items_and_omits_team_mirrors() {
        let session: SessionSummary = serde_json::from_value(json!({
            "sessionId":"local", "title":"项目任务", "cwd":"/work", "permissionMode":"ask", "status":"awaiting_answer"
        })).unwrap();
        let project = json!({"name":"月报", "tasks":[
            {"sessionId":"local", "title":"项目任务"},
            {"title":"还未分配会话的待办", "status":"pending"},
            {"title":"旧团队缓存", "originShared":{"account":"other", "projectId":"remote"}}
        ], "legacyPlans":[{"title":"已经迁移的历史副本"}]});
        let sessions = HashMap::from([("local", &session)]);
        let project = personal_project(&project, &sessions, None).unwrap();
        assert_eq!(project.tasks[0].state, WorkState::Attention);
        let titles: Vec<_> = project
            .tasks
            .iter()
            .map(|task| task.title.as_str())
            .collect();
        assert_eq!(titles, ["项目任务", "还未分配会话的待办"]);
        assert!(project.team_source.is_none());
    }

    #[test]
    fn team_catalog_keeps_the_account_and_project_needed_to_check_delivery() {
        let snapshot = json!({"id":"launch", "name":"发布准备", "tasks":[
            {"id":"release-note", "title":"发布说明", "status":"blocked", "reviewNote":"等待版本号"},
            {"id":"release-plan", "title":"发布计划", "status":"accepted"}
        ]});
        let project = team_project(&snapshot, "team").unwrap();
        assert_eq!(project.tasks.len(), 2);
        assert_eq!(project.count(WorkState::Accepted), 1);
        assert_eq!(
            project.team_source,
            Some(ProjectSessionBinding {
                account_id: "team".into(),
                project_id: "launch".into(),
                task_id: None,
            }),
        );
        let (reply, _) = ProjectQuery::parse("哪些项目有阻塞")
            .unwrap()
            .format(&[project], false);
        assert!(reply.contains("发布说明（有阻塞） · 等待版本号"));
    }

    #[test]
    fn a_published_local_project_uses_the_verified_team_binding_for_private_work() {
        let local =
            json!({"id":"proj_1","name":"旧名","cwd":"/test","sharedProjects":{"a":"remote"}});
        let mut projects = vec![personal_project(&local, &HashMap::new(), Some("a")).unwrap()];
        assert!(!projects[0].destination().unwrap().writable);
        let mut snapshot = json!({"id":"remote","name":"周报","tasks":[],"role":"viewer"});
        merge_team_project(&mut projects, team_project(&snapshot, "a").unwrap());
        assert!(!projects[0].destination().unwrap().writable);
        snapshot["role"] = json!("collaborator");
        merge_team_project(&mut projects, team_project(&snapshot, "a").unwrap());
        let dest = projects[0].destination().unwrap();
        assert_eq!(dest.id, "proj_1");
        assert_eq!(dest.name, "周报");
        assert!(dest.writable);
        let team = dest.team.unwrap();
        assert_eq!(team.account_id, "a");
        assert_eq!(team.project_id, "remote");
        assert!(team.task_id.is_none());
    }

    #[test]
    fn project_progress_includes_only_my_private_sessions_in_the_verified_project() {
        let session = serde_json::from_value(json!({
            "sessionId":"s", "title":"我的清单", "cwd":"/work", "permissionMode":"ask", "status":"working"
        })).unwrap();
        let snapshot = json!({"id":"p","name":"上新","tasks":[],"role":"collaborator"});
        let mut projects = [team_project(&snapshot, "a").unwrap()];
        let mut binding = projects[0].team_source.clone().unwrap();
        include_private_task(&mut projects, &binding, &session);
        binding.task_id = Some("shared".into());
        include_private_task(&mut projects, &binding, &session);
        binding.task_id = None;
        binding.account_id = "b".into();
        include_private_task(&mut projects, &binding, &session);
        let query = ProjectQuery::parse("看看《上新》的进展").unwrap();
        let (reply, _) = query.format(&projects, false);
        assert!(reply.contains("进行中 1 项"));
        assert!(!reply.contains("只读"));
        let mut viewer = [team_project(
            &json!({"role":"viewer","id":"p","name":"上新","tasks":[]}),
            "b",
        )
        .unwrap()];
        include_private_task(&mut viewer, &binding, &session);
        let (reply, _) = query.format(&viewer, false);
        assert!(reply.contains("团队项目） · 只读"));
        assert!(reply.contains("进行中 0 项"));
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
            vec![personal_project(&personal, &HashMap::new(), Some("team")).unwrap()];
        merge_team_project(&mut projects, team_project(&snapshot, "team").unwrap());
        assert_eq!(projects.len(), 1);
        assert_eq!(projects[0].tasks.len(), 2);
        assert_eq!(projects[0].count(WorkState::Accepted), 1);
        assert!(projects[0].team_source.is_some());
        let other = personal_project(&personal, &HashMap::new(), Some("other")).unwrap();
        assert!(other.team_id.is_none());
    }
}
