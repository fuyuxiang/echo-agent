//! Built-in, task-scoped document creation for the embedded Agent Runtime.
//! The model supplies content and format; the destination comes from the
//! authoritative session workspace; explicit paths stay inside that workspace.

use axum::{
    extract::{DefaultBodyLimit, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::post,
    Router,
};
use echo_agent_tools::desktop_office::{is_local_slide_image_path, slide_image_references};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use tauri::{AppHandle, Manager};

mod calculate;
mod invoice_amounts;
mod revise;

fn input_path(
    access: &crate::shell_fs::FilesystemAccess,
    session: &str,
    workspace: &Path,
    raw: &str,
) -> Result<PathBuf, String> {
    if let Ok(path) = crate::document_verification::workspace_path(workspace, raw) {
        return access.require_authorized_file(&path);
    }
    let path = Path::new(raw);
    if !path.is_absolute()
        || path.components().any(|c| matches!(c, Component::ParentDir))
        || !std::fs::symlink_metadata(path).is_ok_and(|m| m.is_file())
    {
        return Err("仅支持当前工作区文件或本次已提交的附件".into());
    }
    let canonical = dunce::canonicalize(path).map_err(|e| e.to_string())?;
    if !echo_agent_tools::desktop_outputs::is_input(session, &canonical) {
        return Err("文件未随当前任务提交".into());
    }
    access.require_authorized_file(&canonical)
}

async fn revise_word(app: &AppHandle, session: &str, args: &Value) -> Result<Value, String> {
    let request: revise::Revision =
        serde_json::from_value(args.clone()).map_err(|e| e.to_string())?;
    let session_cwd = app
        .state::<crate::harness::state::HarnessState>()
        .session_workspace(session)?;
    let access = app.state::<crate::shell_fs::FilesystemAccess>();
    let workspace = access.require_workspace(&session_cwd.to_string_lossy())?;
    if dunce::simplified(&workspace) != dunce::simplified(&session_cwd) {
        return Err("工作目录已变化".into());
    }
    let source = input_path(&access, session, &workspace, &request.source)?;
    if !source
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("docx"))
    {
        return Err("仅支持 DOCX".into());
    }
    let lock = creation_lock(session)?;
    let _guard = lock.lock().await;
    let destination = creation_destination(&workspace, &request.output_path, "docx")?;
    let document = crate::document_workspace::document_lock(&destination)?;
    let _document_guard = document.lock().await;
    let bytes = tokio::task::spawn_blocking(move || {
        crate::shell_fs::read_regular_file_bounded(&source, 50 * 1024 * 1024)
    })
    .await
    .map_err(|e| e.to_string())??;
    let mut canonical = args.clone();
    canonical.sort_all_objects();
    let digest = hex::encode(
        Sha256::new()
            .chain_update(canonical.to_string())
            .chain_update(&bytes)
            .finalize(),
    );
    let key = destination.to_string_lossy().to_string();
    if let Some(receipt) = crate::session_artifacts::creation_receipt(session, &key, &digest)? {
        return serde_json::to_value(receipt).map_err(|e| e.to_string());
    }
    if destination.try_exists().map_err(|e| e.to_string())? {
        return Err("目标已存在，请另存到新的 DOCX".into());
    }
    let session = session.to_owned();
    tokio::task::spawn_blocking(move || {
        let temp = tempfile::Builder::new()
            .prefix(".echo-office-")
            .tempdir_in(destination.parent().ok_or("输出目录无效")?)
            .map_err(|e| e.to_string())?;
        let output = temp.path().join("revision.docx");
        revise::revise(bytes, &request.replacements, &output)?;
        let (byte_size, sha256) = crate::document_export::validate_output(&output, "docx")?;
        let receipt = crate::document_export::DocumentExportReceipt {
            path: key.clone(),
            format: "docx".into(),
            byte_size,
            sha256,
            editable_source_warning: None,
        };
        let title = destination
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("修订稿");
        crate::session_artifacts::stage(&session, receipt.clone(), title)?;
        crate::session_artifacts::identify_creation(&session, &key, &key, &digest)?;
        crate::document_export::install_output(&output, &destination, false)?;
        if let Err(error) = crate::session_artifacts::record(&session, receipt.clone(), title) {
            tracing::warn!(%error,"Word receipt pending verification")
        }
        serde_json::to_value(receipt).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

pub const MCP_SERVER_NAME: &str = "echoagent-office";
pub const SESSION_HEADER: &str = "X-EchoAgent-Session-Id";
const BODY_LIMIT: usize = 5 * 1024 * 1024;
const PDF_INPUT_LIMIT: u64 = 128 * 1024 * 1024;
static ENDPOINT: crate::embedded_mcp::Endpoint = crate::embedded_mcp::Endpoint::new();
static PERSISTED: Mutex<bool> = Mutex::new(false);
type CreationLock = tokio::sync::Mutex<()>;
static CREATIONS: OnceLock<Mutex<HashMap<String, Weak<CreationLock>>>> = OnceLock::new();

fn creation_lock(session: &str) -> Result<Arc<CreationLock>, String> {
    let mut locks = CREATIONS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .map_err(|_| "文档创建锁已损坏")?;
    locks.retain(|_, lock| lock.strong_count() > 0);
    if let Some(lock) = locks.get(session).and_then(Weak::upgrade) {
        return Ok(lock);
    }
    let lock = Arc::new(CreationLock::new(()));
    locks.insert(session.into(), Arc::downgrade(&lock));
    Ok(lock)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateArguments {
    #[serde(flatten)]
    document: crate::document_export::DocumentExportRequest,
    content: Option<String>,
    pdf_pages: Option<Vec<crate::document_export::PdfPageSource>>,
    output_path: Option<String>,
    request_id: Option<String>,
}

fn creation_digest(
    request: &crate::document_export::DocumentExportRequest,
    explicit_destination: Option<&Path>,
) -> Result<String, String> {
    // Model retries may reorder JSON object keys. Hash canonical content so
    // object field order cannot turn a safe retry into a content conflict.
    let mut value =
        serde_json::to_value((request, explicit_destination)).map_err(|e| e.to_string())?;
    value.sort_all_objects();
    Ok(format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(&value).map_err(|e| e.to_string())?)
    ))
}

#[derive(Clone)]
struct ServerState {
    app: AppHandle,
    authorization: String,
    expected_host: String,
}

#[derive(Deserialize)]
struct RpcRequest {
    id: Option<Value>,
    method: String,
    #[serde(default)]
    params: Value,
}

pub fn serve(app: AppHandle) -> Result<(), String> {
    ENDPOINT.serve(
        MCP_SERVER_NAME,
        Some(&PERSISTED),
        |authorization, expected_host| {
            let state = ServerState {
                app: app.clone(),
                authorization,
                expected_host,
            };
            static REGISTERED: OnceLock<Result<(), String>> = OnceLock::new();
            REGISTERED
                .get_or_init(|| {
                    let host = app.clone();
                    echo_agent_tools::desktop_office::register_task_evidence(
                        move |session, run, model, full| {
                            let app = host.clone();
                            Box::pin(async move {
                                crate::document_turn::task::evidence(
                                    &app, &session, &run, &model, full,
                                )
                                .await
                            })
                        },
                    )?;
                    echo_agent_tools::desktop_office::register(move |call| {
                        let app = app.clone();
                        Box::pin(async move { dispatch_local(&app, call).await })
                    })
                })
                .clone()?;
            Ok(Router::new()
                .route("/mcp", post(handle_post))
                .layer(DefaultBodyLimit::max(BODY_LIMIT))
                .with_state(state))
        },
    )
}

pub fn server_config() -> Option<(String, String)> {
    ENDPOINT.config()
}

fn valid_headers(headers: &HeaderMap, state: &ServerState) -> Result<String, StatusCode> {
    let auth = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .ok_or(StatusCode::UNAUTHORIZED)?;
    // The secret is generated for this process, so comparison is constant time.
    if auth.len() != state.authorization.len()
        || auth
            .as_bytes()
            .iter()
            .zip(state.authorization.as_bytes())
            .fold(0u8, |difference, (left, right)| difference | (left ^ right))
            != 0
    {
        return Err(StatusCode::UNAUTHORIZED);
    }
    if headers
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
        != Some(state.expected_host.as_str())
    {
        return Err(StatusCode::MISDIRECTED_REQUEST);
    }
    if headers.contains_key(header::ORIGIN) {
        return Err(StatusCode::FORBIDDEN);
    }
    if !headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.split(';').next() == Some("application/json"))
    {
        return Err(StatusCode::UNSUPPORTED_MEDIA_TYPE);
    }
    let session_id = headers
        .get(SESSION_HEADER)
        .and_then(|value| value.to_str().ok())
        .ok_or(StatusCode::UNAUTHORIZED)?;
    if session_id.is_empty() || session_id.len() > 256 || session_id.chars().any(char::is_control) {
        return Err(StatusCode::BAD_REQUEST);
    }
    Ok(session_id.to_string())
}

async fn handle_post(
    State(state): State<ServerState>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    let session_id = match valid_headers(&headers, &state) {
        Ok(session_id) => session_id,
        Err(status) => return status.into_response(),
    };
    if body.len() > BODY_LIMIT {
        return StatusCode::PAYLOAD_TOO_LARGE.into_response();
    }
    let request: RpcRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(error) => return rpc_error(Value::Null, -32700, format!("invalid JSON: {error}")),
    };
    let Some(id) = request.id else {
        return StatusCode::ACCEPTED.into_response();
    };
    if !matches!(id, Value::String(_) | Value::Number(_)) {
        return rpc_error(Value::Null, -32600, "invalid JSON-RPC id".into());
    }
    let result = match request.method.as_str() {
        "initialize" => json!({
            "protocolVersion": request.params.get("protocolVersion").and_then(Value::as_str).unwrap_or("2025-03-26"),
            "capabilities": { "tools": { "listChanged": false } },
            "serverInfo": { "name": MCP_SERVER_NAME, "version": env!("CARGO_PKG_VERSION") },
        }),
        "ping" => json!({}),
        "tools/list" => {
            if crate::meta::session_workspace(&session_id)
                .is_some_and(|cwd| crate::assistant::tool_scope(&session_id, &cwd))
            {
                assistant_tools()
            } else {
                let mut tools = office_tools();
                if crate::providers::documents::enabled("ECHO_DOCUMENT_PLANNER") {
                    tools["tools"].as_array_mut().expect("bundled Office tools").push(json!({
                        "name":"office_read_task_document",
                        "description":"按本轮任务提供的 fileId 阅读已授权附件，返回可引用的文字、图片和未覆盖项。不得把路径作为文件标识。仅整页图可用于核对版式。",
                        "inputSchema":{"type":"object","additionalProperties":false,"required":["fileId","question"],
                            "properties":{"fileId":{"type":"string","format":"uuid"},"question":{"type":"string","minLength":1,"maxLength":4096},
                                "pages":{"type":"array","minItems":1,"maxItems":12,"uniqueItems":true,"items":{"type":"integer","minimum":1}}}}
                    }));
                }
                tools
            }
        }
        "tools/call" => match call_tool(&state.app, &session_id, &request.params).await {
            Ok(receipt) => json!({ "content": [{ "type": "text", "text": receipt.to_string() }] }),
            Err(error) => {
                json!({ "content": [{ "type": "text", "text": error }], "isError": true })
            }
        },
        other => return rpc_error(id, -32601, format!("unknown method: {other}")),
    };
    rpc_result(id, result)
}

