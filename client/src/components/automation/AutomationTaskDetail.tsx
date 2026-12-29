import { AUTOMATION_TEMPLATES } from "./template-config";
import { InlineButton } from "@/components/Button";
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { PageToolbar } from "../PageToolbar";
import {
  ArrowLeft,
  Play,
  Pencil,
  Square,
  RotateCcw,
  ChevronDown,
  Clock3,
  AlertCircle,
  CheckCircle2,
} from "lucide-react";
import type { Automation, AutomationRunRecord } from "@/lib/types";
import { useRunPreview } from "./use-run-preview";
import { Markdown } from "@/components/Markdown";
import { modelDisplayName } from "@/lib/model-presentation";
import { createMarkdownHostConfig } from "@/lib/markdown-host";
import { useModalPresence } from "@/lib/use-modal-focus";
import {
  describeSchedule,
  describeValidity,
  formatRunTime,
} from "./schedule-utils";
import {
  localTimeZoneLabel,
  nextRunLabel,
  orderedRuns,
  runBusy,
  runNeedsCleanup,
  runStatusLabel,
  sessionModeLabel,
  taskStateLabel,
  taskState,
  taskNeedsModelSelection,
  REMOVED_TASK_MODEL_MESSAGE,
  workspaceName,
} from "./task-presentation";

