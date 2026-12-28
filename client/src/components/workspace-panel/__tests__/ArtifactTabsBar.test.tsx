import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { ArtifactTabsBar } from "../ArtifactTabsBar";
import type { UnifiedTab } from "@/lib/use-unified-tabs";

const tabs: UnifiedTab[] = ["a.md", "b.ts", "c.txt"].map((label, index) => ({ id: `tab-${index}`, kind: "file", label, viewWhenActive: "fileTree" }));
const start: UnifiedTab = { id: "surface:start", kind: "tool", label: "新标签页", viewWhenActive: "start" };

describe("ArtifactTabsBar", () => {
  beforeEach(() => { HTMLElement.prototype.scrollIntoView = vi.fn(); });
  afterEach(() => vi.unstubAllGlobals());

  function observeBarWidth() {
    let resize: (width: number) => void;
    vi.stubGlobal("ResizeObserver", class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(target: Element) {
        if (!target.classList.contains("artifact-tabs")) return;
        resize = width => act(() => {
          Object.defineProperty(target, "clientWidth", { configurable: true, value: width });
          this.callback([], this);
        });
      }
      disconnect() {}
      unobserve() {}
    });
    return (width: number) => resize(width);
  }

  function Fixture() {
    const [items, setItems] = useState(tabs);
    const [active, setActive] = useState(tabs[0].id);
    return <ArtifactTabsBar tabs={items} activeTabId={active} onSelect={setActive} onClose={(id) => setItems((current) => current.filter((tab) => tab.id !== id))} />;
  }

  it("空间不足时只保留完整标签，切换和关闭后仍聚焦当前标签，拉宽后恢复", () => {
    const resize = observeBarWidth();
    render(<Fixture />);
    const switcher = () => screen.queryByRole("button", { name: "所有标签页" });
    resize(384);
    expect(switcher()).toBeNull();
    resize(300);
    expect(screen.getAllByRole("tab")).toHaveLength(2);
    expect(switcher()).toBeVisible();
    resize(200);
    const first = screen.getByRole("tab", { name: "a.md" });
    first.focus();
    fireEvent.keyDown(first, { key: "End" });
    const last = screen.getByRole("tab");
    expect(last).toHaveAccessibleName("c.txt");
    expect(last).toHaveFocus();
    fireEvent.keyDown(last, { key: "Delete" });
    expect(screen.getByRole("tab", { name: "b.ts" })).toHaveFocus();
    resize(256);
    expect(screen.getAllByRole("tab")).toHaveLength(2);
    expect(switcher()).toBeNull();
  });

  it("折叠时列出所有标签并支持按路径搜索和选择", async () => {
    const resize = observeBarWidth();
    const onSelect = vi.fn();
    const items = [...tabs, { ...tabs[0], id: "other", filePath: "/nested/a.md" }];
    render(<ArtifactTabsBar tabs={items} activeTabId={tabs[0].id} onSelect={onSelect} onClose={vi.fn()} />);
    resize(200);
    fireEvent.click(screen.getByRole("button", { name: "所有标签页" }));
    const search = await screen.findByRole("combobox", { name: "搜索标签页" });
    expect(screen.getAllByRole("option")).toHaveLength(items.length);
    expect(screen.getByRole("option", { selected: true })).toHaveTextContent("a.md");
    fireEvent.change(search, { target: { value: "missing" } });
    expect(screen.getByText("没有匹配的标签页")).toBeVisible();
    fireEvent.change(search, { target: { value: "NESTED" } });
    fireEvent.click(screen.getByRole("option", { name: "a.md" }));
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("other");
  });

  it("拖到可见标签末尾时不跨过已折叠的标签", () => {
    const resize = observeBarWidth();
    const onReorder = vi.fn();
    render(<ArtifactTabsBar tabs={tabs} activeTabId={tabs[0].id} onSelect={vi.fn()} onClose={vi.fn()} onReorder={onReorder} />);
    resize(300);
    const first = screen.getByRole("tab", { name: "a.md" });
    fireEvent.pointerDown(first, { button: 0, pointerId: 1, clientX: 30 });
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 280 });
    fireEvent.pointerUp(window, { pointerId: 1, clientX: 280 });
    expect(onReorder).toHaveBeenCalledExactlyOnceWith(["tab-1", "tab-0", "tab-2"]);
  });

  it("箭头及 Home/End 切换标签并保留一个 tab stop", () => {
    render(<Fixture />);
    const first = screen.getByRole("tab", { name: /a.md/ });
    first.focus();
    fireEvent.keyDown(first, { key: "ArrowRight" });
    const second = screen.getByRole("tab", { name: /b.ts/ });
    expect(second).toHaveFocus();
    expect(second).toHaveAttribute("aria-selected", "true");
    expect(first).toHaveAttribute("tabindex", "-1");
    fireEvent.keyDown(second, { key: "End" });
    const last = screen.getByRole("tab", { name: /c.txt/ });
    expect(last).toHaveFocus();
    fireEvent.keyDown(last, { key: "ArrowRight" });
    expect(first).toHaveFocus();
    fireEvent.keyDown(first, { key: "Home" });
    expect(first).toHaveFocus();
  });

  it("Delete 关闭后焦点转移到相邻标签", () => {
    render(<Fixture />);
    const first = screen.getByRole("tab", { name: /a.md/ });
    first.focus();
    fireEvent.keyDown(first, { key: "Delete" });
    expect(screen.queryByRole("tab", { name: /a.md/ })).not.toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /b.ts/ })).toHaveFocus();
    expect(screen.getByRole("tab", { name: /b.ts/ })).toHaveAttribute("aria-selected", "true");
  });

  it("关闭按钮键盘事件不选中父标签", () => {
    const onSelect = vi.fn();
    render(<ArtifactTabsBar tabs={tabs} activeTabId={tabs[0].id} onSelect={onSelect} onClose={vi.fn()} />);
    const close = screen.getByRole("button", { name: "关闭标签 b.ts" });
    fireEvent.keyDown(close, { key: "Enter" });
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("聚焦关闭按钮激活后恢复相邻标签焦点", () => {
    render(<Fixture />);
    const close = screen.getByRole("button", { name: "关闭标签 a.md" });
    close.focus();
    fireEvent.click(close, { detail: 0 });
    expect(screen.getByRole("tab", { name: /b.ts/ })).toHaveFocus();
    expect(screen.getByRole("tab", { name: /b.ts/ })).toHaveAttribute("aria-selected", "true");
  });

  it.each(["click", "Delete"])("唯一的新标签页通过关闭操作返回工作区", action => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    const onCloseFixedTab = vi.fn();
    render(<ArtifactTabsBar tabs={[start]} activeTabId={start.id} fixedTabId={start.id}
      onSelect={onSelect} onClose={onClose} onCloseFixedTab={onCloseFixedTab} />);
    const close = screen.getByRole("button", { name: "关闭标签 新标签页" });
    if (action === "click") fireEvent.click(close);
    else fireEvent.keyDown(screen.getByRole("tab", { name: "新标签页" }), { key: "Delete" });
    expect(onCloseFixedTab).toHaveBeenCalledOnce();
    expect(onSelect).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it.each(["click", "Delete"])("%s 关闭新标签页后切换到相邻标签", action => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    const onCloseFixedTab = vi.fn();
    render(<ArtifactTabsBar tabs={[start, ...tabs]} activeTabId={start.id} fixedTabId={start.id}
      onSelect={onSelect} onClose={onClose} onCloseFixedTab={onCloseFixedTab} />);
    if (action === "click") fireEvent.click(screen.getByRole("button", { name: "关闭标签 新标签页" }));
    else fireEvent.keyDown(screen.getByRole("tab", { name: "新标签页" }), { key: "Delete" });
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(tabs[0].id);
    expect(screen.getByRole("tab", { name: "a.md" })).toHaveFocus();
    expect(onCloseFixedTab).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });
});
