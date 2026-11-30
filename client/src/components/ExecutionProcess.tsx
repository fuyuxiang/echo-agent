import type { AutomationStatus } from "@/lib/automation-client";
import { ComputerExecutionDetails } from "./ComputerExecutionDetails";
import { computerTaskLabel, computerTaskRunning } from "@/lib/computer-task";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { Markdown, type MarkdownConfig } from "./markdown/index";
import { ToolCallCard } from "./ToolCallCard";
import { ToolActivityIcon } from "./ToolActivityIcon";
import { detectToolCallRenderer } from "@/lib/tool-renderers";
import { ExecutionActivity } from "./ExecutionActivity";
import { executionActivities, executionActivityLabel, type ExecutionActivity as Activity } from "@/lib/execution-activity";
import { executionToolStates, type ToolExecutionState } from "@/lib/tool-execution-state";
import { documentProgressSummary } from "@/lib/document-progress";
import { executionProgressEntries, previewExcerpt } from "@/lib/execution-process-preview";
import { executionStages, executionStageState, stageOperationSummary } from "@/lib/execution-stages";
import { useTheme } from "./ThemeProvider";
import { useVisibleMotion } from "./WaitingIndicator";
import type { MessagePart, ToolCallView } from "@/stores/session-store";
import { formatProcessDuration, summarizeExecutionProcess } from "@/lib/execution-process";
import type { KnowledgeTurnTrace } from "@/stores/knowledge-store";
import type { ExecutionNotice } from "@/lib/execution-notice";
import { isNearScrollBottom } from "./use-stick-to-bottom";
import {
  forgetExecutionDisclosureChoice,
  getExecutionDisclosureChoice,
  getExecutionReadingPosition,
  getExecutionReasoningChoices,
  rememberExecutionDisclosureChoice,
  rememberExecutionReadingPosition,
  rememberExecutionReasoningChoice,
  type ReasoningDisclosureChoice,
} from "@/lib/execution-disclosure";

const LIVE_PROGRESS_ROWS = 12;

interface ExecutionProcessProps {
  sessionId?: string;
  cwd?: string;
  automationStatus?: AutomationStatus;
  messageId?: string;
  parts: MessagePart[];
  active: boolean;
  settled?: boolean;
  autoExpand?: boolean;
  onReview?: () => void;
  readingLiveProgress?: boolean;
  startedAt?: number;
  completedAt?: number;
  lastActivityAt?: number;
  stopReason?: string;
  cancelTrigger?: string;
  cancellationCategory?: string;
  agentResult?: string;
  resultNotice?: Pick<ExecutionNotice, "title" | "tone">;
  hasFinalAnswer?: boolean;
  generatingAnswer?: boolean;
  waitingReason?: string;
  markdownConfig?: MarkdownConfig;
  findQuery?: string;
  onOpenTool?: (tool: ToolCallView) => void;
  knowledgeTrace?: KnowledgeTurnTrace;
  memorySources?: string[];
  onOpenKnowledgePath?: (path: string) => void;
  revealRequest?: number;
}

type ReasoningPart = Extract<MessagePart, { kind: "thought" }>;
type ToolPart = Extract<MessagePart, { kind: "tool_call" }>;
type ProcessRow =
  | { kind: "thought"; parts: ReasoningPart[]; index: number }
  | { kind: "tools"; parts: ToolPart[]; index: number }
  | { kind: "part"; part: Extract<MessagePart, { kind: "text" }>; index: number };

/** Preserve actual event order, including commentary between retries. */
function groupStageRows(parts: MessagePart[]): ProcessRow[] {
  const rows: ProcessRow[] = [];
  parts.forEach((part, index) => {
    if (part.kind !== "tool_call" && !part.text.trim()) return;
    if (part.kind === "thought") {
      const previous = rows[rows.length - 1];
      if (previous?.kind === "thought") previous.parts.push(part);
      else rows.push({ kind: "thought", parts: [part], index });
    } else if (part.kind === "tool_call") {
      const previous = rows[rows.length - 1];
      if (previous?.kind === "tools") previous.parts.push(part);
      else rows.push({ kind: "tools", parts: [part], index });
    } else rows.push({ kind: "part", part, index });
  });
  return rows;
}

function ReasoningDisclosure({ parts, active, direct = false, markdownConfig, theme, savedChoice, onChange }: {
  parts: ReasoningPart[];
  active: boolean;
  direct?: boolean;
  markdownConfig?: MarkdownConfig;
  theme: "light" | "dark";
  savedChoice?: ReasoningDisclosureChoice;
  onChange: (choice: ReasoningDisclosureChoice) => void;
}) {
  const [choice, setChoice] = useState(savedChoice ?? { open: direct });
  const open = direct || choice.open;
  const wasDirect = useRef(direct);
  useLayoutEffect(() => {
    if (wasDirect.current && !direct) onChange({ open: true });
    wasDirect.current = direct;
  }, [direct, onChange]);
  const change = (next: ReasoningDisclosureChoice) => {
    setChoice(next);
    onChange(next);
  };
  const text = parts.map(part => part.text).join("\n\n");
  return <details className={`execution-process__reasoning${direct ? " execution-process__reasoning--direct" : ""}`} open={open}>
    <summary hidden={direct} onClick={event => { event.preventDefault(); change({ open: !open }); }}>{!direct && "分析详情"}</summary>
    {open && <div className="execution-process__reasoning-body">
      <Markdown complete={!active} markdownTheme="reasoning" theme={theme}
        config={markdownConfig}>{text}</Markdown>
    </div>}
  </details>;
}

