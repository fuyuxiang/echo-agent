//! Only the private reader's preflighted Office snapshots may enter this module.
use crate::provider_text::media::Image;
use std::path::Path;

#[path = "document_scratch.rs"]
pub(crate) mod scratch;

const UNAVAILABLE: &str = "本机尚未验证隔离渲染环境，未核对版式。";

pub(crate) fn ready(name: &str) -> bool {
    backend(name).is_some()
}

#[cfg(target_os = "macos")]
const OFFICE: &str = "Contents/MacOS/soffice";

#[cfg(target_os = "macos")]
fn managed_office() -> Option<std::path::PathBuf> {
    let path = dirs::home_dir()?.join(
        "Library/Application Support/com.echoagent.desktop/renderers/LibreOffice-26.8.0.0.app",
    );
    (path.canonicalize().ok()? == path && path.join(OFFICE).is_file()).then_some(path)
}

fn backend(name: &str) -> Option<std::path::PathBuf> {
    // Never substitute PATH, a file association, or another Office installation.
    if !cfg!(all(target_os = "macos", target_arch = "aarch64"))
        || !Path::new("/usr/bin/sandbox-exec").is_file()
    {
        return None;
    }
    match Path::new(name).extension()?.to_ascii_lowercase().to_str()? {
        "pdf" => {}
        #[cfg(target_os = "macos")]
        "pptx" | "docx" => {
            managed_office()?;
        }
        _ => return None,
    }
    std::env::current_exe().ok()?.canonicalize().ok()
}

#[derive(Clone, Copy)]
pub(crate) struct WordCheck<'a> {
    pub text: &'a str,
    pub prefix: bool,
    pub text_only: bool,
}

pub(crate) struct Rendered {
    pub images: Vec<Image>,
    pub text: Vec<(u32, String)>,
    pub count: u32,
}