// The default desktop permission applies only to this in-process entry
// point. Do not forward these arguments to a configurable MCP server.
async fn dispatch_local(
    app: &AppHandle,
    mut op: echo_agent_tools::desktop_office::OfficeCall,
) -> Result<Value, String> {
    if !ENDPOINT.ready()
        || serde_json::to_vec(&op.args)
            .map_err(|e| e.to_string())?
            .len()
            > BODY_LIMIT
    {
        return Err("办公服务未启动或请求超过大小限制".into());
    }
    let session = &op.session;
    let cwd = app
        .state::<crate::harness::state::HarnessState>()
        .session_workspace(session)?;
    if dunce::simplified(&cwd) != op.root {
        return Err("工作目录已变化".into());
    }
    if crate::assistant::is_workspace(&cwd) {
        crate::assistant::check_conversation_access(app, session).await?;
    } else if crate::assistant::is_assistant_session(session) {
        return Err("助理会话工作目录不匹配".into());
    }
    let access = app.state::<crate::shell_fs::FilesystemAccess>();
    if op.name == "office_read_task_document" {
        if dunce::simplified(&access.require_workspace(&cwd.to_string_lossy())?) != op.root {
            return Err("任务目录授权已变化".into());
        }
        return crate::document_turn::task::read(
            app,
            session,
            op.model_id.as_deref().ok_or("缺少任务接收方")?,
            &op.args,
        )
        .await;
    }
    if (!op.reads.is_empty() || op.output.is_some())
        && dunce::simplified(&access.require_workspace(&cwd.to_string_lossy())?) != op.root
    {
        return Err("工作目录已变化".into());
    }
    // Bind dispatch to the same concrete destination the user/policy saw.
    // Creation handles an exact replay via its durable receipt before
    // persist_noclobber. Only the revision-aware update may edit in place.
    if op.output.as_ref().is_some_and(|p| !p.starts_with(&op.root)) {
        return Err("输出位置超出当前工作目录".into());
    }
    op.args = op.resolved_arguments();
    for path in &op.reads {
        if dunce::canonicalize(path).ok().as_ref() != Some(path)
            || dunce::simplified(&access.require_authorized_file(path)?) != path
        {
            return Err("文件路径已变化，请重新选择原文件".into());
        }
        let attached = echo_agent_tools::desktop_outputs::is_input(session, path);
        if !attached
            && !path.starts_with(&op.root)
            && !crate::session_artifacts::matches_current_export(session, path)?
        {
            return Err("请使用当前工作区内的文件、本轮附件或本会话已核验的成果".into());
        }
        if op.name == "office_document_read"
            && !path.starts_with(&op.root)
            && path
                .extension()
                .is_some_and(|e| e.eq_ignore_ascii_case("docx"))
        {
            let path = path.clone();
            return tokio::task::spawn_blocking(move || {
                crate::document_verification::read_word(&path)
            })
            .await
            .map_err(|e| e.to_string())?;
        }
        if op.name == "office_verify" {
            let args = op.args.clone();
            return tokio::task::spawn_blocking(move || {
                crate::document_verification::verify(&args,
                    &echo_agent_tools::implementations::read_file::pdf::inspect_pdf_for_verification)
            })
            .await
            .map_err(|e| e.to_string())?;
        }
    }
    call_tool(app, session, &json!({"name":op.name,"arguments":op.args})).await
}