function StageTools({ parts, recoveredById, onOpenTool, active, execution, cwd }: {
  parts: ToolPart[];
  recoveredById: Map<string, string>;
  onOpenTool?: (tool: ToolCallView) => void;
  active: boolean;
  execution: ReadonlyMap<string, ToolExecutionState>;
  cwd?: string;
}) {
  // Records have one disclosure level. Every operation is immediately reachable
  // after opening records, without a second "view operations" toggle.
  return <div className={`execution-process__tool-group${parts.length === 1 ? " execution-process__tool" : ""}`}>
    {parts.map(({ toolCall }) => <div key={toolCall.toolCallId} className="execution-process__tool">
      <ToolCallCard tc={toolCall} onOpen={onOpenTool} showStatusLabel appearance="activity"
        activityLabel={executionActivityLabel(toolCall, { fullPath: true, cwd })} activityIcon={<ToolActivityIcon renderer={detectToolCallRenderer(toolCall)} />}
        executionEnded={!active} executionState={execution.get(toolCall.toolCallId)} />
      {recoveredById.has(toolCall.toolCallId) && <span className="execution-process__recovery-detail">该次失败已通过后续重试恢复</span>}
    </div>)}
  </div>;
}

function hasRecordSelection(body: HTMLDivElement): boolean {
  const selection = body.ownerDocument.getSelection();
  return Boolean(selection?.rangeCount && !selection.isCollapsed && selection.getRangeAt(0).intersectsNode(body));
}

