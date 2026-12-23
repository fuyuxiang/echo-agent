import { useLayoutEffect, useRef } from "react";
import { act, render, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { OfficePreview } from "@/lib/office-preview";
import OfficePage from "../office/OfficePage";

const page = { label: "第 1 页", width: 595, height: 842, text: "" };

function pdfWithRenderer(renderPdf: OfficePreview["renderPdf"]): OfficePreview {
  return {
    kind: "pdf",
    pages: [page],
    notes: [],
    pageVisual: async () => page,
    pageText: async () => "",
    renderPdf,
    dispose() {},
  };
}

it("never marks a new PDF zoom as painted before that render completes", async () => {
  let finishZoom!: () => void;
  const renderPdf = vi.fn()
    .mockResolvedValueOnce(undefined)
    .mockImplementation(() => new Promise<void>(resolve => { finishZoom = resolve; }));
  const model = pdfWithRenderer(renderPdf);
  const onLayout = vi.fn();
  function Probe({ width }: { width: number }) {
    const container = useRef<HTMLDivElement>(null);
    useLayoutEffect(() => {
      onLayout(container.current?.querySelector(".office-page")?.getAttribute("data-page-rendered"));
    }, [width]);
    return <div ref={container}><OfficePage model={model} index={0} width={width} /></div>;
  }

  const view = render(<Probe width={595} />);
  const painted = () => view.container.querySelector(".office-page")?.getAttribute("data-page-rendered");
  await waitFor(() => expect(painted()).toBe("true"));
  view.rerender(<Probe width={476} />);
  expect(onLayout).toHaveBeenLastCalledWith("false");
  await waitFor(() => expect(renderPdf).toHaveBeenCalledTimes(2));
  expect(painted()).toBe("false");
  finishZoom();
  await waitFor(() => expect(painted()).toBe("true"));
});

it("paints a smaller PDF canvas after the previous zoom returned a rendering error", async () => {
  const renderPdf = vi.fn()
    .mockRejectedValueOnce(new Error("页面尺寸过大"))
    .mockResolvedValue(undefined);
  const model = pdfWithRenderer(renderPdf);
  const view = render(<OfficePage model={model} index={0} width={1487.5} />);
  expect(await view.findByRole("alert")).toHaveTextContent("页面尺寸过大");
  view.rerender(<OfficePage model={model} index={0} width={476} />);
  await waitFor(() => expect(renderPdf).toHaveBeenCalledTimes(2));
  expect(renderPdf.mock.calls[1]?.[1]).toBeInstanceOf(HTMLCanvasElement);
  expect(renderPdf.mock.calls[1]?.[2]).toBe(476);
  await waitFor(() => expect(view.container.querySelector(".office-page")).toHaveAttribute("data-page-rendered", "true"));
  expect(view.queryByRole("alert")).toBeNull();
});

it("repaints a PDF at the new pixel ratio when display scaling changes without a width change", async () => {
  let ratio = 1, resolutionChange: (() => void) | undefined;
  const originalRatio = Object.getOwnPropertyDescriptor(window, "devicePixelRatio");
  const media = vi.spyOn(window, "matchMedia").mockImplementation(() => ({
    addEventListener: (_type: string, callback: () => void) => { resolutionChange = callback; },
    removeEventListener: vi.fn(),
  }) as unknown as MediaQueryList);
  Object.defineProperty(window, "devicePixelRatio", { configurable: true, get: () => ratio });
  try {
    const renderPdf = vi.fn(async (_index: number, _canvas: HTMLCanvasElement, _width: number) => undefined);
    render(<OfficePage model={pdfWithRenderer(renderPdf)} index={0} width={595} />);
    await waitFor(() => expect(renderPdf).toHaveBeenCalledTimes(1));
    expect(renderPdf.mock.calls[0]?.[2]).toBe(595);
    ratio = 2;
    act(() => resolutionChange?.());
    await waitFor(() => expect(renderPdf).toHaveBeenCalledTimes(2));
    expect(renderPdf.mock.calls[1]?.[2]).toBe(1190);
  } finally {
    media.mockRestore();
    if (originalRatio) Object.defineProperty(window, "devicePixelRatio", originalRatio);
    else delete (window as { devicePixelRatio?: number }).devicePixelRatio;
  }
});

it("shares the display listener and recovers a missed resolution event on focus", async () => {
  const remove = vi.fn();
  const media = vi.spyOn(window, "matchMedia").mockImplementation(() => ({
    addEventListener: vi.fn(), removeEventListener: remove,
  }) as unknown as MediaQueryList);
  vi.stubGlobal("devicePixelRatio", 1);
  try {
    const renderPdf = vi.fn(async (_index: number, _canvas: HTMLCanvasElement, _width: number) => undefined);
    const model = pdfWithRenderer(renderPdf);
    const view = render(<><OfficePage model={model} index={0} width={595} /><OfficePage model={model} index={0} width={116} thumbnail /></>);
    await waitFor(() => expect(renderPdf).toHaveBeenCalledTimes(2));
    expect(media).toHaveBeenCalledTimes(1);
    vi.stubGlobal("devicePixelRatio", 2);
    act(() => { window.dispatchEvent(new Event("focus")); });
    await waitFor(() => expect(renderPdf).toHaveBeenCalledTimes(4));
    expect(renderPdf.mock.calls.slice(2).map(call => call[2])).toEqual([1190, 232]);
    expect(media).toHaveBeenCalledTimes(2);
    expect(media).toHaveBeenLastCalledWith("(resolution: 2dppx)");
    view.unmount();
    expect(remove).toHaveBeenCalledTimes(2);
  } finally {
    media.mockRestore();
    vi.unstubAllGlobals();
  }
});

it("bounds thumbnail concurrency, skips cancelled work and never queues the main page", async () => {
  const pending = new Map<number, () => void>();
  const started: number[] = [];
  const model = pdfWithRenderer(async (index, _canvas, _width, signal) => {
    started.push(index);
    if (index === 0) return;
    await new Promise<void>(resolve => {
      pending.set(index, resolve);
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
  });
  model.pages = Array(5).fill(page);
  const pages = (indices: number[]) => <>
    {indices.map(index => <OfficePage key={index} model={model} index={index} width={116} thumbnail />)}
    <OfficePage model={model} index={0} width={595} />
  </>;
  const view = render(pages([1, 2, 3, 4]));
  await waitFor(() => expect(started).toEqual([1, 2, 0]));
  view.rerender(pages([1, 2, 4]));
  await act(async () => pending.get(1)!());
  expect(started).toEqual([1, 2, 0, 4]);
  view.unmount();
});

it("detects a silent DPR change once and suspends the shared fallback when hidden or unmounted", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("devicePixelRatio", 1);
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const renderPdf = vi.fn(async () => undefined);
  const model = pdfWithRenderer(renderPdf);
  const view = render(<><OfficePage model={model} index={0} width={595} /><OfficePage model={model} index={0} width={116} thumbnail /></>);
  try {
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(renderPdf).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(1);
    vi.stubGlobal("devicePixelRatio", 1.5);
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(renderPdf).toHaveBeenCalledTimes(4);
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(renderPdf).toHaveBeenCalledTimes(4);
    hidden.mockReturnValue(true);
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(vi.getTimerCount()).toBe(0);
    hidden.mockReturnValue(false);
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(vi.getTimerCount()).toBe(1);
  } finally {
    view.unmount();
    hidden.mockRestore();
    vi.unstubAllGlobals();
    const timers = vi.getTimerCount();
    vi.useRealTimers();
    expect(timers).toBe(0);
  }
});
