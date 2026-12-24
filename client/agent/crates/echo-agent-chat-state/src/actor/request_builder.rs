//! ConversationRequest assembly — image compaction, pruning, repair, memory injection.

use echo_agent_sampling_types::{
    ConversationItem, ConversationRequest, TOOL_RESULT_SOFT_TRIM_SEPARATOR as SOFT_TRIM_SEPARATOR,
    ToolResultItem, ToolResultReference, ToolSpec, TraceContext,
};

use super::ChatStateActor;
use crate::events::ChatStateEvent;
use crate::image_budget::{ImageBudgetOutcome, apply_image_budget};
use crate::types::PruningConfig;

/// Placeholder inserted when a tool result is hard-cleared.
const HARD_CLEAR_PLACEHOLDER: &str = "[Tool result omitted — too old]";

impl ChatStateActor {
    /// Build a `ConversationRequest` from the current actor state.
    ///
    /// 1. Evict oldest inline images when the inline-image bytes near 50 MB
    /// 2. Prune old tool results if over 50% context utilization
    /// 3. Optionally persist the memory reminder into actor state
    /// 4. Inject memory reminder into the request clone (if needed)
    /// 5. Assemble and return the `ConversationRequest`
    ///
    /// # Repair invariant
    ///
    /// The `BuildConversationRequest` command handler calls
    /// `ensure_conversation_integrity()` on the actor's own conversation
    /// **before** this function runs. The clone therefore starts from an
    /// already-repaired state, so there is no need to run
    /// `dedup_duplicate_tool_results` / `repair_dangling_tool_calls` on the
    /// clone — those would be O(n) no-ops.
    pub(super) fn build_conversation_request(
        &mut self,
        tool_definitions: Vec<ToolSpec>,
        memory_reminder: Option<String>,
        persist_memory_reminder: bool,
        trace: Option<Box<dyn TraceContext>>,
        conv_id: String,
        req_id: String,
    ) -> ConversationRequest {
        // The provider saw the pruned copy. Estimate the cost of sending the
        // full history again only for this decision, leaving usage untouched.
        let needs_prune = should_prune(
            self.state
                .total_tokens
                .saturating_add(self.state.estimated_tokens_since_model)
                .saturating_add(self.state.pruning_savings.reported),
            self.state.sampling_config.context_window,
        );
        let mut memory_reminder = memory_reminder;
        if let Some(reminder) = memory_reminder.as_deref()
            && persist_memory_reminder
        {
            // A live in-place inject can prepend a `System` item, shifting indices
            // under an active capture; snapshot + rebase like the other mutators.
            self.snapshot_turn_slice();
            let injected = inject_memory_reminder(&mut self.state.conversation, reminder);
            if injected {
                self.persistence.replace_history(&self.state.conversation);
                memory_reminder = None;
            }
            self.rebase_turn_capture_offset();
        }
        let budgeted = apply_image_budget(self.state.conversation.clone());
        let ImageBudgetOutcome {
            body_bytes,
            body_bytes_after,
            inline_images,
            needs_image_compaction,
            evicted,
        } = budgeted.outcome;
        let mut items = budgeted.items;
        if inline_images > 0 {
            self.send_event(ChatStateEvent::ImageBudget {
                body_bytes,
                trigger_bytes: crate::image_budget::IMAGE_COMPACT_TRIGGER_BYTES,
                reclaim_target_bytes: crate::image_budget::IMAGE_COMPACT_RECLAIM_TARGET_BYTES,
                inline_images,
                needs_image_compaction,
                evicted,
                body_bytes_after,
            });
        }
        let pruning = if needs_prune {
            prune_conversation(&mut items, &self.pruning_config, PruneTarget::Request)
        } else {
            PruneStats::default()
        };
        self.state.pruning_savings.request =
            pruning.bytes_freed as u64 / echo_agent_token_estimation::BYTES_PER_TOKEN;
        // Only the request copy was edited. Take the source from retained history,
        // before either image eviction or soft trimming could change its text.
        let soft_trimmed_tool_results = pruning
            .soft_trimmed
            .into_iter()
            .filter_map(|index| match &self.state.conversation[index] {
                ConversationItem::ToolResult(result)
                    if result.full_output.is_none()
                        && ToolResultReference::parse_preview(&result.content).is_none() =>
                {
                    Some((result.tool_call_id.clone(), result.content.clone()))
                }
                _ => None,
            })
            .collect();
        if !persist_memory_reminder {
            if let Some(ConversationItem::System(system)) = items.first_mut() {
                if let Some(start) = system.content.find(MEMORY_CONTEXT_OPEN_TAG) {
                    let end = system.content[start..]
                        .find(crate::types::MEMORY_CONTEXT_CLOSE_TAG)
                        .map(|i| start + i + crate::types::MEMORY_CONTEXT_CLOSE_TAG.len())
                        .unwrap_or(system.content.len());
                    system.content =
                        format!("{}{}", &system.content[..start], &system.content[end..]).into();
                }
            }
        }
        if let Some(reminder) = memory_reminder {
            inject_memory_reminder(&mut items, &reminder);
        }
        items = crate::compaction_utils::ModelRequestHistory::from_raw(items).into_items();

        // Step 4: Assemble request
        ConversationRequest {
            preflight: None,
            items,
            soft_trimmed_tool_results,
            tools: tool_definitions,
            hosted_tools: vec![],
            tool_choice: None,
            model: Some(self.state.sampling_config.model.clone()),
            temperature: self.state.sampling_config.temperature,
            max_output_tokens: self.state.sampling_config.max_completion_tokens,
            top_p: self.state.sampling_config.top_p,
            x_echo_agent_conv_id: Some(conv_id),
            x_echo_agent_req_id: Some(req_id),
            x_echo_agent_session_id: None,
            x_echo_agent_turn_idx: None,
            x_echo_agent_agent_id: None,
            x_echo_agent_deployment_id: None,
            x_echo_agent_user_id: None,
            trace,
            prompt_cache_key: None,
            reasoning_effort: self.state.sampling_config.reasoning_effort,
            json_schema: None,
        }
    }
}

