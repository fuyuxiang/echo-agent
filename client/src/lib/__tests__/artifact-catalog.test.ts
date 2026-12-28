import { beforeEach, describe, expect, it } from "vitest";
import {
  indexTaskArtifacts,
  loadTaskArtifacts,
  mergeTaskArtifacts,
  taskArtifactsFromMessages,
  type TaskArtifact,
} from "../artifact-catalog";
import type { ChatMessage } from "@/stores/session-store";

function toolMessage(kind: string, title: string, path: string): ChatMessage {
  return {
    id: `${kind}-${path}`,
    role: "assistant",
    complete: true,
    parts: [{
      kind: "tool_call",
      toolCall: {
        toolCallId: `${kind}-${path}`,
        title,
        kind,
        status: "completed",
        content: [{ type: "diff", diff: { path, old: "", new: "content" } }],
      },
    }],
  };
}

describe("artifact catalog", () => {
  beforeEach(() => window.localStorage.removeItem("echoagent.task-artifacts.v1"));

  it("只收录产出型工具，排除纯读取路径", () => {
    const entries = taskArtifactsFromMessages("s1", "任务", "/work", [
      toolMessage("read", "Read /work/input.md", "/work/input.md"),
      toolMessage("edit", "Write /work/output.md", "/work/output.md"),
    ], 10);
    expect(entries.map((item) => item.path)).toEqual(["/work/output.md"]);
    expect(entries[0]).toMatchObject({ sessionId: "s1", sessionTitle: "任务", cwd: "/work" });
  });

  it("读取动作不会覆盖同一路径此前的真实产出记录", () => {
    const write = toolMessage("edit", "Write /work/output.md", "/work/output.md");
    const read = toolMessage("read_file", "Read /work/output.md", "/work/output.md");
    const entries = taskArtifactsFromMessages("s1", "任务", "/work", [write, read], 10);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: "edit", path: "/work/output.md" });
  });

  it("重新索引会替换该会话旧成果并持久化", () => {
    indexTaskArtifacts("s1", "任务1", "/w", [toolMessage("edit", "Write a.md", "a.md")]);
    indexTaskArtifacts("s1", "任务1", "/w", [toolMessage("edit", "Write b.md", "b.md")]);
    indexTaskArtifacts("s2", "任务2", "/w", [toolMessage("edit", "Write c.md", "c.md")]);
    expect(loadTaskArtifacts().map((item) => item.path).sort()).toEqual(["/w/b.md", "/w/c.md"]);
  });

  it("合并时以更新的同会话同路径记录为准", () => {
    const base = {
      id: "a", path: "A.md", kind: "edit", title: "Write", toolCallId: "t",
      status: "completed", sessionId: "s", sessionTitle: "old", cwd: "/w",
    } as TaskArtifact;
    expect(mergeTaskArtifacts(
      [{ ...base, updatedAt: 1 }],
      [{ ...base, path: "./A.md", sessionTitle: "new", updatedAt: 2 }],
    )[0].sessionTitle).toBe("new");
  });

  it("大小写不同的产物分别保留，原生确认同一文件才合并", () => {
    const entries = taskArtifactsFromMessages("s", "task", "/w", [
      toolMessage("edit", "Write /w/A.txt", "/w/A.txt"),
      toolMessage("edit", "Write /w/a.txt", "/w/a.txt"),
    ], 1);
    expect(mergeTaskArtifacts(entries)).toHaveLength(2);
    expect(mergeTaskArtifacts(entries.map((item) => ({ ...item, canonicalPath: "/w/A.txt" })))).toHaveLength(1);
  });

  it("加载旧目录时清除误收录的读取文件", () => {
    window.localStorage.setItem("echoagent.task-artifacts.v1", JSON.stringify([{
      id: "config", path: "/home/user/config.toml", kind: "read_file",
      title: "Read /home/user/config.toml", toolCallId: "read-1", status: "completed",
      sessionId: "s1", sessionTitle: "旧任务", cwd: "/work", updatedAt: 1,
    }]));
    expect(loadTaskArtifacts()).toEqual([]);
  });

  it("旧成果缓存不会重新显示运行时计划", () => {
    const base = {
      kind: "edit", title: "Write", toolCallId: "write-plan", status: "completed",
      verifiedOutput: true, sessionId: "01a2ab52-9992-75f2-a560-2c53e64beb59", sessionTitle: "任务", cwd: "/work", updatedAt: 1,
    };
    const stored = `/home/user/.echo-agent/sessions/%2Fwork/${base.sessionId}/plan.md`;
    const exported = "/work/plan.md";
    window.localStorage.setItem("echoagent.task-artifacts.v1", JSON.stringify([stored, exported].map(path => ({ ...base, id: path, path }))));
    expect(loadTaskArtifacts().map(item => item.path)).toEqual([exported]);
  });

  it("从实时索引与旧缓存中移除临时脚本，保留临时目录里明确交付的文件", () => {
    const cwd = "C:\\Work";
    const temp = "C:\\Users\\Taurus\\AppData\\Local\\Temp\\haotian-browser-test";
    const script = temp + "\\logic.mjs";
    const report = temp + "\\report.txt";
    const entries = indexTaskArtifacts("s", "天气", cwd, [
      toolMessage("edit", "Write", script), toolMessage("edit", "Write", report),
      { id: "handoff", role: "assistant", complete: true, parts: [{ kind: "text", text: "[报告](file:///C:/Users/Taurus/AppData/Local/Temp/haotian-browser-test/report.txt)" }] },
    ]);
    expect(entries.map(item => item.path)).toEqual([report]);
    localStorage.setItem("echoagent.task-artifacts.v1", JSON.stringify([
      ...entries, { ...entries[0], id: "old", explicitOutput: undefined, path: script },
    ]));
    expect(loadTaskArtifacts().map(item => item.path)).toEqual([report]);
  });
});
