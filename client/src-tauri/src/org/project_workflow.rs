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

fn review_file(
    access: &crate::shell_fs::FilesystemAccess,
    path: &Path,
    cwd: Option<&str>,
) -> Result<PathBuf, String> {
    if path.is_absolute() {
        return access.require_authorized_file(path);
    }
    let root = access.require_workspace(cwd.ok_or("成果相对路径缺少执行目录")?)?;
    let file = access.require_authorized_file(&root.join(path))?;
    if !file.starts_with(root) {
        return Err("成果不在本次执行目录内，请重新选择文件".into());
    }
    Ok(file)
}

fn review_revision(path: &Path) -> Result<String, String> {
    let file = crate::shell_fs::open_regular_file_no_follow(path)?;
    let size_error = "送审文件超过大小限制（最大 100MB）";
    if file
        .metadata()
        .map_err(|e| format!("无法核对成果大小：{e}"))?
        .len()
        > MAX_DOCUMENT_UPLOAD_BYTES
    {
        return Err(size_error.into());
    }
    let mut digest = Sha256::new();
    let size = std::io::copy(&mut file.take(MAX_DOCUMENT_UPLOAD_BYTES + 1), &mut digest)
        .map_err(|e| format!("无法核对成果版本：{e}"))?;
    if size > MAX_DOCUMENT_UPLOAD_BYTES {
        return Err(size_error.into());
    }
    Ok(hex::encode(digest.finalize()))
}

#[tauri::command]
pub async fn projects_review_revision(
    filesystem: State<'_, crate::shell_fs::FilesystemAccess>,
    path: String,
    cwd: Option<String>,
) -> Result<String, String> {
    let file = review_file(&filesystem, Path::new(&path), cwd.as_deref())?;
    tokio::task::spawn_blocking(move || review_revision(&file))
        .await
        .map_err(|e| format!("无法核对成果版本：{e}"))?
}

