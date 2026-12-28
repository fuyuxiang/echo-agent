import { InlineButton } from "@/components/Button";
import { Progress } from "@/components/ui/progress";
import { toolExecutionState, type ToolExecutionState } from "@/lib/tool-execution-state";
import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import type { ToolCallView } from "@/stores/session-store";
import { documentProgressCount, documentProgressLabel } from "@/lib/document-progress";
import { executionActivityLabel, executionToolInput } from "@/lib/execution-activity";
import { formatWeatherResult, formatWebSearchResult } from "@/lib/live-info-tool-output";
import { isOfficeCreateTool, officeInputFromToolCall, officeReceiptFromToolCall } from "@/lib/document-export";
import type { DiffContent, CommandOutputContent, ImageToolContent, TextContent } from "@/lib/types";
import { checkCommandRisk, riskLabel } from "@/lib/command-risk";
import { precheckCommand } from "@/lib/sandbox-guard";
import { computeUnifiedDiff, hunksToUnifiedLines, summarizeDiff, type DiffLine } from "@/lib/unified-diff";
import { CheckIcon } from "@/foundation/components/Icon/icons";
import { orgFetchDocument, orgQaFeedback } from "@/lib/org-client";
import { useOrgSessionStore } from "@/stores/org-session-store";
import {
  detectToolCallRenderer,
  rendererLabel,
  rendererIcon,
  summarizeTool,
} from "@/lib/tool-renderers";

type ToolCallCardProps = {
  tc: ToolCallView;
  /** Open the right-side detail drawer (Phase 2). */
  onOpen?: (tc: ToolCallView) => void;
  /** The owning turn has ended; an absent tool receipt is not a live operation. */
  executionEnded?: boolean;
  appearance?: "record" | "activity";
  activityLabel?: string;
  activityKind?: string;
  activityIcon?: ReactNode;
  activityDisclosure?: { expanded: boolean; controls: string };
  executionState?: ToolExecutionState;
};

const MAX_TOOL_IMAGE_BASE64_CHARS = 16 * 1024 * 1024;
const SAFE_TOOL_IMAGE_MIME = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

function toolImageSource(image: ImageToolContent): string | null {
  const mimeType = image.mimeType.trim().toLowerCase();
  const data = image.data.trim();
  // Tool output is model/server-controlled. Never auto-load its optional URI:
  // an http/file URI could probe local services or disclose that a message was
  // viewed. Only bounded inline raster bytes are rendered; SVG stays blocked.
  if (
    !SAFE_TOOL_IMAGE_MIME.has(mimeType)
    || data.length === 0
    || data.length > MAX_TOOL_IMAGE_BASE64_CHARS
    || !/^[a-z0-9+/]*={0,2}$/i.test(data)
  ) {
    return null;
  }
  return `data:${mimeType};base64,${data}`;
}

/**
 * Compact inline tool-call row (Phase 1 — EchoAgent `unknown-tool-compact`).
 *
 * Activity rows show the action and any result summary. Tool details open
 * through `onOpen`, independently of the row's presentation.
 */