async fn call_tool(app: &AppHandle, session_id: &str, params: &Value) -> Result<Value, String> {
    let name = params.get("name").and_then(Value::as_str).unwrap_or("");
    if name == "office_read_task_document" {
        return Err("任务文档仅可从本轮绑定的桌面进程读取".into());
    }
    if name.starts_with("assistant_") {
        return crate::assistant::call_tool(
            app,
            session_id,
            name,
            params.get("arguments").unwrap_or(&Value::Null),
        )
        .await;
    }
    if name == "office_revise_docx" {
        return revise_word(
            app,
            session_id,
            params.get("arguments").ok_or("缺少修订参数")?,
        )
        .await;
    }
    if name == "office_calculate" {
        return calculate::calculate(params.get("arguments").cloned().ok_or("缺少计算参数")?);
    }
    if name == "office_check_invoice_amounts" {
        let args = params.get("arguments").cloned().ok_or("缺少金额参数")?;
        return invoice_amounts::check(args);
    }
    if name == "office_verify" {
        let args = params.get("arguments").cloned().ok_or("缺少文档参数")?;
        return verify_for_session(app, session_id, args).await;
    }
    if matches!(name, "office_document_read" | "office_document_update") {
        let args = params.get("arguments").ok_or("缺少文档参数")?;
        let path = args
            .get("path")
            .and_then(Value::as_str)
            .ok_or("缺少文档路径")?;
        if name == "office_document_read" {
            let opened = crate::document_workspace::open_for_session(app, session_id, path).await?;
            let Some(doc) = opened.document else {
                let original = PathBuf::from(opened.path);
                if original
                    .extension()
                    .is_some_and(|e| e.eq_ignore_ascii_case("docx"))
                {
                    return tokio::task::spawn_blocking(move || {
                        crate::document_verification::read_word(&original)
                    })
                    .await
                    .map_err(|e| e.to_string())?;
                }
                return Err("该文件尚无可编辑稿，请先在成果面板中创建可编辑副本".into());
            };
            return Ok(
                json!({"path":doc.path,"title":doc.title,"revision":doc.revision,
                "exportedRevision":doc.exported_revision,"externalChange":doc.external_change,"document":doc.document}),
            );
        }
        let revision = args
            .get("expectedRevision")
            .and_then(Value::as_u64)
            .ok_or("必须提供读取时的 expectedRevision")?;
        let document = args.get("document").cloned().ok_or("缺少文档内容")?;
        let saved = crate::document_workspace::save_for_session(
            app,
            session_id,
            path,
            revision,
            document,
            "Agent 修改",
        )
        .await?;
        let published =
            crate::document_workspace::publish_for_session(app, session_id, path, saved.revision)
                .await?;
        return Ok(
            json!({"path":published.path,"format":"docx","byteSize":published.byte_size,
            "sha256":published.file_sha256,"revision":published.revision}),
        );
    }
    if params.get("name").and_then(Value::as_str) != Some("office_create") {
        return Err("未知的办公文档工具".into());
    }
    let arguments: CreateArguments =
        serde_json::from_value(params.get("arguments").cloned().ok_or("缺少文档参数")?)
            .map_err(|error| format!("文档参数无效：{error}"))?;
    let mut request = arguments.document;
    request.pdf_pages = arguments.pdf_pages;
    if let Some(content) = arguments.content {
        if !crate::document_export::is_text_export_format(&request.format)
            || !request.markdown.is_empty()
        {
            return Err("content 仅用于 MD、TXT、CSV 或 JSON，请提供一种内容来源".into());
        }
        request.markdown = content;
    }
    crate::document_export::validate_request(&request)?;
    // Use the live native session binding. Historical listings are capped and
    // can omit an older task even while it is open in the desktop.
    let session_cwd = app
        .state::<crate::harness::state::HarnessState>()
        .session_workspace(session_id)?;
    let access = app.state::<crate::shell_fs::FilesystemAccess>();
    let workspace = access.require_workspace(&session_cwd.to_string_lossy())?;
    let has_slide_images = slide_image_references(request.slides.as_ref())
        .next()
        .is_some();
    if (request.pdf_pages.is_some() || has_slide_images)
        && dunce::simplified(&workspace) != dunce::simplified(&session_cwd)
    {
        return Err("原工作目录已被链接到其他位置，请恢复原目录".into());
    }
    let filename = format!(
        "{}-{}.{}",
        crate::document_export::safe_file_title(&request.title),
        uuid::Uuid::now_v7().simple(),
        request.format,
    );
    let requested = arguments
        .output_path
        .as_deref()
        .map(str::to_owned)
        .unwrap_or_else(|| format!("EchoPilot成果/{filename}"));
    let lock = creation_lock(session_id)?;
    let _guard = lock.lock().await;
    let destination = creation_destination(&workspace, &requested, &request.format)?;
    if arguments
        .request_id
        .as_ref()
        .is_some_and(|id| id.is_empty() || id.len() > 128 || id.chars().any(char::is_control))
    {
        return Err("requestId 应为 1–128 字符".into());
    }
    let key = arguments
        .request_id
        .as_ref()
        .map(|id| format!("id:{id}"))
        .or_else(|| {
            arguments
                .output_path
                .as_ref()
                .map(|_| destination.to_string_lossy().into_owned())
        });
    let digest = creation_digest(
        &request,
        arguments
            .output_path
            .as_ref()
            .map(|_| destination.as_path()),
    )?;
    if let Some(key) = &key {
        if let Some(receipt) = crate::session_artifacts::creation_receipt(session_id, key, &digest)?
        {
            crate::assistant::office_result(app, session_id, &receipt);
            return serde_json::to_value(receipt).map_err(|e| e.to_string());
        }
    }
    if std::fs::symlink_metadata(&destination).is_ok() {
        return Err(
            "目标文件已存在，未覆盖。请指定新的 outputPath；同一次生成重试请使用相同 requestId"
                .into(),
        );
    }
    let _pdf_inputs = if let Some(sources) = &mut request.pdf_pages {
        let authorized = sources
            .iter()
            .map(|source| {
                let path = input_path(&access, session_id, &workspace, &source.path)?;
                if !path
                    .extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"))
                {
                    return Err("请指定当前任务工作区或本次附件中的 PDF 文件".into());
                }
                Ok(path)
            })
            .collect::<Result<Vec<_>, String>>()?;
        let (inputs, paths) = tokio::task::spawn_blocking(move || stage_pdf_inputs(&authorized))
            .await
            .map_err(|error| format!("准备 PDF 来源失败：{error}"))??;
        for (source, path) in sources.iter_mut().zip(paths) {
            source.path = path.to_string_lossy().into_owned();
        }
        Some(inputs)
    } else {
        None
    };
    let slide_images = slide_image_references(request.slides.as_ref())
        .map(|(index, image)| {
            let raw = image
                .as_str()
                .filter(|raw| is_local_slide_image_path(raw))
                .ok_or("幻灯片图片仅支持本地 PNG 或 JPEG 文件")?;
            Ok((index, input_path(&access, session_id, &workspace, raw)?))
        })
        .collect::<Result<Vec<_>, String>>()?;
    let _slide_inputs = if slide_images.is_empty() {
        None
    } else {
        let (staging, images) =
            tokio::task::spawn_blocking(move || stage_slide_images(&slide_images))
                .await
                .map_err(|error| format!("准备幻灯片图片失败：{error}"))??;
        request.slide_images = Some(images);
        Some(staging)
    };
    let receipt = crate::document_export::create_for_session(
        app,
        request,
        &destination,
        session_id,
        key.as_deref().map(|k| (k, digest.as_str())),
    )
    .await?;
    crate::assistant::office_result(app, session_id, &receipt);
    serde_json::to_value(receipt).map_err(|error| error.to_string())
}

