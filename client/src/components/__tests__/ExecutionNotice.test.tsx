import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { MessageItem } from "../MessageItem";
import { ThemeProvider } from "../ThemeProvider";
import type { ChatMessage } from "@/stores/session-store";

const failed: ChatMessage = { id: "delivery", role: "assistant", complete: true, stopReason: "end_turn", startedAt: 1000, completedAt: 376000, parts: [
  { kind: "tool_call", toolCall: { toolCallId: "upload-one", kind: "upload_file", title: "上传报告", status: "failed", content: [{ type: "text", text: "Upload transport error" }] } },
  { kind: "text", text: "这里是已经整理好的报告。" },
] };

describe("compact process and actionable result notices", () => {
  it("入口只显示用时，展开记录时操作卡仍是唯一的失败提示", () => {
    render(<ThemeProvider><MessageItem message={failed} streaming={false} /></ThemeProvider>);
    const header = screen.getByRole("button", { name: / · (展开|查看|收起)过程$/ });
    expect(header).toHaveAccessibleName(/6 分 15 秒/);
    expect(header).not.toHaveTextContent(/项操作|部分|失败/);
    expect(header).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByRole("alert")).toHaveTextContent("文件上传失败");
    fireEvent.click(header);
    expect(screen.getByRole("button", { name: "upload_file 上传报告" })).toBeVisible();
    expect(screen.queryByText(/1 项失败操作尚未确认恢复/)).toBeNull();
    expect(screen.getAllByText("文件上传失败")).toHaveLength(1);
  });
  it("纯查询的中间异常不干扰答案，失败记录仍保留", () => {
    render(<ThemeProvider><MessageItem message={{ ...failed, parts: [
      { ...failed.parts[0], toolCall: { ...(failed.parts[0] as Extract<ChatMessage["parts"][number], {kind:"tool_call"}>).toolCall, kind: "web_fetch" } } as ChatMessage["parts"][number],
      failed.parts[1],
    ] }} streaming={false} /></ThemeProvider>);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("这里是已经整理好的报告。")).toBeVisible();
  });
  it("上传失败保留详情，不能在错误提示或回复栏重复执行", () => {
    const onRetry = vi.fn(), onOpen = vi.fn();
    render(<ThemeProvider><MessageItem message={failed} streaming={false} onRetry={onRetry} onOpenTool={onOpen} /></ThemeProvider>);
    fireEvent.click(screen.getByRole("button", { name: "查看详情" }));
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ toolCallId: "upload-one" }));
    expect(screen.queryByRole("button", { name: /检查并继续|重新执行|重试/ })).toBeNull();
    expect(onRetry).not.toHaveBeenCalled();
  });
  it.each(["cancelled", "refusal", "content_filter"])("%s 不提供重放操作", (stopReason) => {
    render(<ThemeProvider><MessageItem message={{ ...failed, stopReason, parts: [] }} streaming={false} onRetry={vi.fn()} /></ThemeProvider>);
    expect(screen.queryByRole("button", { name: /重试|重新执行|重新生成/ })).toBeNull();
  });
  it("未确认的工具结果不允许通过重试重放", () => {
    const call: ChatMessage["parts"][number] = {kind:"tool_call", toolCall:{toolCallId:"1",kind:"send_message",title:"发送",status:"in_progress",content:[]}};
    render(<ThemeProvider><MessageItem message={{ ...failed, stopReason: "error", parts: [call] }} streaming={false} onRetry={vi.fn()} /></ThemeProvider>);
    expect(screen.getByRole("alert")).toHaveTextContent("避免重复操作");
    expect(screen.queryByRole("button", {name:/重试|重新执行|检查并继续/})).toBeNull();
  });
  it("工具执行前的网络错误只提供一次重试入口", () => {
    const onRetry = vi.fn();
    render(<ThemeProvider><MessageItem message={{ ...failed, stopReason: "error", parts: [] }} streaming={false} onRetry={onRetry} /></ThemeProvider>);
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(onRetry).toHaveBeenCalledExactlyOnceWith("retry");
  });
  it("重连只提示进行中，超时终态保留已收到的内容并可手动重试", () => {
    const onRetry = vi.fn();
    const message: ChatMessage = {
      id: "mock-stream", role: "assistant", complete: false,
      parts: [{ kind: "text", text: "已收到的正文" }],
      modelRetry: { attempt: 1, maxRetries: 2, kind: "chat_stream_interrupted" },
    };
    const { rerender } = render(<ThemeProvider><MessageItem message={message} streaming onRetry={onRetry} /></ThemeProvider>);
    expect(screen.getByRole("status")).toHaveTextContent("正在重连");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "重试本轮" })).toBeNull();
    const agentResult = JSON.stringify({ error_kind: "gateway_stream_failure", error_code: "echo_upstream_idle_timeout", message: "mock SSE idle" });
    rerender(<ThemeProvider><MessageItem message={{ ...message, complete: true, stopReason: "error", agentResult }}
      streaming={false} onRetry={onRetry} /></ThemeProvider>);
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("本轮回复未完成");
    expect(alert).toHaveTextContent("模型长时间没有发送新内容。已保留收到的内容。");
    expect(screen.getByText("已收到的正文")).toBeVisible();
    expect(screen.queryByText(/正在重连/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "重试本轮" }));
    expect(onRetry).toHaveBeenCalledExactlyOnceWith("retry");
  });
  it("额度错误只有一条明确提示，查看原因可展开原始记录", async () => {
    const settings = vi.fn();
    render(<ThemeProvider><MessageItem message={{ ...failed, parts: [], stopReason: "error", agentResult: "quota exhausted" }} streaming={false} onOpenModelSettings={settings} /></ThemeProvider>);
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getByRole("alert")).toHaveTextContent("模型额度已用尽");
    expect(screen.queryByText("quota exhausted")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "模型设置" })); expect(settings).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "查看详情" }));
    await waitFor(() => expect(screen.getByText("quota exhausted")).toBeVisible());
    expect(screen.getAllByRole("alert")).toHaveLength(1);
  });
  it("运行时也默认收起，用户手动展开后不被正式回复抢走控制", () => {
    const message: ChatMessage = { id: "live-default", role: "assistant", complete: false, parts: [{ kind: "thought", text: "分析中" }] };
    const { rerender } = render(<ThemeProvider><MessageItem message={message} streaming /></ThemeProvider>);
    const header = screen.getByRole("button", { name: /正在思考/ });
    expect(header).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(header);
    rerender(<ThemeProvider><MessageItem message={{ ...message, parts: [...message.parts, { kind: "text", text: "正式回复" }] }} streaming /></ThemeProvider>);
    expect(screen.getByRole("button", { name: /正在生成回复/ })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("正式回复")).toBeVisible();
    expect(screen.getByText("正在生成回复")).toBeVisible();
  });
  it("历史缺少结束时间不把现在与旧开始时间的差伪装成执行耗时", () => {
    render(<ThemeProvider><MessageItem message={{ ...failed, completedAt: undefined }} streaming={false} /></ThemeProvider>);
    expect(screen.getByRole("button", { name: "查看过程" })).toHaveTextContent(/^执行记录$/);
  });
  it("缺权限在对应回复说明影响并打开设置，不提供重复执行入口", () => {
    const settings = vi.fn();
    render(<ThemeProvider><MessageItem message={{ ...failed, parts: [], stopReason: "error", agentResult: "需要授予系统应用「EchoAgent」屏幕录制权限。" }} streaming={false} onOpenSecuritySettings={settings} onRetry={vi.fn()} /></ThemeProvider>);
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getByRole("alert")).toHaveTextContent("电脑操作需要系统权限");
    fireEvent.click(screen.getByRole("button", {name:"打开权限设置"}));
    expect(settings).toHaveBeenCalledOnce();
    expect(screen.queryByRole("button", {name:/重试|重新执行|检查并继续/})).toBeNull();
  });

});
