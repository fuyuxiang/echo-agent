//! Fixed project journey against an explicitly selected real organization.
//! Uses production DOM/IPC and model calls; no arbitrary fixture or command.
use crate::native_review_scope::{ordinary_private, require_main_internal};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::Manager;

static STARTED: AtomicBool = AtomicBool::new(false);

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Manifest {
    schema: u8,
    home: PathBuf,
    cwd: PathBuf,
    nonce: String,
    phase: String,
    model_id: String,
    server_url: String,
    expected_user_id: String,
    expected_username: String,
    expected: Option<serde_json::Value>,
    #[serde(default)]
    allow_loopback_http: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    fixture_sha256: Option<String>,
}

fn validate_origin(server_url: &str, allow_loopback_http: bool) -> Result<(), String> {
    let url = url::Url::parse(server_url).map_err(|_| "Invalid organization origin")?;
    let allowed_scheme = url.scheme() == "https"
        || (allow_loopback_http
            && url.scheme() == "http"
            && match url.host() {
                Some(url::Host::Domain("localhost")) => true,
                Some(url::Host::Ipv4(ip)) => ip == std::net::Ipv4Addr::LOCALHOST,
                Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
                _ => false,
            });
    if !allowed_scheme
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || !matches!(url.path(), "" | "/")
    {
        return Err("Invalid organization origin".into());
    }
    Ok(())
}

fn is_review_home(home: &Path) -> bool {
    home.parent() == Some(Path::new("/private/tmp"))
        && home.file_name().and_then(|s| s.to_str()).is_some_and(|s| {
            s.strip_prefix("echo-native-review-project-")
                .is_some_and(|v| {
                    !v.is_empty()
                        && v.bytes()
                            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
                })
        })
}

pub(crate) fn is_ui_phase(phase: &str) -> bool {
    cfg!(all(feature = "project-ui-review", target_os = "macos"))
        && matches!(
            phase,
            "project-ui-owner-setup"
                | "project-ui-reviewer-conversation"
                | "project-ui-owner-delivery"
                | "project-ui-reviewer-acceptance"
        )
}

