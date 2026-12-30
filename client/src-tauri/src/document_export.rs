//! First-party office export. The worker is bundled with the desktop app; user
//! documents never need a host Python, Node, LibreOffice, or an online converter.

use crate::document_store::{hash_document, MAX_DOCUMENT_FILE_BYTES, MAX_EDITABLE_DOCUMENT_BYTES};
use serde::{Deserialize, Serialize};
use std::io::{ErrorKind, Read, Seek};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use tauri::{AppHandle, Manager};
use tokio::io::AsyncWriteExt;

const MAX_MARKDOWN_BYTES: usize = 2 * 1024 * 1024;
const MAX_PDF_SOURCES: usize = 32;
const MAX_COPIED_PDF_PAGES: u32 = 1000;
const EDITABLE_SOURCE_WARNING: &str =
    "Word 文件已保存，应用内编辑稿未能保存。可在 Word 中继续编辑。";
const EXPORT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(120);
static OFFICE_WORKERS: std::sync::OnceLock<tokio::sync::Semaphore> = std::sync::OnceLock::new();

#[derive(Clone, Copy)]
enum OutputPolicy<'a> {
    Replace,
    Create {
        identity: Option<(&'a str, &'a str)>,
    },
    Recover {
        original: &'a Path,
    },
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentExportRequest {
    pub(crate) title: String,
    #[serde(default)]
    pub(crate) markdown: String,
    pub(crate) format: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) workbook: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) slides: Option<serde_json::Value>,
    // The task-scoped Office service snapshots and authorizes image inputs.
    #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
    pub(crate) slide_images: Option<std::collections::BTreeMap<usize, SlideImage>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) document: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) word_layout: Option<serde_json::Value>,
    // Only the task-scoped Office service may supply file inputs. The ordinary
    // document_export IPC can still export supplied content and never reads
    // paths embedded in its request.
    #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
    pub(crate) pdf_pages: Option<Vec<PdfPageSource>>,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct SlideImage {
    pub path: PathBuf,
    pub mime: &'static str,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PdfPageSource {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pages: Option<Vec<[u32; 2]>>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentExportReceipt {
    pub(crate) path: String,
    pub(crate) format: String,
    pub(crate) byte_size: u64,
    pub(crate) sha256: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) editable_source_warning: Option<String>,
}

pub(crate) use echo_agent_tools::desktop_office::{is_text_export_format, safe_file_title};

pub(crate) fn office_resource(app: &AppHandle, relative: &str) -> Result<PathBuf, String> {
    #[cfg(debug_assertions)]
    {
        let staged = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("resources/office")
            .join(relative);
        if staged.is_file() {
            return Ok(staged);
        }
    }
    let bundled = app
        .path()
        .resource_dir()
        .map_err(|error| format!("无法定位文档资源：{error}"))?
        .join("office")
        .join(relative);
    if bundled.is_file() {
        Ok(bundled)
    } else {
        Err(format!("安装包缺少文档处理资源：{relative}"))
    }
}

pub(crate) fn validate_output(path: &Path, format: &str) -> Result<(u64, String), String> {
    let mut file = crate::shell_fs::open_regular_file_no_follow(path)
        .map_err(|error| format!("无法检查生成文件：{error}"))?;
    let size = file.metadata().map_err(|error| error.to_string())?.len();
    if size == 0 || size > MAX_DOCUMENT_FILE_BYTES {
        return Err("生成文件为空或超过 50 MiB 上限".into());
    }
    if is_text_export_format(format) {
        let mut content = String::new();
        (&mut file)
            .take(MAX_MARKDOWN_BYTES as u64 + 1)
            .read_to_string(&mut content)
            .map_err(|_| "生成的文件不是有效的 UTF-8 文本")?;
        validate_text_export(format, &content)?;
    } else if format == "pdf" {
        let mut head = [0u8; 5];
        file.read_exact(&mut head)
            .map_err(|error| error.to_string())?;
        if &head != b"%PDF-" {
            return Err("生成的 PDF 文件头无效".into());
        }
    } else {
        let expected = match format {
            "docx" => "word/document.xml",
            "xlsx" => "xl/workbook.xml",
            "pptx" => "ppt/presentation.xml",
            _ => return Err("不支持的文档格式".into()),
        };
        let mut archive = zip::ZipArchive::new(file)
            .map_err(|error| format!("生成的 Office 文件无法打开：{error}"))?;
        if archive.by_name(expected).is_err() {
            return Err(format!("生成的 Office 文件缺少 {expected}"));
        }
        file = archive.into_inner();
    }
    file.rewind()
        .map_err(|error| format!("无法计算完整文件摘要：{error}"))?;
    let (digest, byte_size) = hash_document(file)?;
    if byte_size != size {
        return Err("生成文件在核验期间发生变化，请重试".into());
    }
    Ok((byte_size, digest))
}

