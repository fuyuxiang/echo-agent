import { useEffect, useState } from "react";
import { FolderOpen, History, Settings2 } from "lucide-react";
import {
  assistantActions, assistantActivity, assistantFiles, assistantResolveAction, assistantSendFile, assistantPickAndSend, assistantRestoreParts, assistantOpenFile,
  type AssistantAction, type AssistantActivity, type AssistantFile,
} from "@/lib/assistant-client";
import { flushProjectPersistence } from "@/stores/projects-store";
import { friendlyError } from "@/lib/error-format";
import { Button } from "./Button";

export function AssistantControls({ sessionId, refresh, localOnly, historyOnly, canSwitch, onSwitch, onSettings, onOpenTask }: {
  sessionId: string;
  refresh: number;
  localOnly: boolean;
  historyOnly?: boolean;
  canSwitch: boolean;
  onSwitch: () => void;
  onSettings: () => void;
  onOpenTask: (sessionId: string) => void;
}) {
  const [actions, setActions] = useState<AssistantAction[]>([]);
  const [files, setFiles] = useState<AssistantFile[]>([]);
  const [activity, setActivity] = useState<AssistantActivity[]>([]);
  const [showActivity, setShowActivity] = useState(false);
  const [showFiles, setShowFiles] = useState(false);
  const [busy, setBusy] = useState<string>();
  const [hint, setHint] = useState("");
  const [changed, setChanged] = useState(0);

  useEffect(() => {
    let alive = true;
    let loading = false;
    const load = async () => {
      if (loading) return;
      loading = true;
      const [actions, files, activity] = await Promise.allSettled([
        assistantActions(sessionId), historyOnly ? Promise.resolve([]) : assistantFiles(sessionId),
        showActivity ? assistantActivity() : Promise.resolve([]),
      ]);
      loading = false;
      if (!alive) return;
      if (actions.status === "fulfilled") setActions(actions.value);
      if (files.status === "fulfilled") setFiles(files.value);
      if (activity.status === "fulfilled") setActivity(activity.value);
      const failure = [actions, files, activity].find(result => result.status === "rejected");
      if (failure?.status === "rejected") setHint(friendlyError(failure.reason));
    };
    load();
    const timer = window.setInterval(load, 4000);
    return () => { alive = false; window.clearInterval(timer); };
  }, [sessionId, refresh, showActivity, changed, historyOnly]);

  async function act(key: string, run: () => Promise<string>) {
    setBusy(key);
    setHint("");
    try {
      const message = await run();
      if (message !== "已取消文件选择" && message !== "已取消分卷选择") setHint(message);
    } catch (error) {
      setHint(friendlyError(error));
    } finally {
      setChanged(previous => previous + 1);
      setBusy(undefined);
    }
  }

  return (
    <div className="assistant-controls">
      <div className="assistant-controls__toolbar">
        <span className="assistant-controls__scope">{historyOnly ? "历史记录" : localOnly ? "仅桌面" : "微信共用"}</span>
        {(canSwitch || historyOnly) && <Button variant="ghost" size="compact" onClick={onSwitch}>{localOnly && !historyOnly ? "打开微信共用对话" : "打开仅桌面对话"}</Button>}
        {!historyOnly && <Button variant="ghost" size="compact" aria-expanded={showFiles} onClick={() => setShowFiles(value => !value)}>
          <FolderOpen size={15} aria-hidden="true" />文件与交付物{files.length > 0 && `（${files.length}）`}
        </Button>}
        <Button variant="ghost" size="compact" aria-expanded={showActivity} onClick={() => setShowActivity(value => !value)}>
          <History size={15} aria-hidden="true" />活动记录
        </Button>
        <Button variant="ghost" size="compact" onClick={onSettings}><Settings2 size={15} aria-hidden="true" />助理设置</Button>
      </div>
      {historyOnly && <p role="status">此对话的授权范围已变化。你可以在这里查看记录。</p>}
      {actions.map(action => <section key={action.id} className="assistant-controls__item" aria-label="待确认的助理操作">
        <div><strong>{action.title}</strong><p>{action.detail}</p>
          {action.status === "unknown" && <p>上次执行结果待核验，请先查看原任务及成果。</p>}
          {action.status === "running" && <p role="status">正在处理，等待回执。</p>}
        </div>
        {action.target && <Button type="button" onClick={() => onOpenTask(action.target!)}>打开任务</Button>}
        {!historyOnly && action.status !== "unknown" && action.status !== "running" && <Button type="button" disabled={!!busy} onClick={() => void act(action.id, async () => {
          await flushProjectPersistence();
          return assistantResolveAction(sessionId, action.id, true);
        })}>{action.status === "ready" ? "继续提交" : "确认"}</Button>}
        {action.status !== "running" && <Button type="button" disabled={!!busy} onClick={() => void act(action.id, () => assistantResolveAction(sessionId, action.id, false))}>
          {action.status === "unknown" ? "核对后关闭" : action.status === "ready" ? "取消提交" : "拒绝"}
        </Button>}
      </section>)}
      {!historyOnly && showFiles && <div className="assistant-controls__files">
        <div className="assistant-controls__toolbar">
        {canSwitch && <Button type="button" disabled={!!busy} onClick={() => void act("pick-files", assistantPickAndSend)}>选文件发到微信</Button>}
        <Button type="button" disabled={!!busy} onClick={() => void act("restore-parts", () => assistantRestoreParts(sessionId))}>重组微信文件分卷</Button>
        </div>
        {files.map(file => <div key={file.id} className="assistant-controls__item">
          <span title={file.path}>{file.name}</span>
          <Button type="button" disabled={!!busy} onClick={() => void act(file.id, async () => {
            await assistantOpenFile(file.path);
            return "";
          })}>打开文件</Button>
          {canSwitch && <Button type="button" disabled={!!busy} onClick={() => void act(file.id, async () => {
            const split = file.size > 20 * 1024 * 1024 && !file.name.toLowerCase().endsWith(".wav");
            const parts = await assistantSendFile(sessionId, file.id, split);
            if (parts <= 1) return "已加入微信附件发送队列";
            return split
              ? `${parts} 个附件已加入微信发送队列，在桌面按清单重组后打开`
              : `录音已拆成 ${parts} 段并加入微信发送队列`;
          })}>{file.size > 20 * 1024 * 1024 ? (file.name.toLowerCase().endsWith(".wav") ? "分段发到微信" : "分卷发到微信") : "发送到微信"}</Button>}
        </div>)}
      </div>}
      {showActivity && <div className="assistant-controls__activity">
        {activity.length ? activity.map((entry, index) => <div key={entry.at + index} className="assistant-controls__item">
          <span>{entry.title} · {entry.status}</span>
          <time dateTime={entry.at}>{new Date(entry.at).toLocaleString()}</time>
          {entry.sessionId && entry.sessionId !== sessionId && (
            <Button type="button" onClick={() => onOpenTask(entry.sessionId!)}>打开任务</Button>
          )}
        </div>) : <p>暂无活动记录</p>}
      </div>}
      {hint && <p role="status">{hint}</p>}
    </div>
  );
}
