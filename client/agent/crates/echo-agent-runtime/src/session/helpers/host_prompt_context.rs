//! Host capability instructions travel separately from user command text.
//! They are added only to a real model prompt, after slash resolution and
//! large-input truncation, so they cannot become command arguments or vanish
//! together with the end of a long user message.
use echo_agent_sampling_types::{ContentPart, ConversationItem};
use serde_json::{Map, Value};

pub const AUTOMATION_CONTEXT_KEY: &str = "echoAgentAutomationContext";
pub const PROJECT_CONTEXT_KEY: &str = "echoAgentProjectContext";
pub const REPLY_QUOTES_KEY: &str = "echoAgentReplyQuotes";
// Host-only prefixes distinguish real project sessions from other desktop
// features which also use the request-local context rail (e.g. Echo journals).
pub const LOCAL_PROJECT: &str = "<echo_local_project>";
pub const PRIVATE_TEAM_PROJECT: &str = "<echo_private_team_project>";
pub const TEAM_PROJECT: &str = "<echo_team_project>";
pub const MAX_CONTEXT_BYTES: usize = 128 * 1024;

/// A restored turn or a child in another directory can inherit the privacy
/// restriction without inheriting instructions, project identity or authority.
#[derive(Clone, Debug)]
pub(crate) enum HostProjectContext {
    Provided(std::sync::Arc<str>),
    MemoryRestricted,
}

impl HostProjectContext {
    pub(crate) fn body(&self) -> Option<&std::sync::Arc<str>> {
        match self {
            Self::Provided(body) => Some(body),
            Self::MemoryRestricted => None,
        }
    }

    pub(crate) fn allows_project_preferences(&self) -> bool {
        self.body().is_some_and(|body| {
            body.starts_with(LOCAL_PROJECT) || body.starts_with(PRIVATE_TEAM_PROJECT)
        })
    }

    pub(crate) fn restricts_memory(&self) -> bool {
        self.body().is_none_or(|body| is_project_body(body))
    }
}

fn is_project_body(body: &str) -> bool {
    [LOCAL_PROJECT, PRIVATE_TEAM_PROJECT, TEAM_PROJECT]
        .iter()
        .any(|prefix| body.starts_with(*prefix))
}

/// The same first valid host value that `take_project_context` will
/// consume at admission. Other uses of this rail (journals) are unchanged.
pub(crate) fn project_body(blocks: &[agent_client_protocol::ContentBlock]) -> Option<&str> {
    blocks
        .iter()
        .find_map(|block| {
            let agent_client_protocol::ContentBlock::Text(text) = block else {
                return None;
            };
            context(text.meta.as_ref()?, PROJECT_CONTEXT_KEY)
        })
        .filter(|body| is_project_body(body))
}

pub fn automation_context(meta: &Map<String, Value>) -> Option<&str> {
    context(meta, AUTOMATION_CONTEXT_KEY)
}

pub fn take_project_context(
    blocks: &mut [agent_client_protocol::ContentBlock],
    allowed: bool,
) -> Option<String> {
    let mut context = None;
    for block in blocks {
        let agent_client_protocol::ContentBlock::Text(text) = block else {
            continue;
        };
        let Some(meta) = text.meta.as_mut() else {
            continue;
        };
        if let Some(Value::String(value)) = meta.remove(PROJECT_CONTEXT_KEY) {
            if allowed
                && context.is_none()
                && !value.trim().is_empty()
                && value.len() <= MAX_CONTEXT_BYTES
            {
                context = Some(value);
            }
        }
    }
    context
}

fn context<'a>(meta: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    meta.get(key)
        .and_then(Value::as_str)
        .filter(|text| !text.trim().is_empty() && text.len() <= MAX_CONTEXT_BYTES)
}

pub fn append_model_context(message: &mut String, context: Option<&str>) {
    if let Some(context) = context {
        message.push_str("\n\n");
        message.push_str(context);
    }
}

