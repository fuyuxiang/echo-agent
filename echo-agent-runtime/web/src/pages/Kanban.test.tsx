import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { Kanban } from "./Kanban";
import { ConfirmProvider } from "../components/ConfirmDialog";
import * as api from "../lib/api";
import * as ws from "../hooks/use-ws";
import { useKanbanStore, type TaskCard } from "../stores/kanban";
import { useAuthStore } from "../stores/auth";
import { useToastStore } from "../stores/toast";

function task(overrides: Partial<TaskCard> = {}): TaskCard {
  return {
    id: "t1",
    title: "写周报",
    description: "",
    status: "pending",
    priority: 3,
    labels: [],
    assignee: "",
    source: "human",
    session_id: "",
    blocked_reason: "",
    review_summary: "",
    result: "",
    error: "",
    retry_count: 0,
    max_retries: 3,
    created_at: "2026-07-27T09:00:00Z",
    updated_at: "2026-07-27T09:00:00Z",
    ...overrides,
  };
}

function renderKanban(path = "/kanban") {
  render(
    <MemoryRouter initialEntries={[path]}>
      <ConfirmProvider>
        <Kanban />
      </ConfirmProvider>
    </MemoryRouter>,
  );
}

/** 让 fetchTasks 直接返回指定任务集,并把 store 置为已加载。 */
function mockTasks(tasks: TaskCard[]) {
  return vi.spyOn(api, "apiFetch").mockImplementation(async (path: string, init?: RequestInit) => {
    if (path.startsWith("/tasks?")) return { tasks, total: tasks.length } as never;
    if (init?.method === "POST" && path === "/tasks") {
      return { task: task({ id: "new", title: JSON.parse(String(init.body)).title }) } as never;
    }
    if (path.endsWith("/transition")) {
      return { task: { ...tasks[0], status: JSON.parse(String(init?.body ?? "{}")).to } } as never;
    }
    if (path.endsWith("/retry")) return { task: { ...tasks[0], status: "queued" } } as never;
    return { task: tasks[0] } as never;
  });
}

