import { pptxParts } from "@/lib/__tests__/pptx-parts";
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { FilePreview } from "../FilePreview";
import { makeDocZipReader, readZipFromBase64 } from "@/lib/zip-reader";

// FilePreview owns routing; rendering/layout is exercised by OfficeWorkbench
// tests and the browser review with real binary documents.
vi.mock("../office/OfficeWorkbench", () => ({ default: ({ filename, content }: { filename: string; content: string }) =>
  <section aria-label={`${filename} 文档工作台`} data-content={content} /> }));

describe("FilePreview", () => {
  it("markdown 渲染文件名 + Markdown 标签 + 正文", () => {
    render(<FilePreview filename="readme.md" content="# 标题" />);
    expect(screen.getByText("readme.md")).toBeInTheDocument();
    expect(screen.getByText("Markdown")).toBeInTheDocument();
    expect(screen.getByText("标题")).toBeInTheDocument();
  });

  it("Markdown 文件复制保留原始语法", async () => {
    const onCopyText = vi.fn(async () => true);
    render(<FilePreview filename="readme.md" content={"# 标题\n\n- 交付结果"} onCopyText={onCopyText} />);
    fireEvent.click(screen.getByRole("button", { name: "复制 Markdown 内容" }));
    expect(await screen.findByText("已复制")).toBeInTheDocument();
    expect(onCopyText).toHaveBeenCalledWith("# 标题\n\n- 交付结果");
  });

  it.each([
    ["readme.md", "# 标题", "复制 Markdown 内容"],
    ["notes.txt", "纯文本内容", "复制内容"],
    ["script.ts", "const value = 1;", "复制内容"],
    ["pic.png", "data:image/png;base64,xxx", null],
    ["song.mp3", "data:audio/mp3;base64,xxx", null],
    ["clip.mp4", "data:video/mp4;base64,xxx", null],
    ["archive.zip", "", null],
  ])("%s 的侧边预览使用统一工具栏", (filename, content, copyLabel) => {
    const onReload = vi.fn();
    render(<FilePreview filename={filename} content={content} compactHeader fileActions={[]} onReload={onReload} />);
    const toolbar = within(screen.getByRole("toolbar", { name: "文件查看工具" }));
    expect(toolbar.queryByText(filename)).not.toBeInTheDocument();
    expect(toolbar.queryAllByRole("button", { name: /复制.*内容/ })).toHaveLength(copyLabel ? 1 : 0);
    if (copyLabel) expect(toolbar.getByRole("button", { name: copyLabel })).toBeEnabled();
    fireEvent.click(toolbar.getByRole("button", { name: "更多文件操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "重新读取文件" }));
    expect(onReload).toHaveBeenCalledOnce();
  });

  it("image 渲染 <img>", () => {
    render(<FilePreview filename="pic.png" content="data:image/png;base64,xxx" />);
    const img = screen.getByAltText("pic.png") as HTMLImageElement;
    expect(img.src).toContain("data:image/png;base64,xxx");
  });

  it.each([
    ["app.tsx", "tsx", "const x = <div />;", ".hljs-keyword", "const"],
    ["landscape.py", "python", "# Preview\ndef draw():\n    return 1\n", ".hljs-comment", "# Preview"],
    ["site.html", "html", '<img src="preview.png">', ".hljs-name", "img"],
    ["style.css", "css", ".preview { color: red; }", ".hljs-attribute", "color"],
    ["settings.json", "json", '{"count": 42}', ".hljs-number", "42"],
    ["script.cjs", "javascript", 'const label = "Preview";', ".hljs-string", '"Preview"'],
    ["schema.proto", "protobuf", "message Preview { string label = 1; }", ".hljs-title", "Preview"],
  ])("%s 保留原文并按语言高亮", (filename, language, content, selector, token) => {
    const { container } = render(<FilePreview filename={filename} content={content} />);
    expect(screen.getByText(language)).toBeInTheDocument();
    const code = container.querySelector("pre code");
    expect(code?.textContent).toBe(content);
    expect(code?.querySelector(selector)?.textContent).toBe(token);
    expect(code?.querySelector("img")).toBeNull();
    expect(screen.getByRole("button", { name: "复制内容" })).toBeInTheDocument();
  });

  it("复制高亮代码时保留缩进和换行", async () => {
    const content = 'def draw():\r\n\treturn "<img>"\r\n';
    const onCopyText = vi.fn();
    render(<FilePreview filename="landscape.py" content={content} onCopyText={onCopyText} />);
    fireEvent.click(screen.getByRole("button", { name: "复制内容" }));
    expect(await screen.findByText("已复制")).toBeInTheDocument();
    expect(onCopyText).toHaveBeenCalledWith(content);
  });

  it("复制按钮回调 onCopyText 并切换文案", async () => {
    const onCopyText = vi.fn();
    render(
      <FilePreview filename="a.txt" content="hello" onCopyText={onCopyText} />,
    );
    const btn = screen.getByRole("button", { name: "复制内容" });
    fireEvent.click(btn);
    expect(onCopyText).toHaveBeenCalledWith("hello");
    expect(await screen.findByText("已复制")).toBeInTheDocument();
  });

  it("普通文本显示可读类型名称", () => {
    const content = "const x = 1;";
    const { container } = render(<FilePreview filename="notes.txt" content={content} />);
    expect(screen.getByText("纯文本")).toBeInTheDocument();
    expect(screen.getByText(content)).toBeInTheDocument();
    expect(container.querySelector("pre code span")).toBeNull();
  });

  it("audio 渲染 HTML5 <audio>", () => {
    render(<FilePreview filename="song.mp3" content="data:audio/mp3;base64,xxx" />);
    const audio = document.querySelector("audio") as HTMLAudioElement;
    expect(audio).not.toBeNull();
    expect(audio.getAttribute("src")).toContain("data:audio/mp3");
    expect(audio.hasAttribute("controls")).toBe(true);
  });

  it("video 渲染 HTML5 <video>", () => {
    render(<FilePreview filename="clip.mp4" content="data:video/mp4;base64,xxx" />);
    const video = document.querySelector("video") as HTMLVideoElement;
    expect(video).not.toBeNull();
    expect(video.getAttribute("src")).toContain("data:video/mp4");
    expect(video.hasAttribute("controls")).toBe(true);
  });

  it("audio/video 不走 binary 占位", () => {
    render(<FilePreview filename="song.mp3" content="x" />);
    expect(screen.queryByText(/暂不支持内嵌预览/)).toBeNull();
  });

  it("pdf 将原始二进制交给统一工作台", async () => {
    render(<FilePreview filename="doc.pdf" content="data:application/pdf;base64,xxx" />);
    expect(await screen.findByRole("region", { name: "doc.pdf 文档工作台" }))
      .toHaveAttribute("data-content", "data:application/pdf;base64,xxx");
  });

  it("pdf 不走 binary 占位", () => {
    render(<FilePreview filename="doc.pdf" content="x" />);
    expect(screen.queryByText(/暂不支持内嵌预览/)).toBeNull();
  });

  // ---------- 文档预览(docx/pptx/sheet)----------
  it("解析器异常不会使会话崩溃，仍可打开原件", () => {
    render(<FilePreview filename="broken.docx" content="binary" docExtractor={() => { throw new Error("损坏的压缩包"); }} />);
    expect(screen.getByText(/请用系统应用打开原件/)).toBeInTheDocument();
  });

  it("超出稀疏表格预览限制时展示降级提示", () => {
    render(<FilePreview filename="large.xlsx" content="binary" docExtractor={() => ({
      listEntries: () => ["xl/worksheets/sheet1.xml"],
      readText: path => path.endsWith("sheet1.xml") ? '<row r="999999999"><c r="A999999999"><v>42</v></c></row>' : null,
    })} />);
    expect(screen.getByText(/请用系统应用打开原件/)).toBeInTheDocument();
  });

  it.each(["report.docx", "deck.pptx", "data.xlsx"])("%s 默认进入版式预览工作台", async filename => {
    render(<FilePreview filename={filename} content="binary" />);
    expect(await screen.findByRole("region", { name: `${filename} 文档工作台` })).toHaveAttribute("data-content", "binary");
  });

  it("docx 有 docExtractor 时渲染提取的段落文本", () => {
    const zip = {
      readText: () => `<w:p><w:r><w:t>第一段</w:t></w:r></w:p>`,
      listEntries: () => ["word/document.xml"],
    };
    render(
      <FilePreview
        filename="report.docx"
        content="binary"
        docExtractor={() => zip}
      />,
    );
    expect(screen.getByText("第一段")).toBeInTheDocument();
  });

  it("pptx 有 docExtractor 时渲染幻灯片文本", () => {
    const parts = pptxParts("幻灯片标题");
    const zip = {
      readText: (path: string) => parts.find(p => p.name === path)?.xml ?? null,
      listEntries: () => parts.map(p => p.name),
    };
    render(
      <FilePreview
        filename="deck.pptx"
        content="binary"
        docExtractor={() => zip}
      />,
    );
    expect(screen.getByText("幻灯片标题")).toBeInTheDocument();
  });

  it("sheet 有 docExtractor 时渲染表格(<table>)", () => {
    const zip = {
      readText: (p: string) =>
        p.includes("sharedStrings")
          ? `<sst><si><t>姓名</t></si></sst>`
          : `<worksheet><row><c t="s"><v>0</v></c></row></worksheet>`,
      listEntries: () => ["xl/sharedStrings.xml", "xl/worksheets/sheet1.xml"],
    };
    render(
      <FilePreview
        filename="data.xlsx"
        content="binary"
        docExtractor={() => zip}
      />,
    );
    expect(screen.getByText("姓名")).toBeInTheDocument();
    expect(document.querySelector("table")).not.toBeNull();
  });

  it("docx 复制文本按钮回调 onCopyText", async () => {
    const onCopyText = vi.fn();
    const zip = {
      readText: () => `<w:p><w:r><w:t>内容</w:t></w:r></w:p>`,
      listEntries: () => ["word/document.xml"],
    };
    render(
      <FilePreview
        filename="r.docx"
        content="binary"
        docExtractor={() => zip}
        onCopyText={onCopyText}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "复制文本" }));
    expect(onCopyText).toHaveBeenCalledWith("内容");
    expect(await screen.findByText("已复制")).toBeInTheDocument();
  });

  it("docx 兼容文本提取器可读取 data: URL 中的 DEFLATE 内容", async () => {
    // 用 Node zlib 构造一个真实 DEFLATE docx zip,转 base64 data: URL。
    const { Buffer } = await import("node:buffer");
    const { deflateRawSync } = await import("node:zlib");
    const docXml = Buffer.from(
      `<w:document><w:p><w:r><w:t>真实文档</w:t></w:r></w:p></w:document>`,
      "utf-8",
    );
    const compressed = deflateRawSync(docXml);
    const name = Buffer.from("word/document.xml", "utf-8");
    const crc = 0;
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0, 6);
    h.writeUInt16LE(8, 8); h.writeUInt16LE(0, 10); h.writeUInt16LE(0, 12);
    h.writeUInt32LE(crc, 14); h.writeUInt32LE(compressed.length, 18);
    h.writeUInt32LE(docXml.length, 22); h.writeUInt16LE(name.length, 26); h.writeUInt16LE(0, 28);
    const zip = Buffer.concat([h, name, compressed]);
    const dataUrl = `data:application/vnd.openxmlformats-officedocument.wordprocessingml.document;base64,${zip.toString("base64")}`;
    render(<FilePreview filename="report.docx" content={dataUrl} docExtractor={() => makeDocZipReader(readZipFromBase64(dataUrl))} />);
    expect(screen.getByText("真实文档")).toBeInTheDocument();
  });

  it("binary 显示占位文案", () => {
    render(<FilePreview filename="archive.zip" content="" />);
    expect(screen.getByText(/暂不支持内嵌预览/)).toBeInTheDocument();
  });

  it("zip 等未知类型也走 binary 占位", () => {
    render(<FilePreview filename="archive.zip" content="" />);
    expect(screen.getByText(/暂不支持内嵌预览/)).toBeInTheDocument();
    expect(screen.getByText("文件")).toBeInTheDocument();
  });

  it("复制等待回调完成并禁止重复提交", async () => {
    let finish!: (value: boolean) => void;
    const onCopyText = vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve; }));
    render(<FilePreview filename="a.txt" content="hello" onCopyText={onCopyText} />);
    const button = screen.getByRole("button", { name: "复制内容" });
    fireEvent.click(button);
    expect(button).toBeDisabled();
    expect(screen.queryByText("已复制")).not.toBeInTheDocument();
    fireEvent.click(button);
    expect(onCopyText).toHaveBeenCalledTimes(1);
    finish(true);
    expect(await screen.findByText("已复制")).toBeInTheDocument();
    expect(button).toBeEnabled();
  });

  it.each(["false", "reject"])("复制回调 %s 时显示失败而不是成功", async (mode) => {
    const onCopyText = mode === "false" ? vi.fn(async () => false) : vi.fn(async () => { throw new Error("denied"); });
    render(<FilePreview filename="a.txt" content="hello" onCopyText={onCopyText} />);
    fireEvent.click(screen.getByRole("button", { name: "复制内容" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("复制失败");
    expect(screen.queryByText("已复制")).not.toBeInTheDocument();
  });

  it("无复制回调时实际复制到剪贴板", async () => {
    const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    try {
      render(<FilePreview filename="a.txt" content="hello" />);
      fireEvent.click(screen.getByRole("button", { name: "复制内容" }));
      await screen.findByText("已复制");
      expect(writeText).toHaveBeenCalledWith("hello");
    } finally {
      if (original) Object.defineProperty(navigator, "clipboard", original);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("切换文件不保留旧复制结果", async () => {
    let finish!: (value: boolean) => void;
    const onCopyText = vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve; }));
    const { rerender } = render(<FilePreview filename="a.txt" content="first" onCopyText={onCopyText} />);
    fireEvent.click(screen.getByRole("button", { name: "复制内容" }));
    rerender(<FilePreview filename="b.txt" content="second" onCopyText={onCopyText} />);
    finish(true);
    await waitFor(() => expect(screen.getByRole("button", { name: "复制内容" })).toBeEnabled());
    expect(screen.queryByText("已复制")).not.toBeInTheDocument();
  });

  it("图片失败有可读反馈，重新选择资源后恢复预览", () => {
    const { rerender } = render(<FilePreview filename="pic.png" content="bad" />);
    fireEvent.error(screen.getByAltText("pic.png"));
    expect(screen.getByRole("alert")).toHaveTextContent("无法加载预览");
    rerender(<FilePreview filename="pic.png" content="data:image/png;base64,new" />);
    expect(screen.getByRole("button", { name: "放大预览：pic.png" })).toBeInTheDocument();
  });

  it("音视频失败显示可读状态", () => {
    const { container } = render(<FilePreview filename="clip.mp4" content="bad" />);
    fireEvent.error(container.querySelector("video")!);
    expect(screen.getByRole("alert")).toHaveTextContent("无法加载预览");
  });

  it("空文档说明没有可读文本", () => {
    render(<FilePreview filename="empty.docx" content="binary" docExtractor={() => ({ readText: () => "<w:document />", listEntries: () => ["word/document.xml"] })} />);
    expect(screen.getByText("未提取到可阅读的文本")).toBeInTheDocument();
  });
});
