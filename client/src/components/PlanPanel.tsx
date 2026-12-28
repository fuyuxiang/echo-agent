/**
 * 计划面板 — 显示 EchoAgent 的 ACP Plan（任务列表）+ 审批/编辑/执行控制。
 *
 * 增强点（对齐 EchoAgent）：
 *  - Plan 审批流程：planMode 开启时显示 Approve / Reject / Edit 按钮
 *  - Plan 编辑：修改 entry 文本、优先级、删除
 *  - 任务执行控制：跳过 / 重试单个任务
 *  - 进度追踪：每个 in_progress 任务显示耗时
 *  - Plan mode 开关按钮
 */
import { Input } from "@/components/ui/input";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useSessionStore } from "@/stores/session-store";
import { InlineButton, Button } from "./Button";
import { Markdown } from "./Markdown";
import { exportDocument } from "@/lib/document-export";
import { registerDocumentArtifact } from "@/lib/artifact-catalog";
import {
  agentResolvePlanApproval,
  setPlanMode as agentSetPlanMode,
} from "@/lib/agent-client";
import type { Plan, PlanEntry, PlanEntryPriority, PlanEntryStatus } from "@/lib/types";
import {
  reorderPlan,
  addPlanEntry,
  cycleEntryStatus,
  planRevisionPrompt,
} from "@/lib/plan-utils";
import {
  CheckIcon,
  ClockIcon,
  LoaderIcon,
  TaskListIcon,
  DeleteIcon,
  ArrowUpIcon,
  ChevronDownIcon,
  AddIcon,
  XCloseIcon,
} from "@/foundation/components/Icon/icons";

const STATUS_LABEL: Record<PlanEntryStatus, string> = {
  pending: "待处理",
  in_progress: "进行中",
  completed: "已完成",
};

const PRIORITY_LABEL: Record<PlanEntryPriority, string> = {
  high: "高",
  medium: "中",
  low: "低",
};

const PRIORITY_CYCLE: PlanEntryPriority[] = ["high", "medium", "low"];

interface PlanPanelProps {
  sessionId?: string;
  cwd?: string;
  hasStoredPlan?: boolean;
  planRevision?: string;
  onSend?: (text: string) => boolean | void | Promise<boolean | void>;
  onToast?: (msg: string) => void;
  /** Keep an owning workflow in sync with runtime approval. */
  onApprovalResolved?: (
    outcome: "approved" | "cancelled" | "abandoned",
    entries: string[],
  ) => void | Promise<void>;
  /** Stop execution if runtime approval succeeded but workflow persistence failed. */
  onApprovalSyncFailed?: (reason: string) => void | Promise<void>;
}

