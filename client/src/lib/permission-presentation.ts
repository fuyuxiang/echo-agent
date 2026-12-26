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
  const confirmationReason = request.promptReason === "outside_workspace_read"
    ? "读取目标超出当前任务工作区的授权范围，需要你确认。" : undefined;
  if (raw?._truncated === true) {
    const summary = record(raw.summary);
    const tool = text(raw.tool_name) ?? request.toolKind;
    const create = tool === "echoagent-office__office_create";
    const verify = tool === "echoagent-office__office_verify";
    const read = detectToolRenderer(request.toolKind) === "read";
    const readFile = tool === "read_file" || raw.variant === "ReadFile";
    const output = text(summary?.outputPath);
    const target = output ?? (create ? summary?.defaultOutput === true
      ? "当前工作区 / EchoPilot成果（自动命名）" : "完整路径不可用" : undefined);
    const pdfSources = Array.isArray(summary?.pdfSources) ? summary.pdfSources.flatMap(value => {
      const source = record(value);
      const path = text(source?.path);
      if (!path) return [];
      const ranges = source?.pages;
      if (ranges != null && (!Array.isArray(ranges) || !ranges.length || ranges.some(range =>
        !Array.isArray(range) || range.length !== 2 || !range.every(Number.isSafeInteger)))) return [];
      const pages = Array.isArray(ranges)
        ? ranges.map(([start, end]) => start === end ? String(start) : `${start}–${end}`).join("、") : undefined;
      return [`来源 PDF  ${path}（${pages ? `第 ${pages} 页` : "全部页面"}）`];
    }) : [];
    const incompleteSourceScope = typeof summary?.pdfSourceCount === "number"
      && summary.pdfSourceCount !== pdfSources.length;
    const entries = [
      ["工具", create || verify ? undefined : tool], ["操作", create ? "创建 1 个新文件"
        : verify ? "只读验收文档" : text(summary?.operation)], ["格式", text(summary?.format)],
      ["来源", text(summary?.source)], ["目标", target],
      ["文件", text(summary?.target_file) ?? text(summary?.path) ?? text(summary?.file_path) ?? text(summary?.filePath)],
      ["目录", text(summary?.cwd)],
      ["覆盖", create || summary?.overwrite === false ? "禁止覆盖" : summary?.overwrite === true ? "允许覆盖" : undefined],
    ];
    const counts = Object.entries({ replacementsCount: "替换处数", valuesCount: "输入数", batchCount: "计算项数", pdfSourceCount: "来源 PDF 数", rowsCount: "行数", cellsCount: "单元格数" })
      .flatMap(([key, label]) => typeof summary?.[key] === "number" ? [label + " " + summary[key]] : []);
    return { category: create || verify || read ? "file" : "tool", label: create || verify || read ? "文件" : "工具",
      title: create ? "是否允许创建此文件？" : verify ? "是否允许验收此文档？" : readFile ? "是否允许读取此文件？"
        : read ? "是否允许读取以下内容？" : "是否允许此操作？",
      purpose: create && !incompleteSourceScope && (output || summary?.defaultOutput === true)
        ? "目标已存在时不会覆盖。文件内容因过长未展开。"
        : verify && text(summary?.path) ? (confirmationReason ?? "将只读核对文档内容。") + "验收条件因过长未展开。"
        : (confirmationReason ?? "") + "参数过长，仅显示摘要。无法核对完整范围或覆盖行为时，请拒绝。",
      preview: [...entries.flatMap(([label, value]) => value ? [label + "  " + value] : []), ...counts, ...pdfSources].join("\n"),
      previewKind: "摘要", details: undefined };
  }
  const wrapped = (raw?.variant === "UseTool" || raw?.variant === "MCPTool") && record(raw.tool_input);
  const input = wrapped || raw;
  const kind = (wrapped && text(raw?.tool_name) || request.toolKind).toLowerCase();
  const renderer = detectToolRenderer(kind);
  const terminal = renderer === "command";
  const read = renderer === "read";
  const readFile = kind === "read_file" || read && (input?.variant === "ReadFile" || Boolean(text(input?.target_file)));
  const create = kind === "echoagent-office__office_create";
  const verify = kind === "echoagent-office__office_verify";
  const revise = kind === "echoagent-office__office_revise_docx";
  const update = kind === "echoagent-office__office_document_update";
  const file = create || verify || revise || update || read || renderer === "edit" || kind === "delete";
  const web = renderer === "search" || renderer === "weather";
  const sourceTitle = request.title.trim();
  const commandFromTitle = terminal ? sourceTitle.match(/^(?:Execute|Run)\s+`([\s\S]+)`[.!。]?$/i)?.[1] : undefined;
  const pathFromTitle = read ? sourceTitle.match(/^Read\s+`([\s\S]+)`[.!。]?$/i)?.[1] : undefined;
  const fileKeys = ["target_file", "path", "file_path", "filePath"];
  const previewFields = create || revise ? ["outputPath"] : update || verify ? ["path"]
    : read ? fileKeys : ["command", "cmd", "outputPath", "path", "file_path", "filePath", "url", "query"];
  const previewEntry = previewFields.map(key => [key, input?.[key]] as const).find(([, value]) => text(value));
  const previewKeys = previewEntry && (["command", "cmd"].includes(previewEntry[0]) ? ["command", "cmd"]
    : fileKeys.includes(previewEntry[0]) ? fileKeys : [previewEntry[0]]);
  let preview = text(previewEntry?.[1]) ?? commandFromTitle ?? pathFromTitle ?? text(request.rawInput);
  const truncatedCommandTitle = terminal && preview && sourceTitle.match(/^(?:Execute|Run)\s+`([\s\S]+)\n\[truncated\]$/i)?.[1];
  const titleIsCommandPreview = Boolean(truncatedCommandTitle && preview?.startsWith(truncatedCommandTitle));
  const previewKind = create || revise ? "另存位置" : update ? "要更新的文件"
    : verify ? "要验收的文件"
    : read ? "路径" : terminal && (!previewEntry || ["command", "cmd"].includes(previewEntry[0])) ? "命令" : "内容";
  const readableTitle = /[\u3400-\u9fff]/u.test(sourceTitle) && sourceTitle.length <= 100
    && !/[\n`{}]/.test(sourceTitle) && !/^(?:execute|run|read|write|edit|delete|fetch|search)\b/i.test(sourceTitle)
    && (!preview || !sourceTitle.includes(preview));
  const title = sourceTitle === "conversation_history" ? "是否允许读取会话记录？"
    : create ? "是否允许创建此文件？"
    : verify ? "是否允许验收此文档？"
    : revise ? "是否允许修订并另存文档？"
    : update ? "是否允许更新现有文档？"
    : readableTitle ? sourceTitle
      : terminal ? "是否允许运行这条命令？"
        : kind === "delete" ? "是否允许删除此文件？"
          : renderer === "edit" ? "是否允许修改此文件？"
            : readFile ? "是否允许读取此文件？"
              : read ? "是否允许读取以下内容？"
              : web ? "是否允许执行此网络操作？" : "是否允许执行此操作？";
  const description = terminal ? text(input?.description) : undefined;
  const purpose = confirmationReason ?? (revise && text(input?.source) ? '将修订「' + text(input?.source) + '」并另存为新文件，保留原件。'
    : create ? "将创建新文件。目标已存在时不会覆盖。"
    : verify ? "将只读核对文档内容。"
    : update && typeof input?.expectedRevision === "number" ? '将基于第 ' + input.expectedRevision + ' 版更新并发布到原文件。'
    : description && description.length <= 200 && description.trim() !== title
    && description !== preview ? description.trim() : undefined);

  // Only remove values already visible elsewhere. Preserve all other arguments,
  // including alternative command fields, working directories and file content.
  const remaining = input ? Object.fromEntries(Object.entries(input).filter(([key, value]) =>
    !(previewKeys?.includes(key) && value === preview)
    && !(read && key === "variant" && value === "ReadFile")
    && !(key === "description" && purpose && value === description))) : undefined;
  let details: unknown = wrapped ? { ...raw, tool_input: remaining && Object.keys(remaining).length ? remaining : undefined }
    : remaining && Object.keys(remaining).length ? remaining : undefined;
  if (request.rawInput != null && !raw && !text(request.rawInput)) details = request.rawInput;

  const titleIsReadPreview = pathFromTitle !== undefined && pathFromTitle === preview;
  if (sourceTitle && sourceTitle !== title && sourceTitle !== "conversation_history" && !(verify && sourceTitle === kind)
      && !titleIsCommandPreview && !titleIsReadPreview) {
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
