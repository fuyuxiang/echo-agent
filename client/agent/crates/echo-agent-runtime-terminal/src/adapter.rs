//! `AcpTerminalAdapter`: implements `echo-agent-tools::TerminalBackend` over ACP
//! gateway calls, for bash execution when the terminal is served by the client.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use super::exit_watcher::{
    poll_for_terminal_exit, read_terminal_output, release_terminal, watch_for_exit,
};
use super::output_recorder::{OutputRecorder, read_log_tail};
use agent_client_protocol as acp;
use echo_agent_acp::{AcpAgentGatewaySender as GatewaySender, acp_channel_failure};
use echo_agent_tools::computer::types::{
    BackgroundHandle, ComputerError, KillOutcome, KillSource, TaskKind, TaskSnapshot,
    TerminalBackend, TerminalRunRequest, TerminalRunResult, default_foreground_block_budget,
};
use futures::FutureExt;
use futures::future::{BoxFuture, Fuse};
use tokio::sync::watch;

// A partial snapshot is best-effort. A slow ACP client must not hold the turn
// indefinitely once the foreground budget has elapsed.
const HANDOFF_OUTPUT_TIMEOUT: Duration = Duration::from_millis(100);

type ExitWait =
    Fuse<BoxFuture<'static, echo_agent_acp::AcpResult<acp::WaitForTerminalExitResponse>>>;

/// Move the in-flight wait RPC to the exit watcher on handoff. Only one
/// WaitForTerminalExit request is issued per terminal.
pub(super) struct ClientTerminal {
    pub(super) id: acp::TerminalId,
    pub(super) wait: ExitWait,
    started: SystemTime,
}

/// A snapshot's per-completion fields, grouped to avoid transposed positional args.
#[derive(Clone)]
pub(super) struct SnapshotOutput {
    pub(super) output: String,
    pub(super) truncated: bool,
    pub(super) exit_code: Option<i32>,
    pub(super) signal: Option<String>,
}

pub(super) struct TrackedTask {
    // Closing this channel wakes all blocking readers, including when output
    // polling detects exit before the client's wait RPC returns.
    completion: Option<watch::Sender<()>>,
    command: String,
    display_command: Option<String>,
    cwd: String,
    output_file: PathBuf,
    start_time: std::time::SystemTime,
    /// Stamped once when the task completes, so repeated snapshots agree.
    end_time: Option<std::time::SystemTime>,
    completed: bool,
    exit_code: Option<i32>,
    signal: Option<String>,
    last_output: String,
    last_truncated: bool,
    block_waited: bool,
    explicitly_killed: bool,
    kill_result_delivered: bool,
    /// In-flight `wait_for_completion` callers. ACP has no oneshot list;
    /// this is the live-waiter count used for kill delivery.
    live_waiters: usize,
    kind: TaskKind,
    owner_session_id: Option<String>,
    description: Option<String>,
    output_byte_limit: usize,
}

/// Hand-written (`SystemTime` has no `Default`); call sites spread from it.
impl Default for TrackedTask {
    fn default() -> Self {
        Self {
            completion: None,
            command: String::new(),
            display_command: None,
            cwd: String::new(),
            output_file: PathBuf::new(),
            start_time: std::time::SystemTime::now(),
            end_time: None,
            completed: false,
            exit_code: None,
            signal: None,
            last_output: String::new(),
            last_truncated: false,
            block_waited: false,
            explicitly_killed: false,
            kill_result_delivered: false,
            live_waiters: 0,
            kind: TaskKind::Bash,
            owner_session_id: None,
            description: None,
            output_byte_limit: crate::DEFAULT_OUTPUT_BYTE_LIMIT,
        }
    }
}

impl TrackedTask {
    pub(super) fn mark_completed(&mut self, out: SnapshotOutput) {
        self.completion = None;
        self.completed = true;
        self.end_time = Some(std::time::SystemTime::now());
        self.exit_code = out.exit_code;
        self.signal = out.signal;
        self.last_output = out.output;
        self.last_truncated = out.truncated;
    }

