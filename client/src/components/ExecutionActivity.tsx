import { Check } from "lucide-react";
import { ToolCallCard } from "./ToolCallCard";
import { ToolActivityIcon } from "./ToolActivityIcon";
import type { ExecutionActivity as Activity } from "@/lib/execution-activity";
import type { ToolCallView } from "@/stores/session-store";
import { stageOperationSummary } from "@/lib/execution-stages";
import { toolExecutionState, type ToolExecutionState } from "@/lib/tool-execution-state";
import type { ToolRenderer } from "@/lib/tool-renderers";

const activityKinds: Partial<Record<ToolRenderer, string>> = {
  read: "读取", search: "搜索", edit: "修改", command: "运行命令", weather: "查询天气",
};

export function ExecutionActivity({ activity, current, onOpenTool, onOpenRecords, executionEnded, execution }: {
  activity: Activity;
  current: boolean;
  onOpenTool?: (tool: ToolCallView) => void;
  onOpenRecords: () => void;
  executionEnded: boolean;
  execution?: ReadonlyMap<string, ToolExecutionState>;
}) {
  if (activity.tools.length === 1) return <li className={`execution-process__activity${current ? " execution-process__activity--current" : ""}`} data-execution-activity-id={activity.id}>
    <ToolCallCard tc={activity.tools[0]} onOpen={onOpenTool ?? onOpenRecords}
      appearance="activity" activityLabel={activity.label} activityIcon={<ToolActivityIcon renderer={activity.renderer} />}
      activityKind={activityKinds[activity.renderer]}
      executionState={execution?.get(activity.tools[0].toolCallId)}
      executionEnded={executionEnded} />
  </li>;
  const completed = activity.tools.every(tool => (execution?.get(tool.toolCallId) ?? toolExecutionState(tool, executionEnded)).state === "completed");
  const status = completed ? "已完成" : stageOperationSummary(activity.tools, undefined, executionEnded, execution);
  return <li className="execution-process__activity" data-execution-activity-id={activity.id}>
    <button type="button" className="execution-process__activity-group"
      onClick={onOpenRecords} aria-label={`${activity.label} · ${status}，查看全部过程`}>
      <ToolActivityIcon renderer={activity.renderer} />
      <span>{activity.label}</span>
      {completed ? <Check size={13} className="execution-process__activity-check" aria-hidden="true" />
        : <small>{status}</small>}
    </button>
  </li>;
}