pub(crate) fn install_output(
    source: &Path,
    destination: &Path,
    overwrite: bool,
) -> Result<(), String> {
    crate::legacy_workspace::ensure_workspace_available(destination)?;
    let parent = destination.parent().ok_or("无效的保存目录")?;
    let stage = tempfile::Builder::new()
        .prefix(".echo-office-stage-")
        .tempfile_in(parent)
        .map_err(|error| format!("无法在保存目录创建临时文件：{error}"))?;
    std::fs::copy(source, stage.path()).map_err(|error| format!("复制文档失败：{error}"))?;
    stage
        .as_file()
        .sync_all()
        .map_err(|error| format!("无法同步文档临时文件：{error}"))?;
    if !overwrite {
        stage
            .persist_noclobber(destination)
            .map_err(|e| format!("目标文件已存在或无法保存，原文件保持：{}", e.error))?;
        return Ok(());
    }
    let stage = stage.into_temp_path();
    crate::paths::replace_file_atomically(&stage, destination)
        .map_err(|error| format!("保存文档失败：{error}"))
}

pub(crate) async fn generate(
    app: &AppHandle,
    request: &DocumentExportRequest,
    output: &Path,
) -> Result<(), String> {
    if is_text_export_format(&request.format) {
        return tokio::fs::write(output, request.markdown.as_bytes())
            .await
            .map_err(|error| format!("无法生成文本文件：{error}"));
    }
    // Each worker has a separate Node heap. Bound aggregate usage while
    // allowing plain-text writes to remain independent of Office traffic.
    let workers = OFFICE_WORKERS.get_or_init(|| {
        let capacity =
            std::thread::available_parallelism().map_or(2, |cpus| (cpus.get() / 2).clamp(1, 4));
        tokio::sync::Semaphore::new(capacity)
    });
    let _worker = tokio::time::timeout(EXPORT_TIMEOUT, workers.acquire())
        .await
        .map_err(|_| "等待文档处理空位超时，请稍后重试")?
        .map_err(|_| "文档处理服务已关闭")?;
    let script = office_resource(app, "worker.mjs")?;
    let font = office_resource(app, "fonts/NotoSansCJKsc-Regular.otf")?;
    let executable = office_resource(app, crate::office_node::NODE_RELATIVE)?;
    let executable = crate::office_node::node_compatible_path(&executable)?;
    let script = crate::office_node::node_compatible_path(&script)?;
    let output = crate::office_node::node_compatible_output_path(output)?;
    let font = crate::office_node::node_compatible_path(&font)?;
    let mut worker = crate::process_supervisor::background_async_command(executable);
    worker
        .arg("--max-old-space-size=512")
        .arg(script)
        .arg(output)
        .arg(font)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let data = serde_json::to_vec(request).map_err(|error| error.to_string())?;
    let child = worker
        .spawn()
        .map_err(|error| format!("无法启动内置文档处理程序：{error}"))?;
    exchange_worker_request(child, &data, EXPORT_TIMEOUT).await
}

async fn exchange_worker_request(
    mut child: tokio::process::Child,
    data: &[u8],
    timeout: std::time::Duration,
) -> Result<(), String> {
    let mut stdin = child.stdin.take().ok_or("文档处理程序无法接收内容")?;
    let write_request = async move {
        let result = stdin.write_all(data).await;
        drop(stdin);
        result
    };
    // A worker can fill stderr or stop reading input before it exits. Read
    // its output concurrently and count both phases against the same deadline.
    let (written, output) = tokio::time::timeout(timeout, async {
        tokio::join!(write_request, child.wait_with_output())
    })
    .await
    .map_err(|_| "生成文档超时".to_string())?;
    let result = output.map_err(|error| format!("文档处理程序异常退出：{error}"))?;
    if !result.status.success() {
        let details = String::from_utf8_lossy(&result.stderr);
        return Err(format!(
            "生成文档失败：{}",
            details.chars().take(400).collect::<String>()
        ));
    }
    written.map_err(|error| error.to_string())
}

