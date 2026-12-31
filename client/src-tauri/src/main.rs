// Prevent additional console window on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    if std::env::args().nth(1).as_deref() == Some("--echo-document-pdf") {
        unsafe extern "C" {
            fn echo_document_pdf() -> i32;
        }
        // A dedicated sandboxed process. Never bootstrap Tauri or model clients.
        std::process::exit(unsafe { echo_document_pdf() });
    }
    if std::env::args().nth(1).as_deref() == Some("--echo-native-helper") {
        if echoagent_lib::run_native_helper().is_err() {
            std::process::exit(1);
        }
        return;
    }
    echoagent_lib::run()
}
