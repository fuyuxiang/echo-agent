import { describe, expect, it } from "vitest";
import { executionActivityLabel } from "../execution-activity";
import type { MessagePart, ToolCallView } from "@/stores/session-store";

function tool(id: string, extra: Partial<ToolCallView> = {}): MessagePart {
  return { kind: "tool_call", toolCall: { toolCallId: id, kind: "read_file", title: `Read /project/${id}.ts`, status: "completed", content: [], ...extra } };
}

describe("execution activity labels", () => {
  it("keeps filenames and commands readable, including wrapped MCP input", () => {
    const value = (part: MessagePart) => part.kind === "tool_call" ? executionActivityLabel(part.toolCall) : "";
    expect(value(tool("a"))).toBe("a.ts");
    expect(value(tool("windows", { rawInput: { path: "C:\\project\\文档.md" } }))).toBe("文档.md");
    expect(value(tool("search", { kind: "grep", title: "Search /src/components for execution", rawInput: { path: "/src/components", pattern: "execution" } }))).toBe("「execution」 · /src/components");
    expect(value(tool("command", { kind: "bash", title: "Run test", rawInput: { command: "pnpm test" } }))).toBe("pnpm test");
    expect(value(tool("wrapped", { kind: "other", rawInput: { variant: "UseTool", tool_name: "web_search", tool_input: { query: "官方文档" } } }))).toBe("官方文档");
  });

  it("full records retain distinct workspace-relative paths and preserve external path context", () => {
    const label = (path: string, cwd = "/work") => executionActivityLabel({ toolCallId: path, kind: "read_file", title: `Read ${path}`,
      status: "completed", content: [], rawInput: { path } }, { fullPath: true, cwd });
    expect(label("/work/frontend/config.ts")).toBe("frontend/config.ts");
    expect(label("/work/backend/config.ts")).toBe("backend/config.ts");
    expect(label("/work-other/config.ts")).toBe("/work-other/config.ts");
    expect(label("/Work/config.ts")).toBe("/Work/config.ts");
    expect(label("C:\\Work\\src\\config.ts", "c:\\work\\")).toBe("src/config.ts");
    expect(label("/source.md", "/")).toBe("source.md");
    expect(label("/outside/source.md", "")).toBe("/outside/source.md");
  });
});