pub async fn export(
    app: &AppHandle,
    request: DocumentExportRequest,
) -> Result<Option<DocumentExportReceipt>, String> {
    export_for_session(app, request, None).await
}

pub(crate) async fn export_for_session(
    app: &AppHandle,
    request: DocumentExportRequest,
    session_id: Option<&str>,
) -> Result<Option<DocumentExportReceipt>, String> {
    export_with_dialog(app, request, session_id, OutputPolicy::Replace).await
}

pub(crate) async fn export_recovered_for_session(
    app: &AppHandle,
    request: DocumentExportRequest,
    session_id: &str,
    original: &Path,
) -> Result<Option<DocumentExportReceipt>, String> {
    export_with_dialog(
        app,
        request,
        Some(session_id),
        OutputPolicy::Recover { original },
    )
    .await
}

async fn export_with_dialog(
    app: &AppHandle,
    request: DocumentExportRequest,
    session_id: Option<&str>,
    policy: OutputPolicy<'_>,
) -> Result<Option<DocumentExportReceipt>, String> {
    validate_export_request(&request, policy)?;
    let (prompt, suffix) = match policy {
        OutputPolicy::Recover { .. } => ("另存恢复的编辑稿", "-恢复稿"),
        _ if request.format == "md" => ("导出 Markdown", ""),
        _ => ("导出办公文档", ""),
    };
    let filename = format!(
        "{}{suffix}.{}",
        safe_file_title(&request.title),
        request.format
    );
    let Some(mut destination) =
        crate::meeting_minutes::choose_save_path(app, prompt, &filename, &request.format).await?
    else {
        return Ok(None);
    };
    if destination.extension().is_none() {
        destination.set_extension(&request.format);
    }
    export_to_path_for_session(app, request, &destination, session_id, policy)
        .await
        .map(Some)
}

pub(crate) fn validate_request(request: &DocumentExportRequest) -> Result<(), String> {
    if !matches!(request.format.as_str(), "docx" | "pdf" | "xlsx" | "pptx")
        && !is_text_export_format(&request.format)
    {
        return Err("不支持的导出格式".into());
    }
    validate_content(request)
}

fn validate_export_request(
    request: &DocumentExportRequest,
    policy: OutputPolicy<'_>,
) -> Result<(), String> {
    if is_text_export_format(&request.format)
        && !(matches!(policy, OutputPolicy::Create { .. })
            || request.format == "md" && matches!(policy, OutputPolicy::Replace))
    {
        return Err("不支持的导出格式".into());
    }
    validate_request(request)
}

fn validate_content(request: &DocumentExportRequest) -> Result<(), String> {
    if request.title.chars().count() > 160 {
        return Err("文档标题过长".into());
    }
    if let Some(layout) = &request.word_layout {
        if request.format != "docx" {
            return Err("wordLayout 仅适用于 Word 文档".into());
        }
        crate::document_store::validate_word_layout(layout)?;
    }
    if is_text_export_format(&request.format) {
        if request.pdf_pages.is_some()
            || request.workbook.is_some()
            || request.slides.is_some()
            || request.document.is_some()
        {
            return Err("文本文件只接受文本内容".into());
        }
        return validate_text_export(&request.format, &request.markdown);
    }
    if let Some(sources) = &request.pdf_pages {
        if request.format != "pdf"
            || !request.markdown.trim().is_empty()
            || request.document.is_some()
            || request.workbook.is_some()
            || request.slides.is_some()
        {
            return Err("pdfPages 仅用于复制 PDF 页面，不能与其他文档内容一起使用".into());
        }
        return validate_pdf_page_sources(sources);
    }
    let structured =
        request.workbook.is_some() || request.slides.is_some() || request.document.is_some();
    if let Some(document) = &request.document {
        if !matches!(request.format.as_str(), "docx" | "pdf") {
            return Err("可编辑文档仅支持 Word 或 PDF 导出".into());
        }
        crate::document_store::validate(document)?;
    }
    if request.markdown.trim().is_empty() && !structured {
        return Err(match request.format.as_str() {
            "pptx" => "缺少 PPT 内容。请提供 slides 数组，每页填写 title 和对应的版式内容，或提供 markdown。",
            "xlsx" => "缺少表格内容。请提供 workbook 或 markdown。",
            _ => "缺少文档内容。请提供 markdown 或 document。",
        }.into());
    }
    if request.document.is_none()
        && serde_json::to_vec(request)
            .map_err(|e| e.to_string())?
            .len()
            > MAX_MARKDOWN_BYTES
    {
        return Err("文档内容超过 2 MiB 上限".into());
    }
    if (request.workbook.is_some() && request.format != "xlsx")
        || (request.slides.is_some() && request.format != "pptx")
        || (structured && !request.markdown.trim().is_empty())
    {
        return Err(
            "workbook 仅用于 xlsx，slides 仅用于 pptx；结构化内容与 markdown 只能选择一种".into(),
        );
    }
    Ok(())
}

