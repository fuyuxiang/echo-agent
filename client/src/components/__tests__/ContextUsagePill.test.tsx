import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ContextUsagePill } from "../ContextUsagePill";
import { agentSessionInfo, agentSessionUsage } from "@/lib/agent-client";
import { estimateSendCost } from "@/lib/token-estimate";
vi.mock("@/lib/agent-client", () => ({ agentSessionInfo: vi.fn(), agentSessionUsage: vi.fn(async () => null) }));
const snapshot = (usagePct: number) => ({ context: { used: usagePct * 1000, total: 100000, usagePct, messageTokens: 100, toolDefinitionsTokens: 100, systemPromptTokens: 100 } });

describe("context disclosure", () => {
  beforeEach(() => vi.mocked(agentSessionInfo).mockReset());
  it("新会话保留用量入口但不伪造百分比，也不请求其他会话的数据", () => {
    render(<ContextUsagePill showPlaceholder />);
    const trigger = screen.getByRole("button", { name: "上下文用量暂不可用" });
    expect(trigger.querySelector(".context-usage__ring-track")).toBeInTheDocument();
    expect(trigger.querySelector(".context-usage__ring-progress")).toBeNull();
    fireEvent.click(trigger);
    expect(screen.getByRole("dialog", { name: "上下文详情" })).toHaveTextContent("发送首条消息后显示此会话的上下文用量");
    expect(agentSessionInfo).not.toHaveBeenCalled();
  });
  it("独立会话取得数据后自动替换占位环并更新已打开的详情", async () => {
    let resolve!: (value: never) => void;
    vi.mocked(agentSessionInfo).mockImplementationOnce(() => new Promise(accept => { resolve = accept; }));
    render(<ContextUsagePill showPlaceholder sessionId="side-chat" />);
    fireEvent.click(screen.getByRole("button", { name: "上下文用量暂不可用" }));
    expect(screen.getByRole("dialog")).toHaveTextContent("尚未获得此会话的上下文用量");
    await act(async () => resolve(snapshot(35) as never));
    expect(await screen.findByRole("button", { name: "上下文已使用 35%" })).toBeVisible();
    expect(screen.getByRole("dialog")).toHaveTextContent("上下文用量");
    expect(agentSessionInfo).toHaveBeenCalledWith("side-chat");
  });
  it("无快照时仍可按需检查输入估算，明确非计费结果", async () => {
    render(<ContextUsagePill estimate={estimateSendCost("检查任务交付")} />);
    const trigger = screen.getByRole("button", {name:"上下文与用量详情"});
    fireEvent.click(trigger);
    expect(screen.getByRole("dialog",{name:"上下文详情"})).toHaveTextContent("仅为本地估算，非计费结果");
    fireEvent.keyDown(document,{key:"Escape"});
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(trigger).toHaveFocus());
  });
  it("正常容量也显示进度环，达到阈值时额外显示占用数字", async () => {
    vi.mocked(agentSessionInfo).mockResolvedValue(snapshot(30) as never);
    const {rerender} = render(<ContextUsagePill sessionId="a" />);
    const trigger = await screen.findByRole("button",{name:"上下文已使用 30%"});
    expect(trigger.querySelector(".context-usage__ring-progress")).toBeInTheDocument();
    expect(screen.queryByText("30%")).toBeNull();
    vi.mocked(agentSessionInfo).mockResolvedValue(snapshot(85) as never);
    rerender(<ContextUsagePill sessionId="b" />);
    await screen.findByRole("button",{name:"上下文已使用 85%"});
    expect(screen.getByText("85%")).toBeVisible();
  });
  it("突出总体用量，不显示统计说明并保持色段总宽度准确", async () => {
    vi.mocked(agentSessionInfo).mockResolvedValue({ context: {
      used: 258126, total: 512000, usagePct: 50, autoCompactThresholdPercent: 85,
      messageTokens: 375527, toolDefinitionsTokens: 1000, systemPromptTokens: 1000,
    }} as never);
    render(<ContextUsagePill sessionId="incident" />);
    fireEvent.click(await screen.findByRole("button", { name: "上下文已使用 50%" }));
    const dialog = screen.getByRole("dialog", { name: "上下文详情" });
    expect(dialog.querySelector(".context-usage__percent")).toHaveTextContent("50.4%");
    expect(dialog).toHaveTextContent("已使用 258.1K / 512.0K");
    expect(dialog.querySelector("details")).toBeNull();
    expect(dialog).not.toHaveTextContent("统计说明");
    expect(dialog).not.toHaveTextContent("自动整理阈值");
    const segments = Array.from(dialog.querySelectorAll<HTMLElement>(".context-usage__bar-segment"));
    const occupiedWidth = segments.reduce((sum, segment) => sum + parseFloat(segment.style.width), 0);
    expect(occupiedWidth).toBeCloseTo((258126 / 512000) * 100, 8);
  });
  it("只列出五类用量，隐藏未分类但保留进度条总量，关闭后恢复焦点", async () => {
    vi.mocked(agentSessionInfo).mockResolvedValue(snapshot(30) as never);
    render(<ContextUsagePill sessionId="categories" />);
    const trigger = await screen.findByRole("button", { name: "上下文已使用 30%" });
    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog");
    const rows = dialog.querySelectorAll(".context-usage__row");
    expect(Array.from(rows, row => row.querySelector(".context-usage__row-label")?.textContent)).toEqual([
      "系统指令", "工具", "对话记录", "连接器", "技能",
    ]);
    expect(dialog).not.toHaveTextContent("未分类");
    const occupiedWidth = Array.from(dialog.querySelectorAll<HTMLElement>(".context-usage__bar-segment"))
      .reduce((sum, segment) => sum + parseFloat(segment.style.width), 0);
    expect(occupiedWidth).toBeCloseTo(30, 8);
    fireEvent.click(screen.getByRole("button", { name: "关闭上下文用量" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(trigger).toHaveFocus());
  });
  it("迟到的旧会话快照不会覆盖新会话", async () => {
    let resolveA!: (value: never) => void;
    vi.mocked(agentSessionInfo).mockImplementationOnce(() => new Promise(resolve => { resolveA = resolve; }));
    const {rerender} = render(<ContextUsagePill sessionId="a" />);
    vi.mocked(agentSessionInfo).mockResolvedValue(snapshot(70) as never);
    rerender(<ContextUsagePill sessionId="b" />);
    await screen.findByRole("button",{name:"上下文已使用 70%"});
    await act(async () => resolveA(snapshot(95) as never));
    await waitFor(() => expect(screen.getByRole("button",{name:"上下文已使用 70%"})).toBeVisible());
    expect(screen.queryByText("95%")).toBeNull();
  });
});

describe("live context capacity", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(agentSessionInfo).mockReset().mockResolvedValue(snapshot(30) as never);
    vi.mocked(agentSessionUsage).mockReset().mockResolvedValue({ inputTokens: 100, cachedReadTokens: 80 } as never);
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  const tick = async (ms = 0) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
  const ring = (pct: number) => screen.getByRole("button", { name: `上下文已使用 ${pct}%` });

  it("不点击、消息条数不变时，运行中的图标也自动更新；压缩后占用可以下降", async () => {
    render(<ContextUsagePill sessionId="a" active onRefreshSignal={2} />);
    await tick();
    expect(ring(30)).toBeVisible();
    vi.mocked(agentSessionInfo).mockResolvedValue(snapshot(98) as never);
    await tick(3_000);
    expect(ring(98)).toHaveClass("context-usage__pill--attention");
    expect(screen.getByText("98%")).toBeVisible();
    vi.mocked(agentSessionInfo).mockResolvedValue(snapshot(20) as never);
    await tick(3_000);
    expect(ring(20)).not.toHaveClass("context-usage__pill--attention");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(agentSessionUsage).not.toHaveBeenCalled();
  });

  it("回合结束立即读取最终快照，空闲时停止轮询", async () => {
    const view = render(<ContextUsagePill sessionId="a" active onRefreshSignal={2} />);
    await tick();
    vi.mocked(agentSessionInfo).mockResolvedValue(snapshot(75) as never);
    view.rerender(<ContextUsagePill sessionId="a" active={false} onRefreshSignal={2} />);
    await tick();
    expect(ring(75)).toBeVisible();
    expect(agentSessionInfo).toHaveBeenCalledTimes(2);
    await tick(12_000);
    expect(agentSessionInfo).toHaveBeenCalledTimes(2);
  });

  it("用量/模型加载完成信号可以刷新，不因普通重渲染重复请求", async () => {
    const view = render(<ContextUsagePill sessionId="a" onRefreshSignal="loading" />);
    await tick();
    view.rerender(<ContextUsagePill sessionId="a" onRefreshSignal="loading" />);
    await tick();
    expect(agentSessionInfo).toHaveBeenCalledTimes(1);
    vi.mocked(agentSessionInfo).mockResolvedValue(snapshot(70) as never);
    view.rerender(<ContextUsagePill sessionId="a" onRefreshSignal="loaded" />);
    await tick();
    expect(ring(70)).toBeVisible();
    expect(agentSessionInfo).toHaveBeenCalledTimes(2);
  });

  it("色段与图例同色同序，切换模型时按新总容量计算", async () => {
    const context = {
      used: 96100, total: 512000, usagePct: 19,
      messageTokens: 81300, toolDefinitionsTokens: 9800, systemPromptTokens: 1400,
      usageCategories: [{ label: "Skills", tokens: 3000, detail: "70 skills" }, { label: "Workflows", tokens: 500, detail: "2 workflows" }, { label: "MCP servers", tokens: 100, detail: "3 servers" }],
    };
    vi.mocked(agentSessionInfo).mockResolvedValue({ context } as never);
    const view = render(<ContextUsagePill sessionId="a" onRefreshSignal="model-a" />);
    await tick();
    fireEvent.click(ring(19));
    await tick();
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("18.8%已使用 96.1K / 512.0K");
    expect(dialog).toHaveTextContent("技能");
    expect(dialog).not.toHaveTextContent("技能与工作流");
    expect(dialog).toHaveTextContent("平均缓存命中率80.0%");
    expect(dialog).not.toHaveTextContent("70 skills");
    expect(dialog).not.toHaveTextContent("3 servers");
    expect(dialog.querySelector(".context-usage__color--other")).toBeNull();
    const segments = dialog.querySelectorAll<HTMLElement>(".context-usage__bar-segment");
    const swatches = dialog.querySelectorAll(".context-usage__swatch");
    const tokens = [1400, 9800, 81300, 100, 3500];
    expect(segments).toHaveLength(tokens.length);
    segments.forEach((segment, index) => {
      expect(segment).toHaveClass(swatches[index].classList[1]);
      expect(parseFloat(segment.style.width)).toBeCloseTo((tokens[index] / context.total) * 100, 8);
    });
    expect(screen.getByText("15.9%")).toBeVisible();
    expect(screen.getByText("<0.1%")).toBeVisible();

    const total = 256000;
    vi.mocked(agentSessionInfo).mockResolvedValue({ context: { ...context, total, usagePct: 38 } } as never);
    view.rerender(<ContextUsagePill sessionId="a" onRefreshSignal="model-b" />);
    await tick();
    expect(dialog).toHaveTextContent("37.5%已使用 96.1K / 256.0K");
    expect(screen.getByText("31.8%")).toBeVisible();
    expect(parseFloat(segments[2].style.width)).toBeCloseTo((context.messageTokens / total) * 100, 8);
  });

  it("弹层用量接口慢不会阻塞容量刷新，弹层打开时也持续同步", async () => {
    vi.mocked(agentSessionUsage).mockReturnValue(new Promise(() => {}));
    render(<ContextUsagePill sessionId="a" />);
    await tick();
    fireEvent.click(ring(30));
    await tick();
    vi.mocked(agentSessionInfo).mockResolvedValue(snapshot(90) as never);
    await tick(3_000);
    expect(ring(90)).toBeVisible();
    expect(screen.getByRole("dialog")).toHaveTextContent("90%已使用 90.0K / 100.0K");
    expect(agentSessionUsage).toHaveBeenCalledTimes(1);
  });

  it("慢请求不并发堆积，并在请求期间收到完成信号后补读最终值", async () => {
    let finish!: (value: never) => void;
    vi.mocked(agentSessionInfo).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const view = render(<ContextUsagePill sessionId="a" active />);
    await tick(9_000);
    expect(agentSessionInfo).toHaveBeenCalledTimes(1);
    view.rerender(<ContextUsagePill sessionId="a" active={false} />);
    vi.mocked(agentSessionInfo).mockResolvedValue(snapshot(95) as never);
    await act(async () => finish(snapshot(40) as never));
    await tick();
    expect(ring(95)).toBeVisible();
    expect(agentSessionInfo).toHaveBeenCalledTimes(2);
  });

  it("窗口隐藏时暂停读取，恢复可见和重新聚焦时立即同步", async () => {
    let visibility = "visible";
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility as DocumentVisibilityState);
    render(<ContextUsagePill sessionId="a" active />);
    await tick();
    visibility = "hidden";
    fireEvent(document, new Event("visibilitychange"));
    await tick(9_000);
    expect(agentSessionInfo).toHaveBeenCalledTimes(1);
    vi.mocked(agentSessionInfo).mockResolvedValue(snapshot(88) as never);
    visibility = "visible";
    fireEvent(document, new Event("visibilitychange"));
    await tick();
    expect(ring(88)).toBeVisible();
    vi.mocked(agentSessionInfo).mockResolvedValue(snapshot(92) as never);
    fireEvent(window, new Event("focus"));
    await tick();
    expect(ring(92)).toBeVisible();
  });

  it("暂时失败保留已知容量并自动重试，未加载会话后续可恢复", async () => {
    vi.mocked(agentSessionInfo).mockResolvedValueOnce({} as never);
    render(<ContextUsagePill sessionId="a" active />);
    await tick();
    expect(screen.queryByRole("button")).toBeNull();
    await tick(3_000);
    expect(ring(30)).toBeVisible();
    vi.mocked(agentSessionInfo).mockRejectedValueOnce(new Error("temporarily unavailable"));
    await tick(3_000);
    expect(ring(30)).toBeVisible();
    vi.mocked(agentSessionInfo).mockResolvedValue(snapshot(65) as never);
    await tick(3_000);
    expect(ring(65)).toBeVisible();
  });

  it("切换会话和卸载会清理轮询与监听，迟到的响应也不会覆盖新会话", async () => {
    let finish!: (value: never) => void;
    vi.mocked(agentSessionInfo).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const view = render(<ContextUsagePill sessionId="a" active />);
    vi.mocked(agentSessionInfo).mockResolvedValue(snapshot(60) as never);
    view.rerender(<ContextUsagePill sessionId="b" active />);
    await tick();
    await act(async () => finish(snapshot(99) as never));
    expect(ring(60)).toBeVisible();
    await tick(3_000);
    expect(vi.mocked(agentSessionInfo).mock.calls.map(([id]) => id)).toEqual(["a", "b", "b"]);
    view.unmount();
    await tick(6_000);
    fireEvent(window, new Event("focus"));
    fireEvent(document, new Event("visibilitychange"));
    expect(agentSessionInfo).toHaveBeenCalledTimes(3);
  });
});
