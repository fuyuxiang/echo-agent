use std::{future::Future, path::PathBuf};

use crate::computer::types::{ComputerError, TerminalRunRequest};

tokio::task_local! {
    static WORKSPACE: PathBuf;
}

pub async fn with_workspace<T>(root: PathBuf, operation: impl Future<Output = T>) -> T {
    WORKSPACE.scope(root, operation).await
}

#[cfg(target_os = "macos")]
const PROFILE: &str = r#"
    (version 1)
    (deny default)
    (allow process-fork process-exec*)
    (allow process-info* (target same-sandbox))
    (allow signal (target self) (target same-sandbox))
    (allow sysctl-read)
    (allow file-read-metadata)
    (allow file-read*
        (literal "/")
        (subpath (param "WORKSPACE"))
        (subpath "/bin") (subpath "/sbin") (subpath "/usr")
        (subpath "/System") (subpath "/Library/Developer")
        (subpath "/opt/homebrew") (subpath "/dev/fd")
        (literal "/dev/null") (literal "/dev/urandom"))
    (allow file-write* (subpath (param "WORKSPACE")) (literal "/dev/null"))
"#;

pub fn available() -> bool {
    #[cfg(target_os = "macos")]
    {
        static AVAILABLE: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
        *AVAILABLE.get_or_init(|| {
            std::process::Command::new("/usr/bin/sandbox-exec")
                .args([
                    "-D",
                    "WORKSPACE=/nonexistent",
                    "-p",
                    PROFILE,
                    "/bin/bash",
                    "--noprofile",
                    "--norc",
                    "-c",
                    ":",
                ])
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .is_ok_and(|status| status.success())
        })
    }
    #[cfg(not(target_os = "macos"))]
    false
}

pub(super) fn apply(request: &mut TerminalRunRequest) -> Result<(), ComputerError> {
    let Ok(root) = WORKSPACE.try_with(Clone::clone) else {
        return Ok(());
    };
    scoped_command(request, root)
}

#[cfg(not(target_os = "macos"))]
fn scoped_command(_: &mut TerminalRunRequest, _: PathBuf) -> Result<(), ComputerError> {
    Err(ComputerError::io(
        "当前平台无法隔离终端命令，请先批准该命令",
    ))
}

#[cfg(target_os = "macos")]
fn scoped_command(request: &mut TerminalRunRequest, root: PathBuf) -> Result<(), ComputerError> {
    if !available() {
        return Err(ComputerError::io("终端沙箱不可用，请先批准该命令"));
    }
    let root = root
        .canonicalize()
        .map_err(|err| ComputerError::io(err.to_string()))?;
    let cwd = request
        .working_directory
        .canonicalize()
        .map_err(|err| ComputerError::io(err.to_string()))?;
    if !cwd.starts_with(&root) {
        return Err(ComputerError::io("终端工作目录超出已授权的工作区"));
    }
    let root = root
        .to_str()
        .ok_or_else(|| ComputerError::io("终端工作区路径编码无效"))?;
    let quote = |value: &str| format!("'{}'", value.replace('\'', "'\\''"));
    let command = format!(
        "/usr/bin/sandbox-exec -D {} -p {} /bin/bash --noprofile --norc -c {}",
        quote(&format!("WORKSPACE={root}")),
        quote(PROFILE),
        quote(&request.command),
    );
    let original = std::mem::replace(&mut request.command, command);
    request.display_command.get_or_insert(original);
    request.working_directory = cwd;
    Ok(())
}
