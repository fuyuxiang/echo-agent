//! Signed desktop application updates served from the EchoAgent intranet.
//!
//! The official Tauri updater performs platform installation and mandatory
//! minisign verification. EchoAgent wraps its Rust API instead of exposing the
//! default JavaScript plugin commands so every request uses the organization
//! CA bundled with the application.

use std::fs::File;
use std::io::{Read, Seek, Write};
use std::time::Duration;

use serde::Serialize;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, State};
use tauri_plugin_updater::{Update, Updater, UpdaterExt};
use tokio::sync::Mutex;

const UPDATE_CA_PEM: &[u8] = include_bytes!("../certs/echo-agent-server-ca.pem");
const UPDATE_TIMEOUT: Duration = Duration::from_secs(12);
const DOWNLOAD_LIMIT: u64 = 2 * 1024 * 1024 * 1024;
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(30 * 60);
const DOWNLOAD_IDLE: Duration = Duration::from_secs(45);
const UPDATE_PROGRESS_EVENT: &str = "app-update-progress";

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppUpdateCheck {
    current_version: String,
    checked_at: String,
    update: Option<AppUpdateInfo>,
    downloaded: Option<u64>,
}

struct DownloadTicket {
    id: String,
    stop: Option<tokio::sync::oneshot::Sender<()>>,
}

#[derive(Default)]
pub struct AppUpdateState(
    Mutex<Option<PreparedUpdate>>,
    std::sync::Mutex<Option<DownloadTicket>>,
);

impl AppUpdateState {
    // Allocate the identity before the renderer exposes cancellation. A late
    // cancellation can only consume its own ticket, even before subscription.
    fn reserve(&self) -> Result<String, String> {
        let _guard = self.0.try_lock().map_err(|_| "更新操作正在进行，请稍候")?;
        let id = uuid::Uuid::new_v4().to_string();
        *self.1.lock().map_err(|_| "更新状态不可用")? = Some(DownloadTicket {
            id: id.clone(),
            stop: None,
        });
        Ok(id)
    }

    fn subscribe(&self, id: &str) -> Option<tokio::sync::oneshot::Receiver<()>> {
        let mut slot = self.1.lock().ok()?;
        let current = slot
            .as_mut()
            .filter(|ticket| ticket.id == id && ticket.stop.is_none())?;
        let (tx, rx) = tokio::sync::oneshot::channel();
        current.stop = Some(tx);
        Some(rx)
    }

    // Cancellation and successful publication race for the same ticket.
    // Dropping the sender wakes the active download, including during check.
    fn finish(&self, id: &str) -> bool {
        self.1
            .lock()
            .is_ok_and(|mut slot| slot.take_if(|ticket| ticket.id == id).is_some())
    }
}

#[tauri::command]
pub fn app_update_reserve_download(state: State<'_, AppUpdateState>) -> Result<String, String> {
    state.reserve()
}

#[tauri::command]
pub fn app_update_cancel_download(state: State<'_, AppUpdateState>, download_id: String) -> bool {
    state.finish(&download_id)
}

struct PreparedUpdate {
    version: String,
    signature: String,
    file: File,
    size: u64,
    digest: [u8; 32],
}

impl PreparedUpdate {
    #[cfg(test)]
    fn new(version: String, signature: String, bytes: &[u8]) -> std::io::Result<Self> {
        let mut file = tempfile::tempfile()?;
        file.write_all(bytes)?;
        Ok(Self {
            version,
            signature,
            file,
            size: bytes.len() as u64,
            digest: Sha256::digest(bytes).into(),
        })
    }

    fn matches(&self, update: &Update) -> bool {
        self.version == update.version && self.signature == update.signature
    }

