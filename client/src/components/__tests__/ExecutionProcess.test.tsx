import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { MessageItem } from "../MessageItem";
import { ExecutionProcess } from "../ExecutionProcess";
import { ThemeProvider } from "../ThemeProvider";
import type { ChatMessage, ToolCallView } from "@/stores/session-store";
import { useKnowledgeStore, type KnowledgeRetrievalStatus } from "@/stores/knowledge-store";

describe("assistant execution process", () => {
  it("只合并连续完成的本地计算，展开可检查每次记录", () => {
    const calls: ChatMessage["parts"] = ["a", "b", "c"].map(id => ({
      kind: "tool_call", streamId: "1",
      toolCall: { toolCallId: id, kind: "other", toolName: "echoagent-office__office_calculate",
        title: id, status: id === "c" ? "in_progress" : "completed", content: [] },
    }));
    render(<ThemeProvider><ExecutionProcess active autoExpand parts={calls} /></ThemeProvider>);
    const group = screen.getByText("已完成 2 次本地计算").closest("details")!;
    expect(group.open).toBe(false);
    fireEvent.click(group.querySelector("summary")!);
    expect(group.open).toBe(true);
    expect(group.querySelectorAll(".execution-process__tool")).toHaveLength(2);
  });
  const tool = (id: string, status: ToolCallView["status"] = "completed", streamId = "1"): ChatMessage["parts"][number] => ({
    kind: "tool_call", streamId, toolCall: { toolCallId: id, kind: "read", title: id, status, content: [] },
  });

  it("区分索引准备中与关键词未命中，并保留继续提问的提示", () => {
    const view = (personal: KnowledgeRetrievalStatus) => (
      <ThemeProvider><ExecutionProcess active autoExpand parts={[]} knowledgeTrace={{ selectedSources: ["personal"], personal }} /></ThemeProvider>
    );
    const { rerender } = render(view({ state: "blocked", message: "索引完成后可重新提问" }));
    expect(screen.getByText("个人知识未使用：索引完成后可重新提问")).toBeVisible();
    expect(screen.queryByText(/未找到相关内容/)).toBeNull();
    rerender(view({ state: "no-match", sourceCount: 1, keywordOnly: true, notice: "语义索引正在后台生成" }));
    expect(screen.getByText(/已按关键词搜索 1 个个人知识源/)).toBeVisible();
    expect(screen.getByText("语义索引正在后台生成")).toBeVisible();
  });

  it("默认只有当前状态，展开后保留按事件顺序排列的全文", () => {
    const initial: ChatMessage = { id: "stage-matched-progress", role: "assistant", complete: false, parts: [
      { kind: "text", text: "已经拿到官方票价。", streamId: "1" }, tool("tickets"),
      { kind: "text", text: "继续核对索道信息。\n\n票价已核实，正在读取官方开放时间。", streamId: "2" }, tool("hours", "in_progress", "2"),
    ] };
    const view = (message: ChatMessage, waitingReason?: string) => <ThemeProvider><MessageItem message={message} streaming waitingReason={waitingReason} /></ThemeProvider>;
    const { container, rerender } = render(view(initial));
    const entry = screen.getByRole("button", { name: /正在读取项目文件.*展开过程/ });
    expect(entry).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("已经拿到官方票价。")).toBeNull();
    expect(screen.queryByRole("list", { name: "执行进展" })).toBeNull();
    fireEvent.click(entry);
    expect(container.querySelectorAll(".execution-process__stage")).toHaveLength(2);
    expect(container.querySelectorAll(".toolcall")).toHaveLength(2);
    expect(container.querySelector(".execution-process__body")).toHaveTextContent("已经拿到官方票价。");
    expect(container.querySelector(".execution-process__body")).toHaveTextContent("继续核对索道信息。");
    rerender(view(initial, "等待你批准操作"));
    expect(screen.queryByText("等待你批准操作")).toBeNull();
    expect(screen.getByRole("region", { name: "执行过程详情" })).toHaveTextContent("已经拿到官方票价。");
    rerender(view({ ...initial, parts: [...initial.parts, { kind: "thought", text: "下一阶段分析", streamId: "3" }] }));
    expect(screen.queryByLabelText("当前阶段进展")).toBeNull();
    expect(screen.queryByText("下一阶段分析")).toBeNull();
  });

  it("把等待、公开进展、已完成检索和用时区分开，保留原有记录", () => {
    const thought = { kind: "thought", text: "内部分析记录。" } as const;
    const commentary = { kind: "text", phase: "commentary", text: "我查一下北京今天的天气。" } as const;
    const search: ChatMessage["parts"][number] = { kind: "tool_call", toolCall: {
      toolCallId: "weather-search", kind: "search", toolName: "web_search", title: "查天气", status: "in_progress", content: [],
    } };
    const startedAt = Date.now();
    const view = (parts: ChatMessage["parts"], hasFinalAnswer = false, complete = false, generatingAnswer = false) => <ThemeProvider><ExecutionProcess
      active={!complete} parts={parts} hasFinalAnswer={hasFinalAnswer} generatingAnswer={generatingAnswer} startedAt={startedAt}
      completedAt={complete ? startedAt + 14_000 : undefined} /></ThemeProvider>;
    const { container, rerender } = render(view([thought]));
    const entry = screen.getByRole("button", { name: "正在思考 · 本轮已用时 0 秒 · 展开过程" });
    expect(entry).toHaveTextContent("正在思考");
    expect(entry.querySelector(".waiting-indicator")).toHaveAttribute("aria-hidden", "true");
    expect(screen.queryByText(thought.text)).toBeNull();

    rerender(view([thought, commentary, search]));
    expect(screen.queryByText(commentary.text)).toBeNull();
    expect(entry).toHaveTextContent("正在检索资料");
    expect(entry.querySelector(".waiting-indicator")).not.toBeNull();

    const completedSearch = { ...search, toolCall: { ...search.toolCall, status: "completed" as const } };
    rerender(view([thought, commentary, completedSearch], true));
    expect(entry).toHaveTextContent("正在整理结果");
    expect(screen.queryByText(commentary.text)).toBeNull();
    rerender(view([thought, commentary, completedSearch], true, false, true));
    expect(entry).toHaveTextContent("正在生成回复");

    rerender(view([thought, commentary, completedSearch], true, true));
    expect(entry).toHaveAccessibleName("本轮用时 14 秒 · 查看过程");
    expect(entry).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(entry);
    expect(screen.getByRole("region", { name: "执行过程详情" })).toHaveTextContent(commentary.text);
    expect(container.querySelectorAll(".toolcall")).toHaveLength(1);
  });

  it("只展开一次记录即可查看全部操作并打开详情，新增操作不移除键盘焦点", () => {
    const onOpenTool = vi.fn();
    const view = (parts: ChatMessage["parts"]) => <ThemeProvider><ExecutionProcess active parts={parts} onOpenTool={onOpenTool} /></ThemeProvider>;
    const { container, rerender } = render(view([tool("focused", "in_progress"), tool("second")]));
    expect(screen.queryByRole("region", { name: "执行过程详情" })).toBeNull();
    expect(screen.queryByRole("list", { name: "执行进展" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /(展开|查看|收起)过程$/ }));
    expect(container.querySelector(".execution-process__footer")).toBeNull();
    const target = screen.getByRole("button", { name: "读取文件 focused" });
    act(() => target.focus());
    rerender(view([tool("focused"), tool("second"), tool("third", "in_progress")]));
    expect(target).toHaveFocus();
    expect(container.querySelectorAll(".toolcall")).toHaveLength(3);
    expect(container.querySelector(".execution-process__operations-toggle")).toBeNull();
    expect(screen.queryByRole("button", { name: "回到最新进展" })).toBeNull();
    fireEvent.click(target);
    expect(target).toHaveAttribute("aria-expanded", "true");
    expect(onOpenTool).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "在工作区查看详情" }));
    expect(onOpenTool).toHaveBeenCalledWith(expect.objectContaining({ toolCallId: "focused", status: "completed" }));
  });

  it("跨生成的真实计划保持原始事件顺序，分析详情独立折叠", () => {
    const parts: ChatMessage["parts"] = [
      { kind: "thought", text: "检查原配置", streamId: "1", stageTitle: "核验结果并修复" },
      { ...tool("first", "failed"), stageTitle: "核验结果并修复" },
      { kind: "text", phase: "commentary", text: "改用备用配置。", streamId: "2", stageTitle: "核验结果并修复" },
      { kind: "thought", text: "检查备用配置", streamId: "2", stageTitle: "核验结果并修复" },
      { ...tool("retry", "in_progress", "2"), stageTitle: "核验结果并修复" },
    ];
    const { container } = render(<ThemeProvider><ExecutionProcess parts={parts} active autoExpand /></ThemeProvider>);
    const stage = container.querySelector(".execution-process__stage")!;
    const order = Array.from(stage.children).filter(element => element.matches(".execution-process__reasoning, .execution-process__progress, .execution-process__tool"))
      .map(element => element.querySelector("[data-tool-call-id]")?.getAttribute("data-tool-call-id") ?? (element.matches("details") ? "thought" : element.textContent));
    expect(order).toEqual(["thought", "改用备用配置。", "thought", "retry"]);
    expect(screen.getByRole("heading", { name: "核验结果并修复" })).toBeVisible();
    expect(screen.queryByText("检查原配置")).toBeNull();
    fireEvent.click(screen.getAllByText("分析详情")[0]);
    expect(screen.getByText("检查原配置")).toBeVisible();
  });

  it("纯分析默认折叠，展开过程一次即展示全文", () => {
    const text = "分析内容。".repeat(200) + "原文末尾";
    render(<ThemeProvider><ExecutionProcess active parts={[{ kind: "thought", text }]} /></ThemeProvider>);
    expect(screen.queryByText(/原文末尾/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /展开过程$/ }));
    expect(screen.getByText(text)).toBeVisible();
    expect(screen.queryByRole("button", { name: "展开全文" })).toBeNull();
    expect(screen.queryByText("分析详情")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /收起过程$/ }));
    expect(screen.queryByText(/原文末尾/)).toBeNull();
  });

  it("无真实计划时不伪造任务步骤，真实工具身份仍用于准确展示", () => {
    const { container } = render(<ThemeProvider><ExecutionProcess active autoExpand parts={[
      { kind: "thought", text: "先分析", streamId: "1" },
      { kind: "tool_call", streamId: "2", toolCall: { toolCallId: "weather", kind: "other", title: "echoagent-live-info__weather_forecast", status: "in_progress", content: [], rawInput: { variant: "UseTool", tool_name: "echoagent-live-info__weather_forecast", tool_input: { location: "南京" } } } },
    ]} /></ThemeProvider>);
    expect(screen.queryByRole("heading")).toBeNull();
    expect(container.querySelector(".toolcall__activity-icon svg")).not.toBeNull();
    expect(screen.queryByText("🌤️ 天气查询")).toBeNull();
    expect(screen.getByRole("button", { name: "查询天气 南京" })).toBeVisible();
  });

  it.each(["等待你补充信息", "等待你确认计划", "等待你批准操作"])("%s 由操作入口提示，仍保留已有阶段成果", waitingReason => {
    const message: ChatMessage = { id: waitingReason, role: "assistant", complete: false, parts: [
      { kind: "text", phase: "commentary", text: "正在核对条件。", stageTitle: "确认出行安排" },
      { kind: "text", phase: "partial_answer", text: "已确认的交通方案。" },
    ] };
    const { container } = render(<ThemeProvider><MessageItem message={message} streaming waitingForModel={false} waitingReason={waitingReason} /></ThemeProvider>);
    expect(screen.queryByText(waitingReason)).toBeNull();
    expect(container.querySelector(".execution-process--waiting")).toBeInTheDocument();
    expect(container.querySelector(".execution-process--running, .msg__writing")).toBeNull();
    expect(screen.getByText("已确认的交通方案。")).toBeVisible();
  });

  it("长时间无事件给出真实等待提示，新事件及用户确认后重新计时", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    try {
      const props = { active: true, startedAt: 1_000, lastActivityAt: 1_000, parts: [tool("slow", "in_progress")] };
      const view = (extra = {}) => <ThemeProvider><ExecutionProcess {...props} {...extra} /></ThemeProvider>;
      const { rerender, unmount } = render(view());
      act(() => vi.advanceTimersByTime(30_000));
      expect(screen.getByRole("status")).toHaveTextContent("正在等待操作返回");
      rerender(view({ lastActivityAt: Date.now() }));
      expect(screen.queryByRole("note")).toBeNull();
      act(() => vi.advanceTimersByTime(40_000));
      rerender(view({ waitingReason: "等待你批准操作" }));
      expect(screen.queryByRole("note")).toBeNull();
      rerender(view());
      expect(screen.queryByRole("note")).toBeNull();
      act(() => vi.advanceTimersByTime(30_000));
      expect(screen.getByRole("status")).toHaveTextContent("正在等待操作返回");
      rerender(view({ active: false, stopReason: "cancelled" }));
      expect(screen.queryByText(/未收到新进展/)).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: /查看过程$/ }));
      expect(screen.getByRole("button", { name: "读取文件 slow" })).toBeVisible();
      expect(screen.queryByText(/项操作结果待确认/)).toBeNull();
      unmount();
    } finally { vi.useRealTimers(); }
  });

  it("纯正文生成只保留一个生成状态，终态不遗留进展说明", () => {
    const parts: ChatMessage["parts"] = [{ kind: "text", phase: "commentary", text: "核对资料。" }, tool("read")];
    const message: ChatMessage = { id: "answer-transition", role: "assistant", complete: false, parts };
    const view = (item: ChatMessage) => <ThemeProvider><MessageItem message={item} streaming={!item.complete} /></ThemeProvider>;
    const { container, rerender } = render(view(message));
    rerender(view({ ...message, parts: [...parts, { kind: "text", phase: "final_answer", text: "最终回复。" }] }));
    expect(screen.getAllByRole("status")).toHaveLength(1);
    expect(screen.getByRole("status")).toHaveTextContent("正在生成回复");
    expect(container.querySelector(".msg__writing")).toBeNull();
    expect(screen.queryByText("核对资料。")).toBeNull();
    rerender(view({ ...message, complete: true, stopReason: "end_turn" }));
    expect(screen.getByRole("button", { name: "查看过程" })).toHaveTextContent("执行记录");
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByLabelText("当前阶段进展")).toBeNull();
  });

  it("仅正文流式输出时使用可读状态，完成或等待决定时移除", () => {
    const live: ChatMessage = { id: "text-writing", role: "assistant", complete: false, parts: [{ kind: "text", text: "这是回复的开头。" }] };
    const { container, rerender } = render(<ThemeProvider><MessageItem message={live} streaming /></ThemeProvider>);
    expect(screen.getByRole("status", { name: "" })).toHaveTextContent("正在生成回复");
    expect(container.querySelector(".msg__caret")).toBeNull();
    rerender(<ThemeProvider><MessageItem message={live} streaming waitingForModel={false} /></ThemeProvider>);
    expect(container.querySelector(".msg__writing")).toBeNull();
    rerender(<ThemeProvider><MessageItem message={{ ...live, complete: true }} streaming={false} /></ThemeProvider>);
    expect(container.querySelector(".msg__writing")).toBeNull();
  });

  it("上一段说明之后的流式推理标签仍显示思考进展，不误判为正式答复", () => {
    render(<ThemeProvider><MessageItem streaming message={{
      id: "tagged-live-preview", role: "assistant", complete: false,
      parts: [{ kind: "text", text: "我先整理资料。" }, { kind: "text", text: "<think>正在核对引用来源。" }],
    }} /></ThemeProvider>);
    expect(screen.getByLabelText("任务进展")).toBeVisible();
    expect(screen.queryByText("正在核对引用来源。")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /(展开|查看|收起)过程$/ }));
    expect(screen.getByText("正在核对引用来源。")).toBeVisible();
    expect(screen.queryByText("正在生成回复")).toBeNull();
  });

  it("展开后可查看同一份资料的最新读取覆盖", () => {
    render(<ThemeProvider><ExecutionProcess autoExpand active={false} parts={[{ kind: "tool_call", toolCall: {
      toolCallId: "document", kind: "read_file", title: "Read 比赛.xlsx", status: "completed", content: [],
      documentProgress: { source: "比赛.xlsx", revision: "a".repeat(64), readRecords: 12, totalRecords: 100, checkpointCount: 2, complete: false },
    } }]} /></ThemeProvider>);
    const header = screen.getByRole("button", { name: /(展开|查看|收起)过程$/ });
    expect(header).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(header);
    expect(screen.getByRole("button", { name: /比赛.xlsx · 已读取 12 \/ 100 段内容/ })).toBeVisible();
  });
  const renderMessage = (onOpenTool?: (tool: ToolCallView) => void) => render(
    <ThemeProvider>
      <MessageItem autoExpandProcess
        message={message}
        streaming={false}
        onOpenTool={onOpenTool}
      />
    </ThemeProvider>,
  );

  const message: ChatMessage = {
    id: "assistant-1",
    role: "assistant",
    complete: true,
    startedAt: 1_000,
    completedAt: 9_000,
    parts: [
      { kind: "text", text: "我先检查代码。" },
      { kind: "thought", text: "需要从客户端交互状态入手。" },
      {
        kind: "tool_call",
        toolCall: {
          toolCallId: "tool-1",
          title: "Edit src/App.tsx",
          kind: "edit_file",
          status: "completed",
          content: [],
        },
      },
      { kind: "text", text: "最终修复结果" },
    ],
  };

  it("完成后默认收起过程并始终展示最终答复", () => {
    renderMessage();

    expect(screen.queryByText("我先检查代码。")).toBeNull();
    expect(screen.getByText("最终修复结果")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /(展开|查看|收起)过程$/ })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(screen.queryByText("需要从客户端交互状态入手。")).toBeNull();
  });

  it("没有最终答复的历史工具过程也默认收起", () => {
    render(
      <ThemeProvider>
        <MessageItem autoExpandProcess
          message={{
            id: "tool-only-history",
            role: "assistant",
            complete: true,
            parts: [message.parts[2]],
          }}
          streaming={false}
        />
      </ThemeProvider>,
    );

    expect(screen.getByRole("button", { name: /(展开|查看|收起)过程$/ }))
      .toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("button", { name: /编辑文件/ })).toBeNull();
  });

  it("只有工具调用的轮次在执行时展开，结束后自动收起", async () => {
    const liveMessage: ChatMessage = {
      id: "tool-only-live",
      role: "assistant",
      complete: false,
      parts: [message.parts[2]],
    };
    const { rerender } = render(
      <ThemeProvider><MessageItem autoExpandProcess message={liveMessage} streaming /></ThemeProvider>,
    );
    expect(screen.getByRole("button", { name: /正在整理内容/ }))
      .toHaveAttribute("aria-expanded", "true");

    rerender(
      <ThemeProvider><MessageItem autoExpandProcess message={{ ...liveMessage, complete: true }} streaming={false} /></ThemeProvider>,
    );
    await waitFor(() => expect(screen.getByRole("button", { name: /(展开|查看|收起)过程$/ }))
      .toHaveAttribute("aria-expanded", "false"));
  });

  it("切换任务后保留每条执行过程的手动折叠状态", () => {
    const liveMessage: ChatMessage = {
      id: "manual-process-a",
      role: "assistant",
      complete: false,
      parts: [message.parts[2]],
    };
    const otherMessage: ChatMessage = { ...liveMessage, id: "manual-process-b" };
    const view = (sessionId: string, item: ChatMessage) => (
      <ThemeProvider>
        <MessageItem autoExpandProcess key={`${sessionId}:${item.id}`} sessionId={sessionId} message={item} streaming />
      </ThemeProvider>
    );
    const { rerender } = render(view("task-a", liveMessage));
    const first = screen.getByRole("button", { name: /正在整理内容/ });
    expect(first).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(first);
    expect(first).toHaveAttribute("aria-expanded", "false");

    rerender(view("task-b", otherMessage));
    expect(screen.getByRole("button", { name: /正在整理内容/ }))
      .toHaveAttribute("aria-expanded", "true");
    rerender(view("task-a", liveMessage));
    expect(screen.getByRole("button", { name: /正在整理内容/ }))
      .toHaveAttribute("aria-expanded", "false");

    fireEvent.click(screen.getByRole("button", { name: /正在整理内容/ }));
    rerender(view("task-b", otherMessage));
    rerender(view("task-a", liveMessage));
    expect(screen.getByRole("button", { name: /正在整理内容/ }))
      .toHaveAttribute("aria-expanded", "true");
  });

  it("历史轮次被手动展开后，切换任务回来仍保持展开", () => {
    const historical: ChatMessage = {
      id: "manual-history-a",
      role: "assistant",
      complete: true,
      parts: [message.parts[2]],
    };
    const other: ChatMessage = { ...historical, id: "manual-history-b" };
    const view = (sessionId: string, item: ChatMessage) => (
      <ThemeProvider>
        <MessageItem autoExpandProcess key={`${sessionId}:${item.id}`} sessionId={sessionId} message={item} streaming={false} />
      </ThemeProvider>
    );
    const { rerender } = render(view("history-a", historical));
    const process = screen.getByRole("button", { name: /(展开|查看|收起)过程$/ });
    expect(process).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(process);
    rerender(view("history-b", other));
    expect(screen.getByRole("button", { name: /(展开|查看|收起)过程$/ }))
      .toHaveAttribute("aria-expanded", "false");
    rerender(view("history-a", historical));
    expect(screen.getByRole("button", { name: /(展开|查看|收起)过程$/ }))
      .toHaveAttribute("aria-expanded", "true");
  });

  it("将模型混在同一文本块的思考折叠，只直接显示答案", () => {
    render(
      <ThemeProvider>
        <MessageItem autoExpandProcess
          message={{
            id: "assistant-tagged-thinking",
            role: "assistant",
            complete: true,
            parts: [{
              kind: "text",
              text: "<analysis>The user asks about a timeout.</analysis>\n\n超时通常表示某一层的等待预算用完了。",
              streamId: "generation-1",
            }],
          }}
          streaming={false}
        />
      </ThemeProvider>,
    );

    expect(screen.getByText("超时通常表示某一层的等待预算用完了。")).toBeInTheDocument();
    expect(screen.queryByText("The user asks about a timeout.")).toBeNull();
    const process = screen.getByRole("button", { name: /(展开|查看|收起)过程$/ });
    expect(process).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(process);
    expect(screen.getByText("The user asks about a timeout.")).toBeInTheDocument();
    expect(screen.queryByText(/<analysis>/)).toBeNull();
  });

  it("展开动作后原地查看结果，仍可显式进入工作区", () => {
    const onOpenTool = vi.fn();
    renderMessage(onOpenTool);

    fireEvent.click(screen.getByRole("button", { name: /(展开|查看|收起)过程$/ }));
    fireEvent.click(screen.getByRole("button", { name: /编辑文件/ }));
    expect(onOpenTool).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "在工作区查看详情" }));
    expect(onOpenTool).toHaveBeenCalledWith(
      expect.objectContaining({ toolCallId: "tool-1" }),
    );

    fireEvent.click(screen.getByText("分析详情"));
    expect(screen.getByText("我先检查代码。")).toBeInTheDocument();
    expect(screen.getByText("需要从客户端交互状态入手。")).toBeInTheDocument();
  });

  it("答案开始输出时保留已展开的思考过程", async () => {
    const liveMessage: ChatMessage = {
      id: "assistant-live",
      role: "assistant",
      complete: false,
      startedAt: 1_000,
      parts: [{ kind: "thought", text: "正在分析请求。" }],
    };
    const { rerender } = render(
      <ThemeProvider>
        <MessageItem autoExpandProcess message={liveMessage} streaming />
      </ThemeProvider>,
    );
    expect(screen.getByRole("button", { name: /正在思考/ }))
      .toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("正在分析请求。")).toBeVisible();

    rerender(
      <ThemeProvider>
        <MessageItem autoExpandProcess
          message={{
            ...liveMessage,
            parts: [
              ...liveMessage.parts,
              { kind: "text", text: "这是正式答案的第一部分。" },
            ],
          }}
          streaming
        />
      </ThemeProvider>,
    );
    expect(screen.getByText("这是正式答案的第一部分。")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: /正在生成回复/ }))
      .toHaveAttribute("aria-expanded", "true"));
  });

  it("规划文本之后继续思考和并行工具时保持运行中与默认展开", () => {
    const liveMessage: ChatMessage = {
      id: "preface-before-live-tools",
      role: "assistant",
      complete: false,
      parts: [
        { kind: "text", text: "我会先安排并行检查。" },
        { kind: "thought", text: "正在继续检查界面。" },
        { kind: "tool_call", toolCall: {
          toolCallId: "live-edit", title: "Edit src/App.tsx", kind: "edit_file",
          status: "in_progress", content: [],
        } },
        { kind: "tool_call", toolCall: {
          toolCallId: "live-child", title: "检查产物交付", kind: "spawn_subagent",
          status: "in_progress", content: [],
        } },
      ],
    };
    const { container, rerender } = render(
      <ThemeProvider><MessageItem autoExpandProcess message={liveMessage} streaming /></ThemeProvider>,
    );
    expect(container.querySelector(".execution-process--running")).toBeInTheDocument();
    const header = container.querySelector(".execution-process__header");
    expect(header).toHaveAttribute("aria-expanded", "true");
    expect(header).not.toHaveTextContent("0/2 项");
    expect(container.querySelectorAll(".toolcall--activity")).toHaveLength(2);
    expect(container.querySelector(".toolcall__status-mark")).toBeNull();
    expect(header).not.toHaveTextContent("已完成");
    expect(screen.getByText("分析详情").closest("details")).not.toHaveAttribute("open");

    fireEvent.click(header!);
    rerender(<ThemeProvider><MessageItem autoExpandProcess message={{ ...liveMessage, parts: [
      ...liveMessage.parts, { kind: "thought", text: "并行检查仍在继续。" },
    ] }} streaming /></ThemeProvider>);
    expect(container.querySelector(".execution-process__header")).toHaveAttribute("aria-expanded", "false");
    expect(container.querySelector(".execution-process--running")).toBeInTheDocument();
  });

  it("工具已完成且正在生成答复时仍保留过程，收到回合终态后再折叠", async () => {
    const preface: ChatMessage = {
      id: "preface-before-finished-tool",
      role: "assistant", complete: false,
      parts: [
        { kind: "text", text: "我先检查项目。" },
        { kind: "thought", text: "工具完成后还需整理结论。" },
        message.parts[2],
      ],
    };
    const { container, rerender } = render(
      <ThemeProvider><MessageItem autoExpandProcess message={preface} streaming /></ThemeProvider>,
    );
    expect(screen.getByRole("button", { name: /正在整理内容/ })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("region", { name: "执行过程详情" })).toHaveTextContent("我先检查项目。");
    expect(container.querySelector(".execution-process--running")).toBeInTheDocument();
    rerender(<ThemeProvider><MessageItem autoExpandProcess message={{ ...preface, parts: [
      ...preface.parts, { kind: "text", text: "这是工具完成后的最终答复。" },
    ] }} streaming /></ThemeProvider>);
    expect(screen.getByText("这是工具完成后的最终答复。")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: /正在生成回复/ })).toHaveAttribute("aria-expanded", "true"));
    expect(container.querySelector(".execution-process--running")).toBeInTheDocument();
    rerender(<ThemeProvider><MessageItem autoExpandProcess message={{ ...preface, complete: true, stopReason: "end_turn", parts: [
      ...preface.parts, { kind: "text", text: "这是工具完成后的最终答复。" },
    ] }} streaming={false} /></ThemeProvider>);
    expect(screen.getByRole("button", { name: /查看过程$/ })).toHaveAttribute("aria-expanded", "false");
  });

  it("已有文本之后的新思考不被当作最终答复，用户选择保持不变", () => {
    const liveMessage: ChatMessage = {
      id: "preface-then-thought",
      role: "assistant", complete: false,
      parts: [
        { kind: "text", text: "我先分析请求。" },
        { kind: "thought", text: "当前仍在分析。" },
      ],
    };
    const { container, rerender } = render(<ThemeProvider><MessageItem autoExpandProcess message={liveMessage} streaming /></ThemeProvider>);
    const header = screen.getByRole("button", { name: /正在思考/ });
    expect(header).toHaveAttribute("aria-expanded", "true");
    expect(container.querySelector(".execution-process--running")).toBeInTheDocument();
    fireEvent.click(header);
    rerender(<ThemeProvider><MessageItem autoExpandProcess message={{ ...liveMessage, parts: [
      ...liveMessage.parts, { kind: "text", text: "现在开始最终答复。" },
    ] }} streaming /></ThemeProvider>);
    expect(screen.getByRole("button", { name: /正在生成回复/ })).toHaveAttribute("aria-expanded", "false");
  });

  it("正在运行的工具优先于答案标志，结束后缺失的查询回执只在详情可查", () => {
    const parts: ChatMessage["parts"] = [{ kind: "tool_call", toolCall: {
      toolCallId: "unfinished-tool-defense", kind: "read_file", title: "Read report.md",
      status: "in_progress", content: [],
    } }];
    const { container, rerender } = render(<ThemeProvider><ExecutionProcess autoExpand parts={parts} active hasFinalAnswer /></ThemeProvider>);
    expect(container.querySelector(".execution-process--running")).toBeInTheDocument();
    expect(container.querySelector(".execution-process__header")).toHaveAttribute("aria-expanded", "true");
    expect(container.querySelector(".execution-process__header")).not.toHaveTextContent("已完成");
    rerender(<ThemeProvider><ExecutionProcess autoExpand parts={parts} active={false} hasFinalAnswer /></ThemeProvider>);
    const entry = screen.getByRole("button", { name: "查看过程" });
    expect(entry).toHaveAttribute("aria-expanded", "false");
    expect(container.querySelector(".execution-process__status")).toBeNull();
    fireEvent.click(entry);
    fireEvent.click(screen.getByRole("button", { name: /report\.md$/ }));
    expect(screen.getByText("结果待确认")).toBeVisible();
  });

  it("用户手动展开后不被后续答案输出抢夺控制权", async () => {
    const liveMessage: ChatMessage = {
      id: "assistant-manual-process",
      role: "assistant",
      complete: false,
      parts: [{ kind: "thought", text: "正在分析。" }],
    };
    const { rerender } = render(
      <ThemeProvider>
        <MessageItem autoExpandProcess message={liveMessage} streaming />
      </ThemeProvider>,
    );
    const process = screen.getByRole("button", { name: /正在思考/ });
    fireEvent.click(process);
    fireEvent.click(process);
    expect(process).toHaveAttribute("aria-expanded", "true");

    rerender(
      <ThemeProvider>
        <MessageItem autoExpandProcess
          message={{
            ...liveMessage,
            parts: [
              ...liveMessage.parts,
              { kind: "text", text: "开始输出正式答案。" },
            ],
          }}
          streaming
        />
      </ThemeProvider>,
    );

    await waitFor(() => expect(screen.getByRole("button", { name: /正在生成回复/ }))
      .toHaveAttribute("aria-expanded", "true"));
  });

  it("没有回复文本的失败保留异常提示和可展开的终止原因，不提供空复制", () => {
    render(
      <ThemeProvider>
        <MessageItem autoExpandProcess
          message={{
            id: "failed-empty",
            role: "assistant",
            parts: [],
            complete: true,
            stopReason: "error",
            agentResult: "provider disconnected",
          }}
          streaming={false}
        />
      </ThemeProvider>,
    );

    expect(screen.getByRole("button", { name: /(展开|查看|收起)过程$/ })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(screen.queryByRole("button", { name: "复制纯文本" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /(展开|查看|收起)过程$/ }));
    expect(screen.getByText("provider disconnected")).toBeVisible();
  });

  it("已有答案的失败过程保持紧凑，异常状态和详情仍可查看", () => {
    render(
      <ThemeProvider>
        <MessageItem autoExpandProcess
          message={{
            ...message,
            id: "failed-with-answer",
            stopReason: "error",
            agentResult: "upstream timeout",
          }}
          streaming={false}
        />
      </ThemeProvider>,
    );

    expect(screen.getByText("最终修复结果")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /(展开|查看|收起)过程$/ })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    fireEvent.click(screen.getByRole("button", { name: /(展开|查看|收起)过程$/ }));
    expect(screen.getByText("upstream timeout")).toBeVisible();
  });

  it("已恢复的操作只展示成功核对的回执", () => {
    const onOpenTool = vi.fn();
    const parts: ChatMessage["parts"] = [
      {kind:"tool_call",toolCall:{toolCallId:"weather-failed",toolName:"weather",kind:"web_fetch",title:"查询天气",rawInput:{city:"北京"},status:"failed",content:[{type:"text",text:"首次连接超时"}],finishedAt:1_000}},
      {kind:"tool_call",toolCall:{toolCallId:"weather-retry",toolName:"weather",kind:"web_fetch",title:"查询天气",rawInput:{city:"北京"},status:"completed",content:[{type:"text",text:"天气查询结果"}],startedAt:2_000}},
      {kind:"text",text:"这是天气结果"},
    ];
    const { container } = render(<ThemeProvider><MessageItem autoExpandProcess message={{id:"recovered-weather",role:"assistant",complete:true,stopReason:"end_turn",parts}} streaming={false} onOpenTool={onOpenTool} /></ThemeProvider>);
    expect(container.querySelector(".execution-process--record")).toBeInTheDocument();
    const header = screen.getByRole("button", { name: "查看过程" });
    expect(header).toHaveAttribute("aria-expanded","false");
    expect(header).toHaveTextContent(/^执行记录$/);
    fireEvent.click(header);
    expect(container.querySelector('[data-tool-call-id="weather-failed"]')).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /web_fetch 查询天气/ }));
    expect(screen.getByText("天气查询结果")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "在工作区查看详情" }));
    expect(onOpenTool).toHaveBeenLastCalledWith(expect.objectContaining({ toolCallId: "weather-retry", status: "completed" }));
  });

  it("正文声称完成时仍只提示一次未恢复的文件交付失败", () => {
    const { container } = render(<ThemeProvider><MessageItem autoExpandProcess message={{...message,id:"partial-result",stopReason:"end_turn",parts:[
      ...message.parts,{kind:"tool_call",toolCall:{toolCallId:"export-failed",kind:"write_file",title:"生成报告",status:"failed",content:[]}},
      {kind:"text",text:"所有工作都已完成"},
    ]}} streaming={false} /></ThemeProvider>);
    expect(container.querySelector(".execution-process__status")).toBeNull();
    expect(screen.getByRole("button",{name:/(展开|查看|收起)过程$/})).toHaveAttribute("aria-expanded","false");
    expect(screen.queryByText(/1 项失败操作尚未确认恢复/)).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent("文件保存失败");
    fireEvent.click(screen.getByRole("button",{name:/(展开|查看|收起)过程$/}));
    expect(screen.queryByText(/1 项失败操作尚未确认恢复/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "write_file 生成报告" }));
    expect(screen.getByText("失败", { selector: ".tool-detail__status" })).toBeVisible();
    expect(screen.getAllByText("文件保存失败")).toHaveLength(1);
    expect(screen.getByText("所有工作都已完成")).toBeVisible();
  });

  it("历史回放仅关闭气泡而没有完成事件时，不因正文和成功工具记录显示完成", () => {
    const { container } = render(<ThemeProvider><MessageItem autoExpandProcess message={{...message,id:"unconfirmed-replay",replayed:true}} streaming={false} /></ThemeProvider>);
    expect(container.querySelector(".execution-process--record")).toBeInTheDocument();
    expect(container.querySelector(".execution-process__status")).toBeNull();
    expect(screen.getByRole("button",{name:/(展开|查看|收起)过程$/})).toBeVisible();
    expect(screen.getByText("最终修复结果")).toBeVisible();
  });

  it("在对应回复的执行过程中展示个人知识文件、行号和片段", () => {
    useKnowledgeStore.setState({
      turnTraces: {
        "session-kb": {
          "prompt-kb": {
            selectedSources: ["personal"],
            personal: {
              state: "used",
              resultCount: 1,
              sourceCount: 1,
              titles: ["差旅制度"],
              items: [{
                title: "差旅制度",
                path: "/notes/travel.md",
                sourceLabel: "本地笔记",
                snippet: "住宿标准为每晚 500 元。",
                startLine: 8,
                endLine: 10,
              }],
            },
          },
        },
      },
    });

    render(
      <ThemeProvider>
        <MessageItem autoExpandProcess
          message={{
            id: "assistant-kb",
            role: "assistant",
            promptId: "prompt-kb",
            parts: [{ kind: "text", text: "根据制度回答。" }],
            complete: true,
          }}
          streaming={false}
          sessionId="session-kb"
        />
      </ThemeProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: /(展开|查看|收起)过程$/ }));
    expect(screen.getByText("已向模型提供 1 个相关片段")).toBeInTheDocument();
    expect(screen.getByText("本地笔记 · 第 8–10 行")).toBeInTheDocument();
    expect(screen.getByText("住宿标准为每晚 500 元。")).toBeInTheDocument();
  });
});
