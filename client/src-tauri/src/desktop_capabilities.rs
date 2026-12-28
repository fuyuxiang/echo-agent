use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;

use echo_agent_tools::implementations::skills::discovery::desktop_skill_catalog;
use echo_agent_tools::util::desktop_capabilities::{self as catalog, Installations};
use fs2::FileExt;
use serde::{Deserialize, Serialize};

use crate::harness::{skills::refresh_skills_with_tx, state::HarnessState};

static INSTALLATION_UPDATE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
static SKILL_INSTALLATION_REVISION: AtomicU64 = AtomicU64::new(0);
static ACKNOWLEDGED_SKILL_INSTALLATION: AtomicU64 = AtomicU64::new(0);
static CATALOG_ERROR: OnceLock<String> = OnceLock::new();
static PREVIOUS_RESOURCE_ROOT: OnceLock<PathBuf> = OnceLock::new();
const MANIFEST: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/desktop-capabilities.json"));

fn resource_root(
    development: bool,
    source: &Path,
    resources: Result<PathBuf, String>,
) -> Result<PathBuf, String> {
    if development {
        Ok(source.to_owned())
    } else {
        resources.map(|root| root.join("desktop-capabilities"))
    }
}

pub(crate) fn initialize(app: &tauri::AppHandle) {
    use tauri::Manager;
    let development = tauri::is_dev();
    let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/desktop-capabilities");
    let resources = app.path().resource_dir().map_err(|error| error.to_string());
    let previous_root = if development {
        resources
            .as_ref()
            .ok()
            .and_then(|root| dunce::canonicalize(root).ok())
            .map(|root| root.join("desktop-capabilities"))
    } else if cfg!(debug_assertions) {
        // Older debug packages could read the checkout on the build machine.
        source
            .parent()
            .and_then(|root| dunce::canonicalize(root).ok())
            .map(|root| root.join("desktop-capabilities"))
    } else {
        None
    };
    let result = resource_root(development, &source, resources).and_then(|root| {
        register(root.clone(), previous_root)
            .map_err(|error| format!("{}：{error}", root.display()))?;
        tracing::info!(%development, path = %root.display(), "registered desktop capabilities");
        Ok(())
    });
    if let Err(error) = result {
        tracing::warn!(%development, %error, "could not load bundled desktop capabilities");
        let _ = CATALOG_ERROR.set(format!("内置专家和技能目录加载失败：{error}"));
    }
}

#[tauri::command]
pub(crate) fn desktop_builtin_catalog_error() -> Option<String> {
    CATALOG_ERROR.get().cloned()
}

fn legacy_expert_at<'a>(
    experts: &'a [catalog::Expert],
    root: &Path,
    path: &Path,
    name: &str,
) -> Option<&'a catalog::Expert> {
    let path = dunce::simplified(path);
    let relative = path.strip_prefix(root).ok()?;
    if !relative
        .components()
        .all(|component| matches!(component, std::path::Component::Normal(_)))
    {
        return None;
    }
    // A clean build can remove the old copy. If the file still exists, reject
    // aliases that resolve outside the known resource location.
    match dunce::canonicalize(path) {
        Ok(actual) if actual == path => (),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
        _ => return None,
    }
    experts
        .iter()
        .find(|expert| expert.path == relative && expert.name == name)
}

pub(crate) fn legacy_expert(path: &Path, name: &str) -> Option<&'static catalog::Expert> {
    catalog::root()
        .into_iter()
        .chain(PREVIOUS_RESOURCE_ROOT.get().map(PathBuf::as_path))
        .find_map(|root| legacy_expert_at(catalog::experts(), root, path, name))
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum BuiltinStatus {
    NotInstalled,
    Installed,
    Unavailable,
}

pub(crate) fn register(root: PathBuf, previous_root: Option<PathBuf>) -> std::io::Result<()> {
    catalog::register(
        root,
        crate::paths::echo_agent_home_dir().join("desktop-capabilities/installed.json"),
        MANIFEST,
    )?;
    if let Some(root) = previous_root {
        let _ = PREVIOUS_RESOURCE_ROOT.set(root);
    }
    Ok(())
}