    fn payload(&self) -> std::io::Result<impl FnOnce() -> std::io::Result<Vec<u8>> + use<>> {
        let mut file = self.file.try_clone()?;
        let size = self.size;
        let digest = self.digest;
        Ok(move || {
            file.rewind()?;
            let mut bytes = Vec::new();
            let limit = size
                .checked_add(1)
                .filter(|_| size <= DOWNLOAD_LIMIT)
                .and_then(|n| usize::try_from(n).ok())
                .ok_or_else(|| std::io::Error::other("更新包过大"))?;
            bytes
                .try_reserve_exact(limit)
                .map_err(|_| std::io::Error::other("可用内存不足，无法载入更新包"))?;
            file.take(limit as u64).read_to_end(&mut bytes)?;
            if bytes.len() as u64 != size || Sha256::digest(&bytes)[..] != digest {
                return Err(std::io::Error::other("下载文件校验失败"));
            }
            Ok(bytes)
        })
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppUpdateInfo {
    version: String,
    notes: Option<String>,
    published_at: Option<String>,
    mandatory: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AppUpdateProgress {
    download_id: Option<String>,
    event: &'static str,
    downloaded: u64,
    total: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum AppUpdateErrorStage {
    Check,
    Download,
    Install,
}

#[derive(Debug, Serialize)]
pub struct AppUpdateInstallError {
    stage: AppUpdateErrorStage,
    message: String,
}

impl AppUpdateInstallError {
    fn new(stage: AppUpdateErrorStage, message: impl Into<String>) -> Self {
        Self {
            stage,
            message: message.into(),
        }
    }

    fn check(message: impl Into<String>) -> Self {
        Self::new(AppUpdateErrorStage::Check, message)
    }
}

fn build_updater(app: &AppHandle) -> Result<Updater, String> {
    let certificate = reqwest::Certificate::from_pem(UPDATE_CA_PEM)
        .map_err(|error| format!("内置更新服务器证书无效：{error}"))?;

    let builder = app
        .updater_builder()
        .timeout(UPDATE_TIMEOUT)
        .configure_client(move |client| {
            client
                .add_root_certificate(certificate.clone())
                .connect_timeout(UPDATE_TIMEOUT)
                .read_timeout(DOWNLOAD_IDLE)
        });
    #[cfg(windows)]
    let builder = builder.executable_path(crate::windows_install::updater_executable()?);
    builder
        .build()
        .map_err(|error| format!("更新器初始化失败：{error}"))
}

fn update_info(update: &Update) -> AppUpdateInfo {
    AppUpdateInfo {
        version: update.version.clone(),
        notes: update.body.clone(),
        published_at: update.date.map(|date| date.to_string()),
        mandatory: update
            .raw_json
            .get("mandatory")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false),
    }
}

fn check_error(error: tauri_plugin_updater::Error) -> String {
    if let tauri_plugin_updater::Error::Reqwest(ref request) = error {
        if request.status() == Some(reqwest::StatusCode::GONE) {
            return "更新服务返回 HTTP 410，暂时无法检查更新。请联系管理员检查 123.56.188.16:8787 的客户端更新发布路由，然后重试。".into();
        }
    }
    format!("检查更新失败，请稍后重试：{error}")
}

fn emit_progress(
    app: &AppHandle,
    id: Option<&str>,
    event: &'static str,
    downloaded: u64,
    total: Option<u64>,
) {
    let _ = app.emit(
        UPDATE_PROGRESS_EVENT,
        AppUpdateProgress {
            download_id: id.map(str::to_owned),
            event,
            downloaded,
            total,
        },
    );
}

/// Check the signed static manifest and let Tauri apply its SemVer comparison.
/// Network failures are returned to the caller; startup checks intentionally
/// handle those silently while manual checks surface them in the UI.
#[tauri::command]
pub async fn app_update_check(
    app: AppHandle,
    state: State<'_, AppUpdateState>,
) -> Result<AppUpdateCheck, String> {
    let mut staged = state.0.try_lock().map_err(|_| "更新操作正在进行，请稍候")?;
    let current_version = app.package_info().version.to_string();
    let update = build_updater(&app)?.check().await.map_err(check_error)?;
    let downloaded = staged
        .as_ref()
        .filter(|prepared| {
            update
                .as_ref()
                .is_some_and(|update| prepared.matches(update))
        })
        .map(|prepared| prepared.size);
    if downloaded.is_none() {
        staged.take();
    }

    Ok(AppUpdateCheck {
        current_version,
        checked_at: chrono::Utc::now().to_rfc3339(),
        update: update.as_ref().map(update_info),
        downloaded,
    })
}

async fn check_expected_release(
    app: &AppHandle,
    expected_version: &str,
) -> Result<Update, AppUpdateInstallError> {
    let updater = build_updater(app).map_err(AppUpdateInstallError::check)?;
    let update = updater
        .check()
        .await
        .map_err(|error| AppUpdateInstallError::check(check_error(error)))?
        .ok_or_else(|| AppUpdateInstallError::check("更新已撤回或当前版本已经是最新版"))?;

    if update.version != expected_version {
        return Err(AppUpdateInstallError::check(format!(
            "服务器版本已从 {expected_version} 变更为 {}，请重新确认更新",
            update.version
        )));
    }
    Ok(update)
}

async fn stage_download(
    update: &Update,
    limit: u64,
    mut progress: impl FnMut(u64, Option<u64>),
) -> Result<PreparedUpdate, AppUpdateInstallError> {
    let mut file = tempfile::tempfile().map_err(|e| {
        AppUpdateInstallError::new(AppUpdateErrorStage::Download, format!("无法暂存更新：{e}"))
    })?;
    let mut digest = Sha256::new();
    let mut downloaded = 0;
    let size = update
        .download_bounded(limit, |chunk, total| {
            file.write_all(chunk)?;
            digest.update(chunk);
            downloaded += chunk.len() as u64;
            progress(downloaded, total);
            Ok(())
        })
        .await
        .map_err(|e| {
            AppUpdateInstallError::new(
                AppUpdateErrorStage::Download,
                format!("更新下载或签名校验失败：{e}"),
            )
        })?;
    Ok(PreparedUpdate {
        version: update.version.clone(),
        signature: update.signature.clone(),
        file,
        size,
        digest: digest.finalize().into(),
    })
}

/// Download and verify the package while the application remains usable.
#[tauri::command]
pub async fn app_update_download(
    app: AppHandle,
    state: State<'_, AppUpdateState>,
    expected_version: String,
    download_id: String,
) -> Result<u64, AppUpdateInstallError> {
    let mut staged = state.0.try_lock().map_err(|_| {
        AppUpdateInstallError::new(AppUpdateErrorStage::Download, "更新操作正在进行，请稍候")
    })?;
    let cancelled = || AppUpdateInstallError::new(AppUpdateErrorStage::Download, "已取消下载");
    let cancel = state.subscribe(&download_id).ok_or_else(cancelled)?;
    let download = async {
        let mut update = check_expected_release(&app, &expected_version).await?;
        if staged
            .as_ref()
            .is_some_and(|prepared| prepared.matches(&update))
        {
            return Ok(None);
        }
        staged.take();
        update.timeout = Some(DOWNLOAD_TIMEOUT);
        emit_progress(&app, Some(&download_id), "started", 0, None);
        stage_download(&update, DOWNLOAD_LIMIT, |downloaded, total| {
            emit_progress(&app, Some(&download_id), "progress", downloaded, total)
        })
        .await
        .map(Some)
    };
    let result = tokio::select! {
        biased;
        _=cancel=>return Err(cancelled()),
        result=download=>result,
    };
    if !state.finish(&download_id) {
        return Err(cancelled());
    }
    if let Some(prepared) = result? {
        *staged = Some(prepared);
    }
    staged
        .as_ref()
        .map(|prepared| prepared.size)
        .ok_or_else(cancelled)
}

/// Only a separate, explicit installation request can stop active work.
#[tauri::command]
pub async fn app_update_install(
    app: AppHandle,
    state: State<'_, AppUpdateState>,
    expected_version: String,
) -> Result<(), AppUpdateInstallError> {
    let mut staged = state.0.try_lock().map_err(|_| {
        AppUpdateInstallError::new(AppUpdateErrorStage::Install, "更新操作正在进行，请稍候")
    })?;
    let update = check_expected_release(&app, &expected_version).await?;
    let Some(prepared) = staged.as_ref().filter(|prepared| prepared.matches(&update)) else {
        return Err(AppUpdateInstallError::new(
            AppUpdateErrorStage::Download,
            "下载的更新已不可用，请重新下载",
        ));
    };
    let downloaded = prepared.size;
    let downloaded_bytes = match prepared.payload() {
        Ok(payload) => tauri::async_runtime::spawn_blocking(payload)
            .await
            .map_err(|error| error.to_string())
            .and_then(|bytes| bytes.map_err(|error| error.to_string())),
        Err(error) => Err(error.to_string()),
    };
    let bytes = match downloaded_bytes {
        Ok(bytes) => bytes,
        Err(reason) => {
            staged.take();
            return Err(AppUpdateInstallError::new(
                AppUpdateErrorStage::Download,
                format!("无法校验下载的更新，请重新下载：{reason}"),
            ));
        }
    };
    crate::prepare_application_exit(&app)
        .await
        .map_err(|error| {
            AppUpdateInstallError::new(AppUpdateErrorStage::Install, format!("更新未安装：{error}"))
        })?;
    #[cfg(not(windows))]
    if let Err(error) = crate::process_supervisor::permit_application_relaunch() {
        let message = format!("无法准备更新后重启：{error}");
        crate::abort_prepared_exit(&app, message.clone(), false);
        return Err(AppUpdateInstallError::new(
            AppUpdateErrorStage::Install,
            message,
        ));
    }
    // Flush recordings, sessions and owned IDE/automation processes before a
    // Windows installer is launched or another platform replaces our bundle.
    if let Err(message) = crate::shutdown_application_for_exit(&app).await {
        crate::abort_prepared_exit(&app, message.clone(), true);
        return Err(AppUpdateInstallError::new(
            AppUpdateErrorStage::Install,
            message,
        ));
    }
    let installed = tauri::async_runtime::spawn_blocking(move || {
        crate::process_supervisor::with_external_installer_launch(|| {
            update.install_without_exit(bytes)
        })
        .map_err(|error| format!("无法启动更新安装器：{error}"))?
        .map_err(|error| format!("更新安装失败：{error}"))
    })
    .await
    .map_err(|error| format!("更新安装任务失败：{error}"))
    .and_then(|result| result);
    if let Err(message) = installed {
        crate::abort_prepared_exit(&app, message.clone(), true);
        return Err(AppUpdateInstallError::new(
            AppUpdateErrorStage::Install,
            message,
        ));
    }
    staged.take();

    emit_progress(
        &app,
        None,
        if cfg!(windows) {
            "installer-started"
        } else {
            "installed"
        },
        downloaded,
        None,
    );

    // Windows already handed off to the validated external installer. Other
    // platforms replaced the bundle in-place and need a controlled restart.
    crate::complete_prepared_exit(app, !cfg!(windows));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn cancellation_is_bound_to_one_ticket_before_during_and_after_download() {
        let state = AppUpdateState::default();
        let early = state.reserve().unwrap();
        assert!(state.finish(&early));
        assert!(state.subscribe(&early).is_none());
        let current = state.reserve().unwrap();
        let mut stop = state.subscribe(&current).unwrap();
        assert!(!state.finish(&early));
        assert!(matches!(
            stop.try_recv(),
            Err(tokio::sync::oneshot::error::TryRecvError::Empty)
        ));
        assert!(state.finish(&current));
        assert!(matches!(
            stop.try_recv(),
            Err(tokio::sync::oneshot::error::TryRecvError::Closed)
        ));
        assert!(!state.finish(&current));
        let next = state.reserve().unwrap();
        let _receiver = state.subscribe(&next).unwrap();
        assert!(!state.finish(&current));
        assert!(state.finish(&next));
    }
    #[test]
    fn staged_payload_can_be_reopened_and_rejects_changed_bytes() {
        let mut update =
            PreparedUpdate::new("1.2.3".into(), "test".into(), b"test update").unwrap();
        assert_eq!(update.payload().unwrap()().unwrap(), b"test update");
        assert_eq!(update.payload().unwrap()().unwrap(), b"test update");
        update.file.rewind().unwrap();
        update.file.write_all(b"tampered!! ").unwrap();
        assert!(update.payload().unwrap()().is_err());
        for size in [DOWNLOAD_LIMIT + 1, u64::MAX] {
            update.size = size;
            assert_eq!(
                update.payload().unwrap()().unwrap_err().to_string(),
                "更新包过大"
            );
        }
    }

    #[tokio::test]
    async fn bounded_download_enforces_actual_size_timeout_and_signature_without_installing() {
        // Signed once with a disposable Tauri test key. Payload: 2 MiB of '*'.
        const SIZE: u64 = 2 * 1024 * 1024;
        let key = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDA0NEI0RDMyMzMzODAyQjAKUldTd0FqZ3pNazFMQkw0YWJTNldQZUJlMVdpbllOREZGLytxU08vRGVnOXVvQUZSUFFBcHdTMWMK";
        let signature = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVTd0FqZ3pNazFMQkJOOHUzMVJncEVIQkl4WXJTK2ZZZFM3VUtuZU9kWnBwTlc1bkxmYUtRVTNWK3RUWjQrWTQ2ODRkZmFBZ2p6c1lXUnErNVo5czZtMjliSUpkK25NcHdzPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk4NzE5OTY1CWZpbGU6dGVzdC11cGRhdGUKN0JiZGp5T3krUWZpMVFmK3RXak1JTHMwWVIyRFVpblNJSksvWmpuNE1KSmxaUFd2djhaTjBMVTJlRjB2Y1hrcDIwbXVGSUtFNk84SThUZ3BsRklkQ2c9PQo=";
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let manifest = serde_json::json!({
            "version": "99.0.0", "url": format!("{origin}/test"), "signature": signature
        })
        .to_string();
        let server = tokio::spawn(async move {
            for scenario in [
                "manifest",
                "unknown",
                "oversized",
                "declared",
                "truncated",
                "corrupt",
                "valid",
                "timeout",
            ] {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut request = [0; 4096];
                stream.read(&mut request).await.unwrap();
                let size = match scenario {
                    "declared" | "truncated" | "timeout" => "Content-Length: 4\r\n".to_owned(),
                    "valid" => format!("Content-Length: {SIZE}\r\n"),
                    _ => String::new(),
                };
                let headers = format!("HTTP/1.1 200 OK\r\n{size}Connection: close\r\n\r\n");
                stream.write_all(headers.as_bytes()).await.unwrap();
                let body = match scenario {
                    "manifest" => manifest.as_bytes().to_vec(),
                    "truncated" | "timeout" => b"t".to_vec(),
                    "corrupt" => vec![b'!'; SIZE as usize],
                    "unknown" | "valid" => vec![b'*'; SIZE as usize],
                    _ => b"test".to_vec(),
                };
                let _ = stream.write_all(&body).await;
                if scenario == "timeout" {
                    tokio::time::sleep(Duration::from_secs(3)).await;
                }
            }
        });
        let mut context = tauri::test::mock_context(tauri::test::noop_assets());
        context.config_mut().plugins.0.insert(
            "updater".into(),
            serde_json::json!({"pubkey":key,"dangerousInsecureTransportProtocol":true}),
        );
        let app = tauri::test::mock_builder()
            .plugin(tauri_plugin_updater::Builder::new().build())
            .build(context)
            .unwrap();
        let mut update = app
            .updater_builder()
            .timeout(Duration::from_secs(4))
            .configure_client(|client| client.no_proxy().read_timeout(Duration::from_secs(2)))
            .endpoints(vec![format!("{origin}/manifest").parse().unwrap()])
            .unwrap()
            .build()
            .unwrap()
            .check()
            .await
            .unwrap()
            .unwrap();
        let saved = stage_download(&update, SIZE, |_, total| assert!(total.is_none()))
            .await
            .unwrap();
        assert_eq!(
            saved.payload().unwrap()().unwrap(),
            vec![b'*'; SIZE as usize]
        );
        for _ in 0..2 {
            let result = stage_download(&update, 3, |n, _| assert!(n <= 3)).await;
            assert!(result.err().unwrap().message.contains("超过允许的大小"));
        }
        assert!(stage_download(&update, 4, |_, _| {}).await.is_err());
        assert!(stage_download(&update, SIZE, |_, _| {}).await.is_err());
        let retried = stage_download(&update, SIZE, |_, total| assert_eq!(total, Some(SIZE)))
            .await
            .unwrap();
        assert_eq!(retried.size, SIZE);
        update.timeout = Some(Duration::from_millis(350));
        assert!(tokio::time::timeout(
            Duration::from_secs(2),
            stage_download(&update, 4, |_, _| {})
        )
        .await
        .unwrap()
        .is_err());
        server.abort();
    }

    #[tokio::test]
    async fn http_410_is_preserved_by_the_updater_and_explained_to_the_user() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}/manifest.json", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = [0; 4096];
            stream.read(&mut request).await.unwrap();
            stream
                .write_all(b"HTTP/1.1 410 Gone\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .await
                .unwrap();
        });
        let mut context = tauri::test::mock_context(tauri::test::noop_assets());
        context.config_mut().plugins.0.insert(
            "updater".into(),
            serde_json::json!({
                "pubkey": "test-only-no-download",
                "dangerousInsecureTransportProtocol": true
            }),
        );
        let app = tauri::test::mock_builder()
            .plugin(tauri_plugin_updater::Builder::new().build())
            .build(context)
            .unwrap();
        let updater = app
            .updater_builder()
            .timeout(Duration::from_secs(3))
            .configure_client(|client| client.no_proxy())
            .endpoints(vec![endpoint.parse().unwrap()])
            .unwrap()
            .build()
            .unwrap();
        let error = match updater.check().await {
            Err(error) => error,
            Ok(_) => panic!("An unavailable update route must not report up-to-date"),
        };
        assert!(
            matches!(&error, tauri_plugin_updater::Error::Reqwest(request) if request.status() == Some(reqwest::StatusCode::GONE))
        );
        let message = check_error(error);
        assert!(message.contains("HTTP 410"));
        assert!(message.contains("123.56.188.16:8787"));
        assert!(message.contains("发布路由"));
        tokio::time::timeout(Duration::from_secs(3), server)
            .await
            .unwrap()
            .unwrap();
    }
}
