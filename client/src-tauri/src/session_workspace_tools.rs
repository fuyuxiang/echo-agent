use crate::{
    harness::state::HarnessState, process_supervisor::terminal_tree::TerminalTree,
    shell_fs::FilesystemAccess,
};
use echo_agent_pty::{
    pty::{PtyChild, PtyConfig, PtyHandle, PtyMaster},
    term::{ScreenOpts, ScreenOutput, SessionListener, Terminal},
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, VecDeque},
    io::{Read, Write},
    path::{Component, Path, PathBuf},
    process::Stdio,
    sync::atomic::{AtomicBool, Ordering},
    sync::{Arc, LazyLock, Mutex},
    time::{Duration, Instant},
};
use tauri::{Manager, State, WebviewWindow};
use tokio::io::AsyncReadExt;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

fn bound_workspace(
    window: &WebviewWindow,
    state: &HarnessState,
    filesystem: &FilesystemAccess,
    session: &str,
) -> Result<PathBuf, String> {
    if window.label() != "main" || session.is_empty() || session.len() > 256 {
        return Err("无效的工作区会话".into());
    }
    let cwd = state.session_workspace(session)?;
    let current = filesystem.require_workspace(cwd.to_str().ok_or("无法读取工作目录")?)?;
    if current != cwd {
        return Err("工作目录已变化，请重新打开任务".into());
    }
    Ok(current)
}

const GIT_TIMEOUT: Duration = Duration::from_secs(10);
type GitQueryKey = (String, Uuid);

#[derive(Default)]
struct GitQueries {
    active: HashMap<GitQueryKey, CancellationToken>,
    early_cancellations: VecDeque<(Instant, GitQueryKey)>,
}

static GIT_QUERIES: LazyLock<Mutex<GitQueries>> = LazyLock::new(Mutex::default);

struct GitQuery {
    key: GitQueryKey,
    cancellation: CancellationToken,
}

impl GitQuery {
    fn start(session: String, request_id: Uuid) -> Result<Self, String> {
        let key = (session, request_id);
        let mut queries = GIT_QUERIES.lock().unwrap();
        queries
            .early_cancellations
            .retain(|(when, _)| when.elapsed() <= GIT_TIMEOUT);
        if let Some(index) = queries
            .early_cancellations
            .iter()
            .position(|(_, closed)| closed == &key)
        {
            queries.early_cancellations.remove(index);
            return Err("已取消 Git 查询".into());
        }
        if queries.active.len() >= 16 || queries.active.contains_key(&key) {
            return Err("Git 正在处理其他查询，请稍后重试".into());
        }
        let cancellation = CancellationToken::new();
        queries.active.insert(key.clone(), cancellation.clone());
        Ok(Self { key, cancellation })
    }
}

impl Drop for GitQuery {
    fn drop(&mut self) {
        GIT_QUERIES.lock().unwrap().active.remove(&self.key);
    }
}

#[tauri::command]
pub(crate) fn cancel_workspace_git_query(
    window: WebviewWindow,
    session_id: String,
    request_id: Uuid,
) {
    if window.label() != "main" || session_id.is_empty() || session_id.len() > 256 {
        return;
    }
    let mut queries = GIT_QUERIES.lock().unwrap();
    let key = (session_id, request_id);
    if let Some(token) = queries.active.get(&key) {
        token.cancel();
    } else {
        if queries.early_cancellations.len() >= 64 {
            queries.early_cancellations.pop_front();
        }
        queries.early_cancellations.push_back((Instant::now(), key));
    }
}

async fn git(
    cwd: &Path,
    arguments: &[&str],
    limit: usize,
    cancellation: &CancellationToken,
) -> Result<Vec<u8>, String> {
    let mut command = crate::process_supervisor::background_async_command("git");
    for (key, _) in std::env::vars_os() {
        if key.to_string_lossy().starts_with("GIT_") {
            command.env_remove(key);
        }
    }
    command
        .current_dir(cwd)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0")
        .args([
            "-c",
            "core.fsmonitor=false",
            "--no-pager",
            "--literal-pathspecs",
        ])
        .args(arguments)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    git_output(command, limit, cancellation, GIT_TIMEOUT).await
}

