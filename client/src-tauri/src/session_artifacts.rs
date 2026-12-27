//! Native verified export receipts are part of a session's durable history.
//! Recording a receipt never authorizes paths supplied by the renderer.
use crate::document_export::DocumentExportReceipt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::{AppHandle, State};

const MAX_BYTES: u64 = 2 * 1024 * 1024;
// Deletion and receipt publication share one lock. Session ids are fresh
// UUIDs. A deleted id cannot be revived by an already-running exporter.
static WRITES: std::sync::LazyLock<Mutex<std::collections::HashSet<(PathBuf, String)>>> =
    std::sync::LazyLock::new(Default::default);

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionExport {
    pub receipt: DocumentExportReceipt,
    pub title: String,
    pub created_at: u64,
    #[serde(default)]
    pub pending: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_digest: Option<String>,
}

fn store_path(home: &Path, session: &str) -> Result<PathBuf, String> {
    if session.is_empty() || session.len() > 256 || session.chars().any(char::is_control) {
        return Err("成果记录的会话标识无效".into());
    }
    let root = home.join("session-artifacts");
    std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    if std::fs::symlink_metadata(&root)
        .map_err(|e| e.to_string())?
        .file_type()
        .is_symlink()
    {
        return Err("成果目录不能是符号链接".into());
    }
    crate::paths::harden_private_dir(&root)?;
    Ok(root.join(format!(
        "{}.json",
        hex::encode(Sha256::digest(session.as_bytes()))
    )))
}

fn read_at(home: &Path, session: &str) -> Result<Vec<SessionExport>, String> {
    let path = store_path(home, session)?;
    if !path.exists() {
        return Ok(Vec::new());
    }
    let bytes = crate::shell_fs::read_regular_file_bounded(&path, MAX_BYTES)?;
    serde_json::from_slice(&bytes).map_err(|e| format!("成果记录损坏，原文件已保留：{e}"))
}

fn receipt_path(path: &str) -> &Path {
    dunce::simplified(Path::new(path))
}

fn record_at(
    home: &Path,
    session: &str,
    receipt: DocumentExportReceipt,
    title: &str,
    pending: bool,
) -> Result<(), String> {
    record_revision_at(home, session, receipt, title, pending, None)
}

fn record_revision_at(
    home: &Path,
    session: &str,
    receipt: DocumentExportReceipt,
    title: &str,
    pending: bool,
    previous_sha256: Option<&str>,
) -> Result<(), String> {
    let deleted = WRITES.lock().map_err(|_| "成果存储锁已损坏")?;
    if deleted.contains(&(home.to_owned(), session.to_owned())) {
        return Ok(());
    }
    let mut entries = read_at(home, session)?;
    if pending {
        for entry in &mut entries {
            if entry.pending && receipt_path(&entry.receipt.path) == receipt_path(&receipt.path) {
                recover_staged_entry(home, session, entry);
            }
        }
    }
    // Staging must preserve the prior published receipt until installation
    // succeeds. Promotion removes only older versions of the same output.
    let identity = entries
        .iter()
        .find(|e| {
            receipt_path(&e.receipt.path) == receipt_path(&receipt.path)
                && e.receipt.sha256 == previous_sha256.unwrap_or(&receipt.sha256)
        })
        .map(|e| (e.request_key.clone(), e.request_digest.clone()))
        .unwrap_or_default();
    entries.retain(|entry| {
        receipt_path(&entry.receipt.path) != receipt_path(&receipt.path)
            || (pending
                && !entry.pending
                && previous_sha256.is_none_or(|previous| entry.receipt.sha256 == previous))
    });
    entries.push(SessionExport {
        receipt,
        pending,
        title: title.chars().take(200).collect(),
        created_at: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|e| e.to_string())?
            .as_millis() as u64,
        request_key: identity.0,
        request_digest: identity.1,
    });
    let bytes = serde_json::to_vec(&entries).map_err(|e| e.to_string())?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err("会话成果记录超过2MB，原记录已保留".into());
    }
    crate::paths::write_private_file(&store_path(home, session)?, &bytes)
}

pub(crate) fn creation_receipt(
    session: &str,
    key: &str,
    digest: &str,
) -> Result<Option<DocumentExportReceipt>, String> {
    creation_receipt_at(&crate::paths::echo_agent_home_dir(), session, key, digest)
}

