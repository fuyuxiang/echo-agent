use std::collections::HashSet;
use std::path::Path;

use serde::Serialize;

#[cfg(target_os = "linux")]
#[path = "file_applications/linux.rs"]
mod platform;
#[cfg(target_os = "macos")]
#[path = "file_applications/macos.rs"]
mod platform;
#[cfg(target_os = "windows")]
#[path = "file_applications/windows.rs"]
mod platform;

const APPLICATION_UNAVAILABLE: &str = "该应用已不可用，请重新打开列表选择";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileApplication {
    id: String,
    name: String,
    is_default: bool,
}

pub(super) fn list(path: &Path) -> Result<Vec<FileApplication>, String> {
    let mut apps = platform::list(path)?;
    apps.sort_by_key(|app| !app.is_default);
    let mut seen = HashSet::new();
    apps.retain(|app| seen.insert(app.id.clone()));
    Ok(apps)
}

pub(super) fn open(path: &Path, id: &str) -> Result<(), String> {
    platform::open(path, id)
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
mod platform {
    use super::*;

    pub(super) fn list(_: &Path) -> Result<Vec<FileApplication>, String> {
        Ok(Vec::new())
    }

    pub(super) fn open(_: &Path, _: &str) -> Result<(), String> {
        Err(APPLICATION_UNAVAILABLE.into())
    }
}