pub(crate) async fn render(
    bytes: &[u8],
    name: &str,
    pages: &[u32],
    visible_count: Option<u32>,
    word: Option<WordCheck<'_>>,
) -> Result<Rendered, String> {
    let root = backend(name).ok_or(UNAVAILABLE)?;
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        let kind = Path::new(name)
            .extension()
            .unwrap_or_default()
            .to_ascii_lowercase();
        isolated::run(
            &root,
            bytes,
            &kind.to_string_lossy(),
            pages,
            visible_count,
            word,
        )
        .await
        .map_err(|e| {
            match e.kind() {
                std::io::ErrorKind::TimedOut => "本机整页转换超时，请减少页数后重试。",
                std::io::ErrorKind::WouldBlock => "本机转换器正在使用，请稍后重试。",
                std::io::ErrorKind::InvalidInput => "页码或文件大小超出本机整页转换上限。",
                std::io::ErrorKind::PermissionDenied => {
                    "本机渲染器签名或版本校验失败，请重新安装受管理的转换器。"
                }
                std::io::ErrorKind::NotFound => "未找到通过校验的转换器或中文字体，请检查安装包。",
                std::io::ErrorKind::OutOfMemory => "本机渲染内存超限，请拆分文件。",
                std::io::ErrorKind::InvalidData => "本机渲染结果或页数未通过校验，未核对整页。",
                _ => "本机隔离转换未完成，请检查安装包或提供定稿 PDF。",
            }
            .into()
        })
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = (root, bytes, pages, visible_count, word);
        Err(UNAVAILABLE.into())
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
mod isolated {
    use super::*;
    use base64::{engine::general_purpose::STANDARD, Engine};
    use std::{
        io::{self, Read},
        os::unix::fs::OpenOptionsExt,
        process::Stdio,
        time::Duration,
    };
    use tokio::{process::Command, sync::Semaphore, time::timeout};

    static SLOT: Semaphore = Semaphore::const_new(1);
    const MIB: usize = 1024 * 1024;

    fn require(condition: bool) -> io::Result<()> {
        if condition {
            Ok(())
        } else {
            Err(io::ErrorKind::InvalidData.into())
        }
    }

    #[cfg(target_os = "macos")]
    fn sandbox(root: &Path, work: &Path, binary: &str) -> Command {
        let mut cmd = Command::new("/usr/bin/sandbox-exec");
        let executable = root.join(binary);
        let tools = if binary == OFFICE { root } else { &executable };
        let source = if binary != OFFICE {
            "input.pdf"
        } else if work.join("input.pptx").is_file() {
            "input.pptx"
        } else {
            "input.docx"
        };
        cmd.arg("-D")
            .arg(format!("tools={}", tools.display()))
            .arg("-D")
            .arg(format!("binary={}", executable.display()))
            .arg("-D")
            .arg(format!("source={}", work.join(source).display()))
            .arg("-D")
            .arg(format!("work={}", work.display()))
            .arg("-p")
            .arg(include_str!("document-render.sb"))
            .arg(executable);
        cmd
    }

    #[cfg(target_os = "linux")]
    fn sandbox(root: &Path, work: &Path, binary: &str) -> Command {
        let mut cmd = Command::new("/usr/bin/bwrap");
        cmd.args([
            "--unshare-all",
            "--die-with-parent",
            "--new-session",
            "--ro-bind",
            "/usr",
            "/usr",
            "--ro-bind",
            "/lib",
            "/lib",
            "--ro-bind-try",
            "/lib64",
            "/lib64",
            "--ro-bind",
            "/etc/fonts",
            "/etc/fonts",
            "--dev",
            "/dev",
            "--proc",
            "/proc",
            "--tmpfs",
            "/tmp",
            "--ro-bind",
        ])
        .arg(root)
        .args(["/tools", "--bind"])
        .arg(work)
        .args(["/work", "--chdir", "/work", "--"])
        .arg(Path::new("/tools").join(binary));
        cmd
    }

    // Drop kills the whole child group on abort, including a hanging soffice.bin.
    struct Group(i32);
    impl Drop for Group {
        fn drop(&mut self) {
            unsafe {
                libc::kill(-self.0, libc::SIGKILL);
            }
        }
    }

    async fn execute(root: &Path, work: &Path, binary: &str, args: &[&str]) -> io::Result<()> {
        let home = if cfg!(target_os = "linux") {
            Path::new("/work")
        } else {
            work
        };
        let mut cmd = sandbox(root, work, binary);
        cmd.env_clear();
        #[cfg(target_os = "macos")]
        if binary == OFFICE {
            let profile = url::Url::from_directory_path(home.join("profile"))
                .map_err(|_| io::ErrorKind::InvalidInput)?;
            cmd.arg(format!("-env:UserInstallation={profile}"))
                .env("FONTCONFIG_FILE", work.join("fonts.conf"));
        }
        cmd.args(args)
            .current_dir(work)
            .env("HOME", home)
            .env("TMPDIR", home)
            .env("LANG", "C.UTF-8")
            .env("SAL_USE_VCLPLUGIN", "svp")
            .env("PATH", "/usr/bin:/bin")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .process_group(0)
            .kill_on_drop(true);
        unsafe {
            cmd.pre_exec(|| {
                let cap = (32 * MIB) as libc::rlim_t;
                if libc::setrlimit(
                    libc::RLIMIT_FSIZE,
                    &libc::rlimit {
                        rlim_cur: cap,
                        rlim_max: cap,
                    },
                ) < 0
                {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let mut child = cmd.spawn()?;
        let _guard = Group(child.id().ok_or(io::ErrorKind::Interrupted)? as i32);
        #[cfg(target_os = "macos")]
        loop {
            if let Some(status) = child.try_wait()? {
                return if status.success() {
                    Ok(())
                } else {
                    Err(io::Error::other("converter failed"))
                };
            }
            // macOS ignores RLIMIT_AS for many allocations. Poll the actual resident set.
            let mut info = std::mem::MaybeUninit::<libc::proc_taskinfo>::uninit();
            let len = std::mem::size_of_val(&info) as i32;
            let read = unsafe {
                libc::proc_pidinfo(
                    _guard.0,
                    libc::PROC_PIDTASKINFO,
                    0,
                    info.as_mut_ptr().cast(),
                    len,
                )
            };
            if read == len && unsafe { info.assume_init() }.pti_resident_size > 768 * MIB as u64 {
                return Err(io::ErrorKind::OutOfMemory.into());
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        #[cfg(target_os = "linux")]
        require(child.wait().await?.success())
    }

    fn read(file: &Path, limit: usize) -> io::Result<Vec<u8>> {
        let f = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(file)?;
        let meta = f.metadata()?;
        require(meta.is_file() && meta.len() <= limit as u64)?;
        let mut buf = Vec::new();
        f.take(limit as u64 + 1).read_to_end(&mut buf)?;
        require(!buf.is_empty() && buf.len() <= limit)?;
        Ok(buf)
    }

    #[cfg(target_os = "macos")]
    async fn prepare_office(app: &Path, work: &Path) -> io::Result<std::path::PathBuf> {
        use sha2::{Digest, Sha256};
        let root = managed_office().ok_or(io::ErrorKind::NotFound)?;
        let status = Command::new("/usr/bin/codesign")
            .env_clear()
            .args(["--verify", "--strict", "--deep"])
            .arg(format!(
                "-R={}",
                include_str!("document-office.requirement").trim()
            ))
            .arg(&root)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .status()
            .await?;
        if !status.success() {
            return Err(io::ErrorKind::PermissionDenied.into());
        }

        let bin = app.parent().ok_or(io::ErrorKind::NotFound)?;
        let resources = if bin.ends_with("MacOS") {
            bin.join("../Resources")
        } else {
            bin.to_owned()
        };
        let font = read(
            &resources.join("office/fonts/NotoSansCJKsc-Regular.otf"),
            17 * MIB,
        )?;
        if format!("{:x}", Sha256::digest(&font))
            != "2c76254f6fc379fddfce0a7e84fb5385bb135d3e399294f6eeb6680d0365b74b"
        {
            return Err(io::ErrorKind::NotFound.into());
        }
        std::fs::create_dir(work.join("fonts"))?;
        std::fs::write(work.join("fonts/NotoSansCJKsc-Regular.otf"), font)?;
        std::fs::write(
            work.join("fonts.conf"),
            r#"<fontconfig><dir prefix="relative">fonts</dir>
            <cachedir prefix="xdg">fontconfig</cachedir></fontconfig>"#,
        )?;
        std::fs::create_dir_all(work.join("profile/user"))?;
        std::fs::write(
            work.join("profile/user/registrymodifications.xcu"),
            r#"
            <oor:items xmlns:oor="http://openoffice.org/2001/registry">
              <item oor:path="/org.openoffice.Office.Common/Security/Scripting">
                <prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop>
                <prop oor:name="DisableMacrosExecution" oor:op="fuse"><value>true</value></prop>
              </item>
            </oor:items>"#,
        )?;
        Ok(root)
    }

    fn same_word_pages(source: &str, rendered: &str) -> bool {
        let compact = |s: &str| s.split_whitespace().collect::<String>();
        if compact(source) != compact(rendered) {
            return false;
        }
        let Some(body) = rendered.strip_suffix('\x0c') else {
            return false;
        };
        let mut pages = body.split('\x0c');
        for part in source.split('\x0c') {
            let length = compact(part).len();
            let mut seen = 0;
            loop {
                let Some(page) = pages.next() else {
                    return false;
                };
                seen += compact(page).len();
                if seen >= length {
                    break;
                }
            }
            if seen != length {
                return false;
            }
        }
        true
    }

    pub(super) async fn run(
        root: &Path,
        bytes: &[u8],
        kind: &str,
        pages: &[u32],
        visible_count: Option<u32>,
        word: Option<WordCheck<'_>>,
    ) -> io::Result<Rendered> {
        if bytes.is_empty() || bytes.len() > 5 * MIB || !(1..=12).contains(&pages.len()) {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        require(
            pages
                .iter()
                .enumerate()
                .all(|(i, p)| *p > 0 && !pages[..i].contains(p)),
        )?;
        let _slot = SLOT.try_acquire().map_err(|_| io::ErrorKind::WouldBlock)?;
        let dir = scratch::Scratch::new()?;
        let work = dir.path().canonicalize()?;
        let work = work.as_path();
        timeout(Duration::from_secs(25), async {
            let write_snapshot = |name: &str| {
                use std::io::Write;
                std::fs::OpenOptions::new().write(true).create_new(true).mode(0o400)
                    .open(work.join(name))?.write_all(bytes)
            };
            match kind {
                "pdf" if bytes.starts_with(b"%PDF-") => write_snapshot("input.pdf")?,
                #[cfg(target_os = "macos")]
                "docx" | "pptx" if bytes.starts_with(b"PK\x03\x04") => {
                    let (source, export) = if kind == "docx" {
                        require(word.is_some_and(|w| !w.text.trim().is_empty()))?;
                        ("input.docx", r#"pdf:writer_pdf_Export:{"ExportNotes":{"type":"boolean","value":"false"}}"#)
                    } else {
                        require(visible_count.is_some())?;
                        ("input.pptx", r#"pdf:impress_pdf_Export:{"ExportHiddenSlides":{"type":"boolean","value":"false"},"ExportNotesPages":{"type":"boolean","value":"false"}}"#)
                    };
                    write_snapshot(source)?;
                    let office = prepare_office(root, work).await?;
                    execute(&office, work, OFFICE, &["--headless", "--norestore", "--nodefault",
                        "--nofirststartwizard", "--convert-to", export, "--outdir", ".", source]).await?;
                }
                _ => return Err(io::ErrorKind::InvalidInput.into())
            }
            require(read(&work.join("input.pdf"), 32 * MIB)?.starts_with(b"%PDF-"))?;
            let numbers: Vec<_> = pages.iter().map(u32::to_string).collect();
            let mut args = vec!["--echo-document-pdf"];
            require(word.is_some() == (kind == "docx"))?;
            if let Some(w) = word {
                args.push(if w.text_only { "--word-text" } else { "--word" });
            }
            args.extend(numbers.iter().map(String::as_str));
            let binary = root.file_name().and_then(|s| s.to_str()).ok_or(io::ErrorKind::InvalidInput)?;
            execute(root.parent().ok_or(io::ErrorKind::InvalidInput)?, work, binary, &args).await?;
            let extracted = read(&work.join("pages.txt"), 3 * MIB)?;
            let body = std::str::from_utf8(&extracted).map_err(|_| io::ErrorKind::InvalidData)?;
            let count = body.matches('\x0c').count() as u32;
            // For a Word preview the final page count only becomes known after conversion.
            // Truncate a prefix to that count. Never substitute a page for a missing selection.
            let pages = if word.is_some_and(|w| w.prefix) {
                require(pages.iter().copied().eq(1..=pages.len() as u32))?;
                &pages[..pages.len().min(count as usize)]
            } else {
                pages
            };
            require(count > 0 && pages.iter().all(|p| *p <= count))?;
            let mut output = Rendered { images: Vec::new(), text: Vec::new(), count };
            if let Some(w) = word {
                require(same_word_pages(w.text, body))?;
                if !w.prefix {
                    let rendered: Vec<_> = body.split('\x0c').collect();
                    output.text = pages.iter().map(|p| (*p, rendered[*p as usize - 1].to_owned())).collect();
                }
                if w.text_only { return Ok(output); }
            } else {
                require(visible_count == Some(count))?;
            }
            let mut size = 0;
            for page in pages {
                let path = work.join(format!("page-{page}.png"));
                let png = read(&path, 5 * MIB)?;
                std::fs::remove_file(&path)?;
                size += png.len();
                require(size <= 12 * MIB && png.starts_with(b"\x89PNG\r\n\x1a\n"))?;
                let dimensions = image::ImageReader::new(std::io::Cursor::new(&png)).with_guessed_format()?
                    .into_dimensions().map_err(|_| io::ErrorKind::InvalidData)?;
                require([dimensions.0, dimensions.1].iter().all(|n| (1..=1600).contains(n)))?;
                output.images.push(Image { mime: "image/png", data: STANDARD.encode(png) });
            }
            Ok(output)
        }).await?
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        #[test]
        fn respects_manual_breaks_even_when_all_visible_characters_match() {
            assert!(same_word_pages("AB\x0cCD", "A\x0cB\x0cCD\x0c"));
            assert!(!same_word_pages("AB\x0cCD", "ABC\x0cD\x0c"));
            assert!(!same_word_pages("AB\x0cCD", "ABCD\x0c"));
        }

        #[test]
        fn refuses_symlinks_and_oversized_output() {
            let dir = tempfile::tempdir().unwrap();
            let file = dir.path().join("result");
            let link = dir.path().join("link");
            std::fs::write(&file, b"ok").unwrap();
            std::os::unix::fs::symlink(&file, &link).unwrap();
            assert!(read(&link, 2).is_err());
            assert!(read(&file, 1).is_err());
            assert_eq!(read(&file, 2).unwrap(), b"ok");
        }

        #[cfg(target_os = "macos")]
        #[tokio::test]
        async fn system_sandbox_denies_reads_outside_the_work_directory() {
            let tmp = tempfile::tempdir().unwrap();
            let parent = tmp.path().canonicalize().unwrap();
            let work = parent.join("work");
            std::fs::create_dir(&work).unwrap();
            std::fs::write(work.join("public"), "permitted").unwrap();
            std::fs::write(parent.join("secret"), "forbidden").unwrap();
            std::fs::write(work.join("input.pdf"), "read-only").unwrap();
            assert!(
                execute(Path::new("/usr/bin"), &work, "touch", &["input.pdf"])
                    .await
                    .is_err()
            );
            assert!(
                execute(Path::new("/usr/bin"), &work, "touch", &["../outside"])
                    .await
                    .is_err()
            );
            assert!(!parent.join("outside").exists());
            let root = Path::new("/usr/bin");
            execute(root, &work, "wc", &["-c", "public"]).await.unwrap();
            assert!(execute(root, &work, "wc", &["-c", "../secret"])
                .await
                .is_err());
        }

        #[cfg(target_os = "macos")]
        #[tokio::test]
        async fn system_sandbox_cannot_connect_even_to_a_loopback_listener() {
            let tmp = tempfile::tempdir().unwrap();
            let work = tmp.path().canonicalize().unwrap();
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port().to_string();
            let result = execute(
                Path::new("/usr/bin"),
                &work,
                "nc",
                &["-z", "-w", "1", "127.0.0.1", &port],
            )
            .await;
            assert!(result.is_err());
        }

        // Offline release test. The test-only root must contain the candidate
        // installation's tools. No environment override exists in production.
        #[tokio::test]
        #[ignore = "requires candidate renderer and synthetic offline fixtures"]
        async fn offline_raster() {
            let root = std::env::var("ECHO_TEST_RENDER_ROOT").unwrap();
            let pdf = std::fs::read(std::env::var("ECHO_TEST_RENDER_PDF").unwrap()).unwrap();
            let root = Path::new(&root);
            assert!(run(root, &pdf, "pdf", &[1], Some(1), None).await.is_err());
            let pages = run(root, &pdf, "pdf", &[2], Some(2), None).await.unwrap();
            assert_eq!(pages.images.len(), 1);
            let bytes = STANDARD.decode(&pages.images[0].data).unwrap();
            let image = image::load_from_memory(&bytes).unwrap().into_rgb8();
            let center = image.get_pixel(image.width() / 2, image.height() / 2);
            assert!(center.0.iter().all(|&c| c < 120));
            assert!(image.get_pixel(5, 5).0.iter().all(|&c| c > 190));
            assert!(run(root, &pdf, "pdf", &[2, 2], Some(2), None)
                .await
                .is_err());
            assert!(run(root, &pdf, "pdf", &[3], Some(2), None).await.is_err());
            assert!(run(root, &pdf, "pdf", &[1; 13], Some(2), None)
                .await
                .is_err());
        }

        #[tokio::test]
        #[ignore = "requires candidate Office renderer and synthetic fixtures"]
        async fn offline_word() {
            let renderer = std::env::var("ECHO_TEST_RENDER_ROOT").unwrap();
            let root = Path::new(&renderer);
            let doc = std::fs::read(std::env::var("ECHO_TEST_RENDER_WORD").unwrap()).unwrap();
            let proof = WordCheck {
                text: "第一页\x0cSECOND",
                prefix: false,
                text_only: false,
            };
            let pages = run(root, &doc, "docx", &[2], None, Some(proof))
                .await
                .expect("sanitized Word page");
            assert_eq!(pages.images.len(), 1);
            assert_eq!(pages.text, [(2, "SECOND".into())]);
            let text = run(
                root,
                &doc,
                "docx",
                &[1],
                None,
                Some(WordCheck {
                    text_only: true,
                    ..proof
                }),
            )
            .await
            .unwrap();
            assert!(text.images.is_empty());
            assert_eq!(text.text, [(1, "第一页".into())]);
            let prefix = run(
                root,
                &doc,
                "docx",
                &[1, 2, 3],
                None,
                Some(WordCheck {
                    prefix: true,
                    ..proof
                }),
            )
            .await
            .unwrap();
            assert_eq!(prefix.images.len(), 2);
            assert!(run(root, &doc, "docx", &[1, 2, 3], None, Some(proof))
                .await
                .is_err());
            assert!(run(
                root,
                &doc,
                "docx",
                &[1],
                None,
                Some(WordCheck {
                    text: "FIRSTSECRET",
                    ..proof
                })
            )
            .await
            .is_err());
        }

        #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
        #[tokio::test]
        #[ignore = "requires the managed converter and an offline signed candidate"]
        async fn offline_slides() {
            assert!(ready("sample.pptx"));
            let renderer = std::env::var("ECHO_TEST_RENDER_ROOT").unwrap();
            let root = Path::new(&renderer);
            let deck = std::fs::read(std::env::var("ECHO_TEST_RENDER_SLIDES").unwrap()).unwrap();
            assert!(run(root, &deck, "pptx", &[1], Some(2), None).await.is_err());
            assert!(run(root, &deck, "pptx", &[1], None, None).await.is_err());
            let slides = run(root, &deck, "pptx", &[1], Some(1), None)
                .await
                .expect("Impress sample");
            let bytes = STANDARD.decode(&slides.images[0].data).unwrap();
            let image = image::load_from_memory(&bytes).unwrap().into_rgb8();
            let center = image.get_pixel(image.width() / 2, image.height() / 2);
            let corner = image.get_pixel(5, 5);
            assert!(center.0.iter().all(|c| *c < 120));
            assert!(corner.0.iter().all(|c| *c > 190));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unapproved_platforms_and_formats_never_launch_an_installed_converter() {
        assert_eq!(
            ready("test.PDF"),
            cfg!(all(target_os = "macos", target_arch = "aarch64"))
                && Path::new("/usr/bin/sandbox-exec").is_file()
        );
        for name in ["test.doc", "test.ppt", "test.exe"] {
            assert!(!ready(name));
        }
    }

    #[tokio::test]
    async fn disallows_empty_page_lists_and_unverified_office_snapshots() {
        assert!(render(b"not a zip", "report.docx", &[1], None, None)
            .await
            .is_err());
        assert!(render(b"%PDF-", "report.pdf", &[], None, None)
            .await
            .is_err());
    }
}