fn stage_pdf_inputs(paths: &[PathBuf]) -> Result<(tempfile::TempDir, Vec<PathBuf>), String> {
    let staging = tempfile::tempdir().map_err(|error| error.to_string())?;
    crate::paths::harden_private_dir(staging.path())?;
    let mut remaining = PDF_INPUT_LIMIT;
    let mut copies: HashMap<&PathBuf, PathBuf> = HashMap::new();
    let mut staged = Vec::with_capacity(paths.len());
    for path in paths {
        let copy = if let Some(copy) = copies.get(path) {
            copy.clone()
        } else {
            let bytes = crate::shell_fs::read_regular_file_bounded(path, remaining)
                .map_err(|error| format!("读取 PDF 来源 {} 失败：{error}", path.display()))?;
            remaining -= bytes.len() as u64;
            let copy = staging
                .path()
                .join(format!("source-{}.pdf", copies.len() + 1));
            std::fs::write(&copy, bytes).map_err(|error| format!("暂存 PDF 来源失败：{error}"))?;
            let copy = crate::office_node::node_compatible_path(&copy)?;
            copies.insert(path, copy.clone());
            copy
        };
        staged.push(copy);
    }
    Ok((staging, staged))
}

fn stage_slide_images(
    paths: &[(usize, PathBuf)],
) -> Result<
    (
        tempfile::TempDir,
        BTreeMap<usize, crate::document_export::SlideImage>,
    ),
    String,