fn creation_receipt_at(
    home: &Path,
    session: &str,
    key: &str,
    digest: &str,
) -> Result<Option<DocumentExportReceipt>, String> {
    let _guard = WRITES.lock().map_err(|_| "成果存储锁已损坏")?;
    let entries = read_at(home, session)?;
    let Some(mut entry) = entries
        .into_iter()
        .rev()
        .find(|e| e.request_key.as_deref() == Some(key))
    else {
        return Ok(None);
    };
    if entry.request_digest.as_deref() != Some(digest) {
        return Err("该请求或文件名已经用于其他内容，请使用新的请求标识和文件名".into());
    }
    let verified = if entry.pending {
        recover_staged_entry(home, session, &mut entry)
    } else {
        staged_receipt_matches(&entry.receipt)
    };
    if !verified {
        if entry.pending && !Path::new(&entry.receipt.path).exists() {
            return Ok(None);
        }
        return Err("此前生成的文件已移动、删除或被修改，请指定新的文件名后重新生成".into());
    }
    Ok(Some(entry.receipt))
}

pub(crate) fn identify_creation(
    session: &str,
    path: &str,
    key: &str,
    digest: &str,
) -> Result<(), String> {
    identify_creation_at(
        &crate::paths::echo_agent_home_dir(),
        session,
        path,
        key,
        digest,
    )
}

fn identify_creation_at(
    home: &Path,
    session: &str,
    path: &str,
    key: &str,
    digest: &str,
) -> Result<(), String> {
    let deleted = WRITES.lock().map_err(|_| "成果存储锁已损坏")?;
    if deleted.contains(&(home.to_owned(), session.to_owned())) {
        return Ok(());
    }
    let mut entries = read_at(home, session)?;
    let entry = entries
        .iter_mut()
        .rev()
        .find(|e| receipt_path(&e.receipt.path) == receipt_path(path))
        .ok_or("成果回执不存在")?;
    entry.request_key = Some(key.into());
    entry.request_digest = Some(digest.into());
    let bytes = serde_json::to_vec(&entries).map_err(|e| e.to_string())?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err("成果记录超过 2MB".into());
    }
    crate::paths::write_private_file(&store_path(home, session)?, &bytes)
}

/// Only the native exporter calls this with its validated output receipt.
pub(crate) fn record(
    session: &str,
    receipt: DocumentExportReceipt,
    title: &str,
) -> Result<(), String> {
    record_at(
        &crate::paths::echo_agent_home_dir(),
        session,
        receipt,
        title,
        false,
    )
}

pub(crate) fn stage(
    session: &str,
    receipt: DocumentExportReceipt,
    title: &str,
) -> Result<(), String> {
    record_at(
        &crate::paths::echo_agent_home_dir(),
        session,
        receipt,
        title,
        true,
    )
}

pub(crate) fn stage_preview_edit(
    session: &str,
    path: &Path,
    expected_sha256: &str,
    format: &str,
    content: &[u8],
) -> Result<Option<DocumentExportReceipt>, String> {
    let home = crate::paths::echo_agent_home_dir();
    let entries = read_at(&home, session)?;
    let canonical = dunce::simplified(path);
    let Some(entry) = entries.iter().rev().find(|entry| {
        receipt_path(&entry.receipt.path) == canonical && entry.receipt.sha256 == expected_sha256
    }) else {
        return Ok(None);
    };
    let receipt = DocumentExportReceipt {
        path: canonical.to_string_lossy().into_owned(),
        format: format.into(),
        byte_size: content.len() as u64,
        sha256: hex::encode(Sha256::digest(content)),
        editable_source_warning: None,
    };
    record_revision_at(
        &home,
        session,
        receipt.clone(),
        &entry.title,
        true,
        Some(expected_sha256),
    )?;
    Ok(Some(receipt))
}

fn staged_receipt_matches(receipt: &DocumentExportReceipt) -> bool {
    // Receipt paths were canonicalized before publication. A replaced
    // ancestor/final symlink must not redirect recovery reads.
    if dunce::canonicalize(&receipt.path).ok().as_deref() != Some(receipt_path(&receipt.path)) {
        return false;
    }
    matches!(crate::document_export::validate_output(Path::new(&receipt.path), &receipt.format),
        Ok((size, hash)) if size == receipt.byte_size && hash == receipt.sha256)
}

