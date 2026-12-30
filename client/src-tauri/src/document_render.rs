//! Only the private reader's preflighted Office snapshots may enter this module.
use crate::provider_text::media::Image;
use std::path::Path;

const UNAVAILABLE: &str = "本机尚未验证隔离渲染环境，未核对版式。";

pub(crate) fn ready(name: &str) -> bool {
    backend(name).is_some()
}

fn backend(name: &str) -> Option<&'static Path> {
    // Add a bundled resource root only after offline installer, isolation and
    // font tests have passed on that platform. Never search PATH or use Office
    // associations. Windows has no approved network-isolated backend yet.
    let verified: &[(&str, &str, &str)] = &[];
    let ext = Path::new(name).extension()?.to_str()?;
    verified
        .iter()
        .find(|(os, format, _)| *os == std::env::consts::OS && ext.eq_ignore_ascii_case(format))
        .map(|(_, _, root)| Path::new(root))
}

pub(crate) async fn render(
    bytes: &[u8],
    name: &str,
    pages: &[u32],
    visible_count: Option<u32>,
    text: Option<&str>,
) -> Result<Vec<Image>, String> {
    let root = backend(name).ok_or(UNAVAILABLE)?;
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        let kind = Path::new(name)
            .extension()
            .unwrap_or_default()
            .to_ascii_lowercase();
        isolated::run(
            root,
            bytes,
            &kind.to_string_lossy(),
            pages,
            visible_count,
            text,
        )
        .await
        .map_err(|_| "无法安全核对本次分页，请提供定稿 PDF。".into())
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = (root, bytes, pages, visible_count, text);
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
        cmd.arg("-D").arg(format!("tools={}", root.display()))
            .arg("-D").arg(format!("work={}", work.display()))
            .arg("-p").arg(concat!(
                "(version 1)(deny default)",
                "(allow process-exec process-fork sysctl-read mach-lookup file-read-metadata)",
                "(allow file-read* (literal \"/\") (subpath (param \"tools\")) (subpath \"/System\")",
                "(subpath \"/usr/lib\") (subpath \"/usr/share\") (subpath \"/Library/Fonts\")",
                "(subpath \"/dev\") (subpath \"/private/etc/fonts\"))",
                "(allow file-read* file-write* (subpath (param \"work\")) (literal \"/dev/null\"))"
            )).arg(root.join(binary));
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
        let office = binary == "office/soffice";
        if office {
            let profile = url::Url::from_directory_path(home.join("profile"))
                .map_err(|_| io::ErrorKind::InvalidInput)?;
            cmd.arg(format!("-env:UserInstallation={profile}"));
            #[cfg(target_os = "macos")]
            {
                let fonts = work.join("fonts.conf");
                std::fs::write(
                    &fonts,
                    concat!(
                        "<fontconfig><dir>/System/Library/Fonts</dir><dir>/Library/Fonts</dir>",
                        "<cachedir prefix=\"xdg\">fontconfig</cachedir></fontconfig>"
                    ),
                )?;
                cmd.env("FONTCONFIG_FILE", fonts);
            }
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
        text: Option<&str>,
    ) -> io::Result<Vec<Image>> {
        require(!bytes.is_empty() && bytes.len() <= 5 * MIB && (1..=12).contains(&pages.len()))?;
        require(
            pages
                .iter()
                .enumerate()
                .all(|(i, p)| *p > 0 && !pages[..i].contains(p)),
        )?;
        let _slot = SLOT.try_acquire().map_err(|_| io::ErrorKind::WouldBlock)?;
        let dir = tempfile::tempdir()?;
        let work = dir.path().canonicalize()?;
        let work = work.as_path();
        timeout(Duration::from_secs(25), async {
            match kind {
                "pdf" if bytes.starts_with(b"%PDF-") => std::fs::write(work.join("input.pdf"), bytes)?,
                "docx" | "pptx" if bytes.starts_with(b"PK\x03\x04") => {
                    let (source, export) = if kind == "docx" {
                        require(text.is_some_and(|t| !t.trim().is_empty()))?;
                        ("input.docx", r#"pdf:writer_pdf_Export:{"ExportNotes":{"type":"boolean","value":"false"}}"#)
                    } else {
                        require(visible_count.is_some())?;
                        ("input.pptx", r#"pdf:impress_pdf_Export:{"ExportHiddenSlides":{"type":"boolean","value":"false"},"ExportNotesPages":{"type":"boolean","value":"false"}}"#)
                    };
                    std::fs::write(work.join(source), bytes)?;
                    execute(root, work, "office/soffice", &["--headless", "--norestore", "--nodefault",
                        "--nofirststartwizard", "--convert-to", export, "--outdir", ".", source]).await?;
                }
                _ => return Err(io::ErrorKind::InvalidInput.into())
            }
            require(read(&work.join("input.pdf"), 32 * MIB)?.starts_with(b"%PDF-"))?;
            execute(root, work, "poppler/bin/pdftotext", &["-enc", "UTF-8", "input.pdf", "pages.txt"]).await?;
            let extracted = read(&work.join("pages.txt"), 3 * MIB)?;
            let body = std::str::from_utf8(&extracted).map_err(|_| io::ErrorKind::InvalidData)?;
            let count = body.matches('\x0c').count() as u32;
            // For a Word preview the final page count only becomes known after conversion.
            // Truncate a prefix to that count. Never substitute a page for a missing selection.
            let pages = if kind == "docx" && pages.iter().copied().eq(1..=pages.len() as u32) {
                &pages[..pages.len().min(count as usize)]
            } else {
                pages
            };
            require(count > 0 && pages.iter().all(|p| *p <= count))?;
            if kind == "docx" {
                require(same_word_pages(text.unwrap_or_default(), body))?;
            } else if kind == "pptx" || visible_count.is_some() {
                require(visible_count == Some(count))?;
            }
            let mut output = Vec::new();
            let mut size = 0;
            for page in pages {
                let number = page.to_string();
                execute(root, work, "poppler/bin/pdftoppm", &["-f", &number, "-l", &number,
                    "-singlefile", "-hide-annotations", "-scale-to", "1600", "-png", "input.pdf", "page"]).await?;
                let path = work.join("page.png");
                let png = read(&path, 5 * MIB)?;
                std::fs::remove_file(&path)?;
                size += png.len();
                require(size <= 12 * MIB && png.starts_with(b"\x89PNG\r\n\x1a\n"))?;
                let dimensions = image::ImageReader::new(std::io::Cursor::new(&png)).with_guessed_format()?
                    .into_dimensions().map_err(|_| io::ErrorKind::InvalidData)?;
                require([dimensions.0, dimensions.1].iter().all(|n| (1..=1600).contains(n)))?;
                output.push(Image { mime: "image/png", data: STANDARD.encode(png) });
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
            assert_eq!(pages.len(), 1);
            assert!(pages[0].data.starts_with("iVBOR"));
            let doc = std::fs::read(std::env::var("ECHO_TEST_RENDER_WORD").unwrap()).unwrap();
            let pages = run(root, &doc, "docx", &[2], None, Some("FIRST\x0cSECOND"))
                .await
                .expect("sanitized Word page");
            assert_eq!(pages.len(), 1);
            let first_pages = run(
                root,
                &doc,
                "docx",
                &[1, 2, 3],
                None,
                Some("FIRST\x0cSECOND"),
            )
            .await
            .expect("Word prefix shorter than the image budget");
            assert_eq!(first_pages.len(), 2);
            assert!(run(root, &doc, "docx", &[3], None, Some("FIRST\x0cSECOND"))
                .await
                .is_err());
            assert!(run(root, &doc, "docx", &[1], None, Some("FIRSTSECRET"))
                .await
                .is_err());
            let deck = std::fs::read(std::env::var("ECHO_TEST_RENDER_SLIDES").unwrap()).unwrap();
            let slides = run(root, &deck, "pptx", &[1], Some(1), None)
                .await
                .expect("Impress sample");
            let bytes = STANDARD.decode(&slides[0].data).unwrap();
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
        for name in [
            "test.docx",
            "test.pptx",
            "test.pdf",
            "test.doc",
            "test.ppt",
            "test.exe",
        ] {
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
