import { describe, it, expect, vi, afterEach } from "vitest";
import { act, render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { BrowserRouter } from "react-router";
import { Sessions } from "./Sessions";
import { Channels } from "./Channels";
import { ConfirmProvider } from "../components/ConfirmDialog";
import * as api from "../lib/api";
import * as ws from "../hooks/use-ws";

afterEach(() => {
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
});

/**
 * 这两页的数据都会在界面之外发生变化(其他渠道持续聊天、通道掉线重连),而后端的
 * sessions / channels WS 频道已接线，但手动刷新仍是用户主动校验最新状态
 * 与网络断线后恢复的必要入口。
 */
describe("Sessions 页", () => {
  const SESSIONS = {
    sessions: [
      { key: "feishu:oc 1", message_count: 3, updated_at: "2026-07-27T09:00:00Z" },
      { key: "cli:local", message_count: 1, updated_at: "2026-07-27T08:00:00Z" },
    ], total: 2, has_more: false,
  };

  function renderSessions() {
    render(<BrowserRouter><ConfirmProvider><Sessions /></ConfirmProvider></BrowserRouter>);
  }

  function mockApi() {
    return vi.spyOn(api, "apiFetch").mockImplementation(async (path: string) => {
      if (path.startsWith("/sessions?")) {
        if (path.includes("q=feishu")) {
          return { sessions: [SESSIONS.sessions[0]], total: 1, has_more: false } as never;
        }
        return SESSIONS as never;
      }
      if (path.includes("/turns?")) return { turns: [] } as never;
      return { messages: [{ role: "user", content: "你好" }], has_more: false } as never;
    });
  }

  it("a late reset response cannot switch back from the newly selected session", async () => {
    let complete!: (value: unknown) => void;
    vi.spyOn(api, "apiFetch").mockImplementation(async (path, options) => {
      if (path.startsWith("/sessions?")) return SESSIONS as never;
      if (options?.method === "DELETE") return await new Promise<unknown>((resolve) => { complete = resolve; }) as never;
      if (path.includes("/turns?")) return { turns: [] } as never;
      return { messages: [{ role: "user", content: path.includes("feishu") ? "first session" : "second session" }], has_more: false } as never;
    });
    renderSessions();
    fireEvent.click(await screen.findByText("feishu:oc 1"));
    await screen.findByText("first session");
    fireEvent.click(screen.getByRole("button", { name: /重置会话/ }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "重置会话" }));
    await waitFor(() => expect(complete).toBeTypeOf("function"));
    fireEvent.click(screen.getByText("cli:local"));
    await screen.findByText("second session");
    await act(async () => complete({ status: "reset" }));
    expect(screen.getByText("second session")).toBeInTheDocument();
    expect(screen.queryByText("first session")).not.toBeInTheDocument();
  });

  it("点击会话按编码后的 key 拉取历史", async () => {
    const spy = mockApi();
    renderSessions();

    fireEvent.click(await screen.findByText("feishu:oc 1"));

    await waitFor(() =>
      expect(spy).toHaveBeenCalledWith("/sessions/feishu%3Aoc%201/history?limit=100&offset=0"),
    );
    expect(await screen.findByText("你好")).toBeInTheDocument();
  });

  it("opens the session linked from a board task", async () => {
    const spy = mockApi();
    window.history.replaceState(null, "", "/sessions?session=task%3At_123");
    try {
      renderSessions();
      expect(await screen.findByText("你好")).toBeInTheDocument();
      expect(spy).toHaveBeenCalledWith("/sessions/task%3At_123/turns?limit=30&include_active=1", expect.anything());
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });

  it("applies 20 activity updates without HTTP calls and reloads history on completion", async () => {
    let publish!: Parameters<typeof ws.useWsSubscribe>[1];
    vi.spyOn(ws, "useWsSubscribe").mockImplementation((_channels, handler) => { publish = handler; });
    const spy = mockApi();
    renderSessions();
    fireEvent.click(await screen.findByText("cli:local"));
    await screen.findByText("你好");
    spy.mockClear();

    const activity = {
      event_id: "run", session_key: "cli:local", status: "running",
      created_at: "2026-12-02T09:00:00", started_at: "2026-12-02T09:00:01",
    };
    await act(async () => {
      for (let i = 0; i < 20; i++) publish({
        type: "session_turn_updated", payload: {
          ...activity, current_tool: `tool-${i}`, updated_at: `2026-12-02T09:01:${10 + i}`,
        },
      });
    });
    expect(spy.mock.calls.length).toBe(0);
    const active = within(screen.getByLabelText("当前执行"));
    expect(active.getByText("执行中")).toBeInTheDocument();
    expect(active.getByText("工具：tool-19")).toBeInTheDocument();

    await act(async () => publish({ type: "session_turn_updated", payload: {
      ...activity, status: "completed", updated_at: "2026-12-02T09:02:00",
    } }));
    expect(screen.queryByLabelText("当前执行")).not.toBeInTheDocument();
    expect(screen.getByText("已完成")).toBeInTheDocument();
    expect(spy.mock.calls.map(([path]) => path)).toEqual([
      "/sessions?limit=50&offset=0", "/sessions/cli%3Alocal/history?limit=100&offset=0",
    ]);
  });

  it("retains newer live approval state across a stale reconnect snapshot", async () => {
    let publish!: Parameters<typeof ws.useWsSubscribe>[1];
    let subscribed!: () => void;
    let settle!: (value: unknown) => void;
    vi.spyOn(ws, "useWsSubscribe").mockImplementation((_channels, handler, _types, ready) => {
      publish = handler;
      subscribed = ready!;
    });
    const base = {
      event_id: "run", session_key: "cli:local", status: "running", current_tool: "",
      created_at: "2026-12-02T09:00:00", started_at: "2026-12-02T09:00:01",
      updated_at: "2026-12-02T09:01:00",
    };
    let blockSnapshot = false;
    vi.spyOn(api, "apiFetch").mockImplementation(async (path) => {
      if (path.startsWith("/sessions?")) return SESSIONS as never;
      if (path.includes("/turns?")) {
        if (blockSnapshot) return await new Promise<unknown>(resolve => { settle = resolve; }) as never;
        return { turns: [base] } as never;
      }
      return { messages: [], has_more: false } as never;
    });
    renderSessions();
    fireEvent.click(await screen.findByText("cli:local"));
    expect(within(await screen.findByLabelText("当前执行")).getByText("执行中")).toBeInTheDocument();
    blockSnapshot = true;
    await act(async () => subscribed());
    expect(settle).toBeTypeOf("function");
    await act(async () => publish({ type: "session_turn_updated", payload: {
      ...base, status: "waiting_approval", current_tool: "example",
      updated_at: "2026-12-02T09:02:00",
    } }));
    await act(async () => settle({ turns: [base] }));
    expect(within(screen.getByLabelText("当前执行")).getByText("等待审批")).toBeInTheDocument();
  });

  it("reads the result committed between the first snapshot and subscription confirmation", async () => {
    let subscribed!: () => void;
    let finished = false;
    vi.spyOn(ws, "useWsSubscribe").mockImplementation((_channels, _handler, _types, ready) => { subscribed = ready!; });
    const running = {
      event_id: "run", session_key: "cli:local", status: "running", current_tool: "",
      created_at: "2026-12-02T09:00:00", updated_at: "2026-12-02T09:00:00",
    };
    vi.spyOn(api, "apiFetch").mockImplementation(async path => {
      if (path.startsWith("/sessions?")) return SESSIONS as never;
      if (path.includes("/turns?")) return { turns: [finished ? { ...running, status: "completed" } : running] } as never;
      return { has_more: false, messages: finished ? [{ role: "assistant", content: "Saved result" }] : [] } as never;
    });
    window.history.replaceState(null, "", "/sessions?session=cli%3Alocal");
    renderSessions();
    expect(within(await screen.findByLabelText("当前执行")).getByText("执行中")).toBeInTheDocument();
    finished = true;
    await act(async () => subscribed());
    expect(await screen.findByText("Saved result")).toBeInTheDocument();
    expect(screen.queryByLabelText("当前执行")).not.toBeInTheDocument();
  });

  it("keeps an older waiting turn in the active list and replenishes the queue after it ends", async () => {
    let publish!: Parameters<typeof ws.useWsSubscribe>[1];
    vi.spyOn(ws, "useWsSubscribe").mockImplementation((_channels, handler) => { publish = handler; });
    const waiting = {
      event_id: "old", session_key: "cli:local", status: "waiting_approval", current_tool: "example",
      created_at: "2026-12-02T09:00:00", updated_at: "2026-12-02T09:01:00",
    };
    const queued = Array.from({ length: 30 }, (_, index) => ({
      ...waiting, event_id: String(index), status: "accepted", current_tool: "",
      created_at: `2026-12-02T09:02:${String(index).padStart(2, "0")}`,
    }));
    let finished = false;
    vi.spyOn(api, "apiFetch").mockImplementation(async path => {
      if (path.startsWith("/sessions?")) return SESSIONS as never;
      if (path.includes("/turns?")) return {
        turns: [...queued].reverse(),
        active_turns: finished ? queued : [waiting, ...queued.slice(0, 29)],
        active_has_more: !finished,
      } as never;
      return { messages: [], has_more: false } as never;
    });
    renderSessions();
    fireEvent.click(await screen.findByText("cli:local"));
    const active = within(await screen.findByLabelText("当前执行"));
    expect(active.getByText("等待审批")).toBeInTheDocument();
    expect(active.getByText("至少 29 个轮次排队中")).toBeInTheDocument();
    finished = true;
    await act(async () => publish({ type: "session_turn_updated", payload: { ...waiting, status: "completed" } }));
    expect(await active.findByText("30 个轮次排队中")).toBeInTheDocument();
    expect(active.queryByText("等待审批")).not.toBeInTheDocument();
  });

  it("keeps the answer link for a blocked task after its clarification turn has ended", async () => {
    let publish!: Parameters<typeof ws.useWsSubscribe>[1];
    vi.spyOn(ws, "useWsSubscribe").mockImplementation((_channels, handler) => { publish = handler; });
    const session = "task:t_example";
    const task = {
      id: "t_example", session_id: session, status: "blocked", version: 3, updated_at: "2026-12-02T09:01:00",
      metadata: { _awaiting_clarification: true, _clarification: { channel: "task", id: "question" } },
    };
    vi.spyOn(api, "apiFetch").mockImplementation(async path => {
      if (path.startsWith("/sessions?")) return SESSIONS as never;
      if (path.startsWith("/tasks/")) return { task } as never;
      if (path.includes("/turns?")) return {
        turns: [{ event_id: "run", status: "incomplete", error: "awaiting_clarification", session_key: session }],
        active_turns: [],
      } as never;
      return { messages: [], has_more: false } as never;
    });
    window.history.replaceState(null, "", "/sessions?session=task%3At_example&task=t_example");
    renderSessions();
    expect(await screen.findByRole("link", { name: "打开任务并回答" })).toHaveAttribute("href", "/kanban?task=t_example");
    expect(screen.getByText("已请求补充信息")).toBeInTheDocument();
    await act(async () => publish({ type: "task_transitioned", payload: { ...task, status: "queued", version: 4 } }));
    expect(screen.queryByRole("link", { name: "打开任务并回答" })).not.toBeInTheDocument();
    expect(screen.getByText("任务已排队")).toBeInTheDocument();
    await act(async () => publish({ type: "task_transitioned", payload: task }));
    expect(screen.getByRole("link", { name: "查看任务详情" })).toBeInTheDocument();
  });

  it("刷新按钮同时重取列表和当前会话历史", async () => {
    const spy = mockApi();
    renderSessions();

    fireEvent.click(await screen.findByText("cli:local"));
    await waitFor(() => expect(spy).toHaveBeenCalledWith("/sessions/cli%3Alocal/history?limit=100&offset=0"));

    const before = spy.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));

    await waitFor(() => {
      const added = spy.mock.calls.slice(before).map((c) => c[0]);
      expect(added).toContain("/sessions?limit=50&offset=0");
      expect(added).toContain("/sessions/cli%3Alocal/history?limit=100&offset=0");
    });
  });

  it("未选会话时刷新只重取列表", async () => {
    const spy = mockApi();
    renderSessions();

    await screen.findByText("cli:local");
    const before = spy.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));

    await waitFor(() => expect(spy.mock.calls.length).toBe(before + 1));
    expect(spy.mock.calls[before][0]).toBe("/sessions?limit=50&offset=0");
  });

  it("历史加载失败时显示错误,不静默留空", async () => {
    vi.spyOn(api, "apiFetch").mockImplementation(async (path: string) => {
      if (path.startsWith("/sessions?")) return SESSIONS as never;
      throw new Error("boom");
    });
    renderSessions();

    fireEvent.click(await screen.findByText("cli:local"));

    expect(await screen.findByText(/加载历史失败：boom/)).toBeInTheDocument();
  });

  it("切换会话后丢弃旧会话迟到的更早历史", async () => {
    let finishOlder!: (value: unknown) => void;
    vi.spyOn(api, "apiFetch").mockImplementation(async (path: string) => {
      if (path.startsWith("/sessions?")) return SESSIONS as never;
      if (path.includes("/turns?")) return { turns: [] } as never;
      if (path.includes("offset=1")) return await new Promise<unknown>((resolve) => { finishOlder = resolve; }) as never;
      if (path.includes("feishu")) return { messages: [{ role: "user", content: "first session" }], has_more: true } as never;
      return { messages: [{ role: "user", content: "second session" }], has_more: false } as never;
    });
    renderSessions();
    fireEvent.click(await screen.findByText("feishu:oc 1"));
    fireEvent.click(await screen.findByRole("button", { name: /加载更早/ }));
    fireEvent.click(screen.getByText("cli:local"));
    expect(await screen.findByText("second session")).toBeInTheDocument();
    await act(async () => finishOlder({ messages: [{ role: "user", content: "stale private history" }], has_more: false }));
    expect(screen.queryByText("stale private history")).not.toBeInTheDocument();
  });

  it("切换会话后丢弃旧会话迟到的执行记录", async () => {
    let finishTurns!: (value: unknown) => void;
    vi.spyOn(api, "apiFetch").mockImplementation(async (path: string) => {
      if (path.startsWith("/sessions?")) return SESSIONS as never;
      if (path.includes("feishu") && path.includes("/turns?")) return await new Promise<unknown>((resolve) => { finishTurns = resolve; }) as never;
      if (path.includes("/turns?")) return { turns: [{ event_id: "new-turn", status: "completed" }] } as never;
      return { messages: [{ role: "user", content: path.includes("feishu") ? "first session" : "second session" }], has_more: false } as never;
    });
    renderSessions();
    fireEvent.click(await screen.findByText("feishu:oc 1"));
    await screen.findByText("first session");
    fireEvent.click(screen.getByText("cli:local"));
    expect(await screen.findByText("new-turn")).toBeInTheDocument();
    await act(async () => finishTurns({ turns: [{ event_id: "old-turn", status: "completed" }] }));
    expect(screen.queryByText("old-turn")).not.toBeInTheDocument();
    expect(screen.getByText("new-turn")).toBeInTheDocument();
  });

  it("搜索由后端在全量会话上执行", async () => {
    const spy = mockApi();
    renderSessions();

    await screen.findByText("cli:local");
    fireEvent.change(screen.getByLabelText("搜索会话..."), { target: { value: "feishu" } });

    await waitFor(() => expect(spy).toHaveBeenCalledWith("/sessions?limit=50&offset=0&q=feishu", expect.anything()));
    expect(await screen.findByText("feishu:oc 1")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText("cli:local")).not.toBeInTheDocument());
  });

  /**
   * 后端展示视图给工具调用 / 工具结果打了 internal 标记(session/manager.py:
   * display_messages)。旧渲染逻辑只分「user 靠右、其余靠左」,于是工具输出被
   * 显示成 Agent 说的话 —— 用户读到的是一段自己从未收到过的回复。
   */
  function mockHistoryWithTools() {
    return vi.spyOn(api, "apiFetch").mockImplementation(async (path: string) => {
      if (path.startsWith("/sessions?")) return SESSIONS as never;
      if (path.includes("/turns?")) return { turns: [] } as never;
      return {
        messages: [
          { role: "user", content: "北京天气" },
          { role: "assistant", content: "", internal: true, name: "web_search" },
          { role: "tool", content: "晴 28C", internal: true, name: "web_search" },
          { role: "assistant", content: "北京今天晴。" },
        ],
        total: 4,
        returned: 4,
        has_more: false,
      } as never;
    });
  }

  it("工具调用与结果折叠显示,不冒充 Agent 气泡", async () => {
    mockHistoryWithTools();
    renderSessions();

    fireEvent.click(await screen.findByText("cli:local"));

    // 真正的对话内容照常显示。
    expect(await screen.findByText("北京今天晴。")).toBeInTheDocument();
    expect(screen.getByText("北京天气")).toBeInTheDocument();
    // 工具条目带工具名的摘要行,而不是一条普通气泡。
    expect(screen.getByText("调用工具：web_search")).toBeInTheDocument();
    expect(screen.getByText("工具结果：web_search")).toBeInTheDocument();
  });

  it("工具内容默认收起,展开后可读", async () => {
    mockHistoryWithTools();
    renderSessions();

    fireEvent.click(await screen.findByText("cli:local"));
    const summary = await screen.findByText("工具结果：web_search");

    const details = summary.closest("details") as HTMLDetailsElement;
    expect(details.open).toBe(false);

    // 内容在 DOM 里(排查问题时需要),只是默认不展开。
    expect(screen.getByText("晴 28C")).toBeInTheDocument();
  });

  it("真实 Agent 回复仍渲染为普通气泡", async () => {
    mockHistoryWithTools();
    renderSessions();

    fireEvent.click(await screen.findByText("cli:local"));
    const reply = await screen.findByText("北京今天晴。");

    expect(reply.closest("details")).toBeNull();
  });
});

