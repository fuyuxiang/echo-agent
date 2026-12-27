use super::{FileApplication, APPLICATION_UNAVAILABLE};
use std::ffi::OsStr;
use std::os::windows::ffi::OsStrExt;
use std::path::Path;
use windows::core::{PCWSTR, PWSTR};
use windows::Win32::System::Com::{
    CoInitializeEx, CoTaskMemFree, CoUninitialize, IDataObject, COINIT_APARTMENTTHREADED,
};
use windows::Win32::UI::Shell::{
    AssocQueryStringW, BHID_DataObject, IAssocHandler, IShellItem, SHAssocEnumHandlers,
    SHCreateItemFromParsingName, ASSOCF_NONE, ASSOCSTR, ASSOCSTR_APPID, ASSOCSTR_EXECUTABLE,
    ASSOCSTR_FRIENDLYAPPNAME, ASSOCSTR_PROGID, ASSOC_FILTER_NONE,
};

struct ComApartment;

impl ComApartment {
    fn enter() -> Result<Self, String> {
        unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }
            .ok()
            .map(|()| Self)
            .map_err(|error| format!("无法初始化系统文件关联：{error}"))
    }
}

impl Drop for ComApartment {
    fn drop(&mut self) {
        unsafe { CoUninitialize() };
    }
}

fn wide(value: &OsStr) -> Vec<u16> {
    value.encode_wide().chain(std::iter::once(0)).collect()
}

fn owned_shell_string(raw: PWSTR) -> Option<String> {
    if raw.is_null() {
        return None;
    }
    let value = unsafe { raw.to_string() }.ok();
    unsafe { CoTaskMemFree(Some(raw.0.cast())) };
    value.filter(|value| !value.is_empty())
}

fn association_string(extension: PCWSTR, field: ASSOCSTR) -> Option<String> {
    let mut size = 0;
    let _ = unsafe {
        AssocQueryStringW(
            ASSOCF_NONE,
            field,
            extension,
            PCWSTR::null(),
            None,
            &mut size,
        )
    };
    if size == 0 {
        return None;
    }
    let mut data = vec![0u16; size as usize];
    unsafe {
        AssocQueryStringW(
            ASSOCF_NONE,
            field,
            extension,
            PCWSTR::null(),
            Some(PWSTR(data.as_mut_ptr())),
            &mut size,
        )
        .ok()
        .ok()?;
    }
    let length = data
        .iter()
        .position(|&word| word == 0)
        .unwrap_or(data.len());
    String::from_utf16(&data[..length])
        .ok()
        .filter(|text| !text.is_empty())
}

fn handlers(path: &Path) -> Result<Vec<(FileApplication, Option<IAssocHandler>)>, String> {
    let Some(extension) = path.extension() else {
        return Ok(Vec::new());
    };
    let mut dotted = std::ffi::OsString::from(".");
    dotted.push(extension);
    let extension = wide(&dotted);
    let extension = PCWSTR(extension.as_ptr());
    let default_exec = association_string(extension, ASSOCSTR_EXECUTABLE);
    let default_id = association_string(extension, ASSOCSTR_APPID);
    let default_progid = association_string(extension, ASSOCSTR_PROGID);
    let default_name = association_string(extension, ASSOCSTR_FRIENDLYAPPNAME);
    let mut apps = Vec::new();
    if let Ok(enumerator) = unsafe { SHAssocEnumHandlers(extension, ASSOC_FILTER_NONE) } {
        loop {
            let mut item = [None];
            unsafe { enumerator.Next(&mut item, None) }
                .map_err(|error| format!("无法读取系统应用列表：{error}"))?;
            let [Some(handler)] = item else { break };
            let Some(id) = unsafe { handler.GetName() }
                .ok()
                .and_then(owned_shell_string)
            else {
                continue;
            };
            let Some(name) = unsafe { handler.GetUIName() }
                .ok()
                .and_then(owned_shell_string)
            else {
                continue;
            };
            let is_default = [
                default_exec.as_deref(),
                default_id.as_deref(),
                default_progid.as_deref(),
            ]
            .into_iter()
            .flatten()
            .any(|value| value.eq_ignore_ascii_case(&id));
            apps.push((
                FileApplication {
                    id,
                    name,
                    is_default,
                },
                Some(handler),
            ));
        }
    }
    // Some packaged apps have no directly comparable executable association.
    if !apps.iter().any(|(app, _)| app.is_default) {
        if let Some(name) = default_name {
            apps.push((
                FileApplication {
                    id: "system-default".into(),
                    name,
                    is_default: true,
                },
                None,
            ));
        }
    }
    Ok(apps)
}

pub(super) fn list(path: &Path) -> Result<Vec<FileApplication>, String> {
    let _apartment = ComApartment::enter()?;
    Ok(handlers(path)?.into_iter().map(|(app, _)| app).collect())
}

pub(super) fn open(path: &Path, id: &str) -> Result<(), String> {
    let _apartment = ComApartment::enter()?;
    let (app, handler) = handlers(path)?
        .into_iter()
        .find(|(app, _)| app.id == id)
        .ok_or(APPLICATION_UNAVAILABLE)?;
    let Some(handler) = handler else {
        return open::that(path)
            .map_err(|error| format!("无法用 {} 打开此文件：{error}", app.name));
    };
    let file_path = wide(dunce::simplified(path).as_os_str());
    let result = unsafe {
        SHCreateItemFromParsingName::<_, _, IShellItem>(PCWSTR(file_path.as_ptr()), None)
            .and_then(|item| item.BindToHandler::<_, IDataObject>(None, &BHID_DataObject))
            .and_then(|file| handler.Invoke(&file))
    };
    result.map_err(|error| format!("无法用 {} 打开此文件：{error}", app.name))
}
