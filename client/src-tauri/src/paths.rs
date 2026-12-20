//! Data and workspace paths for the EchoAgent desktop host.

use std::ffi::OsString;
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

const HOME_ENV: &str = "ECHO_AGENT_HOME";
const LEGACY_AUTH_ENV: &str = concat!("G", "ROK_AUTH");
const LEGACY_AUTH_PATH_ENV: &str = concat!("G", "ROK_AUTH_PATH");
const SECURE_PROVIDER_URLS_ENV: &str = "ECHO_AGENT_ENFORCE_SECURE_PROVIDER_URLS";
const HOME_DIR_NAME: &str = ".echo-agent";

/// Parse startup options without converting filesystem arguments to UTF-8.
/// Other desktop/platform arguments are left for their existing handlers.
pub(crate) fn parse_data_home_args(
    args: impl IntoIterator<Item = OsString>,
) -> Result<Option<PathBuf>, String> {
    let mut args = args.into_iter();
    let mut home = None;
    while let Some(arg) = args.next() {
        if arg.as_encoded_bytes().starts_with(b"--data-home=") {
            return Err("请使用 --data-home <绝对路径> 指定数据目录".into());
        }
        if arg != "--data-home" {
            continue;
        }
        if home.is_some() {
            return Err("--data-home 不能重复指定".into());
        }
        let value = args.next().ok_or("--data-home 缺少数据目录")?;
        if value.as_encoded_bytes().contains(&0) {
            return Err("数据目录不能包含空字符".into());
        }
        let path = PathBuf::from(value);
        if !path.is_absolute() {
            return Err("--data-home 必须使用非空的绝对路径".into());
        }
        reject_legacy_workbuddy_path(&path)?;
        home = Some(path);
    }
    Ok(home)
}

pub(crate) fn apply_startup_data_home() -> Result<(), String> {
    if let Some(home) = parse_data_home_args(std::env::args_os().skip(1))? {
        // Called before logging, Runtime initialization or background threads.
        std::env::set_var(HOME_ENV, home);
    }
    let review = std::env::var("ECHO_DESKTOP_REVIEW").as_deref() == Ok("1")
        || std::env::var("ECHO_DESKTOP_VALIDATION").as_deref() == Ok("1");
    if review {
        // Review mode never inherits an inline token, arbitrary config file,
        // auth command, or telemetry destination from its launching shell.
        for (name, _) in std::env::vars_os() {
            let key = name.to_string_lossy();
            if key.starts_with("ECHO_AGENT_AUTH")
                || key.starts_with("ECHO_AGENT_CONFIG")
                || key.starts_with("OTEL_")
                || key.starts_with("GROK_AUTH")
            {
                std::env::remove_var(name);
            }
        }
        std::env::set_var("ECHO_AGENT_REVIEW_ISOLATED", "1");
        std::env::set_var("ECHO_AGENT_TELEMETRY_ENABLED", "false");
        std::env::set_var("ECHO_AGENT_TELEMETRY_TRACE_UPLOAD", "false");
    }
    Ok(())
}

/// Reject data roots owned by the retired WorkBuddy integration.
///
/// String normalization is intentional: a Windows path can reach a Unix test
/// build through persisted WebView storage, and vice versa.
pub(crate) fn reject_legacy_workbuddy_path(path: &Path) -> Result<(), String> {
    let contains_legacy_component =
        path.to_string_lossy()
            .replace('\\', "/")
            .split('/')
            .any(|component| {
                component.eq_ignore_ascii_case(".workbuddy")
                    || component.eq_ignore_ascii_case("workbuddy")
            });

    if contains_legacy_component {
        Err("已阻止读取 WorkBuddy 数据目录，请选择本应用的数据目录".into())
    } else {
        Ok(())
    }
}

/// Resolve EchoAgent's user data directory.
pub fn echo_agent_home_dir() -> PathBuf {
    std::env::var_os(HOME_ENV)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            dirs::home_dir()
                .unwrap_or_else(|| PathBuf::from("."))
                .join(HOME_DIR_NAME)
        })
}

pub(crate) fn redirected_data_home() -> Option<PathBuf> {
    let root = echo_agent_home_dir();
    let default = dirs::home_dir().map(|home| home.join(HOME_DIR_NAME));
    is_redirected_data_home(&root, default.as_deref()).then_some(root)
}