fn recover_staged_entry(home: &Path, session: &str, entry: &mut SessionExport) -> bool {
    if !staged_receipt_matches(&entry.receipt) {
        return false;
    }
    if entry.receipt.format == "docx" {
        let path = Path::new(&entry.receipt.path);
        let draft = match crate::document_workspace::read_record_at(home, session, path) {
            Ok(draft) => draft,
            Err(error) => {
                tracing::warn!(%error, "cannot verify editable source of staged Word receipt");
                None
            }
        };
        if let Some(draft) = draft {
            match crate::document_store::verify_pending_revision_receipt(
                home,
                &draft,
                path,
                &entry.receipt.sha256,
                entry.receipt.byte_size,
            ) {
                Ok(true) => {}
                Ok(false) => return false,
                Err(error) => {
                    tracing::warn!(%error, "staged Word receipt still awaits verified publication");
                    return false;
                }
            }
            if draft.file_sha256 == entry.receipt.sha256 {
                entry.receipt.editable_source_warning = None;
            }
        }
    }
    entry.pending = false;
    true
}

/// Promote only the same staged receipt while its caller holds the document
/// lock. If deletion or newer publication replaced it, preserve the ledger.
pub(super) fn promote_reconciled_word_export(
    home: &Path,
    session: &str,
    receipt: &DocumentExportReceipt,
) -> Result<(), String> {
    let deleted = WRITES.lock().map_err(|_| "成果存储锁已损坏")?;
    if deleted.contains(&(home.to_owned(), session.to_owned())) {
        return Ok(());
    }
    let mut entries = read_at(home, session)?;
    let target = receipt_path(&receipt.path);
    let Some(index) = entries
        .iter()
        .rposition(|entry| receipt_path(&entry.receipt.path) == target)
    else {
        return Ok(());
    };
    let entry = &entries[index];
    if !entry.pending
        || entry.receipt.sha256 != receipt.sha256
        || entry.receipt.byte_size != receipt.byte_size
        || entry.receipt.format != "docx"
    {
        return Ok(());
    }
    let mut entry = entries.remove(index);
    entry.pending = false;
    entry.receipt.editable_source_warning = None;
    entries.retain(|previous| receipt_path(&previous.receipt.path) != target);
    entries.push(entry);
    let bytes = serde_json::to_vec(&entries).map_err(|error| error.to_string())?;
    crate::paths::write_private_file(&store_path(home, session)?, &bytes)
}
fn published_entries(
    home: &Path,
    session: &str,
    entries: Vec<SessionExport>,
) -> Vec<SessionExport> {
    let mut published = std::collections::BTreeMap::new();
    for mut entry in entries {
        if entry.pending && !recover_staged_entry(home, session, &mut entry) {
            continue;
        }
        published.insert(receipt_path(&entry.receipt.path).to_path_buf(), entry);
    }
    published.into_values().collect()
}

