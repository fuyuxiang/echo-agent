import type { AutomationStatus } from "./automation-client";
import type { ChatMessage } from "@/stores/session-store";

/** A live task belongs only to the last assistant message of its own turn. */
export function automationStatusForMessage(message: ChatMessage, messages: readonly ChatMessage[],
  status: AutomationStatus | null | undefined, streaming = false): AutomationStatus | undefined {
  if (!status?.task?.scope || message.role !== "assistant") return undefined;
  if (!status.task.promptId) return !streaming && messages[messages.length - 1]?.id === message.id ? status : undefined;
  if (message.promptId !== status.task.promptId) return undefined;
  for (let index = messages.length - 1; index >= 0; index--) {
    const candidate = messages[index];
    if (candidate.role === "assistant" && candidate.promptId === message.promptId) {
      return candidate.id === message.id ? status : undefined;
    }
  }
  return undefined;
}

export function computerTaskRunning(status: AutomationStatus | null | undefined): boolean {
  return Boolean(status?.task?.authorized && !status.paused &&
    ["running", "verifying", "waiting_user", "result_unknown"].includes(status.task.phase));
}
export function computerTaskLabel(status: AutomationStatus): string {
  const target = status.selectedTarget?.name || status.activeWindow?.application || status.browserTitle;
  switch (status.task?.phase) {
    case "running": {
      if (status.task.currentTool === "browser_navigate") return "正在打开网页";
      if (status.mode === "browser_use" && !target) return "正在浏览网页";
      return target ? `正在操作${target}` : "正在处理应用中的任务";
    }
    case "verifying": return "正在核验操作结果";
    case "waiting_user": return status.task.reason === "message_text_required" ? "等待消息内容" : status.task.authorized ? "等待你确认操作" : "等待你继续";
    case "completed": return "操作结果已核验";
    case "stopped": return "任务已停止";
    case "paused": return "操作已中断，可在对话中说明下一步";
    case "failed": return "电脑操作已停止，可发送消息继续";
    default: return "请先核对操作结果";
  }
}
