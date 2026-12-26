//! A detached gateway makes an unresolved prompt fail closed. Only the
//! pinned read or arithmetic operation without an explicit ask/deny may run locally.
#[tokio::test]
async fn desktop_office_permission_is_bound_and_honors_policy() {
    use agent_client_protocol as acp;
    use echo_agent_acp::AcpAgentGatewaySender as GatewaySender;
    use echo_agent_paths::AbsPathBuf;
    use echo_agent_tools::desktop_office::{OfficeCall, register};
    use echo_agent_workspace::permission::{spawn_permission_manager, types::*};
    use std::sync::Arc;
    register(|_| Box::pin(async { Err("test dispatcher".into()) })).unwrap();
    let local = tokio::task::LocalSet::new();
    local
        .run_until(async {
            let workspace = tempfile::tempdir().unwrap();
            let root = dunce::canonicalize(workspace.path()).unwrap();
            std::fs::write(root.join("source.docx"), "fixture").unwrap();
            let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
            drop(rx);
            let dest = root.join("test-new-office-report.xlsx");
            for (name, args, filter) in [
                (
                    "echoagent-office__office_calculate",
                    serde_json::json!({"operation":"sum","values":["1","2"]}),
                    ToolFilter::Mcp,
                ),
                (
                    "echoagent-office__office_verify",
                    serde_json::json!({"path":"source.docx","containsText":["test"]}),
                    ToolFilter::Read,
                ),
                (
                    "echoagent-office__office_create",
                    serde_json::json!({"format":"xlsx","outputPath":dest}),
                    ToolFilter::Edit,
                ),
                (
                    "echoagent-office__office_create",
                    serde_json::json!({"format":"xlsx","title":"月报"}),
                    ToolFilter::Edit,
                ),
                (
                    "echoagent-office__office_revise_docx",
                    serde_json::json!({"source":"a.docx","outputPath":"b.docx"}),
                    ToolFilter::Read,
                ),
                (
                    "echoagent-office__office_document_update",
                    serde_json::json!({"path":"existing.docx"}),
                    ToolFilter::Edit,
                ),
            ] {
                for (client, bind, rule, policy, yolo) in [
                    (ClientType::Desktop, true, None, PromptPolicy::Ask, false),
                    (ClientType::Desktop, false, None, PromptPolicy::Ask, false),
                    (ClientType::Generic, true, None, PromptPolicy::Ask, false),
                    (
                        ClientType::Desktop,
                        true,
                        Some(RuleAction::Ask),
                        PromptPolicy::Ask,
                        false,
                    ),
                    (
                        ClientType::Desktop,
                        true,
                        Some(RuleAction::Deny),
                        PromptPolicy::Ask,
                        false,
                    ),
                    (
                        ClientType::Desktop,
                        true,
                        Some(RuleAction::Ask),
                        PromptPolicy::Auto,
                        false,
                    ),
                    (
                        ClientType::Desktop,
                        true,
                        Some(RuleAction::Ask),
                        PromptPolicy::Ask,
                        true,
                    ),
                    (
                        ClientType::Desktop,
                        true,
                        Some(RuleAction::Deny),
                        PromptPolicy::Ask,
                        true,
                    ),
                    (ClientType::Desktop, true, None, PromptPolicy::Ask, true),
                    (ClientType::Desktop, true, None, PromptPolicy::Deny, false),
                ] {
                    let cwd = AbsPathBuf::new(root.clone()).unwrap();
                    let rules = if let Some(action) = rule {
                        vec![PermissionRule {
                            action,
                            tool: filter.clone(),
                            pattern: None,
                            pattern_mode: Default::default(),
                        }]
                    } else {
                        vec![]
                    };
                    let (manager, _events) = spawn_permission_manager(
                        acp::SessionId::new(Arc::from("test-session")),
                        GatewaySender::new(tx.clone()),
                        cwd,
                        client,
                        Some(PermissionConfig {
                            rules,
                            prompt_policy: policy,
                            ..Default::default()
                        }),
                        vec![],
                        vec![],
                        yolo,
                        None,
                    );
                    let op =
                        OfficeCall::prepare("test-session", &root, name, &args, "turn").unwrap();
                    let ctx = RequestPathContext {
                        real_cwd: root.clone(),
                        display_cwd: None,
                        edit: None,
                        office: bind.then_some(op),
                        tool_result: None,
                        builtin_skill_read: None,
                    };
                    let call = acp::ToolCallUpdate::new(
                        acp::ToolCallId::new(Arc::from("tc")),
                        acp::ToolCallUpdateFields::default(),
                    );
                    let r = manager
                        .request_with_path_context_resolved(
                            AccessKind::MCPTool {
                                name: name.into(),
                                input: args.clone(),
                            },
                            call,
                            Some(ctx),
                            Some("test-session".into()),
                            None,
                            None,
                        )
                        .await;
                    assert_eq!(
                        matches!(r.decision, Decision::Allow),
                        client == ClientType::Desktop
                            && bind
                            && policy == PromptPolicy::Ask
                            && (rule.is_none() || (yolo && rule == Some(RuleAction::Ask)))
                            && (yolo
                                || matches!(
                                    name,
                                    "echoagent-office__office_calculate"
                                        | "echoagent-office__office_verify"
                                )),
                        "{name} {rule:?} {policy:?} yolo={yolo} {:?}",
                        r.decision
                    );
                    if rule == Some(RuleAction::Deny) {
                        assert!(matches!(r.decision, Decision::PolicyDeny(_)));
                    }
                }
            }
        })
        .await;
}