async fn git_output(
    command: tokio::process::Command,
    limit: usize,
    cancellation: &CancellationToken,
    timeout: Duration,
) -> Result<Vec<u8>, String> {
    if cancellation.is_cancelled() {
        return Err("已取消 Git 查询".into());
    }
    let mut child = crate::process_supervisor::spawn_async(command)
        .map_err(|error| format!("无法启动 Git：{error}"))?;
    let mut stdout = child
        .stdout()
        .take()
        .ok_or("无法读取 Git 输出")?
        .take((limit + 1) as u64);
    let mut bytes = Vec::new();
    let mut reaped = false;
    let result = tokio::select! {
        biased;
        () = cancellation.cancelled() => Err("已取消 Git 查询".into()),
        result = tokio::time::timeout(timeout, async {
            stdout.read_to_end(&mut bytes).await.map_err(|error| error.to_string())?;
            if bytes.len() > limit {
                return Err("Git 输出过大，请缩小查看范围".into());
            }
            let status = child.wait().await.map_err(|error| error.to_string())?;
            reaped = true;
            if !status.success() {
                return Err("Git 无法读取当前仓库或所选文件".into());
            }
            Ok(bytes)
        }) => result.unwrap_or_else(|_| Err("Git 查询超时，请重试".into())),
    };
    if result.is_err() && !reaped {
        drop(stdout);
        if let Err(error) = child.start_kill() {
            tracing::debug!(%error, "Git query process already exited or could not be terminated");
        }
        let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
    }
    result
}

async fn git_root(cwd: &Path, cancellation: &CancellationToken) -> Result<Option<PathBuf>, String> {
    // A task in a subdirectory does not gain access to its parent repository.
    if !cwd.join(".git").exists() {
        return Ok(None);
    }
    let bytes = git(
        cwd,
        &["rev-parse", "--show-toplevel"],
        16 * 1024,
        cancellation,
    )
    .await?;
    let root = PathBuf::from(
        std::str::from_utf8(&bytes)
            .map_err(|_| "Git 路径编码不受支持")?
            .trim_end_matches(['\n', '\r']),
    )
    .canonicalize()
    .map_err(|error| error.to_string())?;
    if root != cwd {
        return Err("Git 仓库根目录与当前任务绑定不一致".into());
    }
    Ok(Some(root))
}

#[derive(Serialize)]
pub(crate) struct GitChange {
    path: String,
    index: char,
    worktree: char,
}

