import { describe, expect, it } from "vitest";
import type { ChatMessage, MessagePart, ToolCallView } from "@/stores/session-store";
import { getExecutionNotice } from "../execution-notice";

const tool = (kind: string, status: ToolCallView["status"], extra: Partial<ToolCallView> = {}): MessagePart => ({
  kind: "tool_call", toolCall: { toolCallId: "operation", kind, title: "操作", status, content: [], ...extra },
});
const message = (parts: MessagePart[], extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id: "turn", role: "assistant", complete: true, stopReason: "end_turn",
  parts: [...parts, { kind: "text", text: "已整理查询结果。" }], ...extra,
});

describe("execution notices are about observable impact", () => {
  it("uses the terminal model response to show a service outage", () => {
    const notice = getExecutionNotice(message([], {
      stopReason: "error",
      parts: [],
      modelStatusCode: 503,
    }));
    expect(notice).toMatchObject({ kind: "runtime", tone: "error", title: "模型服务暂不可用" });
    expect(notice?.description).toContain("原请求已保留");
  });

  it("does not reuse the last 503 retry notification after a terminal 400", () => {
    const notice = getExecutionNotice(message([], {
      stopReason: "error", modelStatusCode: 400,
      modelRetry: { attempt: 3, maxRetries: 3, statusCode: 503 },
    }));
    expect(notice?.title).toBe("本轮未能继续");
  });

  it("keeps permission channel failures distinct from a user's refusal", () => {
    const failed = tool("write_file", "failed", { failureCode: "permission_request_failed" });
    const notice = getExecutionNotice(message([failed], { stopReason: "cancelled", cancellationCategory: "PermissionRejected" }));
    expect(notice).toMatchObject({ kind: "runtime", title: "授权请求失败", tools: [
      expect.objectContaining({ failureCode: "permission_request_failed" }),
    ] });
  });

  it.each(["result_unknown", "dispatched_unverified"])("%s 的电脑操作在轮次结束后仍提示核验，避免重复操作", status => {
    const part = tool("other", "completed", { toolName: "computer_click", content: [{ type: "text", text: JSON.stringify({ status }) }] });
    const notice = getExecutionNotice(message([part]));
    expect(notice).toMatchObject({ kind: "delivery", tone: "warning", title: "电脑操作结果待确认" });
    expect(notice?.description).toContain("避免重复操作");
    expect(notice?.tools).toHaveLength(1);
  });

  it("浏览器上传结果未知时提示核对，明确失败时保留简短提示", () => {
    const upload = { toolName: "echoagent-browser__browser_upload" };
    const notice = getExecutionNotice(message([tool("other", "in_progress", upload)]));
    expect(notice).toMatchObject({ kind: "delivery", tone: "warning", title: "文件上传结果待确认" });
    const failed = getExecutionNotice(message([tool("other", "failed", upload)]));
    expect(failed?.title).toBe("文件上传失败");
    expect(failed?.description).toBeUndefined();
    expect(failed?.pendingTool).toBeUndefined();
  });
  it.each(["web_fetch", "web_search", "read_file", "bash", "other"])("%s 的失败和缺失记录保留在详情，不按计数影响最终答复", (kind) => {
    expect(getExecutionNotice(message([tool(kind, "failed"), tool(kind, "in_progress")]))).toBeNull();
  });
  it("结构化查询错误也只保留在工具记录中", () => {
    const failed = tool("web_search", "failed", { failureCode: "timeout", rawInput: { query: "project facts" }, finishedAt: 100 });
    const retry = tool("web_search", "completed", { toolCallId: "retry", rawInput: { query: "project facts" }, startedAt: 200 });
    expect(getExecutionNotice(message([failed]))).toBeNull();
    expect(getExecutionNotice(message([failed, retry]))).toBeNull();
  });

  it.each(["echoagent-live-info__search_web", "echoagent_organization_memory__local_knowledge_search", "echoagent_organization_memory__knowledge_fetch_document"])("内置资料工具 %s 失败时不要求用户复核", toolName => {
    const failed = tool("other", "failed", { toolName, mcpError: "timeout", rawInput: { query: "资料" }, finishedAt: 100 });
    expect(getExecutionNotice(message([failed]))).toBeNull();
  });
  it.each([["write_file", "文件保存失败"], ["edit", "文件保存失败"], ["send_message", "消息发送失败"],
    ["send_email", "消息发送失败"], ["upload_file", "文件上传失败"], ["publish_site", "发布失败"]])("明确的 %s 失败直接命名动作并指向原记录", (kind, title) => {
    const notice = getExecutionNotice(message([tool(kind, "failed")]));
    expect(notice).toMatchObject({ kind: "delivery", tone: "warning", title });
    expect(notice?.tools[0].toolCallId).toBe("operation");
    expect(notice?.description).toBeUndefined();
  });
  it.each(["报告目录无写入权限", "EACCES: permission denied, open '/private/report.md'"])("从已失败的文件工具结果提取简短原因并保留原文", text => {
    const content = [{ type: "text" as const, text }];
    const parts = [tool("write_file", "failed", { content })];
    const notice = getExecutionNotice(message(parts, { parts }));
    expect(notice).toMatchObject({ title: "文件保存失败", description: "没有写入权限。" });
    expect(notice?.tools[0].content).toEqual(content);
  });
  it("发送结果缺失时提示尚未确认，不能断言失败或成功", () => {
    const notice = getExecutionNotice(message([tool("send_message", "in_progress")]));
    expect(notice?.title).toBe("消息发送结果待确认");
    expect(notice?.description).toContain("避免重复操作");
  });
  it("同一动作顺序重试成功后不重复提示过去的失败", () => {
    const parts = [tool("send_message", "failed", { rawInput: { to: "team", text: "结果" }, finishedAt: 100 }),
      tool("send_message", "completed", { toolCallId: "retry", rawInput: { text: "结果", to: "team" }, startedAt: 200 })];
    expect(getExecutionNotice(message(parts))).toBeNull();
  });
  it("识别明确的工具包装信息，不从命令内容或模型成功声明推断交付", () => {
    const parts = [tool("other", "failed", { rawInput: { tool_name: "echoagent-office__office_create" } })];
    expect(getExecutionNotice(message(parts, { parts }))?.kind).toBe("delivery");
    expect(getExecutionNotice(message([tool("bash", "failed", { title: "send_email failed", rawInput: { command: "upload_file report.pdf" } })]))).toBeNull();
    const failed = tool("write_file", "failed");
    expect(getExecutionNotice(message([failed], { parts: [failed, { kind: "text", text: "所有工作都已完成" }] }))?.title)
      .toBe("文件保存失败");
  });

  it("保留用户拒绝的交付详情，不把它当作文件保存失败", () => {
    const pdf = tool("other", "failed", { toolName: "echoagent-office__office_create",
      failureCode: "permission_rejected", rawInput: { outputPath: "会议纪要.pdf" } });
    expect(getExecutionNotice(message([pdf]))).toMatchObject({
      kind: "delivery", tone: "neutral", title: "交付操作已跳过",
      tools: [expect.objectContaining({ failureCode: "permission_rejected" })],
    });
    const ppt = tool("other", "completed", { toolCallId: "presentation", toolName: "echoagent-office__office_create" });
    expect(getExecutionNotice(message([ppt, pdf]))?.title).toBe("部分交付操作已跳过");
    const xlsx = tool("write_file", "failed", { toolCallId: "another" });
    expect(getExecutionNotice(message([pdf, xlsx]))?.title).toBe("文件保存失败");
  });
  it("历史记录缺失不会制造失败；涉及交付时明确保留不确定性", () => {
    const legacy = { stopReason: "cancelled", cancellationCategory: "session_replay_incomplete", replayed: true };
    expect(getExecutionNotice(message([tool("read", "failed")], legacy))).toBeNull();
    expect(getExecutionNotice(message([tool("upload_file", "failed")], legacy))).toBeNull();
    expect(getExecutionNotice(message([tool("upload_file", "failed", { failureCode: "replay_result_missing" })], legacy))?.title).toBe("文件上传结果待确认");
    expect(getExecutionNotice(message([tool("upload_file", "failed", { finishedAt: 100 })], legacy))?.title).toBe("文件上传失败");
  });
  it.each(["error", "rate_limit", "max_tokens", "max_turns", "content_filter"])("整轮 %s 即使有正文也清楚提示", (reason) => {
    expect(getExecutionNotice(message([tool("read", "completed")], { stopReason: reason }))?.kind).toBe("runtime");
  });
  it("恢复历史后仍识别模型回复中断", () => {
    const agentResult = JSON.stringify({ error_kind: "chat_stream_interrupted", message: "error decoding response body" });
    expect(getExecutionNotice(message([], { stopReason: "error", agentResult }))).toMatchObject({
      title: "本轮回复未完成",
      description: "模型连接在回复完成前中断。已保留收到的内容。",
    });
    expect(getExecutionNotice(message([], { agentResult }))).toBeNull();
  });
  it("额度错误只在已确认的失败轮次中识别，不猜测恢复时间", () => {
    expect(getExecutionNotice(message([], { stopReason: "error", agentResult: "five-hour quota exhausted" }))).toMatchObject({ title: "模型额度已用尽", modelSettings: true });
    expect(getExecutionNotice(message([], { agentResult: "quota exhausted" }))).toBeNull();
  });
  it.each([
    { stopReason: "rate_limited", cancellationCategory: "HookDenied", detail: "quota exhausted", title: "模型额度已用尽", modelSettings: true },
    { stopReason: "rate_limit", cancellationCategory: "HookDenied", detail: "network timeout", title: "模型请求受限" },
    { stopReason: "max_tokens", cancellationCategory: "HookDenied", detail: "network timeout", title: "操作被安全规则阻止" },
    { stopReason: "max_tokens", cancellationCategory: "max_turns_reached", detail: "network timeout", title: "回复达到长度上限" },
    { stopReason: "error", detail: "模型回复中断，network timeout", title: "本轮回复未完成" },
    { stopReason: "error", detail: "network timeout", title: "连接中断，本轮未能继续" },
  ])("按现有优先级显示 $title", ({ stopReason, cancellationCategory, detail, title, modelSettings }) => {
    const notice = getExecutionNotice(message([], { stopReason, cancellationCategory }), false, detail);
    expect(notice?.title).toBe(title);
    expect(notice?.modelSettings).toBe(modelSettings);
  });
  it.each([
    { stopReason: "end_turn", kind: "delivery", title: "操作结果待确认" },
    { stopReason: "error", kind: "runtime", title: "连接中断，本轮未能继续" },
  ])("$kind 提示区分失败和待确认的交付，详情选中第一条待确认记录", ({ stopReason, kind, title }) => {
    const parts = [
      tool("publish", "failed", { toolCallId: "publish" }),
      tool("upload", "in_progress", { toolCallId: "upload-1" }),
      tool("upload", "failed", { toolCallId: "upload-2" }),
      tool("send_message", "in_progress", { toolCallId: "send" }),
    ];
    const notice = getExecutionNotice(message(parts, { stopReason }), false, "network timeout");
    expect(notice).toMatchObject({
      kind, title,
      description: "发布操作、文件上传失败。另有文件上传、消息发送结果待确认，请先核对，避免重复操作。",
      pendingTool: { toolCallId: "upload-1" },
    });
    expect(notice?.tools.map(item => item.toolCallId)).toEqual(["publish", "upload-1", "upload-2", "send"]);
  });
  it("历史回放中同类操作的明确失败和缺失回执分别提示", () => {
    const parts = [
      tool("upload_file", "failed", { toolCallId: "failed-upload", finishedAt: 100 }),
      tool("upload_file", "failed", { toolCallId: "missing-upload", failureCode: "replay_result_missing" }),
    ];
    const notice = getExecutionNotice(message(parts, {
      stopReason: "cancelled", cancellationCategory: "session_replay_incomplete", replayed: true,
    }));
    expect(notice).toMatchObject({
      title: "文件上传结果待确认",
      description: "文件上传失败。另有文件上传结果待确认，请先核对，避免重复操作。",
      pendingTool: { toolCallId: "missing-upload" },
    });
  });
  it("运行中、立即发送替换旧轮次时不展示终态提示", () => {
    expect(getExecutionNotice(message([tool("write_file", "failed")]), true)).toBeNull();
    expect(getExecutionNotice(message([tool("write_file", "failed")], { stopReason: "cancelled", cancelTrigger: "send_now" }))).toBeNull();
  });
  it("实际电脑操作缺权限时给出设置入口，不用模型正文或普通查询错误推断", () => {
    const failed = tool("other", "failed", { rawInput: { tool_name: "echoagent-browser__computer_screenshot" }, content: [{ type: "text", text: "尚未授予屏幕录制权限，请在自动化面板中完成授权" }] });
    expect(getExecutionNotice(message([failed], { parts: [failed] }))).toMatchObject({ kind: "environment", title: "电脑操作需要系统权限", securitySettings: true });
    expect(getExecutionNotice(message([failed]))).toBeNull();
    expect(getExecutionNotice(message([tool("web_fetch", "failed", { content: [{ type: "text", text: "需要授予辅助功能权限" }] })]))).toBeNull();
    expect(getExecutionNotice(message([], { parts: [{ kind: "text", text: "需要授予辅助功能权限" }] }))).toBeNull();
  });
  it("桌面不可用的真实失败说明恢复条件", () => {
    expect(getExecutionNotice(message([], { stopReason: "error", agentResult: "桌面暂不可用，任务已暂停；解锁电脑后发送继续可从现场续做" })))
      .toMatchObject({ kind: "environment", title: "桌面暂不可用", description: expect.stringContaining("请解锁电脑") });
  });

});