async fn delivery_upload(
    path: PathBuf,
    expected: Option<String>,
) -> Result<MultipartUpload, String> {
    let max_bytes = MAX_DOCUMENT_UPLOAD_BYTES;
    let label = "送审文件";
    let Some(expected) = expected else {
        return Ok(MultipartUpload::File {
            path,
            max_bytes,
            label,
        });
    };
    // Freeze one checked buffer across authentication retries. Do not reopen
    // the path after verification or transmit the local revision as a field.
    tokio::task::spawn_blocking(move || {
        let data = crate::shell_fs::read_regular_file_bounded(&path, max_bytes)?;
        if hex::encode(Sha256::digest(&data)) != expected {
            return Err("送审文件内容已变化，请重新预览并确认本次提交。".to_owned());
        }
        Ok(MultipartUpload::Bytes {
            bytes: data.into(),
            max_bytes,
            label,
        })
    })
    .await
    .map_err(|e| format!("无法准备送审文件：{e}"))?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeliveryUpload {
    project_id: String,
    task_id: String,
    file_path: String,
    expected_file_revision: Option<String>,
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
    let upload = delivery_upload(path, request.expected_file_revision).await?;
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
        &upload,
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
    directory: crate::document_render::scratch::Scratch,
    pub(crate) paths: Vec<String>,
    names: Vec<String>,
    digests: Vec<[u8; 32]>,
    revision: u64,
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
        let directory = crate::document_render::scratch::Scratch::new()
            .map_err(|_| "无法创建群附件临时目录")?;
        Ok(Self {
            binding: binding.clone(),
            generation,
            directory,
            paths: vec![],
            names: vec![],
            digests: vec![],
            revision: 0,
        })
    }

    pub(crate) fn original_name(&self, path: &str) -> Option<&str> {
        self.paths
            .iter()
            .position(|item| item == path)
            .and_then(|index| self.names.get(index))
            .map(String::as_str)
    }

    pub(crate) fn snapshots(
        &self,
    ) -> impl Iterator<Item = echo_agent_tools::desktop_outputs::AttachmentSnapshot> + '_ {
        self.paths.iter().zip(&self.digests).map(|(path, digest)| {
            echo_agent_tools::desktop_outputs::AttachmentSnapshot {
                path: path.clone(),
                sha256: *digest,
            }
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
        // The original display name may already occupy a full filesystem component.
        let suffix = Path::new(name)
            .extension()
            .and_then(|v| v.to_str())
            .filter(|v| {
                !v.is_empty() && v.len() <= 16 && v.bytes().all(|c| c.is_ascii_alphanumeric())
            })
            .ok_or("任务群附件扩展名无效")?;
        let path = self
            .directory
            .path()
            .join(format!("input-{index}.{suffix}"));
        let mut file = std::fs::File::create_new(&path).map_err(|_| "无法暂存任务附件")?;
        file.write_all(bytes).map_err(|_| "无法暂存任务附件")?;
        let mut permissions = file
            .metadata()
            .map_err(|_| "无法核对任务附件")?
            .permissions();
        permissions.set_readonly(true);
        file.set_permissions(permissions)
            .map_err(|_| "无法保护任务附件")?;
        Ok(path)
    }
}

#[derive(PartialEq)]
pub(crate) struct DocumentScope {
    binding: ProjectSessionBinding,
    generation: u64,
    revision: u64,
    inputs: Value,
    pub(crate) instructions: Vec<String>,
}

impl DocumentScope {
    pub(crate) async fn capture(
        app: &AppHandle,
        session: &str,
        files: Option<&TaskChatFiles>,
    ) -> Result<Self, String> {
        let mut scope = Self::current(app, session).await?;
        if let Some(files) = files {
            files.check_current(app, session)?;
            if files.revision != scope.revision {
                return Err("任务附件已换版".into());
            }
        }
        // Server admission increments exactly once, even on a continuation.
        scope.revision = scope.revision.checked_add(1).ok_or("任务版本无效")?;
        Ok(scope)
    }

    pub(crate) async fn verify(&self, app: &AppHandle, session: &str) -> Result<(), String> {
        if self != &Self::current(app, session).await? {
            return Err("任务或附件授权已变化，请重新确认".into());
        }
        Ok(())
    }

    async fn current(app: &AppHandle, session: &str) -> Result<Self, String> {
        let denied = "本轮项目文档授权已失效";
        if crate::agents_store::session_profile(session)?.is_some() {
            return Err(denied.into());
        }
        let (binding, context, _, project) = authorized_project_session(app, session)
            .await?
            .ok_or(denied)?;
        Self::from_snapshot(binding, context.generation, &project)
    }

    fn from_snapshot(
        binding: ProjectSessionBinding,
        generation: u64,
        project: &Value,
    ) -> Result<Self, String> {
        let denied = "本轮项目文档授权已失效";
        let id = binding.task_id.as_deref().ok_or(denied)?;
        let task = project["tasks"]
            .as_array()
            .and_then(|items| items.iter().find(|task| task["id"] == id))
            .ok_or(denied)?;
        if task["executionBusy"] != true
            || task["status"] != "in_progress"
            || !task["dependencyIssue"].is_null()
        {
            return Err(denied.into());
        }
        Ok(Self {
            binding,
            generation,
            revision: task["revision"].as_u64().ok_or(denied)?,
            inputs: json!([
                task["assigneeId"],
                task["executor"],
                task["chatFileInputs"],
                task["inputResources"]
            ]),
            instructions: ["sourceText", "description", "title"]
                .into_iter()
                .filter_map(|field| task[field].as_str())
                .filter(|v| !v.trim().is_empty())
                .map(str::to_owned)
                .collect(),
        })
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

async fn verify_task_documents(
    app: &AppHandle,
    session: &str,
    names: &[String],
    full: bool,
) -> Result<(), String> {
    let harness = app.state::<crate::harness::state::HarnessState>();
    harness.session_workspace(session)?;
    let tx = harness.tx.lock().unwrap().clone().ok_or("任务服务未就绪")?;
    let info = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        crate::harness::agent_runtime::session_info(&tx, session),
    )
    .await
    .map_err(|_| "核对任务模型超时")?
    .map_err(|_| "无法确认任务模型")?;
    let model = info["model"].as_str().ok_or("尚未选择任务模型")?;
    crate::document_turn::task::preflight(model, names, full).await?;
    for file in [crate::office_node::NODE_RELATIVE, "reader.mjs"] {
        crate::document_export::office_resource(app, file)?;
    }
    Ok(())
}

#[tauri::command]
pub async fn org_preflight_task_documents(
    app: AppHandle,
    session_id: String,
    expected_generation: u64,
    names: Vec<String>,
    full: bool,
) -> Result<(), String> {
    require_project_account_generation(&app, expected_generation).await?;
    let binding = project_binding(&session_id)?
        .filter(|b| b.task_id.is_some())
        .ok_or("尚未绑定团队任务")?;
    if names.is_empty() || names.len() > 20 || names.iter().any(|n| !safe_name(n) || n.len() > 1024)
    {
        return Err("任务文件清单无效".into());
    }
    verify_task_documents(&app, &session_id, &names, full).await?;
    // Exercise the same private staging directory and file creation before acquiring a lease.
    let probe = TaskChatFiles::new(&binding, expected_generation)?;
    probe.write(0, "probe.txt", b"probe")?;
    require_project_account_generation(&app, expected_generation).await
}

pub(crate) struct TaskFileRequest<'a> {
    pub output: &'a mut Option<TaskChatFiles>,
    pub local: &'a [String],
    pub full: bool,
}

/// The native binding supplies the project and task. The server consumes each
/// file reference under the active claim, then rechecks them all at run admission.
pub(super) async fn stage_task_files(
    app: &AppHandle,
    binding: &ProjectSessionBinding,
    context: &AccountContext,
    session: &str,
    task: &Value,
    local: &[String],
    full: bool,
) -> Result<Option<TaskChatFiles>, String> {
    let state = app.state::<OrgState>();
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
    inputs.revision = revision;
    let names = local
        .iter()
        .cloned()
        .chain(files.iter().map(|file| file.name.clone()))
        .collect::<Vec<_>>();
    // A successful download consumes the file at the server for this lease.
    // Check the whole manifest in the actual mode before the first POST.
    verify_task_documents(app, session, &names, full).await?;
    require_account_context(&state.inner, context).await?;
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
        use sha2::{Digest, Sha256};
        inputs
            .paths
            .push(path.to_str().ok_or("临时目录路径无效")?.to_owned());
        inputs.names.push(file.name.clone());
        inputs.digests.push(Sha256::digest(&bytes).into());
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
    fn task_document_scope_includes_account_files_revision_and_user_constraints() {
        let binding = ProjectSessionBinding {
            account_id: "a".into(),
            project_id: "p".into(),
            task_id: Some("task".into()),
        };
        let snapshot = json!({"tasks":[{"id":"task","revision":9,"executionBusy":true,"status":"in_progress",
            "sourceText":"只看第 2 页","description":"只看文字","chatFileInputs":[{"fileId":"a","revision":1}]}]});
        let current = |project: &Value, generation| {
            DocumentScope::from_snapshot(binding.clone(), generation, project)
        };
        let grant = current(&snapshot, 1).unwrap();
        assert!(grant == current(&snapshot, 1).unwrap());
        assert_eq!(grant.instructions, ["只看第 2 页", "只看文字"]);
        assert!(grant != current(&snapshot, 2).unwrap());
        for (key, value) in [
            ("revision", json!(10)),
            ("chatFileInputs", Value::Null),
            ("assigneeId", json!("other")),
            ("sourceText", Value::Null),
        ] {
            let mut changed = snapshot.clone();
            changed["tasks"][0][key] = value;
            assert!(grant != current(&changed, 1).unwrap());
        }
        let mut ended = snapshot;
        ended["tasks"][0]["executionBusy"] = false.into();
        assert!(current(&ended, 1).is_err());
    }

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
        let full = format!("{}.pdf", "a".repeat(251));
        let short = inputs.write(3, &full, b"ok").unwrap();
        assert_eq!(short.file_name().unwrap(), "input-3.pdf");
        assert!(inputs.write(4, "bad.a b", b"invalid").is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"one");
        assert!(std::fs::metadata(&path).unwrap().permissions().readonly());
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

#[cfg(test)]
mod review_revision_tests {
    use super::*;
    use crate::shell_fs::FilesystemAccess;

    #[test]
    fn review_checks_exact_file_grants_workspace_limits_and_symlinks() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("work");
        std::fs::create_dir(&root).unwrap();
        let file = root.join("draft.docx");
        let other = dir.path().join("outside.docx");
        std::fs::write(&file, b"abc").unwrap();
        std::fs::write(&other, b"not granted").unwrap();
        let access = FilesystemAccess::default();
        let cwd = root.to_str();
        assert!(review_file(&access, &file, None).is_err());
        access.authorize_workspace(cwd.unwrap()).unwrap();
        let granted = review_file(&access, Path::new("draft.docx"), cwd).unwrap();
        assert_eq!(
            review_revision(&granted).unwrap(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert!(review_file(&access, Path::new("draft.docx"), None).is_err());
        assert!(review_file(&access, &other, None).is_err());
        access.authorize_file(&other).unwrap();
        assert!(review_file(&access, &other, None).is_ok());
        assert!(review_file(&access, Path::new("../outside.docx"), cwd).is_err());
        #[cfg(unix)]
        {
            let link = root.join("alias.docx");
            std::os::unix::fs::symlink(&file, &link).unwrap();
            assert!(review_file(&access, &link, cwd).is_err());
            assert!(review_revision(&link).is_err());
        }
        std::fs::File::create(&file)
            .unwrap()
            .set_len(MAX_DOCUMENT_UPLOAD_BYTES + 1)
            .unwrap();
        assert!(review_revision(&granted).is_err());
    }

    #[tokio::test]
    async fn review_rejects_same_size_replacements_and_sends_only_verified_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("draft.pptx");
        std::fs::write(&path, b"before").unwrap();
        let revision = review_revision(&path).unwrap();
        let old = json!({"projectId":"p","taskId":"t","filePath":path,"expectedRevision":2,"clientRequestId":"c"});
        let legacy: DeliveryUpload = serde_json::from_value(old.clone()).unwrap();
        assert!(legacy.expected_file_revision.is_none());
        let mut new = old;
        new["expectedFileRevision"] = json!(revision);
        let request: DeliveryUpload = serde_json::from_value(new).unwrap();
        let upload = delivery_upload(path.clone(), request.expected_file_revision)
            .await
            .unwrap();
        std::fs::write(&path, b"change").unwrap();
        let MultipartUpload::Bytes { bytes, .. } = upload else {
            panic!("upload reopened its path")
        };
        assert_eq!(bytes.as_ref(), b"before");
        assert!(delivery_upload(path.clone(), Some(revision)).await.is_err());
        assert!(delivery_upload(path.clone(), Some("broken".into()))
            .await
            .is_err());
        assert!(matches!(
            delivery_upload(path, None).await.unwrap(),
            MultipartUpload::File { .. }
        ));
    }
}
