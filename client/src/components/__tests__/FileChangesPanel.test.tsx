import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { FileChangesPanel } from "../FileChangesPanel";
import type { ChatMessage } from "@/stores/session-store";

function diffMsg(path: string, old: string, ne: string): ChatMessage {
  return {
    id: path,
    role: "assistant",
    complete: true,
    parts: [
      {
        kind: "tool_call",
        toolCall: {
          toolCallId: "t",
          title: "Edit",
          kind: "edit",
          status: "completed",
          content: [{ type: "diff", diff: { path, old, new: ne } }],
        },
      },
    ],
  };
}

describe("FileChangesPanel", () => {
  it("无 diff 时给出明确空状态", () => {
    render(<FileChangesPanel messages={[]} />);
    expect(screen.getByText("还没有文件变更——需要动手时，结果会列在这里。")).toBeInTheDocument();
  });

  it("渲染标题 + 文件数 + 增删汇总", () => {
    render(
      <FileChangesPanel
        messages={[diffMsg("a.ts", "x\ny", "z"), diffMsg("b.ts", "p", "q")]}
      />,
    );
    expect(screen.getByText("文件变更")).toBeInTheDocument();
    expect(screen.getByText(/2 个文件/)).toBeInTheDocument();
    // 汇总: totalAdded=2, totalRemoved=3。summary 区有「+2」「-3」。
    const summary = screen.getByText(/2 个文件/).parentElement;
    expect(summary?.textContent).toContain("+2");
    expect(summary?.textContent).toContain("-3");
  });

  it("单个文件只补全文件名，同名文件可通过路径区分", () => {
    const files = ["src/a.ts", "src/b.ts", "test/b.ts"];
    render(<FileChangesPanel messages={files.map(path => diffMsg(path, "x\ny", "z"))} />);
    const unique = screen.getByRole("button", { name: "a.ts" });
    expect(unique.closest("[title], [data-tip]")).toBeNull();
    expect(unique).toHaveAttribute("data-tip-overflow", "a.ts");
    expect(screen.getAllByRole("button", { name: "b.ts" }).map(button => button.dataset.tip).sort())
      .toEqual(["src/b.ts", "test/b.ts"]);
  });

  it("多次编辑显示 ×N", () => {
    render(
      <FileChangesPanel
        messages={[diffMsg("a.ts", "x", "y"), diffMsg("a.ts", "y", "z")]}
      />,
    );
    expect(screen.getByText("×2")).toBeInTheDocument();
  });

  it("文件类型图标渲染", () => {
    const { container } = render(<FileChangesPanel messages={[diffMsg("a.ts", "x", "y")] } />);
    const icon = container.querySelector(".file-changes__icon svg");
    expect(icon).not.toBeNull();
    // lucide-react renders the SVG with a className derived from the icon name.
    // We don't pin the exact display name, just assert it's an SVG node.
    expect(icon?.tagName.toLowerCase()).toBe("svg");
  });
});