// ============================================================================
// Pruning (standalone functions, no actor state needed)
// ============================================================================

/// Check whether pruning should run based on context utilization.
///
/// Returns `true` when `total_tokens` exceeds 50% of `context_window`.
pub(crate) fn should_prune(total_tokens: u64, context_window: std::num::NonZeroU64) -> bool {
    total_tokens > context_window.get() / 2
}

fn advances_tool_result_age(item: &ConversationItem) -> bool {
    matches!(item, ConversationItem::User(user)
        if user.prompt_index.is_some()
            || user.synthetic_reason.as_ref().is_some_and(|reason| reason.starts_prompt_turn())
            || crate::compaction_utils::is_real_user_turn(item))
}

fn is_tool_round_boundary(item: &ConversationItem) -> bool {
    matches!(item, ConversationItem::Assistant(assistant) if !assistant.tool_calls.is_empty())
}

/// Visit every tool result with its activity-round age.
///
/// A round is either a user-prompt boundary or an assistant tool-call batch.
/// Parallel calls in one assistant item share a single round, and a tool-call
/// batch following a user prompt counts that prompt only once. Reminders and
/// interjections belong to their admitting turn and do not advance age.
fn visit_tool_results_with_age(
    conversation: &mut [ConversationItem],
    mut visit: impl FnMut(&mut ToolResultItem, usize, usize),
) {
    let mut age = 0usize;
    let mut saw_tool_round = false;

    for (index, item) in conversation.iter_mut().enumerate().rev() {
        if is_tool_round_boundary(item) {
            age += 1;
            saw_tool_round = true;
        } else if advances_tool_result_age(item) {
            if !saw_tool_round {
                age += 1;
            }
            saw_tool_round = false;
        } else if let ConversationItem::ToolResult(tool_result) = item {
            visit(tool_result, age, index);
        }
    }
}

pub(super) enum PruneTarget {
    Request,
    Retained,
}

#[derive(Default)]
pub(super) struct PruneStats {
    pub changed: usize,
    pub bytes_freed: usize,
    soft_trimmed: Vec<usize>,
}