pub(crate) fn is_redirected_data_home(root: &Path, default: Option<&Path>) -> bool {
    let identity = path_identity(root);
    let default = default.map(path_identity);
    default.as_deref() != Some(identity.as_path())
}

fn path_identity(path: &Path) -> PathBuf {
    path.canonicalize().unwrap_or_else(|_| path.to_path_buf())
}

/// Desktop sidecars follow an explicitly redirected profile while existing
/// ordinary installations retain their platform application-data paths.
pub(crate) fn desktop_data_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    use tauri::Manager;
    if let Some(home) = redirected_data_home() {
        return Ok(home.join("desktop"));
    }
    app.path().app_data_dir().map_err(|error| error.to_string())
}

/// Default user-visible workspace for sessions created without an explicit
/// folder selection. Keeping this in one dedicated directory avoids treating
/// the user's entire home directory as an implicit filesystem capability.
pub(crate) fn default_workspace_dir() -> Result<PathBuf, String> {
    if let Some(workspace) =
        redirected_default_workspace(&echo_agent_home_dir(), dirs::home_dir().as_deref())
    {
        fs::create_dir_all(&workspace)
            .map_err(|error| format!("创建隔离工作区 {} 失败：{error}", workspace.display()))?;
        return workspace
            .canonicalize()
            .map_err(|error| format!("无法解析隔离工作区 {}：{error}", workspace.display()));
    }
    let mut bases = Vec::new();
    if let Some(documents) = dirs::document_dir() {
        push_unique_path(&mut bases, documents);
    }
    if let Some(home) = dirs::home_dir() {
        push_unique_path(&mut bases, home);
    }
    if bases.is_empty() {
        return Err("无法确定默认工作区位置".into());
    }

    let mut last_error = None;
    for base in bases {
        let workspace = default_workspace_path(&base);
        if let Err(error) = fs::create_dir_all(&workspace) {
            last_error = Some(format!(
                "创建默认工作区 {} 失败：{error}",
                workspace.display()
            ));
            continue;
        }
        match workspace.canonicalize() {
            Ok(canonical) => return Ok(canonical),
            Err(error) => {
                last_error = Some(format!(
                    "无法解析默认工作区 {}：{error}",
                    workspace.display()
                ));
            }
        }
    }
    Err(last_error.unwrap_or_else(|| "无法创建默认工作区".into()))
}

/// Historical task recovery may inspect both native defaults without choosing a
/// new location or creating directories while the user reads a conversation.
pub(crate) fn managed_workspace_roots() -> Vec<PathBuf> {
    let user_home = dirs::home_dir();
    let data_home = echo_agent_home_dir();
    if redirected_default_workspace(&data_home, user_home.as_deref()).is_some() {
        return data_home
            .canonicalize()
            .into_iter()
            .map(|home| home.join("workspaces").join("default"))
            .collect();
    }
    let mut roots = Vec::new();
    for base in [dirs::document_dir(), user_home].into_iter().flatten() {
        if let Ok(base) = base.canonicalize() {
            push_unique_path(&mut roots, default_workspace_path(&base));
        }
    }
    roots
}

fn redirected_default_workspace(data_home: &Path, user_home: Option<&Path>) -> Option<PathBuf> {
    // initialize_runtime_home also sets ECHO_AGENT_HOME for ordinary launches.
    // Compare the resolved root rather than treating mere env presence as an
    // override. Redirected launches must not create a real Documents workspace.
    let default_home = user_home.map(|home| path_identity(&home.join(HOME_DIR_NAME)));
    (default_home.as_deref() != Some(path_identity(data_home).as_path()))
        .then(|| data_home.join("workspaces").join("default"))
}

fn default_workspace_path(base: &Path) -> PathBuf {
    base.join("EchoAgent")
}

fn push_unique_path(paths: &mut Vec<PathBuf>, path: PathBuf) {
    if !paths.contains(&path) {
        paths.push(path);
    }
}

