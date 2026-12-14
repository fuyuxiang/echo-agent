import type { PermissionRequest } from "./types";
import { detectToolRenderer } from "./tool-renderers";

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

/** Display the proposed operation once, without inferring shell effects or risk. */
export function permissionPresentation(request: PermissionRequest) {
  const raw = record(request.rawInput);
  if (raw?._truncated === true) {
    const summary = record(raw.summary);
    const tool = text(raw.tool_name) ?? request.toolKind;
    const entries = [
      ["工具", tool], ["操作", text(summary?.operation)], ["格式", text(summary?.format)],
      ["来源", text(summary?.source)], ["目标", text(summary?.outputPath)],
      ["文件", text(summary?.path) ?? text(summary?.file_path) ?? text(summary?.filePath)],
      ["目录", text(summary?.cwd)],
      ["覆盖", summary?.overwrite === true ? "允许覆盖" : summary?.overwrite === false ? "禁止覆盖" : undefined],
    ];
    const counts = Object.entries({ replacementsCount: "替换处数", valuesCount: "输入数", batchCount: "计算项数", pdfPagesCount: "来源页数", rowsCount: "行数", cellsCount: "单元格数" })
      .flatMap(([key, label]) => typeof summary?.[key] === "number" ? [label + " " + summary[key]] : []);
    return { category: "tool", label: "工具", title: "是否允许此操作？",
      purpose: "参数过长，仅显示摘要。无法核对完整范围或覆盖行为时，请拒绝。",
      preview: [...entries.flatMap(([label, value]) => value ? [label + "  " + value] : []), ...counts].join("\n"),
      previewKind: "摘要", details: undefined };
  }
  const wrapped = (raw?.variant === "UseTool" || raw?.variant === "MCPTool") && record(raw.tool_input);
  const input = wrapped || raw;
  const kind = (wrapped && text(raw?.tool_name) || request.toolKind).toLowerCase();
  const renderer = detectToolRenderer(kind);
  const terminal = renderer === "command";
  const create = kind === "echoagent-office__office_create";
  const revise = kind === "echoagent-office__office_revise_docx";
  const update = kind === "echoagent-office__office_document_update";
  const file = create || revise || update || renderer === "read" || renderer === "edit" || kind === "delete";
  const web = renderer === "search" || renderer === "weather";
  const sourceTitle = request.title.trim();
  const commandFromTitle = terminal ? sourceTitle.match(/^(?:Execute|Run)\s+`([\s\S]+)`[.!。]?$/i)?.[1] : undefined;
  const previewFields = create || revise ? ["outputPath"] : update ? ["path"]
    : ["command", "cmd", "outputPath", "path", "file_path", "filePath", "url", "query"];
  const previewEntry = previewFields.map(key => [key, input?.[key]] as const).find(([, value]) => text(value));
  const previewKeys = previewEntry && (["command", "cmd"].includes(previewEntry[0]) ? ["command", "cmd"]
    : ["path", "file_path", "filePath"].includes(previewEntry[0]) ? ["path", "file_path", "filePath"] : [previewEntry[0]]);
  let preview = text(previewEntry?.[1]) ?? commandFromTitle ?? text(request.rawInput);
  const truncatedCommandTitle = terminal && preview && sourceTitle.match(/^(?:Execute|Run)\s+`([\s\S]+)\n\[truncated\]$/i)?.[1];
  const titleIsCommandPreview = Boolean(truncatedCommandTitle && preview?.startsWith(truncatedCommandTitle));
  const previewKind = create || revise ? "另存位置" : update ? "要更新的文件" : terminal && (!previewEntry || ["command", "cmd"].includes(previewEntry[0])) ? "命令" : "内容";
  const readableTitle = /[\u3400-\u9fff]/u.test(sourceTitle) && sourceTitle.length <= 100
    && !/[\n`{}]/.test(sourceTitle) && !/^(?:execute|run|read|write|edit|delete|fetch|search)\b/i.test(sourceTitle)
    && (!preview || !sourceTitle.includes(preview));
  const title = sourceTitle === "conversation_history" ? "是否允许读取会话记录？"
    : create ? "是否允许创建此文件？"
    : revise ? "是否允许修订并另存文档？"
    : update ? "是否允许更新现有文档？"
    : readableTitle ? sourceTitle
      : terminal ? "是否允许运行这条命令？"
        : kind === "delete" ? "是否允许删除此文件？"
          : renderer === "edit" ? "是否允许修改此文件？"
            : renderer === "read" ? "是否允许读取以下内容？"
              : web ? "是否允许执行此网络操作？" : "是否允许执行此操作？";
  const description = terminal ? text(input?.description) : undefined;
  const purpose = revise && text(input?.source) ? '将修订「' + text(input?.source) + '」并另存为新文件，保留原件。'
    : create ? "将创建新文件。目标已存在时不会覆盖。"
    : update && typeof input?.expectedRevision === "number" ? '将基于第 ' + input.expectedRevision + ' 版更新并发布到原文件。'
    : description && description.length <= 200 && description.trim() !== title
    && description !== preview ? description.trim() : undefined;

  // Only remove values already visible elsewhere. Preserve all other arguments,
  // including alternative command fields, working directories and file content.
  const remaining = input ? Object.fromEntries(Object.entries(input).filter(([key, value]) =>
    !(previewKeys?.includes(key) && value === preview)
    && !(key === "description" && purpose && value === description))) : undefined;
  let details: unknown = wrapped ? { ...raw, tool_input: remaining && Object.keys(remaining).length ? remaining : undefined }
    : remaining && Object.keys(remaining).length ? remaining : undefined;
  if (request.rawInput != null && !raw && !text(request.rawInput)) details = request.rawInput;

  if (sourceTitle && sourceTitle !== title && sourceTitle !== "conversation_history" && !titleIsCommandPreview) {
    const remainder = preview ? sourceTitle.split(preview).join("") : sourceTitle;
    if (remainder.replace(/^(?:execute|run)\s*/i, "").replace(/[`'".!。\s]/g, "")) {
      const original = preview ? sourceTitle.split(preview).join("[见上方操作内容]") : sourceTitle;
      if (!preview && details == null) preview = sourceTitle;
      else details = { 原始请求: original, ...(record(details) ?? (details != null ? { 参数: details } : {})) };
    }
  }
  return { category: terminal ? "terminal" : file ? "file" : web ? "web" : "tool",
    label: terminal ? "终端" : file ? "文件" : web ? "网络" : "工具",
    title, purpose, preview, previewKind, details };
}