#[tauri::command]
pub(crate) async fn workspace_git_status(
    window: WebviewWindow,
    state: State<'_, HarnessState>,
    filesystem: State<'_, FilesystemAccess>,
    session_id: String,
    request_id: Uuid,
) -> Result<Option<Vec<GitChange>>, String> {
    let cwd = bound_workspace(&window, &state, &filesystem, &session_id)?;
    let query = GitQuery::start(session_id.clone(), request_id)?;
    if state.session_workspace(&session_id)? != cwd {
        return Err("工作目录已变化，请重新打开任务".into());
    }
    let cancellation = &query.cancellation;
    let Some(root) = git_root(&cwd, cancellation).await? else {
        return Ok(None);
    };
    let bytes = git(
        &root,
        &[
            "status",
            "--porcelain=v1",
            "-z",
            "--no-renames",
            "--untracked-files=all",
        ],
        2 * 1024 * 1024,
        cancellation,
    )
    .await?;
    let files = bytes
        .split(|&byte| byte == 0)
        .filter_map(|row| {
            if row.len() < 4 || row[2] != b' ' {
                return None;
            }
            Some(GitChange {
                index: row[0] as char,
                worktree: row[1] as char,
                path: std::str::from_utf8(&row[3..]).ok()?.to_owned(),
            })
        })
        .collect();
    Ok(Some(files))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum GitDiffScope {
    Staged,
    Unstaged,
    Untracked,
}

#[tauri::command]
pub(crate) async fn workspace_git_diff(
    window: WebviewWindow,
    state: State<'_, HarnessState>,
    filesystem: State<'_, FilesystemAccess>,
    session_id: String,
    path: String,
    scope: GitDiffScope,
    request_id: Uuid,
) -> Result<String, String> {
    let cwd = bound_workspace(&window, &state, &filesystem, &session_id)?;
    let relative = Path::new(&path);
    if path.is_empty()
        || !relative
            .components()
            .all(|component| matches!(component, Component::Normal(_)))
    {
        return Err("请选择仓库内的文件".into());
    }
    let query = GitQuery::start(session_id.clone(), request_id)?;
    if state.session_workspace(&session_id)? != cwd {
        return Err("工作目录已变化，请重新打开任务".into());
    }
    let cancellation = &query.cancellation;
    let root = git_root(&cwd, cancellation)
        .await?
        .ok_or("当前工作目录没有 Git 仓库")?;
    let full = root.join(&path);
    if let Ok(real) = full.canonicalize() {
        if !real.starts_with(&root) {
            return Err("文件超出当前工作目录".into());
        }
    }
    let limit = 512 * 1024;
    if matches!(scope, GitDiffScope::Untracked) {
        let listed = git(
            &root,
            &[
                "ls-files",
                "--others",
                "--exclude-standard",
                "-z",
                "--",
                &path,
            ],
            64 * 1024,
            cancellation,
        )
        .await?;
        if !listed
            .split(|&byte| byte == 0)
            .any(|entry| entry == path.as_bytes())
        {
            return Err("文件已不在未跟踪的变更中，请刷新".into());
        }
        let real = full.canonicalize().map_err(|_| "文件已移动或不可用")?;
        if !real.starts_with(&root) || !real.is_file() {
            return Err("请选择仓库内的普通文件".into());
        }
        let mut bytes = Vec::new();
        tokio::select! {
            () = cancellation.cancelled() => return Err("已取消 Git 查询".into()),
            result = tokio::time::timeout(GIT_TIMEOUT, async {
                tokio::fs::File::open(real).await?.take(limit + 1).read_to_end(&mut bytes).await
            }) => result.map_err(|_| "读取文件超时，请重试")?.map_err(|error| error.to_string())?,
        };
        if bytes.len() as u64 > limit || bytes.contains(&0) {
            return Err("此文件请使用文件预览打开".into());
        }
        return String::from_utf8(bytes).map_err(|_| "此文件请使用文件预览打开".into());
    }
    let mut args = vec!["diff", "--no-ext-diff", "--no-textconv", "--no-color"];
    if matches!(scope, GitDiffScope::Staged) {
        args.push("--cached");
    }
    args.extend(["--", &path]);
    git(&root, &args, limit as usize, cancellation)
        .await
        .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
}

struct WorkspaceTerminal {
    cwd: PathBuf,
    master: PtyMaster,
    child: PtyChild,
    tree: TerminalTree,
    terminal: Arc<Mutex<Terminal>>,
    input: tokio::sync::mpsc::UnboundedSender<Vec<u8>>,
    reader_done: Arc<AtomicBool>,
    exit_code: Option<u32>,
    exited_at: Option<Instant>,
}

impl WorkspaceTerminal {
    fn close(&mut self) -> Result<(), String> {
        if self.exit_code.is_none() {
            self.tree
                .stop()
                .map_err(|error| format!("无法结束终端：{error}"))?;
            if !self
                .tree
                .leader_exited(|| self.child.is_alive())
                .map_err(|error| error.to_string())?
            {
                return Err("终端尚未退出，请重试".into());
            }
            self.exit_code = Some(self.child.wait().map_err(|error| error.to_string())?);
            self.exited_at = Some(Instant::now());
        }
        Ok(())
    }

    fn snapshot(&mut self) -> Result<TerminalSnapshot, String> {
        if self.exit_code.is_none()
            && self
                .tree
                .leader_exited(|| self.child.is_alive())
                .map_err(|error| error.to_string())?
        {
            // Even a normal shell exit can leave jobs in the terminal session.
            self.close()?;
        }
        let terminal = self.terminal.lock().unwrap();
        let mut scrollback = terminal.scrollback_lines(160);
        scrollback.sort_by_key(|line| std::cmp::Reverse(line.offset));
        Ok(TerminalSnapshot {
            screen: terminal.screen_content(&ScreenOpts::default()),
            scrollback: scrollback.into_iter().map(|line| line.text).collect(),
            cwd: self.cwd.to_string_lossy().into_owned(),
            exit_code: self.exit_code.filter(|_| {
                self.reader_done.load(Ordering::Acquire)
                    || self
                        .exited_at
                        .is_some_and(|at| at.elapsed() >= Duration::from_millis(500))
            }),
        })
    }
}

impl Drop for WorkspaceTerminal {
    fn drop(&mut self) {
        if let Err(error) = self.close() {
            tracing::warn!(%error, "workspace terminal cleanup failed");
        }
    }
}

#[derive(Default)]
struct TerminalRegistry {
    active: HashMap<String, WorkspaceTerminal>,
    queued: HashMap<String, std::sync::Weak<()>>,
    retiring: usize,
}

impl TerminalRegistry {
    fn ticket(&mut self, session: &str) -> Arc<()> {
        self.queued.retain(|_, id| id.strong_count() > 0);
        let id = self.queued.entry(session.to_owned()).or_default();
        let ticket = id.upgrade().unwrap_or_default();
        *id = Arc::downgrade(&ticket);
        ticket
    }

    fn check(&self, session: &str, ticket: &Arc<()>) -> Result<(), String> {
        if self
            .queued
            .get(session)
            .is_some_and(|id| id.ptr_eq(&Arc::downgrade(ticket)))
        {
            Ok(())
        } else {
            Err("工作目录已变化，请重新启动终端".into())
        }
    }

    fn retire(&mut self, session: Option<&str>) -> Vec<WorkspaceTerminal> {
        let retired: Vec<_> = if let Some(id) = session {
            self.queued.remove(id);
            self.active.remove(id).into_iter().collect()
        } else {
            self.queued.clear();
            self.active.drain().map(|(_, term)| term).collect()
        };
        self.retiring += retired.len();
        retired
    }
}

static TERMINALS: LazyLock<Mutex<TerminalRegistry>> = LazyLock::new(Mutex::default);

fn retire_terminals(session: Option<&str>) {
    let retired = TERMINALS.lock().unwrap().retire(session);
    // At most 16 terminals. Finish the first stop attempt before application exit.
    std::thread::scope(|scope| {
        for mut terminal in retired {
            scope.spawn(move || {
                if let Err(error) = terminal.close() {
                    tracing::warn!(%error, "workspace terminal has not exited, retrying");
                    tauri::async_runtime::spawn(async move {
                        loop {
                            tokio::time::sleep(Duration::from_secs(2)).await;
                            match tauri::async_runtime::spawn_blocking(move || {
                                terminal.close().err().map(|_| terminal)
                            })
                            .await
                            {
                                Ok(Some(pending)) => terminal = pending,
                                Ok(None) => {
                                    TERMINALS.lock().unwrap().retiring -= 1;
                                    break;
                                }
                                Err(error) => {
                                    tracing::warn!(%error, "terminal cleanup worker failed");
                                    break;
                                }
                            }
                        }
                    });
                } else {
                    TERMINALS.lock().unwrap().retiring -= 1;
                }
            });
        }
    });
}

fn close_terminal(session: &str, ticket: &Arc<()>) -> Result<(), String> {
    let mut registry = TERMINALS.lock().unwrap();
    registry.check(session, ticket)?;
    let terminals = &mut registry.active;
    if let Some(terminal) = terminals.get_mut(session) {
        terminal.close()?;
    }
    terminals.remove(session);
    Ok(())
}

fn close_terminal_if_idle(
    session: &str,
    ticket: &Arc<()>,
) -> Result<Option<TerminalSnapshot>, String> {
    let mut registry = TERMINALS.lock().unwrap();
    registry.check(session, ticket)?;
    let Some(terminal) = registry.active.get_mut(session) else {
        return Ok(None);
    };
    if terminal.exit_code.is_none()
        && !terminal
            .tree
            .leader_exited(|| terminal.child.is_alive())
            .map_err(|error| error.to_string())?
        && terminal
            .tree
            .has_running_commands()
            .map_err(|error| error.to_string())?
    {
        return terminal.snapshot().map(Some);
    }
    terminal.close()?;
    registry.active.remove(session);
    Ok(None)
}

pub(crate) fn forget_workspace_tools(session: &str) {
    for ((owner, _), cancellation) in &GIT_QUERIES.lock().unwrap().active {
        if owner == session {
            cancellation.cancel();
        }
    }
    retire_terminals(Some(session));
}

pub(crate) fn close_terminals() {
    for cancellation in GIT_QUERIES.lock().unwrap().active.values() {
        cancellation.cancel();
    }
    retire_terminals(None);
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TerminalSnapshot {
    screen: ScreenOutput,
    scrollback: Vec<String>,
    cwd: String,
    exit_code: Option<u32>,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum TerminalAction {
    View,
    Start { cols: u16, rows: u16 },
    Resize { cols: u16, rows: u16 },
    Input { text: String },
    CloseIfIdle,
    Close,
}

fn terminal_shell() -> String {
    #[cfg(windows)]
    let shell = std::env::var_os("SystemRoot")
        .map(|root| PathBuf::from(root).join("System32").join("cmd.exe"))
        .unwrap_or_else(|| PathBuf::from("cmd.exe"))
        .to_string_lossy()
        .into_owned();
    #[cfg(not(windows))]
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into());
    shell
}

/// Render a workspace path for an error message without exposing the internal
/// `\\?\` verbatim prefix that `canonicalize` produces on Windows.
#[cfg(windows)]
fn terminal_display_path(cwd: &Path) -> String {
    let simplified = dunce::simplified(cwd);
    let text = simplified.to_string_lossy();
    if let Some(rest) = text.strip_prefix(r"\\?\") {
        if let Some(unc) = rest.strip_prefix(r"UNC\") {
            return format!(r"\\{unc}");
        }
        if rest.as_bytes().get(1) == Some(&b':') {
            return rest.to_owned();
        }
    }
    text.into_owned()
}

/// Convert the canonical workspace path into a working directory the shell can
/// actually start in. On Windows `canonicalize` returns `\\?\` verbatim paths,
/// which cmd.exe treats as UNC paths and refuses, falling back to the Windows
/// directory. Only a plain drive path is safe to hand to cmd.exe.
fn terminal_spawn_cwd(cwd: &Path) -> Result<PathBuf, String> {
    #[cfg(windows)]
    {
        let simplified = dunce::simplified(cwd);
        let bytes = simplified.as_os_str().as_encoded_bytes();
        let drive_absolute = bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && bytes[2] == b'\\';
        if !drive_absolute {
            return Err(format!(
                "任务终端无法在当前目录启动：{}。Windows 命令提示符不支持该路径（可能过长、包含保留名称，或位于网络/设备位置），请将任务移至本机普通目录后重新选择文件夹",
                terminal_display_path(cwd)
            ));
        }
        Ok(simplified.to_path_buf())
    }
    #[cfg(not(windows))]
    {
        Ok(cwd.to_path_buf())
    }
}

fn start_terminal(
    cwd: PathBuf,
    cols: u16,
    rows: u16,
    shell: String,
) -> Result<WorkspaceTerminal, String> {
    let spawn_cwd = terminal_spawn_cwd(&cwd)?;
    let command = vec![shell];
    #[cfg(windows)]
    let command = {
        let mut command = command;
        // With AutoRun disabled the shell's first operation only reads a line.
        // It can start jobs after we've enrolled it in the per-terminal Job Object.
        command.extend(["/D", "/Q", "/K", "set /P ECHO_TERMINAL_START="].map(str::to_owned));
        command
    };
    let config = PtyConfig {
        command,
        cols,
        rows,
        cwd: Some(spawn_cwd),
        env: HashMap::new(),
    };
    let (master, mut child, mut reader, mut writer) = PtyHandle::spawn(&config)
        .map_err(|error| error.to_string())?
        .into_parts();
    let tree = child
        .pid()
        .ok_or_else(|| std::io::Error::other("终端没有可用的进程标识"))
        .and_then(TerminalTree::attach);
    let tree = match tree {
        Ok(tree) => tree,
        Err(error) => {
            if child.kill().is_ok() {
                let _ = child.wait();
            }
            return Err(format!("无法管理终端进程：{error}"));
        }
    };
    let (input, mut receiver) = tokio::sync::mpsc::unbounded_channel::<Vec<u8>>();
    let terminal = Arc::new(Mutex::new(Terminal::new(
        cols,
        rows,
        SessionListener::new(input.clone()),
    )));
    let output = Arc::downgrade(&terminal);
    let reader_done = Arc::new(AtomicBool::new(false));
    let handle = WorkspaceTerminal {
        cwd,
        master,
        child,
        tree,
        terminal,
        input,
        reader_done: Arc::clone(&reader_done),
        exit_code: None,
        exited_at: None,
    };
    #[cfg(windows)]
    writer
        .write_all(b"\r")
        .and_then(|()| writer.flush())
        .map_err(|error| error.to_string())?;
    std::thread::Builder::new()
        .name("workspace-terminal-output".into())
        .spawn(move || {
            let mut buf = [0; 8192];
            while let Ok(count) = reader.read(&mut buf) {
                if count == 0 {
                    break;
                }
                let Some(terminal) = output.upgrade() else {
                    break;
                };
                terminal.lock().unwrap().feed(&buf[..count]);
            }
            reader_done.store(true, Ordering::Release);
        })
        .map_err(|error| error.to_string())?;
    std::thread::Builder::new()
        .name("workspace-terminal-input".into())
        .spawn(move || {
            while let Some(bytes) = receiver.blocking_recv() {
                if writer
                    .write_all(&bytes)
                    .and_then(|()| writer.flush())
                    .is_err()
                {
                    break;
                }
            }
        })
        .map_err(|error| error.to_string())?;
    Ok(handle)
}

#[tauri::command]
pub(crate) async fn workspace_terminal(
    window: WebviewWindow,
    state: State<'_, HarnessState>,
    filesystem: State<'_, FilesystemAccess>,
    session_id: String,
    action: TerminalAction,
) -> Result<Option<TerminalSnapshot>, String> {
    if window.label() != "main" || session_id.is_empty() || session_id.len() > 256 {
        return Err("无效的工作区会话".into());
    }
    let ticket = TERMINALS.lock().unwrap().ticket(&session_id);
    if matches!(&action, TerminalAction::CloseIfIdle | TerminalAction::Close) {
        let close_if_idle = matches!(&action, TerminalAction::CloseIfIdle);
        return tauri::async_runtime::spawn_blocking(move || {
            if close_if_idle {
                close_terminal_if_idle(&session_id, &ticket)
            } else {
                close_terminal(&session_id, &ticket).map(|()| None)
            }
        })
        .await
        .map_err(|error| error.to_string())?;
    }
    let cwd = bound_workspace(&window, &state, &filesystem, &session_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut registry = TERMINALS.lock().unwrap();
        registry.check(&session_id, &ticket)?;
        let retiring = registry.retiring;
        let terminals = &mut registry.active;
        // Forgetting a session removes its binding before taking this lock to
        // close the terminal. Recheck here so an already queued start cannot
        // recreate a terminal for a deleted or re-bound session.
        let current = bound_workspace(
            &window,
            &window.state::<HarnessState>(),
            &window.state::<FilesystemAccess>(),
            &session_id,
        )?;
        if current != cwd {
            return Err("工作目录已变化，请重新启动终端".into());
        }
        if terminals
            .get(&session_id)
            .is_some_and(|terminal| terminal.cwd != cwd)
        {
            terminals.get_mut(&session_id).unwrap().close()?;
            terminals.remove(&session_id);
            return Err("工作目录已变化，请重新启动终端".into());
        }
        if let TerminalAction::Start { cols, rows } = &action {
            if let Some(terminal) = terminals.get_mut(&session_id) {
                let snapshot = terminal.snapshot()?;
                if snapshot.exit_code.is_none() {
                    return Ok(Some(snapshot));
                }
            } else if terminals.len() + retiring >= 16 {
                return Err("请先关闭已打开的终端".into());
            }
            let terminal = start_terminal(
                cwd,
                (*cols).clamp(24, 240),
                (*rows).clamp(4, 100),
                terminal_shell(),
            )?;
            terminals.insert(session_id.clone(), terminal);
        }
        let Some(terminal) = terminals.get_mut(&session_id) else {
            return Ok(None);
        };
        match action {
            TerminalAction::Resize { cols, rows } => {
                let (cols, rows) = (cols.clamp(24, 240), rows.clamp(4, 100));
                terminal
                    .master
                    .resize(cols, rows)
                    .map_err(|error| error.to_string())?;
                terminal.terminal.lock().unwrap().resize(cols, rows);
            }
            TerminalAction::Input { text } => {
                if text.len() > 64 * 1024 || terminal.exit_code.is_some() {
                    return Err("终端已退出或输入内容过长".into());
                }
                terminal
                    .input
                    .send(text.into_bytes())
                    .map_err(|_| "终端已关闭")?;
            }
            _ => {}
        }
        terminal.snapshot().map(Some)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn git_workspace_reads_the_real_index_and_worktree_without_entering_a_parent_repo() {
        let cancellation = CancellationToken::new();
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().canonicalize().unwrap();
        git(&root, &["init", "-q"], 16 * 1024, &cancellation)
            .await
            .unwrap();
        assert_eq!(
            git_root(&root, &cancellation).await.unwrap(),
            Some(root.clone())
        );
        let child = root.join("nested");
        std::fs::create_dir(&child).unwrap();
        assert_eq!(git_root(&child, &cancellation).await.unwrap(), None);

        let path = root.join("deliverable.txt");
        std::fs::write(&path, "staged\n").unwrap();
        git(
            &root,
            &["add", "--", "deliverable.txt"],
            16 * 1024,
            &cancellation,
        )
        .await
        .unwrap();
        std::fs::write(&path, "working\n").unwrap();
        let staged = git(
            &root,
            &["diff", "--cached", "--", "deliverable.txt"],
            16 * 1024,
            &cancellation,
        )
        .await
        .unwrap();
        let worktree = git(
            &root,
            &["diff", "--", "deliverable.txt"],
            16 * 1024,
            &cancellation,
        )
        .await
        .unwrap();
        assert!(String::from_utf8_lossy(&staged).contains("+staged"));
        assert!(String::from_utf8_lossy(&worktree).contains("+working"));
        assert_eq!(std::fs::read_to_string(path).unwrap(), "working\n");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn git_output_reaps_commands_that_hold_stdout_open_on_timeout_or_cancel() {
        for cancel in [false, true] {
            let mut command = tokio::process::Command::new("/bin/sh");
            command.args(["-c", "sleep 20"]).stdout(Stdio::piped());
            let cancellation = CancellationToken::new();
            let output = git_output(command, 1024, &cancellation, Duration::from_millis(300));
            let (result, ()) = tokio::join!(output, async {
                if cancel {
                    tokio::time::sleep(Duration::from_millis(25)).await;
                    cancellation.cancel();
                }
            });
            assert!(result
                .unwrap_err()
                .contains(if cancel { "已取消" } else { "超时" }));
        }
    }

    #[cfg(unix)]
    #[test]
    fn closing_a_terminal_reaps_its_background_job() {
        let fixture = tempfile::tempdir().unwrap();
        let cwd = fixture.path().canonicalize().unwrap();
        let child_file = cwd.join("child.pid");
        let mut terminal = start_terminal(cwd, 80, 25, "/bin/sh".into()).unwrap();
        terminal
            .input
            .send(b"sleep 20 & echo $! > child.pid\r".to_vec())
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        let pid = loop {
            if let Some(pid) = std::fs::read_to_string(&child_file)
                .ok()
                .and_then(|text| text.trim().parse::<libc::pid_t>().ok())
            {
                break pid;
            }
            assert!(Instant::now() < deadline, "background job never started");
            std::thread::sleep(Duration::from_millis(25));
        };
        assert_eq!(
            unsafe { libc::getsid(pid) },
            terminal.child.pid().unwrap() as libc::pid_t
        );
        terminal.close().unwrap();
        assert!(terminal.exit_code.is_some());
        assert!(!terminal.tree.members().unwrap().contains(&pid));
    }

    #[cfg(unix)]
    #[test]
    fn terminal_runs_inside_the_task_directory_and_reports_a_shell_exit() {
        let fixture = tempfile::tempdir().unwrap();
        let workspace = fixture.path().join("workspace-".repeat(10));
        std::fs::create_dir(&workspace).unwrap();
        let cwd = workspace.canonicalize().unwrap();
        // Leave room for the full path in one row, even under a long TMPDIR.
        let columns = u16::try_from(cwd.as_os_str().as_encoded_bytes().len() + 2).unwrap();
        let mut terminal = start_terminal(cwd.clone(), columns, 27, "/bin/sh".into()).unwrap();
        // Put the working directory and completion marker on their own lines.
        terminal
            .input
            .send(b"printf '\\n%s\\nworkspace-terminal-check\\n' \"$(pwd)\"\rexit 7\r".to_vec())
            .unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(6);
        loop {
            let snapshot = terminal.snapshot().unwrap();
            let screen = snapshot.screen.lines.join("\n");
            if snapshot.exit_code == Some(7)
                && screen
                    .lines()
                    .any(|line| line.trim() == "workspace-terminal-check")
            {
                let cwd = cwd.to_string_lossy();
                assert!(
                    snapshot
                        .screen
                        .lines
                        .iter()
                        .chain(&snapshot.scrollback)
                        .any(|line| line.trim_end() == cwd.as_ref()),
                    "terminal did not report the exact working directory: {screen}"
                );
                break;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "terminal output or exit missing (exit code {:?}): {screen}",
                snapshot.exit_code
            );
            std::thread::sleep(std::time::Duration::from_millis(30));
        }
    }
}

#[cfg(windows)]
#[test]
fn terminal_spawn_cwd_uses_a_plain_drive_path_for_cmd() {
    assert_eq!(
        terminal_spawn_cwd(Path::new(r"\\?\A:\E\Work\Task")).unwrap(),
        PathBuf::from(r"A:\E\Work\Task")
    );
    assert_eq!(
        terminal_spawn_cwd(Path::new(r"A:\E\Work\Task")).unwrap(),
        PathBuf::from(r"A:\E\Work\Task")
    );
    for path in [
        r"\\?\UNC\server\share\Task",
        r"\\?\C:\Work\CON",
        r"\\.\C:\Work",
    ] {
        assert!(terminal_spawn_cwd(Path::new(path)).is_err(), "{path}");
    }
    let unc = terminal_spawn_cwd(Path::new(r"\\?\UNC\server\share\Task")).unwrap_err();
    assert!(unc.contains(r"\\server\share\Task"), "{unc}");
    assert!(!unc.contains(r"\\?\"), "{unc}");
    let reserved = terminal_spawn_cwd(Path::new(r"\\?\C:\Work\CON")).unwrap_err();
    assert!(reserved.contains(r"C:\Work\CON"), "{reserved}");
    assert!(!reserved.contains(r"\\?\"), "{reserved}");
    let long = format!(r"\\?\C:\{}", "a".repeat(270));
    let message = terminal_spawn_cwd(Path::new(&long)).unwrap_err();
    assert!(message.contains(r"C:\aaaa"), "{message}");
    assert!(!message.contains(r"\\?\"), "{message}");
    assert!(!terminal_shell().contains('/'));
}

#[cfg(windows)]
#[test]
fn terminal_opens_in_the_task_directory_with_the_windows_shell() {
    let fixture = tempfile::tempdir().unwrap();
    let cwd = fixture.path().canonicalize().unwrap();
    let spawn_cwd = terminal_spawn_cwd(&cwd).unwrap();
    let expected = spawn_cwd.to_string_lossy().to_lowercase();
    let mut terminal = start_terminal(cwd.clone(), 200, 25, terminal_shell()).unwrap();
    let deadline = Instant::now() + Duration::from_secs(6);
    loop {
        let snapshot = terminal.snapshot().unwrap();
        let output = format!(
            "{}\n{}",
            snapshot.screen.lines.join("\n"),
            snapshot.scrollback.join("\n")
        );
        let lowered = output.to_lowercase();
        if lowered.contains(&expected) {
            for marker in [
                "unc 路径",
                "unc paths",
                "语法不正确",
                "syntax of the command",
            ] {
                assert!(
                    !lowered.contains(marker),
                    "terminal startup error: {output}"
                );
            }
            break;
        }
        assert!(
            Instant::now() < deadline,
            "terminal prompt missing task directory: {output}"
        );
        std::thread::sleep(Duration::from_millis(30));
    }
    terminal.input.send(b"cd > cwd.txt\r".to_vec()).unwrap();
    let probe = cwd.join("cwd.txt");
    let command_deadline = Instant::now() + Duration::from_secs(4);
    loop {
        if let Ok(text) = std::fs::read_to_string(&probe) {
            if !text.trim().is_empty() {
                assert!(text
                    .trim()
                    .eq_ignore_ascii_case(&spawn_cwd.to_string_lossy()));
                break;
            }
        }
        assert!(
            Instant::now() < command_deadline,
            "terminal did not run in task directory"
        );
        std::thread::sleep(Duration::from_millis(30));
    }
    terminal.close().unwrap();
}

#[test]
fn terminal_rebinding_rejects_queued_requests_even_at_the_same_path() {
    let mut registry = TerminalRegistry::default();
    let old = registry.ticket("a");
    let other = registry.ticket("b");
    assert!(Arc::ptr_eq(&old, &registry.ticket("a")));
    registry.retire(Some("a"));
    let fresh = registry.ticket("a");
    assert!(registry.check("a", &old).is_err());
    assert!(registry.check("b", &other).is_ok());
    assert!(registry.check("a", &fresh).is_ok());
    registry.retire(None);
    assert!(registry.check("b", &other).is_err());
    assert!(registry.check("a", &fresh).is_err());
}