fn validate_text_export(format: &str, content: &str) -> Result<(), String> {
    if content.trim().is_empty() || content.len() > MAX_MARKDOWN_BYTES || content.contains('\0') {
        return Err("文本内容不能为空、包含空字符或超过 2 MiB".into());
    }
    if format == "json" {
        serde_json::from_str::<serde::de::IgnoredAny>(content)
            .map_err(|error| format!("JSON 内容无效：{error}"))?;
    }
    Ok(())
}

fn validate_pdf_page_sources(sources: &[PdfPageSource]) -> Result<(), String> {
    if sources.is_empty() || sources.len() > MAX_PDF_SOURCES {
        return Err(format!("请提供 1–{MAX_PDF_SOURCES} 个 PDF 来源"));
    }
    let mut selected_pages = 0u32;
    for source in sources {
        if let Some(ranges) = &source.pages {
            if ranges.is_empty() || ranges.len() > MAX_COPIED_PDF_PAGES as usize {
                return Err("页码范围不能为空，也不能超过 1000 段".into());
            }
            for &[first, last] in ranges {
                if first == 0 || last < first {
                    return Err("请使用从 1 开始的物理页码，末页不得早于起始页".into());
                }
                selected_pages = selected_pages.saturating_add(last - first + 1);
                if selected_pages > MAX_COPIED_PDF_PAGES {
                    return Err(format!("单个 PDF 成果最多包含 {MAX_COPIED_PDF_PAGES} 页"));
                }
            }
        }
    }
    Ok(())
}

fn read_generated_source(output: &Path) -> Result<serde_json::Value, String> {
    let source = output.with_extension("docx.document.json");
    let bytes =
        crate::shell_fs::read_regular_file_bounded(&source, MAX_EDITABLE_DOCUMENT_BYTES as u64)
            .map_err(|error| format!("无法读取 Word 编辑稿：{error}"))?;
    let model =
        serde_json::from_slice(&bytes).map_err(|error| format!("无法读取 Word 编辑稿：{error}"))?;
    crate::document_store::validate(&model)?;
    Ok(model)
}

fn prepare_generated_export(
    output: &Path,
    destination: &Path,
    format: String,
    with_editable_source: bool,
) -> Result<(DocumentExportReceipt, Option<serde_json::Value>), String> {
    let (byte_size, sha256) = validate_output(output, &format)?;
    let mut receipt = DocumentExportReceipt {
        path: destination.to_string_lossy().into_owned(),
        format,
        byte_size,
        sha256,
        editable_source_warning: None,
    };
    let document = if with_editable_source && receipt.format == "docx" {
        match read_generated_source(output) {
            Ok(model) => Some(model),
            Err(error) => {
                tracing::warn!(%error, "Word export has no usable editable source");
                receipt.editable_source_warning = Some(EDITABLE_SOURCE_WARNING.into());
                None
            }
        }
    } else {
        None
    };
    Ok((receipt, document))
}

/// Agent creation never overwrites a destination. Identical retries are
/// recognized by request digest and verified receipt in office_mcp.
pub(crate) async fn create_for_session(
    app: &AppHandle,
    request: DocumentExportRequest,
    destination: &Path,
    session: &str,
    identity: Option<(&str, &str)>,
) -> Result<DocumentExportReceipt, String> {
    export_to_path_for_session(
        app,
        request,
        destination,
        Some(session),
        OutputPolicy::Create { identity },
    )
    .await
}

