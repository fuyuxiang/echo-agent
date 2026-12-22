import { ChevronRight, History, ListChecks, SquarePen, Users } from "lucide-react";
import type { UnifiedTask } from "@/lib/project-tasks";
import type { SessionSummary } from "@/lib/types";

interface Props {
  rows: UnifiedTask[];
  sessions: Map<string, SessionSummary>;
  hasChange: (row: UnifiedTask) => boolean;
  onCreate: () => void;
  onTasks: () => void;
  onDetails: (id: string) => void;
  onResume?: (id: string) => void;
  onStartTeam?: () => void;
}

export function ProjectSessionHistory({ rows, sessions, hasChange, onTasks, onCreate, onDetails, onResume, onStartTeam }: Props) {
  // Shared executions must resume through the task detail's ownership and run checks.
  const conversations = rows.flatMap(row => {
    const id = row.sessionId;
    if (!id || (!row.private && !row.remote)) return [];
    const session = sessions.get(id);
    if (session?.archived ?? row.local?.sessionArchived) return [];
    const time = Date.parse(session?.updatedAt ?? row.local?.createdAt ?? "") || row.remote?.updatedAt || 0;
    return [{ row, id, time }];
  }).sort((a, b) => b.time - a.time);
  return <div className="project-session-history">
    <div className="project-task-actions">
      <button type="button" className="pd-btn" onClick={onCreate}><SquarePen size={15} />新建会话</button>
      {onStartTeam && <button type="button" className="pd-btn" onClick={onStartTeam}><Users size={15} />发起团队任务</button>}
      <button type="button" className="pd-btn pd-btn--ghost" onClick={onTasks}><ListChecks size={15} />全部任务</button>
    </div>
    {!conversations.length && <p className="project-workspace-hint">暂无会话记录。可在全部任务中查看待办和已归档会话。</p>}
    {conversations.map(({ row, id, time }) => {
      const changed = hasChange(row);
      const direct = !changed && row.private && onResume && !row.local?.returnedAt;
      return <div key={row.id} className="project-session-row">
        <button type="button" className="project-session-link" onClick={() => direct ? onResume(id) : onDetails(row.id)}>
          <History size={16} aria-hidden="true" />
          <span><strong>{row.title}</strong><small>{row.private ? "仅自己可见" : "团队任务"}
            {changed && " · 执行依据已变更"}{!!time && <> · {new Date(time).toLocaleDateString()}</>}</small></span>
        </button>
        <button type="button" className="pd-btn pd-btn--ghost" onClick={() => onDetails(row.id)} aria-label={`查看详情 ${row.title}`}>
          详情<ChevronRight size={14} />
        </button>
      </div>;
    })}
  </div>;
}