#[tauri::command]
pub async fn session_output_changes(
    state: State<'_, crate::harness::state::HarnessState>,
    session_id: String,
) -> Result<Vec<echo_agent_tools::desktop_outputs::DisplayOutput>, String> {
    let cwd = crate::harness::commands::trusted_session_history_cwd(&state, &session_id, None)?;
    if session_id.contains(['/', '\\', ':']) || matches!(session_id.as_str(), "." | "..") {
        return Err("无效的会话目录".into());
    }
    let folder = echo_agent_tools::util::echo_agent_home::sessions_cwd_dir(&cwd.to_string_lossy())
        .join(session_id);
    tokio::task::spawn_blocking(move || {
        echo_agent_tools::desktop_outputs::list_for_display(&folder, &cwd)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn session_exports_list(
    state: State<'_, crate::harness::state::HarnessState>,
    session_id: String,
) -> Result<Vec<SessionExport>, String> {
    crate::harness::commands::trusted_session_history_cwd(&state, &session_id, None)?;
    if crate::assistant::is_assistant_session(&session_id) {
        crate::assistant::migrate_session_files(&session_id)?;
    }
    let _guard = WRITES.lock().map_err(|_| "成果存储锁已损坏")?;
    let home = crate::paths::echo_agent_home_dir();
    Ok(published_entries(
        &home,
        &session_id,
        read_at(&home, &session_id)?,
    ))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogExport {
    pub session_id: String,
    pub session_title: String,
    pub cwd: String,
    #[serde(flatten)]
    pub export: SessionExport,
}

fn catalog_at(
    home: &Path,
    sessions: &[(String, String, String)],
) -> Result<Vec<CatalogExport>, String> {
    let _guard = WRITES.lock().map_err(|_| "成果存储锁已损坏")?;
    let mut result = Vec::new();
    for (session_id, title, cwd) in sessions {
        for export in published_entries(home, session_id, read_at(home, session_id)?) {
            result.push(CatalogExport {
                session_id: session_id.clone(),
                session_title: title.clone(),
                cwd: cwd.clone(),
                export,
            });
        }
    }
    Ok(result)
}

/// Read-only catalog; only an explicit open verifies and grants the exact file.
#[tauri::command]
pub async fn session_exports_catalog() -> Result<Vec<CatalogExport>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let sessions = crate::sessions::list_all_sessions(true)?
            .into_iter()
            .map(|session| (session.session_id, session.title, session.cwd))
            .collect::<Vec<_>>();
        catalog_at(&crate::paths::echo_agent_home_dir(), &sessions)
    })
    .await
    .map_err(|e| format!("读取成果目录失败：{e}"))?
}

/// Grant a single output only after an explicit click and verification against
/// the native export ledger. Renderer paths and cached catalog rows grant nothing.
#[tauri::command]
pub async fn session_export_authorize(
    app: AppHandle,
    access: State<'_, crate::shell_fs::FilesystemAccess>,
    session_id: String,
    path: String,
    sha256: String,
) -> Result<(), String> {
    let home = crate::paths::echo_agent_home_dir();
    let owner = session_id.clone();
    let lookup_path = path.clone();
    let lookup_sha = sha256.clone();
    let lookup_home = home.clone();
    let (receipt, recover, pending) = tauri::async_runtime::spawn_blocking(move || {
        let entry = receipt_for_open_at(&lookup_home, &owner, &lookup_path, &lookup_sha)?;
        if !entry.pending
            && entry.receipt.format == "docx"
            && matches!(std::fs::symlink_metadata(&entry.receipt.path),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound)
        {
            return Ok((entry.receipt, true, false));
        }
        if matches!(entry.receipt.format.as_str(), "xlsx" | "pptx")
            && !staged_receipt_matches(&entry.receipt)
        {
            // A still-open preview can have the receipt from before a native edit.
            // Only another verified version in the same session ledger can replace it.
            if let Some(current) =
                read_at(&lookup_home, &owner)?
                    .into_iter()
                    .rev()
                    .find(|candidate| {
                        receipt_path(&candidate.receipt.path) == receipt_path(&entry.receipt.path)
                            && candidate.receipt.format == entry.receipt.format
                            && staged_receipt_matches(&candidate.receipt)
                    })
            {
                return Ok((current.receipt, false, current.pending));
            }
        }
        verify_receipt(entry.receipt).map(|receipt| (receipt, false, entry.pending))
    })
    .await
    .map_err(|error| format!("无法读取导出回执：{error}"))??;
    // This is the first IPC on the normal artifact preview path. Resolve
    // interrupted Word publication before requiring the old file to exist.
    // The receipt lock was released; recovery may acquire the document lock.
    let receipt = if recover {
        crate::document_workspace::recover_word_original(
            &app,
            &session_id,
            Path::new(&receipt.path),
            Some(&receipt.sha256),
        )
        .await?;
        let owner = session_id.clone();
        tauri::async_runtime::spawn_blocking(move || {
            verified_receipt_at(&home, &owner, &path, &sha256)
        })
        .await
        .map_err(|error| format!("无法核验导出文件：{error}"))??
    } else {
        receipt
    };
    if pending && receipt.format == "docx" {
        let canonical = Path::new(&receipt.path)
            .canonicalize()
            .map_err(|error| format!("无法确认导出文件：{error}"))?;
        if dunce::simplified(&canonical) != receipt_path(&receipt.path) {
            return Err("导出文件所在位置已变化，原成果记录已保留".into());
        }
        crate::document_workspace::reconcile_pending_word_artifact(
            &app,
            &session_id,
            &canonical,
            &receipt,
        )
        .await?;
    }
    access.authorize_file(Path::new(&receipt.path))?;
    Ok(())
}

fn receipt_for_open_at(
    home: &Path,
    session: &str,
    path: &str,
    sha256: &str,
) -> Result<SessionExport, String> {
    if sha256.len() != 64 || !sha256.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("导出回执无效，请重新打开原会话".into());
    }
    let _guard = WRITES.lock().map_err(|_| "成果存储锁已损坏")?;
    read_at(home, session)?
        .into_iter()
        .rev()
        .find(|entry| {
            receipt_path(&entry.receipt.path) == receipt_path(path)
                && entry.receipt.sha256 == sha256
        })
        .ok_or_else(|| "未找到此会话的导出回执，请重新打开原会话".into())
}

fn verify_receipt(receipt: DocumentExportReceipt) -> Result<DocumentExportReceipt, String> {
    if !staged_receipt_matches(&receipt) {
        return Err("导出文件已移动、删除或内容已变化。原成果记录已保留；请重新导出，或通过文件选择器重新选择当前文件".into());
    }
    Ok(receipt)
}

