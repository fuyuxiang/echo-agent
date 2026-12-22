#[cfg(bundle_rg)]
use std::fs::{self, OpenOptions};
use std::io;
#[cfg(bundle_rg)]
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use tokio::io::{AsyncRead, AsyncReadExt as _};
use tokio::process::{Child, Command};

#[cfg(bundle_rg)]
const RG_BYTES: &[u8] = include_bytes!(concat!(
    env!("OUT_DIR"),
    "/bundle-rg/rg-",
    env!("ECHO_AGENT_TOOLS_RG_VER"),
    "-",
    env!("ECHO_AGENT_TOOLS_RG_TARGET"),
    ".bin"
));

#[cfg(bundle_rg)]
fn embedded_rg_is_current(path: &Path) -> bool {
    use sha2::Digest as _;

    let Ok(existing) = fs::read(path) else {
        return false;
    };
    sha2::Sha256::digest(&existing) == sha2::Sha256::digest(RG_BYTES)
}

#[cfg(bundle_rg)]
fn resolve_bundled_rg() -> io::Result<(PathBuf, bool)> {
    use fs2::FileExt as _;
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;

    let file_name = format!(
        "rg-{}-{}{}",
        env!("ECHO_AGENT_TOOLS_RG_VER"),
        env!("ECHO_AGENT_TOOLS_RG_TARGET"),
        if cfg!(windows) { ".exe" } else { "" },
    );
    let vendor_dir = crate::util::echo_agent_home().join("vendor");
    fs::create_dir_all(&vendor_dir)?;
    let p = vendor_dir.join(file_name);
    let lock_path = vendor_dir.join("rg-extract.lock");
    let lock = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .open(lock_path)?;
    lock.lock_exclusive()?;

    let extracted = !embedded_rg_is_current(&p);
    if extracted {
        let tmp = p.with_extension(format!("tmp-{}", std::process::id()));
        let mut output = OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .open(&tmp)?;
        output.write_all(RG_BYTES)?;
        output.sync_all()?;
        #[cfg(unix)]
        {
            let mut perms = fs::metadata(&tmp)?.permissions();
            perms.set_mode(0o755);
            fs::set_permissions(&tmp, perms)?;
        }
        drop(output);
        if p.exists() {
            fs::remove_file(&p)?;
        }
        fs::rename(&tmp, &p)?;
    }
    Ok((p, extracted))
}

/// Where a ripgrep candidate came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RgOrigin {
    Override,
    Bundled,
    System,
}

/// One executable candidate in the ripgrep launch chain.
#[derive(Debug, Clone)]
pub struct RgCandidate {
    pub path: PathBuf,
    pub origin: RgOrigin,
}

#[derive(Debug, Clone)]
struct RgAttemptFailure {
    origin: RgOrigin,
    path: Option<PathBuf>,
    reason: String,
}

/// All ripgrep candidates failed to resolve or spawn. `user_message()`
/// includes the attempted stages and actionable recovery guidance.
#[derive(Debug, Clone)]
pub struct RgLaunchError {
    failures: Vec<RgAttemptFailure>,
}

impl RgLaunchError {
    fn from_failures(failures: Vec<RgAttemptFailure>) -> Self {
        Self { failures }
    }

    fn describe(&self) -> String {
        self.failures
            .iter()
            .map(describe_failure)
            .collect::<Vec<_>>()
            .join("；")
    }

    pub fn user_message(&self) -> String {
        format!(
            "搜索组件（ripgrep）不可用：{}。请重启 EchoAgent；如果问题持续，请修复或重新安装客户端；也可以安装系统 ripgrep，或在启动客户端前将 RG_BIN_PATH 指向可用的 rg 可执行文件。",
            self.describe()
        )
    }
}

impl std::fmt::Display for RgLaunchError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.describe())
    }
}

impl std::error::Error for RgLaunchError {}

fn describe_failure(failure: &RgAttemptFailure) -> String {
    match (&failure.path, failure.origin) {
        (Some(path), RgOrigin::Override) => format!(
            "RG_BIN_PATH 指向的 {} 无法启动：{}",
            path.display(),
            failure.reason
        ),
        (Some(path), RgOrigin::Bundled) => format!(
            "内置 ripgrep（{}）无法启动：{}",
            path.display(),
            failure.reason
        ),
        (None, RgOrigin::Bundled) => format!("内置 ripgrep 释放失败：{}", failure.reason),
        (Some(path), RgOrigin::System) => format!(
            "系统 ripgrep（{}）无法启动：{}",
            path.display(),
            failure.reason
        ),
        (None, RgOrigin::System) => "系统 PATH 中未找到可用的 ripgrep（rg/rg.exe）".to_string(),
        (None, RgOrigin::Override) => "RG_BIN_PATH 未设置或不指向可执行文件".to_string(),
    }
}

