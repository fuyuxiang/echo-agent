import { InlineButton } from "@/components/Button";
import { useState } from "react";
import { authorizeExecution, localApproval, revokeExecution } from "@/lib/project-execution-grants";
import type { TeamTask } from "@/lib/team-project-client";

export function ProjectExecutionGrant({ projectId, localId, task, model, refresh, canStart }: {
  projectId: string; localId: string; task: TeamTask; model?: string; refresh: () => Promise<void>; canStart: boolean;
}) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const grant = task.executionGrant;
  const local = grant && localApproval(grant.id);
  const run = async () => {
    setBusy(true); setError("");
    try {
      if (grant) await revokeExecution(projectId, task.id, grant.id);
      else if (model && canStart) await authorizeExecution(projectId, localId, task, model);
      setConfirm(false);
      await refresh();
    } catch (e) { setError(String(e).replace(/^Error:\s*/, "")); await refresh(); }
    finally { setBusy(false); }
  };
  return <section className="project-task-section">
    {grant ? <>
      <p>{local?.recipientChanged ? "模型连接已变化或无法核实，请取消原授权后重新核对接收方。" :
        local?.failed ? "自动启动未确认，请查看执行记录。取消授权后可手动启动。" :
        local ? "已授权本机，等待材料就绪和桌面端在线。" : "本机没有对应的执行授权，等待授权设备在线。"}
        有效至 {new Date(grant.expiresAt).toLocaleString()}。</p>
      <InlineButton className="pd-btn" disabled={busy} onClick={() => void run()}>取消执行授权</InlineButton>
    </> : confirm ? <>
      <p>材料就绪后，Echo 将在本机独立目录用 {model} 执行一次。使用本任务引用的资料和前置任务已发布的成果，工具按「询问」模式运行。执行报告对项目成员可见，文件需单独发布。</p>
      {!!task.chatFileInputs?.length && <p>本次还会读取群附件「{task.chatFileInputs.map(file => file.name).join("」「")}」。来源变化后授权失效。</p>}
      <p>授权 24 小时内有效，任务变更后失效。桌面端关闭或离线时等待恢复。</p>
      <div className="project-task-actions">
        <InlineButton className="pd-btn" disabled={busy} onClick={() => setConfirm(false)}>取消</InlineButton>
        <InlineButton className="pd-btn pd-btn--primary" disabled={busy || !canStart || !model} onClick={() => void run()}>确认授权一次</InlineButton>
      </div>
    </> : <>
      <InlineButton className="pd-btn" disabled={busy || !canStart || !model} onClick={() => setConfirm(true)}>授权 Echo 自动启动</InlineButton>
      {(!canStart || !model) && <p>自动启动需要可用的项目模型和「询问」权限模式。</p>}
    </>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