pub(crate) fn installations() -> Result<Installations, String> {
    Installations::read().map_err(|error| format!("读取内置目录的安装状态失败：{error}"))
}

pub(crate) fn validate_packaged(resources: &Path) -> Result<(), String> {
    let root = dunce::canonicalize(resources.join("desktop-capabilities"))
        .map_err(|error| error.to_string())?;
    if catalog::root() != Some(root.as_path()) {
        return Err("Desktop capabilities did not load from packaged resources".into());
    }
    let experts = crate::agents_store::desktop_expert_catalog()?;
    let actual_experts: std::collections::BTreeSet<_> =
        experts.iter().map(|expert| expert.name.as_str()).collect();
    let expected_experts: std::collections::BTreeSet<_> = catalog::experts()
        .iter()
        .map(|expert| expert.name.as_str())
        .collect();
    let skills = desktop_skill_catalog();
    let actual_skills: std::collections::BTreeSet<_> =
        skills.iter().map(|skill| skill.name.as_str()).collect();
    let expected_skills: std::collections::BTreeSet<_> =
        catalog::skill_paths().map(|(name, _)| name).collect();
    if expected_experts.is_empty()
        || expected_skills.is_empty()
        || experts.len() != expected_experts.len()
        || skills.len() != expected_skills.len()
        || actual_experts != expected_experts
        || actual_skills != expected_skills
    {
        return Err("Packaged desktop catalog does not match its published manifest".into());
    }
    Ok(())
}