/** Task progress first; one disclosure for the complete chronological record. */
export function ExecutionProcess({
  sessionId, messageId, cwd, automationStatus, parts, active: messageActive, settled, autoExpand = false, onReview, readingLiveProgress, startedAt, completedAt,
  lastActivityAt, stopReason, cancelTrigger, cancellationCategory, agentResult,
  resultNotice, hasFinalAnswer = false, generatingAnswer = false, waitingReason: requestedWaitingReason, markdownConfig, findQuery, onOpenTool,
  knowledgeTrace, memorySources, onOpenKnowledgePath, revealRequest = 0,
}: ExecutionProcessProps) {
  // Native work can continue between model turns. The message spinner alone
  // cannot retire its records or claim that physical operations have ended.
  const nativeTask = automationStatus?.task;
  const nativeRunning = computerTaskRunning(automationStatus);
  const active = messageActive || nativeRunning;
  const tools = useMemo(() => parts.flatMap(part => part.kind === "tool_call" ? [part.toolCall] : []), [parts]);
  const toolStates = useMemo(() => executionToolStates(tools, !messageActive, automationStatus), [tools, messageActive, automationStatus]);
  const waitingReason = requestedWaitingReason ?? (nativeTask?.phase === "waiting_user" && automationStatus
    ? computerTaskLabel(automationStatus) : undefined);
  const { theme } = useTheme();
  const bodyId = useId();
  const detailsRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLButtonElement>(null);
  const revealToggledHeader = useRef(false);
  const previewRef = useRef<HTMLDivElement>(null);
  const shownWhileRunning = useRef(new Set<string>());
  const [heldActivities, setHeldActivities] = useState<Activity[]>([]);
  const restoreReadingTop = useRef(getExecutionReadingPosition(sessionId, messageId));
  const [reviewing, setReviewing] = useState(restoreReadingTop.current !== undefined);
  const reviewingRef = useRef(reviewing);
  const lastScrollTop = useRef(0);
  const followWhileBodyFocused = useRef(false);
  const summary = useMemo(() => summarizeExecutionProcess(parts, active, stopReason,
    cancellationCategory, cancelTrigger, { settled, execution: toolStates }),
  [active, cancellationCategory, cancelTrigger, parts, settled, stopReason, toolStates]);
  const hasUnfinishedTools = summary.unfinishedToolCount > 0;
  const finalAnswerStarted = hasFinalAnswer && !waitingReason && !hasUnfinishedTools
    && knowledgeTrace?.personal?.state !== "searching";
  const shouldOpenAutomatically = active && autoExpand;
  const savedChoice = getExecutionDisclosureChoice(sessionId, messageId);
  const reasoningChoices = getExecutionReasoningChoices(sessionId, messageId);
  const [open, setOpen] = useState(savedChoice ?? (reviewing || shouldOpenAutomatically));
  const [collapsedSearch, setCollapsedSearch] = useState<string>();
  const searchMatch = Boolean(findQuery && parts.some(part => part.kind === "text"
    && part.phase !== "commentary" && part.text.toLocaleLowerCase().includes(findQuery.toLocaleLowerCase())));
  const expanded = open || searchMatch && collapsedSearch !== findQuery;
  const [now, setNow] = useState(() => Date.now());
  const previousActive = useRef(active);
  const previousAutomaticOpen = useRef(shouldOpenAutomatically);
  const userToggled = useRef(savedChoice !== undefined);
  const [resumedAt, setResumedAt] = useState(0);
  const previousWaiting = useRef(waitingReason);

  const updateReviewing = useCallback((next: boolean) => {
    if (!next) restoreReadingTop.current = undefined;
    rememberExecutionReadingPosition(sessionId, messageId, next ? bodyRef.current?.scrollTop : undefined);
    if (reviewingRef.current === next) return;
    reviewingRef.current = next;
    setReviewing(next);
    if (next) onReview?.();
  }, [messageId, onReview, sessionId]);

  const hasReadingInteraction = useCallback(() => {
    const body = bodyRef.current;
    if (!body) return false;
    const focused = body.ownerDocument.activeElement;
    return (detailsRef.current?.contains(focused) && !(focused === body && followWhileBodyFocused.current))
      || hasRecordSelection(body);
  }, []);

  const scrollToLatest = useCallback(() => {
    const body = bodyRef.current;
    if (!body) return;
    body.scrollTop = body.scrollHeight - body.clientHeight;
    lastScrollTop.current = body.scrollTop;
  }, []);

  const followLatest = useCallback(() => {
    if (reviewingRef.current) return;
    if (hasReadingInteraction()) updateReviewing(true);
    else scrollToLatest();
  }, [hasReadingInteraction, scrollToLatest, updateReviewing]);

  const alignRecords = useCallback(() => {
    const target = restoreReadingTop.current;
    if (target === undefined) {
      if (active) followLatest();
      return;
    }
    const body = bodyRef.current;
    if (!body) return;
    body.scrollTop = target;
    lastScrollTop.current = body.scrollTop;
    // Markdown images can extend the scroll range after the initial render.
    if (body.scrollTop >= target - 1) restoreReadingTop.current = undefined;
  }, [active, followLatest]);

  const cancelPendingRestore = () => {
    if (restoreReadingTop.current === undefined) return;
    restoreReadingTop.current = undefined;
    updateReviewing(true);
  };

  useEffect(() => { setCollapsedSearch(undefined); }, [findQuery]);

  useEffect(() => {
    if (!revealRequest) return;
    userToggled.current = true;
    setOpen(true);
    rememberExecutionDisclosureChoice(sessionId, messageId, true);
    headerRef.current?.focus({ preventScroll: true });
    headerRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [revealRequest, sessionId, messageId]);

  useLayoutEffect(() => {
    if (!active) return;
    const update = () => setNow(Date.now());
    update();
    const timer = window.setInterval(update, 1_000);
    return () => window.clearInterval(timer);
  }, [active]);

  useLayoutEffect(() => {
    if (previousWaiting.current && !waitingReason) setResumedAt(Date.now());
    previousWaiting.current = waitingReason;
  }, [waitingReason]);

  useLayoutEffect(() => {
    const beganNewRun = active && !previousActive.current;
    const endedRun = !active && previousActive.current;
    if (beganNewRun) {
      userToggled.current = false;
      updateReviewing(false);
      setResumedAt(Date.now());
      forgetExecutionDisclosureChoice(sessionId, messageId);
    }
    if (!userToggled.current && (beganNewRun || endedRun || previousAutomaticOpen.current !== shouldOpenAutomatically)) {
      if (shouldOpenAutomatically) setOpen(true);
      else if (hasReadingInteraction()) updateReviewing(true);
      else if (!reviewingRef.current) {
        const body = bodyRef.current;
        if (body && body === body.ownerDocument.activeElement) headerRef.current?.focus({ preventScroll: true });
        setOpen(false);
      }
    }
    previousActive.current = active;
    previousAutomaticOpen.current = shouldOpenAutomatically;
  }, [active, hasReadingInteraction, messageId, sessionId, shouldOpenAutomatically, updateReviewing]);

  useLayoutEffect(() => {
    if (expanded && !searchMatch) alignRecords();
  }, [alignRecords, expanded, knowledgeTrace, parts, searchMatch]);

  useLayoutEffect(() => {
    if (!revealToggledHeader.current) return;
    revealToggledHeader.current = false;
    const frame = window.requestAnimationFrame(() => {
      headerRef.current?.scrollIntoView?.({ block: "nearest" });
      onReview?.();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [expanded, onReview]);

  useLayoutEffect(() => {
    const body = bodyRef.current;
    const content = contentRef.current;
    if ((!active && restoreReadingTop.current === undefined) || !expanded || searchMatch
      || !body || !content || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(alignRecords);
    observer.observe(body);
    observer.observe(content);
    return () => observer.disconnect();
  }, [active, alignRecords, expanded, searchMatch]);

  const stages = useMemo(() => executionStages(parts), [parts]);
  const onlyReasoning = parts.some(part => part.kind === "thought" && part.text.trim())
    && parts.every(part => part.kind === "thought" || part.kind === "text" && !part.text.trim());
  const currentStage = stages[stages.length - 1];
  const activities = useMemo(() => executionActivities(parts, heldActivities, shownWhileRunning.current), [parts, heldActivities]);
  useLayoutEffect(() => {
    if (!active || expanded) return;
    // A row already shown running stays in place once its receipt arrives.
    for (const [id, execution] of toolStates) {
      if (execution.state === "in_progress") shownWhileRunning.current.add(id);
    }
  }, [active, expanded, toolStates]);
  const currentActivityId = [...activities].reverse().find(activity =>
    activity.tools.some(tool => toolStates.get(tool.toolCallId)?.state === "in_progress"))?.id;
  const recoveredById = new Map(summary.recoveredTools.map(item => [item.failedToolCallId, item.successfulToolCallId]));
  const recoveredIds = new Set(recoveredById.keys());
  const uncertainToolCount = summary.pendingToolCount;
  const failedToolCount = summary.unresolvedToolCount;
  const recovered = summary.state === "complete" && recoveredIds.size > 0;
  const inlineLive = active && !waitingReason && !nativeTask && !currentStage?.planned;
  const progressEntries = useMemo(() => executionProgressEntries(parts), [parts]);
  const latestProgress = progressEntries[progressEntries.length - 1];
  const progressByIndex = useMemo(() => new Map(progressEntries.map(({ index, text }) => [index, text])), [progressEntries]);
  const thinking = inlineLive && !finalAnswerStarted && knowledgeTrace?.personal?.state !== "searching"
    && !hasUnfinishedTools && !failedToolCount && !uncertainToolCount;
  const thinkingDotRef = useVisibleMotion(thinking);
  const latestTool = tools[tools.length - 1];
  const finishedSearch = inlineLive && finalAnswerStarted && !failedToolCount && !uncertainToolCount
    && latestTool && toolStates.get(latestTool.toolCallId)?.state === "completed"
    && detectToolCallRenderer(latestTool) === "search";
  // A finished answer and an individual tool result have different lifecycles.
  // Keep intermediate failures in the record once a normal turn has answered.
  const compactOverview = !active && !nativeTask && finalAnswerStarted && !uncertainToolCount
    && stopReason === "end_turn" && settled !== false && !cancellationCategory;
  const title = compactOverview ? undefined : waitingReason ?? (automationStatus && (nativeRunning || !messageActive) ? computerTaskLabel(automationStatus) : !active
    ? resultNotice ? "处理过程" : summary.state === "complete" ? "本次处理已结束" : summary.title
    : knowledgeTrace?.personal?.state === "searching" ? "正在检索个人知识库"
      : finalAnswerStarted ? generatingAnswer ? "正在生成回复" : finishedSearch ? "已检索资料" : "处理过程"
        : thinking ? "正在思考"
          : currentStage && !inlineLive && (currentStage.planned || currentStage.progress.length > 0)
            ? currentStage.title : summary.title);
  // A single plan names the whole record. Keep it outside the scroll viewport
  // so replacing the overview title cannot shift the reader's position.
  const singleStageTitle = stages.length === 1 && currentStage.planned && currentStage.title !== title ? currentStage.title : undefined;
  const duration = startedAt != null && (active || completedAt != null)
    ? formatProcessDuration((active ? now : completedAt!) - startedAt, { spaced: compactOverview }) : null;
  const activityAt = lastActivityAt ?? startedAt;
  const idleMs = activityAt == null ? 0 : Math.max(0, now - Math.max(activityAt, resumedAt));
  const longWait = active && !finalAnswerStarted && !waitingReason && idleMs >= 30_000;
  const timeLabel = duration && (!active || !inlineLive || expanded || longWait || startedAt != null && now - startedAt >= 1000)
    ? `${active ? "已用时" : "用时"} ${duration}` : null;
  const waitingFor = knowledgeTrace?.personal?.state === "searching" ? "知识库" : hasUnfinishedTools ? "操作" : "模型";
  const showedLivePreview = useRef(false);
  const showPreview = !expanded && (active || readingLiveProgress && showedLivePreview.current);
  // Let an in-progress selection or focused action finish before folding.
  const [retainedPreview, setRetainedPreview] = useState(false);
  const [readingDescriptions, setReadingDescriptions] = useState<ReadonlyMap<number, string>>(() => new Map());
  const updatePreviewInteraction = useCallback((focused?: EventTarget | null) => {
    const preview = previewRef.current;
    if (!preview) return;
    const target = focused === undefined ? preview.ownerDocument.activeElement : focused;
    const focusId = target instanceof Element
      ? target.closest<HTMLElement>("[data-execution-activity-id]")?.dataset.executionActivityId : undefined;
    const selection = preview.ownerDocument.getSelection();
    const range = selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : undefined;
    const selecting = hasRecordSelection(preview);
    const selectedIds = new Set(Array.from(preview.querySelectorAll<HTMLElement>("[data-execution-activity-id]"))
      .filter(row => range?.intersectsNode(row)).map(row => row.dataset.executionActivityId));
    const held = activities.filter(activity => activity.id === focusId || selectedIds.has(activity.id));
    setHeldActivities(previous => previous.length === held.length && previous.every((activity, index) => activity.id === held[index].id)
      ? previous : held);
    const focusedInside = target instanceof Node && preview.contains(target);
    setRetainedPreview(selecting || focusedInside);
    const selectedDescriptions = new Map(Array.from(preview.querySelectorAll<HTMLElement>("[data-execution-progress-index]"))
      .filter(row => range?.intersectsNode(row))
      .map(row => {
        const index = Number(row.dataset.executionProgressIndex);
        return [index, readingDescriptions.get(index) ?? progressByIndex.get(index) ?? ""] as const;
      }));
    setReadingDescriptions(previous => previous.size === selectedDescriptions.size
      && [...selectedDescriptions].every(([index, text]) => previous.get(index) === text) ? previous : selectedDescriptions);
    if (selecting || focusedInside) onReview?.();
  }, [activities, onReview, progressByIndex, readingDescriptions]);
  useEffect(() => {
    if (expanded || !showPreview && !retainedPreview) return;
    const update = () => updatePreviewInteraction();
    document.addEventListener("selectionchange", update);
    return () => document.removeEventListener("selectionchange", update);
  }, [expanded, retainedPreview, showPreview, updatePreviewInteraction]);
  const previewDescriptions = new Map(progressByIndex);
  for (const [index, text] of readingDescriptions) previewDescriptions.set(index, text);
  const allPreviewRows = showPreview || retainedPreview ? [
    ...activities.map(activity => ({ kind: "activity" as const, index: activity.index, activity })),
    ...Array.from(previewDescriptions, ([index, text]) => ({ kind: "progress" as const, index, text })).filter(row => row.text),
  ].sort((a, b) => a.index - b.index) : [];
  const previewRowKey = (row: typeof allPreviewRows[number]) => row.kind === "activity" ? `tool:${row.activity.id}` : `progress:${row.index}`;
  const previousWindow = useRef(new Set<string>());
  const rowKeys = allPreviewRows.map(previewRowKey);
  const readerWindow = new Set(readingLiveProgress ? rowKeys.filter(key => previousWindow.current.has(key)) : []);
  if (currentActivityId && readerWindow.size < LIVE_PROGRESS_ROWS) readerWindow.add(`tool:${currentActivityId}`);
  const available = LIVE_PROGRESS_ROWS - readerWindow.size;
  if (available > 0) {
    for (const key of rowKeys.filter(key => !readerWindow.has(key)).slice(-available)) readerWindow.add(key);
  }
  const previewRows = allPreviewRows.filter(row => readerWindow.has(previewRowKey(row))
    || (row.kind === "activity" ? heldActivities.some(held => row.activity.id === held.id) : readingDescriptions.has(row.index)));
  useLayoutEffect(() => {
    if (expanded || !showPreview && !retainedPreview) {
      showedLivePreview.current = false;
      previousWindow.current = new Set();
    } else if (previewRows.length) {
      showedLivePreview.current = true;
      previousWindow.current = new Set(previewRows.map(previewRowKey));
    }
  });
  const progressAnnouncement = showPreview && messageActive && !waitingReason && !finalAnswerStarted && latestProgress
    ? previewExcerpt(latestProgress.text) : "";
  const [announcedProgress, setAnnouncedProgress] = useState("");
  useEffect(() => {
    if (!progressAnnouncement) {
      setAnnouncedProgress("");
      return;
    }
    // Announce a settled public update once, rather than each streamed fragment.
    const timer = window.setTimeout(() => setAnnouncedProgress(progressAnnouncement), 500);
    return () => window.clearTimeout(timer);
  }, [progressAnnouncement]);
  const meta = [stageOperationSummary(tools, recoveredIds, !active, toolStates)];
  if (summary.changedFiles.length) meta.push(`${summary.changedFiles.length} 个文件已更新`);
  const documentSummary = documentProgressSummary(tools.flatMap(tool => tool.documentProgress ? [tool.documentProgress] : []));
  if (documentSummary) meta.unshift(documentSummary);
  if (knowledgeTrace?.personal?.state === "used") meta.push(`${knowledgeTrace.personal.resultCount} 个知识片段`);
  const metrics = meta.filter(Boolean).join(" · ");
  const changeOpen = (next: boolean) => {
    userToggled.current = true;
    revealToggledHeader.current = true;
    if (!next) updateReviewing(false);
    setReadingDescriptions(new Map());
    setRetainedPreview(false);
    setHeldActivities([]);
    setCollapsedSearch(!next && searchMatch ? findQuery : undefined);
    rememberExecutionDisclosureChoice(sessionId, messageId, next);
    setOpen(next);
  };
  let plannedStageNumber = 0;
  const stageNumbers = stages.map(stage => stage.planned ? ++plannedStageNumber : undefined);

  const nativeContinuation = messageActive && !waitingReason && !nativeRunning && nativeTask && ({
    paused: "应用操作已中断，本轮其他处理仍在继续。",
    stopped: "应用操作已停止，本轮其他处理仍在继续。",
    failed: "应用操作尚未完成，本轮其他处理仍在继续。",
    result_unknown: "应用操作结果尚未确认，本轮其他处理仍在继续。",
    completed: "应用操作结果已核验，本轮其他处理仍在继续。",
  } as Partial<Record<typeof nativeTask.phase, string>>)[nativeTask.phase];
  const toolAttention = [
    !active && failedToolCount ? `${failedToolCount} 项操作失败` : "",
    uncertainToolCount ? `${uncertainToolCount} 项操作结果待确认` : "",
  ].filter(Boolean).join(" · ");
  const memoryReferences = memorySources?.filter(source => / · \d+–\d+$/.test(source)) ?? [];
  const state = waitingReason ? "waiting"
    : messageActive ? summary.state
      : nativeTask?.phase === "result_unknown" ? "attention"
      : nativeTask?.phase === "failed" ? "failed"
        : nativeTask && ["paused", "stopped"].includes(nativeTask.phase) ? "stopped"
    : !active && summary.state === "complete" && resultNotice?.tone === "warning" ? "attention" : summary.state;
  const disclosureLabel = expanded ? "收起过程" : active ? "展开过程" : "查看过程";
  const DisclosureIcon = compactOverview ? ChevronRight : ChevronDown;
  const quietLiveStatus = showPreview && previewRows.length > 0 && state === "running"
    && !nativeTask && !toolAttention && !longWait;
  return <section className={`execution-process execution-process--${state}${recovered ? " execution-process--recovered" : ""}${compactOverview ? " execution-process--compact" : ""}`}
    aria-label="任务进展">
    {!expanded && (showPreview || retainedPreview) && previewRows.length > 0 && <div ref={previewRef} className="execution-process__live" data-chat-reading="true"
      onFocusCapture={event => updatePreviewInteraction(event.target)}
      onBlurCapture={event => updatePreviewInteraction(event.relatedTarget)}>
      <ol className="execution-process__activities" role="list" aria-label="执行进展">
        {previewRows.map(row => row.kind === "activity"
          ? <ExecutionActivity key={`tool:${row.activity.id}`} activity={row.activity}
            current={row.activity.id === currentActivityId}
            onOpenTool={onOpenTool} executionEnded={!active} execution={toolStates} onOpenRecords={() => {
              changeOpen(true);
              headerRef.current?.focus({ preventScroll: true });
            }} />
          : <li key={`progress:${row.index}`} className="execution-process__excerpt"
            data-execution-progress-index={row.index} aria-label={row.index === latestProgress?.index ? "当前阶段进展" : undefined}>
            {row.text.length > 480
              ? <p>{previewExcerpt(row.text) || "查看过程以阅读完整进展。"}</p>
              : <Markdown complete={!messageActive || row.index < parts.length - 1} theme={theme}
                config={markdownConfig}>{row.text}</Markdown>}
          </li>)}
      </ol>
    </div>}
    <button ref={headerRef} type="button"
      className={`msg-progress-row execution-process__header${quietLiveStatus ? " execution-process__header--quiet" : ""}`}
      data-chat-reading="true"
      aria-label={[title, timeLabel, disclosureLabel].filter(Boolean).join(" · ")}
      title={compactOverview || quietLiveStatus ? disclosureLabel : undefined}
      aria-expanded={expanded} aria-controls={expanded ? bodyId : undefined}
      aria-describedby={expanded && summary.description ? `${bodyId}-summary`
        : !expanded && (nativeContinuation || toolAttention) ? `${bodyId}-attention` : undefined}
      onClick={() => changeOpen(!expanded)}>
      {title && <>
        <span ref={thinkingDotRef} className={`execution-process__status${thinking ? " waiting-indicator" : ""}`} aria-hidden="true" />
        <span className="execution-process__heading">
          <span className="execution-process__title" role={!finalAnswerStarted || generatingAnswer ? "status" : undefined}>{title}</span>
          {timeLabel && !quietLiveStatus && <span className="execution-process__meta">{timeLabel}</span>}
        </span>
      </>}
      {compactOverview && <span className="execution-process__meta">{timeLabel ?? "执行记录"}</span>}
      <DisclosureIcon className="execution-process__chevron" size={12} strokeWidth={1.8} aria-hidden="true" />
    </button>
    {active && <div className="sr-only" aria-live="polite" aria-atomic="true" aria-label="当前阶段进展播报">
      {progressAnnouncement ? announcedProgress : ""}
    </div>}
    {!expanded && active && documentSummary && <p className="execution-process__metrics">{metrics}</p>}
    {!expanded && knowledgeTrace && <KnowledgeTrace trace={knowledgeTrace} active={active} compact onOpenPath={onOpenKnowledgePath} />}
    {nativeContinuation && <p id={`${bodyId}-attention`} className="execution-process__native-status" data-phase={nativeTask?.phase} role="note">
      {nativeContinuation}{!expanded && toolAttention ? ` ${toolAttention}。` : ""}
    </p>}
    {!expanded && toolAttention && !nativeContinuation && <p id={`${bodyId}-attention`} className="execution-process__attention" role="note">
      {toolAttention}{active ? waitingReason ? "，等待你处理后继续" : "，执行仍在继续" : ""}。
    </p>}
    {longWait && <p className="execution-process__waiting-note" role="note">
      已 {formatProcessDuration(idleMs)} 未收到新进展，正在等待{waitingFor}返回。可继续等待，或停止本次执行。
    </p>}
    {expanded && <div className="execution-process__details" ref={detailsRef}>
      {automationStatus && <ComputerExecutionDetails status={automationStatus} />}
      {!!memorySources?.length && <div className="execution-process__memory">
        <p>本轮参考了 {memorySources.length} 项记忆来源</p>
        {memoryReferences.length > 0 && <ul aria-label="记忆引用位置">
          {memoryReferences.map(reference => <li key={reference}>{reference}</li>)}
        </ul>}
      </div>}
      {singleStageTitle && <h4 id={`${bodyId}-plan`} className="execution-process__single-stage-title">{singleStageTitle}</h4>}
      <div className="execution-process__body" id={bodyId} ref={bodyRef}
        data-chat-reading="true" tabIndex={0} role="region" aria-label="执行过程详情"
        aria-describedby={singleStageTitle ? `${bodyId}-plan` : undefined}
        onFocus={cancelPendingRestore}
        onPointerDown={cancelPendingRestore}
        onBlur={event => {
          if (event.target === event.currentTarget) followWhileBodyFocused.current = false;
        }}
        onScroll={event => {
          const body = event.currentTarget;
          const movedDown = body.scrollTop > lastScrollTop.current;
          lastScrollTop.current = body.scrollTop;
          if (searchMatch || restoreReadingTop.current !== undefined) return;
          if (!isNearScrollBottom(body)) updateReviewing(true);
          else if (movedDown && !hasRecordSelection(body)) {
            followWhileBodyFocused.current = body === body.ownerDocument.activeElement;
            updateReviewing(false);
          }
        }}
        onWheel={event => {
          cancelPendingRestore();
          if (event.deltaY < 0 && event.currentTarget.scrollTop > 0) updateReviewing(true);
        }}
        onKeyDown={event => {
          const body = event.currentTarget;
          if (event.target !== body || event.defaultPrevented || event.altKey || event.metaKey || event.ctrlKey
            || (event.key !== "ArrowUp" && event.key !== "ArrowDown") || body.scrollHeight <= body.clientHeight) return;
          cancelPendingRestore();
          event.preventDefault();
          const up = event.key === "ArrowUp";
          if (up && body.scrollTop > 0) updateReviewing(true);
          const lineHeight = parseFloat(getComputedStyle(body).lineHeight) || 24;
          body.scrollTop += (up ? -1 : 1) * lineHeight;
          if (!up && isNearScrollBottom(body) && !hasRecordSelection(body)) {
            followWhileBodyFocused.current = true;
            updateReviewing(false);
          }
        }}
        onClick={event => {
          if (active && event.target instanceof Element && event.target.closest("summary")) {
            updateReviewing(true);
          }
        }}>
        <div ref={contentRef}>
          {metrics && <p className="execution-process__metrics">{metrics}</p>}
          {summary.description && <p id={`${bodyId}-summary`} className="execution-process__outcome-detail">{summary.description}</p>}
          {summary.recoveredTools.length > 0 && <p className="execution-process__recovery-detail">
            {summary.recoveredTools.length} 次中间失败已由后续同一操作的重试恢复，原始记录保留如下。
          </p>}
          {!active && agentResult && <p className="execution-process__terminal-detail">{agentResult}</p>}
          {knowledgeTrace && <KnowledgeTrace trace={knowledgeTrace} active={active} onOpenPath={onOpenKnowledgePath} />}
          <ol className="execution-process__stages" aria-label="执行记录">
            {stages.map((stage, index) => {
              const rows = groupStageRows(stage.parts);
              const showHeading = stage.planned && stages.length > 1;
              const state = executionStageState(stage, index === stages.length - 1, active, Boolean(waitingReason), recoveredIds, toolStates);
              return <li key={stage.id} data-stage-id={stage.id} data-stage-state={state}
                className={`execution-process__stage${showHeading ? "" : " execution-process__stage--flat"}${active && index === stages.length - 1 ? " execution-process__stage--current" : ""}`}>
                {showHeading && <div className="execution-process__stage-heading">
                  <h4><span className="execution-process__stage-index" aria-hidden="true">{stageNumbers[index]}</span>{stage.title.replace(/^正在/, "")}</h4>
                  <span className="execution-process__stage-state">{state}</span>
                </div>}
                {rows.map((row, rowIndex) => {
                  const rowActive = messageActive && index === stages.length - 1 && rowIndex === rows.length - 1;
                  if (row.kind === "thought") {
                    const rowId = `${stage.id}:${row.index}`;
                    return <ReasoningDisclosure key={row.index} parts={row.parts} active={rowActive} direct={onlyReasoning}
                      markdownConfig={markdownConfig} theme={theme} savedChoice={reasoningChoices?.get(rowId)}
                      onChange={choice => rememberExecutionReasoningChoice(sessionId, messageId, rowId, choice)} />;
                  }
                  if (row.kind === "tools") return <StageTools key={row.index} parts={row.parts} recoveredById={recoveredById} onOpenTool={onOpenTool} active={active} execution={toolStates} cwd={cwd} />;
                  return <div className="execution-process__progress" key={row.index}>
                    <Markdown complete={!rowActive} theme={theme} config={markdownConfig}
                      findQuery={row.part.phase !== "commentary" ? findQuery : undefined}>{row.part.text}</Markdown>
                  </div>;
                })}
              </li>;
            })}
          </ol>
        </div>
      </div>
      {reviewing && <div className="execution-process__footer">
        <button type="button" className="execution-process__latest" aria-controls={bodyId}
          title="回到最新进展并恢复执行记录跟随"
          onClick={() => {
            const body = bodyRef.current;
            if (!body) return;
            if (hasRecordSelection(body)) body.ownerDocument.getSelection()?.removeAllRanges();
            body.focus({ preventScroll: true });
            followWhileBodyFocused.current = true;
            updateReviewing(false);
            scrollToLatest();
          }}>回到最新进展</button>
      </div>}
    </div>}
  </section>;
}

function KnowledgeTrace({
  trace,
  active,
  onOpenPath,
  compact = false,
}: {
  trace: KnowledgeTurnTrace;
  active: boolean;
  onOpenPath?: (path: string) => void;
  compact?: boolean;
}) {
  const personal = trace.personal;
  const personalVisible = personal && personal.state !== "idle";
  const organizationUnavailable = trace.organization?.state === "unavailable";
  if (!personalVisible && !organizationUnavailable) return null;

  return (
    <div className="knowledge-trace" aria-label="知识检索过程">
      {personal?.state === "searching" && (
        <div className={`knowledge-trace__status${active ? " is-searching" : ""}`}>
          <span aria-hidden="true" />
          {active ? "正在从个人知识库检索相关片段…" : "个人知识检索未记录完成结果"}
        </div>
      )}
      {personal?.state === "no-match" && (
        <div className="knowledge-trace__status">
          {personal.keywordOnly ? "已按关键词搜索" : "已搜索"} {personal.sourceCount} 个个人知识源，未找到相关内容
        </div>
      )}
      {(personal?.state === "used" || personal?.state === "no-match") && personal.notice && (
        <div className="knowledge-trace__status is-warning">{personal.notice}</div>
      )}
      {personal?.state === "blocked" && (
        <div className="knowledge-trace__status is-warning">个人知识未使用：{personal.message}</div>
      )}
      {personal?.state === "error" && (
        <div className="knowledge-trace__status is-warning">个人知识检索失败：{personal.message}</div>
      )}
      {personal?.state === "used" && compact && <div className="knowledge-trace__status">
        已向模型提供 {personal.resultCount} 个相关片段 · 来自 {personal.sourceCount} 个知识源
      </div>}
      {personal?.state === "used" && !compact && (
        <details className="knowledge-trace__results" open>
          <summary>
            已向模型提供 {personal.resultCount} 个相关片段
            <small>来自 {personal.sourceCount} 个知识源{personal.keywordOnly && " · 关键词检索"}</small>
          </summary>
          <div className="knowledge-trace__items">
            {personal.items.map((item, index) => {
              const lineRange = item.startLine
                ? item.startLine === item.endLine || !item.endLine
                  ? `第 ${item.startLine} 行`
                  : `第 ${item.startLine}–${item.endLine} 行`
                : null;
              const body = (
                <>
                  <strong>{item.title}</strong>
                  {(item.sourceLabel || lineRange) && (
                    <small>{[item.sourceLabel, lineRange].filter(Boolean).join(" · ")}</small>
                  )}
                  {item.snippet && <span>{item.snippet}</span>}
                  {item.path && <code>{item.path}</code>}
                </>
              );
              return item.path && onOpenPath ? (
                <button
                  key={`${item.path}-${index}`}
                  type="button"
                  className="knowledge-trace__item"
                  title={`打开 ${item.path}`}
                  onClick={() => onOpenPath(item.path!)}
                >
                  {body}
                </button>
              ) : (
                <div className="knowledge-trace__item" key={`${item.title}-${index}`}>{body}</div>
              );
            })}
          </div>
        </details>
      )}
      {organizationUnavailable && (
        <div className="knowledge-trace__status is-warning">
          {trace.organization?.message ?? "组织知识库当前不可用，本次未使用"}
        </div>
      )}
    </div>
  );
}
