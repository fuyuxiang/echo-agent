//! Only host-authorized snapshots cross this boundary. The reader has no file/path IPC.
use std::{io, path::Path, process::Stdio, time::Duration};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};

const OUTPUT_LIMIT: usize = 16 * 1024 * 1024;
const DEADLINE: Duration = Duration::from_secs(30);
static WORKERS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);

// Node 22's permission model covers files, children and native addons, but
// does not yet restrict network APIs. Deny network imports before loading
// the bundled JS, including CommonJS imports from parser dependencies.
const OFFLINE: &str = r#"
import {registerHooks} from 'node:module';
for (const k of ['fetch', 'WebSocket', 'EventSource']) delete globalThis[k];
registerHooks({resolve(id,ctx,next) {
    if (/^(?:node:)?(?:net|tls|dgram|dns|http|http2|https|_http\w*|_tls\w*|inspector|cluster|undici)(?:\/|$)/.test(id)) throw Error('offline');
    return next(id,ctx);
}});
"#;

async fn read_frame(
    mut reader: impl AsyncRead + Unpin,
    declared: &mut Option<usize>,
) -> io::Result<Vec<u8>> {
    let len = reader.read_u32().await? as usize;
    *declared = Some(len);
    if !(1..=OUTPUT_LIMIT).contains(&len) {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut data = vec![0; len];
    reader.read_exact(&mut data).await?;
    if reader.read(&mut [0]).await? != 0 {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(data)
}

fn check_lengths(metadata: usize, data: usize) -> Result<(), String> {
    if !(1..=50 * 1024 * 1024).contains(&data) || !(1..=256 * 1024).contains(&metadata) {
        return Err("文档或问题为空或超出读取上限".into());
    }
    Ok(())
}

// Drain even a noisy child so stderr cannot block stdout. Real document
// requests only report allowlisted categories.
async fn stderr_category(
    mut stderr: impl AsyncRead + Unpin,
    observe_stderr: impl FnOnce(&str),
) -> &'static str {
    let mut prefix = Vec::new();
    if (&mut stderr)
        .take(4096)
        .read_to_end(&mut prefix)
        .await
        .is_err()
    {
        return "unreadable";
    }
    let _ = tokio::io::copy(&mut stderr, &mut tokio::io::sink()).await;
    if prefix.is_empty() {
        return "empty";
    }
    let text = String::from_utf8_lossy(&prefix);
    observe_stderr(&text);
    [
        "ERR_ACCESS_DENIED",
        "ERR_MODULE_NOT_FOUND",
        "ERR_INVALID_FILE_URL_PATH",
        "ERR_INVALID_ARG_TYPE",
        "ERR_STREAM_PREMATURE_CLOSE",
        "MODULE_NOT_FOUND",
        "EISDIR",
        "ENOENT",
        "ENAMETOOLONG",
        "EINVAL",
        "EAGAIN",
        "EBADF",
        "EIO",
        "EPIPE",
        "EPERM",
        "EACCES",
        "offline",
    ]
    .into_iter()
    .find(|code| text.contains(code))
    .unwrap_or("other")
}

async fn exchange(
    executable: &Path,
    script: &Path,
    metadata: &[u8],
    data: &[u8],
) -> Result<Vec<u8>, String> {
    exchange_with_stderr(executable, script, metadata, data, |_| {}).await
}

async fn exchange_with_stderr(
    executable: &Path,
    script: &Path,
    metadata: &[u8],
    data: &[u8],
    observe_stderr: impl FnOnce(&str),
) -> Result<Vec<u8>, String> {
    check_lengths(metadata.len(), data.len())?;
    let failure = |stage: &str,
                   exit: Option<i32>,
                   category: &str,
                   output: Option<usize>,
                   kind: Option<io::ErrorKind>| {
        // Report allowlisted labels and lengths only. System errors can include
        // user profile paths and JavaScript exceptions can include document text.
        tracing::warn!(
            stage,
            ?exit,
            category,
            ?kind,
            metadata_bytes = metadata.len(),
            input_bytes = data.len(),
            ?output,
            "Office reader failed"
        );
        format!(
            "内置读取组件失败 (stage={stage}, exit={exit:?}, category={category}, io={kind:?}, metadata={}, input={}, output={output:?})",
            metadata.len(),
            data.len()
        )
    };
    let executable = crate::office_node::node_compatible_path(executable)
        .map_err(|_| failure("resolve-node", None, "unsupported_path", None, None))?;
    let canonical = script.canonicalize().map_err(|error| {
        failure(
            "resolve-script",
            None,
            "filesystem",
            None,
            Some(error.kind()),
        )
    })?;
    let script = crate::office_node::node_compatible_path(&canonical)
        .map_err(|_| failure("resolve-script", None, "unsupported_path", None, None))?;
    let mut permit = std::ffi::OsString::from("--allow-fs-read=");
    permit.push(&script);
    tokio::time::timeout(DEADLINE, async {
        let _slot = WORKERS.acquire().await.map_err(|_| "文档读取已停止")?;
        let mut command = crate::process_supervisor::background_async_command(executable);
        command.env_clear();
        #[cfg(windows)]
        {
            // Node needs SystemRoot at startup. CreateProcessW also limits the
            // working directory even when the absolute script path can be long.
            let system_root = std::env::var_os("SystemRoot")
                .or_else(|| std::env::var_os("WINDIR"))
                .ok_or("无法定位 Windows 系统目录")?;
            command
                .env("SystemRoot", &system_root)
                .current_dir(&system_root);
        }
        #[cfg(not(windows))]
        command.current_dir(script.parent().ok_or("内置读取组件目录无效")?);
        let mut child = command
            .args(["--permission", "--no-addons", "--max-old-space-size=384"])
            .arg(permit)
            .arg(format!(
                "--import=data:text/javascript,{}",
                urlencoding::encode(OFFLINE)
            ))
            .arg(script)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|error| failure("spawn", None, "process", None, Some(error.kind())))?;
        let stderr = child.stderr.take().ok_or("文档诊断不可用")?;
        let mut stdin = child.stdin.take().ok_or("文档输入不可用")?;
        let stdout = child.stdout.take().ok_or("文档输出不可用")?;
        let send = async move {
            for frame in [metadata, data] {
                stdin.write_u32(frame.len() as u32).await?;
                stdin.write_all(frame).await?;
            }
            stdin.shutdown().await
        };
        let mut declared = None;
        let transfer = async {
            let result = tokio::try_join!(
                async { send.await.map_err(|error| ("write", error.kind())) },
                async {
                    read_frame(stdout, &mut declared)
                        .await
                        .map_err(|error| ("read", error.kind()))
                },
            );
            if result.is_err() {
                // Preserve the exit code of a startup failure, but do not let a
                // malformed header keep a worker slot occupied for 30 seconds.
                match tokio::time::timeout(Duration::from_millis(250), child.wait()).await {
                    Ok(status) => return (result, status),
                    Err(_) => {
                        let _ = child.start_kill();
                    }
                }
            }
            (result, child.wait().await)
        };
        let ((result, status), category) =
            tokio::join!(transfer, stderr_category(stderr, observe_stderr));
        let status = status
            .map_err(|error| failure("wait", None, category, declared, Some(error.kind())))?;
        let (_, output) = result.map_err(|(stage, kind)| {
            failure(stage, status.code(), category, declared, Some(kind))
        })?;
        if !status.success() {
            return Err(failure("exit", status.code(), category, declared, None));
        }
        Ok(output)
    })
    .await
    .map_err(|_| {
        failure(
            "timeout",
            None,
            "deadline",
            None,
            Some(io::ErrorKind::TimedOut),
        )
    })?
}

