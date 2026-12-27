import type { ChatMessage, ToolCallView } from "@/stores/session-store";
import { partitionAssistantParts } from "./execution-process";
import { findToolRecoveries } from "./tool-recovery";
import { isModelQuotaExhausted, modelStreamFailureReason } from "./error-format";
import { executionToolStates } from "./tool-execution-state";

export interface ExecutionNotice {
  kind: "runtime" | "delivery" | "stopped" | "empty" | "environment";
  tone: "error" | "warning" | "neutral";
  title: string;
  description?: string;
  tools: ToolCallView[];
  pendingTool?: ToolCallView;
  modelSettings?: boolean;
  modelStreamFailure?: boolean;
  securitySettings?: boolean;
}

type Delivery = "file" | "send" | "upload" | "publish";

/** Only explicit tool identities establish an action. Never infer effects from
 * a command, display title, model prose, or arbitrary error/output text. */
function toolIdentity(tool: ToolCallView): string {
  const input = tool.rawInput && typeof tool.rawInput === "object" && !Array.isArray(tool.rawInput)
    ? tool.rawInput as Record<string, unknown> : undefined;
  const identity = typeof input?.tool_name === "string" ? input.tool_name : tool.toolName || tool.kind;
  return identity.trim().toLowerCase().split(/__|\./).pop() ?? "";
}

function deliveryKind(tool: ToolCallView): Delivery | undefined {
  const name = toolIdentity(tool);
  if (/^(write|edit|write_file|edit_file|multi_edit|apply_patch|office_create|create_document|export_document)$/.test(name)) return "file";
  if (/^(send_message|post_message|send_email|send_mail|notify|email)$/.test(name)) return "send";
  if (/^(upload|upload_file|upload_document|browser_upload)$/.test(name)) return "upload";
  if (/^(publish|publish_site|publish_document|deploy)$/.test(name)) return "publish";
  return undefined;
}

const deliveryLabels: Record<Delivery | "computer", { action: string; failed: string; pending: string }> = {
  file: { action: "文件操作", failed: "文件保存失败", pending: "文件保存结果待确认" },
  send: { action: "消息发送", failed: "消息发送失败", pending: "消息发送结果待确认" },
  upload: { action: "文件上传", failed: "文件上传失败", pending: "文件上传结果待确认" },
  publish: { action: "发布操作", failed: "发布失败", pending: "发布结果待确认" },
  computer: { action: "电脑操作", failed: "电脑操作失败", pending: "电脑操作结果待确认" },
};

function runtimeFailureTitle(reason: string | undefined, category: string | undefined, detail: string): string {
  if (reason === "rate_limit" || reason === "rate_limited") return "模型请求受限";
  if (category === "HookDenied") return "操作被安全规则阻止";
  if (reason === "max_tokens") return "回复达到长度上限";
  if (reason === "max_turns" || category === "max_turns_reached") return "本轮已达到执行轮数上限";
  if (category === "action_stationarity") return "本轮因持续无进展而停止";
  if (reason === "refusal" || reason === "content_filter") return "模型未能处理本次请求";
  if (/disconnect|connection|network|timeout|timed out|连接|网络|超时/.test(detail)) return "连接中断，本轮未能继续";
  return "本轮未能继续";
}

function hasWritePermissionError(tool: ToolCallView): boolean {
  return tool.content.some(part => part.type === "text" &&
    /\b(?:EACCES|EPERM|permission denied|access denied)\b|(?:没有|无|缺少)写入权限/i.test(part.text));
}

