import { describe, expect, it, vi } from "vitest";
import { render, fireEvent, screen } from "@testing-library/react";
import { groupDeliveries, DeliveryCards } from "../DeliveryCards";
import { collectSessionArtifacts, type SessionArtifact } from "@/lib/session-artifacts";
import type { ChatMessage } from "@/stores/session-store";
import { Markdown } from "../markdown/index";
import { preprocessMarkdown } from "../markdown/preprocess";

const output: SessionArtifact = { id: "report", promptId: "p1", kind: "observed_output", title: "report", path: "/work/报告.docx",
  verifiedOutput: true, size: 12345, toolCallId: "output:p1", status: "completed" };
const reply = (text: string) => ({ id: "reply", promptId: "p1", role: "assistant", complete: true, parts: [{ kind: "text", text }] }) as ChatMessage;

describe("桌面交付", () => {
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
  it("文件直接打开，更多菜单提供另存与定位", () => {
    const open = vi.fn();
    render(<DeliveryCards files={[output]} cwd="/work" onOpen={open} />);
    fireEvent.click(screen.getByRole("button", { name: "预览 报告.docx" }));
    expect(open).toHaveBeenCalledWith(output);
    fireEvent.click(screen.getByRole("button", { name: "更多文件操作" }));
    expect(screen.getByRole("menuitem", { name: "另存为" })).toBeDefined();
    expect(screen.getByRole("menuitem", { name: "显示所在位置" })).toBeDefined();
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