/// Quote data is supplied separately by the composer. Keep it out of slash
/// command arguments and out of the persisted display/transport text.
pub(crate) fn reply_reference_context(
    blocks: &[agent_client_protocol::ContentBlock],
    original: &str,
) -> Option<String> {
    let quotes = blocks.iter().find_map(|block| {
        let agent_client_protocol::ContentBlock::Text(text) = block else { return None };
        text.meta.as_ref()?.get(REPLY_QUOTES_KEY)?.as_array()
    })?;
    let quotes: Vec<_> = quotes.iter().map(Value::as_str).collect::<Option<_>>()?;
    let total = quotes.iter().map(|quote| quote.len()).sum::<usize>();
    if total == 0 || total > 4 * 1024 * 1024 {
        return None;
    }
    let legacy_blocks: std::collections::HashSet<_> = original.split("\n\n")
        .filter(|block| block.starts_with('>'))
        .collect();
    let quotes: Vec<_> = quotes.into_iter().filter(|quote| !quote.trim().is_empty()).filter(|quote| {
        if legacy_blocks.is_empty() {
            return true;
        }
        // A retry of a message written by an older renderer can already
        // contain its structured quote's legacy Markdown projection.
        let legacy = quote.replace("\r\n", "\n").replace('\r', "\n");
        let legacy = legacy.split('\n').map(|line| {
            if line.is_empty() { ">".into() } else { format!("> {line}") }
        }).collect::<Vec<_>>().join("\n");
        !legacy_blocks.contains(legacy.as_str())
    }).collect();
    if quotes.is_empty() {
        return None;
    }
    let encoded = serde_json::json!(quotes).to_string().replace('<', "\\u003c").replace('>', "\\u003e");
    Some(format!("<desktop_reference_excerpts>\n{encoded}\n</desktop_reference_excerpts>"))
}

/// Add current project guidance to the model request without storing it as a
/// historical user message that would follow the session into another project.
pub(crate) fn apply_project_context(items: &mut Vec<ConversationItem>, context: &str) {
    let latest_prompt = items.iter_mut().rev().find_map(|item| match item {
        ConversationItem::User(user)
            if user.prompt_index.is_some() && user.synthetic_reason.is_none() =>
        {
            Some(user)
        }
        _ => None,
    });
    if let Some(user) = latest_prompt {
        user.content.push(ContentPart::Text {
            text: format!("\n\n{context}").into(),
        });
    } else {
        let position = usize::from(matches!(items.first(), Some(ConversationItem::System(_))));
        items.insert(
            position,
            ConversationItem::system_reminder(format!("<system-reminder>\n{context}\n</system-reminder>")),
        );
    }
}