> {
    use crate::document_export::SlideImage;
    use image::ImageFormat::{Jpeg, Png};

    const MAX_IMAGE_BYTES: u64 = 8 * 1024 * 1024;
    const MAX_SLIDE_IMAGE_BYTES: u64 = 24 * 1024 * 1024;
    let staging = tempfile::tempdir().map_err(|error| error.to_string())?;
    crate::paths::harden_private_dir(staging.path())?;
    let mut remaining = MAX_SLIDE_IMAGE_BYTES;
    let mut images = BTreeMap::new();
    for (index, source) in paths {
        let bytes =
            crate::shell_fs::read_regular_file_bounded(source, remaining.min(MAX_IMAGE_BYTES))
                .map_err(|error| format!("读取第 {} 页图片失败：{error}", index + 1))?;
        remaining -= bytes.len() as u64;
        let (format, mime) = match image::guess_format(&bytes) {
            Ok(Png) => (Png, "png"),
            Ok(Jpeg) => (Jpeg, "jpeg"),
            _ => return Err(format!("第 {} 页图片必须是 PNG 或 JPEG", index + 1)),
        };
        let (width, height) = image::ImageReader::with_format(std::io::Cursor::new(&bytes), format)
            .into_dimensions()
            .map_err(|error| format!("第 {} 页图片无法读取：{error}", index + 1))?;
        let path = staging.path().join(format!("slide-{}.{mime}", index + 1));
        std::fs::write(&path, bytes).map_err(|error| format!("暂存幻灯片图片失败：{error}"))?;
        let path = crate::office_node::node_compatible_path(&path)?;
        images.insert(
            *index,
            SlideImage {
                path,
                mime,
                width,
                height,
            },
        );
    }
    Ok((staging, images))
}

