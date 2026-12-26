import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { isTauri, invoke } from "@tauri-apps/api/core";
import mermaid from "mermaid";
import { Markdown } from "../Markdown";
import { MarkdownPreMermaid } from "../MarkdownPreMermaid";
import { normalizeStandaloneMermaidSvg } from "../mermaid-svg";

const graph = "flowchart LR\nA-->B";
const svg = '<svg viewBox="0 0 2400 400" xmlns="http://www.w3.org/2000/svg"></svg>';
const standaloneSvg = normalizeStandaloneMermaidSvg(svg);

vi.mock("mermaid", () => ({
  default: {
    mermaidAPI: {
      defaultConfig: { secure: ["secure", "securityLevel", "maxEdges"] },
      getConfig: vi.fn(() => ({ secure: ["securityLevel"] })),
    },
    initialize: vi.fn(),
    render: vi.fn(async () => ({ svg })),
  },
}));

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: vi.fn(() => false),
  invoke: vi.fn(),
}));

describe("Mermaid 图表预览", () => {
  const originalCreate = Object.getOwnPropertyDescriptor(URL, "createObjectURL");
  const originalRevoke = Object.getOwnPropertyDescriptor(URL, "revokeObjectURL");

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isTauri).mockReturnValue(false);
    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: vi.fn(() => "blob:diagram") });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: vi.fn() });
    // jsdom has no layout; provide a measurable preview viewport.
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("md-image-preview__stage") ? 800 : 0;
    });
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("md-image-preview__stage") ? 600 : 0;
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    if (originalCreate) Object.defineProperty(URL, "createObjectURL", originalCreate);
    else Reflect.deleteProperty(URL, "createObjectURL");
    if (originalRevoke) Object.defineProperty(URL, "revokeObjectURL", originalRevoke);
    else Reflect.deleteProperty(URL, "revokeObjectURL");
  });

  it("单击图表可在应用内预览，并以原始逻辑尺寸查看宽图", async () => {
    render(<MarkdownPreMermaid content={graph} />);
    const trigger = await screen.findByRole("button", { name: "放大预览图表" }, { timeout: 5000 });
    fireEvent.click(trigger);

    const dialog = screen.getByRole("dialog", { name: "图表预览" });
    const image = within(dialog).getByRole("img");
    expect(image).toHaveAttribute("src", "blob:diagram");
    expect(dialog.querySelector("svg")).toBeNull();

    fireEvent.click(within(dialog).getByRole("button", { name: "原始大小" }));
    expect(image).toHaveStyle({ width: "2400px", height: "400px" });
    fireEvent.click(within(dialog).getByRole("button", { name: "放大图片" }));
    expect(image).toHaveStyle({ width: "3000px", height: "500px" });
    fireEvent.click(within(dialog).getByRole("button", { name: "适应窗口" }));
    expect(within(dialog).getByRole("button", { name: "适应窗口" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "图表预览" })).toBeNull();
    expect(document.activeElement).toBe(trigger);

    fireEvent.click(screen.getByRole("button", { name: "放大" }));
    expect(screen.getByRole("dialog", { name: "图表预览" })).toBeInTheDocument();
  });

  it("保留宿主提供的预览回调", async () => {
    const onPreviewMermaid = vi.fn();
    render(<MarkdownPreMermaid content={graph} onPreviewMermaid={onPreviewMermaid} />);
    await screen.findByRole("button", { name: "放大预览图表" }, { timeout: 5000 });
    fireEvent.click(screen.getByRole("button", { name: "放大" }));
    expect(onPreviewMermaid).toHaveBeenCalledWith(standaloneSvg, graph);
    expect(screen.queryByRole("dialog", { name: "图表预览" })).toBeNull();
  });

  it("渲染失败时说明源码只读和重新生成方式，并可通过新内容恢复", async () => {
    vi.mocked(mermaid.render).mockRejectedValueOnce(new Error("parse error"));
    const invalid = "flowchart LR\n A[";
    const { container, rerender } = render(<MarkdownPreMermaid content={invalid} />);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("已保留只读源码");
    expect(alert).toHaveTextContent("让助手修正后重新生成图表");
    expect(container.querySelector(".md-mermaid-source code")?.textContent).toBe(invalid);
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button", { name: "下载" })).toBeNull();

    rerender(<MarkdownPreMermaid content={graph} />);
    await screen.findByRole("button", { name: "放大预览图表" }, { timeout: 5000 });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("图表源码更新时先撤掉旧预览和下载，新图只使用当前源码", async () => {
    const preview = vi.fn();
    const download = vi.fn();
    const latest = "flowchart TB\nA-->C";
    const fresh = svg.replace("2400 400", "1200 600");
    const { rerender } = render(<MarkdownPreMermaid content={graph} onPreviewMermaid={preview} onDownloadMermaid={download} />);
    expect(await screen.findByRole("button", { name: "下载" })).toBeVisible();
    type MermaidResult = Awaited<ReturnType<typeof mermaid.render>>;
    let finish!: (value: MermaidResult) => void;
    const pending = new Promise<MermaidResult>(resolve => { finish = resolve; });
    vi.mocked(mermaid.render).mockReturnValueOnce(pending);
    try {
      rerender(<MarkdownPreMermaid content={latest} theme="dark" onPreviewMermaid={preview} onDownloadMermaid={download} />);
      expect(await screen.findByText("正在渲染图表…")).toBeVisible();
      expect(screen.queryByRole("button", { name: "下载" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "放大" })).not.toBeInTheDocument();
      await waitFor(() => expect(mermaid.render).toHaveBeenCalledTimes(2));
    } finally {
      await act(async () => { finish({ svg: fresh, diagramType: "flowchart-v2" }); });
    }
    fireEvent.click(await screen.findByRole("button", { name: "放大" }));
    fireEvent.click(await screen.findByRole("button", { name: "下载" }));
    const currentSvg = normalizeStandaloneMermaidSvg(fresh);
    expect(preview).toHaveBeenCalledExactlyOnceWith(currentSvg, latest);
    expect(download).toHaveBeenCalledExactlyOnceWith(currentSvg, latest);
  });

  it("旧图的保存状态和结果不会显示到新图", async () => {
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const download = vi.fn(() => pending);
    const latest = "flowchart LR\nA-->C";
    const { rerender } = render(<MarkdownPreMermaid content={graph} onDownloadMermaid={download} />);
    try {
      fireEvent.click(await screen.findByRole("button", { name: "下载" }));
      expect(download).toHaveBeenCalledWith(standaloneSvg, graph);
      rerender(<MarkdownPreMermaid content={latest} onDownloadMermaid={download} />);
      await waitFor(() => expect(mermaid.render).toHaveBeenCalledTimes(2));
      expect(await screen.findByTitle("下载 SVG")).toHaveTextContent("下载");
      expect(screen.getByTitle("下载 SVG")).toBeDisabled();
    } finally {
      await act(async () => { finish(); });
    }
    expect(screen.queryByText("已提交下载")).not.toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "下载" })).toBeEnabled();
  });

  it("真实 Markdown 更换主题和图表时仍按顺序等待原生保存", async () => {
    vi.mocked(isTauri).mockReturnValue(true);
    let finish!: (value: string) => void;
    const pending = new Promise<string>(resolve => { finish = resolve; });
    vi.mocked(invoke).mockReturnValueOnce(pending).mockResolvedValue("/tmp/current-diagram.svg");
    const latest = "flowchart TB\nA-->C";
    const fresh = svg.replace("2400 400", "1200 600");
    const markdown = (code: string) => ["```mermaid", code, "```"].join("\n");
    const { rerender } = render(<Markdown>{markdown(graph)}</Markdown>);
    try {
      fireEvent.click(await screen.findByRole("button", { name: "下载" }));
      expect(invoke).toHaveBeenCalledExactlyOnceWith("export_text_file", {
        suggestedName: "diagram.svg", extension: "svg", content: standaloneSvg,
      });
      vi.mocked(mermaid.render).mockResolvedValueOnce({ svg: fresh, diagramType: "flowchart-v2" });
      rerender(<Markdown theme="dark">{markdown(latest)}</Markdown>);
      const download = await screen.findByRole("button", { name: "下载" });
      fireEvent.click(download);
      expect(invoke).toHaveBeenCalledTimes(1);
      expect(download).toBeDisabled();
    } finally {
      await act(async () => { finish("/tmp/previous-diagram.svg"); });
    }
    expect(screen.queryByText(/previous-diagram/)).not.toBeInTheDocument();
    const download = await screen.findByRole("button", { name: "下载" });
    expect(download).toBeEnabled();
    fireEvent.click(download);
    expect(invoke).toHaveBeenLastCalledWith("export_text_file", {
      suggestedName: "diagram.svg", extension: "svg", content: normalizeStandaloneMermaidSvg(fresh),
    });
    expect(await screen.findByRole("status")).toHaveTextContent("已保存：/tmp/current-diagram.svg");
  });

  it("为独立 SVG 禁用 HTML 标签并固定中文字体，避免节点文字按不同字体计算宽度", async () => {
    render(<MarkdownPreMermaid content={graph} />);
    await screen.findByRole("button", { name: "放大预览图表" }, { timeout: 5000 });
    expect(mermaid.initialize).toHaveBeenCalledWith(expect.objectContaining({
      securityLevel: "strict",
      htmlLabels: false,
      fontFamily: expect.stringContaining("PingFang SC"),
      secure: expect.arrayContaining(["securityLevel", "htmlLabels", "fontFamily"]),
    }));
  });

  it("桌面端下载打开原生保存对话框，并显示实际保存结果", async () => {
    vi.mocked(isTauri).mockReturnValue(true);
    vi.mocked(invoke).mockResolvedValue("/tmp/diagram.svg");
    render(<MarkdownPreMermaid content={graph} />);
    fireEvent.click(await screen.findByRole("button", { name: "下载" }));

    await waitFor(() => expect(invoke).toHaveBeenCalledWith("export_text_file", {
      suggestedName: "diagram.svg",
      extension: "svg",
      content: standaloneSvg,
    }));
    expect(await screen.findByRole("status")).toHaveTextContent("已保存：/tmp/diagram.svg");
  });

  it("保存被取消或失败时明确反馈", async () => {
    vi.mocked(isTauri).mockReturnValue(true);
    vi.mocked(invoke).mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("磁盘不可写"));
    render(<MarkdownPreMermaid content={graph} />);
    const download = await screen.findByRole("button", { name: "下载" });
    fireEvent.click(download);
    expect(await screen.findByRole("status")).toHaveTextContent("已取消保存");
    fireEvent.click(download);
    expect(await screen.findByRole("status")).toHaveTextContent("下载失败：磁盘不可写");
  });

  it("浏览器端下载在链接加入页面后触发，并延后释放 Blob 地址", async () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      expect(document.body.contains(this)).toBe(true);
      expect(this.download).toBe("diagram.svg");
    });
    try {
      render(<MarkdownPreMermaid content={graph} />);
      fireEvent.click(await screen.findByRole("button", { name: "下载" }));
      expect(await screen.findByRole("status")).toHaveTextContent("已发起下载");
      expect(click).toHaveBeenCalledOnce();
      expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    } finally {
      click.mockRestore();
    }
  });
});