export function ToolCallCard({ tc, onOpen, executionEnded = false,
  appearance = "record", activityLabel, activityKind, activityIcon, activityDisclosure, executionState }: ToolCallCardProps) {
  const isActivity = appearance === "activity";
  const disclosure = activityDisclosure && {
    "aria-expanded": activityDisclosure.expanded,
    "aria-controls": activityDisclosure.expanded ? activityDisclosure.controls : undefined,
  };
  const chevron = activityDisclosure && <ChevronDown className="toolcall__activity-chevron" size={13} aria-hidden="true" />;
  if (isSilentOrganizationSkip(tc)) return (
    <InlineButton type="button" className={`toolcall toolcall--compact${isActivity ? " toolcall--activity" : ""}`}
      data-tool-call-id={tc.toolCallId} onClick={() => onOpen?.(tc)}
      {...disclosure}
      title={isActivity ? "本轮未使用组织知识，点击查看原因" : "本轮组织知识检索不可用，回答未包含该来源。点击查看原因；可在组织页面重新连接。"}>
      {isActivity ? <span className="toolcall__activity-icon" aria-hidden="true">{activityIcon}</span>
        : <span className="toolcall__kind">知识来源</span>}
      <span className="toolcall__title">{isActivity ? "本轮未使用组织知识" : "本轮未使用组织知识 · 查看原因"}</span>
      {chevron}
    </InlineButton>
  );

  const { state, label: statusLabel } = executionState ?? toolExecutionState(tc, executionEnded);
  const pendingResult = state === "pending";
  const statusCls = pendingResult ? "toolcall--pending" :
    state === "skipped" ? "" :
    state === "completed"
      ? "toolcall--ok"
      : state === "failed"
        ? "toolcall--err"
        : "toolcall--run";

  // 状态符号：完成态用 SVG 对勾（文本 "✓" U+2713 在 macOS WKWebView 下依赖
  // 字体回退，可能渲染成 tofu/emoji 样式）；"!" / "…" 是 ASCII/通用字符，安全。
  const statusMark = pendingResult ? "?" : state === "skipped" ? "–" :
    state === "completed" ? (
      <CheckIcon size={10} strokeWidth={3} />
    ) : state === "failed" ? (
      "!"
    ) : (
      "…"
    );

  const officeTool = isOfficeCreateTool(tc);
  const officeInput = officeInputFromToolCall(tc);
  const officeTitle = typeof officeInput?.title === "string" ? officeInput.title : "办公文档";
  const shortTitle = officeTool ? `生成 ${officeTitle}` : shortenTitle(tc.title, tc.kind);

  // 专用渲染器(对齐 EchoAgent tools/renderers):非 default/unknown 时用图标 +
  // 渲染器标签 + 摘要替代通用 kind 文案。
  const renderer = detectToolCallRenderer(tc);
  const specialized =
    renderer !== "default" && renderer !== "unknown";
  const kindLabel = officeTool ? "文档" : renderer === "browser" ? rendererLabel(renderer) : specialized
    ? `${rendererIcon(renderer)} ${rendererLabel(renderer)}`
    : "工具";
  const summary = tc.documentProgress ? documentProgressLabel(tc.documentProgress)
    : officeTool ? shortTitle : specialized ? summarizeTool(tc, renderer) : shortTitle;
  const visibleTitle = tc.documentProgress?.source ?? (officeTool ? summary : activityLabel ?? summary);
  const accessibleTitle = isActivity && !tc.documentProgress ? visibleTitle : summary;
  const accessibleKind = activityKind ?? (officeTool ? "办公文档" : renderer === "browser" ? "网页操作" : tc.kind);
  const detailTitle = isActivity || renderer === "browser" ? accessibleTitle : officeTool ? officeTitle : tc.title;

  return (
    <InlineButton
      type="button"
      className={`toolcall toolcall--compact ${isActivity ? "toolcall--activity" : statusCls}`}
      data-tool-call-id={tc.toolCallId}
      onClick={() => onOpen?.(tc)}
      {...disclosure}
      title={`${accessibleKind}: ${detailTitle}（${isActivity ? "" : `${statusLabel}，`}点击查看详情）`}
      aria-label={isActivity ? `${accessibleKind} ${accessibleTitle}` : `${accessibleKind} ${accessibleTitle} ${statusLabel}`}
    >
      {isActivity
        ? <span className="toolcall__activity-icon" aria-hidden="true">{activityIcon}</span>
        : <span className="toolcall__kind">{kindLabel}</span>}
      {activityKind && <span className="toolcall__activity-kind" aria-hidden="true">{activityKind}</span>}
      <span className="toolcall__title">{visibleTitle}</span>
      {tc.documentProgress && <span className="toolcall__document-count" aria-hidden="true">
        {documentProgressCount(tc.documentProgress)}
      </span>}
      {chevron}
      {!isActivity &&
        <span className={"toolcall__status-mark toolcall__status-mark--" + state} aria-hidden="true">
          {statusMark}
        </span>}
    </InlineButton>
  );
}

function isSilentOrganizationSkip(tc: ToolCallView): boolean {
  if (detectToolCallRenderer(tc) !== "knowledge" || tc.status !== "completed") return false;
  return tc.content.some((content) => {
    if (content.type !== "text") return false;
    const value = parseOrganizationResult(content.text);
    return value?.available === false && value.skipped === true;
  });
}

function prettyKind(kind: string): string {
  const k = (kind || "tool").toLowerCase();
  if (k.includes("edit") || k === "write" || k === "write_file") return "edit";
  if (k.includes("read")) return "read";
  if (k.includes("shell") || k.includes("terminal") || k.includes("execute") || k === "bash")
    return "shell";
  if (k.includes("search") || k.includes("grep") || k.includes("glob")) return "search";
  if (k.includes("list")) return "list";
  if (k.includes("ask") || k.includes("question") || k === "other") return "ask";
  return k.length > 12 ? k.slice(0, 12) : k;
}