    fn last_snapshot(&self, task_id: &str) -> TaskSnapshot {
        self.to_snapshot(
            task_id,
            SnapshotOutput {
                output: self.last_output.clone(),
                truncated: self.last_truncated,
                exit_code: self.exit_code,
                signal: self.signal.clone(),
            },
        )
    }

    pub(super) fn to_snapshot(&self, task_id: &str, out: SnapshotOutput) -> TaskSnapshot {
        let completed = self.completed || out.exit_code.is_some() || out.signal.is_some();
        TaskSnapshot {
            task_id: task_id.to_string(),
            command: self.command.clone(),
            display_command: self.display_command.clone(),
            cwd: self.cwd.clone(),
            start_time: self.start_time,
            end_time: self
                .end_time
                .or_else(|| completed.then(std::time::SystemTime::now)),
            output: out.output,
            output_file: self.output_file.clone(),
            truncated: out.truncated,
            exit_code: out.exit_code,
            signal: out.signal,
            completed,
            block_waited: self.block_waited,
            explicitly_killed: self.explicitly_killed,
            kill_result_delivered: self.kill_result_delivered,
            kind: self.kind,
            owner_session_id: self.owner_session_id.clone(),
            description: self.description.clone(),
            // Includes foreground commands handed off to the exit watcher.
            is_backgrounded: true,
            output_total_bytes: 0,
        }
    }
}

pub(super) type TaskMap = Arc<Mutex<HashMap<String, TrackedTask>>>;

#[must_use]
struct LiveWaiter<'a> {
    tasks: TaskMap,
    task_id: &'a str,
    /// Set on the normal return path so Drop does not treat this wait as
    /// cancelled. A cancelled wait must clear `block_waited` immediately:
    /// ClientUi kill only does that after the kill RPC, and the exit
    /// watcher can emit `TaskCompleted` in that gap.
    finished: bool,
}

impl Drop for LiveWaiter<'_> {
    fn drop(&mut self) {
        if let Ok(mut tasks) = self.tasks.lock()
            && let Some(task) = tasks.get_mut(self.task_id)
        {
            task.live_waiters = task.live_waiters.saturating_sub(1);
            if task.live_waiters == 0 && !self.finished {
                task.block_waited = false;
            }
        }
    }
}

fn wrap_command(command: &str) -> Result<String, ComputerError> {
    #[cfg(not(unix))]
    {
        let _ = command;
        Ok(command.to_string())
    }
    #[cfg(unix)]
    {
        let quoted = shlex::try_quote(command).map_err(|_| ComputerError::CommandNotQuoted)?;
        Ok(format!("{} -lc {quoted}", crate::default_shell_path()))
    }
}

fn to_env(env: HashMap<String, String>) -> Vec<acp::EnvVariable> {
    env.into_iter()
        .map(|(name, value)| acp::EnvVariable::new(name, value))
        .collect()
}

pub(super) fn parse_exit(
    status: &Option<acp::TerminalExitStatus>,
) -> (Option<i32>, Option<String>) {
    match status {
        Some(e) => (e.exit_code.map(|v| v as i32), e.signal.clone()),
        None => (None, None),
    }
}

/// Wraps echo-agent-runtime's ACP gateway to satisfy echo-agent-tools' TerminalBackend.
pub struct AcpTerminalAdapter {
    gateway: GatewaySender,
    session_id: acp::SessionId,
    tasks: TaskMap,
}