export function getExecutionNotice(message: ChatMessage, active = false, runtimeError?: string): ExecutionNotice | null {
  if (message.role !== "assistant" || active || !message.complete || message.cancelTrigger === "send_now") return null;
  const hasAnswer = partitionAssistantParts(message.parts, { organizeProgress: true, active: false })
    .responseParts.some((part) => part.text.trim());
  const recovered = new Set(findToolRecoveries(message.parts).map((item) => item.failedToolCallId));
  const tools = message.parts.flatMap((part) => part.kind === "tool_call" ? [part.toolCall] : []);
  const states = executionToolStates(tools, true);
  const historyIncomplete = message.cancellationCategory === "session_replay_incomplete";
  const affected: ToolCallView[] = [];
  const affectedKinds = new Set<Delivery | "computer">();
  const failedActions = new Set<string>();
  const pendingActions = new Set<string>();
  const skipped: ToolCallView[] = [];
  let pendingTool: ToolCallView | undefined;
  for (const tool of tools) {
    const execution = states.get(tool.toolCallId);
    if (!execution || execution.state === "completed" || recovered.has(tool.toolCallId)) continue;
    const delivery = deliveryKind(tool);
    if (execution.state === "skipped") {
      if (delivery) skipped.push(tool);
      continue;
    }
    const pending = execution.state === "pending";
    // Legacy incomplete replays may say failed without a terminal receipt.
    const confirmedFailure = execution.state === "failed" && (!historyIncomplete || tool.finishedAt !== undefined);
    const showDelivery = delivery && (confirmedFailure || !hasAnswer || pending);
    if (!showDelivery && !execution.outcome?.pendingVerification) continue;

    const kind = delivery ?? "computer";
    affected.push(tool);
    affectedKinds.add(kind);
    if (pending) {
      pendingTool ??= tool;
      pendingActions.add(deliveryLabels[kind].action);
    } else if (confirmedFailure) {
      failedActions.add(deliveryLabels[kind].action);
    }
  }
  const uncertain = Boolean(pendingTool);
  const effects = Array.from(affectedKinds, kind => deliveryLabels[kind].action).join("、");
  const mixedImpact = uncertain && failedActions.size > 0
    ? `${[...failedActions].join("、")}失败。另有${[...pendingActions].join("、")}结果待确认，请先核对，避免重复操作。`
    : undefined;
  const impact = mixedImpact ?? (affected.length
    ? `${effects}${uncertain ? "的结果尚未确认，请先核对，避免重复操作。" : "未成功。"}` : undefined);
  const reason = message.stopReason;
  const category = message.cancellationCategory;
  const failed = ["error", "rate_limit", "rate_limited", "refusal", "content_filter", "max_tokens", "max_turns"].includes(reason ?? "")
    || ["HookDenied", "max_turns_reached", "action_stationarity"].includes(category ?? "");
  const blockedComputerTools = failed || !hasAnswer
    ? tools.filter(tool => states.get(tool.toolCallId)?.state === "failed" && toolIdentity(tool).startsWith("computer_") && !recovered.has(tool.toolCallId))
    : [];
  // Only actual failed desktop operations or a confirmed runtime error can
  // request setup. Passive capability probes and model prose add no UI.
  const environmentDetail = [failed ? `${runtimeError ?? ""} ${message.agentResult ?? ""}` : "",
    ...blockedComputerTools.flatMap(tool => tool.content.flatMap(content => content.type === "text" ? [content.text] : []))].join("\n");
  const permissionMissing = /(?:尚未授予|需要授予|需要在[^\n]{0,80}授予|请检查)[^\n]{0,80}(?:屏幕录制|辅助功能)(?:权限)?|(?:screen recording|accessibility) permission (?:required|denied|not granted)/i.test(environmentDetail);
  const desktopUnavailable = /桌面暂不可用|无法打开 Windows 交互桌面|desktop (?:is )?unavailable/i.test(environmentDetail);
  if (permissionMissing || desktopUnavailable) return {
    kind: "environment", tone: "warning", title: permissionMissing ? "电脑操作需要系统权限" : "桌面暂不可用",
    description: (impact ?? "") + (permissionMissing ? "请在设置中授予所需权限，完成后发送新消息继续。"
      : "请解锁电脑并回到可操作的桌面，再发送新消息继续。"),
    tools: blockedComputerTools, pendingTool, ...(permissionMissing ? { securitySettings: true } : {}),
  };
  if (failed) {
    // These strings only refine an already confirmed runtime failure, never its
    // success state. Detailed native errors remain in the process disclosure.
    const detail = `${runtimeError ?? ""} ${message.agentResult ?? ""}`.toLowerCase();
    const quota = isModelQuotaExhausted(detail);
    const streamReason = reason === "error" && !quota && category !== "HookDenied"
      && (modelStreamFailureReason(message.agentResult ?? "") ?? modelStreamFailureReason(runtimeError ?? ""));
    if (streamReason) {
      const retained = message.parts.some(part => part.kind === "thought" || part.kind === "text")
        ? "已保留收到的内容。" : "";
      return { kind: "runtime", tone: "error", title: "本轮回复未完成",
        description: `${streamReason}${retained}${impact ?? ""}`, tools: affected, pendingTool, modelStreamFailure: true };
    }
    const unavailable = reason === "error" && [502, 503, 504].includes(message.modelStatusCode ?? 0);
    const title = quota ? "模型额度已用尽" : unavailable ? "模型服务暂不可用" : runtimeFailureTitle(reason, category, detail);
    const description = unavailable && !quota ? `${impact ?? ""}原请求已保留，可稍后在当前任务继续。` : impact;
    return { kind: "runtime", tone: "error", title, description, tools: affected, pendingTool,
      ...(quota ? { modelSettings: true } : {}) };
  }
  const permissionErrors = tools.filter(tool =>
    tool.failureCode === "permission_request_failed" && !recovered.has(tool.toolCallId));
  if (permissionErrors.length && (category === "PermissionRejected" || !hasAnswer)) {
    return { kind: "runtime", tone: "error", title: "授权请求失败", description: impact, tools: permissionErrors };
  }
  if (affectedKinds.size) {
    const kind = affectedKinds.size === 1 ? affectedKinds.values().next().value : undefined;
    const titles = kind ? deliveryLabels[kind] : { failed: "部分操作失败", pending: "操作结果待确认" };
    const description = mixedImpact ?? (uncertain ? `先核对${kind ? "已有" : effects}结果，避免重复操作。`
      : kind === "file" && affected.every(hasWritePermissionError) ? "没有写入权限。"
        : kind ? undefined : `${effects}未成功。`);
    return { kind: "delivery", tone: "warning", title: uncertain ? titles.pending : titles.failed, description, tools: affected, pendingTool };
  }
  // Missing replay receipts alone do not establish a failure or a success.
  // Keep diagnostic uncertainty inside the disclosure unless a delivery action
  // requires the user's attention above.
  if (historyIncomplete) return null;
  if (reason === "cancelled") return {
    kind: "stopped", tone: "neutral",
    title: category === "PermissionRejected" ? "未获授权，执行已停止" : category === "PermissionCancelled" ? "授权已取消，执行已停止" : "执行已停止",
    tools: [],
  };
  if (skipped.length) {
    const completedDelivery = tools.some(tool => deliveryKind(tool) && states.get(tool.toolCallId)?.state === "completed");
    return { kind: "delivery", tone: "neutral", title: completedDelivery ? "部分交付操作已跳过" : "交付操作已跳过", tools: skipped };
  }
  if (!hasAnswer && reason === "end_turn" && !tools.some((tool) => states.get(tool.toolCallId)?.state === "completed")) return {
    kind: "empty", tone: "warning", title: "本轮没有生成回复", tools: [],
  };
  return null;
}