/// Both histories protect the most recent activity rounds, even if the
/// configured hard-clear age is shorter. Only request copies are soft-trimmed.
pub(super) fn prune_conversation(
    conversation: &mut [ConversationItem],
    config: &PruningConfig,
    target: PruneTarget,
) -> PruneStats {
    let mut stats = PruneStats::default();
    if !config.enabled {
        return stats;
    }

    visit_tool_results_with_age(conversation, |tool_result, age, index| {
        if age < config.keep_last_n_turns {
            return;
        }

        let content = &mut tool_result.content;
        let before = content.len();
        if age >= config.hard_clear_age_turns {
            tool_result.full_output = None;
            if content.as_ref() == HARD_CLEAR_PLACEHOLDER {
                return;
            }
            *content = HARD_CLEAR_PLACEHOLDER.into();
        } else if matches!(target, PruneTarget::Request)
            && content.chars().count() > config.soft_trim_threshold
        {
            let footer = tool_result
                .full_output
                .as_ref()
                .map(|reference| reference.preview_footer());
            let original_body = footer
                .as_deref()
                .and_then(|footer| content.strip_suffix(footer));
            let body = original_body.unwrap_or(content.as_ref());
            if original_body.is_some()
                && body.chars().count()
                    <= config.soft_trim_head.saturating_add(config.soft_trim_tail)
            {
                return;
            }
            let head = safe_char_slice(body, 0, config.soft_trim_head);
            let tail = safe_char_slice_tail(body, config.soft_trim_tail);
            *content = format!(
                "{head}{SOFT_TRIM_SEPARATOR}{tail}{}",
                footer.as_deref().unwrap_or_default(),
            )
            .into();
            if tool_result.full_output.is_none() {
                stats.soft_trimmed.push(index);
            }
        } else {
            return;
        }
        stats.changed += 1;
        stats.bytes_freed += before.saturating_sub(content.len());
    });
    stats
}

// ============================================================================
// Memory reminder injection
// ============================================================================

use crate::types::MEMORY_CONTEXT_OPEN_TAG;

/// Upsert a memory reminder into the conversation's system message.
///
/// If the first item is a `System` message, any previously injected memory
/// reminder section is replaced in-place; otherwise the reminder is appended.
/// If no system message exists, a new `System` item is prepended.
///
/// Returns `true` when the conversation was changed.
pub(super) fn inject_memory_reminder(items: &mut Vec<ConversationItem>, reminder: &str) -> bool {
    let reminder = reminder.trim();
    if reminder.is_empty() {
        return false;
    }

    if let Some(ConversationItem::System(sys)) = items.first_mut() {
        upsert_memory_reminder_text(&mut sys.content, reminder)
    } else {
        items.insert(0, ConversationItem::system(reminder));
        true
    }
}

fn upsert_memory_reminder_text(system_prompt: &mut std::sync::Arc<str>, reminder: &str) -> bool {
    let existing_start = system_prompt
        .find(MEMORY_CONTEXT_OPEN_TAG)
        .map(|idx| system_prompt[..idx].trim_end_matches('\n').len());

    let updated: String = if let Some(prefix_len) = existing_start {
        let prefix = system_prompt[..prefix_len].trim_end_matches('\n');
        if prefix.is_empty() {
            reminder.to_string()
        } else {
            format!("{prefix}\n\n{reminder}")
        }
    } else if system_prompt.trim_end() == reminder {
        system_prompt.as_ref().to_owned()
    } else if system_prompt.is_empty() {
        reminder.to_string()
    } else {
        format!("{}\n\n{reminder}", system_prompt.trim_end_matches('\n'))
    };

    if system_prompt.as_ref() == updated.as_str() {
        false
    } else {
        *system_prompt = std::sync::Arc::<str>::from(updated);
        true
    }
}

// ============================================================================
// String helpers
// ============================================================================

fn safe_char_slice(s: &str, start: usize, count: usize) -> String {
    s.chars().skip(start).take(count).collect()
}

