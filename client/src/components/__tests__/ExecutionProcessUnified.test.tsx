import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ExecutionProcess } from "../ExecutionProcess";
import { MessageItem } from "../MessageItem";
import { ThemeProvider } from "../ThemeProvider";
import type { AutomationStatus } from "@/lib/automation-client";
import type { MessagePart } from "@/stores/session-store";

const thought: MessagePart = { kind: "thought", text: "核对原始资料，保留结论依据。", streamId: "one" };
const tool: MessagePart = { kind: "tool_call", streamId: "one", toolCall: {
  toolCallId: "read", kind: "read_file", title: "Read /project/资料.md", status: "in_progress", content: [],
} };
const nativeTool = (mode: "browser_use" | "computer_use"): MessagePart => ({ kind: "tool_call", streamId: "one", toolCall: {
  toolCallId: "native", kind: "other", toolName: mode === "browser_use" ? "browser_snapshot" : "computer_screenshot",
  title: "读取应用界面", status: "in_progress", content: [],
} });
const status = (mode: "browser_use" | "computer_use"): AutomationStatus => ({
  sessionId: "task", mode, paused: false, allowPrivateNetwork: false,
  browser: { available: true }, computer: { available: true, platform: "macOS", screenCapture: true, inputControl: true },
  browserRunning: false, browserHasData: false,
  task: { phase: "running", reason: null, scope: "核对资料", authorized: true, generation: 1 },
});

