import { describe, it, expect } from "vitest";
import {
  parseSubagentName,
  deriveSubagents,
  isSubagentTool,
} from "../subagents";
import type { ChatMessage } from "@/stores/session-store";

function tcMsg(
  toolCallId: string,
  title: string,
  kind: string,
  status: "in_progress" | "completed" | "failed",
  rawInput?: unknown,
  resultText?: string,
  promptId?: string,
): ChatMessage {
  return {
    id: toolCallId,
    role: "assistant",
    complete: true,
    promptId,
    parts: [
      {
        kind: "tool_call",
        toolCall: {
          toolCallId,
          title,
          kind,
          status,
          content: resultText ? [{ type: "text", text: resultText }] : [],
          rawInput,
        },
      },
    ],
  };
}

describe("parseSubagentName", () => {
  it("Spawn subagent: <name> 格式", () => {
    expect(parseSubagentName("Spawn subagent: reviewer")).toBe("reviewer");
  });
  it("使用 <name> 执行 格式", () => {
    expect(parseSubagentName("使用 审查员 执行代码审查")).toBe("审查员");
  });
  it("其它标题截断 40 字", () => {
    const long = "x".repeat(50);
    const r = parseSubagentName(long);
    expect(r.length).toBe(41); // 40 + …
    expect(r.endsWith("…")).toBe(true);
  });
  it("空标题回退", () => {
    expect(parseSubagentName("")).toBe("(subagent)");
  });
  it("task 工具标题保留任务摘要而不是误用 subagent_type", () => {
    expect(
      parseSubagentName("Task: review the code", {
        subagent_type: "general-purpose",
        prompt: "...",
      }),
    ).toBe("review the code");
  });
  it("raw_input.description 是最准确的任务摘要", () => {
    expect(
      parseSubagentName("Task: fallback", {
        description: "审查会话回放",
        subagent_type: "explore",
      }),
    ).toBe("审查会话回放");
  });
  it("task 工具标题无 raw_input 时回退到 Task: 后的描述", () => {
    expect(parseSubagentName("Task: review the code")).toBe("review the code");
  });
  it("从 raw_input.subagentType (camelCase) 提取", () => {
    expect(parseSubagentName("running", { subagentType: "explore" })).toBe("explore");
  });
});

describe("isSubagentTool", () => {
  it("spawn_subagent / subagent / spawn 命中", () => {
    expect(isSubagentTool({ kind: "spawn_subagent", status: "completed", title: "", toolCallId: "", content: [] })).toBe(true);
    expect(isSubagentTool({ kind: "Subagent", status: "completed", title: "", toolCallId: "", content: [] })).toBe(true);
    expect(isSubagentTool({ kind: "spawn", status: "completed", title: "", toolCallId: "", content: [] })).toBe(true);
  });
  it("EchoAgent 原生 task 工具 (kind=task) 命中", () => {
    expect(isSubagentTool({ kind: "task", status: "completed", title: "Task: do x", toolCallId: "toolu_1", content: [] })).toBe(true);
  });
  it("kind 缺省但 title 以 Task: 开头也命中（kind 序列化为 other）", () => {
    expect(isSubagentTool({ kind: "other", status: "completed", title: "Task: explore repo", toolCallId: "x", content: [] })).toBe(true);
  });
  it("raw_input 带 subagent_type 字段命中", () => {
    expect(isSubagentTool({ kind: "other", status: "completed", title: "running", toolCallId: "x", content: [], rawInput: { subagent_type: "plan" } })).toBe(true);
  });
  it("其它 kind / 普通 title 不命中", () => {
    expect(isSubagentTool({ kind: "edit", status: "completed", title: "Edit x", toolCallId: "", content: [] })).toBe(false);
    expect(isSubagentTool({ kind: "read_file", status: "completed", title: "Read y", toolCallId: "", content: [] })).toBe(false);
  });
});

describe("deriveSubagents", () => {
  it("从 spawn_subagent tool_call 派生", () => {
    const list = deriveSubagents([
      tcMsg("t1", "Spawn subagent: coder", "spawn_subagent", "completed"),
    ]);
    expect(list).toHaveLength(1);
    expect(list[0].name).toBe("coder");
    expect(list[0].isSpawn).toBe(true);
    expect(list[0].status).toBe("completed");
  });
  it("从 EchoAgent task 工具调用派生（kind=task + subagent_type）", () => {
    const list = deriveSubagents([
      tcMsg("t1", "Task: review code", "task", "in_progress", {
        subagent_type: "general-purpose",
        description: "审查代码",
        prompt: "完整审查代码并给出证据",
      }),
    ]);
    expect(list).toHaveLength(1);
    expect(list[0].name).toBe("审查代码");
    expect(list[0].subagentType).toBe("general-purpose");
    expect(list[0].taskPrompt).toBe("完整审查代码并给出证据");
    expect(list[0].isSpawn).toBe(true);
  });
  it("从持久化工具结果恢复真实 id、统计与最终产出", () => {
    const list = deriveSubagents([
      tcMsg(
        "tool-call-9",
        "Task: analyze persistence",
        "task",
        "completed",
        { subagent_type: "explore", description: "分析持久化" },
        "找到回放方法不一致。\n\n<subagent_meta>id=child-9, type=explore, tool_calls=8, turns=2, duration_ms=3500</subagent_meta>\n\n<subagent_result>\nsubagent_id: child-9\nsubagent_type: explore\n</subagent_result>",
        "prompt-2",
      ),
    ]);
    expect(list[0]).toMatchObject({
      id: "tool-call-9",
      subagentId: "child-9",
      childSessionId: "child-9",
      parentPromptId: "prompt-2",
      description: "分析持久化",
      subagentType: "explore",
      toolCallCount: 8,
      turnCount: 2,
      durationMs: 3500,
      output: "找到回放方法不一致。",
    });
  });
  it("忽略非 subagent 的 tool_call", () => {
    expect(deriveSubagents([tcMsg("t1", "Edit x", "edit", "completed")])).toEqual([]);
  });
  it("同 toolCallId 去重", () => {
    const list = deriveSubagents([
      tcMsg("t1", "Spawn subagent: a", "spawn_subagent", "completed"),
      tcMsg("t1", "Spawn subagent: a", "spawn_subagent", "completed"),
    ]);
    expect(list).toHaveLength(1);
  });
  it("保持首次出现顺序", () => {
    const list = deriveSubagents([
      tcMsg("t1", "Spawn subagent: a", "spawn_subagent", "completed"),
      tcMsg("t2", "Spawn subagent: b", "spawn_subagent", "in_progress"),
    ]);
    expect(list.map((x) => x.name)).toEqual(["a", "b"]);
  });
  it("空消息返回空", () => {
    expect(deriveSubagents([])).toEqual([]);
  });
});