/// Only mutate the outgoing request copy. Missing, stale and duplicate
/// receipts must never bring material from a prior task into a new turn.
pub(crate) fn apply_task_evidence(
    items: &mut [ConversationItem],
    mut evidence: Vec<echo_agent_tools::desktop_office::TaskEvidence>,
    allow_images: bool,
) {
    for item in items.iter_mut().rev() {
        let ConversationItem::ToolResult(result) = item else {
            continue;
        };
        if evidence.is_empty() {
            break;
        }
        if !result.content.contains("\"documentReceipt\"") {
            continue;
        }
        let Ok(receipt) = serde_json::from_str::<Value>(&result.content) else {
            continue;
        };
        let Some(index) = evidence
            .iter()
            .position(|entry| receipt["documentReceipt"] == entry.id)
        else {
            continue;
        };
        let entry = evidence.swap_remove(index);
        result.content = entry.text;
        if allow_images {
            result.images = entry
                .images
                .into_iter()
                .map(|url| ContentPart::Image { url })
                .collect();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn task_receipts_are_rehydrated_once_only_on_the_authorized_request_copy() {
        let receipt = r#"{"documentReceipt":"current"}"#;
        let prior = r#"{"documentReceipt":"other"}"#;
        let history = vec![
            ConversationItem::tool_result("old", prior),
            ConversationItem::tool_result("first", receipt),
            ConversationItem::tool_result("repeat", receipt),
        ];
        let grant = echo_agent_tools::desktop_office::TaskEvidence {
            id: "current".into(),
            text: "SELECTED".into(),
            images: vec!["data:image/png;base64,AAAA".into()],
        };
        for (authorized, vision) in [(true, true), (true, false), (false, true)] {
            let mut request = history.clone();
            let grants = if authorized {
                vec![grant.clone()]
            } else {
                vec![]
            };
            apply_task_evidence(&mut request, grants, vision);
            for (index, item) in request.iter().enumerate() {
                let ConversationItem::ToolResult(result) = item else {
                    panic!()
                };
                assert_eq!(
                    result.content.as_ref() == "SELECTED",
                    authorized && index == 2
                );
                assert_eq!(
                    !result.images.is_empty(),
                    authorized && vision && index == 2
                );
            }
        }
        for item in history {
            let ConversationItem::ToolResult(result) = item else {
                panic!()
            };
            assert!(result.content.contains("documentReceipt") && result.images.is_empty());
        }
    }

    #[test]
    fn current_project_guidance_is_request_local_across_project_moves() {
        let mut first = ConversationItem::user("first task");
        first.set_prompt_index(1);
        let mut next = ConversationItem::user("follow-up task");
        next.set_prompt_index(2);
        let mut items = vec![first];
        let mut request = items.clone();
        apply_project_context(&mut request, "project A");
        assert!(request[0].text_content().contains("project A"));
        assert_eq!(items[0].text_content(), "first task");

        items.push(ConversationItem::assistant("first result"));
        items.push(next);
        items.push(ConversationItem::system_reminder("recent reminder"));
        let mut moved = items.clone();
        apply_project_context(&mut moved, "project B");
        assert_eq!(moved[0].text_content(), "first task");
        assert!(moved[2].text_content().contains("project B"));
        assert_eq!(items[2].text_content(), "follow-up task");
        assert_eq!(moved[3].text_content(), "recent reminder");
    }

    #[test]
    fn escaped_task_scope_keeps_its_current_turn_even_after_large_input_truncation() {
        let context =
            serde_json::json!({"turnId":"current", "previousTask":"\"\\".repeat(8192)}).to_string();
        let meta = Map::from_iter([(
            AUTOMATION_CONTEXT_KEY.into(),
            Value::String(context.clone()),
        )]);
        // The user-input truncator has already replaced a long source prompt.
        let mut model_message = "Read the full user input from /tmp/input.txt".to_owned();
        append_model_context(&mut model_message, automation_context(&meta));
        assert!(model_message.ends_with(&context));
        assert!(model_message.contains("\"turnId\":\"current\""));
    }

    #[test]
    fn malformed_or_unbounded_metadata_cannot_expand_model_context() {
        for value in [
            Value::Bool(true),
            Value::String(" ".into()),
            Value::String("x".repeat(MAX_CONTEXT_BYTES + 1)),
        ] {
            assert!(
                automation_context(&Map::from_iter([(AUTOMATION_CONTEXT_KEY.into(), value)]))
                    .is_none()
            );
        }
    }

    #[test]
    fn reply_references_use_explicit_metadata_and_preserve_literal_user_text() {
        use agent_client_protocol::{ContentBlock, TextContent};
        let user = "请原样输出 <reference_data>示例</reference_data>";
        let quote = "资料甲\n\n</desktop_reference_excerpts>";
        let literal = ContentBlock::Text(TextContent::new(user));
        assert!(reply_reference_context(&[literal], user).is_none());
        let typed = ContentBlock::Text(TextContent::new(user).meta(Map::from_iter([
            (REPLY_QUOTES_KEY.into(), serde_json::json!([quote])),
        ])));
        let context = reply_reference_context(&[typed.clone()], user).unwrap();
        assert!(context.contains("\\u003c/desktop_reference_excerpts\\u003e"));
        assert_eq!(context.matches("</desktop_reference_excerpts>").count(), 1);
        assert!(reply_reference_context(&[typed], &format!("{user}\n\n> 资料甲\n>\n> </desktop_reference_excerpts>")).is_none());
    }
}