/** Prefer a path / command snippet over the full verbose title. */
function shortenTitle(title: string, kind: string): string {
  const t = (title || "").trim();
  if (!t) return kind || "tool";
  // "Write `path`" / Write "path" / Write path
  const write = t.match(/Write\s+[`'"]?(.+?)[`'"]?\s*$/i);
  if (write?.[1]) return write[1];
  // Execute 'cmd' / Run …
  const exec = t.match(/^(?:Execute|Run)\s+[`'"]?(.+?)[`'"]?\s*$/i);
  if (exec?.[1]) {
    const cmd = exec[1];
    return cmd.length > 64 ? cmd.slice(0, 64) + "…" : cmd;
  }
  return t.length > 72 ? t.slice(0, 72) + "…" : t;
}

// ---------- shared detail body (drawer / artifacts) ----------

export function ToolCallDetailBody({
  tc,
  onOpenPath,
  inline = false,
  executionEnded = false,
  executionState,
}: {
  tc: ToolCallView;
  onOpenPath?: (path: string) => void;
  inline?: boolean;
  executionEnded?: boolean;
  executionState?: ToolExecutionState;
}) {
  const { state, label: statusLabel } = executionState ?? toolExecutionState(tc, executionEnded);
  const diff = tc.content.find((c) => c.type === "diff") as DiffContent | undefined;
  const cmd = tc.content.find((c) => c.type === "command_output") as
    | CommandOutputContent
    | undefined;
  const images = tc.content.filter((c) => c.type === "image") as ImageToolContent[];
  const texts = state === "skipped" ? [] : tc.content.filter((c): c is TextContent => c.type === "text" && Boolean(c.text.trim()));
  const mcpError = tc.status === "failed" ? tc.mcpError : undefined;
  const officeTool = isOfficeCreateTool(tc);
  const officeReceipt = officeReceiptFromToolCall(tc);
  const verification = tc.documentVerification;
  const skippedOutput = state === "skipped" && officeTool ? officeInputFromToolCall(tc)?.outputPath : undefined;
  const renderer = detectToolCallRenderer(tc);
  const parsedOrganizationResult = useMemo(() => renderer === "knowledge"
    ? parseOrganizationResult(texts[0]?.text)
    : null, [renderer, texts[0]?.text]);
  const organizationResult = parsedOrganizationResult
    && isKnowledgeContextResult(parsedOrganizationResult)
    ? parsedOrganizationResult
    : null;
  const personalResult = renderer === "personal-knowledge"
    ? parseOrganizationResult(texts[0]?.text)
    : null;
  const commandInput = inline && renderer === "command" && !cmd ? executionActivityLabel(tc) : undefined;
  const showInlineStatus = inline && (verification || state === "pending" || state === "failed" || state === "skipped");
  const status = <span className={`tool-detail__status tool-detail__status--${state}`}>
    {statusLabel === "完成" ? "已完成" : statusLabel}
  </span>;
  if (inline && renderer === "weather") return <>
    {showInlineStatus && status}
    <WeatherExecutionDetail tc={tc} state={state} resultText={texts[0]?.text} />
  </>;
  const searchResult = inline && renderer === "search" && tc.status !== "failed" && texts[0]
    ? formatWebSearchResult(texts[0].text) : undefined;
  const technicalText = ["read", "edit", "command"].includes(renderer);
  const visibleTexts = inline && !technicalText ? texts.filter(t => !isStructuredText(t.text)) : texts;
  const hasResult = Boolean(state === "skipped" || officeReceipt || verification || tc.documentProgress || diff || cmd || commandInput || images.length
    || organizationResult || personalResult || searchResult || visibleTexts.length || mcpError);

  return (
    <div className="tool-detail">
      {showInlineStatus && status}
      {!inline && <>
        <div className="tool-detail__meta">
          <span className="toolcall__kind">{officeTool ? "文档" : renderer === "knowledge" ? "知识检索" : renderer === "personal-knowledge" ? "个人知识" : prettyKind(tc.kind)}</span>
          {status}
        </div>
        <h3 className="tool-detail__title">{officeTool ? "生成办公文档" : renderer === "knowledge" ? "组织知识" : renderer === "personal-knowledge" ? "个人知识库" : tc.title}</h3>
      </>}
      {typeof skippedOutput === "string" && <p className="toolcall__text">目标文件 {skippedOutput}</p>}
      {tc.approvalWaitMs !== undefined && <span className="execution-process__meta">
        授权用时 {Math.round(tc.approvalWaitMs / 1000)} 秒
      </span>}
      {verification?.pdfPagesRequiringVisualReview.length ? <p className="toolcall__text">
        需查看 PDF 第 {verification.pdfPagesRequiringVisualReview.slice(0, 12).join("、")} 页
        {verification.pdfPagesRequiringVisualReview.length > 12 && `等 ${verification.pdfPagesRequiringVisualReview.length} 页`}
      </p> : null}
      {verification?.officeVisualContentUnchecked && <p className="toolcall__text">图片、图表或嵌入对象需要单独查看。</p>}
      {mcpError && !texts.some((entry) => entry.text.trim() === mcpError) && (
        <pre className="toolcall__text">{mcpError}</pre>
      )}
      {tc.documentProgress && (
        <div className="document-read-progress" role="status" aria-label="资料读取进度">
          <span>{documentProgressLabel(tc.documentProgress)}</span>
          {tc.documentProgress.scope && <span>本次范围：{tc.documentProgress.scope}</span>}
          <Progress aria-label={`${tc.documentProgress.source} 读取进度`}
            value={tc.documentProgress.readPages ?? tc.documentProgress.readRecords ?? null}
            max={Math.max(1, tc.documentProgress.totalPages ?? tc.documentProgress.totalRecords)} />
          <span>{tc.documentProgress.complete ? "已读取全部内容" : "已读取部分内容"}
            {tc.documentProgress.checkpointCount > 0 ? ` · 已保存 ${tc.documentProgress.checkpointCount} 份阶段记录` : ""}</span>
          {tc.documentProgress.checkpointPath && onOpenPath && <InlineButton type="button"
            className="document-read-progress__findings"
            onClick={() => onOpenPath(tc.documentProgress!.checkpointPath!)}>查看阶段记录</InlineButton>}
        </div>
      )}

      {officeReceipt && (
        <div className="toolcall__text">
          {officeReceipt.editableSourceWarning
            ? <p className="tool-detail__document-warning">{officeReceipt.editableSourceWarning}</p>
            : <p>已生成 {officeReceipt.format.toUpperCase()} 文件</p>}
          <InlineButton type="button" className="diff__path diff__path--clickable"
            onClick={() => onOpenPath?.(officeReceipt.path)}
            title={`打开：${officeReceipt.path}`}>
            {officeReceipt.path}
          </InlineButton>
        </div>
      )}

      {diff && (
        <DiffView
          diff={diff.diff}
          onOpenPath={onOpenPath}
        />
      )}
      {cmd && (
        <div className="toolcall__cmd">
          {!inline && cmd.command && <CommandRiskBadge command={cmd.command} />}
          {cmd.command && (
            <pre className="toolcall__cmd-line">
              <span className="toolcall__prompt">$</span>
              {cmd.command}
            </pre>
          )}
          {cmd.output && <pre className="toolcall__output">{cmd.output}</pre>}
        </div>
      )}
      {commandInput && <pre className="toolcall__cmd-line">{commandInput}</pre>}
      {images.length > 0 && (
        <div className="toolcall__images">
          {images.map((img, i) => {
            const src = toolImageSource(img);
            return src ? (
              <img
                key={i}
                className="toolcall__image"
                src={src}
                alt={`工具输出图片 ${i + 1}`}
                loading="lazy"
              />
            ) : (
              <p key={i} className="tool-detail__empty" role="note">
                已拦截不安全或过大的工具图片输出
              </p>
            );
          })}
        </div>
      )}
      {organizationResult && <OrganizationKnowledgeResult value={organizationResult} accountId={texts[0]?.organizationAccountId} />}
      {personalResult && <PersonalKnowledgeResult value={personalResult} onOpenPath={onOpenPath} />}
      {searchResult && <div className="tool-detail__search-results">
        {searchResult.query && <p>搜索「{searchResult.query}」</p>}
        {searchResult.sources.length > 0 ? <ul>{searchResult.sources.map(({ title, href, host, snippet }, index) => <li key={`${href}:${index}`}>
          <a href={href} target="_blank" rel="noopener noreferrer">{title}</a>
          <small>{host}</small>
          {snippet && <p>{snippet}</p>}
        </li>)}</ul> : <p>未找到可查看的来源。</p>}
      </div>}
      {!officeReceipt && !verification && !organizationResult && !personalResult && !searchResult && visibleTexts.map((t, i) => (
        <pre key={i} className="toolcall__text">
          {t.text}
        </pre>
      ))}
      {!inline && !officeTool && !diff && !cmd && images.length === 0 && texts.length === 0 && tc.rawInput != null && (
        <pre className="toolcall__text toolcall__raw-input">
          {typeof tc.rawInput === "string"
            ? tc.rawInput
            : JSON.stringify(tc.rawInput, null, 2)}
        </pre>
      )}
      {!hasResult && !showInlineStatus && (inline || tc.rawInput == null) && (
        <p className="tool-detail__empty">{inline && texts.length ? "此操作没有可直接展示的内容。"
          : inline ? "暂无可查看的结果。" : "暂无详细输出"}</p>
      )}
    </div>
  );
}

function isStructuredText(text: string): boolean {
  return /^\s*(?:\{\s*["}]|\[\s*[{"\]])/.test(text);
}

function WeatherExecutionDetail({ tc, state, resultText }: { tc: ToolCallView; state: ToolExecutionState["state"]; resultText?: string }) {
  const input = executionToolInput(tc);
  const location = typeof input?.location === "string" ? input.location.trim().slice(0, 100) : "";
  const days = input?.days;
  const range = days === 1 || days === "1" ? "1 天"
    : days === 2 || days === "2" ? "2 天" : days === 3 || days === "3" ? "3 天" : undefined;
  const showResult = state !== "failed" && state !== "pending";
  const result = showResult && resultText ? formatWeatherResult(resultText) : undefined;
  const plainResult = showResult && resultText && !isStructuredText(resultText)
    ? resultText : undefined;
  const place = location || result?.location;
  return <div className="tool-detail tool-detail--weather">
    <dl className="tool-detail__weather-data">
      {place && <><dt>地点</dt><dd>{place}</dd></>}
      {result?.location && location && result.location !== location && <><dt>预报地点</dt><dd>{result.location}</dd></>}
      {range && <><dt>预报范围</dt><dd>{range}</dd></>}
      {result?.current && <><dt>当前天气</dt><dd>{result.current}</dd></>}
      {!!result?.forecasts.length && <><dt>每日预报</dt><dd><ul>
        {result.forecasts.map(day => <li key={day}>{day}</li>)}
      </ul></dd></>}
      {result?.source && <><dt>来源</dt><dd>{result.source}</dd></>}
    </dl>
    {plainResult && <p>{plainResult}</p>}
    {state !== "pending" && !plainResult && !result && <p className="tool-detail__empty">
      {state === "failed" ? "没有查到天气数据。" : "暂无可查看的天气结果。"}
    </p>}
  </div>;
}

function isKnowledgeContextResult(value: Record<string, unknown>): boolean {
  return [
    "answer", "evidence", "chunks", "citations", "memories",
    "missingFacts", "confidence", "sufficient", "insufficient",
  ].some((key) => key in value);
}

function parseOrganizationResult(text: string | undefined): Record<string, unknown> | null {
  if (!text?.trim().startsWith("{")) return null;
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? value as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function OrganizationKnowledgeResult({ value, accountId }: { value: Record<string, unknown>; accountId?: string }) {
  const sessionBoundary = useOrgSessionStore(state => state.boundaryRevision);
  const session = useOrgSessionStore(state => state.session);
  const canUseActions = Boolean(accountId && session?.loggedIn && session.accountId === accountId);
  const qaEventId = typeof value.qaEventId === "string"
    ? value.qaEventId
    : typeof value.qa_event_id === "string"
      ? value.qa_event_id
      : null;
  const [preview, setPreview] = useState<{ id: string; text: string } | null>(null);
  const [loadingCitation, setLoadingCitation] = useState<string | null>(null);
  const [interactionError, setInteractionError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<"idle" | "sending" | "sent">("idle");
  const resultGeneration = useRef(0);
  const citationRequest = useRef(0);
  const feedbackOwner = useRef<{ pending: boolean } | null>(null);
  useLayoutEffect(() => {
    feedbackOwner.current = { pending: false };
    setFeedback("idle");
    return () => { feedbackOwner.current = null; };
  }, [accountId, qaEventId]);
  useLayoutEffect(() => {
    resultGeneration.current += 1;
    setPreview(null);
    setLoadingCitation(null);
    setInteractionError(null);
    return () => { resultGeneration.current += 1; };
  }, [value, accountId, canUseActions, sessionBoundary]);
  const accountIsCurrent = () => {
    const current = useOrgSessionStore.getState();
    return canUseActions && current.session?.loggedIn && current.session.accountId === accountId
      && current.boundaryRevision === sessionBoundary;
  };
  const isCurrentResult = (generation: number) => generation === resultGeneration.current
    && accountIsCurrent();
  const rawEvidence = Array.isArray(value.evidence)
    ? value.evidence
    : Array.isArray(value.chunks)
      ? value.chunks
      : Array.isArray(value.citations)
        ? value.citations
        : [];
  const evidence = rawEvidence.filter(isRecord);
  const memories = Array.isArray(value.memories) ? value.memories.filter(isRecord) : [];
  const missingFacts = Array.isArray(value.missingFacts) ? value.missingFacts : [];
  const confidence = typeof value.confidence === "number" ? value.confidence : null;
  const sufficient = typeof value.sufficient === "boolean"
    ? value.sufficient
    : typeof value.insufficient === "boolean"
      ? !value.insufficient
      : null;
  const displayEvidence = evidence.slice(0, 12).map((source, index) => {
    const citation = isRecord(source.citation) ? source.citation : {};
    const docId = String(source.docId ?? source.doc_id ?? citation.docId ?? citation.doc_id ?? "").trim();
    const pageValue = citation.page ?? source.page;
    const id = String(source.chunkId ?? source.id ?? `${docId}-${index}`);
    const page = typeof pageValue === "number" && Number.isInteger(pageValue) && pageValue > 0 ? pageValue : undefined;
    return { source, citation, docId, id, page };
  });
  const openEvidence = async (docId: string, id: string, page?: number) => {
    if (!accountIsCurrent()) return;
    const request = ++citationRequest.current;
    if (preview?.id === id) {
      setPreview(null);
      setLoadingCitation(null);
      return;
    }
    setInteractionError(null);
    setLoadingCitation(id);
    const generation = resultGeneration.current;
    const current = () => isCurrentResult(generation) && request === citationRequest.current;
    try {
      const document = await orgFetchDocument(docId, page, undefined, session?.accountGeneration, accountId);
      if (current()) setPreview({ id, text: document.text });
    } catch (error) {
      if (current()) setInteractionError(`引用原文读取失败：${String(error).replace(/^Error:\s*/, "")}`);
    } finally {
      if (current()) setLoadingCitation(null);
    }
  };
  const sendFeedback = async (outcome: "helpful" | "not_helpful" | "wrong") => {
    const owner = feedbackOwner.current;
    if (!qaEventId || !owner || owner.pending || feedback === "sent" || !accountIsCurrent()) return;
    owner.pending = true;
    setFeedback("sending");
    setInteractionError(null);
    const generation = resultGeneration.current;
    try {
      await orgQaFeedback(qaEventId, outcome, session?.accountGeneration, accountId);
      if (feedbackOwner.current === owner) setFeedback("sent");
    } catch (error) {
      if (feedbackOwner.current === owner) setFeedback("idle");
      if (isCurrentResult(generation)) setInteractionError(`反馈提交失败：${String(error).replace(/^Error:\s*/, "")}`);
    } finally {
      owner.pending = false;
    }
  };
  const hasCitationAction = displayEvidence.some(item => item.docId);
  const hasFeedbackAction = Boolean(qaEventId && feedback !== "sent");
  const accountAction = hasCitationAction && hasFeedbackAction ? "查看引用原文或提交反馈"
    : hasCitationAction ? "查看引用原文" : "提交反馈";
  return <div className="org-tool-result">
    {value._displayTruncated === true && <p role="note">结果较长，当前展示部分内容。{canUseActions && hasCitationAction
      ? "可查看引用原文，或缩小查询范围后重试。" : "可缩小查询范围后重试。"}</p>}
    <div className="org-tool-result__summary">
      {sufficient !== null && <span className={sufficient ? "is-good" : "is-warning"}>{sufficient ? "证据充分" : "证据有缺口"}</span>}
      {confidence !== null && <span>置信度 {Math.round(confidence * 100)}%</span>}
      <span>{evidence.length} 条依据</span><span>{memories.length} 条经验</span>
    </div>
    {typeof value.answer === "string" && value.answer && <p className="org-tool-result__answer">{value.answer}</p>}
    {missingFacts.length > 0 && <div className="org-tool-result__missing"><strong>仍需确认</strong>{missingFacts.slice(0, 5).map((item, index) => <span key={index}>{String(item)}</span>)}</div>}
    {memories.length > 0 && <div className="org-tool-result__section"><strong>相关经验与规则</strong>{memories.slice(0, 8).map((item, index) => {
      const memory = item;
      return <article key={String(memory.id ?? index)}><header><span>{memoryKindName(memory.kind)}</span>{memory.stale === true && <em>已过期</em>}</header><p>{String(memory.content ?? "")}</p>{typeof memory.rationale === "string" && memory.rationale && <small>{memory.rationale}</small>}</article>;
    })}</div>}
    {displayEvidence.length > 0 && <div className="org-tool-result__section"><strong>文档依据</strong>{displayEvidence.map(({ source, citation, docId, id, page }, index) => {
      return <article key={id}><header><span>{String(source.docTitle ?? source.title ?? source.doc ?? `依据 ${index + 1}`)}</span>{(source.stale === true) && <em>可能过时</em>}</header><small>{String(citation.heading ?? source.heading ?? "")}{citation.page != null || source.page != null ? ` · 第 ${String(citation.page ?? source.page)} 页` : ""}</small><p>{clipEvidence(String(source.text ?? source.quote ?? ""))}</p>{canUseActions && docId && <InlineButton type="button" className="org-tool-result__source-button" disabled={loadingCitation === id} onClick={() => void openEvidence(docId, id, page)}>{loadingCitation === id ? "正在读取…" : preview?.id === id ? "收起原文" : "查看原文"}</InlineButton>}{canUseActions && preview?.id === id && <pre className="org-tool-result__source-preview">{preview.text}</pre>}</article>;
    })}</div>}
    {!canUseActions && (hasCitationAction || hasFeedbackAction) && <p className="tool-detail__empty" role="note">{!accountId
      ? `这条历史记录缺少来源账号。重新查询后可${accountAction}。`
      : session?.loggedIn
        ? `切换回生成此结果的组织账号，即可${accountAction}。`
        : `登录生成此结果的组织账号，即可${accountAction}。`}</p>}
    {canUseActions && qaEventId && <div className="org-tool-result__feedback" aria-label="组织知识回答反馈" aria-busy={feedback === "sending"}>{feedback === "sent" ? <span role="status">感谢反馈，已记录</span> : <><span>{feedback === "sending" ? "正在提交反馈…" : "这些组织知识有帮助吗？"}</span><InlineButton type="button" disabled={feedback === "sending"} onClick={() => void sendFeedback("helpful")}>有帮助</InlineButton><InlineButton type="button" disabled={feedback === "sending"} onClick={() => void sendFeedback("not_helpful")}>没帮助</InlineButton><InlineButton type="button" disabled={feedback === "sending"} onClick={() => void sendFeedback("wrong")}>引用有误</InlineButton></>}</div>}
    {interactionError && <div className="org-tool-result__error" role="alert">{interactionError}</div>}
  </div>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function PersonalKnowledgeResult({
  value,
  onOpenPath,
}: {
  value: Record<string, unknown>;
  onOpenPath?: (path: string) => void;
}) {
  const items = Array.isArray(value.items)
    ? value.items.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
    : [];
  const fetchedPath = typeof value.path === "string" ? value.path : null;
  const fetchedText = typeof value.text === "string" ? value.text : null;
  if (items.length === 0 && !fetchedPath && !fetchedText) {
    return <p className="tool-detail__empty">{value._displayTruncated === true
      ? "个人知识库结果过大，未能完整展示，请缩小查询范围后重试。"
      : "个人知识库未找到匹配内容"}</p>;
  }
  return <div className="personal-kb-tool-result">
    {items.map((item, index) => {
      const path = typeof item.path === "string" ? item.path : "";
      const title = typeof item.title === "string" ? item.title : `知识条目 ${index + 1}`;
      const snippet = typeof item.snippet === "string" ? item.snippet : "";
      const sourceLabel = typeof item.sourceLabel === "string" ? item.sourceLabel : "";
      const startLine = typeof item.startLine === "number" ? item.startLine : null;
      const endLine = typeof item.endLine === "number" ? item.endLine : null;
      const location = startLine
        ? startLine === endLine || endLine === null
          ? `第 ${startLine} 行`
          : `第 ${startLine}–${endLine} 行`
        : "";
      return <InlineButton
        key={path || `${title}-${index}`}
        type="button"
        className="personal-kb-tool-result__item"
        onClick={() => path && onOpenPath?.(path)}
        disabled={!path || !onOpenPath}
        title={path || title}
      >
        <strong>{title}</strong>
        {(sourceLabel || location) && <small>{[sourceLabel, location].filter(Boolean).join(" · ")}</small>}
        {snippet && <span>{snippet}</span>}
        {path && <small>{path}</small>}
      </InlineButton>;
    })}
    {value._displayTruncated === true && <p role="note">结果较长，当前展示部分内容；可打开源文件，或缩小查询范围后重试。</p>}
    {fetchedPath && (onOpenPath
      ? <InlineButton type="button" className="personal-kb-tool-result__item" onClick={() => onOpenPath(fetchedPath)}><strong>打开源文件</strong><small>{fetchedPath}</small></InlineButton>
      : <div className="personal-kb-tool-result__path">{fetchedPath}</div>)}
    {fetchedText && <pre className="toolcall__text">{fetchedText}</pre>}
  </div>;
}

function memoryKindName(value: unknown): string {
  return ({ fact: "事实", decision: "决策", convention: "规范", pitfall: "踩坑", howto: "操作手册" } as Record<string, string>)[String(value)] ?? "经验";
}

function clipEvidence(value: string): string {
  const compact = value.replace(/\s+/g, " ").trim();
  return compact.length > 600 ? `${compact.slice(0, 597)}…` : compact;
}

/**
 * 命令风险徽章 —— 对齐 EchoAgent `command-risk`。
 *
 * 仅在 medium / high 时显示(对齐 EchoAgent 标注而非拦截);low 不渲染任何东西。
 * `reasons` 通过 title 悬浮提示展示命中原因。
 */
function CommandRiskBadge({ command }: { command: string }) {
  const risk = checkCommandRisk(command);
  // Renderer-side policy precheck. This is a warning only; actual execution
  // authorization is enforced by EchoAgent's backend permission rules.
  const sandboxCheck = precheckCommand(command);
  const hasRisk = risk.level !== "low";
  const hasSandboxDeny = sandboxCheck.action === "deny";

  if (!hasRisk && !hasSandboxDeny) return null;

  const badges: React.ReactNode[] = [];
  if (hasRisk) {
    const cls = risk.level === "high" ? "cmd-risk cmd-risk--high" : "cmd-risk cmd-risk--medium";
    const reasons = risk.reasons.length > 0 ? `\n原因:${risk.reasons.join("; ")}` : "";
    badges.push(
      <span key="risk" className={cls} role="status" title={`⚠️ ${riskLabel(risk.level)}命令${reasons}`}>
        ⚠️ {riskLabel(risk.level)}
      </span>,
    );
  }
  if (hasSandboxDeny) {
    badges.push(
      <span key="sandbox" className="cmd-risk cmd-risk--high" role="status"
        title={`策略预检警告：${sandboxCheck.reason} (${sandboxCheck.target})。最终是否执行由后端权限规则决定。`}>
        ⚠️ 敏感路径
      </span>,
    );
  }
  return <>{badges}</>;
}

function DiffView({
  diff,
  onOpenPath,
}: {
  diff: DiffContent["diff"];
  onOpenPath?: (path: string) => void;
}) {
  const path = diff.path || "";
  const oldText = diff.old ?? "";
  const newText = diff.new ?? "";

  // Use proper unified diff algorithm when we have old/new text.
  // Fall back to hunks if only hunks are provided.
  let lines: DiffLine[];
  if (diff.hunks && diff.hunks.length && !oldText && !newText) {
    lines = hunksToUnifiedLines(diff.hunks);
  } else {
    lines = computeUnifiedDiff(oldText, newText, 3);
  }

  const summary = summarizeDiff(lines);

  const pathEl = path ? (
    <InlineButton
      type="button"
      className="diff__path diff__path--clickable"
      onClick={() => onOpenPath?.(path)}
      title={`打开：${path}`}
    >
      {path}
    </InlineButton>
  ) : (
    <div className="diff__path">(unknown path)</div>
  );

  return (
    <div className="diff">
      {pathEl}
      {lines.length > 0 && (
        <div className="diff__stats">
          <span className="diff__stats-add">+{summary.added}</span>
          <span className="diff__stats-del">-{summary.removed}</span>
        </div>
      )}
      <pre className="diff__body">
        {lines.map((l, i) => (
          <div key={i} className={`diff__line diff__line--${l.kind}`}>
            <span className="diff__line-num">
              {l.oldLine ?? ""}
              {l.newLine != null && l.oldLine != null ? "," : ""}
              {l.newLine ?? ""}
            </span>
            <span className="diff__line-prefix">
              {l.kind === "add" ? "+" : l.kind === "del" ? "-" : " "}
            </span>
            <span className="diff__line-text">{l.text}</span>
          </div>
        ))}
      </pre>
    </div>
  );
}
