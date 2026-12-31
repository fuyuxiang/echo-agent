import { useState } from "react";
import { ArrowUpRight, CheckCircle2, FileSearch, Undo2 } from "lucide-react";
import type { TaskArtifact } from "@/lib/artifact-catalog";
import { PROJECT_TASK_STATES, type ProjectTaskState } from "@/lib/project-workspace-model";
import type { TeamProjectSnapshot, OpenTeamExecution, TeamTask } from "@/lib/team-project-client";
import { Button, InlineButton } from "./Button";
import { FileBadge } from "./ProjectChatLibrary";
import "@/styles/project-execution-card.css";

export function ProjectExecutionCard({task, snapshot, state, actor, output, onOpen, onPreview, onExecution, onOrigin}:{
  task:TeamTask; snapshot:TeamProjectSnapshot; state:ProjectTaskState; actor?:string; output?:TaskArtifact;
  onOpen:()=>void; onPreview:(file:TaskArtifact)=>void; onExecution?:OpenTeamExecution; onOrigin?:()=>void;
}) {
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const run=snapshot.runs?.filter(item=>item.taskId===task.id).sort((a,b)=>b.updatedAt-a.updatedAt)[0];
  const owner=!!actor && task.assigneeId===actor && snapshot.role!=="viewer";
  const ownRun=owner && run?.actorId===actor;
  const delivery=task.deliveryStatus ?? task.delivery?.status;
  const file=ownRun && run.status==="completed" && output?.sessionId===run.sessionId && state==="review" &&
    !task.executionBusy && (!delivery || delivery==="returned" && task.delivery?.reviewedAt &&
      output.producedAt && output.producedAt>task.delivery.reviewedAt) ? output : undefined;
  const expired=state==="unknown" && task.status==="in_progress";
  const label = expired ? "状态待检查" : file ? "已生成" : state==="running" ? "执行中" :
    state==="attention" ? "等待确认" : delivery && state!=="pending" ?
      ({submitted:"审核中",accepted:"已通过",published:"已发布",returned:"需修改"})[delivery]
      : state==="blocked" && run?.status==="failed" ? "执行失败"
      : state==="blocked" && run?.status==="cancelled" ? "已停止" : PROJECT_TASK_STATES[state].label;
  const reason = expired ? "执行授权已过期，请打开任务核对执行记录后再接手。"
    : state==="attention" ? "请进入执行会话处理授权或补充信息。"
    : state==="blocked" ? task.dependencyIssue || task.delivery?.reviewNote || run?.summary || PROJECT_TASK_STATES.blocked.hint
    : state==="waiting" ? PROJECT_TASK_STATES.waiting.hint
    : state==="pending" ? "任务已创建，尚未启动。" : undefined;
  const actorName=snapshot.members.find(m=>m.userId===task.creatorId)?.displayName;
  const canOpen=onExecution && ownRun && !expired && !run.executionExpired && state!=="waiting" &&
    (run.status==="running" || !task.executionBusy);
  return <article className="project-execution-card" aria-label="任务进度">
    <InlineButton className="project-execution-head" aria-label={"任务 · "+task.title} onClick={onOpen}>
      <strong>{task.title}</strong><span role="status" data-done={!!file || delivery==="published" || undefined}>
        {file && <CheckCircle2 size={14}/>}{label}
      </span>
    </InlineButton>
    <div className="project-execution-meta">
      <Undo2 size={14}/>{actorName ? actorName+" 发起" : task.assigneeName || "项目任务"}
      {onOrigin && <InlineButton onClick={onOrigin}>来源消息</InlineButton>}
      {canOpen && <InlineButton disabled={busy} onClick={async()=>{
        if(busy) return;
        setError(""); setBusy(true);
        try { await onExecution(snapshot,run); } catch(e) { setError(String(e).replace(/^Error:\s*/,"")); }
        finally {setBusy(false);}
      }}>打开执行会话<ArrowUpRight size={13}/></InlineButton>}
    </div>
    {reason && <p>{reason}</p>}
    {error && <p role="alert">{error}</p>}
    {file && <>
      <InlineButton className="project-execution-file" onClick={()=>onPreview(file)}>
        <FileBadge name={file.path}/><strong>{file.path.split(/[\\/]/).pop()}</strong><ArrowUpRight size={15}/>
      </InlineButton>
      <p>文件已保存在本机，尚未发布给群成员。</p>
      <Button variant="primary" onClick={()=>onPreview(file)}><FileSearch size={15}/>预览文件</Button>
    </>}
    {!file && <InlineButton className="project-execution-more" onClick={onOpen}>
      {expired || state==="pending" ? "查看任务" : "执行记录与成果"}<ArrowUpRight size={14}/>
    </InlineButton>}
  </article>;
}
