#[cfg(not(target_os = "macos"))]
use tauri::LogicalPosition;
use tauri::Window;

#[derive(Clone, Copy)]
#[cfg_attr(
    target_os = "macos",
    derive(serde::Deserialize),
    serde(rename_all = "camelCase")
)]
pub(crate) enum EditAction {
    Cut,
    Copy,
    Paste,
    SelectAll,
}

#[cfg(not(target_os = "macos"))]
impl EditAction {
    fn label(self) -> &'static str {
        match self {
            Self::Cut => "剪切",
            Self::Copy => "复制",
            Self::Paste => "粘贴",
            Self::SelectAll => "全选",
        }
    }
}

#[cfg(not(target_os = "macos"))]
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TextInputActions {
    cut: bool,
    copy: bool,
    paste: bool,
    select_all: bool,
}

#[cfg(not(target_os = "macos"))]
impl TextInputActions {
    fn items(&self) -> [(EditAction, bool); 4] {
        use EditAction::*;
        [
            (Cut, self.cut),
            (Copy, self.copy),
            (Paste, self.paste),
            (SelectAll, self.select_all),
        ]
    }
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
pub(crate) async fn desktop_open_text_input_menu(
    window: Window,
    x: f64,
    y: f64,
    actions: TextInputActions,
) -> Result<(), String> {
    if window.label() != "main" || !x.is_finite() || !y.is_finite() || x < 0.0 || y < 0.0 {
        return Err("无效的输入框菜单来源或位置".into());
    }

    let (reply, result) = tokio::sync::oneshot::channel();
    let target = window.clone();
    window
        .run_on_main_thread(move || {
            let outcome = if target.is_focused().unwrap_or(false) {
                popup(target, LogicalPosition::new(x, y), actions)
            } else {
                Ok(())
            };
            let _ = reply.send(outcome);
        })
        .map_err(|error| error.to_string())?;
    result.await.map_err(|error| error.to_string())?
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub(crate) async fn desktop_apply_text_input_edit(
    window: Window,
    action: EditAction,
) -> Result<(), String> {
    use objc2::{sel, MainThreadMarker};
    use objc2_app_kit::NSApplication;

    if window.label() != "main" {
        return Err("无效的输入框编辑来源".into());
    }

    let (reply, result) = tokio::sync::oneshot::channel();
    let target = window.clone();
    window
        .run_on_main_thread(move || {
            let accepted = target.is_focused().unwrap_or(false)
                && MainThreadMarker::new().is_some_and(|marker| {
                    let selector = match action {
                        EditAction::Cut => sel!(cut:),
                        EditAction::Copy => sel!(copy:),
                        EditAction::Paste => sel!(paste:),
                        EditAction::SelectAll => sel!(selectAll:),
                    };
                    // The fixed AppKit actions take an optional sender. A nil
                    // target routes to the focused WebKit responder as before.
                    unsafe {
                        NSApplication::sharedApplication(marker)
                            .sendAction_to_from(selector, None, None)
                    }
                });
            let _ = reply.send(accepted);
        })
        .map_err(|error| error.to_string())?;
    if result.await.map_err(|error| error.to_string())? {
        Ok(())
    } else {
        Err("输入框未接受编辑操作".into())
    }
}

#[cfg(not(target_os = "macos"))]
fn popup(
    window: Window,
    position: LogicalPosition<f64>,
    actions: TextInputActions,
) -> Result<(), String> {
    use tauri::menu::{ContextMenu, Menu, MenuItem, PredefinedMenuItem};

    let menu = (|| -> tauri::Result<_> {
        let menu = Menu::new(&window)?;
        for (action, enabled) in actions.items() {
            if matches!(action, EditAction::SelectAll) {
                menu.append(&PredefinedMenuItem::separator(&window)?)?;
            }
            let label = action.label();
            if enabled {
                let item = match action {
                    EditAction::Cut => PredefinedMenuItem::cut(&window, Some(label)),
                    EditAction::Copy => PredefinedMenuItem::copy(&window, Some(label)),
                    EditAction::Paste => PredefinedMenuItem::paste(&window, Some(label)),
                    EditAction::SelectAll => PredefinedMenuItem::select_all(&window, Some(label)),
                }?;
                menu.append(&item)?;
            } else {
                menu.append(&MenuItem::new(&window, label, false, None::<&str>)?)?;
            }
        }
        Ok(menu)
    })()
    .map_err(|error| error.to_string())?;

    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            SetMenuItemInfoW, MENUITEMINFOW, MIIM_STRING,
        };

        let handle = menu.hpopupmenu().map_err(|error| error.to_string())?;
        for (index, (action, _)) in [0, 1, 2, 4].into_iter().zip(actions.items()) {
            let mut label: Vec<u16> = action.label().encode_utf16().chain([0]).collect();
            let info = MENUITEMINFOW {
                cbSize: std::mem::size_of::<MENUITEMINFOW>() as u32,
                fMask: MIIM_STRING,
                dwTypeData: label.as_mut_ptr(),
                ..Default::default()
            };
            // This changes just the caption on the live popup, keeping its native action.
            if unsafe { SetMenuItemInfoW(handle as _, index, 1, &info) } == 0 {
                return Err(std::io::Error::last_os_error().to_string());
            }
        }
    }

    menu.popup_at(window, position)
        .map_err(|error| error.to_string())
}
