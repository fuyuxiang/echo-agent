use super::{FileApplication, APPLICATION_UNAVAILABLE};
use objc2::rc::autoreleasepool;
use objc2_app_kit::NSWorkspace;
use objc2_foundation::{NSFileManager, NSString, NSURL};
use std::path::{Path, PathBuf};
use std::process::Command;

pub(super) fn list(path: &Path) -> Result<Vec<FileApplication>, String> {
    autoreleasepool(|_| {
        let url = NSURL::from_file_path(path).ok_or("文件路径无效")?;
        let workspace = NSWorkspace::sharedWorkspace();
        let default = workspace
            .URLForApplicationToOpenURL(&url)
            .and_then(|app| app.to_file_path());
        let paths = workspace.URLsForApplicationsToOpenURL(&url);
        let file_manager = NSFileManager::defaultManager();
        Ok(default
            .iter()
            .cloned()
            .chain(paths.iter().filter_map(|app| app.to_file_path()))
            .filter_map(|app: PathBuf| {
                let id = app.to_str()?;
                let name = file_manager
                    .displayNameAtPath(&NSString::from_str(id))
                    .to_string();
                Some(FileApplication {
                    id: id.to_owned(),
                    name: name.strip_suffix(".app").unwrap_or(&name).to_owned(),
                    is_default: default.as_ref() == Some(&app),
                })
            })
            .collect())
    })
}

pub(super) fn open(path: &Path, id: &str) -> Result<(), String> {
    let app = list(path)?
        .into_iter()
        .find(|app| app.id == id)
        .ok_or(APPLICATION_UNAVAILABLE)?;
    let output = Command::new("/usr/bin/open")
        .arg("-a")
        .arg(&app.id)
        .arg(path)
        .output()
        .map_err(|error| format!("打开文件失败：{error}"))?;
    if !output.status.success() {
        return Err(format!("无法用 {} 打开此文件", app.name));
    }
    Ok(())
}
