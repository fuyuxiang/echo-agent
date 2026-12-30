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

async fn read_frame(mut reader: impl AsyncRead + Unpin) -> io::Result<Vec<u8>> {
    let len = reader.read_u32().await? as usize;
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

async fn exchange(
    executable: &Path,
    script: &Path,
    metadata: &[u8],
    data: &[u8],
) -> Result<Vec<u8>, String> {
    if data.is_empty()
        || data.len() > 50 * 1024 * 1024
        || metadata.is_empty()
        || metadata.len() > 256 * 1024
    {
        return Err("文档或问题为空或超出读取上限".into());
    }
    let executable = crate::office_node::node_compatible_path(executable)?;
    let script = crate::office_node::node_compatible_path(
        &script.canonicalize().map_err(|_| "无法核验内置读取组件")?,
    )?;
    let mut permit = std::ffi::OsString::from("--allow-fs-read=");
    permit.push(&script);
    tokio::time::timeout(DEADLINE, async {
        let _slot = WORKERS.acquire().await.map_err(|_| "文档读取已停止")?;
        let mut child = crate::process_supervisor::background_async_command(executable)
            .env_clear()
            .current_dir(script.parent().ok_or("内置读取组件目录无效")?)
            .args(["--permission", "--no-addons", "--max-old-space-size=384"])
            .arg(permit)
            .arg(format!(
                "--import=data:text/javascript,{}",
                urlencoding::encode(OFFLINE)
            ))
            .arg(script)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .map_err(|_| "无法启动内置读取组件")?;
        let mut stdin = child.stdin.take().ok_or("文档输入不可用")?;
        let stdout = child.stdout.take().ok_or("文档输出不可用")?;
        let send = async move {
            for frame in [metadata, data] {
                stdin.write_u32(frame.len() as u32).await?;
                stdin.write_all(frame).await?;
            }
            stdin.shutdown().await
        };
        let (_, result, status) = tokio::try_join!(send, read_frame(stdout), child.wait())
            .map_err(|_| "内置读取组件返回异常")?;
        if !status.success() {
            return Err("内置读取组件异常退出".to_string());
        }
        Ok(result)
    })
    .await
    .map_err(|_| "本机读取文档超时")?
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

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn frame_limits_are_checked_before_allocation_and_no_trailing_data_is_allowed() {
        for invalid in [
            vec![],
            0u32.to_be_bytes().to_vec(),
            u32::MAX.to_be_bytes().to_vec(),
            vec![0, 0, 0, 3, b'{', b'}'],
            vec![0, 0, 0, 2, b'{', b'}', 0],
        ] {
            assert!(read_frame(&invalid[..]).await.is_err());
        }
        assert_eq!(
            read_frame(&[0, 0, 0, 2, b'{', b'}'][..]).await.unwrap(),
            b"{}"
        );
    }

    #[tokio::test]
    async fn only_scoped_frames_reach_unicode_worker_and_failures_are_bounded() {
        let root = tempfile::tempdir().unwrap();
        let script = root.path().join("只读 测试.mjs");
        let executable = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("resources/office")
            .join(crate::office_node::NODE_RELATIVE);
        std::fs::write(&script,r#"
            import {readFileSync} from 'node:fs'
            const input=readFileSync(0)
            const n=input.readUInt32BE(0)
            if(input.subarray(4,n+4).toString()!=='{}'||input.readUInt32BE(n+4)!==2||process.env.HOME||process.env.PATH||globalThis.fetch) process.exit(9)
            try { readFileSync('/etc/hosts'); process.exit(8) } catch {}
            process.stdout.write(input.subarray(0, n+4))
        "#).unwrap();
        assert_eq!(
            exchange(&executable, &script, b"{}", b"ok").await.unwrap(),
            b"{}"
        );
        for bad in [
            "process.exit(5)",
            "process.stdout.write(Buffer.from([255,255,255,255]));setInterval(()=>{},1000)",
        ] {
            std::fs::write(&script, bad).unwrap();
            assert!(exchange(&executable, &script, b"{}", b"ok").await.is_err());
        }
        std::fs::write(&script, "setInterval(()=>{},1000)").unwrap();
        assert!(tokio::time::timeout(
            std::time::Duration::from_millis(150),
            exchange(&executable, &script, b"{}", b"ok")
        )
        .await
        .is_err());
        assert!(exchange(&executable, &script, b"{}", b"").await.is_err());
    }
}
