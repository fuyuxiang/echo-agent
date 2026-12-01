use tauri::{LogicalPosition, Window};

#[derive(Clone, Copy)]
enum EditAction {
    Cut,
    Copy,
    Paste,
    SelectAll,
}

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

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TextInputActions {
    cut: bool,
    copy: bool,
    paste: bool,
    select_all: bool,
}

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
fn popup(
    window: Window,
    position: LogicalPosition<f64>,
    actions: TextInputActions,
) -> Result<(), String> {
    use objc2::{rc::Retained, MainThreadMarker};
    use objc2_app_kit::NSView;
    use objc2_foundation::NSPoint;

    let marker = MainThreadMarker::new().ok_or("编辑菜单需要在 AppKit 主线程显示")?;
    let view = window.ns_view().map_err(|error| error.to_string())?;
    // Hold the view even if the window closes while AppKit tracks the menu.
    let view = unsafe { Retained::retain(view.cast::<NSView>()) }.ok_or("主窗口视图不可用")?;
    let menu = macos_menu(marker, actions);
    let bounds = view.bounds();
    let y = position.y.min(bounds.size.height);
    let point = NSPoint::new(
        bounds.origin.x + position.x.min(bounds.size.width),
        bounds.origin.y
            + if view.isFlipped() {
                y
            } else {
                bounds.size.height - y
            },
    );
    menu.popUpMenuPositioningItem_atLocation_inView(None, point, Some(&view));
    Ok(())
}

#[cfg(target_os = "macos")]
fn macos_menu(
    marker: objc2::MainThreadMarker,
    actions: TextInputActions,
) -> objc2::rc::Retained<objc2_app_kit::NSMenu> {
    use objc2::sel;
    use objc2_app_kit::{NSMenu, NSMenuItem};
    use objc2_foundation::{ns_string, NSString};

    let menu = NSMenu::new(marker);
    menu.setAutoenablesItems(false);
    for (action, enabled) in actions.items() {
        if matches!(action, EditAction::SelectAll) {
            menu.addItem(&NSMenuItem::separatorItem(marker));
        }
        let selector = match action {
            EditAction::Cut => sel!(cut:),
            EditAction::Copy => sel!(copy:),
            EditAction::Paste => sel!(paste:),
            EditAction::SelectAll => sel!(selectAll:),
        };
        // A nil target uses WebKit's first responder. An empty key equivalent
        // keeps the shortcut column out of this popup only.
        let item = unsafe {
            NSMenuItem::initWithTitle_action_keyEquivalent(
                marker.alloc(),
                &NSString::from_str(action.label()),
                Some(selector),
                ns_string!(""),
            )
        };
        item.setEnabled(enabled);
        menu.addItem(&item);
    }
    menu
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
