import { describe, it, expect } from "vitest";
import {
  collectSessionArtifacts,
  collectSessionOutputs,
  findToolCall,
  listSessionDeliverables,
  listSessionSummaryDeliverables,
} from "../session-artifacts";
import type { ChatMessage } from "@/stores/session-store";
import { artifactFileKey, artifactFilePath } from "../artifact-file-key";

describe("session-artifacts", () => {
  it.each([
    ["C:\\Work", "C:\\Users\\Taurus\\AppData\\Local\\Temp\\haotian-browser-test\\logic.mjs"],
    ["C:\\Work", "\\\\?\\C:\\Users\\Taurus\\AppData\\Local\\TEMP\\haotian-browser-test\\smoke.mjs"],
    ["C:\\Work", "D:/Temp/browser/visual.mjs"],
    ["/work", "/tmp/browser/axe.mjs"],
    ["/work", "/private/var/tmp/browser/printcheck.mjs"],
    ["/work", "/var/folders/yj/abcdef/T/browser/test.py"],
    ["/work", "/private/var/folders/yj/abcdef/T/browser/test.js"],
    ["/work", ".tmp/browser/logic.mjs"],
  ])("omits incidental temporary writes under %s: %s", (cwd, path) => {
    const tools = [path, "src/logic.mjs", "tests/smoke.mjs", "templates/data.js"]
      .map(file => toolMessage("edit", "Write", "completed", { path: file }));
    expect(collectSessionArtifacts(tools, cwd).map(item => item.path)).toEqual(
      ["src/logic.mjs", "tests/smoke.mjs", "templates/data.js"].map(file => artifactFilePath(file, cwd)),
    );
  });

  it("keeps a workspace inside TEMP and respects explicit handoffs, native exports and restored copies", () => {
    const cwd = "\\\\?\\C:\\Temp\\project";
    const files = ["c:/Temp/project/test.mjs", "tmp/deliver.mjs", "C:\\Temp\\release.mjs", "C:\\Temp\\probe.mjs"];
    const messages = [
      ...files.map(path => toolMessage("write", "Write", "completed", { path })),
      toolMessage("plan", "Plan", "completed", { expectedOutputs: ["tmp/deliver.mjs", "unwritten.txt"] }),
      { id: "reply", role: "assistant", complete: true, parts: [{ kind: "text", text: "[交付](file:///C:/Temp/release.mjs)" }] } as ChatMessage,
    ];
    const catalog = ["document_export", "observed_output", "edit"].map((kind, i) => ({
      id: kind, path: "C:\\Temp\\" + i + ".txt", title: kind, kind, toolCallId: kind, status: "completed" as const,
      ...(i === 2 && { restoredCopy: true as const }),
    }));
    const outputs = collectSessionArtifacts(messages, cwd, catalog);
    expect(outputs.map(item => item.path)).toContain(files[0]);
    expect(listSessionSummaryDeliverables(outputs).map(item => item.path).sort()).toEqual(
      [...catalog.map(item => item.path), artifactFilePath(files[1], cwd), files[2]].sort(),
    );
    expect(outputs).toHaveLength(6);
  });

  it.each([
    [String.raw`\\?\C:\Users\Taurus\.echo-agent\sessions\%5C%5C%3F%5CC%3A%5CWork`, "\\"],
    ["/Users/me/.echo-agent/sessions/%2Fwork", "/"],
    ["/relocated/profile/sessions/workspace-0123456789abcdef", "/"],
  ])("keeps plans under %s out of delivered files", (directory, separator) => {
    const sessionId = "01a2ab52-9992-75f2-a560-2c53e64beb59";
    const internal = [directory, sessionId, "plan.md"].join(separator);
    const cwd = separator === "\\" ? String.raw`C:\Work` : "/work";
    const workspacePlan = artifactFilePath("delivery/plan.md", cwd);
    const messages = [
      toolMessage("edit", "Write plan", "completed", { path: internal }),
      toolMessage("write", "Write deliverable", "completed", { path: "delivery/plan.md" }),
    ];
    const { artifacts, hasSessionPlan } = collectSessionOutputs(messages, cwd, [], sessionId);
    expect(hasSessionPlan).toBe(true);
    expect(collectSessionOutputs(messages, cwd, [], "another-session").hasSessionPlan).toBe(false);
    expect(listSessionDeliverables(artifacts, new Set(), cwd).map(item => item.path)).toEqual([workspacePlan]);
  });

  it.each([
    String.raw`\\?\C:\项目`,
    String.raw`\\?\UNC\server\share\项目`,
  ])("joins relative output paths with Windows separators under %s", (cwd) => {
    const [artifact] = collectSessionArtifacts([
      toolMessage("edit", "Write file", "completed", { path: "./结果/report.txt" }),
    ], cwd);
    expect(artifact.path).toBe(`${cwd}\\结果\\report.txt`);
    expect(artifact.id).toBe(artifactFileKey(artifact.path));
    expect(artifactFilePath(`${cwd}/结果/report.txt`)).toBe(artifact.path);
    expect(artifactFilePath("C:result.txt", cwd)).toBe("C:result.txt");
  });

  it("keeps a structured Windows output path beyond the old path-length limit", () => {
    const path = `${String.raw`\\?\C:\work`}\\${"nested-directory\\".repeat(30)}result.txt`;
    expect(path.length).toBeGreaterThan(512);
    const message = toolMessage("edit", "Write file", "completed");
    const part = message.parts[0];
    if (part.kind === "tool_call") part.toolCall.content = [{ type: "diff", diff: { path, old: "", new: "result" } }];
    expect(collectSessionArtifacts([message])[0]?.path).toBe(path);
  });

  it.each([String.raw`\\?\C:\work`, String.raw`\\?\UNC\host\share\work`])(
    "keeps equivalent absolute and relative long paths under %s",
    (cwd) => {
      const relative = `${"nested-directory\\".repeat(32)}result.txt`;
      const absolute = artifactFilePath(relative, cwd);
      expect(relative.length).toBeGreaterThan(512);
      const written = toolMessage("write", "Write file", "completed", { path: relative });
      const absoluteWritten = toolMessage("write", "Write file", "completed", { path: absolute.replaceAll("\\", "/") });
      const removed = toolMessage("delete", "Delete file", "completed", { path: relative });
      expect(collectSessionArtifacts([written, absoluteWritten], cwd)).toEqual([expect.objectContaining({ path: absolute })]);
      expect(collectSessionArtifacts([absoluteWritten, removed], cwd)).toEqual([]);
      expect(collectSessionArtifacts([written], "/work")).toEqual([]);
    },
  );

  it("preserves the structured path when arguments describe the same Windows output", () => {
    const cwd = String.raw`\\?\C:\项目`;
    const path = String.raw`C:\项目\结果.txt`;
    const message = toolMessage("edit", "Write file", "completed", { path: "结果.txt" });
    const part = message.parts[0];
    if (part.kind === "tool_call") part.toolCall.content = [{ type: "diff", diff: { path, old: "", new: "result" } }];
    expect(collectSessionArtifacts([message], cwd)).toEqual([expect.objectContaining({ path })]);
    expect(artifactFileKey(String.raw`\\?\UNC\server\share\结果.txt`))
      .toBe(artifactFileKey(String.raw`\\server\share\结果.txt`));
    expect(artifactFileKey(String.raw`\\?\C:\项目\结果.txt.`)).not.toBe(artifactFileKey(path));
    expect(artifactFileKey(String.raw`\\?\C:\项目\子目录\..\结果.txt`)).not.toBe(artifactFileKey(path));
  });

  it("registers only validated Office tool receipts as output files", () => {
    const good = toolMessage("mcp_tool", "office_create", "completed");
    const bad = toolMessage("mcp_tool", "office_create", "completed");
    const validPath = "/work/EchoAgent成果/report.docx";
    const goodPart = good.parts[0];
    if (goodPart.kind === "tool_call") goodPart.toolCall.officeReceipt = {
      path: validPath, format: "docx", sha256: "a".repeat(64), byteSize: 1024,
    };
    const badPart = bad.parts[0];
    if (badPart.kind === "tool_call") badPart.toolCall.content = [{
      type: "text",
      text: JSON.stringify({ path: "/work/reference.pdf", format: "pdf", sha256: "a".repeat(64), byteSize: 1024 }),
    }];
    expect(collectSessionArtifacts([good, bad]).map((item) => item.path)).toEqual([validPath]);
  });

  it("collects unique paths from diffs and titles", () => {
    const messages: ChatMessage[] = [
      {
        id: "a1",
        role: "assistant",
        complete: true,
        parts: [
          {
            kind: "tool_call",
            toolCall: {
              toolCallId: "t1",
              title: "Write C:\\Users\\example\\hello.txt",
              kind: "edit",
              status: "completed",
              content: [
                {
                  type: "diff",
                  diff: {
                    path: "C:\\Users\\example\\hello.txt",
                    old: "",
                    new: "hello",
                  },
                },
              ],
            },
          },
          {
            kind: "tool_call",
            toolCall: {
              toolCallId: "t2",
              title: "Write C:\\Users\\example\\hello.txt",
              kind: "edit",
              status: "completed",
              content: [],
            },
          },
        ],
      },
    ];
    const arts = collectSessionArtifacts(messages);
    expect(arts).toHaveLength(1);
    expect(arts[0].path.toLowerCase()).toContain("hello.txt");
    expect(arts[0].toolCallId).toBe("t2"); // last write wins
  });

  it("does not treat read/open/search inputs as task outputs", () => {
    const messages: ChatMessage[] = [
      toolMessage("read_file", "Read C:\\Users\\example\\config.toml", "completed", {
        path: "C:\\Users\\example\\config.toml",
      }),
      toolMessage("other", "Open /tmp/reference.md", "completed", {
        file: "/tmp/reference.md",
      }),
      toolMessage("grep", "Search src", "completed", { path: "src" }),
    ];
    expect(collectSessionArtifacts(messages)).toEqual([]);
  });

  it("keeps the last real producer when the file is read afterwards", () => {
    const messages: ChatMessage[] = [
      toolMessage("edit", "Write /work/result.md", "completed", {
        path: "/work/result.md",
      }),
      toolMessage("read_file", "Read /work/result.md", "completed", {
        path: "/work/result.md",
      }),
    ];
    const [artifact] = collectSessionArtifacts(messages);
    expect(artifact).toMatchObject({
      path: "/work/result.md",
      toolCallId: "edit-Write /work/result.md",
      kind: "edit",
    });
  });

  it("rejects failed writes and shell command path guesses", () => {
    const messages: ChatMessage[] = [
      toolMessage("edit", "Write /work/failed.md", "failed", {
        path: "/work/failed.md",
      }),
      toolMessage("run_terminal_command", "Copy files", "completed", {
        command: "cp /input.md /output.md",
        path: "/output.md",
      }),
    ];
    expect(collectSessionArtifacts(messages)).toEqual([]);
  });

  it("accepts structured diffs from an unknown provider tool", () => {
    const message = toolMessage("connector_tool", "Provider action", "completed");
    const part = message.parts[0];
    if (part.kind === "tool_call") {
      part.toolCall.content = [{
        type: "diff",
        diff: { path: "/work/generated.json", old: "", new: "{}" },
      }];
    }
    expect(collectSessionArtifacts([message])[0]).toMatchObject({
      path: "/work/generated.json",
      verifiedOutput: true,
    });
  });

  it("removes a previously produced artifact after a completed delete", () => {
    const messages = [
      toolMessage("edit", "Write /work/temporary.md", "completed", {
        path: "/work/temporary.md",
      }),
      toolMessage("delete", "Delete /work/temporary.md", "completed", {
        path: "/work/temporary.md",
      }),
    ];
    expect(collectSessionArtifacts(messages)).toEqual([]);
  });

  it("tracks only the destination when a produced file is moved", () => {
    const messages = [
      toolMessage("edit", "Write /work/draft.md", "completed", {
        path: "/work/draft.md",
      }),
      toolMessage("move", "Move file", "completed", {
        path: "/work/draft.md",
        target: "/work/final.md",
      }),
    ];
    expect(collectSessionArtifacts(messages).map((item) => item.path))
      .toEqual(["/work/final.md"]);
  });

  it("does not mistake copy source arrays for generated outputs", () => {
    const messages = [toolMessage("copy", "Copy files", "completed", {
      files: ["/input/one.md", "/input/two.md"],
      destination: "/work/bundle.md",
    })];
    expect(collectSessionArtifacts(messages).map((item) => item.path))
      .toEqual(["/work/bundle.md"]);
  });

  it("does not list created directories as file artifacts", () => {
    const messages = [toolMessage("create_directory", "Create directory /work/output", "completed", {
      path: "/work/output",
    })];
    expect(collectSessionArtifacts(messages)).toEqual([]);
  });

  it("findToolCall locates by id", () => {
    const messages: ChatMessage[] = [
      {
        id: "a1",
        role: "assistant",
        complete: true,
        parts: [
          {
            kind: "tool_call",
            toolCall: {
              toolCallId: "abc",
              title: "read",
              kind: "read",
              status: "completed",
              content: [],
            },
          },
        ],
      },
    ];
    expect(findToolCall(messages, "abc")?.kind).toBe("read");
    expect(findToolCall(messages, "nope")).toBeUndefined();
  });
});

function toolMessage(
  kind: string,
  title: string,
  status: "in_progress" | "completed" | "failed",
  rawInput?: unknown,
): ChatMessage {
  return {
    id: `${kind}-${title}`,
    role: "assistant",
    complete: status !== "in_progress",
    parts: [{
      kind: "tool_call",
      toolCall: {
        toolCallId: `${kind}-${title}`,
        title,
        kind,
        status,
        content: [],
        rawInput,
      },
    }],
  };
}
