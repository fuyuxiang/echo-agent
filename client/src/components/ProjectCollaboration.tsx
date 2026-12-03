import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "./Button";
import { useAppDialog } from "./AppDialog";
import { ToolCallDetailBody } from "./ToolCallCard";
import { GroupInteractions } from "@/features/groups/GroupInteractions";
import { GroupReply } from "@/features/groups/GroupReply";
import { GroupTaskNotice } from "@/features/groups/GroupTaskNotice";
import { GroupWorkList } from "@/features/groups/GroupWorkList";
import { groupControl, groupSnapshot, terminalWork, type Group } from "@/features/groups/group-client";
import { activeRequest, groupActivity, groupRequests, publicGroupMessages, requestLabels } from "@/features/groups/group-presentation";
import { useGroupStore } from "@/features/groups/group-store";
import { friendlyError } from "@/lib/error-format";
import { createMarkdownHostConfig, openLocalPath } from "@/lib/markdown-host";
import type { ProjectChatMessage } from "@/lib/project-conversation";
import type { ToolCallView } from "@/stores/session-store";

type LaunchLink = NonNullable<ProjectChatMessage["collaboration"]>;
type Control = Parameters<typeof groupControl>[1];

export function ProjectCollaboration({ messageId, link, failure, onRetry }: {
  messageId: string;
  link: LaunchLink;
  failure?: string;
  onRetry?: (messageId: string) => Promise<void>;
}) {
  const { groupId, state } = link;
  const revision = useGroupStore(store => store.groups.find(group => group.id === groupId)?.revision);
  const [group, setGroup] = useState<Group>();
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [tool, setTool] = useState<ToolCallView>();
  const pending = useRef(false);
  const { requestConfirmation, dialog } = useAppDialog(groupId);
  const cwd = group?.cwd;
  const markdown = useMemo(() => createMarkdownHostConfig({ cwd, onToast: setError }), [cwd]);

  useEffect(() => {
    if (revision === undefined && state !== "done" && state !== "uncertain") return;
    let current = true;
    void groupSnapshot(groupId).then(snapshot => {
      if (current && snapshot.id === groupId) setGroup(snapshot);
    }).catch(reason => {
      if (current && state === "done") setError(friendlyError(reason));
    });
    return () => { current = false; };
  }, [attempt, groupId, revision, state]);

  const run = async (action: () => Promise<void>) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError(undefined);
    try {
      await action();
      setAttempt(value => value + 1);
    } catch (reason) {
      setError(friendlyError(reason));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  const control = (action: Control, workId?: string) => {
    const perform = () => run(() => groupControl(groupId, action, workId));
    if (action === "retry") {
      requestConfirmation({
        title: "核对后继续这项工作？",
        description: "请先查看本次任务已有的结果和文件，再继续处理未完成的部分。",
        confirmLabel: "继续工作",
        action: perform,
      });
    } else void perform();
  };

  const retryLaunch = () => {
    if (!onRetry) return;
    const perform = () => run(() => onRetry(messageId));
    if (state === "uncertain") {
      requestConfirmation({
        title: "核对后继续启动协作？",
        description: "上次启动中断。请先检查已有成果和执行记录。",
        confirmLabel: "继续启动",
        action: perform,
      });
    } else void perform();
  };

  const request = group && groupRequests(group).find(item => item.id === messageId);
  const scopedWorks = group?.works.filter(work => work.rootId === messageId) ?? [];
  const works = new Map(scopedWorks.map(work => [work.id, work]));
  const sessionOwners = new Map(scopedWorks.flatMap(work => work.sessionId && !terminalWork(work.status)
    ? [[work.sessionId, work.memberId] as const] : []));
  const replies = group ? publicGroupMessages(group).filter(message => message.kind === "assistant" && message.workId && works.has(message.workId)) : [];
  const activity = group && request ? groupActivity({ ...group, works: scopedWorks }) : "";
  const launchState = state === "failed" ? "协作启动失败" : state === "uncertain" ? "需要核对启动状态"
    : state === "cancelled" ? "已取消派发" : "正在准备协作";
  const status = request ? (group?.paused && activeRequest(request) ? "派发已暂停" : requestLabels[request.state]) : launchState;
  const canControl = Boolean(group && !group.archived);

  return <section className="project-collaboration" aria-label="协作任务">
    <header className="project-collaboration__header">
      <strong>协作任务</strong><span role="status">{activity || status}</span>
      {request && activeRequest(request) && canControl && <div className="project-collaboration__controls">
        {group?.paused && <Button size="compact" variant="ghost" disabled={busy} onClick={() => control("resume")}>继续派发</Button>}
        <Button size="compact" variant="ghost" disabled={busy || request.state === "stopping"}
          onClick={() => control("stop_request", request.id)}>停止协作</Button>
      </div>}
    </header>
    {!!(error || !request && failure) && <p className="project-inline-error" role="alert">{error || failure}</p>}
    {!request && onRetry && (state === "failed" || state === "uncertain") && <Button size="compact" disabled={busy} onClick={retryLaunch}>
      {state === "uncertain" ? "核对后继续启动" : "重试启动"}
    </Button>}
    {state === "done" && error && !request && <Button size="compact" onClick={() => {
      setError(undefined);
      setAttempt(value => value + 1);
    }}>重新读取协作记录</Button>}
    {group && request && <>
      {[...sessionOwners].map(([session, member]) => <GroupInteractions key={session} session={session}
        member={group.members.find(item => item.id === member)?.name ?? "专家"} onToast={setError} />)}
      {replies.map(message => <GroupReply key={message.id} message={message}
        member={group.members.find(member => member.id === message.memberId)}
        coordinator={message.memberId === group.coordinatorId} conclusion={message.id === request.finalMessageId}
        complete={terminalWork(works.get(message.workId!)?.status ?? "")} config={markdown} onToast={setError} />)}
      <GroupTaskNotice group={group} request={request} busy={busy} onControl={control} onDetails={() => setDetailsOpen(true)} />
      <details open={detailsOpen} onToggle={event => setDetailsOpen(event.currentTarget.open)}>
        <summary>查看分工与执行记录</summary>
        {detailsOpen && <GroupWorkList group={group} requestId={request.id} busy={busy}
          onControl={control} onOpenTool={setTool} />}
        {detailsOpen && tool && <section className="group-tool-detail">
          <Button size="compact" variant="ghost" onClick={() => setTool(undefined)}>收起工具记录</Button>
          <ToolCallDetailBody tc={tool} executionEnded={tool.status === "completed" || tool.status === "failed"}
            onOpenPath={path => void openLocalPath(path, { cwd, onToast: setError })} />
        </section>}
      </details>
    </>}
    {dialog}
  </section>;
}