fn safe_char_slice_tail(s: &str, count: usize) -> String {
    let total = s.chars().count();
    if count >= total {
        return s.to_string();
    }
    s.chars().skip(total - count).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn should_prune_gating() {
        use std::num::NonZeroU64;
        let cw = NonZeroU64::new(10000).unwrap();
        assert!(!should_prune(1000, cw)); // 10%
        assert!(should_prune(6000, cw)); // 60%
        assert!(!should_prune(5000, cw)); // 50% exact (> not >=)
    }

    #[test]
    fn prune_disabled_is_noop() {
        let mut conv = vec![ConversationItem::tool_result("c1", "x".repeat(10_000))];
        let config = PruningConfig {
            enabled: false,
            ..Default::default()
        };
        prune_conversation(&mut conv, &config, PruneTarget::Request);
        if let ConversationItem::ToolResult(ref tr) = conv[0] {
            assert_eq!(tr.content.len(), 10_000);
        }
    }

    #[test]
    fn pruning_preserves_the_bound_reference_until_the_result_is_discarded() {
        let reference = echo_agent_sampling_types::ToolResultReference {
            path: "/session/tool-results/output.txt".into(),
            bytes: 10_000,
        };
        let footer = reference.preview_footer();
        let mut conversation = [ConversationItem::ToolResult(ToolResultItem {
            tool_call_id: "call".into(),
            content: format!("{}{footer}", "x".repeat(1_000)).into(),
            full_output: Some(reference),
            images: Vec::new(),
        })];
        let mut config = PruningConfig {
            enabled: true,
            keep_last_n_turns: 0,
            hard_clear_age_turns: 1,
            soft_trim_threshold: 300,
            soft_trim_head: 24,
            soft_trim_tail: 4,
        };
        prune_conversation(&mut conversation, &config, PruneTarget::Request);
        let ConversationItem::ToolResult(result) = &conversation[0] else {
            unreachable!();
        };
        assert_eq!(
            result.content.as_ref(),
            format!("{}{SOFT_TRIM_SEPARATOR}xxxx{footer}", "x".repeat(24)),
        );
        config.hard_clear_age_turns = 0;
        prune_conversation(&mut conversation, &config, PruneTarget::Retained);
        let ConversationItem::ToolResult(result) = &conversation[0] else {
            unreachable!();
        };
        assert_eq!(result.content.as_ref(), HARD_CLEAR_PLACEHOLDER);
        assert!(result.full_output.is_none());
    }

    #[test]
    fn pruning_protects_recent_tools_across_mid_turn_reminders() {
        let old = "old tool result".repeat(1000);
        let recent = "current tool result".repeat(1000);
        let mut conversation = vec![
            ConversationItem::user("old user prompt"),
            ConversationItem::tool_result("old", old),
            ConversationItem::user("current user prompt"),
            ConversationItem::tool_result("current", recent.clone()),
            ConversationItem::system_reminder("runtime reminder one"),
            ConversationItem::system_reminder("runtime reminder two"),
        ];
        prune_conversation(
            &mut conversation,
            &PruningConfig {
                enabled: true,
                keep_last_n_turns: 1,
                hard_clear_age_turns: 1,
                ..Default::default()
            },
            PruneTarget::Request,
        );
        let ConversationItem::ToolResult(old) = &conversation[1] else {
            panic!("expected tool result");
        };
        let ConversationItem::ToolResult(current) = &conversation[3] else {
            panic!("expected tool result");
        };
        assert_eq!(old.content.as_ref(), HARD_CLEAR_PLACEHOLDER);
        assert_eq!(current.content.as_ref(), recent);
    }
    fn assistant_tool_round(ids: &[&str]) -> ConversationItem {
        ConversationItem::assistant_tool_calls(
            ids.iter()
                .map(|id| echo_agent_sampling_types::ToolCall {
                    id: (*id).into(),
                    name: "read_file".into(),
                    arguments: "{}".into(),
                })
                .collect(),
        )
    }

    #[test]
    fn pruning_ages_multiple_tool_rounds_within_one_prompt() {
        let mut conversation = vec![ConversationItem::user("one prompt")];
        for i in 0..4 {
            conversation.push(assistant_tool_round(&[&format!("call_{i}")]));
            conversation.push(ConversationItem::tool_result(
                format!("call_{i}"),
                "x".repeat(10_000),
            ));
        }
        prune_conversation(
            &mut conversation,
            &PruningConfig {
                enabled: true,
                keep_last_n_turns: 1,
                hard_clear_age_turns: 2,
                soft_trim_threshold: 4_000,
                ..Default::default()
            },
            PruneTarget::Request,
        );
        let contents: Vec<_> = conversation
            .iter()
            .filter_map(|item| match item {
                ConversationItem::ToolResult(tr) => Some(tr.content.as_ref()),
                _ => None,
            })
            .collect();
        assert_eq!(contents[0], HARD_CLEAR_PLACEHOLDER);
        assert_eq!(contents[1], HARD_CLEAR_PLACEHOLDER);
        assert!(contents[2].contains("[…trimmed…]"));
        assert_eq!(contents[3].len(), 10_000);
    }

    #[test]
    fn pruning_parallel_tool_results_share_one_age() {
        let mut conversation = vec![
            ConversationItem::user("prompt"),
            assistant_tool_round(&["a", "b"]),
            ConversationItem::tool_result("a", "x".repeat(6_000)),
            ConversationItem::tool_result("b", "y".repeat(6_000)),
            assistant_tool_round(&["next"]),
            ConversationItem::tool_result("next", "z".repeat(6_000)),
        ];
        prune_conversation(
            &mut conversation,
            &PruningConfig {
                enabled: true,
                keep_last_n_turns: 1,
                hard_clear_age_turns: 2,
                soft_trim_threshold: 4_000,
                ..Default::default()
            },
            PruneTarget::Request,
        );
        let (a, b, next) = match conversation.as_slice() {
            [
                _,
                _,
                ConversationItem::ToolResult(a),
                ConversationItem::ToolResult(b),
                _,
                ConversationItem::ToolResult(next),
            ] => (&a.content, &b.content, &next.content),
            other => panic!("unexpected conversation: {other:?}"),
        };
        assert!(a.contains("[…trimmed…]"));
        assert!(b.contains("[…trimmed…]"));
        assert_ne!(a.as_ref(), HARD_CLEAR_PLACEHOLDER);
        assert_ne!(b.as_ref(), HARD_CLEAR_PLACEHOLDER);
        assert_eq!(a.len(), b.len());
        assert_eq!(next.len(), 6_000);
    }

    #[test]
    fn pruning_does_not_double_count_user_and_tool_boundaries() {
        let mut conversation = vec![
            ConversationItem::user("q0"),
            ConversationItem::assistant("a0"),
            ConversationItem::tool_result("old", "x".repeat(6_000)),
            ConversationItem::user("q1"),
            assistant_tool_round(&["new"]),
            ConversationItem::tool_result("new", "y".repeat(6_000)),
        ];
        prune_conversation(
            &mut conversation,
            &PruningConfig {
                enabled: true,
                keep_last_n_turns: 1,
                hard_clear_age_turns: 2,
                soft_trim_threshold: 4_000,
                ..Default::default()
            },
            PruneTarget::Request,
        );
        let ConversationItem::ToolResult(old) = &conversation[2] else {
            panic!("expected old tool result");
        };
        assert!(old.content.contains("[…trimmed…]"));
        assert_ne!(old.content.as_ref(), HARD_CLEAR_PLACEHOLDER);
    }

    #[test]
    fn inject_memory_into_existing_system() {
        let mut items = vec![
            ConversationItem::system("You are helpful."),
            ConversationItem::user("hi"),
        ];
        inject_memory_reminder(&mut items, "Remember: user likes rust");
        if let ConversationItem::System(ref sys) = items[0] {
            assert!(sys.content.contains("Remember: user likes rust"));
            assert!(sys.content.starts_with("You are helpful."));
        }
        assert_eq!(items.len(), 2); // no new item added
    }

    #[test]
    fn inject_memory_prepends_when_no_system() {
        let mut items = vec![ConversationItem::user("hi")];
        inject_memory_reminder(&mut items, "Remember: user likes rust");
        assert_eq!(items.len(), 2);
        assert!(matches!(&items[0], ConversationItem::System(_)));
    }
}
