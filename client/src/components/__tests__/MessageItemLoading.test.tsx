import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MessageItem } from "../MessageItem";
import { ThemeProvider } from "../ThemeProvider";
import type { ChatMessage, MessagePart } from "@/stores/session-store";
import { useKnowledgeStore } from "@/stores/knowledge-store";

const waiting: ChatMessage = {
  id: "waiting-message", promptId: "waiting-prompt", role: "assistant",
  complete: false, startedAt: 1_000, parts: [],
};
const outputCases: [string, MessagePart][] = [
  ["正文", {kind:"text",text:"已经开始输出答案"}],
  ["思考", {kind:"thought",text:"正在分析实际需求"}],
  ["工具", {kind:"tool_call",toolCall:{toolCallId:"read-file",kind:"read_file",title:"读取文档",status:"in_progress",content:[]}}],
];
const row = (message = waiting, streaming = true, sessionId = "waiting-session") => (
  <ThemeProvider><MessageItem message={message} streaming={streaming} sessionId={sessionId} /></ThemeProvider>
);

describe("会话等待状态", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    useKnowledgeStore.setState({turnTraces:{},retrievals:{}});
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    useKnowledgeStore.setState({turnTraces:{},retrievals:{}});
  });

  it.each(outputCases)("%s开始后切换为一个当前动作，计时接续本轮用时", (_label, part) => {
    const view = render(row());
    act(() => vi.advanceTimersByTime(3_000));
    expect(screen.getByRole("status")).toHaveTextContent("正在等待模型响应");
    view.rerender(row({...waiting,parts:[part]}));
    expect(view.container.querySelector(".msg__loading")).toBeNull();
    if (part.kind === "text") expect(screen.getByText(part.text)).toBeVisible();
    else expect(view.container.querySelector(".execution-process--running")).not.toBeNull();
    expect(screen.getAllByRole("status")).toHaveLength(1);
    expect(view.container.querySelectorAll(".waiting-indicator")).toHaveLength(1);
    act(() => vi.advanceTimersByTime(30_000));
    expect(screen.getByText(part.kind === "text" ? "已用时 33 秒" : "本轮已用时 33 秒")).toBeVisible();
  });

  it.each(["暂停", "完成", "错误"])("%s后停止等待提示", state => {
    const view = render(row());
    act(() => vi.advanceTimersByTime(3_000));
    const message = state === "暂停" ? waiting : {...waiting,complete:true,stopReason:state === "错误" ? "error" : "end_turn"};
    view.rerender(row(message, false));
    act(() => vi.advanceTimersByTime(30_000));
    expect(view.container.querySelector(".msg__loading")).toBeNull();
    if (state === "错误") {
      expect(screen.getByRole("alert")).toHaveTextContent("本轮未能继续");
      expect(screen.queryByRole("button", { name: /查看过程$/ })).toBeNull();
    }
  });

  it("知识检索开始后显示实际进度", () => {
    const view = render(row());
    act(() => vi.advanceTimersByTime(3_000));
    act(() => useKnowledgeStore.getState().setRetrieval("waiting-session",{state:"searching"},"waiting-prompt"));
    expect(view.container.querySelector(".msg__loading")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("正在检索个人知识库");
    expect(screen.queryByRole("button", { name: /展开过程$/ })).toBeNull();
  });

  it.each(["message", "session"])("切换 %s 时使用新一轮的起始时间", scope => {
    const view = render(row());
    act(() => vi.advanceTimersByTime(15_000));
    expect(screen.getByText("已用时 15 秒")).toBeVisible();
    const next = {...waiting,id:scope === "message" ? "next-message" : waiting.id,startedAt:Date.now()};
    view.rerender(row(next,true,scope === "session" ? "next-session" : "waiting-session"));
    expect(screen.getByText("正在请求模型")).toBeVisible();
    expect(screen.getByText("已用时 0 秒")).toBeVisible();
    act(() => vi.advanceTimersByTime(3_000));
    expect(screen.getByText("已用时 3 秒")).toBeVisible();
  });

  it("长时间没有首个事件时继续显示真实等待和用时", () => {
    render(row());
    act(() => vi.advanceTimersByTime(30_000));
    expect(screen.getByText("已用时 30 秒")).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent("正在等待模型响应");
  });

  it("历史中的未完成空消息不伪装成正在等待的任务", () => {
    const view = render(row(waiting,false));
    act(() => vi.advanceTimersByTime(30_000));
    expect(view.container.querySelector(".msg__loading")).toBeNull();
  });

  it("等待用户决定或取消执行时保留实际工具进度", () => {
    const view = render(<ThemeProvider><MessageItem message={waiting} streaming waitingForModel={false} /></ThemeProvider>);
    act(() => vi.advanceTimersByTime(30_000));
    expect(view.container.querySelector(".msg__loading")).toBeNull();
    view.rerender(<ThemeProvider><MessageItem message={{...waiting,parts:[outputCases[2][1]]}} streaming waitingForModel={false} /></ThemeProvider>);
    expect(view.container.querySelector(".execution-process--running")).not.toBeNull();
  });

  it("初次等待显示动效、状态与用时，等待用户、出错和完成时退出", () => {
    const renderMessage = (props = {}) => <ThemeProvider><MessageItem message={waiting} streaming {...props} /></ThemeProvider>;
    const view = render(renderMessage());
    expect(view.container.querySelector(".msg__loading .waiting-indicator")).toHaveAttribute("aria-hidden", "true");
    expect(screen.getByText("已用时 0 秒")).toBeVisible();
    expect(view.container.querySelector('img[src="/app-icon.png"]')).toBeNull();
    expect(view.container.querySelector(".msg__header")).toBeNull();
    for (const props of [
      { waitingForModel: false },
      { runtimeError: "模型连接中断" },
      { streaming: false },
      { message: { ...waiting, complete: true } },
    ]) {
      view.rerender(renderMessage(props));
      expect(view.container.querySelector(".waiting-indicator, .msg__loading")).toBeNull();
      expect(view.container.querySelector('img[src="/app-icon.png"]')).toBeNull();
    }
  });

  it("自定义作者保留首字头像", () => {
    const view = render(<ThemeProvider><MessageItem message={waiting} streaming authorName="产品专家" /></ThemeProvider>);
    expect(view.container.querySelector(".msg__avatar")).toHaveTextContent("产");
    expect(view.container.querySelector('img[src="/app-icon.png"]')).toBeNull();
  });
});