export function PlanPanel({
  sessionId,
  cwd,
  hasStoredPlan,
  planRevision,
  onSend,
  onToast,
  onApprovalResolved,
  onApprovalSyncFailed,
}: PlanPanelProps) {
  const plan = useSessionStore((s) => s.plan);
  const planMode = useSessionStore((s) => s.planMode);
  const planApproval = useSessionStore((s) => s.planApproval);
  const dismissPlanApproval = useSessionStore((s) => s.dismissPlanApproval);
  const setPlan = useSessionStore((s) => s.setPlan);
  const markPlanRevisionSynced = useSessionStore((s) => s.markPlanRevisionSynced);
  const dirty = useSessionStore((s) => sessionId
    ? s.transcripts[sessionId]?.planRevisionDirty ?? false
    : s.planRevisionDirty);

  const [editingIdx, setEditingIdx] = useState<number | null>(null);
  const [editText, setEditText] = useState("");
  const [elapsed, setElapsed] = useState<Record<number, number>>({});
  const [approvalBusy, setApprovalBusy] = useState(false);
  const [approvalError, setApprovalError] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // Track when each task started (for elapsed time display).
  const startTimesRef = useRef<Record<number, number>>({});
  const [newStep, setNewStep] = useState("");
  const hasUncommittedInput = editingIdx !== null || Boolean(newStep.trim());
  const hasEmptyRevision = Boolean(plan && dirty && plan.entries.length === 0);
  const lastDeletedPlanRef = useRef<Plan | null>(null);
  const sessionEpochRef = useRef(0);
  const currentSessionRef = useRef(sessionId);
  currentSessionRef.current = sessionId;
  const approvalPendingRef = useRef(false);
  const currentApprovalRef = useRef(planApproval?.requestId);
  currentApprovalRef.current = planApproval?.requestId;

  useLayoutEffect(() => {
    sessionEpochRef.current += 1;
    approvalPendingRef.current = false;
    setEditingIdx(null);
    setEditText("");
    setNewStep("");
    setElapsed({});
    startTimesRef.current = {};
    setApprovalBusy(false);
    setApprovalError(null);
    lastDeletedPlanRef.current = null;
    return () => { sessionEpochRef.current += 1; };
  }, [sessionId]);

  useEffect(() => {
    if (!dirty) lastDeletedPlanRef.current = null;
  }, [dirty]);

  // Elapsed timer: tick every second while there are in_progress tasks.
  useEffect(() => {
    if (!plan) return;
    const hasActive = plan.entries.some((e) => e.status === "in_progress");
    if (hasActive && !timerRef.current) {
      timerRef.current = setInterval(() => {
        const now = Date.now();
        const next: Record<number, number> = {};
        plan.entries.forEach((e, i) => {
          if (e.status === "in_progress") {
            if (!startTimesRef.current[i]) startTimesRef.current[i] = now;
            next[i] = Math.round((now - startTimesRef.current[i]) / 1000);
          }
        });
        setElapsed(next);
      }, 1000);
    } else if (!hasActive && timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
      setElapsed({});
    }
    return () => {
      if (timerRef.current) {
        clearInterval(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [plan]);

  // Reset start times when plan changes structurally.
  useEffect(() => {
    startTimesRef.current = {};
    setElapsed({});
  }, [plan?.entries.length]);

  useEffect(() => {
    approvalPendingRef.current = false;
    setApprovalBusy(false);
    setApprovalError(null);
  }, [planApproval?.requestId]);

  const handleTogglePlanMode = useCallback(async () => {
    if (!sessionId) return;
    const epoch = sessionEpochRef.current;
    const notify = (message: string) => {
      if (currentSessionRef.current === sessionId && sessionEpochRef.current === epoch) onToast?.(message);
    };
    try {
      await agentSetPlanMode(sessionId, !planMode);
      notify(planMode ? "已请求退出计划模式" : "已请求进入计划模式");
    } catch (e) {
      notify(`切换失败：${String(e).replace(/^Error:\s*/, "")}`);
    }
  }, [sessionId, planMode, onToast]);

  const resolveApproval = useCallback(async (
    outcome: "approved" | "cancelled" | "abandoned",
    feedback?: string,
  ) => {
    if (!planApproval || approvalPendingRef.current || hasUncommittedInput
      || (hasEmptyRevision && outcome !== "abandoned")) return false;
    // The approved response cannot carry revised plan content. Request changes
    // through the existing feedback contract so the Runtime stays in plan mode
    // and asks for approval again after adopting the actual local revision.
    const resolvedOutcome = outcome === "approved" && dirty && plan ? "cancelled" : outcome;
    const resolvedFeedback = outcome === "approved" && dirty && plan
      ? planRevisionPrompt(plan, false)
      : feedback;
    const epoch = sessionEpochRef.current;
    const requestId = planApproval.requestId;
    const isCurrentSession = () => currentSessionRef.current === sessionId
      && sessionEpochRef.current === epoch
      && currentApprovalRef.current === requestId;
    approvalPendingRef.current = true;
    setApprovalBusy(true);
    setApprovalError(null);
    let runtimeAcknowledged = false;
    try {
      const acknowledged = await agentResolvePlanApproval(
        planApproval.requestId,
        resolvedOutcome,
        resolvedFeedback,
      );
      if (!acknowledged) throw new Error("后端未找到该计划审批请求，请重试");
      runtimeAcknowledged = true;
      await onApprovalResolved?.(
        resolvedOutcome,
        plan?.entries.map((entry) => entry.content.trim()).filter(Boolean) ?? [],
      );
      dismissPlanApproval(planApproval.requestId, planApproval.sessionId);
      if (plan && resolvedOutcome === "approved") markPlanRevisionSynced(plan, planApproval.sessionId);
      return true;
    } catch (error) {
      const message = String(error).replace(/^Error:\s*/, "");
      if (runtimeAcknowledged) {
        await Promise.resolve(onApprovalSyncFailed?.(message)).catch(() => undefined);
      }
      if (isCurrentSession()) {
        setApprovalError(message);
        onToast?.(`审批失败：${message}`);
      }
      return false;
    } finally {
      if (isCurrentSession()) {
        approvalPendingRef.current = false;
        setApprovalBusy(false);
      }
    }
  }, [
    dismissPlanApproval,
    markPlanRevisionSynced,
    onApprovalResolved,
    onApprovalSyncFailed,
    onToast,
    dirty,
    hasUncommittedInput,
    hasEmptyRevision,
    plan,
    planApproval,
    sessionId,
  ]);

  const syncPlan = useCallback(async (execute: boolean) => {
    if (!plan) return;
    const epoch = sessionEpochRef.current;
    const requestId = planApproval?.requestId;
    const notify = (message: string) => {
      // Successful approval may already have dismissed its own request. A new
      // request, session switch or unmount still invalidates its UI feedback.
      if (currentSessionRef.current === sessionId && sessionEpochRef.current === epoch
        && (currentApprovalRef.current === requestId
          || (requestId !== undefined && currentApprovalRef.current === undefined))) onToast?.(message);
    };
    try {
      if (hasUncommittedInput || hasEmptyRevision || approvalPendingRef.current) return;
      if (planApproval) {
        const approvingOriginal = execute && !dirty;
        const accepted = execute
          ? await resolveApproval("approved")
          : await resolveApproval("cancelled", planRevisionPrompt(plan, false));
        if (accepted) {
          notify(approvingOriginal ? "计划已批准，开始执行" : "修改已提交，等待更新计划并重新审批；尚未批准执行");
        }
        return;
      }
      if (!onSend) return;
      const accepted = await onSend(planRevisionPrompt(plan, execute));
      if (accepted === false) {
        notify("当前会话正在工作，修订计划尚未同步");
        return;
      }
      markPlanRevisionSynced(plan, sessionId);
      notify(execute ? "修订计划已同步，开始执行" : "修改已提交，等待继续执行");
    } catch (error) {
      notify(`同步失败：${String(error).replace(/^Error:\s*/, "")}`);
    }
  }, [dirty, hasEmptyRevision, hasUncommittedInput, markPlanRevisionSynced, onSend, onToast, plan, planApproval, resolveApproval, sessionId]);

  const updateLocalPlan = useCallback((next: NonNullable<typeof plan>) => {
    setPlan(next, { sessionId, localRevision: true });
  }, [sessionId, setPlan]);

  const handleApprove = useCallback(() => {
    const epoch = sessionEpochRef.current;
    const targetSession = sessionId;
    const requestId = planApproval?.requestId;
    void resolveApproval("approved").then((accepted) => {
      if (accepted && dirty && sessionEpochRef.current === epoch && currentSessionRef.current === targetSession
        && (currentApprovalRef.current === requestId || currentApprovalRef.current === undefined)) {
        onToast?.("修改已提交，等待更新计划并重新审批；尚未批准执行");
      }
    });
  }, [dirty, onToast, planApproval?.requestId, resolveApproval, sessionId]);

  const handleRevise = useCallback(() => {
    const feedback = plan
      ? planRevisionPrompt(plan, false)
      : "请继续完善计划，暂不开始执行。";
    void resolveApproval("cancelled", feedback);
  }, [plan, resolveApproval]);

  const handleAbandon = useCallback(() => {
    void resolveApproval("abandoned");
  }, [resolveApproval]);

  const handleSkip = useCallback(
    (idx: number) => {
      if (!plan) return;
      const entries = plan.entries.map((e, i) =>
        i === idx ? { ...e, status: "completed" as PlanEntryStatus } : e
      );
      updateLocalPlan({ ...plan, entries });
    },
    [plan, updateLocalPlan, onToast],
  );

  const handleDeleteEntry = useCallback(
    (idx: number) => {
      if (!plan) return;
      if (editingIdx !== null) {
        onToast?.("请先保存或按 Esc 取消步骤编辑，再删除步骤");
        return;
      }
      lastDeletedPlanRef.current = plan;
      const entries = plan.entries.filter((_, i) => i !== idx);
      updateLocalPlan({ ...plan, entries });
    },
    [editingIdx, plan, updateLocalPlan, onToast],
  );

  // 计划编辑器(对齐 EchoAgent plan-editor):上移/下移/状态循环/新增步骤。
  const handleMove = useCallback(
    (idx: number, dir: -1 | 1) => {
      if (!plan) return;
      if (editingIdx !== null) {
        onToast?.("请先保存或按 Esc 取消步骤编辑，再移动步骤");
        return;
      }
      updateLocalPlan(reorderPlan(plan, idx, idx + dir));
    },
    [editingIdx, onToast, plan, updateLocalPlan],
  );
  const handleCycleStatus = useCallback(
    (idx: number) => {
      if (!plan) return;
      updateLocalPlan(cycleEntryStatus(plan, idx));
    },
    [plan, updateLocalPlan],
  );
  const handleAddStep = useCallback(() => {
    if (!plan || !newStep.trim()) return;
    updateLocalPlan(addPlanEntry(plan, newStep));
    setNewStep("");
  }, [plan, newStep, updateLocalPlan, onToast]);

  const handleCyclePriority = useCallback(
    (idx: number) => {
      if (!plan) return;
      const entries = plan.entries.map((e, i) => {
        if (i !== idx) return e;
        const cur = PRIORITY_CYCLE.indexOf(e.priority);
        const next = PRIORITY_CYCLE[(cur + 1) % PRIORITY_CYCLE.length];
        return { ...e, priority: next };
      });
      updateLocalPlan({ ...plan, entries });
    },
    [plan, updateLocalPlan],
  );

  const handleSaveEdit = useCallback(
    (idx: number) => {
      if (!plan || !editText.trim()) {
        setEditingIdx(null);
        return;
      }
      const entries = plan.entries.map((e, i) =>
        i === idx ? { ...e, content: editText.trim() } : e
      );
      updateLocalPlan({ ...plan, entries });
      setEditingIdx(null);
    },
    [plan, editText, updateLocalPlan],
  );

  const approvalActions = planApproval ? (
    <>
      <div className="plan-panel__approval" role="group" aria-label="计划审批">
        <Button variant="primary"
          className="plan-panel__approve-btn"
          onClick={handleApprove}
          disabled={approvalBusy || hasUncommittedInput || hasEmptyRevision}
        >
          <CheckIcon size="sm" /> {dirty ? "同步修改并重新审批" : "批准执行"}
        </Button>
        <Button size="compact"
          className="plan-panel__reject-btn"
          onClick={handleRevise}
          disabled={approvalBusy || hasUncommittedInput || hasEmptyRevision}
        >
          修改计划
        </Button>
        <Button size="compact" variant="danger"
          className="plan-panel__reject-btn"
          onClick={handleAbandon}
          disabled={approvalBusy || hasUncommittedInput}
        >
          <XCloseIcon size="sm" /> 放弃计划
        </Button>
      </div>
      {hasUncommittedInput && <p className="plan-panel__hint" role="status">请先保存或按 Esc 取消步骤编辑，并添加或清空新增步骤，再提交计划。</p>}
      {approvalError && <p role="alert">{approvalError}</p>}
    </>
  ) : null;

  const storedPlan = hasStoredPlan && sessionId && (
    <StoredPlanDocument key={sessionId} sessionId={sessionId} cwd={cwd}
      revision={planApproval?.requestId ?? planRevision}
      initiallyOpen={!plan?.entries.length && !planApproval?.planContent} onToast={onToast} />
  );

  // Empty states
  if ((planMode || planApproval) && (!plan || plan.entries.length === 0) && !hasEmptyRevision) {
    return (
      <div className="plan-panel plan-panel--empty">
        <TaskListIcon size="xl" color="var(--echo-text-tertiary)" />
        <p>计划模式已开启</p>
        {!storedPlan && !planApproval?.planContent && <p className="plan-panel__hint">
          描述任务后，EchoPilot 会先制定计划，待你批准后执行。
        </p>}
        {planApproval?.planContent && (
          <pre className="plan-panel__approval-content">{planApproval.planContent}</pre>
        )}
        {approvalActions}
        {storedPlan}
        <InlineButton className="plan-panel__mode-btn" onClick={handleTogglePlanMode}>
          退出计划模式
        </InlineButton>
      </div>
    );
  }

  if (!plan || (plan.entries.length === 0 && !hasEmptyRevision)) {
    if (storedPlan) return <div className="plan-panel">{storedPlan}</div>;
    return (
      <div className="plan-panel plan-panel--empty">
        <TaskListIcon size="xl" color="var(--echo-text-tertiary)" />
        <p>暂无任务计划</p>
        <p className="plan-panel__hint">
          开启计划模式后，可先查看并确认计划，再开始执行。
        </p>
      </div>
    );
  }

  const completed = plan.entries.filter((e) => e.status === "completed").length;
  const inProgress = plan.entries.filter((e) => e.status === "in_progress").length;
  const total = plan.entries.length;
  const progressPct = total > 0 ? Math.round((completed / total) * 100) : 0;
  const allDone = total > 0 && completed === total;
  const awaitingApproval = planApproval != null;

  return (
    <div className="plan-panel">
      <div className="plan-panel__header">
        <h3 className="plan-panel__title">
          <TaskListIcon size="sm" /> 执行计划
        </h3>
        <div className="plan-panel__header-actions">
          {dirty && (
            <InlineButton
              className="plan-panel__sync-btn"
              onClick={() => void syncPlan(false)}
              disabled={approvalBusy || hasUncommittedInput || hasEmptyRevision}
              title="将当前编辑后的计划发送给 Agent"
            >
              同步修订
            </InlineButton>
          )}
          <span className="plan-panel__progress-text">
            {completed}/{total}
          </span>
          <InlineButton
            className={`plan-panel__mode-toggle ${planMode ? "plan-panel__mode-toggle--active" : ""}`}
            onClick={handleTogglePlanMode}
            title={planMode ? "退出计划模式" : "进入计划模式"}
          >
            计划模式
          </InlineButton>
        </div>
      </div>

      {/* Progress bar */}
      <div className="plan-panel__progress-bar">
        <div
          className="plan-panel__progress-fill"
          style={{ width: `${progressPct}%` }}
        />
      </div>

      {/* Status hints */}
      {dirty && !hasEmptyRevision && !awaitingApproval && (
        <p className="plan-panel__hint" role="status">计划修订待同步</p>
      )}
      {hasEmptyRevision && (
        <div className="plan-panel__hint" role="status">
          <p>计划已清空，请新增步骤后同步修订，或放弃当前计划。空计划不会提交执行。</p>
          {lastDeletedPlanRef.current && (
            <InlineButton type="button" className="plan-panel__sync-btn" onClick={() => {
              const previous = lastDeletedPlanRef.current;
              if (previous) updateLocalPlan(previous);
              lastDeletedPlanRef.current = null;
            }}>撤销删除</InlineButton>
          )}
        </div>
      )}
      {inProgress > 0 && (
        <div className="plan-panel__active-hint">
          <LoaderIcon size="sm" /> {inProgress} 项进行中
        </div>
      )}

      {/* Approval buttons (shown when plan is awaiting user confirmation) */}
      {awaitingApproval && approvalActions}
      {storedPlan}

      {/* Completion banner */}
      {allDone && (
        <div className="plan-panel__done-banner">
          <CheckIcon size="sm" /> 计划步骤已标记完成，请检查结果
        </div>
      )}

      {/* Task list */}
      <ul className="plan-panel__list">
        {plan.entries.map((entry, idx) => (
          <PlanRow
            key={idx}
            entry={entry}
            index={idx}
            total={plan.entries.length}
            elapsed={elapsed[idx]}
            editing={editingIdx === idx}
            editText={editText}
            onEditTextChange={setEditText}
            onStartEdit={() => {
              setEditingIdx(idx);
              setEditText(entry.content);
            }}
            onSaveEdit={() => handleSaveEdit(idx)}
            onCancelEdit={() => setEditingIdx(null)}
            onSkip={() => handleSkip(idx)}
            onDelete={() => handleDeleteEntry(idx)}
            onCyclePriority={() => handleCyclePriority(idx)}
            onMoveUp={() => handleMove(idx, -1)}
            onMoveDown={() => handleMove(idx, 1)}
            onCycleStatus={() => handleCycleStatus(idx)}
          />
        ))}
      </ul>

      {/* 新增步骤(对齐 EchoAgent plan-editor) */}
      <div className="plan-panel__add">
        <Input embedded
          className="plan-panel__add-input"
          value={newStep}
          onChange={(e) => setNewStep(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
            if (e.key === "Enter") {
              e.preventDefault();
              handleAddStep();
            }
          }}
          placeholder="新增一个步骤…"
          aria-label="新增步骤"
        />
        <InlineButton
          className="plan-panel__add-btn"
          onClick={handleAddStep}
          disabled={!newStep.trim()}
          title="新增步骤"
        >
          <AddIcon size="sm" /> 添加
        </InlineButton>
      </div>
    </div>
  );
}

function StoredPlanDocument({ sessionId, cwd, revision, initiallyOpen, onToast }: {
  sessionId: string;
  cwd?: string;
  revision?: string;
  initiallyOpen: boolean;
  onToast?: (message: string) => void;
}) {
  const [open, setOpen] = useState(initiallyOpen);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ content: string | null } | { error: string }>();
  const [exporting, setExporting] = useState(false);
  const exportInFlight = useRef(false);
  const content = result && "content" in result ? result.content : null;

  useEffect(() => {
    if (!open) return;
    let active = true;
    setResult(undefined);
    void invoke<string | null>("session_plan_document", { sessionId }).then(
      content => { if (active) setResult({ content }); },
      error => { if (active) setResult({ error: String(error).replace(/^Error:\s*/, "") }); },
    );
    return () => { active = false; };
  }, [sessionId, revision, attempt, open]);

  const savePlan = async () => {
    if (!content || exportInFlight.current) return;
    exportInFlight.current = true;
    setExporting(true);
    try {
      const title = "执行计划";
      const receipt = await exportDocument(title, content, "md", sessionId);
      if (receipt) {
        registerDocumentArtifact(receipt, sessionId, title, cwd ?? "");
        onToast?.(`已导出“${receipt.path.split(/[/\\]/).pop()}”，可在成果中查看`);
      }
    } catch (error) {
      onToast?.(`导出计划失败：${String(error).replace(/^Error:\s*/, "")}`);
    } finally {
      exportInFlight.current = false;
      setExporting(false);
    }
  };

  return <details className="plan-panel__document" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>计划文档</summary>
    {open && <div className="plan-panel__document-body">
      {!result ? <p role="status">正在读取计划…</p>
        : "error" in result ? <>
          <p role="alert">{result.error}</p>
          <Button size="compact" onClick={() => setAttempt(value => value + 1)}>重新读取</Button>
        </> : !content ? <p>计划文档已不可用。</p>
          : <>
            <Button size="compact" disabled={exporting} onClick={() => void savePlan()}>
              {exporting ? "正在导出…" : "导出计划"}
            </Button>
            <Markdown complete config={{ staticRendering: true }}>{content}</Markdown>
          </>}
    </div>}
  </details>;
}

interface PlanRowProps {
  entry: PlanEntry;
  index: number;
  total: number;
  elapsed?: number;
  editing: boolean;
  editText: string;
  onEditTextChange: (v: string) => void;
  onStartEdit: () => void;
  onSaveEdit: () => void;
  onCancelEdit: () => void;
  onSkip: () => void;
  onDelete: () => void;
  onCyclePriority: () => void;
  onMoveUp: () => void;
  onMoveDown: () => void;
  onCycleStatus: () => void;
}

function PlanRow({
  entry,
  index,
  total,
  elapsed,
  editing,
  editText,
  onEditTextChange,
  onStartEdit,
  onSaveEdit,
  onCancelEdit,
  onSkip,
  onDelete,
  onCyclePriority,
  onMoveUp,
  onMoveDown,
  onCycleStatus,
}: PlanRowProps) {
  const formatElapsed = (s: number) => {
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    return `${m}m ${s % 60}s`;
  };

  return (
    <li
      className={`plan-panel__row plan-panel__row--${entry.status} plan-panel__row--prio-${entry.priority}`}
    >
      <div className="plan-panel__row-icon">
        {entry.status === "completed" ? (
          <CheckIcon size="sm" />
        ) : entry.status === "in_progress" ? (
          <LoaderIcon size="sm" />
        ) : (
          <ClockIcon size="sm" />
        )}
      </div>
      <div className="plan-panel__row-body">
        {editing ? (
          <div className="plan-panel__row-edit">
            <Input embedded
              className="plan-panel__row-edit-input"
              value={editText}
              onChange={(e) => onEditTextChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                if (e.key === "Enter") onSaveEdit();
                if (e.key === "Escape") {
                  e.preventDefault();
                  onCancelEdit();
                }
              }}
              autoFocus
            />
            <InlineButton className="plan-panel__row-edit-save" onClick={onSaveEdit}>
              保存
            </InlineButton>
          </div>
        ) : (
          <div
            className="plan-panel__row-content"
            onDoubleClick={onStartEdit}
            title="双击编辑"
          >
            {entry.content}
          </div>
        )}
        <div className="plan-panel__row-meta">
          <InlineButton
            className="plan-panel__row-priority plan-panel__row-priority--clickable"
            onClick={onCyclePriority}
            title="点击切换优先级"
          >
            {PRIORITY_LABEL[entry.priority]}
          </InlineButton>
          <InlineButton
            type="button"
            className="plan-panel__row-status plan-panel__row-status--clickable"
            onClick={onCycleStatus}
            title="点击切换状态"
          >
            {STATUS_LABEL[entry.status]}
          </InlineButton>
          {elapsed !== undefined && (
            <span className="plan-panel__row-elapsed">
              ⏱ {formatElapsed(elapsed)}
            </span>
          )}
          <span className="plan-panel__row-index">#{index + 1}</span>
        </div>
      </div>
      {/* Row actions */}
      <div className="plan-panel__row-actions">
        <InlineButton
          className="plan-panel__row-action"
          onClick={onMoveUp}
          disabled={index === 0}
          title="上移"
          aria-label="上移"
        >
          <ArrowUpIcon size="sm" />
        </InlineButton>
        <InlineButton
          className="plan-panel__row-action"
          onClick={onMoveDown}
          disabled={index === total - 1}
          title="下移"
          aria-label="下移"
        >
          <ChevronDownIcon size="sm" />
        </InlineButton>
        {entry.status === "pending" && (
          <InlineButton
            className="plan-panel__row-action"
            onClick={onSkip}
            title="跳过此任务"
          >
            跳过
          </InlineButton>
        )}
        <InlineButton
          className="plan-panel__row-action plan-panel__row-action--danger"
          onClick={onDelete}
          title="删除此任务"
        >
          <DeleteIcon size="sm" />
        </InlineButton>
      </div>
    </li>
  );
}