describe("Channels 页", () => {
  const CHANNELS = {
    channels: [
      { name: "feishu", enabled: true, running: true },
      { name: "wecom", enabled: true, running: false },
    ],
  };

  it("副标题读 enabled 而不是后端不存在的 type 字段", async () => {
    vi.spyOn(api, "apiFetch").mockResolvedValue(CHANNELS);
    render(<Channels />);

    await screen.findByText("feishu");
    expect(screen.getAllByText("已启用")).toHaveLength(2);
    expect(screen.getByText("在线")).toBeInTheDocument();
    expect(screen.getByText("未连接")).toBeInTheDocument();
  });

  it("刷新按钮重新拉取通道状态", async () => {
    const spy = vi.spyOn(api, "apiFetch").mockResolvedValue(CHANNELS);
    render(<Channels />);

    await screen.findByText("feishu");
    fireEvent.click(screen.getByRole("button", { name: /刷新/ }));

    await waitFor(() => expect(spy.mock.calls.filter((c) => c[0] === "/channels").length).toBe(2));
  });

  it("加载失败时显示错误", async () => {
    vi.spyOn(api, "apiFetch").mockRejectedValue(new Error("boom"));
    render(<Channels />);

    expect(await screen.findByText(/加载失败：boom/)).toBeInTheDocument();
  });
});