pub(crate) async fn read(
    app: &tauri::AppHandle,
    metadata: &serde_json::Value,
    bytes: &[u8],
) -> Result<Vec<u8>, String> {
    let locate = |file| {
        crate::document_export::office_resource(app, file).map_err(|_| "缺少内置文档读取组件")
    };
    exchange(
        &locate(crate::office_node::NODE_RELATIVE)?,
        &locate("reader.mjs")?,
        &serde_json::to_vec(metadata).map_err(|_| "无法准备文档读取请求")?,
        bytes,
    )
    .await
}

fn validation_metadata() -> serde_json::Value {
    serde_json::json!({"name":"校验 样例.txt","question":"第2行","mode":"auto","maxImages":0,
        "render":false,"full":false,"multiFile":false})
}

fn validate_sample(output: &[u8]) -> Result<(), String> {
    let result: serde_json::Value =
        serde_json::from_slice(output).map_err(|_| "内置读取组件验证响应无效")?;
    if result["parts"][0]["text"] != "第2行 OK" || result.to_string().contains("PRIVATE") {
        return Err("内置读取组件范围验证失败".into());
    }
    Ok(())
}

pub(crate) async fn validate_installed(office: &Path) -> Result<(), String> {
    let result = exchange(
        &office.join(crate::office_node::NODE_RELATIVE),
        &office.join("reader.mjs"),
        validation_metadata().to_string().as_bytes(),
        b"PRIVATE\nOK",
    )
    .await?;
    validate_sample(&result)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn report_synthetic_stderr(text: &str) {
        // Node can print a long C++ signature before the actual assertion.
        // These callers only send generated fixtures.
        let diagnostic = text
            .lines()
            .find(|line| line.contains("Assertion failed") || line.contains("FATAL ERROR"))
            .unwrap_or(text.trim());
        let prefix: String = diagnostic.chars().take(450).collect();
        if !prefix.is_empty() {
            eprintln!("Synthetic Office worker stderr: {prefix}");
        }
    }

    #[tokio::test]
    async fn frame_limits_are_checked_before_allocation_and_no_trailing_data_is_allowed() {
        for invalid in [
            vec![],
            0u32.to_be_bytes().to_vec(),
            u32::MAX.to_be_bytes().to_vec(),
            vec![0, 0, 0, 3, b'{', b'}'],
            vec![0, 0, 0, 2, b'{', b'}', 0],
        ] {
            assert!(read_frame(&invalid[..], &mut None).await.is_err());
        }
        assert_eq!(
            read_frame(&[0, 0, 0, 2, b'{', b'}'][..], &mut None)
                .await
                .unwrap(),
            b"{}"
        );
    }

    #[test]
    fn input_limits_apply_before_resolving_any_executable() {
        assert!(check_lengths(256 * 1024, 50 * 1024 * 1024).is_ok());
        for (meta, data) in [
            (0, 1),
            (1, 0),
            (256 * 1024 + 1, 1),
            (1, 50 * 1024 * 1024 + 1),
        ] {
            assert!(check_lengths(meta, data).is_err());
        }
    }

    #[tokio::test]
    async fn stalled_frame_times_out_and_diagnostics_never_echo_private_text() {
        let (_writer, reader) = tokio::io::duplex(1);
        assert!(
            tokio::time::timeout(Duration::from_millis(25), read_frame(reader, &mut None))
                .await
                .is_err()
        );
        assert_eq!(
            stderr_category(&b"private ERR_ACCESS_DENIED secret"[..], |_| {}).await,
            "ERR_ACCESS_DENIED"
        );
        let mut noise = vec![b'x'; 100_000];
        noise.extend_from_slice(b"ERR_ACCESS_DENIED private");
        assert_eq!(stderr_category(&noise[..], |_| {}).await, "other");
    }

    #[tokio::test]
    async fn missing_reader_reports_io_kind_without_user_paths() {
        let root = tempfile::tempdir().unwrap();
        let script = root.path().join("private-profile-私密文件.mjs");
        let error = exchange(&script, &script, b"{}", b"secret")
            .await
            .unwrap_err();
        assert!(error.contains("stage=resolve-script") && error.contains("NotFound"));
        for forbidden in ["private-profile", "私密文件", "secret"] {
            assert!(!error.contains(forbidden));
        }
        assert_eq!(
            stderr_category(&b"private EBADF text"[..], |_| {}).await,
            "EBADF"
        );
    }

    fn resources() -> std::path::PathBuf {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/office");
        for file in [
            crate::office_node::NODE_RELATIVE,
            "reader.mjs",
            "manifest.json",
        ] {
            assert!(
                root.join(file).is_file(),
                "Missing {file}. Run pnpm test:rust to prepare the matching Office runtime."
            );
        }
        root
    }

    #[tokio::test]
    async fn only_scoped_frames_reach_unicode_worker_and_failures_are_bounded() {
        let root = tempfile::tempdir().unwrap();
        let script = root.path().join("只读 测试.mjs");
        let executable = resources().join(crate::office_node::NODE_RELATIVE);
        std::fs::write(root.path().join("private.txt"), "forbidden").unwrap();
        // Match the production reader's asynchronous input, and require an
        // actual permission denial on an existing sibling.
        std::fs::write(&script,r#"
            import {readFileSync} from 'node:fs'
            const chunks = []
            for await (const chunk of process.stdin) chunks.push(chunk)
            const input = Buffer.concat(chunks)
            const n=input.readUInt32BE(0)
            if(input.subarray(4,n+4).toString()!=='{}'||input.readUInt32BE(n+4)!==2||process.env.HOME||process.env.PATH||globalThis.fetch) process.exit(9)
            if (process.platform === 'win32' && !process.env.SystemRoot) process.exit(10)
            try { readFileSync(new URL('./private.txt',import.meta.url)); process.exit(8) }
            catch (error) { if (error.code !== 'ERR_ACCESS_DENIED') throw error }
            try { await import('node:net'); process.exit(7) }
            catch (error) { if (error.message !== 'offline') throw error }
            process.stdout.write(input.subarray(0, n+4))
        "#).unwrap();
        assert_eq!(
            exchange_with_stderr(&executable, &script, b"{}", b"ok", report_synthetic_stderr)
                .await
                .unwrap(),
            b"{}"
        );
        std::fs::write(
            &script,
            "process.stderr.write('private EISDIR', () => process.exit(5))",
        )
        .unwrap();
        let error = exchange(&executable, &script, b"{}", b"ok")
            .await
            .unwrap_err();
        assert!(
            error.contains("exit=Some(5)")
                && error.contains("category=EISDIR")
                && !error.contains("private"),
            "{error}"
        );
        std::fs::write(
            &script,
            "process.stdout.write(Buffer.from([255,255,255,255]));setInterval(()=>{},1000)",
        )
        .unwrap();
        let error = exchange(&executable, &script, b"{}", b"ok")
            .await
            .unwrap_err();
        assert!(
            error.contains("output=Some(4294967295)") && error.contains("InvalidData"),
            "{error}"
        );
        std::fs::write(&script, "setInterval(()=>{},1000)").unwrap();
        assert!(tokio::time::timeout(
            Duration::from_millis(150),
            exchange(&executable, &script, b"{}", b"ok")
        )
        .await
        .is_err());
    }

    #[tokio::test]
    async fn prepared_reader_parses_scoped_text_from_unicode_paths() {
        let root = tempfile::tempdir().unwrap();
        let resources = resources();
        let executable = resources.join(crate::office_node::NODE_RELATIVE);
        let mut paths = vec![root.path().join("中文 读取")];
        if cfg!(windows) && std::env::var("ECHO_VALIDATE_LONG_PATHS").as_deref() == Ok("1") {
            let long_path = root
                .path()
                .join("中文 路径".repeat(30))
                .join("读取 测试".repeat(30));
            assert!(long_path.to_string_lossy().encode_utf16().count() > 260);
            paths.push(long_path);
        }
        for path in paths {
            std::fs::create_dir_all(&path).unwrap();
            let script = path.join("受限 读取.mjs");
            std::fs::copy(resources.join("reader.mjs"), &script).unwrap();
            let result = exchange_with_stderr(
                &executable,
                &script,
                validation_metadata().to_string().as_bytes(),
                b"PRIVATE\nOK",
                report_synthetic_stderr,
            )
            .await
            .unwrap();
            validate_sample(&result).unwrap();
        }
    }
}