const SYSTEM_RG_NAME: &str = if cfg!(windows) { "rg.exe" } else { "rg" };

fn working_rg_cache() -> &'static Mutex<Option<RgCandidate>> {
    static CACHE: OnceLock<Mutex<Option<RgCandidate>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(None))
}

fn cached_rg() -> Option<RgCandidate> {
    working_rg_cache()
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .clone()
}

fn cache_rg(candidate: &RgCandidate) {
    *working_rg_cache()
        .lock()
        .unwrap_or_else(|error| error.into_inner()) = Some(candidate.clone());
}

fn clear_cached_rg(path: &Path) {
    let mut guard = working_rg_cache()
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    if guard
        .as_ref()
        .is_some_and(|candidate| candidate.path == path)
    {
        *guard = None;
    }
}

/// Resolve system `rg` only from absolute PATH entries. Relative entries
/// (including empty entries and `.`) are skipped so a workspace file named
/// `rg`/`rg.exe` can never be executed by fallback.
fn system_rg_candidates_from_path(path_var: Option<&std::ffi::OsStr>) -> Vec<PathBuf> {
    let Some(path_var) = path_var else {
        return Vec::new();
    };
    let mut candidates = Vec::new();
    for dir in std::env::split_paths(path_var) {
        if !dir.is_absolute() {
            continue;
        }
        let candidate = dir.join(SYSTEM_RG_NAME);
        if candidate.is_file() && !candidates.contains(&candidate) {
            candidates.push(candidate);
        }
    }
    candidates
}

