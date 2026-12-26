import { describe, it, expect, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Markdown } from "../markdown/index";
import { createMarkdownFindReader } from "../markdown/Markdown";

/**
 * §6 markdown 渲染验证：代码块高亮、表格、任务列表、行内代码、公式。
 * 直接渲染真实管线（react-markdown + remark-gfm + rehype-highlight +
 * rehype-katex + rehype-sanitize），断言 DOM 里出现对应的 GFM/HLJS 结构。
 */

describe("Markdown 渲染（§6 验证）", () => {
  it("fenced 代码块:hljs 高亮 span + 语言标签", () => {
    render(
      <Markdown>{["```ts", "const x: number = 1;", "```"].join("\n")}</Markdown>,
    );
    // rehype-highlight 把 token 拆成 <span class="hljs-keyword"> 等
    const hljs = document.querySelector("code.hljs, pre code");
    expect(hljs).not.toBeNull();
    const keyword = document.querySelector(".hljs-keyword");
    expect(keyword?.textContent).toContain("const");
    // MarkdownPre 显示语言标签
    expect(screen.getByText("ts")).toBeInTheDocument();
  });

  it("未知语言代码块仍渲染为普通 pre(不抛错)", () => {
    render(
      <Markdown>{["```xyz-lang", "plain text", "```"].join("\n")}</Markdown>,
    );
    expect(screen.getByText("plain text")).toBeInTheDocument();
  });

  it("GFM 表格:table/thead/td 渲染且被包裹在滚动容器里", () => {
    render(
      <Markdown>
        {"| 列A | 列B |\n| --- | --- |\n| 1 | 2 |"}
      </Markdown>,
    );
    const wrapper = document.querySelector(".md-table-wrapper");
    expect(wrapper).not.toBeNull();
    const table = wrapper!.querySelector("table");
    expect(table).not.toBeNull();
    expect(screen.getByText("列A")).toBeInTheDocument();
    expect(screen.getByText("列B")).toBeInTheDocument();
    expect(screen.getByText("1")).toBeInTheDocument();
    expect(screen.getByText("2")).toBeInTheDocument();
  });

  it("GFM 任务列表:checkbox input 渲染,勾选态正确", () => {
    render(
      <Markdown>
        {"- [x] 已完成项\n- [ ] 待办项"}
      </Markdown>,
    );
    const boxes = Array.from(
      document.querySelectorAll('input[type="checkbox"]'),
    ) as HTMLInputElement[];
    expect(boxes).toHaveLength(2);
    expect(boxes[0].checked).toBe(true);
    expect(boxes[1].checked).toBe(false);
    expect(screen.getByText("已完成项")).toBeInTheDocument();
    expect(screen.getByText("待办项")).toBeInTheDocument();
  });

  it("行内代码渲染 <code>", () => {
    render(<Markdown>{"使用 `pnpm test` 跑测试"}</Markdown>);
    const code = screen.getByText("pnpm test");
    expect(code.tagName).toBe("CODE");
  });

  it.each(["`docs/guide.md`", "*`docs/guide.md`*"])("链接内的代码仅使用外层链接动作 %s", async label => {
    const resolveCode = vi.fn(async () => "file" as const);
    const onPathClick = vi.fn();
    const onLinkClick = vi.fn(() => false as const);
    const config = { requestId: "inline-link", resolveCode, pathClickHandler: { onPathClick }, onLinkClick };
    render(<Markdown config={config}>{`参考 [${label}](https://example.invalid/guide)。`}</Markdown>);

    const anchor = screen.getByRole("link", { name: "docs/guide.md" });
    const code = within(anchor).getByText("docs/guide.md");
    await act(async () => {});
    expect(code.tagName).toBe("CODE");
    expect(code).not.toHaveAttribute("role");
    expect(code).not.toHaveAttribute("tabindex");
    fireEvent.click(code);
    expect(onLinkClick).toHaveBeenCalledTimes(1);
    expect(onPathClick).not.toHaveBeenCalled();
    expect(resolveCode).not.toHaveBeenCalled();
  });

  it("迟到的路径查询不会把新流式正文标为文件", async () => {
    let finishFirst!: (type: "file") => void;
    const pending = new Promise<"file">(resolve => { finishFirst = resolve; });
    const resolveCode = vi.fn((_id: string, code: string): Promise<"file" | "unknown"> =>
      code === "docs/first.md" ? pending : Promise.resolve("unknown"));
    const config = { requestId: "inline-stream", resolveCode };
    const { rerender } = render(<Markdown config={config} complete={false}>{"查看 `docs/first.md`"}</Markdown>);
    try {
      await waitFor(() => expect(resolveCode).toHaveBeenCalledWith("inline-stream", "docs/first.md"));
      rerender(<Markdown config={config} complete={false}>{"查看 `docs/second.md`"}</Markdown>);
      await waitFor(() => expect(resolveCode).toHaveBeenCalledWith("inline-stream", "docs/second.md"));
    } finally {
      await act(async () => { finishFirst("file"); });
    }
    expect(screen.getByText("docs/second.md").tagName).toBe("CODE");
    expect(screen.queryByRole("link", { name: "docs/second.md" })).not.toBeInTheDocument();
  });

  it("同一任务的相对路径在工作区变更后使用新查询", async () => {
    let finishOld!: (type: "file") => void;
    const pending = new Promise<"file">(resolve => { finishOld = resolve; });
    const oldResolver = vi.fn(() => pending);
    const newResolver = vi.fn(async () => "directory" as const);
    const markdown = "查看 `docs/guide.md`";
    const { rerender } = render(<Markdown config={{ cwd: "/fixture/old", requestId: "same-request", resolveCode: oldResolver }}>{markdown}</Markdown>);
    try {
      await waitFor(() => expect(oldResolver).toHaveBeenCalled());
      rerender(<Markdown config={{ cwd: "/fixture/new", requestId: "same-request", resolveCode: newResolver }}>{markdown}</Markdown>);
      expect(await screen.findByRole("link", { name: "docs/guide.md" })).toHaveClass("md-path-type-directory");
    } finally {
      await act(async () => { finishOld("file"); });
    }
    expect(screen.getByRole("link", { name: "docs/guide.md" })).toHaveClass("md-path-type-directory");
  });

  it("数学公式渲染 katex(行内 $ 与块级 $$)", () => {
    render(<Markdown>{"$E=mc^2$ 和\n$$\\int_0^1 x dx$$"}</Markdown>);
    expect(document.querySelector(".katex")).not.toBeNull();
  });

  it("保留代码中的 LaTeX 字面定界符，正文仍渲染为公式", () => {
    const inline = String.raw`\(x + 1\)`;
    const block = String.raw`\[x + 2\]`;
    const quoted = String.raw`\(x + 3\)`;
    const { container } = render(<Markdown>{[
      `行内代码 \`${inline}\``, "", "```text", block, "```", "",
      "> ~~~text", `> ${quoted}`, "> ~~~", "", String.raw`正文 \(x + 4\)`,
    ].join("\n")}</Markdown>);
    const literals = Array.from(container.querySelectorAll("code"), code => code.textContent?.trim());
    expect(literals).toEqual(expect.arrayContaining([inline, block, quoted]));
    expect(container.querySelectorAll(".katex")).toHaveLength(1);
  });

  it("只转换未转义的正文公式，保留链接目的地和普通反斜线", () => {
    const source = [
      String.raw`[普通链接](https://example.invalid/目录/\(说明\))`,
      String.raw`[引用说明][guide]`,
      String.raw`[尖括号目的地](<https://example.invalid/目录/\(说明\)>)`,
      String.raw`正文 \\(example\\) 和 \(x+1\)`,
      String.raw`[带公式标签 \(x+2\)](https://example.invalid/guide)`,
      "", String.raw`[guide]: https://example.invalid/目录/\(说明\)`,
    ].join("\n");
    const { container } = render(<Markdown>{source}</Markdown>);
    const expected = encodeURI("https://example.invalid/目录/(说明)");
    for (const name of ["普通链接", "引用说明", "尖括号目的地"]) {
      expect(screen.getByText(name).closest("a")).toHaveAttribute("href", expected);
    }
    expect(screen.getByText(content => content.startsWith("正文") && content.includes(String.raw`\(example\)`))).toBeInTheDocument();
    expect(container.querySelectorAll(".katex")).toHaveLength(2);
    expect(screen.getByText(content => content.startsWith("带公式标签")).closest("a")?.querySelector(".katex")).toBeInTheDocument();
  });

  it("TeX 文本引号可以包含反引号，仍按正文公式解析", () => {
    const math = "\\(x+\\text{``甲'' and ``乙''}\\)";
    const { container } = render(<Markdown>{math}</Markdown>);
    expect(container.querySelectorAll(".katex")).toHaveLength(1);
    expect(container.querySelector("code")).not.toBeInTheDocument();
  });

  it("恢复表格公式时不改写看起来像表格的缩进代码", () => {
    const row = String.raw`| label | a + |x| + 2 \(z\) |`;
    const source = ["    | label | value |", "    | --- | --- |", `    ${row}`, "",
      "| 名称 | 公式 |", "| --- | --- |", "| 项目 | $a + |x| + 2$ |"].join("\n");
    const { container } = render(<Markdown>{source}</Markdown>);
    expect(container.querySelector("pre code")?.textContent).toContain(row);
    expect(container.querySelector("tbody tr")?.children).toHaveLength(2);
    expect(container.querySelector("tbody .katex")).toBeInTheDocument();
  });

  it.each(["\\(", "\\["])("公式中的裸 URL 由 KaTeX 解析 %s", open => {
    const close = open === "\\(" ? "\\)" : "\\]";
    const url = "https://example.invalid/manual";
    const formula = "x + \\text{see " + url + "}";
    const source = "公式 " + open + formula + close;
    const { container } = render(<Markdown>{source}</Markdown>);
    expect(container.querySelector(".katex annotation")).toHaveTextContent(formula);
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    expect(createMarkdownFindReader()(source).join("")).toContain(url);
  });

  it.each([
    "https://example.invalid/manual/%E8%A1%A8%E6%A0%BC",
    "https://example.invalid/manual/section%2Fentry",
  ])("自动链接保留紧邻中文的已编码路径 %s", href => {
    const source = "打开 " + href + "后续说明";
    render(<Markdown>{source}</Markdown>);
    const link = screen.getByRole("link", { name: href });
    expect(link).toHaveAttribute("href", href);
    expect(link.nextSibling?.textContent).toBe("后续说明");
    expect(createMarkdownFindReader()(source)).toEqual(["打开 ", href, "后续说明"]);
  });

  it("自动链接保留已经明确百分号编码的 Unicode 路径", () => {
    const encoded = "https://example.invalid/encoded/%E8%B5%84%E6%96%99";
    render(<Markdown>{encoded}</Markdown>);
    expect(screen.getByRole("link", { name: encoded })).toHaveAttribute("href", encoded);
    expect(createMarkdownFindReader()(encoded)).toContain(encoded);
  });

  it("保留明确写出的 Unicode 链接，同时分开自动链接后的中文", () => {
    const source = [
      "[**项目资料**](https://example.invalid/files/资料)",
      "<https://example.invalid/files/资料>",
      "[参考资料][ref]",
      "https://example.invalid/files/readme后续文字",
      "", "[ref]: https://example.invalid/files/资料",
    ].join("\n");
    render(<Markdown>{source}</Markdown>);
    const href = encodeURI("https://example.invalid/files/资料");
    expect(screen.getByRole("link", { name: "项目资料" })).toHaveAttribute("href", href);
    expect(screen.getByRole("link", { name: "项目资料" }).querySelector("strong")).toHaveTextContent("项目资料");
    expect(screen.getByRole("link", { name: "https://example.invalid/files/资料" })).toHaveAttribute("href", href);
    expect(screen.getByRole("link", { name: "参考资料" })).toHaveAttribute("href", href);
    expect(screen.getByRole("link", { name: "https://example.invalid/files/readme" }))
      .toHaveAttribute("href", "https://example.invalid/files/readme");
    expect(screen.getByText("后续文字")).toBeInTheDocument();
    expect(createMarkdownFindReader()(source)).toContain("项目资料");
  });

  it("链接保留 target=_blank + noopener(sanitize 后)", () => {
    render(<Markdown>{"[官网](https://example.com)"}</Markdown>);
    const link = screen.getByRole("link", { name: "官网" }) as HTMLAnchorElement;
    expect(link.getAttribute("href")).toBe("https://example.com");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toContain("noopener");
  });

  it("不会自动加载模型 Markdown 中的远程图片", () => {
    render(<Markdown>{"![tracking pixel](http://127.0.0.1:8080/private)"}</Markdown>);

    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(screen.getByRole("note")).toHaveTextContent("已阻止自动加载远程图片");
    expect(screen.getByRole("link", { name: "tracking pixel" })).toHaveAttribute(
      "href",
      "http://127.0.0.1:8080/private",
    );
  });

  it("仍允许有界的内联栅格图片", () => {
    render(<Markdown>{"![inline](data:image/png;base64,AAAA)"}</Markdown>);

    const trigger = screen.getByRole("button", { name: "放大预览：inline" });
    expect(trigger).toHaveAttribute(
      "src",
      "data:image/png;base64,AAAA",
    );
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "Enter" });
    const dialog = screen.getByRole("dialog", { name: "图片预览：inline" });
    expect(within(dialog).getByRole("img")).toHaveAttribute("src", "data:image/png;base64,AAAA");
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "图片预览：inline" })).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger);
  });

  it("预览资源失效时显示错误，不留下空白弹窗", () => {
    render(<Markdown>{"![inline](data:image/png;base64,AAAA)"}</Markdown>);
    fireEvent.click(screen.getByRole("button", { name: "放大预览：inline" }));
    const dialog = screen.getByRole("dialog", { name: "图片预览：inline" });
    fireEvent.error(within(dialog).getByRole("img"));
    expect(within(dialog).getByRole("alert")).toHaveTextContent("图片无法加载");
  });

  it("原始 HTML 不进 DOM(无 rehype-raw,script/onerror 天然不存在)", () => {
    render(
      <Markdown>
        {'text <script>alert(1)</script> <img src=x onerror=alert(1)>'}
      </Markdown>,
    );
    expect(document.querySelector("script")).toBeNull();
    expect(document.querySelector("img")).toBeNull();
    // 原文以纯文本形式呈现,不是被解析执行。
    expect(document.body.textContent).toContain("alert(1)");
  });
});
