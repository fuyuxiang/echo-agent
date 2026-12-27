use super::{FileApplication, APPLICATION_UNAVAILABLE};
use gio::prelude::*;
use std::path::Path;

fn handlers(file: &gio::File) -> Result<Vec<(FileApplication, gio::AppInfo)>, String> {
    let info = file
        .query_info(
            "standard::content-type",
            gio::FileQueryInfoFlags::NONE,
            gio::Cancellable::NONE,
        )
        .map_err(|error| format!("无法识别文件类型：{error}"))?;
    let Some(content_type) = info.content_type() else {
        return Ok(Vec::new());
    };
    let default = gio::AppInfo::default_for_type(&content_type, false);
    Ok(default
        .iter()
        .cloned()
        .chain(gio::AppInfo::all_for_type(&content_type))
        .filter_map(|app| {
            let is_default = default.as_ref().is_some_and(|item| item.equal(&app));
            let id = match app.id() {
                Some(id) => id.to_string(),
                None if is_default => "system-default".to_owned(),
                None => return None,
            };
            Some((
                FileApplication {
                    id,
                    name: app.display_name().to_string(),
                    is_default,
                },
                app,
            ))
        })
        .collect())
}

pub(super) fn list(path: &Path) -> Result<Vec<FileApplication>, String> {
    Ok(handlers(&gio::File::for_path(path))?
        .into_iter()
        .map(|(app, _)| app)
        .collect())
}

pub(super) fn open(path: &Path, id: &str) -> Result<(), String> {
    let file = gio::File::for_path(path);
    let (app, handler) = handlers(&file)?
        .into_iter()
        .find(|(app, _)| app.id == id)
        .ok_or(APPLICATION_UNAVAILABLE)?;
    handler
        .launch(&[file], None::<&gio::AppLaunchContext>)
        .map_err(|error| format!("无法用 {} 打开此文件：{error}", app.name))
}
