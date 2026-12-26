import { describe, expect, it } from "vitest";
import { permissionPresentation } from "../permission-presentation";
import type { PermissionRequest } from "../types";

const request: PermissionRequest = {
  requestId: "approval", sessionId: "session", toolCallId: "shell", toolKind: "execute",
  title: "Execute `python3 check.py`", rawInput: { command: "python3 check.py" }, options: [],
};

describe("permission presentation", () => {
  it("shows the PDF input scope when a large create request has been summarized", () => {
    const request = {
      requestId: "req", sessionId: "s", toolCallId: "call", toolKind: "other", title: "生成 PDF", options: [],
      rawInput: { _truncated: true, tool_name: "echoagent-office__office_create", summary: {
        format: "pdf", outputPath: "选段.pdf", pdfSourceCount: 1,
        pdfSources: [{ path: "原文.pdf", pages: [[2, 4], [8, 8]] }],
      } },
    };
    const view = permissionPresentation(request);
    expect(view.preview).toContain("原文.pdf（第 2–4、8 页）");
    expect(view.preview).toContain("选段.pdf");
    expect(permissionPresentation({
      ...request, rawInput: { ...request.rawInput, summary: { ...request.rawInput.summary, pdfSourceCount: 2 } },
    }).purpose).toContain("无法核对完整范围");
  });

  it.each(["UseTool", "MCPTool"])("显示 %s 最终写入路径、修订来源和覆盖范围", variant => {
    const view = (name: string, args: Record<string, unknown>) => permissionPresentation({
      ...request, title: name, toolKind: "other",
      rawInput: { variant, tool_name: "echoagent-office__office_" + name, tool_input: args },
    });
    const outputPath = "/project/EchoAgent成果/报告-123.docx";
    const create = view("create", { outputPath, format: "docx", command: "unrelated" });
    expect(create.preview).toBe(outputPath);
    expect(create.purpose).toContain("不会覆盖");
    expect(create.category).toBe("file");
    const revise = view("revise_docx", { source: "原件.docx", outputPath });
    expect(revise.preview).toBe(outputPath);
    expect(revise.purpose).toContain("原件.docx");
    const update = view("document_update", { path: outputPath, expectedRevision: 7 });
    expect(update.preview).toBe(outputPath);
    expect(update.purpose).toContain("第 7 版");
  });

  it("将需要确认的工作区外文档验收显示为只读文件操作", () => {
    const tool = "echoagent-office__office_verify";
    const path = "/shared/原件.docx";
    const verification: PermissionRequest = {
      ...request, toolKind: "other", title: tool, promptReason: "outside_workspace_read",
      rawInput: { variant: "UseTool", tool_name: tool, tool_input: { path, containsText: ["标题"] } },
    };
    const view = permissionPresentation(verification);
    expect(view).toMatchObject({ category: "file", title: "是否允许验收此文档？", preview: path,
      purpose: "读取目标超出当前任务工作区的授权范围，需要你确认。",
      details: { tool_input: { containsText: ["标题"] } },
    });
    const bounded = permissionPresentation({ ...verification, rawInput: {
      _truncated: true, tool_name: tool, summary: { path },
    } });
    expect(bounded.title).toBe(view.title);
    expect(bounded.preview).toContain(path);
    expect(bounded.purpose).toContain("工作区的授权范围");
  });

  it("长请求只展示已知字段和核对提示，不展示截断标记", () => {
    const view = permissionPresentation({ ...request, rawInput: { _truncated: true, tool_name: "echoagent-office__office_create",
      summary: { outputPath: "库存.xlsx", format: "xlsx", rowsCount: 480, overwrite: false } } });
    expect(view.preview).toContain("库存.xlsx");
    expect(view.preview).toContain("480");
    expect(view.preview).toContain("禁止覆盖");
    expect(view.purpose).toContain("不会覆盖");
    expect(view.category).toBe("file");
    expect(JSON.stringify(view)).not.toContain("_truncated");
  });
  it("命令仅展示一次，标题本地化，原始请求不会被改写", () => {
    const snapshot = JSON.stringify(request);
    const result = permissionPresentation(request);
    expect(result.title).toBe("是否允许运行这条命令？");
    expect(result.preview).toBe("python3 check.py");
    expect(result.details).toBeUndefined();
    expect(result.purpose).toBeUndefined();
    expect(JSON.stringify(request)).toBe(snapshot);
  });

  it("直接显示工作区外的 ReadFile 目标和审批原因", () => {
    const path = "/Users/me/Documents/reference.md";
    const read: PermissionRequest = { ...request, toolKind: "read", title: `Read \`${path}\``,
      rawInput: { variant: "ReadFile", target_file: path }, promptReason: "outside_workspace_read" };
    expect(permissionPresentation(read)).toMatchObject({
      category: "file", title: "是否允许读取此文件？", preview: path,
      purpose: "读取目标超出当前任务工作区的授权范围，需要你确认。", details: undefined,
    });
    const bounded = permissionPresentation({ ...read, rawInput: {
      _truncated: true, variant: "ReadFile", summary: { target_file: path },
    } });
    expect(bounded.preview).toContain(path);
    expect(bounded.purpose).toContain("工作区的授权范围");
  });

  it("优先显示真实命令和已有操作说明，其他参数保留而不重复内容", () => {
    const result = permissionPresentation({ ...request, rawInput: {
      path: "/important/data", cwd: "/workspace", command: "python3 check.py", cmd: "python3 check.py",
      description: "核对交付文件，继续整理检查结果。", timeout: 120000,
    } });
    expect(result.preview).toBe("python3 check.py");
    expect(result.purpose).toBe("核对交付文件，继续整理检查结果。");
    expect(result.details).toEqual({ path: "/important/data", cwd: "/workspace", timeout: 120000 });
  });

  it.each(["execute", "bash", "shell", "run_terminal_command", "execute_command", "terminal"])("兼容终端工具名称 %s", toolKind => {
    expect(permissionPresentation({ ...request, toolKind }).category).toBe("terminal");
  });

  it("命令看起来像读取文件也不猜测用途或安全级别，保留不同的备用参数", () => {
    const result = permissionPresentation({ ...request, title: "Execute `Get-Content $f; Remove-Item $f`", rawInput: {
      command: "Get-Content $f; Remove-Item $f", cmd: "other command",
    } });
    expect(result.title).toBe("是否允许运行这条命令？");
    expect(result.purpose).toBeUndefined();
    expect(result.details).toEqual({ cmd: "other command" });
  });

  it("UseTool 包装中的命令与说明可读，包装身份和未展示参数保留", () => {
    const result = permissionPresentation({ ...request, toolKind: "other", rawInput: {
      variant: "UseTool", tool_name: "run_terminal_command", tool_input: {
        command: "python3 check.py", description: "核对交付文件。", cwd: "/workspace",
      },
    } });
    expect(result.category).toBe("terminal");
    expect(result.preview).toBe("python3 check.py");
    expect(result.purpose).toBe("核对交付文件。");
    expect(result.details).toEqual({ variant: "UseTool", tool_name: "run_terminal_command", tool_input: { cwd: "/workspace" } });
  });

  it("没有 rawInput 的旧请求仍可核对标题中的完整命令", () => {
    const result = permissionPresentation({ ...request, rawInput: undefined });
    expect(result.preview).toBe("python3 check.py");
    expect(result.details).toBeUndefined();
  });

  it("后端截断的命令标题不再重复展示，独立的附加请求信息仍保留", () => {
    const command = 'Get-Content "C:\\Users\\Taurus\\.echo-agent\\' + "encoded-cache/".repeat(50) + 'output.txt"';
    const result = permissionPresentation({ ...request, title: `Execute \`${command.slice(0, 500)}\n[truncated]`, rawInput: { command } });
    expect(result.preview).toBe(command);
    expect(result.details).toBeUndefined();
    const withContext = permissionPresentation({ ...request, title: `Execute \`${command}\` outside the workspace`, rawInput: { command } });
    expect(withContext.details).toEqual({ 原始请求: "Execute `[见上方操作内容]` outside the workspace" });
  });

  it("保留有意义的中文请求标题、待写入内容和非字符串参数", () => {
    const result = permissionPresentation({ ...request, toolKind: "edit", title: "是否允许写入本轮交付记录？",
      rawInput: { path: "/workspace/result.md", content: "交付正文", create: true } });
    expect(result.title).toBe("是否允许写入本轮交付记录？");
    expect(result.preview).toBe("/workspace/result.md");
    expect(result.details).toEqual({ content: "交付正文", create: true });
    expect(permissionPresentation({ ...request, toolKind: "other", rawInput: [false, 0] }).details).toEqual(expect.objectContaining({ 参数: [false, 0] }));
  });

  it("未知请求内容可以核对，过长说明不挤占默认视图且不丢失原文", () => {
    const title = "Custom operation needs access";
    expect(permissionPresentation({ ...request, toolKind: "other", title, rawInput: undefined }).preview).toBe(title);
    const description = "详细操作说明".repeat(100);
    const result = permissionPresentation({ ...request, rawInput: { command: "python3 check.py", description } });
    expect(result.purpose).toBeUndefined();
    expect(result.details).toEqual({ description });
  });
});