/// Configure the embedded engine to use EchoAgent's data directory.
pub fn initialize_runtime_home() -> Result<PathBuf, String> {
    let target = echo_agent_home_dir();
    std::env::set_var(HOME_ENV, &target);
    // Apply the provider URL policy at request time, including configurations
    // edited directly on disk.
    std::env::set_var(SECURE_PROVIDER_URLS_ENV, "1");
    // Desktop extensions are local. Never auto-register a remote catalog,
    // even if a parent CLI process enabled it for its own use.
    std::env::set_var("ECHO_AGENT_OFFICIAL_MARKETPLACE_AUTO_REGISTER", "false");
    // EchoAgent uses only per-provider credentials. Remove retired account
    // overrides before background threads start so the inert runtime adapter
    // cannot inherit an obsolete account token from the parent process.
    std::env::remove_var(LEGACY_AUTH_ENV);
    std::env::remove_var(LEGACY_AUTH_PATH_ENV);

    fs::create_dir_all(&target)
        .map_err(|e| format!("create EchoAgent home {}: {e}", target.display()))?;
    harden_private_dir(&target)?;

    // Enforce private permissions on existing model configuration at startup.
    let config = target.join("config.toml");
    if config.exists() {
        harden_private_file(&config)?;
    }

    Ok(target)
}

/// Write a secret-bearing file atomically with owner-only permissions on Unix.
/// This is shared by config.toml and persisted endpoint credentials.
pub(crate) fn write_private_file(path: &Path, contents: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("private file has no parent: {}", path.display()))?;
    path.file_name()
        .ok_or_else(|| format!("private file has no name: {}", path.display()))?;
    fs::create_dir_all(parent).map_err(|e| format!("create {}: {e}", parent.display()))?;
    harden_private_dir(parent)?;
    // Keep the staging name short even when the destination uses its entire
    // filesystem component limit. The sibling stays on the same filesystem.
    let tmp = parent.join(format!(
        ".echo-private.{}.{}.tmp",
        std::process::id(),
        uuid::Uuid::now_v7().simple()
    ));

    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    options.mode(0o600);
    let mut file = options
        .open(&tmp)
        .map_err(|e| format!("create private staging file {}: {e}", tmp.display()))?;
    let result = (|| -> Result<(), String> {
        file.write_all(contents)
            .map_err(|e| format!("write {}: {e}", tmp.display()))?;
        file.sync_all()
            .map_err(|e| format!("sync {}: {e}", tmp.display()))?;
        harden_private_file(&tmp)?;
        drop(file);
        replace_file_atomically(&tmp, path)
    })();
    if let Err(error) = result {
        let _ = fs::remove_file(&tmp);
        return Err(error);
    }
    harden_private_file(path)?;
    if let Ok(dir) = fs::File::open(parent) {
        let _ = dir.sync_all();
    }
    Ok(())
}

#[cfg(not(windows))]
pub(crate) fn replace_file_atomically(staging: &Path, destination: &Path) -> Result<(), String> {
    fs::rename(staging, destination).map_err(|error| {
        format!(
            "atomically replace {} from {}: {error}",
            destination.display(),
            staging.display()
        )
    })
}

#[cfg(windows)]
pub(crate) fn replace_file_atomically(staging: &Path, destination: &Path) -> Result<(), String> {
    use std::iter::once;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{
        ERROR_ACCESS_DENIED, ERROR_LOCK_VIOLATION, ERROR_SHARING_VIOLATION,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileAttributesW, MoveFileExW, SetFileAttributesW, FILE_ATTRIBUTE_NORMAL,
        FILE_ATTRIBUTE_TEMPORARY, INVALID_FILE_ATTRIBUTES, MOVEFILE_REPLACE_EXISTING,
        MOVEFILE_WRITE_THROUGH,
    };

    // Unlike std::fs, raw Win32 calls do not normalize mixed separators or
    // add the extended-length prefix. Canonicalize the existing staging file
    // and destination parent, without following/requiring the destination.
    let staging = staging.canonicalize().map_err(|e| e.to_string())?;
    let destination = destination
        .parent()
        .ok_or("atomic destination has no parent")?
        .canonicalize()
        .map_err(|e| e.to_string())?
        .join(
            destination
                .file_name()
                .ok_or("atomic destination has no name")?,
        );
    let staging_wide = staging
        .as_os_str()
        .encode_wide()
        .chain(once(0))
        .collect::<Vec<_>>();
    let destination_wide = destination
        .as_os_str()
        .encode_wide()
        .chain(once(0))
        .collect::<Vec<_>>();
    // Preserve NamedTempFile::persist semantics: a published backup must no
    // longer carry the temporary-file caching hint.
    let attributes = unsafe { GetFileAttributesW(staging_wide.as_ptr()) };
    if attributes == INVALID_FILE_ATTRIBUTES {
        return Err(io::Error::last_os_error().to_string());
    }
    if attributes & FILE_ATTRIBUTE_TEMPORARY != 0 {
        let attributes = attributes & !FILE_ATTRIBUTE_TEMPORARY;
        let attributes = if attributes == 0 {
            FILE_ATTRIBUTE_NORMAL
        } else {
            attributes
        };
        if unsafe { SetFileAttributesW(staging_wide.as_ptr(), attributes) } == 0 {
            return Err(io::Error::last_os_error().to_string());
        }
    }
    // Concurrent renames and short-lived scanner/reader handles can deny
    // replacement on Windows. Retry only those errors, for at most ~1 second;
    // keep the destination intact and reuse the complete staging file.
    let mut delays = [1, 2, 4, 8, 16, 32, 64, 128, 256, 512].into_iter();
    loop {
        // SAFETY: both buffers are NUL-terminated and remain alive for the call.
        let replaced = unsafe {
            MoveFileExW(
                staging_wide.as_ptr(),
                destination_wide.as_ptr(),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        };
        if replaced != 0 {
            return Ok(());
        }
        let error = io::Error::last_os_error();
        if matches!(
            error.raw_os_error().map(|code| code as u32),
            Some(ERROR_ACCESS_DENIED | ERROR_SHARING_VIOLATION | ERROR_LOCK_VIOLATION)
        ) {
            if let Some(delay) = delays.next() {
                std::thread::sleep(std::time::Duration::from_millis(delay));
                continue;
            }
        }
        return Err(format!(
            "atomically replace {} from {}: {error}",
            destination.display(),
            staging.display(),
        ));
    }
}

pub(crate) fn harden_private_file(path: &Path) -> Result<(), String> {
    #[cfg(not(unix))]
    let _ = path;
    #[cfg(unix)]
    {
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))
            .map_err(|e| format!("chmod 0600 {}: {e}", path.display()))?;
    }
    Ok(())
}

