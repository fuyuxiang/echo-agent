import type { MessagePart, ToolCallView } from "@/stores/session-store";
import { activeToolLabel } from "./execution-process";
import { progressStageTitle } from "./execution-process-preview";

export interface ExecutionStage {
  id: string;
  title: string;
  /** Only real plan snapshots represent numbered task stages. */
  planned: boolean;
  parts: MessagePart[];
  progress: Extract<MessagePart, { kind: "text" }>[];
  thoughts: Extract<MessagePart, { kind: "thought" }>[];
  tools: ToolCallView[];
}

/** Group real events, without inventing a plan, milestones or completion. */
export function executionStages(parts: MessagePart[]): ExecutionStage[] {
  const stages: ExecutionStage[] = [];
  let stage: ExecutionStage | undefined;
  let stageKey: string | undefined;
  let planTitle: string | undefined;
  let streamIds = new Set<string>();
  for (const part of parts) {
    const key = part.stageTitle ? `plan:${part.stageTitle}` : part.streamId ? `stream:${part.streamId}` : undefined;
    const sameStream = Boolean(part.streamId && streamIds.has(part.streamId));
    const samePlan = Boolean(part.stageTitle && part.stageTitle === planTitle);
    const changedPlan = Boolean(part.stageTitle && planTitle && part.stageTitle !== planTitle);
    const newStreamOrPlan = key !== undefined && key !== stageKey && !sameStream && !samePlan;
    const legacyProgressAfterTool = !key && !stageKey && part.kind === "text" && !!stage?.tools.length;
    if (!stage || changedPlan || newStreamOrPlan || legacyProgressAfterTool) {
      stageKey = key;
      planTitle = undefined;
      streamIds = new Set();
      stage = { id: `${key ?? "legacy"}:${stages.length}`, title: "分析任务", planned: false, parts: [], progress: [], thoughts: [], tools: [] };
      stages.push(stage);
    }
    if (part.streamId) streamIds.add(part.streamId);
    if (part.stageTitle) {
      planTitle = part.stageTitle;
      stage.title = planTitle;
      stage.planned = true;
    }
    stage.parts.push(part);
    if (part.kind === "text" && part.text.trim()) stage.progress.push(part);
    if (part.kind === "thought" && part.text.trim()) stage.thoughts.push(part);
    if (part.kind === "tool_call") stage.tools.push(part.toolCall);
  }
  for (const stage of stages) {
    if (stage.planned) continue;
    const description = stage.progress[0] && progressStageTitle(stage.progress[0].text);
    if (description) {
      // Quote a real public stage description, never raw reasoning or an
      // invented plan. Long descriptions remain fully available in the stage.
      stage.title = description;
      continue;
    }
    const runningTool = [...stage.tools].reverse().find(tool => tool.status === "in_progress");
    const lastTool = stage.tools[stage.tools.length - 1];
    if (runningTool) stage.title = activeToolLabel(runningTool);
    else if (lastTool) stage.title = activeToolLabel(lastTool).replace(/^正在/, "");
  }
  return stages;
}
