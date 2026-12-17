use std::path::{Path, PathBuf};

use echo_agent_tools::implementations::skills::discovery::desktop_skill_catalog;
use echo_agent_tools::util::desktop_capabilities::{self as catalog, Installations};
use fs2::FileExt;
use serde::{Deserialize, Serialize};

use crate::harness::{skills::refresh_live_skills, state::HarnessState};

static INSTALLATION_UPDATE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum BuiltinStatus {
    NotInstalled,
    Installed,
    Unavailable,
}

pub(crate) fn register(root: PathBuf) -> std::io::Result<()> {
    catalog::register(
        root,
        crate::paths::echo_agent_home_dir().join("desktop-capabilities/installed.json"),
    )
}

pub(crate) fn installations() -> Result<Installations, String> {
    Installations::read().map_err(|error| format!("读取内置目录的安装状态失败：{error}"))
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
    let (path, linked_skills) = match kind {
        BuiltinKind::Skill => (
            skills
                .iter()
                .find(|skill| skill.name == name)
                .ok_or("内置技能不存在，请刷新列表")?
                .path
                .clone(),
            Vec::new(),
        ),
        BuiltinKind::Expert => {
            let expert = crate::agents_store::desktop_expert_catalog()?
                .into_iter()
                .find(|expert| expert.name == name)
                .ok_or("内置专家不存在，请刷新列表")?;
            (expert.path, expert.skills)
        }
    };
    let relative = catalog::catalog_path(Path::new(&path)).ok_or("内置资源路径无效")?;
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
    current.set(relative, installed);
    let mut refresh_skills = matches!(kind, BuiltinKind::Skill);
    if installed {
        for skill in skills.iter().filter(|skill| {
            linked_skills
                .iter()
                .any(|name| name.strip_prefix("bundled:").unwrap_or(name) == skill.name)
        }) {
            let relative =
                catalog::catalog_path(Path::new(&skill.path)).ok_or("关联技能路径无效")?;
            if !current.contains(&relative) {
                current.set(relative, true);
                refresh_skills = true;
            }
        }
        if refresh_skills {
            crate::harness::policy::require_feature("skills")?;
            crate::harness::policy::require_skill_upload()?;
        }
    }
    let bytes = current.encode().map_err(|error| error.to_string())?;
    crate::paths::write_private_file(installation_file, &bytes)?;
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
    let refresh = tauri::async_runtime::spawn_blocking(move || update(kind, &name, installed))
        .await
        .map_err(|error| format!("更新内置安装状态失败：{error}"))??;
    if refresh {
        refresh_live_skills(&state).await?;
    }
    Ok(())
}