beforeEach(() => {
  useAuthStore.setState({ token: "" });
  useKanbanStore.setState({ tasks: [], loading: false, loaded: false });
  useToastStore.setState({ toasts: [] });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Kanban 看板", () => {
  it("深链保留实时版本，重连后更新非默认看板任务的详情", async () => {
    let publish!: Parameters<typeof ws.useWsSubscribe>[1];
    let ready!: () => void;
    vi.spyOn(ws, "useWsSubscribe").mockImplementation((_channels, handle, _types, onReady) => {
      publish = handle;
      ready = onReady!;
    });
    const blocked = task({
      id: "linked", title: "其他看板的任务", board_id: "workflow-board", status: "blocked", version: 1,
      metadata: { _awaiting_clarification: true, _clarification: { channel: "task", id: "old-question" } },
    });
    const running = { ...blocked, status: "running", version: 2, metadata: {} };
    const completed = { ...running, status: "success", version: 3, result: "工作流执行完成" };
    let finishDetail!: (value: { task: TaskCard }) => void;
    let finishBoard!: (value: { tasks: TaskCard[] }) => void;
    let reconnected = false;
    vi.spyOn(api, "apiFetch").mockImplementation(async (path) => {
      if (path === "/tasks/linked") {
        if (reconnected) return { task: completed } as never;
        return await new Promise(resolve => { finishDetail = resolve; });
      }
      if (path.startsWith("/tasks?")) return await new Promise(resolve => { finishBoard = resolve; });
      return { admin: true, auth_required: false } as never;
    });

    renderKanban("/kanban?task=linked");
    expect(screen.getByRole("status")).toHaveTextContent("正在打开任务");
    await act(async () => publish({ type: "task_transitioned", payload: running }));
    const drawer = within(await screen.findByRole("dialog"));
    expect(drawer.getByText("执行中")).toBeInTheDocument();
    await act(async () => {
      finishDetail({ task: blocked });
      finishBoard({ tasks: [] });
    });
    expect(drawer.queryByRole("button", { name: "提交回答并继续" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "查看任务详情：其他看板的任务" })).not.toBeInTheDocument();

    reconnected = true;
    await act(async () => ready());
    expect(await drawer.findByText("工作流执行完成")).toBeInTheDocument();
    await act(async () => finishBoard({ tasks: [] }));
    expect(drawer.getByText("工作流执行完成")).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(useKanbanStore.getState().tasks).toEqual([]);
  });

  it("深链单独加载失败时可以重试详情", async () => {
    const linked = task({ id: "linked", title: "深链任务" });
    let attempts = 0;
    vi.spyOn(api, "apiFetch").mockImplementation(async (path) => {
      if (path === "/tasks/linked") {
        if (++attempts === 1) throw new Error("暂时无法连接");
        return { task: linked } as never;
      }
      if (path.startsWith("/tasks?")) return { tasks: [] } as never;
      return { admin: true, auth_required: false } as never;
    });

    renderKanban("/kanban?task=linked");
    expect(await screen.findByText("暂时无法打开该任务。")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByRole("dialog", { name: "深链任务" })).toBeInTheDocument();
  });

  it("创建未返回时禁止重复提交,完成后恢复输入", async () => {
    let release: (value: unknown) => void = () => {};
    const spy = vi.spyOn(api, "apiFetch").mockImplementation(async (path: string, init?: RequestInit) => {
      if (path.startsWith("/tasks?")) return { tasks: [] } as never;
      if (path === "/tasks" && init?.method === "POST") {
        return new Promise((resolve) => { release = resolve as typeof release; }) as never;
      }
      return { admin: true, authRequired: true } as never;
    });
    renderKanban();
    const input = await screen.findByPlaceholderText("新建任务…");
    fireEvent.change(input, { target: { value: "重复提交测试" } });
    const form = input.closest("form")!;
    fireEvent.submit(form);
    fireEvent.submit(form);
    expect(spy.mock.calls.filter(([path, init]) => path === "/tasks" && init?.method === "POST")).toHaveLength(1);
    expect(input).toBeDisabled();
    release({ task: task({ id: "created", title: "重复提交测试" }) });
    await waitFor(() => expect(input).toBeEnabled());
    expect(input).toHaveValue("");
  });

  it("按状态分列渲染,失败列常驻", async () => {
    mockTasks([task(), task({ id: "t2", title: "跑批", status: "failed", error: "超时了" })]);
    renderKanban();

    expect(await screen.findByText("写周报")).toBeInTheDocument();
    // 失败任务不再从看板消失,且卡片直接显示错误摘要。
    expect(screen.getByText("跑批")).toBeInTheDocument();
    expect(screen.getByText("超时了")).toBeInTheDocument();
    expect(screen.getByText("失败")).toBeInTheDocument();
  });

  it("默认隐藏归档列,勾选后出现", async () => {
    mockTasks([task({ id: "t3", status: "cancelled" })]);
    renderKanban();

    await waitFor(() => expect(screen.queryByText("已取消")).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole("checkbox"));

    expect(screen.getByText("已取消")).toBeInTheDocument();
  });

  it("创建成功后清空输入框", async () => {
    mockTasks([]);
    renderKanban();

    const input = await screen.findByPlaceholderText("新建任务…");
    fireEvent.change(input, { target: { value: "新任务" } });
    fireEvent.click(screen.getByRole("button", { name: /创建/ }));

    await waitFor(() => expect(input).toHaveValue(""));
  });

  it("创建失败时保留已输入的标题", async () => {
    vi.spyOn(api, "apiFetch").mockImplementation(async (path: string) => {
      if (path.startsWith("/tasks?")) return { tasks: [], total: 0 } as never;
      throw new Error("boom");
    });
    renderKanban();

    const input = await screen.findByPlaceholderText("新建任务…");
    fireEvent.change(input, { target: { value: "别弄丢" } });
    fireEvent.click(screen.getByRole("button", { name: /创建/ }));

    await waitFor(() => expect(useToastStore.getState().toasts.length).toBe(1));
    expect(input).toHaveValue("别弄丢");
  });

  it("收件箱卡片的“开始执行”走 transition 到 queued", async () => {
    const spy = mockTasks([task()]);
    renderKanban();

    fireEvent.click(await screen.findByRole("button", { name: "开始执行(交给 Agent)" }));

    await waitFor(() =>
      expect(spy).toHaveBeenCalledWith("/tasks/t1/transition", {
        method: "POST",
        body: JSON.stringify({ to: "queued" }),
      }),
    );
  });

  it("重试走专用 retry 端点,不走通用 transition —— 否则会绕过 max_retries", async () => {
    const spy = mockTasks([task({ status: "failed", retry_count: 1 })]);
    renderKanban();

    fireEvent.click(await screen.findByRole("button", { name: "重试" }));

    await waitFor(() => expect(spy).toHaveBeenCalledWith("/tasks/t1/retry", { method: "POST" }));
    expect(spy).not.toHaveBeenCalledWith("/tasks/t1/transition", expect.anything());
  });

  it("待审任务给出通过/打回两个入口", async () => {
    const spy = mockTasks([task({ status: "review", review_summary: "请确认口径" })]);
    renderKanban();

    // 两个入口同时存在:通过直接结单,打回则重新排队。
    expect(await screen.findByRole("button", { name: "打回重排" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "通过审核" }));

    await waitFor(() =>
      expect(spy).toHaveBeenCalledWith("/tasks/t1/transition", {
        method: "POST",
        body: JSON.stringify({ to: "success" }),
      }),
    );
  });

  it("打回重排把待审任务送回排队中", async () => {
    const spy = mockTasks([task({ status: "review", review_summary: "请确认口径" })]);
    renderKanban();

    fireEvent.click(await screen.findByRole("button", { name: "打回重排" }));

    await waitFor(() =>
      expect(spy).toHaveBeenCalledWith("/tasks/t1/transition", {
        method: "POST",
        body: JSON.stringify({ to: "queued" }),
      }),
    );
  });

  it("流转失败时回滚本地状态", async () => {
    vi.spyOn(api, "apiFetch").mockImplementation(async (path: string) => {
      if (path.startsWith("/tasks?")) return { tasks: [task()], total: 1 } as never;
      throw new Error("被状态机拒绝");
    });
    renderKanban();

    fireEvent.click(await screen.findByRole("button", { name: "开始执行(交给 Agent)" }));

    await waitFor(() => expect(useKanbanStore.getState().tasks[0].status).toBe("pending"));
  });

  it("点卡片打开详情抽屉", async () => {
    mockTasks([task({ description: "汇总本周进展" })]);
    renderKanban();

    fireEvent.click(await screen.findByRole("button", { name: "查看任务详情：写周报" }));

    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    expect(screen.getByText("任务描述")).toBeInTheDocument();
  });

  it("列内按优先级降序排列", async () => {
    mockTasks([
      task({ id: "low", title: "低优", priority: 1 }),
      task({ id: "high", title: "高优", priority: 8 }),
    ]);
    renderKanban();

    await screen.findByText("高优");
    const titles = screen.getAllByRole("button", { name: /查看任务详情/ })
      .map((el) => el.textContent);
    expect(titles[0]).toContain("高优");
    expect(titles[1]).toContain("低优");
  });
});