fn verified_receipt_at(
    home: &Path,
    session: &str,
    path: &str,
    sha256: &str,
) -> Result<DocumentExportReceipt, String> {
    verify_receipt(receipt_for_open_at(home, session, path, sha256)?.receipt)
}

/// A historical path alone must never make a replacement file trusted.
pub(crate) fn matches_current_export(session: &str, path: &Path) -> Result<bool, String> {
    Ok(read_at(&crate::paths::echo_agent_home_dir(), session)?
        .iter()
        .any(|entry| {
            receipt_path(&entry.receipt.path) == dunce::simplified(path)
                && staged_receipt_matches(&entry.receipt)
        }))
}

pub(crate) fn has_export_path(session: &str, path: &Path) -> Result<bool, String> {
    Ok(read_at(&crate::paths::echo_agent_home_dir(), session)?
        .iter()
        .any(|entry| {
            receipt_path(&entry.receipt.path) == dunce::simplified(path)
                && (!entry.pending || staged_receipt_matches(&entry.receipt))
        }))
}

/// A committed receipt can identify a missing output, but never grants
/// filesystem access to it or a replacement at the same path.
pub(super) fn has_published_export_path_at(
    home: &Path,
    session: &str,
    path: &Path,
) -> Result<bool, String> {
    let _guard = WRITES.lock().map_err(|_| "成果存储锁已损坏")?;
    Ok(read_at(home, session)?.iter().any(|entry| {
        !entry.pending && receipt_path(&entry.receipt.path) == dunce::simplified(path)
    }))
}

pub(crate) fn forget_session(session: &str) -> Result<(), String> {
    forget_at(&crate::paths::echo_agent_home_dir(), session)
}