impl AcpTerminalAdapter {
    pub fn new(gateway: GatewaySender, session_id: acp::SessionId) -> Self {
        Self {
            gateway,
            session_id,
            tasks: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    async fn create_terminal(
        &self,
        command: String,
        request: &TerminalRunRequest,
    ) -> Result<ClientTerminal, ComputerError> {
        let created = self
            .gateway
            .send(
                acp::CreateTerminalRequest::new(self.session_id.clone(), command)
                    .args(vec![])
                    .env(to_env(request.env.clone()))
                    .cwd(Some(request.working_directory.clone()))
                    .output_byte_limit(Some(request.output_byte_limit as u64)),
            )
            .await
            .map_err(|e| ComputerError::io(e.to_string()))?;
        Ok(ClientTerminal {
            wait: self.exit_wait(created.terminal_id.clone()),
            id: created.terminal_id,
            started: SystemTime::now(),
        })
    }

    fn exit_wait(&self, terminal_id: acp::TerminalId) -> ExitWait {
        let gateway = self.gateway.clone();
        let request = acp::WaitForTerminalExitRequest::new(self.session_id.clone(), terminal_id);
        async move { gateway.send(request).await }.boxed().fuse()
    }

    async fn handoff_snapshot(&self, terminal: &mut ClientTerminal) -> acp::TerminalOutputResponse {
        let fetch = || {
            tokio::time::timeout(
                HANDOFF_OUTPUT_TIMEOUT,
                self.gateway.send(acp::TerminalOutputRequest::new(
                    self.session_id.clone(),
                    terminal.id.clone(),
                )),
            )
        };
        // A failed snapshot is not a reason to kill or release a running terminal.
        let mut output = match fetch().await {
            Ok(Ok(output)) => output,
            _ => acp::TerminalOutputResponse::new("", false),
        };
        // A snapshot taken just before exit can arrive *after* the wait reply.
        // Preserve the known exit and make one bounded attempt at the final bytes.
        if output.exit_status.is_none()
            && let Some(Ok(exit)) = (&mut terminal.wait).now_or_never()
        {
            if let Ok(Ok(latest)) = fetch().await {
                output = latest;
            }
            output.exit_status.get_or_insert(exit.exit_status);
        }
        output
    }

    fn terminal_id(&self, task_id: &str) -> acp::TerminalId {
        acp::TerminalId::new(task_id)
    }

    fn track_background(
        &self,
        command: String,
        request: &TerminalRunRequest,
        terminal: ClientTerminal,
        recorder: OutputRecorder,
    ) -> String {
        // Use the client id for both explicit and automatic backgrounding.
        // It remains usable after a session resumes without this task map.
        let task_id = terminal.id.0.to_string();
        self.tasks.lock().unwrap().insert(
            task_id.clone(),
            TrackedTask {
                completion: Some(watch::channel(()).0),
                start_time: terminal.started,
                command,
                display_command: request.display_command.clone(),
                cwd: request.working_directory.to_string_lossy().to_string(),
                output_file: request.output_file.clone(),
                kind: request.kind,
                owner_session_id: request.owner_session_id.clone(),
                description: request.description.clone(),
                output_byte_limit: request.output_byte_limit,
                ..Default::default()
            },
        );
        tokio::spawn(watch_for_exit(
            self.gateway.clone(),
            self.session_id.clone(),
            terminal,
            Arc::clone(&self.tasks),
            request.notification_handle.clone(),
            recorder,
        ));
        task_id
    }
}

#[async_trait::async_trait]
impl TerminalBackend for AcpTerminalAdapter {
    async fn run(&self, request: TerminalRunRequest) -> Result<TerminalRunResult, ComputerError> {
        let command = wrap_command(&request.command)?;
        let mut terminal = self.create_terminal(command.clone(), &request).await?;
        let budget = if request.auto_background_on_timeout {
            request
                .foreground_block_budget
                .unwrap_or_else(default_foreground_block_budget)
                .min(request.timeout)
        } else {
            request.timeout
        };
        let exit = match tokio::time::timeout(budget, &mut terminal.wait).await {
            Ok(Ok(response)) => Some(response.exit_status),
            Ok(Err(e)) => {
                release_terminal(&self.gateway, &self.session_id, &terminal.id).await;
                return Err(ComputerError::io(e.to_string()));
            }
            Err(_) => None,
        };
        let timed_out = exit.is_none() && !request.auto_background_on_timeout;
        let handoff = exit.is_none() && request.auto_background_on_timeout;
        let output = if handoff {
            self.handoff_snapshot(&mut terminal).await
        } else {
            if timed_out {
                let _ = self
                    .gateway
                    .send(acp::KillTerminalRequest::new(
                        self.session_id.clone(),
                        terminal.id.clone(),
                    ))
                    .await;
            }
            match self
                .gateway
                .send(acp::TerminalOutputRequest::new(
                    self.session_id.clone(),
                    terminal.id.clone(),
                ))
                .await
            {
                Ok(output) => output,
                Err(e) => {
                    release_terminal(&self.gateway, &self.session_id, &terminal.id).await;
                    return Err(ComputerError::io(e.to_string()));
                }
            }
        };

        let status = output.exit_status.or(exit);
        let (exit_code, mut signal) = parse_exit(&status);
        let total_bytes = output.output.len();
        let backgrounded = handoff && status.is_none();
        if !backgrounded {
            release_terminal(&self.gateway, &self.session_id, &terminal.id).await;
        }

        let mut recorder =
            OutputRecorder::new(request.output_file.clone(), request.output_byte_limit);
        recorder.initialize().await;
        if let Err(e) = recorder.append(&output.output).await {
            tracing::warn!(error = %e, "output recorder failed to write foreground output");
        }
        let background_task_id = backgrounded.then(|| {
            signal = Some("auto_backgrounded".into());
            self.track_background(command, &request, terminal, recorder)
        });

        Ok(TerminalRunResult {
            background_task_id,
            combined_output: output.output,
            exit_code,
            truncated: output.truncated,
            signal,
            timed_out,
            output_file: request.output_file,
            total_bytes,
            pid: None,
        })
    }

    async fn run_background(
        &self,
        request: TerminalRunRequest,
    ) -> Result<BackgroundHandle, ComputerError> {
        let command = wrap_command(&request.command)?;
        let terminal = self.create_terminal(command.clone(), &request).await?;
        let recorder = OutputRecorder::new(request.output_file.clone(), request.output_byte_limit);
        recorder.initialize().await;
        let task_id = self.track_background(command, &request, terminal, recorder);

        Ok(BackgroundHandle {
            task_id,
            output_file: request.output_file,
            pid: None,
        })
    }

    async fn get_task(&self, task_id: &str) -> Option<TaskSnapshot> {
        if let Some(task) = self.tasks.lock().unwrap().get(task_id)
            && task.completed
        {
            return Some(task.last_snapshot(task_id));
        }

        let live =
            read_terminal_output(&self.gateway, &self.session_id, &self.terminal_id(task_id)).await;
        let (mut snapshot, limit) = {
            let tasks = self.tasks.lock().unwrap();
            let tracked = tasks.get(task_id);
            // Completion may have raced the output request. The watcher's
            // final snapshot also carries status known only to the wait RPC.
            if let Some(task) = tracked
                && task.completed
            {
                return Some(task.last_snapshot(task_id));
            }
            if let Ok(output) = live {
                let (exit_code, signal) = parse_exit(&output.exit_status);
                return Some(tracked.unwrap_or(&TrackedTask::default()).to_snapshot(
                    task_id,
                    SnapshotOutput {
                        output: output.output,
                        truncated: output.truncated,
                        exit_code,
                        signal,
                    },
                ));
            }
            let task = tracked?;
            (task.last_snapshot(task_id), task.output_byte_limit)
        };
        if let Some(tail) = read_log_tail(&snapshot.output_file, limit).await {
            snapshot.output = tail.text;
            snapshot.truncated = tail.truncated;
        }
        Some(snapshot)
    }

    async fn kill_task(&self, task_id: &str) -> KillOutcome {
        self.kill_task_with_source(task_id, KillSource::ModelTool)
            .await
    }

    async fn kill_task_with_source(&self, task_id: &str, source: KillSource) -> KillOutcome {
        #[derive(Copy, Clone)]
        enum Tracked {
            Running,
            Completed,
            Unknown,
        }
        let tracked = {
            let mut tasks = self.tasks.lock().unwrap();
            match tasks.get_mut(task_id) {
                Some(task) if task.completed => Tracked::Completed,
                Some(task) => {
                    task.explicitly_killed = true;
                    // ModelTool/Teardown suppress auto-wake immediately
                    // (`marks_result_delivered(false)` is true). ClientUi
                    // waits until after the kill RPC so a cancelled waiter
                    // is visible. Setting only `explicitly_killed` here
                    // would let the exit watcher emit TaskCompleted with
                    // `kill_result_delivered` still false.
                    if source.marks_result_delivered(false) {
                        task.kill_result_delivered = true;
                    }
                    if task.live_waiters == 0 {
                        task.block_waited = false;
                    }
                    Tracked::Running
                }
                None => Tracked::Unknown,
            }
        };

        match tracked {
            Tracked::Completed => return KillOutcome::AlreadyExited,
            Tracked::Running => {}
            Tracked::Unknown => {
                let probe = self
                    .gateway
                    .send(acp::TerminalOutputRequest::new(
                        self.session_id.clone(),
                        self.terminal_id(task_id),
                    ))
                    .await;
                match probe {
                    Err(err) if acp_channel_failure(&err).is_none() => {
                        return KillOutcome::NotFound;
                    }
                    Err(_) => {}
                    Ok(output) if output.exit_status.is_some() => {
                        return KillOutcome::AlreadyExited;
                    }
                    Ok(_) => {}
                }
            }
        }

        let outcome = match self
            .gateway
            .send(acp::KillTerminalRequest::new(
                self.session_id.clone(),
                self.terminal_id(task_id),
            ))
            .await
        {
            Ok(_) => KillOutcome::Killed,
            Err(_) => KillOutcome::NotFound,
        };
        // ClientUi: sample waiters after the RPC so a wait cancelled at
        // its own `.await` (Drop of `LiveWaiter`) is not still counted as
        // delivered. ACP has no oneshot list; this is the closest we get
        // to local's `reply.send(...).is_ok()`. ModelTool/Teardown already
        // marked delivered under the first lock.
        if matches!(tracked, Tracked::Running)
            && !source.marks_result_delivered(false)
            && let Ok(mut tasks) = self.tasks.lock()
            && let Some(task) = tasks.get_mut(task_id)
        {
            let any_delivered = task.live_waiters > 0;
            task.kill_result_delivered = any_delivered;
            if !any_delivered {
                task.block_waited = false;
            }
        }
        outcome
    }

    async fn wait_for_completion(
        &self,
        task_id: &str,
        timeout: Option<Duration>,
    ) -> Option<TaskSnapshot> {
        let timeout = timeout.unwrap_or(Duration::from_secs(30));

        enum WaitStart {
            Immediate,
            Block(Option<watch::Receiver<()>>),
            ProbeThenMaybeBlock,
        }
        let start = {
            let mut tasks = self.tasks.lock().unwrap();
            match tasks.get_mut(task_id) {
                Some(task) => {
                    task.block_waited = true;
                    if task.completed {
                        WaitStart::Immediate
                    } else {
                        task.live_waiters = task.live_waiters.saturating_add(1);
                        WaitStart::Block(task.completion.as_ref().map(watch::Sender::subscribe))
                    }
                }
                None => WaitStart::ProbeThenMaybeBlock,
            }
        };
        let completion = match start {
            WaitStart::Immediate => return self.get_task(task_id).await,
            WaitStart::ProbeThenMaybeBlock => {
                // Not tracked as running: one output probe. A dead or unknown
                // terminal must not burn the wait budget on WaitForTerminalExit.
                // Match kill's untracked probe: `get_task` maps every
                // TerminalOutput error to None, so a transport/channel blip
                // on a still-live resumed terminal must not look like
                // not-found. Only a client that answered and disowned the
                // id is a definitive miss.
                let probe = self
                    .gateway
                    .send(acp::TerminalOutputRequest::new(
                        self.session_id.clone(),
                        self.terminal_id(task_id),
                    ))
                    .await;
                match probe {
                    Err(err) if acp_channel_failure(&err).is_none() => return None,
                    Err(_) => {}
                    Ok(output) if output.exit_status.is_some() => {
                        let (exit_code, signal) = parse_exit(&output.exit_status);
                        return Some(TrackedTask::default().to_snapshot(
                            task_id,
                            SnapshotOutput {
                                output: output.output,
                                truncated: output.truncated,
                                exit_code,
                                signal,
                            },
                        ));
                    }
                    Ok(_) => {}
                }
                None
            }
            WaitStart::Block(wait) => wait,
        };
        let mut live_waiter = LiveWaiter {
            tasks: self.tasks.clone(),
            task_id,
            finished: false,
        };

        let wait = async {
            if let Some(mut completion) = completion {
                // The watcher owns the wait RPC and any fallback polling.
                let _ = completion.changed().await;
                return None;
            }
            // Resumed terminals have no local watcher.
            match self.exit_wait(self.terminal_id(task_id)).await {
                Ok(response) => Some(response.exit_status),
                Err(e) => {
                    let completed = self
                        .tasks
                        .lock()
                        .unwrap()
                        .get(task_id)
                        .is_some_and(|t| t.completed);
                    if completed {
                        return None;
                    }
                    tracing::warn!(task_id, error = %e, "gateway error waiting for terminal exit, falling back to polling");
                    poll_for_terminal_exit(
                        &self.gateway,
                        &self.session_id,
                        &self.terminal_id(task_id),
                    )
                    .await
                }
            }
        };
        let exit = match tokio::time::timeout(timeout, wait).await {
            Ok(exit) => exit,
            Err(_) => {
                tracing::debug!(task_id, "timeout waiting for terminal exit");
                if let Some(task) = self.tasks.lock().unwrap().get_mut(task_id) {
                    task.block_waited = false;
                }
                None
            }
        };
        let mut snapshot = self.get_task(task_id).await;
        if let Some(status) = exit {
            let snap =
                snapshot.get_or_insert_with(|| TrackedTask::default().last_snapshot(task_id));
            if !snap.completed {
                (snap.exit_code, snap.signal) = parse_exit(&Some(status));
                snap.completed = true;
                snap.end_time = Some(SystemTime::now());
            }
        }
        live_waiter.finished = true;
        snapshot
    }

    async fn list_tasks(&self) -> Vec<TaskSnapshot> {
        let task_ids: Vec<String> = {
            let tasks = self.tasks.lock().unwrap();
            tasks.keys().cloned().collect()
        };
        let mut snapshots = Vec::new();
        for task_id in task_ids {
            if let Some(snapshot) = self.get_task(&task_id).await {
                snapshots.push(snapshot);
            }
        }
        snapshots
    }

    async fn kill_all_background_tasks(&self) {
        let task_ids: Vec<String> = {
            let tasks = self.tasks.lock().unwrap();
            tasks
                .iter()
                .filter(|(_, t)| !t.completed)
                .map(|(id, _)| id.clone())
                .collect()
        };
        for task_id in task_ids {
            self.kill_task_with_source(&task_id, KillSource::Teardown)
                .await;
        }
    }

    async fn kill_foreground_commands(&self) {
        let session_id = self.session_id.0.to_string();
        crate::kill_and_release_all_for_session(&session_id).await;
    }
}

#[cfg(test)]
#[path = "adapter_tests.rs"]
mod tests;