export function AutomationTaskDetail({
  task,
  runtimeNotice,
  records,
  starting,
  initialRecordId,
  backLabel = "任务列表",
  onBack,
  onEdit,
  onRun,
  onPause,
  onReset,
  onStop,
  onRetryCleanup,
  onPublication,
  onDelete,
  onArchive,
  onOpenSession,
  onViewResult,
  onSettings,
  onToast,
}: {
  task?: Automation;
  runtimeNotice?: ReactNode;
  records: AutomationRunRecord[];
  starting: boolean;
  initialRecordId?: string;
  backLabel?: string;
  onBack: () => void;
  onEdit: (task: Automation) => void;
  onRun: (id: string) => void;
  onPause: (task: Automation) => void;
  onReset: (task: Automation) => void;
  onStop: (id: string) => Promise<void>;
  onRetryCleanup: (id: string) => Promise<void>;
  onPublication?: (id: string, approve: boolean) => void;
  onDelete: (id: string) => void;
  onArchive: (id: string) => void;
  onOpenSession?: (sessionId: string, cwd?: string) => void;
  onViewResult?: (recordId: string) => void;
  onSettings?: () => void;
  onToast?: (message: string) => void;
}) {
  const runs = orderedRuns(records);
  const latestId = runs[0]?.id;
  const [selectedId, setSelectedId] = useState(initialRecordId);
  const [stopping, setStopping] = useState(false);
  const [cleaningId, setCleaningId] = useState<string>();
  const historyHeading = useRef<HTMLHeadingElement>(null);
  const resultHeading = useRef<HTMLHeadingElement>(null);
  const modalOpen = useModalPresence();
  const selected = selectedId === undefined ? runs[0] : runs.find(run => run.id === selectedId);
  const requestedRunMissing = selectedId !== undefined && !selected;
  const { result, error: resultError, loading, terminalResultLoaded, retry } = useRunPreview(selected);
  const lastActivityAt = result?.progress?.lastActivityAt;
  const lastActivity = typeof lastActivityAt === "number" ? new Date(lastActivityAt) : undefined;
  const hasActivityTime = lastActivity !== undefined && Number.isFinite(lastActivity.getTime());
  const viewableResultId = terminalResultLoaded ? selected?.id : undefined;
  useEffect(() => {
    if (modalOpen || !viewableResultId || !onViewResult) return;
    const markVisibleResult = () => {
      if (document.visibilityState !== "hidden") onViewResult(viewableResultId);
    };
    markVisibleResult();
    document.addEventListener("visibilitychange", markVisibleResult);
    return () => document.removeEventListener("visibilitychange", markVisibleResult);
  }, [viewableResultId, onViewResult, modalOpen]);
  const pendingCleanup = runs.find(runNeedsCleanup);
  const markdownConfig = useMemo(() => {
    const { onApplyCode: _apply, ...reading } = createMarkdownHostConfig({
      cwd: selected?.cwd,
      sessionId: selected?.sessionId,
      onToast,
    });
    return reading;
  }, [selected?.cwd, selected?.sessionId, onToast]);
  const needsCleanup = runs.some(runNeedsCleanup);
  const busy = starting || runs.some(runBusy) || needsCleanup;
  const needsModel = Boolean(task && taskNeedsModelSelection(task));
  useEffect(() => {
    setSelectedId(initialRecordId);
  }, [initialRecordId]);
  const template = AUTOMATION_TEMPLATES.find(item => item.id === task?.template?.id);
  const name = task?.name ?? runs[0]?.automationName ?? "定时任务";
  return (
    <div className="atm-task-detail">
      <PageToolbar className="atm-task-detail__toolbar">
        <InlineButton type="button" className="atm-toolbar-btn" data-settings-return-focus="background" onClick={onBack}>
          <ArrowLeft size={16} />
          {backLabel}
        </InlineButton>
        {task && (
          <div className="atm-task-detail__actions">
            <InlineButton
              type="button"
              className="atm-create-btn"
              disabled={busy || needsModel}
              onClick={() => onRun(task.id)}
            >
              <Play size={16} />
              {needsCleanup ? "等待清理完成" : busy ? "任务执行中" : "立即运行"}
            </InlineButton>
            <InlineButton
              type="button"
              className="atm-toolbar-btn"
              onClick={() => onEdit(task)}
            >
              <Pencil size={16} />
              {needsModel ? "重新选择模型" : "编辑任务"}
            </InlineButton>
            {taskState(task, runs) !== "ended" && (
              <InlineButton
                type="button"
                className="atm-toolbar-btn"
                disabled={needsModel}
                onClick={() => onPause(task)}
              >
                {task.status === "ACTIVE" ? "暂停计划" : "启用计划"}
              </InlineButton>
            )}
          </div>
        )}
      </PageToolbar>
      <h1 className="atm-task-detail__title">{name}</h1>
      {needsModel && <p className="atm-editor-error" role="status">{REMOVED_TASK_MODEL_MESSAGE}</p>}
      {pendingCleanup && pendingCleanup.id !== selected?.id && (
        <div className="atm-cleanup-notice" role="alert">
          <p>此前有运行尚未完成清理，完成清理后才能再次执行任务。</p>
          <InlineButton type="button" className="atm-text-button" onClick={() => setSelectedId(pendingCleanup.id)}>查看待清理运行</InlineButton>
        </div>
      )}
      {task ? (
        <>
          <div className="atm-task-detail__meta">
            <span>{taskStateLabel(task, runs)}</span>
            <span>{describeSchedule(task)}</span>
            {!needsModel && task.status === "ACTIVE" && (
              <span>下次：{nextRunLabel(task.nextRunAt)}</span>
            )}
          </div>
          <p className="atm-task-detail__muted">
            {localTimeZoneLabel()} · 本机运行 ·{" "}
            {task.projectWeeklyReport ? "项目周报" : template ? template.title : <>
              <span title={task.cwds[0]}>{workspaceName(task.cwds)}</span> ·{" "}
              {task.permissionMode === "fullAccess" ? "完全访问" : "默认权限"}
            </>}
          </p>
          {taskState(task, runs) === "active" && runtimeNotice}
          <div className="atm-task-detail__meta">
            <span>会话方式：{sessionModeLabel(task)}</span>
            {task.newSessionEachRun === false && (
              <InlineButton
                type="button"
                className="atm-text-button"
                onClick={() => onReset(task)}
              >
                <RotateCcw size={14} />
                重置会话上下文
              </InlineButton>
            )}
          </div>
          {task.newSessionEachRun === false && (
            <p className="atm-task-detail__muted">
              在专属会话中补充的内容会影响后续运行。每次结果仍单独保留。
            </p>
          )}
          <details className="atm-task-config">
            <summary>
              任务要求与执行配置
              <ChevronDown size={14} />
            </summary>
            <p className="atm-task-config__prompt">{task.prompt}</p>
            <dl>
              {template && task.template ? <>
                <dt>交付成果</dt><dd>{template.title}</dd>
                {template.input && <><dt>{template.input}</dt><dd>{task.template.input}</dd></>}
                {task.template.source === "web" && <><dt>资料来源</dt><dd>联网检索</dd></>}
                {task.cwds.map((dir, index) => <Fragment key={dir}>
                  <dt>{template.folders[index]}</dt><dd>{dir}</dd>
                </Fragment>)}
              </> : !task.projectWeeklyReport && <><dt>工作目录</dt>
              <dd>{task.cwds.join(" · ") || "默认工作目录"}</dd></>}
              <dt>通知</dt>
              <dd>
                {task.pushToWeChat
                  ? "按通知设置提醒；结果单独记录"
                  : "仅保留运行记录"}
              </dd>
              <dt>有效期</dt>
              <dd>{describeValidity(task) || "长期有效"}</dd>
              <dt>技能与连接器</dt>
              <dd>
                {[...task.skills, ...task.connectorIds, task.expertName]
                  .filter(Boolean)
                  .join("、") || "未额外配置"}
              </dd>
            </dl>
          </details>
        </>
      ) : (
        <p className="atm-task-detail__muted">
          {runs.length
            ? "原任务已删除，历史运行结果仍保留。"
            : "未找到关联任务或运行记录，可能已被删除或清理。"}
        </p>
      )}
      <section
        className="atm-run-result"
        aria-label="本次运行结果"
      >
        <h2 ref={resultHeading} tabIndex={-1}>
          {selected && selected.id !== latestId
            ? "历史运行结果"
            : requestedRunMissing ? "本次运行结果" : "最近运行结果"}
        </h2>
        {requestedRunMissing ? (
          <div className="atm-detail-empty">
            <AlertCircle size={22} aria-hidden="true" />
            <p role="status">这次运行已被删除或暂时无法查看。</p>
            {runs.length > 0 && <InlineButton type="button" className="atm-toolbar-btn"
              onClick={() => historyHeading.current?.focus()}>查看运行历史</InlineButton>}
          </div>
        ) : !selected ? (
          <div className="atm-detail-empty">
            <Clock3 size={22} />
            <p>还没有运行记录</p>
            <span>
              {task
                ? "任务会按计划执行，也可以立即运行一次查看结果。"
                : "返回任务列表查看其他任务。"}
            </span>
          </div>
        ) : (
          <>
            <div
              className={`atm-run-result__state atm-run-result__state--${selected.needsAttention ? "attention" : selected.status}`}
              role="status"
            >
              {selected.status === "success" ? (
                <CheckCircle2 size={18} />
              ) : runBusy(selected) && !selected.needsAttention ? (
                <Clock3 size={18} />
              ) : (
                <AlertCircle size={18} />
              )}
              <strong>{runStatusLabel(selected)}</strong>
              <span>
                {formatRunTime(selected.startedAt)} ·{" "}
                {selected.scheduledFor ? "定时触发" : "手动运行"}
              </span>
            </div>
            {selected.scheduledFor && (
              <p className="atm-task-detail__muted">
                计划时间：
                {new Date(selected.scheduledFor).toLocaleString("zh-CN")}
              </p>
            )}
            {selected.error && (
              <p className="atm-run-result__error">{selected.error}</p>
            )}
            {selected.cleanup && (
              <div className="atm-cleanup-notice" role={selected.cleanup.status === "failed" ? "alert" : "status"}>
                <p>{selected.cleanup.status === "running"
                  ? `本次运行${selected.status === "stopped" ? "已停止" : "已超时"}，正在停止后台工作，已有结果会保留。`
                  : selected.cleanup.status === "failed"
                    ? "后台工作尚未确认全部停止。请重试清理，完成后可继续使用会话。"
                    : selected.completionPending
                      ? "后台工作已停止，正在保存清理结果。系统会自动重试，保存完成后可继续使用会话。"
                      : "后台工作已停止，历史结果已保留。"}</p>
                {selected.cleanup.error && <p>{selected.cleanup.error}</p>}
                {selected.cleanup.status === "failed" && (
                  <InlineButton type="button" className="atm-toolbar-btn" disabled={cleaningId === selected.id}
                    title="只停止残留后台工作，不会重新执行任务"
                    onClick={async () => {
                      const id = selected.id;
                      setCleaningId(id);
                      try { await onRetryCleanup(id); } finally { setCleaningId(undefined); }
                    }}>
                    <RotateCcw size={14} />
                    {cleaningId === selected.id ? "正在清理…" : "重试清理"}
                  </InlineButton>
                )}
              </div>
            )}
            {selected.needsAttention && (
              <p>本次运行需要你确认权限或补充信息，处理后才能继续。</p>
            )}
            {result?.progress && result.progress.totalTools > 0 && (
              <div className="atm-run-progress" role="status" aria-label="本次执行进度">
                <span>已处理 {result.progress.completedTools + result.progress.failedTools}/{result.progress.totalTools} 项操作
                  {result.progress.failedTools > 0 ? ` · ${result.progress.failedTools} 项失败` : ""}</span>
                {runBusy(selected) && result.progress.activeTool && <span>正在：{result.progress.activeTool}</span>}
                {runBusy(selected) && hasActivityTime && <span>最近进展：<time dateTime={lastActivity.toISOString()}>{lastActivity.toLocaleTimeString("zh-CN", { hour12: false })}</time></span>}
              </div>
            )}
            {runBusy(selected) && selected.sessionId && <p className="atm-task-detail__muted">执行内容自动更新，可查看实时过程。</p>}
            {resultError && (
              <div role="alert">
                <p>读取执行内容失败：{resultError}。已显示的内容会保留。</p>
                <InlineButton type="button" className="atm-toolbar-btn" onClick={retry}>重新读取结果</InlineButton>
              </div>
            )}
            {loading && result && !runBusy(selected) && (
              <p className="atm-task-detail__muted" role="status">正在读取最终结果…</p>
            )}
            {loading && !result ? (
              <p className="atm-task-detail__muted" role="status">
                正在读取本次结果…
              </p>
            ) : result?.text ? (
              <div className="atm-run-result__content">
                {!runBusy(selected) && <InlineButton type="button" className="atm-text-button" onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(result.text);
                    onToast?.("已复制本次运行结果");
                  } catch {
                    onToast?.("复制失败，请手动选择结果并复制");
                  }
                }}>复制成果</InlineButton>}
                <Markdown config={markdownConfig} complete={!runBusy(selected)}>
                  {result.text}
                </Markdown>
              </div>
            ) : !resultError && (
              <p className="atm-task-detail__muted">
                {runBusy(selected)
                  ? selected.sessionId ? "任务正在执行，尚未生成文本内容。" : "正在等待执行准备完成，开始后会自动显示进度。"
                  : selected.status === "success"
                    ? "本次运行未留下可直接展示的文本结果，可查看完整会话。"
                    : "本次没有可展示的结果，可查看错误说明或完整会话。"}
              </p>
            )}
            {result?.truncated && (
              <p className="atm-task-detail__muted">
                这里展示可读取的部分结果。完整内容请进入会话查看。
              </p>
            )}
            {selected.publicationPending && onPublication && (
              <div className="atm-notification-receipt">
                <span>通知待审批</span>
                <InlineButton type="button" className="atm-text-button" onClick={() => onPublication(selected.id, true)}>发布通知</InlineButton>
                <InlineButton type="button" className="atm-text-button" onClick={() => onPublication(selected.id, false)}>拒绝发布</InlineButton>
              </div>
            )}
            {selected.recoverySummaryStatus === "completed" && (
              <p className="atm-record-note">已汇总保存的工具结果。请核对尚未完成的步骤，再决定如何继续。</p>
            )}
            {selected.recoverySummaryStatus === "failed" && (
              <p className="atm-record-note">原会话仍可查看。请先核对已经执行的操作。</p>
            )}
            {selected.notificationDelivery && (
              <div className="atm-notification-receipt">
                <span>通知：{selected.notificationDelivery}</span>
                {/未.*成功|未知|失败/.test(selected.notificationDelivery) &&
                  onSettings && (
                    <InlineButton
                      type="button"
                      className="atm-text-button"
                      onClick={onSettings}
                    >
                      检查通知设置
                    </InlineButton>
                  )}
              </div>
            )}
            <details className="atm-run-audit">
              <summary>本次执行信息</summary>
              <dl>
                <dt>开始时间</dt>
                <dd>{new Date(selected.startedAt).toLocaleString("zh-CN")}</dd>
                {selected.finishedAt && (
                  <>
                    <dt>结束时间</dt>
                    <dd>
                      {new Date(selected.finishedAt).toLocaleString("zh-CN")}
                    </dd>
                  </>
                )}
                {selected.modelId && (
                  <>
                    <dt>实际模型</dt>
                    <dd>{modelDisplayName(selected.modelId)}</dd>
                  </>
                )}
                {selected.cwd && (
                  <>
                    <dt>工作目录</dt>
                    <dd>{selected.cwd}</dd>
                  </>
                )}
                {selected.executionConfig && (
                  <>
                    <dt>会话方式</dt>
                    <dd>
                      {selected.executionConfig.newSessionEachRun
                        ? "每次新会话"
                        : "沿用任务专属会话"}
                    </dd>
                    <dt>执行权限</dt>
                    <dd>
                      {selected.executionConfig.permissionMode === "fullAccess"
                        ? "完全访问"
                        : "默认权限"}
                    </dd>
                    <dt>当次任务要求</dt>
                    <dd className="atm-task-config__prompt">
                      {selected.executionConfig.prompt}
                    </dd>
                  </>
                )}
              </dl>
            </details>
            <div className="atm-task-detail__actions">
              {selected.sessionId && onOpenSession && (
                <InlineButton
                  type="button"
                  className="atm-toolbar-btn"
                  disabled={runNeedsCleanup(selected)}
                  title={runNeedsCleanup(selected) ? "清理完成后可打开会话" : undefined}
                  onClick={() =>
                    onOpenSession(selected.sessionId!, selected.cwd)
                  }
                >
                  {selected.needsAttention ? "前往处理" : runBusy(selected) ? "查看实时过程" : "查看完整会话"}
                </InlineButton>
              )}
              {runBusy(selected) && !selected.cleanup && !selected.completionPending && (
                <InlineButton
                  type="button"
                  className="atm-toolbar-btn"
                  disabled={stopping}
                  title={selected.stopRequested ? "停止尚未确认，可再次发送停止请求；后续计划不受影响" : undefined}
                  onClick={async () => {
                    setStopping(true);
                    try {
                      await onStop(selected.id);
                    } finally {
                      setStopping(false);
                    }
                  }}
                >
                  <Square size={14} />
                  {stopping ? "正在请求停止…" : selected.stopRequested ? "再次请求停止" : "停止本次运行"}
                </InlineButton>
              )}
              {task && selected.status === "failed" && !runNeedsCleanup(selected) && (
                <InlineButton
                  type="button"
                  className="atm-toolbar-btn"
                  disabled={busy}
                  onClick={() => onRun(task.id)}
                >
                  使用当前配置重试
                </InlineButton>
              )}
              {!runBusy(selected) && !runNeedsCleanup(selected) && !selected.archived && !selected.publicationPending && (
                <InlineButton
                  type="button"
                  className="atm-text-button"
                  onClick={() => onArchive(selected.id)}
                >
                  归档记录
                </InlineButton>
              )}
            </div>
          </>
        )}
      </section>
      <section className="atm-task-history" aria-label="运行历史">
        <h2 ref={historyHeading} tabIndex={-1}>
          运行历史 <span>{runs.length}</span>
        </h2>
        {runs.map((run) => (
          <InlineButton
            type="button"
            className={`atm-task-history__row${run.id === selected?.id ? " is-selected" : ""}`}
            key={run.id}
            aria-pressed={run.id === selected?.id}
            onClick={() => {
              setSelectedId(run.id);
              resultHeading.current?.focus();
            }}
          >
            <span>
              {formatRunTime(run.startedAt)} ·{" "}
              {run.scheduledFor ? "定时触发" : "手动运行"}
              {run.archived ? " · 已归档" : ""}
            </span>
            <span>{runStatusLabel(run)}</span>
          </InlineButton>
        ))}
      </section>
      {task && (
        <div className="atm-task-detail__danger">
          <InlineButton
            type="button"
            className="atm-text-button"
            disabled={busy}
            onClick={() => onDelete(task.id)}
          >
            删除任务
          </InlineButton>
          <span>取消后续计划，保留历史结果。</span>
        </div>
      )}
    </div>
  );
}