async fn verify_for_session<R: tauri::Runtime>(
    app: &AppHandle<R>,
    session_id: &str,
    mut args: Value,
) -> Result<Value, String> {
    let requested = args["path"].as_str().ok_or("缺少文档路径")?;
    let cwd = app
        .state::<crate::harness::state::HarnessState>()
        .session_workspace(session_id)?;
    let access = app.state::<crate::shell_fs::FilesystemAccess>();
    let workspace = access.require_workspace(&cwd.to_string_lossy())?;
    if dunce::simplified(&workspace) != dunce::simplified(&cwd) {
        return Err("原工作目录已被链接到其他位置，请恢复原目录".into());
    }
    let path = crate::document_verification::workspace_path(&workspace, requested)?;
    let path = access.require_authorized_file(&path)?;
    args["path"] = json!(path);
    tokio::task::spawn_blocking(move || {
        crate::document_verification::verify(
            &args,
            &echo_agent_tools::implementations::read_file::pdf::inspect_pdf_for_verification,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

pub(crate) fn creation_destination(
    workspace: &Path,
    requested: &str,
    format: &str,
) -> Result<PathBuf, String> {
    // FilesystemAccess uses std::canonicalize, which returns verbatim paths
    // on Windows. Compare both sides in the same representation.
    let workspace =
        dunce::canonicalize(workspace).map_err(|e| format!("无法确认任务工作区：{e}"))?;
    let workspace = workspace.as_path();
    if requested.is_empty() || requested.len() > 4096 || requested.chars().any(char::is_control) {
        return Err("输出路径无效".into());
    }
    let raw = Path::new(requested);
    if raw.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err("输出路径不能包含上级目录".into());
    }
    let mut destination = if raw.is_absolute() {
        dunce::simplified(raw).to_path_buf()
    } else {
        workspace.join(raw)
    };
    if destination.extension().is_none() {
        destination.set_extension(format);
    }
    if !destination
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case(format))
    {
        return Err("输出文件扩展名与格式不一致".into());
    }
    let relative = destination
        .strip_prefix(workspace)
        .map_err(|_| "输出位置不在当前任务工作区，请先通过目录选择器授权并切换到目标工作区")?;
    let name = relative
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or("无效文件名")?;
    if name
        .chars()
        .any(|c| matches!(c, '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))
        || name.ends_with(['.', ' '])
    {
        return Err("输出文件名包含不支持的字符".into());
    }
    let mut parent = workspace.to_path_buf();
    for component in relative.parent().unwrap_or(Path::new("")).components() {
        let Component::Normal(part) = component else {
            return Err("输出目录无效".into());
        };
        parent.push(part);
        match std::fs::symlink_metadata(&parent) {
            Ok(metadata) if metadata.is_dir() && !metadata.file_type().is_symlink() => {}
            Ok(_) => return Err("输出路径包含符号链接或非目录".into()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                std::fs::create_dir(&parent).map_err(|e| format!("无法创建输出目录：{e}"))?;
            }
            Err(e) => return Err(e.to_string()),
        }
        if !dunce::canonicalize(&parent)
            .map_err(|e| e.to_string())?
            .starts_with(workspace)
        {
            return Err("输出目录超出任务工作区".into());
        }
    }
    Ok(dunce::canonicalize(parent)
        .map_err(|e| e.to_string())?
        .join(name))
}

fn bundled_office_tools() -> &'static Value {
    static TOOLS: OnceLock<Value> = OnceLock::new();
    TOOLS.get_or_init(|| {
        serde_json::from_str(include_str!("office-tools.json")).expect("bundled Office schema")
    })
}

fn office_tools() -> Value {
    bundled_office_tools().clone()
}

pub(crate) fn document_verification_schema() -> Value {
    bundled_office_tools()["tools"]
        .as_array()
        .and_then(|tools| tools.iter().find(|tool| tool["name"] == "office_verify"))
        .expect("bundled Office verification tool")["inputSchema"]
        .clone()
}

pub(crate) fn assistant_tools() -> Value {
    let mut catalog = office_tools();
    catalog["tools"]
        .as_array_mut()
        .expect("bundled Office tool array")
        .extend(crate::assistant::tools());
    catalog
}

fn rpc_result(id: Value, result: Value) -> Response {
    (
        [(header::CONTENT_TYPE, "application/json")],
        json!({"jsonrpc":"2.0","id":id,"result":result}).to_string(),
    )
        .into_response()
}

fn rpc_error(id: Value, code: i64, message: String) -> Response {
    (
        [(header::CONTENT_TYPE, "application/json")],
        json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}}).to_string(),
    )
        .into_response()
}