describe("unified compact process presentation", () => {
  it("preserves visible reasoning and text selection when tools arrive after the reader opened it", () => {
    const view = (parts: MessagePart[]) => <ThemeProvider><ExecutionProcess active parts={parts} /></ThemeProvider>;
    const { rerender } = render(view([thought]));
    fireEvent.click(screen.getByRole("button", { name: /展开过程$/ }));
    const text = screen.getByText(thought.text);
    const selection = document.getSelection()!;
    const range = document.createRange(); range.selectNodeContents(text); selection.addRange(range);
    rerender(view([thought, tool]));
    expect(screen.getByText(thought.text)).toBe(text);
    expect(selection.toString()).toBe(thought.text);
    expect(screen.getByText("分析详情").closest("details")).toHaveAttribute("open");
    expect(screen.getByRole("button", { name: "读取文件 /project/资料.md" })).toBeVisible();
    selection.removeAllRanges();
  });

  it("keeps long streaming analysis as selectable text until it settles and the selection is cleared", async () => {
    const text = `**输入校验**\n\n${"核对原始资料。".repeat(420)}`;
    const view = (parts: MessagePart[]) => <ThemeProvider><ExecutionProcess active parts={parts} /></ThemeProvider>;
    const { container, rerender } = render(view([{ ...thought, text }]));
    fireEvent.click(screen.getByRole("button", { name: /展开过程$/ }));

    const body = container.querySelector(".execution-process__reasoning-body")!;
    expect(body.textContent).toBe(text);
    expect(body.querySelector("strong")).toBeNull();

    const extended = `${text}\n\n- 核对完毕`;
    rerender(view([{ ...thought, text: extended }]));
    await waitFor(() => expect(body.textContent).toBe(extended));
    const selection = document.getSelection()!;
    const range = document.createRange();
    range.selectNodeContents(body.firstChild!);
    selection.addRange(range);

    rerender(view([{ ...thought, text: extended }, tool]));
    expect(body.querySelector("strong")).toBeNull();
    expect(selection.toString()).toBe(extended);

    selection.removeAllRanges();
    fireEvent(document, new Event("selectionchange"));
    expect(body.querySelector("strong")).toHaveTextContent("输入校验");
    expect(body.querySelector("li")).toHaveTextContent("核对完毕");
  });

  it("uses one heading per real stage, including a single stage", () => {
    const view = (parts: MessagePart[]) => <ThemeProvider><ExecutionProcess active parts={parts} /></ThemeProvider>;
    const { container, rerender } = render(view([{ ...thought, stageTitle: "核对资料" }, { ...tool, stageTitle: "核对资料" }]));
    fireEvent.click(screen.getByRole("button", { name: /展开过程$/ }));
    expect(screen.getAllByText("核对资料")).toHaveLength(1);
    expect(screen.getByRole("heading", { name: "核对资料" })).toBeVisible();
    rerender(view([{ ...thought, stageTitle: "核对资料" }, { ...tool, stageTitle: "核验结果" }]));
    expect(container.querySelectorAll(".execution-process__stage h4")).toHaveLength(2);
  });

  it("keeps the unique plan name when completion or native context replaces the overview title", () => {
    const parts: MessagePart[] = [{ ...thought, stageTitle: "核对资料" }];
    const view = (active: boolean, automationStatus?: AutomationStatus) => <ThemeProvider><ExecutionProcess
      active={active} parts={parts} automationStatus={automationStatus} /></ThemeProvider>;
    const { container, rerender } = render(view(true));
    fireEvent.click(screen.getByRole("button", { name: /展开过程$/ }));
    expect(screen.getAllByText("核对资料")).toHaveLength(1);
    rerender(view(false));
    expect(screen.getByRole("heading", { name: "核对资料" })).toBeVisible();
    expect(container.querySelector(".execution-process__title")).toBeNull();
    expect(screen.getByRole("button", { name: "收起过程" })).toHaveTextContent("执行记录");
    rerender(view(true, status("computer_use")));
    fireEvent.click(screen.getByRole("button", { name: /展开过程$/ }));
    expect(screen.getByRole("heading", { name: "核对资料" })).toBeVisible();
    expect(container.querySelector(".execution-process__title")).toHaveTextContent("正在处理应用中的任务");
  });

  it("full records distinguish same-name files while compact progress stays concise", () => {
    const parts: MessagePart[] = ["frontend", "backend"].map(directory => ({ kind: "tool_call", toolCall: {
      toolCallId: directory, kind: "read_file", title: `Read /project/${directory}/config.ts`, status: "completed", content: [],
      rawInput: { path: `/project/${directory}/config.ts` },
    } }));
    render(<ThemeProvider><ExecutionProcess active={false} parts={parts} cwd="/project" /></ThemeProvider>);
    fireEvent.click(screen.getByRole("button", { name: /查看过程$/ }));
    for (const directory of ["frontend", "backend"]) {
      const row = screen.getByRole("button", { name: `读取文件 ${directory}/config.ts` });
      expect(row).toBeVisible();
      expect(row).toHaveAttribute("title", expect.stringContaining(`${directory}/config.ts`));
    }
  });

  it.each(["browser_use", "computer_use"] as const)("keeps %s running between model turns and preserves explicit waiting", mode => {
    const automation = status(mode);
    const view = (waitingReason?: string) => <ThemeProvider><MessageItem
      message={{ id: "native-between-turns", role: "assistant", complete: true, stopReason: "end_turn", parts: [nativeTool(mode)] }}
      streaming={false} automationStatus={automation} waitingReason={waitingReason} /></ThemeProvider>;
    const { container, rerender } = render(view());
    expect(container.querySelector(".execution-process--running")).not.toBeNull();
    expect(screen.queryByText("本轮没有生成回复")).toBeNull();
    expect(container.querySelector(".waiting-indicator")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: /展开过程$/ }));
    expect(screen.getByRole("button", { name: `${mode === "browser_use" ? "网页操作 读取网页" : "other 读取应用界面"}` })).toBeVisible();
    rerender(view("等待你批准操作"));
    expect(screen.queryByText("等待你批准操作")).toBeNull();
    expect(container.querySelector(".execution-process--waiting")).not.toBeNull();
    expect(screen.queryByText("正在处理应用中的任务")).toBeNull();
  });

  it.each(["browser_use", "computer_use"] as const)("shows pending verification consistently for %s without claiming completion", mode => {
    const automation = status(mode);
    automation.task = { ...automation.task!, phase: "result_unknown" };
    const { container } = render(<ThemeProvider><ExecutionProcess parts={[nativeTool(mode)]} active={false} automationStatus={automation} /></ThemeProvider>);
    expect(container.querySelector(".execution-process--attention")).not.toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("请先核对操作结果");
    expect(container.querySelector(".waiting-indicator")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /查看过程$/ }));
    expect(screen.getByRole("button", { name: `${mode === "browser_use" ? "网页操作 读取网页" : "other 读取应用界面"}` })).toBeVisible();
    expect(container.querySelector(".toolcall--ok, .toolcall--run")).toBeNull();
  });

  it("uses a single running indicator and shows the task detail inside the record", () => {
    const task: MessagePart = { kind: "tool_call", toolCall: { toolCallId: "child", kind: "spawn_subagent",
      title: "派发子代理 (general-purpose)", status: "in_progress", content: [], rawInput: { description: "核对来源" } } };
    const { container } = render(<ThemeProvider><ExecutionProcess active parts={[task]} /></ThemeProvider>);
    expect(container.querySelector(".waiting-indicator")).toBeVisible();
    expect(screen.queryByText("核对来源")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /展开过程$/ }));
    expect(container.querySelector(".toolcall__activity-icon svg")).not.toBeNull();
    expect(screen.getByText("核对来源")).toBeVisible();
    expect(screen.queryByText(/general-purpose/)).toBeNull();
    expect(container.querySelector(".toolcall__kind")).toBeNull();
  });

  it.each(["paused", "stopped", "failed"] as const)("native %s retires only native spinners while other work continues", phase => {
    const automation = status("computer_use");
    automation.task = { ...automation.task!, phase, authorized: false };
    const { container, rerender } = render(<ThemeProvider><ExecutionProcess parts={[nativeTool("computer_use"), tool]} active automationStatus={automation} /></ThemeProvider>);
    expect(container.querySelector(".execution-process--running")).not.toBeNull();
    expect(screen.queryByText(/本轮其他处理仍在继续/)).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("正在读取 资料.md");
    fireEvent.click(screen.getByRole("button", { name: /展开过程$/ }));
    expect(screen.queryByText(/本轮其他处理仍在继续/)).toBeNull();
    expect(screen.getByRole("button", { name: "other 读取应用界面" })).toBeVisible();
    expect(screen.getByRole("button", { name: "读取文件 /project/资料.md" })).toBeVisible();
    expect(screen.queryByText(/项操作结果待确认/)).toBeNull();
    rerender(<ThemeProvider><ExecutionProcess parts={[nativeTool("computer_use"), tool]} active={false} automationStatus={automation} /></ThemeProvider>);
    expect(container.querySelector(`.execution-process--${phase === "failed" ? "failed" : "stopped"}`)).not.toBeNull();
    expect(container.querySelector(".toolcall--run")).toBeNull();
    expect(screen.queryByText(/本轮其他处理仍在继续/)).toBeNull();
  });

  it.each([undefined, "final_answer"] as const)("native interruption does not hide the trailing %s answer or its generation feedback", phase => {
    const automation = status("computer_use");
    automation.task = { ...automation.task!, phase: "paused", authorized: false };
    const { container } = render(<ThemeProvider><MessageItem streaming automationStatus={automation} message={{
      id: "continuing-answer", role: "assistant", complete: false, parts: [nativeTool("computer_use"),
        { kind: "text", text: "应用操作已暂停，以下是已整理的资料。", streamId: "reply", phase }],
    }} /></ThemeProvider>);
    expect(screen.getByText("应用操作已暂停，以下是已整理的资料。")).toBeVisible();
    expect(screen.getByText("正在生成回复")).toBeVisible();
    expect(container.querySelector(".execution-process--running")).not.toBeNull();
    expect(container.querySelector(".execution-process__title")).toHaveTextContent("正在生成回复");
    expect(container.querySelector(".waiting-indicator")).toBeVisible();
  });

  it("keeps native user waiting distinct from an idle operation timeout", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    try {
      const automation = status("browser_use");
      automation.task = { ...automation.task!, phase: "waiting_user" };
      const { container, unmount } = render(<ThemeProvider><ExecutionProcess parts={[tool]} active
        automationStatus={automation} startedAt={1_000} lastActivityAt={1_000} /></ThemeProvider>);
      act(() => vi.advanceTimersByTime(45_000));
      expect(screen.getByRole("status")).toHaveTextContent("等待你确认操作");
      expect(container.querySelector(".execution-process__waiting-note")).toBeNull();
      unmount();
    } finally { vi.useRealTimers(); }
  });
});
