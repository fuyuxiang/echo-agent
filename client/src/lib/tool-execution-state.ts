import type { ToolCallView } from "@/stores/session-store";
import { computerOutcome, type ComputerOutcome } from "./computer-outcome";
import type { AutomationStatus } from "./automation-client";
import { computerTaskRunning } from "./computer-task";

export const REPLAY_RESULT_MISSING = "replay_result_missing";

const failureLabels: Readonly<Partial<Record<string, string>>> = {
  invalid_arguments: "参数不完整或无效",
  not_found: "工具不可用",
  not_implemented: "此操作不受支持",
  permission_denied: "没有操作权限",
  policy_denied: "操作被安全规则阻止",
  permission_rule_denied: "当前授权规则禁止此操作",
  permission_request_failed: "授权请求失败",
  unauthorized: "连接器未通过授权",
  timeout: "操作超时",
  cancelled: "操作已取消",
  rate_limited: "操作请求受限",
  global_rate_limit: "服务繁忙",
  concurrency_limit: "并发操作达到上限",
  usage_pool_exhausted: "服务额度已用尽",
  usage_limit_reached: "达到服务用量上限",
  service_unavailable: "服务暂不可用",
  network_error: "网络连接失败",
  behavior_version_unsupported: "工具版本不兼容",
  render_limited: "结果超出显示上限",
  terminal_error: "命令执行失败",
};

export function toolSkipLabel(tool: ToolCallView): string | undefined {
  if (tool.status !== "failed") return;
  if (tool.failureCode === "permission_rejected") return "用户已拒绝";
  if (tool.failureCode === "permission_cancelled") return "授权已取消";
  if (tool.failureCode === "permission_skipped") return "用户已跳过";
  if (tool.failureCode === "permission_not_executed") return "操作已跳过";
  if (tool.failureCode || tool.mcpError) return;
  // Older transcripts lack a structured disposition. Recognize only the
  // Runtime's historical single-text refusal receipt for display purposes.
  const first = tool.content[0];
  if (tool.content.length === 1 && first?.type === "text") {
    if (/^User rejected the execution(?: and excluded `[^`]+` from future runs in this project)? for tool `[^`]+`\s*$/.test(first.text)) return "用户已拒绝";
    if (/^User cancelled the execution for tool `[^`]+`\s*$/.test(first.text)) return "授权已取消";
  }
}

export function toolFailureLabel(tool: ToolCallView): string | undefined {
  if (tool.failureCode && Object.prototype.hasOwnProperty.call(failureLabels, tool.failureCode)) {
    return failureLabels[tool.failureCode];
  }
  if (tool.mcpError) return "连接器返回错误";
}

/** Match actual tool identities, never a command or prose mentioning them. */
function isAutomationTool(tool: ToolCallView): boolean {
  const input = tool.rawInput as { tool_name?: unknown; variant?: unknown } | undefined;
  const wrappedName = typeof input?.tool_name === "string"
    && (!tool.toolName || tool.toolName === "use_tool" || input.variant === "UseTool") ? input.tool_name : undefined;
  const explicitName = wrappedName ?? tool.toolName;
  const name = explicitName ?? tool.kind;
  const nativeName = /^(?:echoagent-automation__)?(?:computer_\w+|browser_\w+|automation_complete)$/;
  return nativeName.test(name) || !explicitName && name === "other" && nativeName.test(tool.title);
}

/** A completed transport does not prove that a desktop action succeeded. */
function stateFromOutcome(tool: ToolCallView, outcome: ComputerOutcome | null, executionEnded: boolean, verifiedLater = false) {
  if (tool.status === "completed") {
    switch (tool.documentVerification?.status) {
      case "verified_document_content": return { state: "completed" as const, label: "文件核验通过", outcome };
      case "document_mismatch": return { state: "failed" as const, label: "文件核验未通过", outcome };
      case "document_verification_inconclusive": return { state: "pending" as const, label: "需要视觉复核", outcome };
      case "file_changed_during_readback": return { state: "pending" as const, label: "文件已变化，需重新核对", outcome };
    }
  }
  const pending = tool.failureCode === REPLAY_RESULT_MISSING
    || outcome?.unknown || tool.status === "completed" && outcome?.pendingVerification
    || executionEnded && tool.status === "in_progress";
  const skipped = toolSkipLabel(tool);
  const state = skipped ? "skipped" : verifiedLater && outcome?.pendingVerification ? "completed"
    : pending ? "pending" : outcome?.status === "failed" ? "failed" : tool.status;
  const label = skipped ?? (verifiedLater && outcome?.pendingVerification ? "后续任务已核验"
    : state === "pending" ? (outcome?.pendingVerification ? outcome.label : "结果待确认")
    : state === "completed" ? outcome?.label ?? "完成"
      : state === "failed" ? toolFailureLabel(tool) ?? "失败" : "运行中");
  return { state, label, outcome };
}

export function toolExecutionState(tool: ToolCallView, executionEnded = false) {
  return stateFromOutcome(tool, computerOutcome(tool), executionEnded);
}

export type ToolExecutionState = ReturnType<typeof toolExecutionState>;

/** Only a later host completion naming this exact receipt can resolve an
 * earlier dispatch. Other tasks, screenshots and model prose are insufficient. */
export function executionToolStates(tools: readonly ToolCallView[], executionEnded = false,
  automationStatus?: AutomationStatus): ReadonlyMap<string, ToolExecutionState> {
  const states = new Map<string, ToolExecutionState>();
  const verifiedReceipts = new Set<string>();
  for (let index = tools.length - 1; index >= 0; index--) {
    const tool = tools[index];
    const outcome = computerOutcome(tool);
    // Native authority can end before the model, or outlive a model message.
    // It never changes the lifetime of unrelated file, shell or agent tools.
    const ended = automationStatus?.task && isAutomationTool(tool) ? !computerTaskRunning(automationStatus) : executionEnded;
    const state = stateFromOutcome(tool, outcome, ended, Boolean(outcome?.receiptId && verifiedReceipts.has(outcome.receiptId)));
    states.set(tool.toolCallId, state);
    if (tool.status === "completed" && state.state === "completed") outcome?.verifiedTaskReceiptIds?.forEach(id => verifiedReceipts.add(id));
  }
  return states;
}
