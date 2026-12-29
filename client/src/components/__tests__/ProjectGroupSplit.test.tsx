import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ProjectGroupSplit } from "../ProjectGroupSplit";

let resize: (width: number) => void;
beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: ResizeObserverCallback) {
      resize = width => callback([{ contentRect: { width } } as ResizeObserverEntry], this as ResizeObserver);
    }
    observe() { resize(1192); }
    unobserve() {}
    disconnect() {}
  });
});
afterEach(() => vi.unstubAllGlobals());

const split = (enabled = true) => <ProjectGroupSplit enabled={enabled}>
  <textarea aria-label="任务" /><textarea aria-label="项目消息" />
</ProjectGroupSplit>;
const handle = () => screen.getByRole("separator", { name: "调整项目群宽度" });
function pointer(type: string, clientX: number, pointerId = 1) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(event, { pointerId, clientX, button: 0, buttons: type === "pointerup" ? 0 : 1 });
  fireEvent(type === "pointerdown" ? handle() : window, event);
}

it("拖动时保留两侧输入，松开后记住宽度，临时空间不足时保留主会话", () => {
  const view = render(split());
  expect(handle()).toHaveAttribute("aria-valuenow", "444");
  const inputs = screen.getAllByRole("textbox");
  inputs.forEach(input => fireEvent.change(input, { target: { value: "草稿" } }));
  inputs[1].focus();
  pointer("pointerdown", 996);
  pointer("pointermove", 882);
  expect(handle().parentElement!.style.getPropertyValue("--project-group-width")).toBe("558px");
  pointer("pointerup", 820, 2);
  expect(localStorage.getItem("project-group-width")).toBeNull();
  pointer("pointerup", 874);
  expect(inputs[1]).toHaveFocus();
  expect(handle()).toHaveAttribute("aria-valuenow", "566");
  act(() => resize(900));
  expect(handle()).toHaveAttribute("aria-valuenow", "420");
  expect(localStorage.getItem("project-group-width")).toBe("566");
  act(() => resize(1192));
  expect(handle()).toHaveAttribute("aria-valuenow", "566");
  inputs.forEach(input => expect(input).toHaveValue("草稿"));
  view.unmount();
  render(split());
  expect(handle()).toHaveAttribute("aria-valuenow", "566");
});

it("键盘调宽受上下限约束，展开或抽屉模式取消拖动并保留此前的宽度", () => {
  const view = render(split());
  const key = (key: string) => fireEvent.keyDown(handle(), { key });
  key("End");
  expect(handle()).toHaveAttribute("aria-valuenow", "712");
  key("Home");
  key("ArrowLeft");
  expect(handle()).toHaveAttribute("aria-valuenow", "464");
  key("ArrowRight");
  pointer("pointerdown", 996);
  pointer("pointermove", 1200);
  expect(handle()).toHaveAttribute("aria-valuenow", "340");
  key("Escape");
  expect(handle()).toHaveAttribute("aria-valuenow", "444");
  pointer("pointerdown", 996);
  pointer("pointermove", 819);
  view.rerender(split(false));
  expect(screen.queryByRole("separator")).toBeNull();
  pointer("pointerup", 819);
  view.rerender(split());
  expect(handle()).toHaveAttribute("aria-valuenow", "444");
  key("End");
  fireEvent.doubleClick(handle());
  expect(handle()).toHaveAttribute("aria-valuenow", "444");
});
