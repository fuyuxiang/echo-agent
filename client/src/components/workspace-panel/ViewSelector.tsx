import { InlineButton } from "@/components/Button";
import type { KeyboardEvent } from "react";
import type { WorkspaceView } from "@/lib/use-unified-tabs";

const views = [
  { value: "plan", label: "计划" },
  { value: "subagents", label: "运行" },
] as const;

/** Plan and execution share a workspace tab and retain their own local navigation. */
export function ViewSelector({ view, onChange, showPlan = true, showExecution = true }: {
  view: WorkspaceView; onChange: (value: WorkspaceView) => void; showPlan?: boolean; showExecution?: boolean;
}) {
  if (view !== "plan" && view !== "subagents") return null;
  const available = views.filter(item => item.value === "plan" ? showPlan : showExecution);
  if (available.length === 0) return null;
  const selectByKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowRight", "ArrowLeft", "Home", "End"].includes(event.key)) return;
    const next = event.key === "Home" ? 0 : event.key === "End" ? available.length - 1
      : (available.findIndex(item => item.value === view) + 1) % available.length;
    event.preventDefault();
    event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
    onChange(available[next].value);
  };
  return <div className="workspace-task-tabs" role="tablist" aria-label="任务视图" onKeyDown={selectByKey}>
    {available.map(item => <InlineButton type="button" role="tab" key={item.value} aria-selected={view === item.value}
      tabIndex={view === item.value ? 0 : -1} onClick={() => onChange(item.value)}>{item.label}</InlineButton>)}
  </div>;
}
