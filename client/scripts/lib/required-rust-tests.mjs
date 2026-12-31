import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

export const samplerRecovery = [
  "ambiguous_tool_stream_recovers_after_text_with_fresh_complete_calls",
  "ambiguous_tool_recovery_rejects_an_entire_batch_that_repeats_a_prior_operation",
  "revoked_task_evidence_never_reaches_a_transport_retry",
];

export const samplerClient = ["client::tests::http2_replay_requires_a_fresh_task_grant", "client::tests::disabled_model_tools_are_omitted_from_the_wire"];

export const requiredRuntime = [
  "session::helpers::host_prompt_context::tests::full_task_requires_the_host_header",
  "session::helpers::host_prompt_context::tests::pruned_receipt_is_restored_once_from_live_task_evidence_or_stops_the_attempt",
  "session::acp_session::desktop_delivery::tests::inputs_protect_only_the_owning_session_without_claiming_files_are_missing",
  "agent::mvp_agent::tests::desktop_acp_rejects_model_switch_without_a_successful_commit",
  "session::persistence::chat_retry_tests::plan_mode_write_retries_after_idle_without_another_user_action",
  "session::persistence::chat_retry_tests::failed_model_and_goal_writes_keep_only_latest_state_across_restart",
  "session::persistence::chat_retry_tests::clearing_a_goal_fences_a_failed_snapshot_before_the_next_flush",
  "session::persistence::chat_retry_tests::rejected_model_switch_never_becomes_active_on_later_flush",
  "session::acp_session::compaction::inline_auto_compact_flow_tests::closed_persistence_rejects_desktop_switch_before_changing_sampler",
  "session::helpers::host_prompt_context::tests::task_overlay_checks_model_budget_after_inserting_evidence",
  "session::helpers::host_prompt_context::tests::full_task_overlay_rejects_a_changed_session_or_unbound_model_and_keeps_history_clean",
  "session::acp_session::desktop_delivery::tests::unchanged_outputs_are_disclosed_without_becoming_receipts",
  "session::acp_session::desktop_delivery::tests::observed_script_output_is_displayable_but_never_journaled",
];

export const requiredDesktopTools = [
  "desktop_outputs::tests::only_files_changed_during_the_turn_become_displayable_deliverables",
  "desktop_office::tests::task_document_calls_cannot_select_paths_models_or_permissions",
  "desktop_office::tests::slide_images_are_bound_to_the_local_office_read_scope",
  "desktop_office::tests::scope_uses_actual_arguments_and_never_grants_access",
];

export const testNames = output => output.split(/\r?\n/).filter(line => line.endsWith(": test")).map(line => line.slice(0, -6));

export function listTests(program, filters, options) {
  const command = { ...options, encoding: "utf8" };
  const all = spawnSync(program, [...filters, "--list"], command);
  const ignored = spawnSync(program, [...filters, "--list", "--ignored"], command);
  for (const listing of [all, ignored]) assert.equal(listing.status, 0, listing.error?.message || listing.stderr);
  const ignoredNames = new Set(testNames(ignored.stdout));
  return { active: new Set(testNames(all.stdout).filter(name => !ignoredNames.has(name))), ignored: ignoredNames.size };
}

export function requireActive(discovery, required) {
  assert(required.length > 0, "Refuse an empty Rust test selection");
  for (const name of required) assert(discovery.active.has(name), `Missing or ignored required Rust test: ${name}`);
}

export function requireExecuted(lines, required) {
  for (const name of required) assert(lines.has(`test ${name} ... ok`), `Required Rust test did not pass: ${name}`);
}