function turnTools(message: ChatMessage): ToolCallView[] {
  return message.parts.flatMap(part => part.kind === "tool_call" ? [part.toolCall] : []);
}

function isReadOnlyTool(tool: ToolCallView): boolean {
  return ["read", "read_file", "grep", "glob", "list_directory", "list_files", "web_fetch", "web_search",
    "office_document_read", "office_verify", "office_calculate", "todo_write"].includes(toolIdentity(tool));
}

export function canReexecuteTurn(message: ChatMessage): boolean {
  const tools = turnTools(message);
  const states = executionToolStates(tools, true);
  const recovered = new Set(findToolRecoveries(message.parts).map(item => item.failedToolCallId));
  return tools.every(tool => states.get(tool.toolCallId)?.state === "completed" || recovered.has(tool.toolCallId));
}

export function canContinueInterruptedTurn(message: ChatMessage): boolean {
  if (!message.complete || !message.promptId || message.cancellationCategory ||
    !["error", "rate_limit", "rate_limited", "max_tokens", "max_turns"].includes(message.stopReason ?? "")) return false;
  const tools = turnTools(message);
  const states = executionToolStates(tools, true);
  return tools.length > 0 && tools.every(tool => {
    const state = states.get(tool.toolCallId);
    return !state?.outcome?.pendingVerification && (isReadOnlyTool(tool) || state?.state === "completed");
  });
}
