import { detectToolCallRenderer, isToolDiscovery, summarizeTool } from "./tool-renderers";
import type { ToolCallView } from "@/stores/session-store";

export function executionToolInput(tool: ToolCallView): Record<string, unknown> | undefined {
  const raw = tool.rawInput;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const input = raw as Record<string, unknown>;
  return input.tool_input && typeof input.tool_input === "object" && !Array.isArray(input.tool_input)
    ? input.tool_input as Record<string, unknown> : input;
}

function operationKey(tool: ToolCallView): string {
  const raw = tool.rawInput as Record<string, unknown> | undefined;
  return (typeof raw?.tool_name === "string" ? raw.tool_name : tool.toolName ?? tool.kind).toLowerCase();
}

/** Keep useful file/command context without filling the live view with paths. */
export function executionActivityLabel(tool: ToolCallView, options: { fullPath?: boolean; cwd?: string } = {}): string {
  const renderer = detectToolCallRenderer(tool);
  if (isToolDiscovery(tool)) return "查找可用工具";
  const input = executionToolInput(tool);
  if (renderer === "read" && ["grep", "glob"].includes(operationKey(tool)) && typeof input?.pattern === "string") {
    const path = input.path ?? input.cwd;
    return typeof path === "string" ? `「${input.pattern}」 · ${path}` : `「${input.pattern}」`;
  }
  if (renderer === "task" && typeof input?.description === "string" && input.description.trim()) {
    return input.description.trim();
  }
  if (renderer === "read" && /^(read_file|read)$/.test(operationKey(tool)) || renderer === "edit") {
    const path = input?.path ?? input?.file_path;
    const title = typeof path === "string" ? path : tool.title.replace(/^(?:Read|Write|Edit)\s+/i, "");
    // A search expression is not a filename. Only shorten explicit paths.
    if (typeof path === "string" || /^(?:Read|Write|Edit)\s+/i.test(tool.title)) {
      const visiblePath = title.replace(/^[`"']|[`"']$/g, "").replace(/\\/g, "/");
      if (options.fullPath) {
        const root = options.cwd ? options.cwd.replace(/\\/g, "/").replace(/\/+$/, "") : undefined;
        const prefix = root == null ? undefined : `${root}/`;
        const windows = /^[a-z]:\//i.test(visiblePath) || visiblePath.startsWith("//");
        const inWorkspace = prefix && (windows ? visiblePath.toLowerCase().startsWith(prefix.toLowerCase()) : visiblePath.startsWith(prefix));
        return inWorkspace ? visiblePath.slice(prefix.length) : visiblePath;
      }
      const segments = visiblePath.split("/").filter(Boolean);
      return segments[segments.length - 1] ?? title;
    }
  }
  if (renderer === "command") {
    const command = input?.command ?? input?.cmd;
    return typeof command === "string" ? command : tool.title.replace(/^(?:Run|Execute)\s+/i, "");
  }
  return summarizeTool(tool, renderer) || "执行操作";
}

export function executionActionVerb(tool: ToolCallView): string | undefined {
  switch (detectToolCallRenderer(tool)) {
    case "weather": return "查询天气";
    case "command": return "运行命令";
    case "edit": return /^(?:编辑|修改|更新|生成|写入)/.test(tool.title) ? undefined : "编辑文件";
    case "read":
      if (["grep", "glob"].includes(operationKey(tool))) return "搜索文件";
      if (/^(?:读取|查看|检查)/.test(tool.title)) return;
      return operationKey(tool) === "list_dir" || operationKey(tool) === "ls" ? "查看目录" : "读取文件";
  }
}

/** A short introduction from the first substantive action when no public update was sent. */
export function executionOpeningDescription(tools: readonly ToolCallView[]): string | undefined {
  const first = tools.find(tool => !isToolDiscovery(tool));
  if (!first) return;
  const input = executionToolInput(first);
  const context = (value: unknown) => typeof value === "string" ? value.trim().replace(/\s+/g, " ").slice(0, 60) : "";
  const renderer = detectToolCallRenderer(first);
  const label = context(executionActivityLabel(first));
  switch (renderer) {
    case "weather": {
      const location = context(input?.location);
      return location ? `查询${location}的天气预报。` : "查询天气预报。";
    }
    case "search": {
      const query = context(input?.query);
      return query ? `检索与「${query}」相关的资料。` : "查阅网页资料。";
    }
    case "read": {
      const pattern = ["grep", "glob"].includes(operationKey(first)) ? context(input?.pattern) : "";
      if (pattern) return `在文件中搜索「${pattern}」。`;
      return /^(read_file|read)$/.test(operationKey(first)) && label
        ? `查看「${label}」中的内容。` : "查看本轮涉及的文件。";
    }
    case "command": return "运行命令并查看输出。";
    case "edit": return label && label !== first.title ? `修改「${label}」。` : "修改工作区文件。";
    case "knowledge": return "查阅组织知识库中的相关资料。";
    case "personal-knowledge": return "查阅个人知识库中的相关资料。";
  }
}