fn lower_hex(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn validate(m: &Manifest, home: &Path, profile: &serde_json::Value) -> Result<(), String> {
    let collaboration = m.phase == "collaboration";
    let ui_phase = is_ui_phase(&m.phase);
    validate_origin(&m.server_url, collaboration && m.allow_loopback_http)?;
    let permitted_model = if collaboration || ui_phase {
        m.model_id.strip_prefix("organization/").is_some_and(|id| {
            !id.is_empty()
                && id.len() <= 180
                && id.chars().all(|ch| !ch.is_whitespace() && !ch.is_control())
        })
    } else {
        m.model_id == "organization/MiniMax-M3.1-Flash"
    };
    if m.schema != 1
        || m.home != home
        || m.cwd != home.join("workspaces/default")
        || !is_review_home(home)
        || (!ui_phase
            && !matches!(
                m.phase.as_str(),
                "first-launch" | "restart" | "collaboration"
            ))
        || (!collaboration && m.allow_loopback_http)
        || ((m.phase == "restart" || ui_phase)
            != m.expected
                .as_ref()
                .is_some_and(serde_json::Value::is_object))
        || (!ui_phase && m.phase == "first-launch" && m.expected.is_some())
        || (ui_phase
            && !m
                .fixture_sha256
                .as_deref()
                .is_some_and(|sha| lower_hex(sha, 64)))
        || (!ui_phase && m.fixture_sha256.is_some())
        || !lower_hex(&m.nonce, 32)
        || !permitted_model
        || m.expected_user_id.is_empty()
        || m.expected_username.is_empty()
        || profile["serverUrl"].as_str() != Some(m.server_url.as_str())
        || profile["userId"].as_str() != Some(m.expected_user_id.as_str())
        || profile["username"].as_str() != Some(m.expected_username.as_str())
    {
        return Err("Project review manifest differs from its private account/model scope".into());
    }
    Ok(())
}

#[cfg(all(feature = "project-ui-review", target_os = "macos"))]
fn load_ui_fixture(home: &Path, expected: &str) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    use std::io::Read;
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};

    let uid = unsafe { libc::geteuid() };
    for (path, mode) in [
        (home.to_path_buf(), 0o700),
        (home.join("native-project-manifest.private.json"), 0o600),
    ] {
        let metadata = std::fs::symlink_metadata(path)
            .map_err(|_| "Isolated project UI review scope is unavailable")?;
        if metadata.file_type().is_symlink()
            || metadata.uid() != uid
            || metadata.mode() & 0o777 != mode
        {
            return Err("Isolated project UI review scope must be owned and private".into());
        }
    }
    let path = home.join("native-project-ui-fixture.private.js");
    ordinary_private(&path, false)?;
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(&path)
        .map_err(|_| "Isolated project UI review fixture is unavailable")?;
    let metadata = file
        .metadata()
        .map_err(|_| "Isolated project UI review fixture is unavailable")?;
    if !metadata.is_file() || metadata.uid() != uid || metadata.mode() & 0o777 != 0o600 {
        return Err("Isolated project UI review fixture must be an owned 0600 file".into());
    }
    const MAX: usize = 256 * 1024;
    let mut bytes = Vec::new();
    file.take((MAX + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|_| "Isolated project UI review fixture could not be read")?;
    if bytes.is_empty() || bytes.len() > MAX || format!("{:x}", Sha256::digest(&bytes)) != expected
    {
        return Err(
            "Isolated project UI review fixture digest or size differs from the manifest".into(),
        );
    }
    String::from_utf8(bytes).map_err(|_| "Isolated project UI review fixture must be UTF-8".into())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SignIn {
    server_url: String,
    username: String,
    password: String,
    allow_loopback_http: bool,
}

fn prepare_sign_in(app: tauri::AppHandle, home: &Path) -> Result<(), String> {
    if !is_review_home(home)
        || [
            "organization-profile.json",
            "echoagent-projects.json",
            "native-project-manifest.private.json",
        ]
        .iter()
        .any(|name| home.join(name).exists())
    {
        return Err("Test sign-in requires a fresh private project review home".into());
    }
    let path = home.join("native-project-sign-in.private.json");
    ordinary_private(&path, false)?;
    if std::fs::metadata(&path)
        .map_err(|_| "Sign-in plan unavailable")?
        .len()
        > 16_384
    {
        return Err("Private sign-in plan exceeds its bound".into());
    }
    let bytes = std::fs::read(&path).map_err(|_| "Sign-in plan unavailable")?;
    std::fs::remove_file(&path).map_err(|_| "Could not consume private sign-in plan")?;
    let sign_in: SignIn =
        serde_json::from_slice(&bytes).map_err(|_| "Invalid private sign-in plan")?;
    validate_origin(&sign_in.server_url, sign_in.allow_loopback_http)?;
    let result_path = home.join("native-project-sign-in-result.private.json");
    tauri::async_runtime::spawn(async move {
        let state = app.state::<crate::org::OrgState>();
        let result = crate::org::org_login(
            app.clone(),
            state,
            sign_in.server_url,
            sign_in.username,
            sign_in.password,
        )
        .await;
        let outcome: &[u8] = if result.is_ok() {
            b"{\"signedIn\":true}"
        } else {
            b"{\"signedIn\":false}"
        };
        let _ = crate::paths::write_private_file(&result_path, outcome);
        crate::request_graceful_exit(app);
    });
    Ok(())
}

pub(crate) fn prepare_at_startup(app: &tauri::AppHandle) -> Result<(), String> {
    if std::env::var("ECHO_DESKTOP_REVIEW").as_deref() != Ok("1")
        || std::env::var("ECHO_DESKTOP_REVIEW_PROJECT").as_deref() != Ok("1")
        || std::env::var("ECHO_DESKTOP_REVIEW_PHASE").as_deref() != Ok("collaboration-prepare")
    {
        return Ok(());
    }
    let home = crate::paths::redirected_data_home().ok_or("Missing project review home")?;
    ordinary_private(&home, true)?;
    if std::env::var_os("ECHO_AGENT_HOME")
        .map(PathBuf::from)
        .as_ref()
        != Some(&home)
    {
        return Err("Project sign-in requires its explicit isolated launch".into());
    }
    // The desktop renderer may still be waiting for its first managed model.
    // Prepare credentials through the host login service before that gate.
    prepare_sign_in(app.clone(), &home)
}

pub(crate) fn launch(window: &tauri::WebviewWindow) -> Result<(), String> {
    require_main_internal(window)?;
    let home = crate::paths::redirected_data_home().ok_or("Missing project review home")?;
    ordinary_private(&home, true)?;
    if std::env::var("ECHO_DESKTOP_REVIEW").as_deref() != Ok("1")
        || std::env::var("ECHO_DESKTOP_REVIEW_PROJECT").as_deref() != Ok("1")
        || std::env::var_os("ECHO_AGENT_HOME")
            .map(PathBuf::from)
            .as_ref()
            != Some(&home)
    {
        return Err("Project review requires its explicit isolated launch".into());
    }
    if std::env::var("ECHO_DESKTOP_REVIEW_PHASE").as_deref() == Ok("collaboration-prepare") {
        return Ok(());
    }
    let read = |name: &str| -> Result<serde_json::Value, String> {
        let path = home.join(name);
        ordinary_private(&path, false)?;
        if std::fs::metadata(&path).map_err(|e| e.to_string())?.len() > 64 * 1024 {
            return Err("Project review manifest exceeds its bound".into());
        }
        serde_json::from_slice(&std::fs::read(path).map_err(|e| e.to_string())?)
            .map_err(|_| "Invalid private project manifest".into())
    };
    let m: Manifest = serde_json::from_value(read("native-project-manifest.private.json")?)
        .map_err(|_| "Invalid private project manifest fields")?;
    validate(&m, &home, &read("organization-profile.json")?)?;
    if std::env::var("ECHO_DESKTOP_REVIEW_PHASE").as_deref() != Ok(m.phase.as_str()) {
        return Err("Project review phase differs".into());
    }
    ordinary_private(&home.join("workspaces"), true)?;
    ordinary_private(&m.cwd, true)?;
    // The collaboration fixture waits for the authenticated organization's runtime
    // model. Legacy project phases retain their isolated bootstrap model.
    if m.phase != "collaboration" && !is_ui_phase(&m.phase) {
        crate::native_review_model::validate_config(
            &home,
            crate::native_review_model::PRIVATE_MODEL_ID,
        )?;
    }
    if STARTED.swap(true, Ordering::AcqRel) {
        return Ok(());
    }
    #[cfg(all(feature = "project-ui-review", target_os = "macos"))]
    if is_ui_phase(&m.phase) {
        let fixture = load_ui_fixture(
            &home,
            m.fixture_sha256
                .as_deref()
                .ok_or("Missing project UI review digest")?,
        )?;
        return window
            .eval(format!(
                "{}\nvoid window.__echoTwoAccountProjectUi({});",
                fixture,
                serde_json::to_string(&m).map_err(|e| e.to_string())?
            ))
            .map_err(|e| e.to_string());
    }
    window
        .eval(format!(
            "{}\nvoid window.__echoNativeProjectReview({});",
            include_str!("../../scripts/fixtures/native-project-review.js"),
            serde_json::to_string(&m).map_err(|e| e.to_string())?
        ))
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> (Manifest, serde_json::Value) {
        let home = PathBuf::from("/private/tmp/echo-native-review-project-test");
        let m = Manifest {
            schema: 1,
            cwd: home.join("workspaces/default"),
            home,
            nonce: "0123456789abcdef0123456789abcdef".into(),
            phase: "first-launch".into(),
            model_id: "organization/MiniMax-M3.1-Flash".into(),
            server_url: "https://org.example:8787".into(),
            expected_user_id: "real-user".into(),
            expected_username: "reviewer".into(),
            expected: None,
            allow_loopback_http: false,
            fixture_sha256: None,
        };
        let profile = serde_json::json!({"serverUrl":m.server_url,"userId":m.expected_user_id,"username":m.expected_username});
        (m, profile)
    }

    #[test]
    fn external_ui_fixture_requires_explicit_macos_review_build_and_digest() {
        let (mut m, profile) = fixture();
        m.phase = "project-ui-owner-setup".into();
        m.expected = Some(serde_json::json!({}));
        assert!(validate(&m, &m.home, &profile).is_err());
        m.fixture_sha256 = Some("a".repeat(64));
        assert_eq!(
            validate(&m, &m.home, &profile).is_ok(),
            cfg!(all(feature = "project-ui-review", target_os = "macos"))
        );
        m.fixture_sha256 = Some("A".repeat(64));
        assert!(validate(&m, &m.home, &profile).is_err());
        m.fixture_sha256 = Some("a".repeat(64));
        m.phase = "collaboration".into();
        m.expected = None;
        assert!(validate(&m, &m.home, &profile).is_err());
    }
    #[test]
    fn project_review_pins_the_real_account_and_isolated_workspace() {
        let (m, profile) = fixture();
        assert!(validate(&m, &m.home, &profile).is_ok());
        for field in ["serverUrl", "userId", "username"] {
            let mut wrong = profile.clone();
            wrong[field] = serde_json::json!("foreign");
            assert!(validate(&m, &m.home, &wrong).is_err());
        }
        let mut wrong = m.clone();
        wrong.cwd = PathBuf::from("/tmp/foreign");
        assert!(validate(&wrong, &m.home, &profile).is_err());
        wrong = m.clone();
        wrong.model_id = "arbitrary-model".into();
        assert!(validate(&wrong, &m.home, &profile).is_err());
    }
    #[test]
    fn project_review_rejects_untrusted_origins_and_unbound_restart() {
        let (m, profile) = fixture();
        for origin in [
            "http://org.example",
            "https://secret@org.example",
            "https://org.example?key=x",
            "https://org.example/path",
        ] {
            let mut wrong = m.clone();
            wrong.server_url = origin.into();
            let mut p = profile.clone();
            p["serverUrl"] = serde_json::json!(origin);
            assert!(validate(&wrong, &m.home, &p).is_err());
        }
        let mut restart = m.clone();
        restart.phase = "restart".into();
        assert!(validate(&restart, &m.home, &profile).is_err());
        restart.expected = Some(serde_json::json!({"projectId":"owned"}));
        assert!(validate(&restart, &m.home, &profile).is_ok());
    }

    #[test]
    fn collaboration_accepts_only_explicit_loopback_http_and_an_org_model() {
        let (mut m, mut profile) = fixture();
        m.phase = "collaboration".into();
        m.model_id = "organization/team-model".into();
        m.server_url = "http://127.0.0.1:8787".into();
        profile["serverUrl"] = serde_json::json!(m.server_url);
        assert!(validate(&m, &m.home, &profile).is_err());
        m.allow_loopback_http = true;
        assert!(validate(&m, &m.home, &profile).is_ok());
        m.model_id = "local/personal-model".into();
        assert!(validate(&m, &m.home, &profile).is_err());
        m.model_id = "organization/team-model".into();
        m.server_url = "http://127.0.0.1.example.org:8787".into();
        profile["serverUrl"] = serde_json::json!(m.server_url);
        assert!(validate(&m, &m.home, &profile).is_err());
    }
}