fn forget_at(home: &Path, session: &str) -> Result<(), String> {
    let ledger = {
        let mut deleted = WRITES.lock().map_err(|_| "成果存储锁已损坏")?;
        deleted.insert((home.to_owned(), session.to_owned()));
        store_path(home, session).and_then(|path| match std::fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.to_string()),
        })
    };
    let drafts = crate::document_store::forget_session(home, session);
    let errors = [ledger, drafts]
        .into_iter()
        .filter_map(Result::err)
        .collect::<Vec<_>>();
    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors.join("；"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn damaged_other_draft_does_not_block_receipt_deletion_or_allow_late_writes() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let drafts = home.join("document-workspaces");
        std::fs::create_dir(&drafts).unwrap();
        std::fs::write(drafts.join("bad.json"), b"{").unwrap();
        std::fs::write(drafts.join("own.json"), br#"{"sessionId":"s"}"#).unwrap();
        let receipt = DocumentExportReceipt {
            path: "export.docx".into(),
            format: "docx".into(),
            byte_size: 20,
            sha256: "a".repeat(64),
            editable_source_warning: None,
        };
        record_at(home, "s", receipt.clone(), "before", false).unwrap();
        assert!(forget_at(home, "s").is_err());
        assert!(!drafts.join("own.json").exists());
        assert_eq!(std::fs::read(drafts.join("bad.json")).unwrap(), b"{");
        for pending in [true, false] {
            record_at(home, "s", receipt.clone(), "late", pending).unwrap();
            assert!(read_at(home, "s").unwrap().is_empty());
        }
        let second = tempfile::tempdir().unwrap();
        record_at(second.path(), "s", receipt, "other", false).unwrap();
        assert_eq!(read_at(second.path(), "s").unwrap().len(), 1);
    }

    #[test]
    fn word_promotion_preserves_newer_stages_and_never_recreates_a_deleted_ledger() {
        let home = tempfile::tempdir().unwrap();
        let path = home.path().join("Word.docx").to_string_lossy().into_owned();
        let receipt = |hex: char| DocumentExportReceipt {
            path: path.clone(),
            format: "docx".into(),
            byte_size: 20,
            sha256: hex.to_string().repeat(64),
            editable_source_warning: None,
        };
        let original = receipt('a');
        let earlier = receipt('b');
        let newer = receipt('c');
        record_at(home.path(), "s", original.clone(), "draft", false).unwrap();
        record_at(home.path(), "s", earlier.clone(), "draft", true).unwrap();
        record_at(home.path(), "s", newer.clone(), "draft", true).unwrap();
        promote_reconciled_word_export(home.path(), "s", &earlier).unwrap();
        let entries = read_at(home.path(), "s").unwrap();
        assert_eq!(entries.len(), 2);
        assert!(!entries[0].pending);
        assert_eq!(entries[0].receipt.sha256, original.sha256);
        assert!(entries[1].pending);
        assert_eq!(entries[1].receipt.sha256, newer.sha256);

        promote_reconciled_word_export(home.path(), "s", &newer).unwrap();
        let entries = read_at(home.path(), "s").unwrap();
        assert_eq!(entries.len(), 1);
        assert!(!entries[0].pending);
        assert_eq!(entries[0].receipt.sha256, newer.sha256);
        std::fs::remove_file(store_path(home.path(), "s").unwrap()).unwrap();
        promote_reconciled_word_export(home.path(), "s", &newer).unwrap();
        assert!(read_at(home.path(), "s").unwrap().is_empty());
    }

    #[test]
    fn only_published_receipts_identify_missing_exports_for_the_same_session() {
        use crate::document_store::{self, EditableDocument};
        let home = tempfile::tempdir().unwrap();
        let root = home.path().canonicalize().unwrap();
        let path = root.join("external.docx");
        let missing_workspace = root.join("unmounted-workspace");
        let receipt = DocumentExportReceipt {
            path: dunce::simplified(&path).to_string_lossy().into_owned(),
            format: "docx".into(),
            byte_size: 100,
            sha256: "a".repeat(64),
            editable_source_warning: None,
        };
        let draft = EditableDocument {
            id: document_store::identity("owner", Path::new(&receipt.path)),
            session_id: "owner".into(),
            path: receipt.path.clone(),
            title: "外部成果".into(),
            revision: 2,
            exported_revision: 1,
            file_sha256: receipt.sha256.clone(),
            byte_size: receipt.byte_size,
            document: serde_json::json!({"type":"doc","content":[{"type":"paragraph"}]}),
            saved_at: 2,
            actor: "手动编辑".into(),
            history: vec![],
            pending_export: None,
            external_change: false,
        };
        document_store::write(home.path(), &draft).unwrap();
        record_at(home.path(), "owner", receipt.clone(), "外部成果", true).unwrap();
        assert!(!has_published_export_path_at(home.path(), "owner", &path).unwrap());
        assert!(crate::document_workspace::recovered_draft_at(
            home.path(),
            "owner",
            &missing_workspace,
            &path,
        )
        .is_err());
        record_at(home.path(), "owner", receipt, "外部成果", false).unwrap();
        assert!(has_published_export_path_at(home.path(), "owner", &path).unwrap());
        assert!(!has_published_export_path_at(home.path(), "other", &path).unwrap());
        let recovered = crate::document_workspace::recovered_draft_at(
            home.path(),
            "owner",
            &missing_workspace,
            &path,
        )
        .unwrap()
        .unwrap();
        assert_eq!((recovered.revision, recovered.exported_revision), (2, 1));
        assert!(crate::document_workspace::recovered_draft_at(
            home.path(),
            "other",
            &missing_workspace,
            &path,
        )
        .is_err());
        assert!(!missing_workspace.exists());
        assert!(!path.exists());
    }

    #[test]
    fn creation_retries_reuse_only_the_same_verified_output_after_restart() {
        let home = tempfile::tempdir().unwrap();
        let output = dunce::canonicalize(home.path())
            .unwrap()
            .join("created.pdf");
        let bytes = b"%PDF-1.7\nverified creation\n";
        let receipt = DocumentExportReceipt {
            path: output.to_string_lossy().into_owned(),
            format: "pdf".into(),
            byte_size: bytes.len() as u64,
            sha256: format!("{:x}", Sha256::digest(bytes)),
            editable_source_warning: None,
        };
        record_at(home.path(), "task", receipt.clone(), "成果", true).unwrap();
        identify_creation_at(home.path(), "task", &receipt.path, "request-1", "digest-1").unwrap();
        // A failed pre-publication attempt can be retried without inventing a
        // successful receipt. A matching published file survives a crash before
        // the pending index is promoted.
        assert!(
            creation_receipt_at(home.path(), "task", "request-1", "digest-1")
                .unwrap()
                .is_none()
        );
        std::fs::write(&output, bytes).unwrap();
        assert_eq!(
            creation_receipt_at(home.path(), "task", "request-1", "digest-1")
                .unwrap()
                .unwrap()
                .path,
            receipt.path
        );
        record_at(home.path(), "task", receipt.clone(), "成果", false).unwrap();
        assert!(
            creation_receipt_at(home.path(), "task", "request-1", "digest-1")
                .unwrap()
                .is_some()
        );
        assert!(creation_receipt_at(home.path(), "task", "request-1", "changed-digest").is_err());
        assert!(
            creation_receipt_at(home.path(), "other-task", "request-1", "digest-1")
                .unwrap()
                .is_none()
        );
        std::fs::write(&output, b"%PDF-1.7\nuser changes\n").unwrap();
        assert!(creation_receipt_at(home.path(), "task", "request-1", "digest-1").is_err());
        std::fs::remove_file(&output).unwrap();
        assert!(creation_receipt_at(home.path(), "task", "request-1", "digest-1").is_err());
    }

    #[test]
    fn restart_access_is_restored_only_for_the_clicked_unchanged_native_receipt() {
        let home = tempfile::tempdir().unwrap();
        let outputs = tempfile::tempdir().unwrap();
        let path = dunce::canonicalize(outputs.path())
            .unwrap()
            .join("report.pdf");
        let sibling = path.with_file_name("private.pdf");
        let bytes = b"%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n";
        std::fs::write(&path, bytes).unwrap();
        std::fs::write(&sibling, bytes).unwrap();
        let receipt = DocumentExportReceipt {
            path: path.to_string_lossy().into_owned(),
            format: "pdf".into(),
            byte_size: bytes.len() as u64,
            sha256: format!("{:x}", Sha256::digest(bytes)),
            editable_source_warning: None,
        };
        record_at(home.path(), "session", receipt.clone(), "报告", false).unwrap();
        let restarted_access = crate::shell_fs::FilesystemAccess::default();
        assert!(restarted_access.require_authorized_file(&path).is_err());
        assert!(verified_receipt_at(
            home.path(),
            "session",
            sibling.to_str().unwrap(),
            &receipt.sha256
        )
        .is_err());
        assert!(
            verified_receipt_at(home.path(), "other-session", &receipt.path, &receipt.sha256)
                .is_err()
        );
        assert!(
            verified_receipt_at(home.path(), "session", &receipt.path, &"0".repeat(64)).is_err()
        );
        let verified =
            verified_receipt_at(home.path(), "session", &receipt.path, &receipt.sha256).unwrap();
        restarted_access
            .authorize_file(Path::new(&verified.path))
            .unwrap();
        assert!(restarted_access.require_authorized_file(&path).is_ok());
        assert!(restarted_access.require_authorized_file(&sibling).is_err());
        std::fs::write(&path, b"%PDF-1.7\nchanged").unwrap();
        assert!(
            verified_receipt_at(home.path(), "session", &receipt.path, &receipt.sha256)
                .unwrap_err()
                .contains("内容已变化")
        );
        std::fs::remove_file(&path).unwrap();
        assert!(
            verified_receipt_at(home.path(), "session", &receipt.path, &receipt.sha256).is_err()
        );
        assert_eq!(read_at(home.path(), "session").unwrap().len(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn receipt_access_refuses_symlink_replacements() {
        let home = tempfile::tempdir().unwrap();
        let path = dunce::canonicalize(home.path()).unwrap().join("report.pdf");
        let bytes = b"%PDF-1.7\nsynthetic output\n";
        let target = path.with_file_name("target.pdf");
        std::fs::write(&target, bytes).unwrap();
        let receipt = DocumentExportReceipt {
            path: path.to_string_lossy().into_owned(),
            format: "pdf".into(),
            byte_size: bytes.len() as u64,
            sha256: format!("{:x}", Sha256::digest(bytes)),
            editable_source_warning: None,
        };
        record_at(home.path(), "s", receipt.clone(), "报告", false).unwrap();
        std::os::unix::fs::symlink(&target, &path).unwrap();
        assert!(verified_receipt_at(home.path(), "s", &receipt.path, &receipt.sha256).is_err());
    }

    #[test]
    fn staged_receipt_recovers_published_file_after_failed_promotion() {
        let home = tempfile::tempdir().unwrap();
        let path = dunce::canonicalize(home.path())
            .unwrap()
            .join("recover.pdf");
        let bytes = b"%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n";
        let receipt = DocumentExportReceipt {
            path: path.to_string_lossy().into_owned(),
            format: "pdf".into(),
            byte_size: bytes.len() as u64,
            sha256: format!("{:x}", Sha256::digest(bytes)),
            editable_source_warning: None,
        };
        record_at(home.path(), "session", receipt.clone(), "恢复成果", true).unwrap();
        let published = || {
            published_entries(
                home.path(),
                "session",
                read_at(home.path(), "session").unwrap(),
            )
        };
        assert!(published().is_empty());
        std::fs::write(&path, bytes).unwrap();
        let recovered = published();
        assert_eq!(recovered.len(), 1);
        assert!(!recovered[0].pending);
        std::fs::write(&path, b"%PDF-1.7\nmodified").unwrap();
        assert!(published().is_empty());
        std::fs::write(&path, bytes).unwrap();
        let mut next = receipt.clone();
        next.sha256 = "b".repeat(64);
        record_at(home.path(), "session", next, "下一次导出尚未发布", true).unwrap();
        let retained = published();
        assert_eq!(
            retained.len(),
            1,
            "a new staging operation must retain a previously recovered published output"
        );
        assert_eq!(retained[0].receipt.sha256, receipt.sha256);
    }

    #[test]
    fn recovered_word_receipt_reports_draft_availability_for_exact_output() {
        use crate::document_store::{self, EditableDocument};

        let home = tempfile::tempdir().unwrap();
        let path = dunce::canonicalize(home.path())
            .unwrap()
            .join("recover.docx");
        let mut archive = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
        archive
            .start_file(
                "word/document.xml",
                zip::write::SimpleFileOptions::default(),
            )
            .unwrap();
        archive.finish().unwrap();
        let (byte_size, sha256) = crate::document_export::validate_output(&path, "docx").unwrap();
        let session = "owner";
        let receipt = DocumentExportReceipt {
            path: path.to_string_lossy().into_owned(),
            format: "docx".into(),
            byte_size,
            sha256,
            editable_source_warning: Some("应用内编辑稿未能保存".into()),
        };
        record_at(home.path(), session, receipt.clone(), "恢复成果", true).unwrap();
        identify_creation_at(home.path(), session, &receipt.path, "creation", "digest").unwrap();
        let retry = || {
            creation_receipt_at(home.path(), session, "creation", "digest")
                .unwrap()
                .unwrap()
        };
        assert_eq!(
            retry().editable_source_warning,
            receipt.editable_source_warning
        );

        let mut draft = EditableDocument {
            id: document_store::identity(session, &path),
            session_id: session.into(),
            path: receipt.path.clone(),
            title: "恢复成果".into(),
            revision: 1,
            exported_revision: 1,
            file_sha256: "a".repeat(64),
            byte_size,
            document: serde_json::json!({"type": "doc", "content": [{"type": "paragraph"}]}),
            saved_at: 1,
            actor: "生成文档".into(),
            history: Vec::new(),
            pending_export: None,
            external_change: false,
        };
        document_store::write(home.path(), &draft).unwrap();
        assert!(retry().editable_source_warning.is_some());
        draft.file_sha256 = receipt.sha256.clone();
        document_store::write(home.path(), &draft).unwrap();
        assert!(retry().editable_source_warning.is_none());
    }

    #[test]
    fn verified_exports_roundtrip_and_replace_only_the_same_output() {
        let home = tempfile::tempdir().unwrap();
        for (path, hash) in [
            ("/synthetic/a.docx", "a"),
            ("/synthetic/b.pdf", "b"),
            ("/synthetic/a.docx", "c"),
        ] {
            record_at(
                home.path(),
                "session",
                DocumentExportReceipt {
                    path: path.into(),
                    format: "docx".into(),
                    byte_size: 42,
                    sha256: hash.repeat(64),
                    editable_source_warning: None,
                },
                "成果",
                false,
            )
            .unwrap();
        }
        let records = read_at(home.path(), "session").unwrap();
        assert_eq!(records.len(), 2);
        assert_eq!(records[1].receipt.sha256, "c".repeat(64));
        assert!(read_at(home.path(), "another-session").unwrap().is_empty());
        std::fs::write(store_path(home.path(), "session").unwrap(), b"broken").unwrap();
        assert!(record_at(
            home.path(),
            "session",
            records[0].receipt.clone(),
            "new",
            false
        )
        .is_err());
        assert_eq!(
            std::fs::read(store_path(home.path(), "session").unwrap()).unwrap(),
            b"broken"
        );
    }
    #[test]
    fn catalog_reads_archived_session_receipts_without_live_session_or_ui_cache() {
        let home = tempfile::tempdir().unwrap();
        record_at(
            home.path(),
            "archived",
            DocumentExportReceipt {
                path: "/output.docx".into(),
                format: "docx".into(),
                byte_size: 42,
                sha256: "a".repeat(64),
                editable_source_warning: None,
            },
            "export",
            false,
        )
        .unwrap();
        let catalog = catalog_at(
            home.path(),
            &[("archived".into(), "old task".into(), "/old".into())],
        )
        .unwrap();
        assert_eq!(catalog.len(), 1);
        assert_eq!(catalog[0].session_id, "archived");
        assert_eq!(catalog[0].export.receipt.path, "/output.docx");
    }
}
