/**
 * 从消息提取纯文本 / 关键词高亮分词 —— 对齐 EchoAgent `echo-chat-ui/chat-search`
 * (extract-plain-text + highlight-text-nodes)。
 *
 * 用于「会话内搜索」与「消息反馈」等需要把一条结构化消息当成可检索字符串的场景。
 * 纯函数、无副作用,便于单测。
 */
import type { ChatMessage, ToolCallView } from "@/stores/session-store";
import { partitionAssistantParts } from "@/lib/execution-process";

/**
 * 从一条消息的可见 parts 拼出纯文本(供搜索索引)。
 *  - text:取原文
 *  - thought:默认不索引，避免搜索命中折叠的内部思考；可显式开启
 *  - tool_call:默认不索引，避免命中折叠的工具详情；可显式开启
 */
export function extractPlainText(
  message: ChatMessage,
  options: { includeThoughts?: boolean; includeProcess?: boolean } = {},
): string {
  if (message.role === "assistant") {
    const groups = partitionAssistantParts(message.parts);
    const selectedParts = options.includeProcess
      ? [...groups.processParts, ...groups.responseParts]
      : options.includeThoughts
        ? [
            ...groups.responseParts,
            ...groups.processParts.filter((part) => part.kind === "thought"),
          ]
        : groups.responseParts;
    return extractPartsText(selectedParts, options.includeProcess === true);
  }

  return extractPartsText(message.parts, options.includeProcess === true);
}

function extractPartsText(parts: ChatMessage["parts"], includeTools: boolean): string {
  const segs: string[] = [];
  for (const p of parts) {
    if (p.kind === "text" || p.kind === "thought") {
      segs.push(p.text);
    } else if (p.kind === "tool_call" && includeTools) {
      segs.push(extractToolCallText(p.toolCall));
    }
  }
  return segs.join("\n");
}

/** 从单个工具调用提取可检索文本(title + command + 输出 + diff path)。 */
export function extractToolCallText(tc: ToolCallView): string {
  const segs: string[] = [tc.title];
  for (const c of tc.content ?? []) {
    if (c.type === "command_output") {
      if (c.command) segs.push(c.command);
      if (c.output) segs.push(c.output);
    } else if (c.type === "text") {
      segs.push(c.text);
    } else if (c.type === "diff") {
      segs.push(c.diff.path);
    }
  }
  return segs.join("\n");
}

/** 一段高亮文本:被命中的片段 `hit=true`,其余为普通文本。 */
export interface HighlightSegment {
  text: string;
  hit: boolean;
}

/**
 * 把一段文本按(大小写不敏感)关键词切分成片段序列,命中处 `hit=true`。
 * 用于搜索结果高亮。空 query 时返回整段作为一个非命中片段。
 */
export function highlightSegments(text: string, query: string): HighlightSegment[] {
  return createTextHighlighter(query)(text);
}

/** Reuse one literal matcher while searching multiple rendered text nodes. */
export function createTextHighlighter(query: string): (text: string) => HighlightSegment[] {
  if (!query) return text => [{ text, hit: false }];
  // 转义正则元字符,避免 `(`、`.` 等破坏 RegExp 构造。
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(escaped, "gi");
  return text => {
    const segs: HighlightSegment[] = [];
    let last = 0;
    re.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(text)) !== null) {
      if (match.index > last) segs.push({ text: text.slice(last, match.index), hit: false });
      segs.push({ text: match[0], hit: true });
      last = match.index + match[0].length;
    }
    if (last < text.length) segs.push({ text: text.slice(last), hit: false });
    return segs;
  };
}

/** 大小写不敏感地判断文本是否命中 query(空白 query 视为未命中)。 */
export function matchesQuery(text: string, query: string): boolean {
  if (!query) return false;
  return text.toLowerCase().includes(query.toLowerCase());
}