fn validate_recovery_destination(original: &Path, destination: &Path) -> Result<(), String> {
    const SAME_LOCATION: &str = "请选择不同的文件名或目录，恢复稿不会写回原文件位置";
    if dunce::simplified(original) == dunce::simplified(destination) {
        return Err(SAME_LOCATION.into());
    }
    let original_parent = original.parent().ok_or("无效的原文件目录")?;
    let destination_parent = destination.parent().ok_or("无效的保存目录")?;
    let original_name = original.file_name().ok_or("无效的原文件名")?;
    let destination_name = destination.file_name().ok_or("无效的保存文件名")?;
    let check_error = |error| format!("无法核对恢复稿与原文件的位置：{error}");

    // Probe the selected filesystem without creating either user file. The
    // random directory is visible through the original parent only when both
    // directory paths refer to the same location (including parent aliases).
    let probe = tempfile::Builder::new()
        .prefix(".echo-recovery-")
        .tempdir_in(destination_parent)
        .map_err(check_error)?;
    let probe_name = probe.path().file_name().ok_or("无法核对恢复稿的位置")?;
    let original_probe = original_parent.join(probe_name);
    match std::fs::symlink_metadata(&original_probe) {
        Ok(_) => {}
        Err(error)
            if crate::document_workspace::original_path_absent(&error)
                || error.kind() == ErrorKind::NotADirectory =>
        {
            return Ok(());
        }
        Err(error) => return Err(check_error(error)),
    }
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(probe.path().join(destination_name))
        .map_err(check_error)?;
    match std::fs::symlink_metadata(original_probe.join(original_name)) {
        Ok(_) => Err(SAME_LOCATION.into()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(check_error(error)),
    }
}

async fn export_to_path_for_session(
    app: &AppHandle,
    request: DocumentExportRequest,
    destination: &Path,
    session_id: Option<&str>,
    policy: OutputPolicy<'_>,
) -> Result<DocumentExportReceipt, String> {
    validate_export_request(&request, policy)?;
    if !destination
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case(&request.format))
    {
        return Err("保存路径的扩展名与文档格式不一致".into());
    }
    let canonical_destination;
    let destination = if session_id.is_some() {
        let parent = destination.parent().ok_or("无效的保存目录")?;
        let name = destination.file_name().ok_or("无效的保存文件名")?;
        canonical_destination = dunce::canonicalize(parent)
            .map_err(|error| format!("无法确认保存目录：{error}"))?
            .join(name);
        canonical_destination.as_path()
    } else {
        destination
    };
    let document_lock = crate::document_workspace::document_lock(destination)?;
    let _document_guard = document_lock.lock().await;
    if let OutputPolicy::Recover { original } = policy {
        validate_recovery_destination(original, destination)?;
        match std::fs::symlink_metadata(destination) {
            Ok(_) => return Err("目标文件已存在，请为恢复稿选择新文件名".into()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(format!("无法确认恢复稿的保存位置：{error}")),
        }
    }
    let temp = match policy {
        OutputPolicy::Create { .. } | OutputPolicy::Recover { .. } => tempfile::Builder::new()
            .prefix(".echo-office-")
            .tempdir_in(destination.parent().ok_or("无效的保存目录")?),
        OutputPolicy::Replace => tempfile::tempdir(),
    }
    .map_err(|error| format!("无法创建文档临时目录：{error}"))?;
    let output = temp.path().join(format!("output.{}", request.format));
    generate(app, &request, &output).await?;
    let generated = output.clone();
    if !tokio::task::spawn_blocking(move || echo_agent_tools::desktop_outputs::readable(&generated))
        .await
        .map_err(|e| e.to_string())?
    {
        return Err("生成的文件结构不完整，未保存。请检查内容后重试。".into());
    }
    let (mut receipt, editable_source) =
        prepare_generated_export(&output, destination, request.format, session_id.is_some())?;
    if let OutputPolicy::Recover { original } = policy {
        validate_recovery_destination(original, destination)?;
    }
    // Persist the expected verified receipt before publishing the output. If
    // the final index promotion fails, history can recover the staged receipt
    // by verifying its hash against the installed file after restart.
    if let Some(session) = session_id {
        let mut staged = receipt.clone();
        if editable_source.is_some() {
            // The Word file can be installed before the draft is registered.
            // Preserve the warning until registration succeeds or is recovered.
            staged.editable_source_warning = Some(EDITABLE_SOURCE_WARNING.into());
        }
        crate::session_artifacts::stage(session, staged, &request.title)?;
        if let OutputPolicy::Create {
            identity: Some((key, digest)),
        } = policy
        {
            crate::session_artifacts::identify_creation(session, &receipt.path, key, digest)?;
        }
    }
    install_output(
        &output,
        destination,
        matches!(policy, OutputPolicy::Replace),
    )?;
    if let Some(session) = session_id {
        if let Some(model) = editable_source {
            if let Err(error) = crate::document_workspace::register_generated(
                session,
                destination,
                &request.title,
                model,
                &receipt.sha256,
                receipt.byte_size,
            ) {
                // Publication has committed. Returning an export error here
                // would invite a duplicate or an overwrite on retry.
                tracing::warn!(%error, "Word export published without an editable source");
                receipt.editable_source_warning = Some(EDITABLE_SOURCE_WARNING.into());
            }
        }
        if let Err(error) =
            crate::session_artifacts::record(session, receipt.clone(), &request.title)
        {
            tracing::warn!(%error, "export receipt staged; history will verify published output");
        }
    }
    Ok(receipt)
}

#[tauri::command]
pub async fn document_export(
    app: AppHandle,
    access: tauri::State<'_, crate::shell_fs::FilesystemAccess>,
    state: tauri::State<'_, crate::harness::state::HarnessState>,
    session_id: Option<String>,
    request: DocumentExportRequest,
) -> Result<Option<DocumentExportReceipt>, String> {
    if let Some(session) = &session_id {
        if request.format == "md" {
            // A saved plan can be exported from history even when its original
            // workspace is offline. The native dialog still owns the destination.
            crate::harness::commands::trusted_session_history_cwd(&state, session, None)?;
            crate::org::project_session_scope(&app, session).await?;
        } else {
            state.session_workspace(session)?;
        }
    }
    let result = export_for_session(&app, request, session_id.as_deref()).await?;
    if let Some(receipt) = &result {
        access
            .authorize_file(Path::new(&receipt.path))
            .map_err(|error| {
                format!(
                    "文件已保存到 {}，成果回执已保留；打开前需要重新授权：{error}",
                    receipt.path
                )
            })?;
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};

    #[test]
    fn plain_text_output_preserves_bytes_and_rejects_invalid_json() {
        let root = tempfile::tempdir().unwrap();
        for (format, content) in [
            ("md", "# Agent 介绍\n\n工具和权限。\n"),
            ("txt", "Agent 介绍\r\n逐行保留文本\r\n"),
            ("csv", "name,note\r\nAgent,\"tool, state\"\r\n"),
            ("json", "{\"name\":\"Agent\",\"enabled\":true}\n"),
        ] {
            let output = root.path().join(format!("agent.{format}"));
            std::fs::write(&output, content).unwrap();
            assert_eq!(
                validate_output(&output, format).unwrap(),
                (
                    content.len() as u64,
                    hex::encode(Sha256::digest(content.as_bytes())),
                )
            );
        }
        let invalid = root.path().join("invalid.json");
        std::fs::write(&invalid, "{\"name\":}").unwrap();
        assert!(validate_output(&invalid, "json").is_err());
    }

    #[test]
    fn markdown_dialog_validates_utf8_and_records_the_exact_bytes() {
        let markdown =
            "# 中文报告\n\n| 项目 | 编号 |\n| --- | --- |\n| 库存 | 001 |\n\n```text\n甲 < 乙\n```";
        let request = DocumentExportRequest {
            title: "中文报告".into(),
            markdown: markdown.into(),
            format: "md".into(),
            workbook: None,
            slides: None,
            slide_images: None,
            document: None,
            word_layout: None,
            pdf_pages: None,
        };
        assert!(validate_export_request(&request, OutputPolicy::Replace).is_ok());
        assert!(validate_request(&request).is_ok());

        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("报告.md");
        std::fs::write(&path, markdown.as_bytes()).unwrap();
        let (size, hash) = validate_output(&path, "md").unwrap();
        assert_eq!(size, markdown.len() as u64);
        assert_eq!(hash, hex::encode(Sha256::digest(markdown.as_bytes())));
        std::fs::write(&path, [0xff]).unwrap();
        assert!(validate_output(&path, "md").is_err());
    }

    #[tokio::test]
    async fn worker_exchange_drains_stderr_and_limits_blocked_input() {
        use std::io::Write as _;

        const FIXTURE: &str = "ECHO_TEST_OFFICE_WORKER_EXCHANGE";
        const PAYLOAD_LEN: usize = 2 * 1024 * 1024;
        if let Ok(mode) = std::env::var(FIXTURE) {
            if mode == "stall" {
                std::thread::sleep(std::time::Duration::from_secs(30));
                return;
            }
            assert_eq!(mode, "stderr-first");
            // Write beyond a pipe's capacity before accepting stdin.
            std::io::stderr()
                .write_all(&vec![b'.'; PAYLOAD_LEN])
                .unwrap();
            let mut received = Vec::new();
            std::io::stdin().read_to_end(&mut received).unwrap();
            assert_eq!(received, vec![b'x'; PAYLOAD_LEN]);
            return;
        }

        let launch = |mode| {
            tokio::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "document_export::tests::worker_exchange_drains_stderr_and_limits_blocked_input",
                    "--nocapture",
                ])
                .env(FIXTURE, mode)
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(Stdio::piped())
                .kill_on_drop(true)
                .spawn()
                .unwrap()
        };
        let payload = vec![b'x'; PAYLOAD_LEN];
        let timeout = std::time::Duration::from_millis(100);
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            exchange_worker_request(launch("stall"), &payload, timeout),
        )
        .await
        .expect("the worker deadline must include blocked input");
        assert_eq!(result.unwrap_err(), "生成文档超时");

        exchange_worker_request(
            launch("stderr-first"),
            &payload,
            std::time::Duration::from_secs(20),
        )
        .await
        .unwrap();
    }

    #[test]
    fn export_replacement_preserves_a_directory_at_the_destination() {
        let folder = tempfile::tempdir().unwrap();
        let generated = folder.path().join("generated.docx");
        let destination = folder.path().join("report.docx");
        std::fs::write(&generated, b"new document").unwrap();
        std::fs::create_dir(&destination).unwrap();
        std::fs::write(destination.join("notes.txt"), b"keep existing contents").unwrap();

        assert!(install_output(&generated, &destination, true).is_err());
        assert_eq!(
            std::fs::read(destination.join("notes.txt")).unwrap(),
            b"keep existing contents"
        );
        assert_eq!(std::fs::read_dir(folder.path()).unwrap().count(), 2);
    }

    #[test]
    fn export_replacement_publishes_the_complete_output_and_cleans_staging() {
        let folder = tempfile::tempdir().unwrap();
        let generated = folder.path().join("generated.docx");
        let destination = folder.path().join("report.docx");
        std::fs::write(&generated, b"new document").unwrap();
        std::fs::write(&destination, b"old document").unwrap();

        install_output(&generated, &destination, true).unwrap();
        assert_eq!(std::fs::read(&destination).unwrap(), b"new document");
        assert_eq!(std::fs::read_dir(folder.path()).unwrap().count(), 2);
    }

    #[test]
    fn recovered_export_requires_a_different_path_and_preserves_existing_files() {
        let dir = tempfile::tempdir().unwrap();
        let original = dir.path().join("Report.docx");
        let destination = dir.path().join("Report-恢复稿.docx");
        assert!(validate_recovery_destination(&original, &original).is_err());
        validate_recovery_destination(&original, &destination).unwrap();

        let generated = dir.path().join("generated.docx");
        std::fs::write(&generated, b"recovered draft").unwrap();
        std::fs::write(&destination, b"existing file").unwrap();
        assert!(install_output(&generated, &destination, false).is_err());
        assert_eq!(std::fs::read(&destination).unwrap(), b"existing file");
        assert!(!original.exists());
    }

    #[test]
    fn recovered_export_checks_equivalent_names_using_the_selected_volume() {
        let dir = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir_in(dir.path()).unwrap();
        for (original_name, alternate_name) in [
            ("Report.docx", "report.docx"),
            ("Café.docx", "Cafe\u{0301}.docx"),
            ("Straße.docx", "STRASSE.docx"),
        ] {
            let original = dir.path().join(original_name);
            let alternate = dir.path().join(alternate_name);
            std::fs::write(&alternate, b"volume probe").unwrap();
            let volume_aliases = original.exists();
            std::fs::remove_file(&alternate).unwrap();
            assert_eq!(
                validate_recovery_destination(&original, &alternate).is_err(),
                volume_aliases
            );
            validate_recovery_destination(&original, &other.path().join(alternate_name)).unwrap();
            assert!(!original.exists());
            assert!(!alternate.exists());
        }
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn generated_filenames_fit_multibyte_filesystem_limits() {
        for title in ["季度经营分析".repeat(30), "😀".repeat(160), "a".repeat(160)] {
            let title = safe_file_title(&title);
            assert!(!title.is_empty());
            assert!(format!("{title}-{}.pptx", uuid::Uuid::now_v7().simple()).len() <= 255);
        }
    }

    #[test]
    fn creation_never_overwrites_an_existing_output_and_cleans_staging_files() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("new.pdf");
        let destination = dir.path().join("report.pdf");
        std::fs::write(&source, b"new document").unwrap();
        std::fs::write(&destination, b"original document").unwrap();
        assert!(install_output(&source, &destination, false).is_err());
        assert_eq!(std::fs::read(&destination).unwrap(), b"original document");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);
        std::fs::remove_file(&destination).unwrap();
        install_output(&source, &destination, false).unwrap();
        assert_eq!(std::fs::read(&destination).unwrap(), b"new document");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);
    }

    #[test]
    fn pdf_receipt_hash_covers_the_header_and_entire_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("中文成果.pdf");
        let bytes = b"%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n";
        std::fs::write(&path, bytes).unwrap();
        let (size, digest) = validate_output(&path, "pdf").unwrap();
        assert_eq!(size, bytes.len() as u64);
        assert_eq!(digest, format!("{:x}", Sha256::digest(bytes)));
    }

    #[test]
    fn pdf_receipt_hash_covers_streamed_utf8_content_across_buffer_boundaries() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("多缓冲区.pdf");
        for length in [65_531, 65_536, 131_073] {
            let mut bytes = b"%PDF-1.7\n".to_vec();
            bytes.extend(std::iter::repeat_n(b'x', length));
            bytes.extend_from_slice("中文内容\n%%EOF\n".as_bytes());
            std::fs::write(&path, &bytes).unwrap();
            let (size, digest) = validate_output(&path, "pdf").unwrap();
            assert_eq!(size, bytes.len() as u64);
            assert_eq!(digest, format!("{:x}", Sha256::digest(&bytes)));
        }
    }

    #[test]
    fn pdf_receipt_still_rejects_empty_truncated_and_invalid_headers() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("错误文件.pdf");
        for bytes in [b"".as_slice(), b"%PDF".as_slice(), b"wrong PDF".as_slice()] {
            std::fs::write(&path, bytes).unwrap();
            assert!(validate_output(&path, "pdf").is_err());
        }
    }

    #[test]
    fn accepts_a_generated_editable_source_above_the_markdown_request_limit() {
        let directory = tempfile::tempdir().unwrap();
        let output = directory.path().join("output.docx");
        let document = serde_json::json!({
            "type": "doc",
            "content": [{"type": "paragraph", "content": [{"type": "text", "text": "界".repeat(900_000)}]}],
        });
        let bytes = serde_json::to_vec(&document).unwrap();
        assert!(bytes.len() > MAX_MARKDOWN_BYTES);
        std::fs::write(output.with_extension("docx.document.json"), bytes).unwrap();
        assert_eq!(read_generated_source(&output).unwrap(), document);
        validate_request(&DocumentExportRequest {
            title: "长文档".into(),
            markdown: String::new(),
            format: "docx".into(),
            workbook: None,
            slides: None,
            slide_images: None,
            document: Some(document),
            word_layout: None,
            pdf_pages: None,
        })
        .unwrap();
    }

    #[test]
    fn verified_word_can_be_delivered_when_the_editable_source_is_unusable() {
        use std::io::Write;

        let directory = tempfile::tempdir().unwrap();
        let output = directory.path().join("output.docx");
        let mut archive = zip::ZipWriter::new(std::fs::File::create(&output).unwrap());
        archive
            .start_file(
                "word/document.xml",
                zip::write::SimpleFileOptions::default(),
            )
            .unwrap();
        archive.write_all(b"<w:document/>").unwrap();
        archive.finish().unwrap();

        let sidecar = output.with_extension("docx.document.json");
        for (index, source) in [
            None,
            Some(b"{nonsense}".to_vec()),
            Some(serde_json::to_vec(&serde_json::json!({"type": "unsupported"})).unwrap()),
            Some(vec![b'x'; MAX_EDITABLE_DOCUMENT_BYTES + 1]),
        ]
        .into_iter()
        .enumerate()
        {
            if let Some(bytes) = source {
                std::fs::write(&sidecar, bytes).unwrap();
            }
            let destination = directory.path().join(format!("export-{index}.docx"));
            let (receipt, document) =
                prepare_generated_export(&output, &destination, "docx".into(), true).unwrap();
            assert!(document.is_none());
            assert_eq!(
                receipt.editable_source_warning.as_deref(),
                Some(EDITABLE_SOURCE_WARNING)
            );
            install_output(&output, &destination, false).unwrap();
            assert_eq!(
                validate_output(&destination, "docx").unwrap(),
                (receipt.byte_size, receipt.sha256)
            );
        }
    }
}
