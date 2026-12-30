//! Private drafts are never previewed through shared knowledge/document endpoints.
use super::*;

fn delivery_path(project: &str, task: &str, delivery: Option<&str>) -> Result<String, String> {
    let id = |v: &str| uuid::Uuid::parse_str(v).map_err(|_| "项目成果 ID 无效");
    let mut path = format!(
        "/api/v1/projects/{}/tasks/{}/deliveries",
        id(project)?,
        id(task)?
    );
    if let Some(delivery) = delivery {
        path.push_str(&format!("/{}/file", id(delivery)?))
    }
    Ok(path)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeliveryUpload {
    project_id: String,
    task_id: String,
    file_path: String,
    expected_revision: u64,
    client_request_id: String,
    note: Option<String>,
}

#[tauri::command]
pub async fn org_project_submit_delivery(
    state: State<'_, OrgState>,
    filesystem: State<'_, crate::shell_fs::FilesystemAccess>,
    request: DeliveryUpload,
    expected_generation: u64,
) -> Result<Value, String> {
    let context = project_operation_context(&state.inner, expected_generation).await?;
    let endpoint = delivery_path(&request.project_id, &request.task_id, None)?;
    let path = filesystem.require_authorized_file(Path::new(&request.file_path))?;
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or("文件名无效")?
        .to_owned();
    let mut fields = vec![
        (
            "expectedRevision".into(),
            request.expected_revision.to_string(),
        ),
        ("clientRequestId".into(), request.client_request_id),
    ];
    if let Some(note) = request.note {
        fields.push(("note".into(), note))
    }
    authenticated_multipart(
        &state.inner,
        &endpoint,
        &fields,
        &name,
        &MultipartUpload::File {
            path,
            max_bytes: MAX_DOCUMENT_UPLOAD_BYTES,
            label: "送审文件",
        },
        Some(&context),
    )
    .await
}

async fn private_bytes(
    state: &OrgState,
    path: &str,
    context: &AccountContext,
    limit: u64,
) -> Result<Vec<u8>, String> {
    let data =
        authenticated_response_for_context(&state.inner, Method::GET, path, None, Some(context))
            .await?;
    if !data.response.status().is_success() {
        return Err(response_data(data.response)
            .await
            .err()
            .unwrap_or_else(|| "项目文件不可用".into()));
    }
    let bytes = read_response_bounded(data.response, limit, "项目文件").await?;
    require_account_context(&state.inner, context).await?;
    Ok(bytes)
}

fn chat_file_path(project: &str, file: &str) -> Result<String, String> {
    let project = uuid::Uuid::parse_str(project).map_err(|_| "项目 ID 无效")?;
    let file = uuid::Uuid::parse_str(file).map_err(|_| "群附件 ID 无效")?;
    Ok(format!(
        "/api/v1/projects/{project}/conversation/files/{file}"
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TaskFile {
    file_id: String,
    message_id: String,
    revision: u64,
    name: String,
    size: u64,
}

pub(crate) struct TaskChatFiles {
    binding: ProjectSessionBinding,
    generation: u64,
    directory: tempfile::TempDir,
    pub(crate) paths: Vec<String>,
}

fn safe_name(name: &str) -> bool {
    !name.is_empty()
        && !name
            .chars()
            .any(|c| c.is_control() || matches!(c, '/' | '\\' | ':'))
        && Path::new(name).file_name().and_then(|v| v.to_str()) == Some(name)
}

impl TaskChatFiles {
    fn new(binding: &ProjectSessionBinding, generation: u64) -> Result<Self, String> {
        let mut builder = tempfile::Builder::new();
        builder.prefix("echo-project-input-");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            builder.permissions(std::fs::Permissions::from_mode(0o700));
        }
        let directory = builder.tempdir().map_err(|e| e.to_string())?;
        Ok(Self {
            binding: binding.clone(),
            generation,
            directory,
            paths: vec![],
        })
    }

    fn check_binding(
        &self,
        current: Option<&ProjectSessionBinding>,
        expert: bool,
    ) -> Result<(), String> {
        if current != Some(&self.binding) || expert {
            return Err("群附件仅授权给原任务的 Echo 会话，不能转交专家".into());
        }
        Ok(())
    }

    fn check_session(&self, session: &str) -> Result<(), String> {
        self.check_binding(
            project_binding(session)?.as_ref(),
            crate::agents_store::session_profile(session)?.is_some(),
        )
    }

    pub(crate) fn check_current(&self, app: &AppHandle, session: &str) -> Result<(), String> {
        if app
            .state::<OrgState>()
            .inner
            .account_generation
            .load(Ordering::Acquire)
            != self.generation
        {
            return Err("群附件的组织账号或任务会话已变化，请重新核对".into());
        }
        self.check_session(session)
    }

    fn write(&self, index: usize, name: &str, bytes: &[u8]) -> Result<PathBuf, String> {
        if !safe_name(name) {
            return Err("群附件名称无效".into());
        }
        let path = self.directory.path().join(format!("{index}-{name}"));
        std::fs::File::create_new(&path)
            .and_then(|mut file| file.write_all(bytes))
            .map_err(|e| e.to_string())?;
        Ok(path)
    }
}

fn task_files(task: &Value, actor: &str) -> Result<Vec<TaskFile>, String> {
    // Later turns do not inherit the initial launch's one-use downloads.
    if task["chatFileInputs"].is_null() || task["executionBusy"] != true {
        return Ok(vec![]);
    }
    let error = "任务群附件来源、负责人或执行权限已变化";
    if task["assigneeId"] != actor
        || task["creatorId"] != actor
        || task["executor"] != "echo"
        || task["status"] != "in_progress"
        || !task["dependencyIssue"].is_null()
    {
        return Err(error.into());
    }
    let files: Vec<TaskFile> =
        serde_json::from_value(task["chatFileInputs"].clone()).map_err(|_| error)?;
    let mut remaining = 5 * 1024 * 1024u64;
    let mut seen = HashSet::new();
    if files.is_empty() || files.len() > 10 {
        return Err(error.into());
    }
    for file in &files {
        if !safe_name(&file.name)
            || file.size == 0
            || file.size > remaining
            || file.revision == 0
            || !seen.insert(&file.file_id)
            || Uuid::parse_str(&file.file_id).is_err()
            || Uuid::parse_str(&file.message_id).is_err()
        {
            return Err(error.into());
        }
        remaining -= file.size;
    }
    Ok(files)
}

/// The native binding supplies the project and task. The server consumes each
/// file reference under the active claim, then rechecks them all at run admission.
pub(super) async fn stage_task_files(
    state: &OrgState,
    binding: &ProjectSessionBinding,
    context: &AccountContext,
    session: &str,
    task: &Value,
) -> Result<Option<TaskChatFiles>, String> {
    let error = "任务会话、版本或群附件授权已变化";
    let actor = {
        let login = state.inner.session.lock().await;
        require_account_context_locked(&state.inner, &login, context)?;
        login.profile.as_ref().ok_or(error)?.user_id.clone()
    };
    let files = task_files(task, &actor)?;
    if files.is_empty() {
        return Ok(None);
    }
    let project_id = Uuid::parse_str(&binding.project_id).map_err(|_| error)?;
    let task_id = Uuid::parse_str(binding.task_id.as_deref().ok_or(error)?).map_err(|_| error)?;
    let revision = task["revision"].as_u64().filter(|v| *v > 0).ok_or(error)?;
    if task["id"] != task_id.to_string() || binding.account_id != context.account_id {
        return Err(error.into());
    }
    let mut inputs = TaskChatFiles::new(binding, context.generation)?;
    for (position, file) in files.iter().enumerate() {
        inputs.check_session(session)?;
        let path = format!(
            "/api/v1/projects/{project_id}/tasks/{task_id}/chat-files/{}",
            file.file_id
        );
        let response = authenticated_response_for_context(
            &state.inner,
            Method::POST,
            &path,
            Some(json!({"sessionId":session,"expectedRevision":revision,
                "messageId":file.message_id,"revision":file.revision})),
            Some(context),
        )
        .await?
        .response;
        if !response.status().is_success() {
            return Err(response_data(response)
                .await
                .err()
                .unwrap_or_else(|| error.into()));
        }
        let bytes = read_response_bounded(response, file.size, "任务群附件").await?;
        require_account_context(&state.inner, context).await?;
        inputs.check_session(session)?;
        if bytes.len() as u64 != file.size {
            return Err(error.into());
        }
        let path = inputs.write(position + 1, &file.name, &bytes)?;
        inputs
            .paths
            .push(path.to_str().ok_or("临时目录路径无效")?.to_owned());
    }
    Ok(Some(inputs))
}

#[tauri::command]
pub async fn org_project_read_chat_image(
    state: State<'_, OrgState>,
    project_id: String,
    file_id: String,
    expected_generation: u64,
) -> Result<tauri::ipc::Response, String> {
    let path = chat_file_path(&project_id, &file_id)?;
    let context = project_operation_context(&state.inner, expected_generation).await?;
    let bytes = private_bytes(&state, &path, &context, 5 * 1024 * 1024).await?;
    crate::attachment_preview::validate_image_preview(&bytes)?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub async fn org_project_save_chat_file(
    window: tauri::Window,
    state: State<'_, OrgState>,
    project_id: String,
    file_id: String,
    suggested_name: String,
    expected_generation: u64,
) -> Result<Option<String>, String> {
    let path = chat_file_path(&project_id, &file_id)?;
    let context = project_operation_context(&state.inner, expected_generation).await?;
    let app = window.app_handle().clone();
    save_organization_download(app, window, state, suggested_name, context, path).await
}

#[tauri::command]
pub async fn org_project_read_delivery(
    state: State<'_, OrgState>,
    project_id: String,
    task_id: String,
    delivery_id: String,
    expected_generation: u64,
) -> Result<tauri::ipc::Response, String> {
    let path = delivery_path(&project_id, &task_id, Some(&delivery_id))?;
    let context = project_operation_context(&state.inner, expected_generation).await?;
    let bytes = private_bytes(&state, &path, &context, MAX_DOCUMENT_PREVIEW_BYTES).await?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub async fn org_project_save_delivery(
    window: tauri::Window,
    state: State<'_, OrgState>,
    project_id: String,
    task_id: String,
    delivery_id: String,
    suggested_name: String,
    expected_generation: u64,
) -> Result<Option<String>, String> {
    let path = delivery_path(&project_id, &task_id, Some(&delivery_id))?;
    let context = project_operation_context(&state.inner, expected_generation).await?;
    let app = window.app_handle().clone();
    save_organization_download(app, window, state, suggested_name, context, path).await
}

// A bound task's current project document is copied to the app-managed project
// directory. Neither an arbitrary local destination nor a remote path is accepted.
#[tauri::command]
pub async fn org_project_copy_input(
    state: State<'_, OrgState>,
    local_project_id: String,
    project_id: String,
    task_id: String,
    document_id: String,
    version: u64,
    expected_generation: u64,
) -> Result<crate::projects::ProjectAssetImport, String> {
    let context = project_operation_context(&state.inner, expected_generation).await?;
    let project = uuid::Uuid::parse_str(&project_id).map_err(|_| "无效项目 ID")?;
    let doc = uuid::Uuid::parse_str(&document_id).map_err(|_| "无效文档 ID")?;
    let snapshot = project_response(
        &state.inner,
        Method::GET,
        &format!("/api/v1/projects/{project}"),
        None,
        &context,
    )
    .await?
    .ok_or(PROJECT_DELETED_MESSAGE)?;
    let name = check_input(&snapshot, &task_id, &document_id, version)?;
    let bytes = private_bytes(
        &state,
        &format!("/api/v1/docs/{doc}/raw"),
        &context,
        64 * 1024 * 1024,
    )
    .await?;
    let asset = tokio::task::spawn_blocking(move || {
        crate::projects::import_shared_input(&local_project_id, &name, &bytes)
    })
    .await
    .map_err(|e| e.to_string())??;
    require_account_context(&state.inner, &context).await?;
    Ok(asset)
}

fn check_input(
    snapshot: &Value,
    task_id: &str,
    document_id: &str,
    version: u64,
) -> Result<String, String> {
    let error = "任务资料已变化，请刷新后重新核对";
    let tasks = snapshot["tasks"].as_array().ok_or(error)?;
    let task = tasks.iter().find(|t| t["id"] == task_id).ok_or(error)?;
    let matches = |d: &Value| d["id"] == document_id && d["version"] == version;
    let input = task["inputResources"]
        .as_array()
        .is_some_and(|list| list.iter().any(matches));
    let dependency = task["dependencyIds"].as_array().is_some_and(|ids| {
        tasks.iter().any(|t| {
            ids.contains(&t["id"]) && t["status"] == "accepted" && matches(&t["publishedDocument"])
        })
    });
    if !matches!(snapshot["role"].as_str(), Some("collaborator" | "admin"))
        || !(input || dependency)
    {
        return Err(error.into());
    }
    snapshot["assets"]
        .as_array()
        .and_then(|list| {
            list.iter().find(|a| {
                matches(a)
                    && a["status"] == "ready"
                    && (a["currentDocumentId"].is_null() || a["currentDocumentId"] == document_id)
            })
        })
        .and_then(|a| a["title"].as_str())
        .map(str::to_owned)
        .ok_or_else(|| error.into())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn task_chat_files_require_the_original_owner_and_current_lease() {
        let file = json!({"fileId":Uuid::new_v4().to_string(), "messageId":Uuid::new_v4().to_string(),
            "name":"简报.txt","mime":"text/plain","size":3,"revision":2});
        let mut task = json!({"id":"task","assigneeId":"actor","creatorId":"actor","executor":"echo","revision":3,
            "status":"in_progress","executionBusy":true,"chatFileInputs":[file]});
        assert_eq!(task_files(&task, "actor").unwrap().len(), 1);
        assert!(task_files(&task, "other").is_err());
        task["chatFileInputs"][0]["name"] = json!("../移出.txt");
        assert!(task_files(&task, "actor").is_err());
        task["chatFileInputs"][0]["name"] = json!("简报.txt");
        task["chatFileInputs"][0]["size"] = json!(5 * 1024 * 1024 + 1);
        assert!(task_files(&task, "actor").is_err());
        task["executionBusy"] = json!(false);
        assert!(task_files(&task, "actor").unwrap().is_empty());
    }

    #[test]
    fn task_chat_files_reject_expert_sessions_even_when_binding_matches() {
        let binding = ProjectSessionBinding {
            account_id: "account".into(),
            project_id: "project".into(),
            task_id: Some("task".into()),
        };
        let inputs = TaskChatFiles::new(&binding, 1).unwrap();
        assert!(inputs.check_binding(Some(&binding), false).is_ok());
        assert!(inputs.check_binding(Some(&binding), true).is_err());
        assert!(inputs.check_binding(None, false).is_err());
    }

    #[test]
    fn task_chat_files_use_distinct_temporary_paths_and_remove_them_on_drop() {
        let binding = ProjectSessionBinding {
            account_id: "account".into(),
            project_id: "project".into(),
            task_id: Some("task".into()),
        };
        let inputs = TaskChatFiles::new(&binding, 1).unwrap();
        let path = inputs.write(1, "报告.txt", b"one").unwrap();
        let other = inputs.write(2, "报告.txt", b"two").unwrap();
        assert_ne!(path, other);
        assert_eq!(std::fs::read(&path).unwrap(), b"one");
        assert!(inputs.write(1, "报告.txt", b"replace").is_err());
        assert!(inputs.write(3, "../other.txt", b"bad").is_err());
        drop(inputs);
        assert!(!path.exists());
        assert!(!other.exists());
    }
    #[test]
    fn chat_files_require_a_project_and_file_uuid() {
        let id = uuid::Uuid::new_v4().to_string();
        assert_eq!(
            chat_file_path(&id, &id).unwrap(),
            format!("/api/v1/projects/{id}/conversation/files/{id}")
        );
        assert!(chat_file_path(&id, "../file").is_err());
        assert!(chat_file_path("wrong", &id).is_err());
    }
    #[test]
    fn project_delivery_routes_are_resource_scoped() {
        let id = uuid::Uuid::new_v4().to_string();
        assert!(delivery_path(&id, &id, Some("../file")).is_err());
        assert_eq!(
            delivery_path(&id, &id, Some(&id)).unwrap(),
            format!("/api/v1/projects/{id}/tasks/{id}/deliveries/{id}/file")
        );
        for action in [
            "grantExecution",
            "revokeExecution",
            "submitDelivery",
            "reviewDelivery",
            "publishDelivery",
            "updateTaskDependencies",
        ] {
            assert!(project_request_route(action, Some(&id), Some("not-a-task")).is_err());
            assert!(project_request_route(action, Some(&id), Some(&id)).is_ok());
        }
    }
    #[test]
    fn project_input_must_match_a_current_allowed_document_and_task() {
        let mut data = json!({"role":"admin","tasks":[{"id":"t","dependencyIds":["a"]},{"id":"a","status":"accepted","publishedDocument":{"id":"d","version":2}}],"assets":[{"id":"d","version":2,"status":"ready","title":"test.md"}]});
        assert_eq!(check_input(&data, "t", "d", 2).unwrap(), "test.md");
        assert!(check_input(&data, "t", "d", 1).is_err());
        assert!(check_input(&data, "a", "d", 2).is_err());
        data["role"] = json!("viewer");
        assert!(check_input(&data, "t", "d", 2).is_err());
    }
}
