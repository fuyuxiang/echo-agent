//! The host may narrow this set for a particular session. A registered
//! namespace alone does not authorize new integrations or nested tool names.
pub fn allowed(name: &str) -> bool {
    matches!(
        name,
        "echoagent-office__office_create"
            | "echoagent-office__office_revise_docx"
            | "echoagent-office__office_calculate"
            | "echoagent-office__office_check_invoice_amounts"
            | "echoagent-office__office_verify"
            | "echoagent-office__office_document_read"
            | "echoagent-office__office_document_update"
            | "echoagent-office__assistant_product"
            | "echoagent-office__assistant_preferences"
            | "echoagent-office__assistant_tasks"
            | "echoagent-office__assistant_task_action"
            | "echoagent-office__assistant_files"
            | "echoagent-office__assistant_file_action"
            | "echoagent-office__assistant_audio"
            | "echoagent-live-info__search_web"
            | "echoagent-live-info__weather_forecast"
    )
}

/// Only the workspace-scoped office handlers and a separately checked input
/// reader may be called from a shared project execution.
pub fn shared_task(name: &str) -> bool {
    matches!(name, "read_file" | "echoagent-office__office_read_task_document")
        || (name.starts_with("echoagent-office__office_") && allowed(name))
}

pub fn shared_read(session: &str, arguments: &str) -> bool {
    let Ok(input) = serde_json::from_str::<serde_json::Value>(arguments) else {
        return false;
    };
    let Some(raw) = input["target_file"].as_str() else {
        return false;
    };
    let file = std::path::Path::new(raw);
    file.is_absolute()
        && file.symlink_metadata().is_ok_and(|meta| meta.is_file())
        && dunce::canonicalize(file).is_ok_and(|path| {
            echo_agent_tools::desktop_outputs::is_input(session, &path)
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_tasks_cannot_dispatch_personal_or_unbounded_tools() {
        assert!(shared_task("echoagent-office__office_create"));
        assert!(shared_task("echoagent-office__office_read_task_document"));
        assert!(!allowed("echoagent-office__office_read_task_document"));
        assert!(!shared_task("echoagent-office__office_read_task_document__extra"));
        assert!(shared_task("read_file"));
        for name in ["use_tool", "search_tool", "bash", "Agent", "echoagent-office__assistant_product",
            "echoagent-office__assistant_files", "echoagent-live-info__search_web",
            "connector__list", "echoagent-office__office_create__shell", "write_file"] {
            assert!(!shared_task(name), "{name}");
        }
    }

    #[test]
    fn similar_prefixes_are_not_registered_tools() {
        assert!(allowed("echoagent-office__office_create"));
        assert!(allowed("echoagent-live-info__search_web"));
        for tool in [
            "echoagent-office__assistant_task_action__extra",
            "echoagent-live-info__run_command",
            "echoagent-automation__list",
            "echoagent-office__assistant_files ",
            "echoagent-office__",
            "bash",
        ] {
            assert!(!allowed(tool), "{tool}");
        }
    }
}
