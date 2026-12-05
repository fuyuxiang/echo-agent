import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LoadingRow } from "../LoadingRow";

describe("LoadingRow", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("等待和生成回复共用一行状态，持续显示本轮用时", () => {
    const view = render(<LoadingRow startedAt={1_000} />);
    expect(screen.getByRole("status")).toHaveTextContent("正在请求模型");
    expect(screen.getByText("已用时 0 秒")).toBeVisible();
    expect(view.container.querySelector(".waiting-indicator")).toBeVisible();

    act(() => vi.advanceTimersByTime(30_000));
    expect(screen.getByRole("status")).toHaveTextContent("正在等待模型响应");
    expect(view.container).toHaveTextContent(/^正在等待模型响应已用时 30 秒$/);

    view.rerender(<LoadingRow startedAt={1_000} writing />);
    expect(screen.getByRole("status")).toHaveTextContent("正在生成回复");
    expect(screen.getByText("已用时 30 秒")).toBeVisible();
  });

  it("返回可见页面时按真实起始时间更新用时", () => {
    let visibility: DocumentVisibilityState = "visible";
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
    render(<LoadingRow startedAt={1_000} />);
    act(() => vi.advanceTimersByTime(3_000));
    visibility = "hidden";
    act(() => vi.advanceTimersByTime(60_000));
    expect(screen.getByText("已用时 3 秒")).toBeVisible();
    visibility = "visible";
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    expect(screen.getByText("已用时 1 分 3 秒")).toBeVisible();
  });

  it("卸载后清理计时器", () => {
    const view = render(<LoadingRow />);
    expect(vi.getTimerCount()).toBe(1);
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
