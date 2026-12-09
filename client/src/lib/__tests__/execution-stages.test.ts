import { describe, expect, it } from "vitest";
import { executionStages } from "../execution-stages";
import type { MessagePart, ToolCallView } from "@/stores/session-store";

const discovery = (id: string, status: ToolCallView["status"] = "completed"): MessagePart => ({
  kind: "tool_call", streamId: "1", toolCall: { toolCallId: id, toolName: "SearchTool", kind: "other",
    title: 'Search tools: "南京 天气"', status, content: [] },
});
describe("execution stages", () => {
  it("同一生成中部分事件缺失计划元数据时，不把说明和工具拆散", () => {
    const stages = executionStages([
      { kind: "text", text: "核对来源和关键条件", streamId: "1", stageTitle: "确认条件" },
      { kind: "thought", text: "并行执行", streamId: "1" },
      { ...discovery("a"), stageTitle: "确认条件" },
    ]);
    expect(stages).toHaveLength(1);
    expect(stages[0].progress[0].text).toBe("核对来源和关键条件");
    expect(stages[0].title).toBe("确认条件");
    expect(stages[0].planned).toBe(true);
  });
  it("说明与工具按实际生成归组，原始思考保持为次要信息", () => {
    const stages = executionStages([
      { kind: "thought", text: "让我并行发起", streamId: "1" }, discovery("a"),
      { kind: "text", text: "核对实时信息来源", streamId: "1" }, discovery("b"),
      { kind: "text", text: "正在整理行程", streamId: "2" },
    ]);
    expect(stages).toHaveLength(2);
    expect(stages[0].progress[0].text).toBe("核对实时信息来源");
    expect(stages[0].thoughts).toHaveLength(1);
    expect(stages[0].title).toBe("核对实时信息来源");
    expect(stages[0].title).not.toContain("天气");
    expect(stages.every(stage => !stage.planned)).toBe(true);
  });
  it("真实计划标题跨生成保持阶段，计划更新只影响后续记录", () => {
    const stages = executionStages([
      { kind: "text", text: "第一步", streamId: "1", stageTitle: "核对条件" },
      { ...discovery("a"), streamId: "2", stageTitle: "核对条件" },
      { kind: "text", text: "第二步", streamId: "2", stageTitle: "整理路线" },
    ]);
    expect(stages.map(stage => stage.title)).toEqual(["核对条件", "整理路线"]);
    expect(stages[0].parts).toHaveLength(2);
  });
  it("阶段标题使用开头的任务说明，流式追加长内容不会改成末尾套话", () => {
    const opening = "核对官方资料。";
    const initial = executionStages([{ kind: "text", text: opening, streamId: "1" }]);
    const extended = executionStages([{ kind: "text", text: opening + "过程记录。".repeat(1000) + "请稍候。", streamId: "1" }]);
    expect(initial[0].title).toBe("核对官方资料");
    expect(extended[0].title).toBe(initial[0].title);
  });
  it("旧记录用工具之后的新说明开启阶段，空白说明仍保留在原始事件中", () => {
    const legacyTool = { ...discovery("legacy"), streamId: undefined };
    const blank = { kind: "text", text: " " } as const;
    const next = { kind: "text", text: "整理已有结果" } as const;
    const stages = executionStages([legacyTool, blank, next]);
    expect(stages.map(stage => stage.id)).toEqual(["legacy:0", "legacy:1"]);
    expect(stages[0].parts).toEqual([legacyTool]);
    expect(stages[1].parts).toEqual([blank, next]);
    expect(stages[1].progress).toEqual([next]);
  });
});

it.each(["```ts", "~~~markdown"])("keeps a stage heading based on public prose after a %s fence", opening => {
  const closing = opening.startsWith("~") ? "~~~" : "```";
  const text = `${opening}\n${"implementation detail\n".repeat(300)}${closing}\n\n当前需要核对授权范围。随后生成报告。`;
  const [stage] = executionStages([
    { kind: "thought", text: "Unpublished reasoning" },
    { kind: "text", phase: "commentary", text },
  ]);
  expect(stage.title).toBe("当前需要核对授权范围");
  expect(stage.progress[0].text).toBe(text);
});