pub(crate) fn catalog_only_status(state: &Installations, path: &str) -> BuiltinStatus {
    if catalog::catalog_path(Path::new(path)).is_some_and(|path| state.contains(&path)) {
        BuiltinStatus::Unavailable
    } else {
        BuiltinStatus::NotInstalled
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum BuiltinKind {
    Skill,
    Expert,
}

pub(crate) fn update(kind: BuiltinKind, name: &str, installed: bool) -> Result<bool, String> {
    let installation_file = catalog::installation_file().ok_or("内置目录未加载")?;
    let skills = desktop_skill_catalog();
    let (path, linked_skills): (_, &[String]) = match kind {
        BuiltinKind::Skill => (
            skills
                .iter()
                .find(|skill| skill.name == name)
                .ok_or("内置技能不存在，请刷新列表")?
                .path
                .clone(),
            &[],
        ),
        BuiltinKind::Expert => {
            let expert = catalog::experts()
                .iter()
                .find(|expert| expert.name == name)
                .ok_or("内置专家不存在，请刷新列表")?;
            let root = catalog::root().ok_or("内置目录未加载")?;
            (
                root.join(&expert.path).to_string_lossy().into_owned(),
                &expert.skills,
            )
        }
    };
    let relative = catalog::catalog_path(Path::new(&path)).ok_or("内置资源路径无效")?;
    if matches!(kind, BuiltinKind::Skill) && catalog::is_internal_skill(Path::new(&path)) {
        return Ok(false);
    }
    let lock_path = installation_file.with_extension("lock");
    let parent = lock_path.parent().ok_or("内置安装目录无效")?;
    std::fs::create_dir_all(parent).map_err(|error| format!("创建内置安装目录失败：{error}"))?;
    let lock = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .open(lock_path)
        .map_err(|error| format!("打开内置安装锁失败：{error}"))?;
    lock.lock_exclusive()
        .map_err(|error| format!("锁定内置安装状态失败：{error}"))?;
    let mut current = installations()?;
    let mut changed = current.contains(&relative) != installed;
    current.set(relative, installed);
    let is_skill = matches!(kind, BuiltinKind::Skill);
    let mut refresh_skills = is_skill && changed;
    if installed {
        for name in linked_skills {
            let name = name.strip_prefix("bundled:").unwrap_or(name);
            let skill = skills
                .iter()
                .find(|skill| skill.name == name)
                .ok_or_else(|| format!("关联内置技能不可用：{name}"))?;
            let relative =
                catalog::catalog_path(Path::new(&skill.path)).ok_or("关联技能路径无效")?;
            if !current.contains(&relative) {
                current.set(relative, true);
                changed = true;
                refresh_skills = true;
            }
        }
        if is_skill || refresh_skills {
            crate::harness::policy::require_feature("skills")?;
            crate::harness::policy::require_skill_upload()?;
        }
    }
    if changed {
        let bytes = current.encode().map_err(|error| error.to_string())?;
        crate::paths::write_private_file(installation_file, &bytes)?;
    }
    // The blocking transaction owns this update even if the IPC caller leaves.
    if refresh_skills {
        SKILL_INSTALLATION_REVISION.fetch_add(1, Ordering::SeqCst);
    }
    Ok(refresh_skills)
}

#[tauri::command]
pub(crate) async fn desktop_builtin_set_installed(
    state: tauri::State<'_, HarnessState>,
    kind: BuiltinKind,
    name: String,
    installed: bool,
) -> Result<(), String> {
    let _guard = INSTALLATION_UPDATE.lock().await;
    tauri::async_runtime::spawn_blocking(move || update(kind, &name, installed))
        .await
        .map_err(|error| format!("更新内置安装状态失败：{error}"))??;
    let revision = SKILL_INSTALLATION_REVISION.load(Ordering::SeqCst);
    if revision == ACKNOWLEDGED_SKILL_INSTALLATION.load(Ordering::SeqCst) {
        return Ok(());
    }
    let sender = state.tx.lock().unwrap().clone();
    if let Some(sender) = sender {
        refresh_and_acknowledge(&state, &sender, revision).await?;
    }
    Ok(())
}

pub(crate) async fn reload_skills(state: &HarnessState) -> Result<(), String> {
    let _guard = INSTALLATION_UPDATE.lock().await;
    let revision = SKILL_INSTALLATION_REVISION.load(Ordering::SeqCst);
    let sender = state
        .tx
        .lock()
        .unwrap()
        .clone()
        .ok_or("agent not initialized")?;
    refresh_and_acknowledge(state, &sender, revision).await
}

async fn refresh_and_acknowledge(
    state: &HarnessState,
    sender: &echo_agent_acp::AcpAgentTx,
    revision: u64,
) -> Result<(), String> {
    refresh_skills_with_tx(sender).await?;
    state
        .with_current_runtime(sender, || {
            ACKNOWLEDGED_SKILL_INSTALLATION.store(revision, Ordering::SeqCst);
        })
        .ok_or_else(|| "技能配置已保存，但运行时已切换，请重试刷新".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn source_and_package_use_their_own_resource_root() {
        let source = Path::new("checkout/resources/desktop-capabilities");
        let resources = || Ok(PathBuf::from("app/Resources"));
        assert_eq!(resource_root(true, source, resources()).unwrap(), source);
        assert_eq!(
            resource_root(false, source, resources()).unwrap(),
            Path::new("app/Resources/desktop-capabilities")
        );
        assert_eq!(
            resource_root(true, source, Err("copy missing".into())).unwrap(),
            source
        );
        assert!(resource_root(false, source, Err("bundle missing".into())).is_err());
    }

    #[test]
    fn legacy_path_requires_a_known_root_and_matching_expert_name() {
        let scratch = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(scratch.path()).unwrap();
        let manifest: serde_json::Value = serde_json::from_slice(MANIFEST).unwrap();
        let experts: Vec<catalog::Expert> =
            serde_json::from_value(manifest["experts"].clone()).unwrap();
        let expert = experts
            .iter()
            .find(|entry| entry.id == "software-development")
            .unwrap();
        let copied = root.join("target/debug/desktop-capabilities");
        assert_eq!(
            legacy_expert_at(&experts, &copied, &copied.join(&expert.path), &expert.name)
                .map(|entry| entry.id.as_str()),
            Some(expert.id.as_str())
        );
        assert!(
            legacy_expert_at(&experts, &copied, &root.join(&expert.path), &expert.name).is_none()
        );
        assert!(
            legacy_expert_at(&experts, &copied, &copied.join(&expert.path), "另一位专家").is_none()
        );
    }
}