pub(crate) fn is_link_or_reparse_point(metadata: &fs::Metadata) -> bool {
    let is_link = metadata.file_type().is_symlink();
    #[cfg(windows)]
    let is_link = {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        is_link || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    };
    is_link
}

/// Resolve an existing application-managed directory without adopting a link
/// to another directory. The data home itself can have a different spelling.
pub(crate) fn canonical_managed_dir(path: &Path) -> io::Result<PathBuf> {
    let metadata = fs::symlink_metadata(path)?;
    let invalid = || io::Error::new(io::ErrorKind::InvalidInput, "应用管理目录必须是真实目录");
    if !metadata.is_dir() || is_link_or_reparse_point(&metadata) {
        return Err(invalid());
    }
    let parent = path.parent().ok_or_else(invalid)?;
    let parent = if parent.as_os_str().is_empty() {
        Path::new(".")
    } else {
        parent
    }
    .canonicalize()?;
    let canonical = path.canonicalize()?;
    if canonical.parent() != Some(parent.as_path()) {
        return Err(invalid());
    }
    Ok(canonical)
}

pub(crate) fn harden_private_dir(path: &Path) -> Result<(), String> {
    #[cfg(not(unix))]
    let _ = path;
    #[cfg(unix)]
    {
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))
            .map_err(|e| format!("chmod 0700 {}: {e}", path.display()))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        default_workspace_path, initialize_runtime_home, parse_data_home_args,
        redirected_default_workspace, reject_legacy_workbuddy_path, write_private_file, HOME_ENV,
    };
    use std::fs;
    use std::io::Write;
    use std::path::Path;

    #[test]
    fn data_home_cli_preserves_chinese_and_spaces_as_one_argument() {
        let directory = tempfile::tempdir().unwrap();
        let home = directory.path().join("中文 数据目录");
        assert_eq!(
            parse_data_home_args([
                "--background".into(),
                "--data-home".into(),
                home.clone().into_os_string(),
            ])
            .unwrap(),
            Some(home)
        );
        assert_eq!(parse_data_home_args(["--background".into()]).unwrap(), None);
    }

    #[test]
    fn data_home_cli_rejects_missing_relative_duplicate_or_malformed_paths() {
        let directory = tempfile::tempdir().unwrap();
        let absolute = directory.path().as_os_str().to_os_string();
        for args in [
            vec!["--data-home".into()],
            vec!["--data-home".into(), "relative/path".into()],
            vec!["--data-home".into(), "".into()],
            vec![
                "--data-home".into(),
                absolute.clone(),
                "--data-home".into(),
                absolute.clone(),
            ],
            vec!["--data-home=".into()],
            vec!["--data-home".into(), "\0".into()],
        ] {
            assert!(parse_data_home_args(args).is_err());
        }
    }

    #[cfg(unix)]
    #[test]
    fn data_home_cli_does_not_panic_on_non_utf8_filesystem_arguments() {
        use std::os::unix::ffi::OsStringExt;
        let value = std::ffi::OsString::from_vec(b"/tmp/echo-\xff".to_vec());
        assert_eq!(
            parse_data_home_args(["--data-home".into(), value.clone()]).unwrap(),
            Some(value.into())
        );
    }

    #[test]
    fn rejects_legacy_workbuddy_paths_on_both_platforms() {
        assert!(reject_legacy_workbuddy_path(Path::new(
            "/Users/demo/.workbuddy/connectors-marketplace"
        ))
        .is_err());
        assert!(reject_legacy_workbuddy_path(Path::new(
            r"C:\Users\demo\WorkBuddy\connectors-marketplace"
        ))
        .is_err());
    }

    #[test]
    fn allows_similarly_named_non_legacy_paths() {
        assert!(reject_legacy_workbuddy_path(Path::new(
            "/Users/demo/workbuddy-notes/connectors-marketplace"
        ))
        .is_ok());
        assert!(reject_legacy_workbuddy_path(Path::new(
            "/Users/demo/.echo-agent/connectors-marketplace"
        ))
        .is_ok());
    }

    #[test]
    fn default_workspace_is_a_dedicated_child_not_the_user_home() {
        let user_documents = Path::new("/Users/demo/Documents");
        let workspace = default_workspace_path(user_documents);
        assert_eq!(workspace, user_documents.join("EchoAgent"));
        assert_ne!(workspace, user_documents);
    }

    #[test]
    fn redirected_home_keeps_default_workspace_inside_the_data_root() {
        let home = std::path::Path::new("/users/reviewer");
        let isolated = std::path::Path::new("/tmp/echo-review");
        assert_eq!(
            redirected_default_workspace(isolated, Some(home)),
            Some(isolated.join("workspaces/default"))
        );
        assert_eq!(
            redirected_default_workspace(&home.join(".echo-agent"), Some(home)),
            None
        );
    }

    #[cfg(unix)]
    #[test]
    fn canonical_default_profile_uses_the_default_workspace() {
        let temp = tempfile::tempdir().unwrap();
        let user_home = temp.path().join("user");
        let actual_data = temp.path().join("data");
        fs::create_dir_all(&user_home).unwrap();
        fs::create_dir_all(&actual_data).unwrap();
        std::os::unix::fs::symlink(&actual_data, user_home.join(".echo-agent")).unwrap();
        let canonical = actual_data.canonicalize().unwrap();
        assert_eq!(
            redirected_default_workspace(&canonical, Some(&user_home)),
            None
        );
    }

    #[test]
    fn startup_ignores_the_retired_data_home() {
        const EXPECTED_HOME: &str = "ECHO_TEST_EXPECTED_RUNTIME_HOME";
        if let Some(expected) = std::env::var_os(EXPECTED_HOME) {
            let expected = Path::new(&expected);
            assert_eq!(initialize_runtime_home().unwrap(), expected);
            assert_eq!(
                std::env::var_os(HOME_ENV).as_deref(),
                Some(expected.as_os_str())
            );
            assert_eq!(
                fs::read_to_string(expected.join("config.toml")).unwrap(),
                "# current"
            );
            assert!(!expected.join("legacy-only.toml").exists());
            return;
        }

        // Startup sets process-wide environment variables, so run it in an
        // isolated test process for each form of the retired setting.
        let home = tempfile::tempdir().unwrap();
        let legacy = home.path().join(".grok");
        fs::create_dir(&legacy).unwrap();
        fs::write(legacy.join("legacy-only.toml"), "# retired").unwrap();
        let mut cases = vec![(home.path().join("isolated-profile"), Some(&legacy))];
        // On Unix dirs::home_dir uses HOME. Windows resolves the profile
        // through the OS, so only exercise the explicit override there.
        if cfg!(unix) {
            cases.push((home.path().join(".echo-agent"), None));
        }
        for (expected, legacy_override) in cases {
            fs::create_dir(&expected).unwrap();
            fs::write(expected.join("config.toml"), "# current").unwrap();
            let mut child = std::process::Command::new(std::env::current_exe().unwrap());
            child
                .args([
                    "--exact",
                    "paths::tests::startup_ignores_the_retired_data_home",
                ])
                .env("HOME", home.path())
                .env(EXPECTED_HOME, &expected)
                .env_remove("GROK_HOME")
                .env_remove(HOME_ENV);
            if let Some(legacy_override) = legacy_override {
                child
                    .env("GROK_HOME", legacy_override)
                    .env(HOME_ENV, &expected);
            }
            let output = child.output().unwrap();
            assert!(
                output.status.success()
                    && String::from_utf8_lossy(&output.stdout).contains("1 passed"),
                "{}\n{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
        }
        assert_eq!(
            fs::read_to_string(legacy.join("legacy-only.toml")).unwrap(),
            "# retired"
        );
    }

    #[cfg(unix)]
    #[test]
    fn private_write_creates_and_repairs_owner_only_file() {
        use std::os::unix::fs::PermissionsExt;

        let target = tempfile::tempdir().unwrap();
        let path = target.path().join("secret.json");
        fs::write(&path, "old").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();

        write_private_file(&path, b"new").unwrap();

        assert_eq!(fs::read_to_string(&path).unwrap(), "new");
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }

    #[test]
    fn private_writes_replace_files_under_long_paths_with_mixed_separators() {
        let target = tempfile::tempdir().unwrap();
        let path = target
            .path()
            .join("profile".repeat(20))
            .join("nested".repeat(20))
            .join("sessions/saved/summary.json");
        assert!(path.as_os_str().len() > 260);
        write_private_file(&path, b"old").unwrap();
        write_private_file(&path, b"new").unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"new");
        let mut staging = tempfile::NamedTempFile::new_in(path.parent().unwrap()).unwrap();
        staging.write_all(b"backup").unwrap();
        staging.as_file().sync_all().unwrap();
        super::replace_file_atomically(staging.path(), &path).unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"backup");
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_TEMPORARY;
            assert_eq!(
                fs::metadata(&path).unwrap().file_attributes() & FILE_ATTRIBUTE_TEMPORARY,
                0
            );
        }
    }

    #[test]
    fn concurrent_private_writes_never_publish_partial_content() {
        let target = tempfile::tempdir().unwrap();
        let path = target.path().join("config.toml");
        let payloads = (0..12)
            .map(|index| format!("writer-{index}:{}", "x".repeat(32 * 1024)))
            .collect::<Vec<_>>();
        let start = std::sync::Arc::new(std::sync::Barrier::new(payloads.len()));
        let handles = payloads
            .iter()
            .cloned()
            .map(|payload| {
                let path = path.clone();
                let start = start.clone();
                std::thread::spawn(move || {
                    start.wait();
                    write_private_file(&path, payload.as_bytes()).unwrap();
                })
            })
            .collect::<Vec<_>>();
        for handle in handles {
            handle.join().unwrap();
        }

        let written = fs::read_to_string(&path).unwrap();
        assert!(payloads.contains(&written));
        assert_eq!(
            fs::read_dir(target.path())
                .unwrap()
                .filter_map(Result::ok)
                .filter(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"))
                .count(),
            0
        );
    }

    #[cfg(windows)]
    fn hold_against_replacement(path: &Path) -> fs::File {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{FILE_SHARE_READ, FILE_SHARE_WRITE};
        fs::OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .open(path)
            .unwrap()
    }

    #[cfg(windows)]
    #[test]
    fn atomic_replace_retries_until_a_temporary_windows_handle_is_closed() {
        let target = tempfile::tempdir().unwrap();
        let path = target.path().join("config.toml");
        fs::write(&path, b"old").unwrap();
        let staging = target.path().join("staging.tmp");
        fs::write(&staging, b"complete replacement").unwrap();
        let held = hold_against_replacement(&path);
        let release = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(50));
            drop(held);
        });
        let result = super::replace_file_atomically(&staging, &path);
        release.join().unwrap();
        result.unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"complete replacement");
        assert!(!staging.exists());
    }

    #[cfg(windows)]
    #[test]
    fn private_write_keeps_old_content_and_cleans_staging_when_windows_handle_stays_open() {
        let target = tempfile::tempdir().unwrap();
        let path = target.path().join("config.toml");
        fs::write(&path, b"old").unwrap();
        let held = hold_against_replacement(&path);
        assert!(write_private_file(&path, b"new").is_err());
        assert_eq!(fs::read(&path).unwrap(), b"old");
        assert_eq!(fs::read_dir(target.path()).unwrap().count(), 1);
        drop(held);
        write_private_file(&path, b"new").unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"new");
    }
}
