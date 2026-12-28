import { Button as MaiaButton } from "@/components/ui/button";
import { InlineButton } from "@/components/Button";
import type { AutomationStatus } from "@/lib/automation-client";
import { ComputerExecutionDetails } from "./ComputerExecutionDetails";
import { computerTaskLabel, computerTaskRunning } from "@/lib/computer-task";
import { startTransition, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { Markdown, type MarkdownConfig } from "./markdown/index";
import { ToolCallCard, ToolCallDetailBody } from "./ToolCallCard";
import { ToolActivityIcon } from "./ToolActivityIcon";
import { detectToolCallRenderer } from "@/lib/tool-renderers";
import { executionActionVerb, executionActivityLabel, executionOpeningDescription } from "@/lib/execution-activity";
import { executionToolStates, type ToolExecutionState } from "@/lib/tool-execution-state";
import { isLatestDocumentProgress, type DocumentProgress } from "@/lib/document-progress";
import { executionStages } from "@/lib/execution-stages";
import { useTheme } from "./ThemeProvider";
import { WaitingIndicator } from "./WaitingIndicator";
import { modelRetryLabel } from "./LoadingRow";
import { createMarkdownFindReader } from "./markdown/Markdown";
import { highlightSegments } from "@/lib/extract-text";
import type { ChatMessage, MessagePart, ToolCallView } from "@/stores/session-store";
import { activeToolLabel, formatProcessDuration } from "@/lib/execution-process";
import { findToolRecoveries } from "@/lib/tool-recovery";
import type { KnowledgeTurnTrace } from "@/stores/knowledge-store";
import {
  forgetExecutionDisclosureChoice,
  getExecutionDisclosureChoice,
  getExecutionReasoningChoices,
  rememberExecutionDisclosureChoice,
  rememberExecutionReasoningChoice,
  type ReasoningDisclosureChoice,
} from "@/lib/execution-disclosure";

interface ExecutionProcessProps {
  sessionId?: string;
  cwd?: string;
  automationStatus?: AutomationStatus;
  messageId?: string;
  parts: MessagePart[];
  active: boolean;
  autoExpand?: boolean;
  onReview?: () => void;
  currentStageTitle?: string | null;
  startedAt?: number;
  showElapsed?: boolean;
  showRecords?: boolean;
  completedAt?: number;
  lastActivityAt?: number;
  agentResult?: string;
  hasResultFeedback?: boolean;
  hasFinalAnswer?: boolean;
  generatingAnswer?: boolean;
  waitingReason?: string;
  modelRetry?: ChatMessage["modelRetry"];
  markdownConfig?: MarkdownConfig;
  findQuery?: string;
  findProcessMatch?: boolean;
  findProcessSelection?: number;
  onOpenTool?: (tool: ToolCallView) => void;
  onOpenToolPath?: (tool: ToolCallView, path: string) => void;
  knowledgeTrace?: KnowledgeTurnTrace;
  onOpenKnowledgePath?: (path: string) => void;
  revealRequest?: number;
}

type ReasoningPart = Extract<MessagePart, { kind: "thought" }>;
const MAX_LIVE_REASONING_MARKDOWN_LENGTH = 2_048;
const LIVE_REASONING_REFRESH_MS = 80;

type ToolPart = Extract<MessagePart, { kind: "tool_call" }>;
type ProcessRow =
  | { kind: "thought"; parts: ReasoningPart[]; index: number }
  | { kind: "tool"; toolCall: ToolCallView; anchor: string }
  | { kind: "calculations"; calls: ToolCallView[]; anchor: string }
  | { kind: "part"; part: Extract<MessagePart, { kind: "text" }>; index: number };

/** Preserve actual event order, including commentary between retries. */
function groupStageRows(parts: { part: MessagePart; index: number; toolAnchor?: string }[]): ProcessRow[] {
  const rows: ProcessRow[] = [];
  parts.forEach(({ part, index, toolAnchor }) => {
    if (part.kind !== "tool_call" && !part.text.trim()) return;
    if (part.kind === "thought") {
      const previous = rows[rows.length - 1];
      if (previous?.kind === "thought") previous.parts.push(part);
      else rows.push({ kind: "thought", parts: [part], index });
    } else if (part.kind === "tool_call") {
      rows.push({ kind: "tool", toolCall: part.toolCall, anchor: toolAnchor ?? part.toolCall.toolCallId });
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
  const plainTextRef = useRef<HTMLDivElement>(null);
  const [formatLongReasoning, setFormatLongReasoning] = useState(!active);
  const [liveText, setLiveText] = useState<string>();
  const latestText = useRef("");
  const text = open ? parts.map(part => part.text).join("\n\n") : "";
  // ReactMarkdown reparses the entire source on each update. Keep that work
  // off the streaming path for long analysis, then format the settled text once.
  const showPlainText = text.length > MAX_LIVE_REASONING_MARKDOWN_LENGTH && (active || !formatLongReasoning);
  const streamingPlainText = showPlainText && active;
  useLayoutEffect(() => {
    if (wasDirect.current && !direct) onChange({ open: true });
    wasDirect.current = direct;
  }, [direct, onChange]);
  useLayoutEffect(() => { latestText.current = text; }, [text]);
  useEffect(() => {
    if (!streamingPlainText) {
      setLiveText(undefined);
      return;
    }
    // Reflowing a long text node on every chunk can still delay input in WebKit.
    const refresh = () => {
      const next = latestText.current;
      startTransition(() => setLiveText(next));
    };
    refresh();
    const timer = window.setInterval(refresh, LIVE_REASONING_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [streamingPlainText]);
  useEffect(() => {
    if (active || !open) {
      setFormatLongReasoning(!active);
      return;
    }
    const plainText = plainTextRef.current;
    if (!showPlainText || !plainText) return;
    const document = plainText.ownerDocument;
    const formatWhenUnselected = () => {
      if (!hasRecordSelection(plainText)) startTransition(() => setFormatLongReasoning(true));
    };
    formatWhenUnselected();
    document.addEventListener("selectionchange", formatWhenUnselected);
    return () => document.removeEventListener("selectionchange", formatWhenUnselected);
  }, [active, open, showPlainText]);
  const change = (next: ReasoningDisclosureChoice) => {
    setChoice(next);
    onChange(next);
  };
  return <details className={`execution-process__reasoning${direct ? " execution-process__reasoning--direct" : ""}`} open={open}>
    <summary hidden={direct} onClick={event => { event.preventDefault(); change({ open: !open }); }}>{!direct && "分析详情"}</summary>
    {open && <div className="execution-process__reasoning-body">
      {showPlainText ? <div ref={plainTextRef} className="markdown-body md-font-size-fixed execution-process__reasoning-stream"
        data-md-theme="reasoning">{streamingPlainText ? liveText ?? text : text}</div>
        : <Markdown complete={!active} markdownTheme="reasoning" theme={theme} config={markdownConfig}>{text}</Markdown>}
    </div>}
  </details>;
}

function ExecutionTool({ tool, executionState, onOpenTool, onOpenToolPath, cwd }: {
  tool: ToolCallView;
  executionState?: ToolExecutionState;
  onOpenTool?: (tool: ToolCallView) => void;
  onOpenToolPath?: (tool: ToolCallView, path: string) => void;
  cwd?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const detailId = useId();
  const renderer = detectToolCallRenderer(tool);
  return <div className="execution-process__tool">
    <ToolCallCard tc={tool} onOpen={() => setExpanded(value => !value)} appearance="activity"
      activityLabel={executionActivityLabel(tool, { fullPath: true, cwd })}
      activityKind={executionActionVerb(tool)}
      activityIcon={<ToolActivityIcon renderer={renderer} />}
      activityDisclosure={{ expanded, controls: detailId }} />
    {expanded && <div className="execution-process__tool-detail" id={detailId}>
      <ToolCallDetailBody tc={tool} inline executionState={executionState}
        onOpenPath={onOpenToolPath ? path => onOpenToolPath(tool, path) : undefined} />
      {onOpenTool && <MaiaButton variant="ghost" type="button" className="btn btn--ghost execution-process__workspace-detail"
        onClick={() => onOpenTool(tool)}>在工作区查看详情</MaiaButton>}
    </div>}
  </div>;
}

function documentReceiptKey(tool: ToolCallView, execution: ReadonlyMap<string, ToolExecutionState>): string | undefined {
  const receipt = tool.documentProgress;
  if (receipt?.sourcePath && execution.get(tool.toolCallId)?.state === "completed") {
    return JSON.stringify([receipt.sourcePath, receipt.revision]);
  }
}

function recordStageRows(parts: MessagePart[], active: boolean, recovered: ReadonlySet<string>, execution: ReadonlyMap<string, ToolExecutionState>) {
  const receipts = new Map<string, { first: ToolPart; latest: ToolPart; receipt: DocumentProgress }>();
  const visible: { part: MessagePart; index: number }[] = [];
  for (const [index, part] of parts.entries()) {
    if (part.kind !== "tool_call") {
      visible.push({ part, index });
      continue;
    }
    const tool = part.toolCall;
    const state = execution.get(tool.toolCallId)?.state;
    if (recovered.has(tool.toolCallId) || (active && state === "failed")) continue;

    const key = documentReceiptKey(tool, execution);
    const previous = key && receipts.get(key);
    const receipt = tool.documentProgress;
    if (previous && receipt) {
      if (isLatestDocumentProgress(receipt, previous.receipt)) {
        previous.latest = part;
        previous.receipt = receipt;
      }
      continue;
    }
    if (key && receipt) receipts.set(key, { first: part, latest: part, receipt });
    visible.push({ part, index });
  }
  const updates = new Map([...receipts.values()].map(({ first, latest }) => [first, latest]));
  const events = groupStageRows(visible.map(({ part, index }) => part.kind === "tool_call"
    ? { part: updates.get(part) ?? part, index, toolAnchor: part.toolCall.toolCallId }
    : { part, index }));
  const rows: ProcessRow[] = [];
  const completedCalculation = (tool: ToolCallView) =>
    (execution.get(tool.toolCallId)?.state ?? tool.status) === "completed"
    && ((tool.rawInput as { tool_name?: string } | undefined)?.tool_name ?? tool.toolName ?? tool.kind) === "echoagent-office__office_calculate";
  for (const row of events) {
    const prev = rows[rows.length - 1];
    if (row.kind === "tool" && completedCalculation(row.toolCall)) {
      if (prev?.kind === "calculations") {
        prev.calls.push(row.toolCall);
        continue;
      }
      if (prev?.kind === "tool" && completedCalculation(prev.toolCall)) {
        rows[rows.length - 1] = { kind: "calculations", calls: [prev.toolCall, row.toolCall], anchor: prev.anchor };
        continue;
      }
    }
    rows.push(row);
  }
  return rows;
}

function hasRecordSelection(body: HTMLDivElement): boolean {
  const selection = body.ownerDocument.getSelection();
  return Boolean(selection?.rangeCount && !selection.isCollapsed && selection.getRangeAt(0).intersectsNode(body));
}

/** A live action and its elapsed time; execution records expand in the conversation. */
export function ExecutionProcess({
  sessionId, messageId, cwd, automationStatus, parts, active: messageActive, autoExpand = false, onReview, currentStageTitle,
  startedAt, completedAt, lastActivityAt, agentResult, showElapsed = true, showRecords = true,
  hasResultFeedback = false, hasFinalAnswer = false, generatingAnswer = false,
  waitingReason: requestedWaitingReason, modelRetry, markdownConfig, findQuery, findProcessMatch,
  findProcessSelection, onOpenTool, onOpenToolPath,
  knowledgeTrace, onOpenKnowledgePath, revealRequest = 0,
}: ExecutionProcessProps) {
  // Native work can continue after the model turn. Keep its actual lifecycle
  // authoritative when choosing status and interpreting tool receipts.
  const nativeTask = automationStatus?.task;
  const nativeRunning = nativeTask?.phase !== "result_unknown"
    && !(nativeTask?.phase === "waiting_user" && hasResultFeedback)
    && computerTaskRunning(automationStatus);
  const active = messageActive || nativeRunning;
  const tools = useMemo(() => parts.flatMap(part => part.kind === "tool_call" ? [part.toolCall] : []), [parts]);
  const toolStates = useMemo(() => executionToolStates(tools, !messageActive, automationStatus), [tools, messageActive, automationStatus]);
  const waitingReason = requestedWaitingReason ?? (nativeTask?.phase === "waiting_user" && automationStatus && !hasResultFeedback
    ? computerTaskLabel(automationStatus) : undefined);
  const { theme } = useTheme();
  const bodyId = useId();
  const detailsRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLButtonElement>(null);
  const savedChoice = getExecutionDisclosureChoice(sessionId, messageId);
  const reasoningChoices = getExecutionReasoningChoices(sessionId, messageId);
  const shouldAutoOpen = active && autoExpand;
  const [open, setOpen] = useState(savedChoice ?? shouldAutoOpen);
  const userToggled = useRef(savedChoice !== undefined);
  const previousActive = useRef(active);
  const previousAutomaticOpen = useRef(shouldAutoOpen);
  const [collapsedSearch, setCollapsedSearch] = useState<string>();
  const searchMatch = useMemo(() => {
    if (!findQuery) return false;
    if (findProcessMatch !== undefined) return findProcessMatch;
    const read = createMarkdownFindReader(markdownConfig);
    return parts.some(part => part.kind === "text" && part.phase !== "commentary"
      && read(part.text).some(text => highlightSegments(text, findQuery).some(segment => segment.hit)));
  }, [findQuery, findProcessMatch, markdownConfig, parts]);
  const searchSelection = JSON.stringify([findQuery, findProcessSelection]);
  const expanded = open || searchMatch && collapsedSearch !== searchSelection;
  const [now, setNow] = useState(Date.now);
  const [resumedAt, setResumedAt] = useState(0);
  const previousWaiting = useRef(waitingReason);

  useEffect(() => { setCollapsedSearch(undefined); }, [findQuery]);

  useEffect(() => {
    if (!revealRequest) return;
    onReview?.();
    userToggled.current = true;
    setOpen(true);
    rememberExecutionDisclosureChoice(sessionId, messageId, true);
    headerRef.current?.focus({ preventScroll: true });
    headerRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [revealRequest, onReview, sessionId, messageId]);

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
      setResumedAt(Date.now());
      forgetExecutionDisclosureChoice(sessionId, messageId);
    }
    if (!userToggled.current && (beganNewRun || endedRun || previousAutomaticOpen.current !== shouldAutoOpen)) {
      const body = detailsRef.current;
      const reading = body && (body.contains(body.ownerDocument.activeElement) || hasRecordSelection(body));
      if (shouldAutoOpen || !reading) setOpen(shouldAutoOpen);
    }
    previousActive.current = active;
    previousAutomaticOpen.current = shouldAutoOpen;
  }, [active, messageId, sessionId, shouldAutoOpen]);

  const recoveredIds = useMemo(() => new Set(findToolRecoveries(parts).map(item => item.failedToolCallId)), [parts]);
  const stages = useMemo(() => executionStages(parts), [parts]);
  const records = useMemo(() => stages.map((stage, index) => ({
    stage,
    current: index === stages.length - 1,
    rows: recordStageRows(stage.parts, active, recoveredIds, toolStates),
  })).filter(record => record.rows.length > 0), [active, recoveredIds, stages, toolStates]);
  const openingDescription = useMemo(() => {
    const openingTools: ToolCallView[] = [];
    for (const { stage, rows } of records) {
      if (stage.planned) break;
      for (const row of rows) {
        if (row.kind === "part") return executionOpeningDescription(openingTools);
        if (row.kind === "tool") openingTools.push(row.toolCall);
        if (row.kind === "calculations") openingTools.push(...row.calls);
      }
    }
    return executionOpeningDescription(openingTools);
  }, [records]);
  const onlyReasoning = parts.some(part => part.kind === "thought" && part.text.trim())
    && parts.every(part => part.kind === "thought" || part.kind === "text" && !part.text.trim());
  const lastStage = stages[stages.length - 1];
  const lastPart = lastStage?.parts[lastStage.parts.length - 1];
  const currentTool = [...tools].reverse().find(tool => toolStates.get(tool.toolCallId)?.state === "in_progress");
  const finalAnswerStarted = hasFinalAnswer && !waitingReason && !currentTool && knowledgeTrace?.personal?.state !== "searching";
  // The transcript owns result feedback. A closed turn's process entry points
  // to its records, regardless of answer format or missing tool receipts.
  const showNativeStatus = nativeTask && (nativeRunning
    || !messageActive && !hasResultFeedback && nativeTask.phase !== "completed");
  const compactOverview = !active && !waitingReason && !showNativeStatus;
  const activityAt = lastActivityAt;
  const idleMs = activityAt == null ? 0 : Math.max(0, now - Math.max(activityAt, resumedAt));
  const longWait = active && !finalAnswerStarted && !waitingReason && idleMs >= 30_000;
  const waitingFor = knowledgeTrace?.personal?.state === "searching" ? "知识库" : currentTool ? "操作" : "模型";
  const plannedAction = currentStageTitle === undefined && lastStage?.planned ? lastStage.title : currentStageTitle;
  let title: string | undefined;
  if (waitingReason) title = requestedWaitingReason ? undefined : waitingReason;
  else if (automationStatus && showNativeStatus) title = computerTaskLabel(automationStatus);
  else if (active) {
    if (modelRetry) title = modelRetryLabel(modelRetry, now);
    else if (finalAnswerStarted) title = generatingAnswer ? "正在生成回复" : "正在整理结果";
    else if (longWait) title = idleMs >= 90_000 && waitingFor === "模型"
      ? "模型暂未响应，可停止后继续" : `正在等待${waitingFor}返回`;
    else if (knowledgeTrace?.personal?.state === "searching") title = "正在检索个人知识库";
    else if (currentTool) {
      title = activeToolLabel(currentTool);
      if (detectToolCallRenderer(currentTool) === "read" && currentTool.kind === "read_file") {
        const label = executionActivityLabel(currentTool);
        title = label === currentTool.title && /^(正在)?读取/.test(label)
          ? `正在${label.replace(/^正在/, "")}` : `正在读取 ${label}`;
      }
    } else if (plannedAction) title = `正在${plannedAction.replace(/^正在/, "")}`;
    else title = tools.length && lastPart?.kind !== "thought" ? "正在整理内容" : "正在思考";
  }
  const duration = showElapsed && startedAt != null && (active || completedAt != null)
    ? formatProcessDuration((active ? now : completedAt!) - startedAt, { spaced: true }) : null;
  const timeLabel = duration && `${active ? "本轮已用时" : "本轮用时"} ${duration}`;
  const showMotion = active && !waitingReason;
  const state = waitingReason ? "waiting"
    : active ? "running"
      : compactOverview ? "record"
        : nativeTask?.phase === "failed" ? "failed"
          : nativeTask?.phase === "result_unknown" ? "attention" : "stopped";
  const disclosureLabel = expanded ? "收起过程" : active ? "展开过程" : "查看过程";
  const waitDetail = longWait ? `已 ${formatProcessDuration(idleMs)} 未收到新进展` : undefined;
  const hasKnowledgeRecords = Boolean(knowledgeTrace && (knowledgeTrace.personal?.state === "used"
    || knowledgeTrace.personal?.state === "no-match" || knowledgeTrace.personal?.state === "blocked"
    || knowledgeTrace.personal?.state === "error" || knowledgeTrace.organization?.state === "unavailable"));
  const hasRecords = showRecords && Boolean(records.length || hasKnowledgeRecords || nativeTask?.scope || !active && agentResult);

  const changeOpen = () => {
    onReview?.();
    const next = !expanded;
    userToggled.current = true;
    setCollapsedSearch(!next && searchMatch ? searchSelection : undefined);
    rememberExecutionDisclosureChoice(sessionId, messageId, next);
    setOpen(next);
  };

  if (!hasRecords && !title) return null;

  const status = <>
    {showMotion ? <WaitingIndicator /> : title && <span className="execution-process__status" aria-hidden="true" />}
    <span className="execution-process__heading">
      {title && <span className="execution-process__title" role="status" title={waitDetail ?? title}>{title}</span>}
      {(timeLabel || !title) && <span className="execution-process__meta">{timeLabel ?? "执行记录"}</span>}
    </span>
  </>;

  return <section className={`execution-process execution-process--${state}${compactOverview ? " execution-process--compact" : ""}`}
    aria-label="任务进展">
    {hasRecords ? <InlineButton ref={headerRef} type="button" className="msg-progress-row execution-process__header" data-chat-reading="true"
      aria-label={[title, timeLabel, disclosureLabel].filter(Boolean).join(" · ")}
      title={waitDetail ?? (expanded ? "收起执行记录" : "查看执行记录")}
      aria-expanded={expanded} aria-controls={expanded ? bodyId : undefined} onClick={changeOpen}>
      {status}
      {compactOverview ? <ChevronRight className="execution-process__chevron" size={12} strokeWidth={1.8} aria-hidden="true" />
        : <ChevronDown className="execution-process__chevron" size={12} strokeWidth={1.8} aria-hidden="true" />}
    </InlineButton> : <div className="msg-progress-row" title={waitDetail}>{status}</div>}
    {hasRecords && expanded && <div className="execution-process__details" ref={detailsRef} id={bodyId} role="region" aria-label="执行过程详情"
      data-chat-reading="true" onFocusCapture={onReview}>
      {automationStatus && <ComputerExecutionDetails status={automationStatus} />}
      <div className="execution-process__body">
        {!active && agentResult && <p className="execution-process__terminal-detail">{agentResult}</p>}
        {hasKnowledgeRecords && knowledgeTrace && <KnowledgeTrace trace={knowledgeTrace} onOpenPath={onOpenKnowledgePath} />}
        {openingDescription && <p className="execution-process__progress execution-process__opening">{openingDescription}</p>}
        {records.length > 0 && <ol className="execution-process__stages" aria-label="执行记录">
          {records.map(({ stage, current, rows }) => {
            return <li key={stage.id}
              className={`execution-process__stage${stage.planned ? "" : " execution-process__stage--flat"}`}>
              {stage.planned && <h4>{stage.title.replace(/^正在/, "")}</h4>}
              {rows.map((row, index) => {
                const rowActive = messageActive && current && index === rows.length - 1;
                if (row.kind === "thought") {
                  const rowId = `${stage.id}:${row.index}`;
                  return <ReasoningDisclosure key={row.index} parts={row.parts} active={rowActive} direct={onlyReasoning}
                    markdownConfig={markdownConfig} theme={theme} savedChoice={reasoningChoices?.get(rowId)}
                    onChange={choice => rememberExecutionReasoningChoice(sessionId, messageId, rowId, choice)} />;
                }
                if (row.kind === "calculations") return <details key={row.anchor} className="execution-process__reasoning">
                  <summary>已完成 {row.calls.length} 次本地计算</summary>
                  {row.calls.map(call => <ExecutionTool key={call.toolCallId} tool={call}
                    executionState={toolStates.get(call.toolCallId)} onOpenTool={onOpenTool}
                    onOpenToolPath={onOpenToolPath} cwd={cwd} />)}
                </details>;
                if (row.kind === "tool") return <ExecutionTool key={row.anchor} tool={row.toolCall}
                  executionState={toolStates.get(row.toolCall.toolCallId)} onOpenTool={onOpenTool}
                  onOpenToolPath={onOpenToolPath} cwd={cwd} />;
                return <div className="execution-process__progress" key={row.index}>
                  <Markdown complete={!rowActive} theme={theme} config={markdownConfig}
                    findQuery={row.part.phase !== "commentary" ? findQuery : undefined}>{row.part.text}</Markdown>
                </div>;
              })}
            </li>;
          })}
        </ol>}
      </div>
    </div>}
  </section>;
}

function KnowledgeTrace({
  trace,
  onOpenPath,
}: {
  trace: KnowledgeTurnTrace;
  onOpenPath?: (path: string) => void;
}) {
  const personal = trace.personal;
  const organizationUnavailable = trace.organization?.state === "unavailable";

  return (
    <div className="knowledge-trace" aria-label="知识检索过程">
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
      {personal?.state === "used" && (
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
                <InlineButton
                  key={`${item.path}-${index}`}
                  type="button"
                  className="knowledge-trace__item"
                  title={`打开 ${item.path}`}
                  onClick={() => onOpenPath(item.path!)}
                >
                  {body}
                </InlineButton>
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
