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
