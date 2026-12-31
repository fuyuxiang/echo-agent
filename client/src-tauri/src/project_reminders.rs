//! Only native-verified personal task events may leave the project view.
//! Neither a recipient nor notification text is accepted from a webview.
use crate::org::{AssistantProjectReader, ProjectSessionBinding};
use chrono::NaiveDate;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::AppHandle;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Kind {
    Assigned,
    Due,
    Review,
}

impl Kind {
    pub(crate) fn message(self) -> &'static str {
        match self {
            Self::Assigned => "有项目任务分派给你，请打开 Echo 查看。",
            Self::Due => "你有即将到期或已逾期的项目任务，请打开 Echo 查看。",
            Self::Review => "你有待验收的项目成果，请打开 Echo 查看。",
        }
    }

    fn eligible(self, project: &Value, task: &Value, user: &str, today: NaiveDate) -> bool {
        if user.is_empty()
            || !matches!(project["role"].as_str(), Some("admin" | "collaborator"))
            || !project["members"].as_array().is_some_and(|members| {
                members.iter().any(|member| {
                    member["userId"] == user
                        && member["status"] == "active"
                        && matches!(member["role"].as_str(), Some("admin" | "collaborator"))
                })
            })
        {
            return false;
        }
        let mine = task["assigneeId"] == user;
        match self {
            Self::Assigned => mine && task["status"] == "pending",
            Self::Due => {
                mine && matches!(
                    task["status"].as_str(),
                    Some("pending" | "in_progress" | "blocked")
                ) && task["dueAt"]
                    .as_str()
                    .and_then(|date| date.parse::<NaiveDate>().ok())
                    .is_some_and(|date| date <= today.succ_opt().unwrap_or(today))
            }
            Self::Review => {
                let reviewer = task["reviewerId"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .or_else(|| {
                        task["delivery"]["reviewerId"]
                            .as_str()
                            .filter(|s| !s.is_empty())
                    });
                let delivery = task["deliveryStatus"]
                    .as_str()
                    .or_else(|| task["delivery"]["status"].as_str());
                task["status"] == "review"
                    && reviewer.map_or(project["role"] == "admin", |id| id == user)
                    && (project["reviewDocuments"] != true
                        || task["assignmentId"].is_null()
                        || delivery == Some("submitted"))
            }
        }
    }
}

/// The stable key prevents retries from duplicating a notification. The
/// delivery worker revalidates it so an old queued event cannot be repurposed.
pub(crate) async fn event_id(
    reader: &AssistantProjectReader,
    binding: &ProjectSessionBinding,
    kind: Kind,
) -> Result<Option<String>, String> {
    if reader.account_id() != binding.account_id {
        return Ok(None);
    }
    let task_id = binding.task_id.as_deref().ok_or("提醒缺少任务")?;
    uuid::Uuid::parse_str(task_id).map_err(|_| "任务 ID 无效")?;
    let Some(project) = reader.available_snapshot(&binding.project_id).await? else {
        return Ok(None);
    };
    let user = reader.user_id().await?;
    let Some(task) = project["tasks"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|task| task["id"] == task_id)
    else {
        return Ok(None);
    };
    if !kind.eligible(&project, task, &user, chrono::Local::now().date_naive()) {
        return Ok(None);
    }
    let version = match kind {
        Kind::Assigned => &task["assignmentId"],
        Kind::Due => &task["dueAt"],
        Kind::Review => task["delivery"].get("id").unwrap_or(&task["revision"]),
    };
    use sha2::{Digest, Sha256};
    let key = serde_json::to_vec(&(binding, kind, version)).map_err(|_| "无法生成提醒标识")?;
    Ok(Some(format!("project-{:x}", Sha256::digest(key))))
}

pub(crate) async fn verify(
    app: &AppHandle,
    project_id: String,
    task_id: String,
    kind: Kind,
    expected_generation: u64,
) -> Result<Option<(ProjectSessionBinding, String)>, String> {
    crate::harness::policy::require_feature("notifications")?;
    let reader = AssistantProjectReader::current(app)
        .await
        .ok_or("请先登录组织")?;
    crate::org::require_project_account_generation(app, expected_generation).await?;
    let binding = ProjectSessionBinding {
        account_id: reader.account_id().into(),
        project_id,
        task_id: Some(task_id),
    };
    let id = event_id(&reader, &binding, kind).await?;
    reader.check_current().await?;
    Ok(id.map(|id| (binding, id)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reminders_require_a_live_personal_action() {
        let today = NaiveDate::from_ymd_opt(2026, 12, 31).unwrap();
        let mut project = json!({"role":"collaborator", "reviewDocuments":true,
        "members": [
            {"userId":"me","status":"active","role":"collaborator"},
            {"userId":"other","status":"active","role":"collaborator"}
        ]});
        let mut task = json!({"assigneeId":"me", "status":"pending", "dueAt":"2027-01-01"});
        for kind in [Kind::Assigned, Kind::Due] {
            assert!(kind.eligible(&project, &task, "me", today));
            assert!(!kind.eligible(&project, &task, "other", today));
            assert!(!kind.eligible(&json!({"role":"viewer"}), &task, "me", today));
        }
        project["members"][0]["status"] = json!("removed");
        assert!(!Kind::Assigned.eligible(&project, &task, "me", today));
        project["members"][0]["status"] = json!("active");
        task["status"] = json!("in_progress");
        assert!(!Kind::Assigned.eligible(&project, &task, "me", today));
        for date in ["2027-01-02", "2026-02-30", ""] {
            task["dueAt"] = json!(date);
            assert!(!Kind::Due.eligible(&project, &task, "me", today));
        }
        task["dueAt"] = json!("2026-12-29");
        assert!(Kind::Due.eligible(&project, &task, "me", today));
        task["status"] = json!("review");
        assert!(!Kind::Due.eligible(&project, &task, "me", today));
        assert!(!Kind::Review.eligible(&project, &task, "me", today));
        project["role"] = json!("admin");
        assert!(Kind::Review.eligible(&project, &task, "me", today));
        task["reviewerId"] = json!("other");
        assert!(!Kind::Review.eligible(&project, &task, "me", today));
        task["assignmentId"] = json!("batch");
        assert!(!Kind::Review.eligible(&project, &task, "other", today));
        task["deliveryStatus"] = json!("submitted");
        assert!(Kind::Review.eligible(&project, &task, "other", today));
        task["status"] = json!("accepted");
        assert!(!Kind::Review.eligible(&project, &task, "other", today));
        assert!(serde_json::from_str::<Kind>(r#""custom""#).is_err());
    }
}