pub fn persist_registration(tx: &echo_agent_acp::AcpAgentTx, session_id: &str) {
    {
        let mut persisted = PERSISTED.lock().unwrap();
        if *persisted {
            return;
        }
        *persisted = true;
    }
    let Some((url, authorization)) = server_config() else {
        *PERSISTED.lock().unwrap() = false;
        return;
    };
    let tx = tx.clone();
    let session_id = session_id.to_string();
    tauri::async_runtime::spawn(async move {
        let payload = json!({
            "session_id": session_id,
            "server_name": MCP_SERVER_NAME,
            "url": url,
            "headers": {
                "Authorization": authorization,
                (SESSION_HEADER): "${session_id}"
            },
            "enabled": true,
        });
        if let Err(error) = crate::ext::call_ext_value(
            &tx,
            "echo.agent/mcp/upsert",
            crate::ext::raw_params(&payload),
        )
        .await
        {
            tracing::warn!(?error, "office MCP registration failed");
            *PERSISTED.lock().unwrap() = false;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generic_word_layout_reaches_the_worker_only_for_docx() {
        let layout =
            json!({"title":{"align":"right"},"body":{"firstLineChars":2,"lineSpacing":1.5}});
        let args: CreateArguments = serde_json::from_value(json!({
            "title":"任务记录","format":"docx","markdown":"正文","wordLayout":layout,
        }))
        .unwrap();
        let mut request = args.document;
        assert!(crate::document_export::validate_request(&request).is_ok());
        assert_eq!(
            serde_json::to_value(&request).unwrap()["wordLayout"],
            layout
        );
        request.format = "pdf".into();
        assert!(crate::document_export::validate_request(&request).is_err());
    }

    #[test]
    fn slide_images_are_staged_from_authorized_files_for_the_worker() {
        let args: CreateArguments = serde_json::from_value(json!({
            "title": "封面",
            "format": "pptx",
            "slides": [{"title": "封面", "image": "photo.png"}],
            "slideImages": {"0": {"path": "/unapproved.png", "mime": "png", "width": 128, "height": 128}}
        }))
        .unwrap();
        assert!(args.document.slide_images.is_none());

        let source = tempfile::tempdir().unwrap();
        let path = source.path().join("photo.png");
        let png = include_bytes!("../icons/128x128.png");
        std::fs::write(&path, png).unwrap();
        let (_staging, images) = stage_slide_images(&[(0, path.clone())]).unwrap();
        let image = &images[&0];
        assert_eq!((image.mime, image.width, image.height), ("png", 128, 128));
        assert_ne!(image.path, path);
        assert_eq!(std::fs::read(&image.path).unwrap(), png);
    }

    #[test]
    fn pdf_sources_are_only_accepted_by_the_task_scoped_create_tool() {
        let body = json!({
            "title": "选择页面", "format": "pdf",
            "pdfPages": [{ "path": "报告.pdf", "pages": [[2, 4], [1, 1]] }]
        });
        let listed = office_tools();
        let create = listed["tools"]
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["name"] == "office_create")
            .unwrap();
        let pdf_clauses = create["inputSchema"]["oneOf"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|clause| clause["required"] == json!(["pdfPages"]))
            .collect::<Vec<_>>();
        assert_eq!(pdf_clauses.len(), 1);
        assert_eq!(pdf_clauses[0]["properties"]["format"]["const"], "pdf");
        let ordinary: crate::document_export::DocumentExportRequest =
            serde_json::from_value(body.clone()).unwrap();
        assert!(ordinary.pdf_pages.is_none());
        assert!(crate::document_export::validate_request(&ordinary).is_err());

        let args: CreateArguments = serde_json::from_value(body).unwrap();
        let mut request = args.document;
        request.pdf_pages = args.pdf_pages;
        assert!(crate::document_export::validate_request(&request).is_ok());
        let serialized = serde_json::to_value(&request).unwrap();
        assert_eq!(serialized["pdfPages"][0]["pages"][1], json!([1, 1]));
        request.pdf_pages.as_mut().unwrap()[0].pages = Some(vec![[0, 2]]);
        assert!(crate::document_export::validate_request(&request).is_err());
    }

    #[tokio::test]
    async fn office_verification_uses_live_workspace_without_any_desktop_task() {
        use std::io::Write;
        let root = tempfile::tempdir().unwrap();
        let workspace = dunce::canonicalize(root.path()).unwrap();
        let other = tempfile::tempdir().unwrap();
        let other_workspace = dunce::canonicalize(other.path()).unwrap();
        let app = tauri::test::mock_builder()
            .manage(crate::harness::state::HarnessState::default())
            .manage(crate::shell_fs::FilesystemAccess::new())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let access = app.state::<crate::shell_fs::FilesystemAccess>();
        access
            .authorize_workspace(workspace.to_str().unwrap())
            .unwrap();
        access
            .authorize_workspace(other_workspace.to_str().unwrap())
            .unwrap();
        let session = format!("office-verify-{}", uuid::Uuid::now_v7());
        let foreign_session = format!("office-verify-{}", uuid::Uuid::now_v7());
        let state = app.state::<crate::harness::state::HarnessState>();
        state
            .record_session_workspace(&session, &workspace)
            .unwrap();
        state
            .record_session_workspace(&foreign_session, &other_workspace)
            .unwrap();
        let output = workspace.join("春天.docx");
        let mut zip = zip::ZipWriter::new(std::fs::File::create(&output).unwrap());
        zip.start_file(
            "word/document.xml",
            zip::write::SimpleFileOptions::default(),
        )
        .unwrap();
        zip.write_all("<w:document xmlns:w='word'><w:body><w:p><w:r><w:t>春天，万物生长</w:t></w:r></w:p></w:body></w:document>".as_bytes()).unwrap();
        zip.finish().unwrap();
        let original = std::fs::read(&output).unwrap();
        assert!(crate::meta::agent_mode(&session).is_none());
        assert!(crate::meta::desktop_task_scope(&session).is_none());

        for path in ["春天.docx", output.to_str().unwrap()] {
            let result = verify_for_session(
                app.handle(),
                &session,
                json!({"path":path,"containsText":["春天", "万物生长"]}),
            )
            .await
            .unwrap();
            assert_eq!(result["verified"], true);
        }
        assert!(verify_for_session(
            app.handle(),
            &foreign_session,
            json!({"path":output,"containsText":["春天"]})
        )
        .await
        .is_err());
        assert!(verify_for_session(
            app.handle(),
            "unknown-session",
            json!({"path":output,"containsText":["春天"]})
        )
        .await
        .is_err());
        assert!(crate::meta::agent_mode(&session).is_none());
        assert!(crate::meta::desktop_task_scope(&session).is_none());
        assert_eq!(std::fs::read(&output).unwrap(), original);
    }

    #[test]
    fn output_paths_create_missing_parents_without_escaping_workspace() {
        let root = tempfile::tempdir().unwrap();
        // Match the actual FilesystemAccess return value, including \\?\ on Windows.
        let workspace = std::fs::canonicalize(root.path()).unwrap();
        let expected = dunce::canonicalize(root.path()).unwrap();
        let path =
            creation_destination(&workspace, "output/new/deep/monthly.xlsx", "xlsx").unwrap();
        assert_eq!(path, expected.join("output/new/deep/monthly.xlsx"));
        assert!(path.parent().unwrap().is_dir());
        for absolute in [
            expected.join("output/absolute.xlsx"),
            workspace.join("output/native.xlsx"),
        ] {
            assert_eq!(
                creation_destination(&workspace, absolute.to_str().unwrap(), "xlsx").unwrap(),
                dunce::simplified(&absolute),
            );
        }
        assert!(creation_destination(&workspace, "EchoPilot成果/default.xlsx", "xlsx").is_ok());
        for bad in [
            "../outside.xlsx",
            "output/../../outside.xlsx",
            "output/a.docx",
            "output/secret\n.xlsx",
            "output/a?.xlsx",
        ] {
            assert!(
                creation_destination(&workspace, bad, "xlsx").is_err(),
                "{bad}"
            );
        }
        let other = tempfile::tempdir().unwrap();
        assert!(creation_destination(
            &workspace,
            &other.path().join("other.xlsx").to_string_lossy(),
            "xlsx"
        )
        .is_err());
    }

    #[cfg(unix)]
    #[test]
    fn output_symlinks_are_rejected_before_creating_any_external_directory() {
        let root = tempfile::tempdir().unwrap();
        let workspace = dunce::canonicalize(root.path()).unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(outside.path(), workspace.join("escape")).unwrap();
        assert!(creation_destination(&workspace, "escape/new/a.xlsx", "xlsx").is_err());
        assert!(!outside.path().join("new").exists());
    }

    #[test]
    fn structured_arguments_and_schema_keep_legacy_markdown_compatible() {
        for value in [
            json!({"title":"报告","format":"docx","markdown":"# 报告"}),
            json!({"title":"表格","format":"xlsx","outputPath":"output/monthly.xlsx","requestId":"r1","workbook":{"sheets":[{"name":"指标","rows":[["收入"],[1]]}]}}),
            json!({"title":"汇报","format":"pptx","slides":[{"title":"第一页"}]}),
        ] {
            let arguments: CreateArguments = serde_json::from_value(value).unwrap();
            crate::document_export::validate_request(&arguments.document).unwrap();
        }
        let tools = office_tools();
        let properties = &tools["tools"][0]["inputSchema"]["properties"];
        assert!(properties.get("outputPath").is_some());
        assert!(properties.get("workbook").is_some());
        assert!(properties.get("slides").is_some());
        let verification = tools["tools"]
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["name"] == "office_verify")
            .unwrap();
        assert_eq!(verification["inputSchema"]["required"], json!(["path"]));
        assert!(verification["inputSchema"]["properties"]
            .get("containsText")
            .is_some());
        assert!(verification["inputSchema"]["properties"]
            .get("cells")
            .is_some());
        assert!(verification["inputSchema"]["properties"]
            .get("turnId")
            .is_none());
    }

    #[test]
    fn retry_identity_ignores_object_key_order_but_preserves_content_and_destination() {
        let first: CreateArguments = serde_json::from_str(r#"{"title":"表格","format":"xlsx","workbook":{"sheets":[{"name":"指标","rows":[[{"formula":"1+2","format":"0.00"}]]}]}}"#).unwrap();
        let mut reordered: CreateArguments = serde_json::from_str(r#"{"format":"xlsx","title":"表格","workbook":{"sheets":[{"rows":[[{"format":"0.00","formula":"1+2"}]],"name":"指标"}]}}"#).unwrap();
        let destination = Some(Path::new("/workspace/output/report.xlsx"));
        let digest = creation_digest(&first.document, destination).unwrap();
        assert_eq!(
            digest,
            creation_digest(&reordered.document, destination).unwrap()
        );
        assert_ne!(
            digest,
            creation_digest(
                &reordered.document,
                Some(Path::new("/workspace/other.xlsx"))
            )
            .unwrap()
        );
        reordered.document.workbook.as_mut().unwrap()["sheets"][0]["rows"][0][0]["formula"] =
            json!("1+3");
        assert_ne!(
            digest,
            creation_digest(&reordered.document, destination).unwrap()
        );
    }
}
