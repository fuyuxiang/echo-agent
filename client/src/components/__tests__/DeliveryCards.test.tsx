import { describe, expect, it, vi } from "vitest";
import { render, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { groupDeliveries, DeliveryCards } from "../DeliveryCards";
import { collectSessionArtifacts, type SessionArtifact } from "@/lib/session-artifacts";
import type { ChatMessage } from "@/stores/session-store";
import { Markdown } from "../markdown/index";
import { preprocessMarkdown } from "../markdown/preprocess";
import { copyShareText } from "@/lib/share";

vi.mock("@/lib/share", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/share")>(),
  copyShareText: vi.fn(async () => true),
}));

const output: SessionArtifact = { id: "report", promptId: "p1", kind: "observed_output", title: "report", path: "/work/报告.docx",
  verifiedOutput: true, size: 12345, toolCallId: "output:p1", status: "completed" };
const reply = (text: string) => ({ id: "reply", promptId: "p1", role: "assistant", complete: true, parts: [{ kind: "text", text }] }) as ChatMessage;

describe("桌面交付", () => {
  it("仅观察到文件变化时保留定位入口，不提供提审或分享入口", () => {
    const observed = { ...output, outputSource: "observation" as const, pendingVerification: true as const,
      verifiedOutput: undefined, removed: false };
    render(<DeliveryCards files={[observed]} onOpen={vi.fn()} onSaveProject={vi.fn()} shareInProjectGroup />);
    expect(screen.getByText("检测到文件变化，尚未核实本轮写入")).toBeVisible();
    expect(screen.getByRole("button", { name: "查看 报告.docx 所在位置" })).toBeVisible();
    expect(screen.queryByRole("button", { name: /预览|分享|保存到项目|更多文件操作/ })).toBeNull();
  });
  it("只在本轮最后的回复中显示一次，已有本地入口则不重复", () => {
    expect(groupDeliveries([output], [reply("[报告](报告.docx)")], "/work").size).toBe(0);
    expect(groupDeliveries([output], [reply("报告.docx")], "/work").get("reply")).toEqual([output]);
    expect(groupDeliveries([output], [{ ...reply("ok"), promptId:"p2" }]).size).toBe(0);
    expect(collectSessionArtifacts([], "/work", [{ ...output, removed: true }])).toEqual([]);
  });
  it("原生导出回执保留精确授权路径，补充轮次和大小后只显示一次", () => {
    const receipt: SessionArtifact = { ...output, kind: "document_export", toolCallId: "document-export:hash",
      producedAt: 321, size: undefined, promptId: undefined };
    const files = collectSessionArtifacts([], "/work", [receipt, { ...output, producedAt: 320 }]);
    expect(files).toHaveLength(1);
    expect(collectSessionArtifacts([], "/work", [receipt, { ...output, removed: true, size: 0 }])).toEqual([]);
    expect(files[0]).toMatchObject({ authorizationPath: output.path, toolCallId: receipt.toolCallId, promptId: "p1", size: 12345 });
    expect(groupDeliveries(files, [reply("已完成")], "/work").get("reply")).toEqual(files);
  });
  it("生成后异常的文件只提供定位入口，不进入已交付成果或覆盖原回执", () => {
    const problem: SessionArtifact = { ...output, verifiedOutput: undefined, pendingVerification: true, removed: true, size: 12 };
    expect(collectSessionArtifacts([], "/work", [problem])).toEqual([]);
    expect(collectSessionArtifacts([], "/work", [output, problem])[0].verifiedOutput).toBe(true);
    const group = groupDeliveries([problem], [reply("[报告](报告.docx)")], "/work");
    expect(group.get("reply")).toEqual([problem]);
    render(<DeliveryCards files={group.get("reply")!} cwd="/work" onOpen={vi.fn()} />);
    expect(screen.getByText("文件生成后被修改，请重新打开确认")).toBeDefined();
    expect(screen.getByRole("button", { name: "查看 报告.docx 所在位置" })).toBeDefined();
    expect(screen.queryAllByTitle(problem.path)).toHaveLength(0);
    expect(screen.queryByRole("button", { name: /预览|更多文件操作/ })).toBeNull();
  });
  it("异常文件文案不暴露回执或校验术语", () => {
    const missing = { ...output, pendingVerification: true as const, verifiedOutput: undefined, removed: true, size: 0 };
    const files = groupDeliveries([missing], [reply("完成")], "/work").get("reply")!;
    const { rerender } = render(<DeliveryCards files={files} onOpen={vi.fn()} />);
    expect(screen.getByText("文件已被删除")).toBeDefined();
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByText(/回执|校验|待核实/)).toBeNull();
    rerender(<DeliveryCards files={[{ ...missing, size: 12 }]} onOpen={vi.fn()} />);
    expect(screen.getByText("文件生成后被修改，请重新打开确认")).toBeDefined();
  });
  it("跨轮恢复的异常文件仍归属原回复，后续聊天和回退不接收旧卡片", () => {
    const first = { ...output, verifiedOutput: undefined, pendingVerification: true as const, removed: true, size: 12 };
    const second = { ...first, id: "other", path: "/work/明细.csv", promptId: "p2" };
    const messages = [reply("报告"), { ...reply("明细"), id: "detail", promptId: "p2" },
      { ...reply("不涉及文件"), id: "chat", promptId: "p3" }];
    const groups = groupDeliveries([first, second], messages, "/work");
    expect(groups.get("reply")).toEqual([first]);
    expect(groups.get("detail")).toEqual([second]);
    expect(groups.has("chat")).toBe(false);
    expect(groupDeliveries([first, second], messages.slice(0, 1), "/work").size).toBe(1);
    expect(collectSessionArtifacts(messages, "/work", [first, second])).toEqual([]);
  });
  it("产物卡片显示文件名，不悬浮提示完整路径", () => {
    render(<DeliveryCards files={[output]} cwd="/work" onOpen={vi.fn()} />);
    expect(screen.getByText("报告.docx")).toBeVisible();
    expect(screen.queryByTitle(output.path)).toBeNull();
  });
  it("文件名和打开按钮进入预览，更多菜单提供定位、另存和复制路径", async () => {
    const open = vi.fn();
    const onToast = vi.fn();
    render(<DeliveryCards files={[{ ...output, path: "报告.docx" }]} cwd="/work" onOpen={open} onToast={onToast} />);
    fireEvent.click(screen.getByRole("button", { name: "预览 报告.docx" }));
    fireEvent.click(screen.getByRole("button", { name: "打开 报告.docx" }));
    expect(open).toHaveBeenCalledTimes(2);
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ path: "报告.docx" }));
    fireEvent.click(screen.getByRole("button", { name: "更多文件操作" }));
    const menu = within(screen.getByRole("menu", { name: "文件操作" }));
    await waitFor(() => expect(menu.getByRole("menuitem", { name: "另存为" })).toBeVisible());
    expect(menu.getByRole("menuitem", { name: "打开文件夹" })).toBeVisible();
    fireEvent.click(menu.getByRole("menuitem", { name: "复制路径" }));
    expect(copyShareText).toHaveBeenCalledWith(output.path);
    await waitFor(() => expect(onToast).toHaveBeenCalledWith("已复制文件路径"));
  });
  it("打开方式置顶标记默认应用，优先保留四个 Word 处理应用并支持键盘选择", async () => {
    const invoke = vi.fn(async (command: string) => command === "file_open_applications" ? [
      { id: "/Applications/ChatGPT.app", name: "ChatGPT", isDefault: false },
      { id: "/Applications/TextEdit.app", name: "TextEdit", isDefault: false },
      { id: "/Applications/WorkBuddy.app", name: "WorkBuddy", isDefault: false },
      { id: "/Applications/LibreOffice.app", name: "LibreOffice", isDefault: false },
      { id: "/Applications/Pages.app", name: "Pages", isDefault: false },
      { id: "/Applications/Microsoft Word.app", name: "Microsoft Word", isDefault: true },
    ] : undefined);
    const open = vi.fn();
    vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
    try {
      render(<DeliveryCards files={[output]} cwd="/work" onOpen={open} />);
      expect(invoke).not.toHaveBeenCalled();
      const trigger = screen.getByRole("button", { name: "打开方式：报告.docx" });
      fireEvent.keyDown(trigger, { key: "ArrowDown" });
      const menu = screen.getByRole("menu", { name: "打开方式" });
      await waitFor(() => expect(within(menu).getByRole("menuitem", { name: "在侧栏预览" })).toHaveFocus());
      const defaultApp = await within(menu).findByRole("menuitem", { name: "Microsoft Word（默认）" });
      expect(within(defaultApp).getByText("默认")).toBeVisible();
      expect(invoke).toHaveBeenCalledWith("file_open_applications", { path: output.path, cwd: "/work" }, undefined);
      const pages = within(menu).getByRole("menuitem", { name: "Pages" });
      expect(within(menu).getAllByRole("menuitem")).toEqual([
        within(menu).getByRole("menuitem", { name: "在侧栏预览" }),
        defaultApp,
        pages,
        within(menu).getByRole("menuitem", { name: "LibreOffice" }),
        within(menu).getByRole("menuitem", { name: "TextEdit" }),
      ]);
      fireEvent.keyDown(menu, { key: "ArrowDown" });
      expect(defaultApp).toHaveFocus();
      fireEvent.keyDown(menu, { key: "ArrowDown" });
      expect(pages).toHaveFocus();
      fireEvent.click(pages);
      await waitFor(() => expect(invoke).toHaveBeenCalledWith("open_file_with_application", {
        path: output.path, cwd: "/work", applicationId: "/Applications/Pages.app",
      }, undefined));
      expect(open).not.toHaveBeenCalled();
      expect(trigger).toHaveFocus();
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("无法识别默认应用时为系统入口留位，并优先展示表格应用", async () => {
    const invoke = vi.fn(async () => [
      { id: "word", name: "Microsoft Word", isDefault: false },
      { id: "libreoffice-calc.desktop", name: "LibreOffice Calc", isDefault: false },
      { id: "pages", name: "Pages", isDefault: false },
      { id: "/Applications/Numbers.app", name: "Numbers", isDefault: false },
      { id: "C:\\Program Files\\Microsoft Office\\EXCEL.EXE", name: "微软 Excel", isDefault: false },
    ]);
    vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
    try {
      render(<DeliveryCards files={[{ ...output, path: "/work/数据.XLSX" }]} cwd="/work" onOpen={vi.fn()} />);
      fireEvent.click(screen.getByRole("button", { name: "打开方式：数据.XLSX" }));
      const menu = within(screen.getByRole("menu", { name: "打开方式" }));
      const excel = await menu.findByRole("menuitem", { name: "微软 Excel" });
      expect(menu.getAllByRole("menuitem")).toEqual([
        menu.getByRole("menuitem", { name: "在侧栏预览" }),
        menu.getByRole("menuitem", { name: "在系统默认应用中打开" }),
        excel,
        menu.getByRole("menuitem", { name: "Numbers" }),
        menu.getByRole("menuitem", { name: "LibreOffice Calc" }),
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("查询失败时仍可用侧栏预览和系统默认应用", async () => {
    const invoke = vi.fn(async (command: string) => {
      if (command === "file_open_applications") throw new Error("system error");
    });
    const open = vi.fn();
    vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
    try {
      render(<DeliveryCards files={[output]} cwd="/work" onOpen={open} />);
      const trigger = screen.getByRole("button", { name: "打开方式：报告.docx" });
      fireEvent.click(trigger);
      const menu = within(screen.getByRole("menu", { name: "打开方式" }));
      fireEvent.click(await menu.findByRole("menuitem", { name: "在系统默认应用中打开" }));
      await waitFor(() => expect(invoke).toHaveBeenCalledWith("open_path", { path: output.path, cwd: "/work" }, undefined));
      fireEvent.click(trigger);
      fireEvent.click(within(screen.getByRole("menu", { name: "打开方式" })).getByRole("menuitem", { name: "在侧栏预览" }));
      expect(open).toHaveBeenCalledWith(output);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("绝对值公式完整留在原列，不影响代码块和正常表格", () => {
    const table = "|指标|公式|除零处理|\n|---|---|---|\n|净销|成交额 − |退款||无|";
    render(<Markdown>{table}</Markdown>);
    expect(screen.getAllByRole("cell").map(cell => cell.textContent)).toEqual(["净销","成交额 − |退款|","无"]);
    const fenced = "~~~\n" + table + "\n~~~";
    expect(preprocessMarkdown(fenced)).toBe(fenced);
    const valid = "|甲|乙|丙|\n|---|---|---|\n|1|-|3|";
    expect(preprocessMarkdown(valid)).toBe(valid);
  });
});
