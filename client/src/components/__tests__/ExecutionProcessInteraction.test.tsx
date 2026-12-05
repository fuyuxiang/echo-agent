import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ExecutionProcess } from "../ExecutionProcess";
import { ToolCallDetailBody } from "../ToolCallCard";
import { MessageItem } from "../MessageItem";
import { ThemeProvider } from "../ThemeProvider";
import type { MessagePart } from "@/stores/session-store";

describe("execution record control and result consistency", () => {
  const action = (id: string, status: "completed" | "failed" | "in_progress" = "completed", kind = "bash"): MessagePart => ({
    kind: "tool_call", toolCall: { toolCallId: id, kind, title: id, status, content: [] },
  });

  it("shows parallel operations and keeps earlier completed operations in the same stream", () => {
    render(<ThemeProvider><ExecutionProcess active parts={[
      action("slow-a", "in_progress"), action("slow-b", "in_progress"),
      ...["one", "two", "three", "four"].map(id => action(id)),
    ]} /></ThemeProvider>);
    expect(screen.queryByRole("button", { name: "运行命令 slow-a" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /展开过程$/ }));
    expect(screen.getByRole("button", { name: "运行命令 slow-a" })).toBeVisible();
    expect(screen.getByRole("region", { name: "执行过程详情" }).querySelectorAll(".toolcall")).toHaveLength(6);
  });

  it("updates a visible operation in place when it finishes next to completed reads", () => {
    const past = action("past", "completed", "read_file");
    const view = (status: "in_progress" | "completed") => <ThemeProvider><ExecutionProcess active
      parts={[past, action("current", status, "read_file")]} /></ThemeProvider>;
    const { rerender } = render(view("in_progress"));
    fireEvent.click(screen.getByRole("button", { name: /展开过程$/ }));
    const current = screen.getByRole("button", { name: "读取文件 current" });
    rerender(view("completed"));
    expect(screen.getByRole("button", { name: "读取文件 current" })).toBe(current);
    expect(screen.getByRole("button", { name: "读取文件 past" })).toBeVisible();
  });

  it("同一阶段的重复读取只保留最新核对范围，晚到的旧回执不会覆盖它", () => {
    const receipt = (id: string, readRecords: number, updateSequence: number): MessagePart => ({
      kind: "tool_call", stageTitle: "核对资料", toolCall: {
        toolCallId: id, kind: "read_file", title: "Read /project/汇报.pptx", status: "completed", content: [],
        documentProgress: { source: "汇报.pptx", sourcePath: "/project/汇报.pptx", revision: "a".repeat(64),
          readRecords, totalRecords: 20, checkpointCount: 0, complete: readRecords === 20, updateSequence },
      },
    });
    const view = (parts: MessagePart[]) => <ThemeProvider><ExecutionProcess active parts={parts} /></ThemeProvider>;
    const first = receipt("first", 8, 1);
    const { rerender } = render(view([first]));
    fireEvent.click(screen.getByRole("button", { name: /展开过程$/ }));
    const row = screen.getByRole("button", { name: /汇报.pptx.*8 \/ 20/ });
    act(() => row.focus());
    fireEvent.click(row);

    rerender(view([first, receipt("latest", 20, 3), receipt("late", 14, 2)]));
    expect(screen.getByRole("button", { name: /汇报.pptx.*20 \/ 20/ })).toBe(row);
    expect(row).toHaveFocus();
    expect(row).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("progressbar")).toHaveAttribute("value", "20");
    expect(screen.getByRole("region", { name: "执行过程详情" }).querySelectorAll(".toolcall")).toHaveLength(1);
  });

  it.each(["等待你补充信息", "等待你批准操作", "等待你确认计划"])("keeps compact progress and keyboard focus while %s", waitingReason => {
    const view = (reason?: string) => <ThemeProvider><ExecutionProcess active parts={[action("focused", "in_progress")]} waitingReason={reason} /></ThemeProvider>;
    const { rerender } = render(view());
    const focused = screen.getByRole("button", { name: /展开过程$/ });
    act(() => focused.focus());
    rerender(view(waitingReason));
    expect(focused).toHaveFocus();
    expect(focused).toHaveTextContent("执行记录");
    expect(screen.queryByText(waitingReason)).toBeNull();
    expect(screen.queryByRole("region", { name: "执行过程详情" })).toBeNull();
    rerender(view());
    expect(focused).toHaveFocus();
  });

  it("默认显示一行，展开可查看从第一条开始的操作和公开进展", () => {
    const onOpenTool = vi.fn();
    const parts: MessagePart[] = [{ kind: "text", phase: "commentary", stageTitle: "核对资料", text: "正在核对资料来源。" },
      { kind: "thought", text: "分析原文" }, ...Array.from({ length: 18 }, (_, index) => action("operation-" + index))];
    render(<ThemeProvider><ExecutionProcess active parts={parts} onOpenTool={onOpenTool} /></ThemeProvider>);
    expect(screen.queryByText("正在核对资料来源。")).toBeNull();
    expect(screen.queryByRole("list", { name: "执行进展" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /展开过程$/ }));
    expect(screen.getByRole("heading", { name: "核对资料" })).toBeVisible();
    expect(screen.getByText("正在核对资料来源。")).toBeVisible();
    expect(screen.getByRole("button", { name: "运行命令 operation-0" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "运行命令 operation-17" }));
    fireEvent.click(screen.getByRole("button", { name: "在工作区查看详情" }));
    expect(onOpenTool).toHaveBeenCalledWith(expect.objectContaining({ toolCallId: "operation-17" }));
    fireEvent.click(screen.getByText("分析详情"));
    expect(screen.getByText("分析原文")).toBeVisible();
  });

  it("运行期间保持安静，结束后仍可核对未恢复操作", () => {
    const parts = [action("failed", "failed"), action("completed")];
    const view = (active: boolean) => <ThemeProvider><ExecutionProcess active={active} parts={parts} /></ThemeProvider>;
    const { rerender } = render(view(true));
    fireEvent.click(screen.getByRole("button", { name: /展开过程$/ }));
    expect(screen.queryByRole("button", { name: "运行命令 failed" })).toBeNull();
    expect(screen.getByRole("button", { name: "运行命令 completed" })).toBeVisible();

    rerender(view(false));
    expect(screen.getByRole("button", { name: "运行命令 failed" })).toBeVisible();
    expect(screen.queryByText(/失败操作尚未确认恢复/)).toBeNull();
  });

  it("retains a focused live action through new records and completion, without falsely leaving it running", () => {
    const view = (parts: MessagePart[], active = true) => <ThemeProvider><ExecutionProcess active={active} parts={parts} /></ThemeProvider>;
    const { rerender } = render(view([action("focused", "in_progress", "read_file")]));
    fireEvent.click(screen.getByRole("button", { name: /展开过程$/ }));
    const focused = screen.getByRole("button", { name: "读取文件 focused" });
    act(() => focused.focus());
    const parts = [action("focused", "completed", "read_file"), ...["a", "b", "c", "d"].map(id => action(id, "completed", "read_file"))];
    rerender(view(parts));
    expect(focused).toHaveFocus();
    expect(focused).toHaveAttribute("aria-label", "读取文件 focused");
    rerender(view([action("focused", "in_progress", "read_file")], false));
    expect(focused).toHaveFocus();
    expect(focused).toHaveAttribute("aria-label", "读取文件 focused");
    expect(focused).not.toHaveClass("toolcall--run");
    act(() => focused.blur());
    expect(screen.queryByRole("list", { name: "执行进展" })).toBeNull();
  });

  it("会话追加进展或收到终态时保留已展开的文本选择", () => {
    const parts: MessagePart[] = [{ kind: "text", phase: "commentary", stageTitle: "核对资料", text: "正在比较资料来源。" }];
    const view = (items: MessagePart[], active: boolean) => <ThemeProvider><ExecutionProcess active={active} parts={items} /></ThemeProvider>;
    const { rerender } = render(view(parts, true));
    fireEvent.click(screen.getByRole("button", { name: /展开过程$/ }));
    const text = screen.getByText("正在比较资料来源。");
    const selection = document.getSelection()!;
    const range = document.createRange();
    range.selectNodeContents(text);
    selection.addRange(range);
    rerender(view([...parts, action("later")], true));
    rerender(view([...parts, action("later")], false));
    expect(text).toHaveTextContent("正在比较资料来源。");
    expect(selection.toString()).toBe("正在比较资料来源。");
    selection.removeAllRanges();
  });

  it.each(["completed", "failed"] as const)("does not describe an unknown desktop outcome as confirmed failure: %s", status => {
    render(<ThemeProvider><ExecutionProcess active parts={[{ kind: "tool_call", toolCall: {
      toolCallId: "unknown-click", kind: "other", toolName: "computer_click", title: "点击按钮", status,
      content: [{ type: "text", text: JSON.stringify({ status: "result_unknown" }) }],
    } }]} /></ThemeProvider>);
    expect(screen.queryByRole("note")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /展开过程$/ }));
    const row = screen.getByRole("button", { name: "other 点击按钮" });
    expect(row).toBeVisible();
    expect(row.querySelector(".toolcall__status-mark")).toBeNull();
    expect(screen.queryByText(/结果待确认|结果待核验|操作失败/)).toBeNull();
    expect(screen.queryByText(/1 项失败/)).toBeNull();
  });

  it("shows a later verified task consistently in the overview and individual historical records", () => {
    const parts: MessagePart[] = [
      { kind: "tool_call", stageTitle: "执行操作", toolCall: { toolCallId: "dispatch", kind: "other", toolName: "computer_click", title: "点击按钮", status: "completed",
        content: [{ type: "text", text: '{"status":"dispatched_unverified","receiptId":"action-1"}' }] } },
      { kind: "tool_call", stageTitle: "核验成果", toolCall: { toolCallId: "verified", kind: "other", toolName: "automation_complete", title: "完成核验", status: "completed",
        content: [{ type: "text", text: '{"task":{"phase":"completed","receipts":[{"id":"action-1"}]}}' }] } },
    ];
    render(<ThemeProvider><ExecutionProcess parts={parts} active={false} stopReason="end_turn" /></ThemeProvider>);
    expect(screen.getByText("本次处理已结束")).toBeVisible();
    expect(screen.queryByText("已完成 2 项操作")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /查看过程$/ }));
    expect(screen.getByRole("heading", { name: "核验成果" })).toBeVisible();
    expect(screen.getByRole("button", { name: "other 点击按钮" })).toBeVisible();
    expect(screen.getByRole("button", { name: "other 完成核验" })).toBeVisible();
    expect(screen.queryByText("结果待确认")).toBeNull();
  });

  it("正常回复只显示用时与过程入口，展开可核对未恢复操作", async () => {
    const user = userEvent.setup();
    const tool = action("首个天气来源", "failed", "web_fetch");
    const onOpenTool = vi.fn();
    render(<ThemeProvider><MessageItem streaming={false} onOpenTool={onOpenTool} message={{
      id: "weather-with-reply", role: "assistant", complete: true, stopReason: "end_turn", startedAt: 1_000, completedAt: 15_000,
      parts: [tool, action("备用天气来源", "completed", "web_fetch"),
        { kind: "text", phase: "final_answer", text: "北京天气晴。" }],
    }} /></ThemeProvider>);
    const entry = screen.getByRole("button", { name: "用时 14 秒 · 查看过程" });
    expect(entry).toHaveAttribute("aria-expanded", "false");
    expect(entry).toHaveTextContent(/^用时 14 秒$/);
    expect(entry).toHaveAttribute("title", "查看执行记录");
    expect(screen.getByText("北京天气晴。")).toBeVisible();
    expect(screen.queryByText("部分操作未完成")).toBeNull();
    expect(screen.queryByText("已完成 1 项操作 · 1 项失败")).toBeNull();
    entry.focus();
    await user.keyboard("{Enter}");
    expect(entry).toHaveAccessibleName("用时 14 秒 · 收起过程");
    expect(entry).toHaveTextContent(/^用时 14 秒$/);
    expect(entry).toHaveAttribute("title", "收起执行记录");
    expect(screen.getByRole("button", { name: /备用天气来源$/ })).toBeVisible();
    await user.click(screen.getByRole("button", { name: /首个天气来源$/ }));
    await user.click(screen.getByRole("button", { name: "在工作区查看详情" }));
    expect(onOpenTool).toHaveBeenCalledWith(expect.objectContaining({ toolCallId: "首个天气来源" }));
  });

  it("展开和键盘聚焦详情会委托会话暂停自动跟随", () => {
    const onReview = vi.fn();
    render(<ThemeProvider><ExecutionProcess active parts={[action("keyboard")]} onReview={onReview} /></ThemeProvider>);
    fireEvent.click(screen.getByRole("button", { name: /展开过程$/ }));
    expect(onReview).toHaveBeenCalled();
    onReview.mockClear();
    act(() => screen.getByRole("button", { name: "运行命令 keyboard" }).focus());
    expect(onReview).toHaveBeenCalledOnce();
    expect(screen.queryByRole("button", { name: "回到最新进展" })).toBeNull();
  });

  it.each(["keyboard focus", "text selection"])("preserves %s at the latest record when the answer starts", interaction => {
    const parts: MessagePart[] = [
      { kind: "text", phase: "commentary", text: "进度说明。" },
      { kind: "tool_call", toolCall: { toolCallId: "review-focus", kind: "read_file", title: "检查资料", status: "completed", content: [] } },
    ];
    const view = (hasFinalAnswer: boolean) => <ThemeProvider><ExecutionProcess
      active autoExpand hasFinalAnswer={hasFinalAnswer} parts={[...parts]} /></ThemeProvider>;
    const { rerender } = render(view(false));
    const body = screen.getByRole("region", { name: "执行过程详情" });
    const tool = screen.getByRole("button", { name: "read_file 检查资料" });
    const heading = body.querySelector(".execution-process__progress p")!;
    const selection = document.getSelection()!;
    if (interaction === "keyboard focus") {
      tool.focus();
    } else {
      const range = document.createRange();
      range.selectNode(heading.lastChild!);
      selection.addRange(range);
    }

    rerender(view(true));
    expect(body).toBeVisible();
    if (interaction === "keyboard focus") expect(tool).toHaveFocus();
    else expect(selection.toString()).toBe("进度说明。");
    selection.removeAllRanges();
  });

  it.each(["等待你补充信息", "等待你批准操作", "等待你确认计划"])("%s 前后持续保留过程，回合结束才收起", waitingReason => {
    const parts = [{ kind: "thought" as const, text: "检查输入。" }];
    const view = (reason?: string, active = true) => <ThemeProvider><ExecutionProcess
      active={active} autoExpand hasFinalAnswer parts={parts} waitingReason={reason} /></ThemeProvider>;
    const { rerender } = render(view());
    expect(screen.getByRole("region", { name: "执行过程详情" })).toBeVisible();
    rerender(view(waitingReason));
    expect(screen.getByRole("region", { name: "执行过程详情" })).toBeVisible();
    rerender(view());
    expect(screen.getByRole("region", { name: "执行过程详情" })).toBeVisible();
    rerender(view(undefined, false));
    expect(screen.queryByRole("region", { name: "执行过程详情" })).toBeNull();
  });

  it.each([
    [true, undefined, "展开过程"],
    [false, "end_turn", "查看过程"],
    [false, "cancelled", "查看过程"],
    [false, "error", "查看过程"],
  ] as const)("运行中与终态共用一个记录入口，键盘收起后保留焦点：%s / %s", async (active, stopReason, label) => {
    const user = userEvent.setup();
    render(<ThemeProvider><ExecutionProcess active={active} stopReason={stopReason}
      parts={[{ kind: "thought", text: "保留完整分析过程。" }]} /></ThemeProvider>);
    const entry = screen.getByRole("button", { name: new RegExp(` · ${label}$`) });
    expect(entry).not.toHaveTextContent(label);
    expect(screen.queryByRole("button", { name: "收起过程" })).toBeNull();
    await user.click(entry);
    const body = screen.getByRole("region", { name: "执行过程详情" });
    expect(entry).toHaveAccessibleName(/ · 收起过程$/);
    expect(entry).not.toHaveTextContent("收起过程");
    expect(screen.getAllByRole("button", { name: /收起过程$/ })).toHaveLength(1);
    expect(entry).toHaveAttribute("aria-controls", body.id);
    expect(entry).toHaveAttribute("aria-expanded", "true");
    entry.focus();
    await user.keyboard("{Enter}");
    expect(screen.queryByRole("region", { name: "执行过程详情" })).toBeNull();
    expect(entry).toHaveFocus();
    expect(entry).toHaveAccessibleName(new RegExp(` · ${label}$`));
  });

  it("手动展开后完成不打断阅读，收起选择在重新挂载后保留", () => {
    const parts = [{ kind: "thought" as const, text: "检查并保留过程。" }];
    const view = (active: boolean) => <ThemeProvider><ExecutionProcess active={active} parts={parts}
      sessionId="footer-collapse-session" messageId="footer-collapse-message" /></ThemeProvider>;
    const { rerender, unmount } = render(view(true));
    fireEvent.click(screen.getByRole("button", { name: / · 展开过程$/ }));
    rerender(view(false));
    expect(screen.getByRole("region", { name: "执行过程详情" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: / · 收起过程$/ }));
    unmount();
    render(view(false));
    expect(screen.getByRole("button", { name: / · 查看过程$/ })).toHaveAttribute("aria-expanded", "false");
  });

  it("search reveals a record temporarily, while explicit collapse and reopen remain usable", () => {
    const parts = [{ kind: "text" as const, text: "已经确认票价和开放时间。" }];
    const view = (findQuery?: string) => <ThemeProvider><ExecutionProcess parts={parts} active={false} findQuery={findQuery} /></ThemeProvider>;
    const { rerender } = render(view());
    const entry = screen.getByRole("button", { name: / · (展开|查看|收起)过程$/ });
    rerender(view("票价"));
    expect(entry).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(entry);
    expect(entry).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(entry);
    expect(entry).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(entry);
    rerender(view("开放时间"));
    expect(entry).toHaveAttribute("aria-expanded", "true");
    rerender(view());
    expect(entry).toHaveAttribute("aria-expanded", "false");
  });

  it("停止后没有回执的操作显示待确认，详情也不会继续声称运行中", () => {
    const tool = { toolCallId: "pending-result", kind: "read", title: "读取资料", status: "in_progress" as const, content: [] };
    const { container } = render(<ThemeProvider>
      <ExecutionProcess active={false} autoExpand parts={[{ kind: "tool_call", toolCall: tool }]} stopReason="cancelled" />
      <ToolCallDetailBody tc={tool} executionEnded />
    </ThemeProvider>);
    fireEvent.click(screen.getByRole("button", { name: / · (展开|查看|收起)过程$/ }));
    expect(screen.getByRole("button", { name: "read 读取资料" })).toBeVisible();
    expect(container.querySelector(".toolcall--run, .toolcall__status-mark--in_progress")).toBeNull();
    expect(screen.queryByText("1 项操作结果待确认")).toBeNull();
    expect(container.querySelector(".tool-detail__status")).toHaveTextContent("结果待确认");
    expect(tool.status).toBe("in_progress");
  });

  it.each([
    ["empty", "本轮没有生成回复", "attention"],
    ["quota", "模型额度已用尽", "failed"],
  ])("%s result retains its state and has one recovery explanation", (kind, title, state) => {
    const { container } = render(<ThemeProvider><MessageItem streaming={false} message={{
      id: kind, role: "assistant", complete: true, stopReason: kind === "empty" ? "end_turn" : "error",
      parts: [{ kind: "thought", text: "分析片段" }], agentResult: kind === "quota" ? "quota exhausted" : undefined,
    }} /></ThemeProvider>);
    expect(container.querySelector(".execution-process__title")).toHaveTextContent("处理过程");
    expect(container.querySelector(`.execution-process--${state}`)).not.toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent(title);
    expect(screen.getAllByText(title)).toHaveLength(1);
    expect(screen.queryByText("本次处理已结束")).toBeNull();
  });
});