fn resolve_system_rg_candidates() -> Vec<PathBuf> {
    // Some hermetic test runners set RUNFILES_DIR and ship rg as a data
    // dependency rather than on PATH. Only consulted after bundled/override
    // candidates have failed.
    #[cfg(not(bundle_rg))]
    let mut candidates = {
        let mut found = Vec::new();
        if let Ok(rf) = std::env::var("RUNFILES_DIR")
            && let Ok(entries) = std::fs::read_dir(PathBuf::from(rf))
        {
            for entry in entries.flatten() {
                let name = entry.file_name();
                if name.to_string_lossy().contains("ripgrep_hermetic") {
                    for sub in ["amd64/rg", "arm64/rg", "rg"] {
                        let candidate = entry.path().join(sub);
                        if candidate.exists() {
                            found.push(candidate);
                        }
                    }
                }
            }
        }
        found
    };
    #[cfg(bundle_rg)]
    let mut candidates: Vec<PathBuf> = Vec::new();
    for candidate in system_rg_candidates_from_path(std::env::var_os("PATH").as_deref()) {
        if !candidates.contains(&candidate) {
            candidates.push(candidate);
        }
    }
    candidates
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RgStage {
    Cached,
    Override,
    Bundled,
    System,
    Done,
}

/// Lazy candidate iterator for one launch attempt. Expensive stages (bundled
/// extraction checks and PATH scanning) only run when earlier candidates fail.
struct RgCandidates {
    cached: Option<RgCandidate>,
    #[cfg(bundle_rg)]
    cached_bundle_missing: bool,
    tried: Vec<PathBuf>,
    failures: Vec<RgAttemptFailure>,
    stage: RgStage,
    system: Option<std::vec::IntoIter<PathBuf>>,
    system_has_candidates: bool,
}

impl RgCandidates {
    fn new() -> Self {
        let cached = cached_rg();
        Self {
            stage: if cached.is_some() {
                RgStage::Cached
            } else {
                RgStage::Override
            },
            cached,
            #[cfg(bundle_rg)]
            cached_bundle_missing: false,
            tried: Vec::new(),
            failures: Vec::new(),
            system: None,
            system_has_candidates: false,
        }
    }

    fn mark_tried(&mut self, path: &Path) -> bool {
        if self.tried.iter().any(|tried| tried == path) {
            false
        } else {
            self.tried.push(path.to_path_buf());
            true
        }
    }

    fn next(&mut self) -> Option<RgCandidate> {
        loop {
            match self.stage {
                RgStage::Cached => {
                    self.stage = RgStage::Override;
                    if let Some(candidate) = self.cached.take()
                        && self.mark_tried(&candidate.path)
                    {
                        return Some(candidate);
                    }
                }
                RgStage::Override => {
                    self.stage = RgStage::Bundled;
                    let Some(raw) = std::env::var_os("RG_BIN_PATH") else {
                        continue;
                    };
                    let path = PathBuf::from(raw);
                    if path.as_os_str().is_empty() {
                        continue;
                    }
                    let candidate = RgCandidate {
                        path,
                        origin: RgOrigin::Override,
                    };
                    if self.mark_tried(&candidate.path) {
                        return Some(candidate);
                    }
                }
                RgStage::Bundled => {
                    self.stage = RgStage::System;
                    #[cfg(bundle_rg)]
                    match resolve_bundled_rg() {
                        Ok((path, extracted)) => {
                            // The same path can now hold a fresh copy. A concurrent
                            // search may have restored it before we acquired the lock.
                            if self.mark_tried(&path) || extracted || self.cached_bundle_missing {
                                return Some(RgCandidate {
                                    path,
                                    origin: RgOrigin::Bundled,
                                });
                            }
                        }
                        Err(error) => self.failures.push(RgAttemptFailure {
                            origin: RgOrigin::Bundled,
                            path: None,
                            reason: error.to_string(),
                        }),
                    }
                    #[cfg(not(bundle_rg))]
                    self.failures.push(RgAttemptFailure {
                        origin: RgOrigin::Bundled,
                        path: None,
                        reason: "当前构建未内置 ripgrep（仅 release 或设置 ECHO_AGENT_TOOLS_BUNDLE_RG_PATH 时打包）".to_string(),
                    });
                }
                RgStage::System => {
                    if self.system.is_none() {
                        self.system = Some(resolve_system_rg_candidates().into_iter());
                    }
                    while let Some(path) = self.system.as_mut().and_then(|iter| iter.next()) {
                        self.system_has_candidates = true;
                        let candidate = RgCandidate {
                            path,
                            origin: RgOrigin::System,
                        };
                        if self.mark_tried(&candidate.path) {
                            return Some(candidate);
                        }
                    }
                    if !self.system_has_candidates {
                        self.failures.push(RgAttemptFailure {
                            origin: RgOrigin::System,
                            path: None,
                            reason: String::new(),
                        });
                    }
                    self.stage = RgStage::Done;
                }
                RgStage::Done => return None,
            }
        }
    }

    fn record_spawn_failure(&mut self, candidate: &RgCandidate, error: &io::Error) {
        clear_cached_rg(&candidate.path);
        #[cfg(bundle_rg)]
        if candidate.origin == RgOrigin::Bundled && error.kind() == io::ErrorKind::NotFound {
            self.cached_bundle_missing = true;
        }
        self.failures.push(RgAttemptFailure {
            origin: candidate.origin,
            path: Some(candidate.path.clone()),
            reason: error.to_string(),
        });
    }

    fn into_error(mut self) -> RgLaunchError {
        if self.failures.is_empty() {
            self.failures.push(RgAttemptFailure {
                origin: RgOrigin::System,
                path: None,
                reason: String::new(),
            });
        }
        RgLaunchError::from_failures(self.failures)
    }
}

/// Spawn ripgrep using the cached working candidate, or fall back through
/// `RG_BIN_PATH` -> bundled rg -> absolute PATH entries. Fallback happens on
/// both resolution and spawn failures.
pub fn spawn_rg_with_fallback<F>(build: F) -> Result<(Child, RgCandidate), RgLaunchError>
where
    F: FnMut(&Path) -> Command,
{
    let result = spawn_with_candidates(RgCandidates::new(), build);
    if let Ok((_, candidate)) = &result {
        cache_rg(candidate);
    }
    result
}

fn spawn_with_candidates<F>(
    mut candidates: RgCandidates,
    mut build: F,
) -> Result<(Child, RgCandidate), RgLaunchError>
where
    F: FnMut(&Path) -> Command,
{
    while let Some(candidate) = candidates.next() {
        let mut command = build(&candidate.path);
        #[allow(clippy::disallowed_methods)] // Caller drains and reaps the search helper.
        match command.spawn() {
            Ok(child) => return Ok((child, candidate)),
            Err(error) => {
                tracing::debug!(
                    path = %candidate.path.display(),
                    origin = ?candidate.origin,
                    %error,
                    "ripgrep candidate failed to start"
                );
                candidates.record_spawn_failure(&candidate, &error);
            }
        }
    }
    Err(candidates.into_error())
}

/// Get the first resolvable ripgrep executable path without spawning it.
///
/// Kept for callers/tests that only need a path; search tools should use
/// [`spawn_rg_with_fallback`] or [`output_bounded_with_rg`] so spawn-time
/// failures also fall back.
pub fn rg_path() -> io::Result<PathBuf> {
    if let Some(candidate) = cached_rg() {
        return Ok(candidate.path);
    }
    let mut candidates = RgCandidates::new();
    if let Some(candidate) = candidates.next() {
        return Ok(candidate.path);
    }
    Err(io::Error::other(candidates.into_error().user_message()))
}

pub fn unavailable_message(error: &dyn std::fmt::Display) -> String {
    format!(
        "搜索组件（ripgrep）无法启动：{error}。请重启 EchoAgent；如果问题持续，请修复或重新安装客户端。\
         临时恢复可在启动客户端前将 RG_BIN_PATH 指向可用的 rg 可执行文件。"
    )
}

#[derive(Debug)]
pub struct BoundedRgOutput {
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub exit_code: i32,
    pub stdout_truncated: bool,
    pub stderr_truncated: bool,
}

#[derive(Debug, thiserror::Error)]
pub enum BoundedRgError {
    #[error("{0}")]
    Spawn(#[source] io::Error),
    #[error("{0}")]
    Launch(#[source] RgLaunchError),
    #[error("搜索超过 {0} 秒未完成")]
    Timeout(u64),
    #[error("读取搜索输出失败：{0}")]
    Io(#[source] io::Error),
}

impl BoundedRgError {
    pub fn into_tool_error(
        self,
        tool_id: echo_agent_tool_protocol::ToolId,
    ) -> echo_agent_tool_runtime::ToolError {
        match self {
            Self::Spawn(source) => echo_agent_tool_runtime::ToolError::service_unavailable(
                unavailable_message(&source),
            )
            .with_source(source),
            Self::Launch(error) => {
                echo_agent_tool_runtime::ToolError::service_unavailable(error.user_message())
                    .with_source(error)
            }
            Self::Timeout(seconds) => echo_agent_tool_runtime::ToolError::timeout(
                tool_id,
                format!(
                    "搜索超过 {seconds} 秒未完成，已安全终止。请缩小搜索路径或使用更具体的匹配条件。"
                ),
            ),
            Self::Io(source) => echo_agent_tool_runtime::ToolError::execution(
                tool_id,
                format!("读取搜索组件输出失败：{source}"),
            )
            .with_source(source),
        }
    }
}

async fn read_limited<R>(reader: R, limit: usize) -> io::Result<(Vec<u8>, bool)>
where
    R: AsyncRead + Unpin,
{
    let mut bytes = Vec::with_capacity(limit.min(64 * 1024));
    reader
        .take(limit.saturating_add(1) as u64)
        .read_to_end(&mut bytes)
        .await?;
    let truncated = bytes.len() > limit;
    bytes.truncate(limit);
    Ok((bytes, truncated))
}

/// Execute a short-lived ripgrep command while draining both output pipes
/// concurrently. This prevents stderr backpressure from deadlocking stdout and
/// gives every non-streaming search implementation the same memory/time bounds.
pub async fn output_bounded(
    command: &mut Command,
    timeout: std::time::Duration,
    max_stdout: usize,
    max_stderr: usize,
) -> Result<BoundedRgOutput, BoundedRgError> {
    #[allow(clippy::disallowed_methods)] // Drained and reaped by output_bounded_child below.
    let child = command.spawn().map_err(BoundedRgError::Spawn)?;
    output_bounded_child(child, timeout, max_stdout, max_stderr).await
}

/// Build and spawn ripgrep through the shared fallback chain, then read its
/// output with the same bounds as [`output_bounded`].
pub async fn output_bounded_with_rg<F>(
    build: F,
    timeout: std::time::Duration,
    max_stdout: usize,
    max_stderr: usize,
) -> Result<BoundedRgOutput, BoundedRgError>
where
    F: FnMut(&Path) -> Command,
{
    let (child, _candidate) = spawn_rg_with_fallback(build).map_err(BoundedRgError::Launch)?;
    output_bounded_child(child, timeout, max_stdout, max_stderr).await
}

async fn output_bounded_child(
    mut child: Child,
    timeout: std::time::Duration,
    max_stdout: usize,
    max_stderr: usize,
) -> Result<BoundedRgOutput, BoundedRgError> {
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| BoundedRgError::Io(io::Error::other("ripgrep stdout was not captured")))?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| BoundedRgError::Io(io::Error::other("ripgrep stderr was not captured")))?;
    let deadline = tokio::time::Instant::now() + timeout;
    let stdout_read = read_limited(stdout, max_stdout);
    let stderr_read = read_limited(stderr, max_stderr);
    tokio::pin!(stdout_read, stderr_read);
    let mut stdout_result = None;
    let mut stderr_result = None;
    let mut killed_for_limit = false;

    while stdout_result.is_none() || stderr_result.is_none() {
        tokio::select! {
            result = &mut stdout_read, if stdout_result.is_none() => {
                match result {
                    Ok(result) => {
                        if result.1 && !killed_for_limit {
                            let _ = child.start_kill();
                            killed_for_limit = true;
                        }
                        stdout_result = Some(result);
                    }
                    Err(error) => {
                        let _ = child.start_kill();
                        crate::util::reap_killed_search_child(&mut child).await;
                        return Err(BoundedRgError::Io(error));
                    }
                }
            }
            result = &mut stderr_read, if stderr_result.is_none() => {
                match result {
                    Ok(result) => {
                        if result.1 && !killed_for_limit {
                            let _ = child.start_kill();
                            killed_for_limit = true;
                        }
                        stderr_result = Some(result);
                    }
                    Err(error) => {
                        let _ = child.start_kill();
                        crate::util::reap_killed_search_child(&mut child).await;
                        return Err(BoundedRgError::Io(error));
                    }
                }
            }
            _ = tokio::time::sleep_until(deadline) => {
                let _ = child.start_kill();
                crate::util::reap_killed_search_child(&mut child).await;
                return Err(BoundedRgError::Timeout(timeout.as_secs()));
            }
        }
    }

    let (stdout, stdout_truncated) = stdout_result.expect("stdout reader completed");
    let (stderr, stderr_truncated) = stderr_result.expect("stderr reader completed");

    let exit_code = if stdout_truncated || stderr_truncated {
        if !killed_for_limit {
            let _ = child.start_kill();
        }
        crate::util::reap_killed_search_child(&mut child).await;
        if stderr_truncated { 2 } else { 0 }
    } else {
        match tokio::time::timeout_at(deadline, child.wait()).await {
            Ok(Ok(status)) => status.code().unwrap_or(-1),
            Ok(Err(error)) => return Err(BoundedRgError::Io(error)),
            Err(_) => {
                let _ = child.start_kill();
                crate::util::reap_killed_search_child(&mut child).await;
                return Err(BoundedRgError::Timeout(timeout.as_secs()));
            }
        }
    };

    Ok(BoundedRgOutput {
        stdout,
        stderr,
        exit_code,
        stdout_truncated,
        stderr_truncated,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Stdio;

    #[tokio::test]
    async fn missing_binary_is_a_spawn_error_not_an_empty_success() {
        let temp = tempfile::TempDir::new().expect("temp dir");
        let mut command = Command::new(temp.path().join("definitely-missing-rg"));
        command.stdout(Stdio::piped()).stderr(Stdio::piped());

        let error = output_bounded(&mut command, std::time::Duration::from_secs(1), 1024, 1024)
            .await
            .expect_err("missing executable must fail");

        assert!(matches!(error, BoundedRgError::Spawn(_)));
        assert!(unavailable_message(&error).contains("RG_BIN_PATH"));
    }

    #[test]
    fn system_rg_candidates_only_use_absolute_path_entries() {
        let temp = tempfile::TempDir::new().expect("temp dir");
        let bin_dir = temp.path().join("bin");
        std::fs::create_dir_all(&bin_dir).unwrap();
        let expected = bin_dir.join(SYSTEM_RG_NAME);
        std::fs::write(&expected, b"").unwrap();

        let path = std::env::join_paths([PathBuf::from("."), bin_dir.clone()]).expect("join PATH");
        let found = system_rg_candidates_from_path(Some(path.as_os_str()));

        assert_eq!(found, vec![expected]);
    }

    #[test]
    fn launch_error_message_lists_attempts_and_recovery_steps() {
        let error = RgLaunchError::from_failures(vec![
            RgAttemptFailure {
                origin: RgOrigin::Override,
                path: Some(PathBuf::from("/missing/rg")),
                reason: "not found".to_string(),
            },
            RgAttemptFailure {
                origin: RgOrigin::Bundled,
                path: None,
                reason: "permission denied".to_string(),
            },
            RgAttemptFailure {
                origin: RgOrigin::System,
                path: None,
                reason: String::new(),
            },
        ]);
        let message = error.user_message();
        assert!(message.contains("RG_BIN_PATH 指向的 /missing/rg 无法启动"));
        assert!(message.contains("内置 ripgrep 释放失败：permission denied"));
        assert!(message.contains("系统 PATH 中未找到可用的 ripgrep"));
        assert!(message.contains("重新安装客户端"));
    }

    #[tokio::test]
    async fn spawn_falls_back_after_spawn_failure_and_skips_duplicates() {
        let temp = tempfile::TempDir::new().expect("temp dir");
        let missing = temp.path().join("missing-rg");
        let current = std::env::current_exe().expect("current test exe");
        let candidates = RgCandidates {
            stage: RgStage::System,
            system: Some(vec![missing.clone(), missing.clone(), current.clone()].into_iter()),
            ..RgCandidates::new()
        };
        let mut attempts = Vec::new();
        let (mut child, candidate) = spawn_with_candidates(candidates, |path| {
            attempts.push(path.to_owned());
            let mut command = Command::new(path);
            command
                .arg("--list")
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            command
        })
        .expect("second candidate should start");

        assert!(child.wait().await.unwrap().success());
        assert_eq!(candidate.origin, RgOrigin::System);
        assert_eq!(candidate.path, current);
        assert_eq!(attempts, [missing, current]);
    }

    #[cfg(bundle_rg)]
    #[tokio::test]
    async fn missing_cached_bundle_is_restored_on_the_same_search() {
        // The home directory and executable cache are process-wide. Use a
        // private child process so no other search or test can observe them.
        const FIXTURE: &str = "ECHO_RG_RECOVERY_FIXTURE";
        let Some(home) = std::env::var_os(FIXTURE) else {
            let temp = tempfile::tempdir().unwrap();
            let output = Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "implementations::echo_agent_build::grep::ripgrep::tests::missing_cached_bundle_is_restored_on_the_same_search",
                    "--nocapture",
                ])
                .env(FIXTURE, temp.path())
                .env("ECHO_AGENT_HOME", temp.path())
                .env("RG_BIN_PATH", temp.path().join("missing-rg"))
                .env("PATH", temp.path())
                .env_remove("RIPGREP_CONFIG_PATH")
                .kill_on_drop(true)
                .output()
                .await
                .unwrap();
            assert!(
                output.status.success() && temp.path().join("recovered").is_file(),
                "isolated rg recovery test failed: {} {}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            return;
        };
        let home = PathBuf::from(home);
        let needle = home.join("input.txt");
        fs::write(&needle, "needle").unwrap();
        let search = |path: &Path| {
            let mut cmd = Command::new(path);
            cmd.arg("--quiet")
                .arg("needle")
                .arg(&needle)
                .kill_on_drop(true);
            cmd
        };
        let (mut child, first) = spawn_rg_with_fallback(search).unwrap();
        assert!(child.wait().await.unwrap().success());
        assert_eq!(first.origin, RgOrigin::Bundled);
        assert!(first.path.starts_with(home.join("vendor")));
        assert_eq!(cached_rg().unwrap().path, first.path);
        fs::remove_file(&first.path).unwrap();

        // Pause a concurrent request after its failed cached spawn. By the
        // time this request checks the bundle the other one will have repaired it.
        let mut concurrent = RgCandidates::new();
        let stale = concurrent.next().unwrap();
        assert_eq!(stale.path, first.path);
        #[allow(clippy::disallowed_methods)] // The executable is missing.
        let error = search(&stale.path).spawn().unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::NotFound);

        let (mut child, restored) = spawn_rg_with_fallback(search).unwrap();
        assert!(child.wait().await.unwrap().success());
        assert_eq!(restored.origin, RgOrigin::Bundled);
        assert_eq!(restored.path, first.path);
        assert_eq!(cached_rg().unwrap().path, restored.path);

        concurrent.record_spawn_failure(&stale, &error);
        let (mut child, reused) = spawn_with_candidates(concurrent, search).unwrap();
        assert!(child.wait().await.unwrap().success());
        assert_eq!(reused.origin, RgOrigin::Bundled);
        assert_eq!(reused.path, first.path);
        fs::write(home.join("recovered"), "").unwrap();
    }
}
