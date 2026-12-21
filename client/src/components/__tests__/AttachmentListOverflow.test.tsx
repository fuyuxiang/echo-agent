import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { AttachmentList } from "../AttachmentList";

class ResizeObserverMock {
  static instances: ResizeObserverMock[] = [];
  readonly targets = new Set<Element>();

  constructor(private readonly callback: ResizeObserverCallback) {
    ResizeObserverMock.instances.push(this);
  }

  observe = (target: Element) => { this.targets.add(target); };
  unobserve = (target: Element) => { this.targets.delete(target); };
  disconnect = () => { this.targets.clear(); };
  trigger() { this.callback([], this as unknown as ResizeObserver); }
}

const ITEM_WIDTH = 120;
const paths = ["/draft/one.txt", "/draft/two.txt", "/draft/three.txt"];
let availableWidth = 0;
let savedClientWidth: PropertyDescriptor | undefined;

function resizeTo(width: number) {
  availableWidth = width;
  for (const observer of ResizeObserverMock.instances) act(() => observer.trigger());
}

beforeEach(() => {
  availableWidth = 0;
  ResizeObserverMock.instances = [];
  vi.stubGlobal("ResizeObserver", ResizeObserverMock);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const item = this.classList.contains("composer-attachments__item") || this.classList.contains("msg__attachment-item");
    const width = item ? ITEM_WIDTH : 0;
    return { x: 0, y: 0, top: 0, left: 0, right: width, bottom: 0, width, height: 0, toJSON: () => ({}) } as DOMRect;
  });
  savedClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get(this: HTMLElement) {
      return this.classList.contains("composer-attachments") || this.classList.contains("msg__attachments")
        ? availableWidth : 0;
    },
  });
});

afterEach(() => {
  if (savedClientWidth) Object.defineProperty(HTMLElement.prototype, "clientWidth", savedClientWidth);
  else Reflect.deleteProperty(HTMLElement.prototype, "clientWidth");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("AttachmentList draft overflow", () => {
  it("only offers expansion when chips overflow, and collapses again when they fit", () => {
    availableWidth = 500;
    render(<AttachmentList paths={paths} />);
    const list = screen.getByRole("list", { name: "待发送附件" });
    expect(screen.queryByRole("button", { name: "附件 3" })).toBeNull();
    expect(list).not.toHaveClass("composer-attachments--expanded");

    resizeTo(250);
    const toggle = screen.getByRole("button", { name: "附件 3" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveAttribute("data-tip", "展开全部 3 个附件");

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(toggle).toHaveAttribute("data-tip", "收起为一行");
    expect(list).toHaveClass("composer-attachments--expanded");

    resizeTo(500);
    expect(screen.queryByRole("button", { name: "附件 3" })).toBeNull();
    expect(list).not.toHaveClass("composer-attachments--expanded");
  });

  it("does not measure or observe history message attachments", () => {
    availableWidth = 100;
    render(<AttachmentList paths={paths} variant="message" />);
    expect(ResizeObserverMock.instances).toHaveLength(0);
    expect(document.querySelector(".composer-attachments__toggle")).toBeNull();
    expect(screen.getByRole("list", { name: "附件" })).not.toHaveClass("composer-attachments--expanded");
  });
});