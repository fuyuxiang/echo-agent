import { Input } from "@/components/ui/input";
import { InlineButton } from "@/components/Button";
import { Kbd } from "@/components/ui/kbd";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { Search, X } from "lucide-react";
import { useSessionsStore } from "@/stores/sessions-store";
import { useProjectSessionVisibility } from "@/lib/project-session-visibility";
import { agentFindSessionSummary, sessionSearchPage } from "@/lib/agent-client";
import type { SearchHit, SessionSummary } from "@/lib/types";
import { useModalFocus } from "@/lib/use-modal-focus";
import { TrayActionCancelled } from "@/lib/desktop-tray-connection";
import { isManagedTaskWorkspace, shortWorkspacePath } from "@/lib/display-path";
import { highlightSegments } from "@/lib/extract-text";

const FULL_TEXT_PAGE_SIZE = 30;
const MAX_AUTO_SEARCH_PAGES = 5;

function SearchWorkspace({ cwd, homeCwd }: { cwd?: string; homeCwd?: string }) {
  const managed = isManagedTaskWorkspace(cwd, homeCwd);
  const label = cwd ? (managed ? "自动工作区" : shortWorkspacePath(cwd)) : "默认工作区";
  return (
    <>
      <span className="conversation-search-modal__item-cwd" title={managed ? undefined : cwd} aria-hidden={cwd ? true : undefined}>{label}</span>
      {cwd && <span className="sr-only">{cwd}</span>}
    </>
  );
}

function SearchSnippet({ hit, query }: { hit: SearchHit; query: string }) {
  const segments = hit.snippetSegments
    ?? highlightSegments(hit.snippet ?? "", query.trim()).map(({ text, hit }) => [text, hit] as const);
  return <span className="conversation-search-modal__item-snippet">
    {segments.map(([text, matched], index) => matched ? <mark key={index}>{text}</mark> : text)}
  </span>;
}

/**
 * Session search overlay — now powered by EchoAgent's FTS5 full-text index.
 *
 * Two modes:
 *  - Empty / short query: filter the historical session catalog by
 *    title (instant, local).
 *  - Query ≥ 2 chars: fire `echo.agent/session/search` against EchoAgent's full-text
 *    index (cross-workspace, matches message content + titles). Results show
 *    a snippet of the matched content.
 *
 * Selecting an uncached FTS hit hydrates its workspace summary first, so the
 * parent always receives an authoritative cwd/title/model tuple.
 */
export function SearchOverlay({
  open,
  onClose,
  onSelect,
}: {
  open: boolean;
  onClose: () => void;
  onSelect: (sessionId: string, cwd: string | undefined, signal: AbortSignal, onRestoring: () => void) => void | Promise<void>;
}) {
  // The local catalog already spans every historical working directory.
  const independent = useSessionsStore((s) => s.independent);
  const deletedSessionIds = useSessionsStore((s) => s.deletedSessionIds);
  const homeCwd = useSessionsStore((s) => s.homeCwd);
  // Archive means leaving active work surfaces. Archived content is searched
  // and managed exclusively in Settings > Archived until it is restored.
  const { blocked } = useProjectSessionVisibility(independent);
  const sessions = independent.filter((session) => !session.archived && !session.hidden && !blocked.has(session.sessionId));
  const [query, setQuery] = useState("");
  const hasQuery = query.trim().length > 0;
  const [remoteHits, setRemoteHits] = useState<SearchHit[]>([]);
  const [nextRemoteOffset, setNextRemoteOffset] = useState<number | null>(null);
  const [indexBootstrapping, setIndexBootstrapping] = useState(false);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<{ message: string; offset: number } | null>(null);
  const [openingPhase, setOpeningPhase] = useState<"checking" | "restoring" | null>(null);
  const [localLimit, setLocalLimit] = useState(30);
  const [failedOpen, setFailedOpen] = useState<{
    message: string;
    sessionId: string;
    cwd?: string;
  } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchGenerationRef = useRef(0);
  const openingRef = useRef<AbortController | null>(null);
  const focusedResultRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (open) {
      setQuery("");
      setRemoteHits([]);
      setNextRemoteOffset(null);
      setIndexBootstrapping(false);
      setSearchError(null);
      setSearching(false);
      setOpeningPhase(null);
      setFailedOpen(null);
      focusedResultRef.current = null;
      return () => {
        searchGenerationRef.current += 1;
        openingRef.current?.abort();
        openingRef.current = null;
      };
    }
  }, [open]);

  const dismiss = () => {
    openingRef.current?.abort();
    onClose();
  };
  const modalRef = useModalFocus<HTMLDivElement>(open, dismiss);
  useLayoutEffect(() => {
    // FTS replaces duplicate title-only rows with snippets. Keep the same
    // task focused when that async merge removes its original DOM button.
    if (!open || openingPhase !== null || !focusedResultRef.current) return;
    if (document.activeElement !== document.body && document.activeElement?.isConnected) return;
    const replacement = Array.from(modalRef.current?.querySelectorAll<HTMLButtonElement>(".conversation-search-modal__item:not(:disabled)") ?? [])
      .find(button => button.dataset.resultKey === focusedResultRef.current);
    if (replacement) {
      replacement.focus({ preventScroll: true });
      replacement.scrollIntoView?.({ block: "nearest" });
    } else inputRef.current?.focus({ preventScroll: true });
  });

  // Debounced remote search. Only kicks in for queries ≥ 2 chars.
  const runRemoteSearch = useCallback(async (q: string, offset = 0) => {
    const generation = ++searchGenerationRef.current;
    if (q.trim().length < 2) {
      setRemoteHits([]);
      setNextRemoteOffset(null);
      setIndexBootstrapping(false);
      setSearchError(null);
      setSearching(false);
      return;
    }
    setSearching(true);
    setSearchError(null);
    try {
      const hits = new Map<string, SearchHit>();
      let nextOffset: number | null = offset;
      let bootstrapping = false;
      for (let pageIndex = 0; pageIndex < MAX_AUTO_SEARCH_PAGES && nextOffset !== null; pageIndex++) {
        const requestedOffset: number = nextOffset;
        const page = await sessionSearchPage(q.trim(), requestedOffset, FULL_TEXT_PAGE_SIZE);
        if (searchGenerationRef.current !== generation) return;
        for (const hit of page.results) hits.set(hit.sessionId, hit);
        nextOffset = page.nextOffset !== null && page.nextOffset > requestedOffset ? page.nextOffset : null;
        bootstrapping = page.bootstrapping;
        const { independent, deletedSessionIds } = useSessionsStore.getState();
        const unavailable = new Set([
          ...deletedSessionIds,
          ...independent.filter(session => session.archived || session.hidden).map(session => session.sessionId),
        ]);
        if (bootstrapping || page.results.some(hit => !unavailable.has(hit.sessionId))) break;
      }
      setRemoteHits((previous) => {
        if (offset === 0) return [...hits.values()];
        const seen = new Set(previous.map(hit => hit.sessionId));
        return [...previous, ...[...hits.values()].filter(hit => !seen.has(hit.sessionId))];
      });
      setNextRemoteOffset(nextOffset);
      setIndexBootstrapping(bootstrapping);
    } catch (error) {
      if (searchGenerationRef.current === generation) {
        setSearchError({ message: String(error).replace(/^Error:\s*/, ""), offset });
      }
    } finally {
      if (searchGenerationRef.current === generation) setSearching(false);
    }
  }, []);

  useEffect(() => {
    // Invalidate immediately when the query changes, including the debounce
    // interval. A response for the previous text must never become clickable.
    searchGenerationRef.current += 1;
    if (!open) return;
    if (debounceRef.current) clearTimeout(debounceRef.current);
    setRemoteHits([]);
    setNextRemoteOffset(null);
    setIndexBootstrapping(false);
    setSearchError(null);
    setFailedOpen(null);
    setLocalLimit(30);
    if (query.trim().length < 2) {
      setSearching(false);
      return;
    }
    setSearching(true);
    debounceRef.current = setTimeout(() => runRemoteSearch(query), 250);
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
      searchGenerationRef.current += 1;
    };
  }, [query, open, runRemoteSearch]);

  // Local title matches (always computed, instant).
  const localMatches: SessionSummary[] = (() => {
    const q = query.trim().toLowerCase();
    return sessions.filter((s) => !q || s.title.toLowerCase().includes(q))
      .sort((a, b) => (Date.parse(b.updatedAt ?? "") || 0) - (Date.parse(a.updatedAt ?? "") || 0));
  })();

  // Prefer the FTS result for duplicate ids because it carries the matching
  // message snippet; keep title-only local rows for ids FTS did not return.
  const unavailableIds = new Set([...blocked, ...deletedSessionIds, ...independent
    .filter((session) => session.archived || session.hidden)
    .map((session) => session.sessionId)]);
  const visibleRemoteHits = remoteHits.filter((hit) => !unavailableIds.has(hit.sessionId));
  const remoteIds = new Set(visibleRemoteHits.map((hit) => hit.sessionId));
  const localOnly = localMatches.filter((session) => !remoteIds.has(session.sessionId));

  const openSession = async (sessionId: string, cwd?: string) => {
    if (openingRef.current) return;
    const opening = new AbortController();
    openingRef.current = opening;
    setOpeningPhase("checking");
    setFailedOpen(null);
    try {
      let summary = sessions.find((item) => item.sessionId === sessionId);
      if (!summary) {
        const persisted = await agentFindSessionSummary(sessionId);
        if (opening.signal.aborted) return;
        if (persisted) {
          useSessionsStore.getState().mergeSessions([persisted]);
          summary = useSessionsStore.getState().independent.find((item) => item.sessionId === sessionId);
        }
      }
      if (!summary) {
        throw new Error("会话不存在、已归档，或当前无权访问");
      }
      if (summary.archived) {
        throw new Error("该会话已归档，请前往「设置 → 数据管理 → 已归档会话」恢复");
      }
      if (summary.hidden) {
        throw new Error("该记录属于子代理，请从所属主任务的子代理面板打开");
      }
      await onSelect(summary.sessionId, summary.cwd, opening.signal, () => {
        if (openingRef.current === opening && !opening.signal.aborted) setOpeningPhase("restoring");
      });
      if (!opening.signal.aborted) onClose();
    } catch (error) {
      if (!opening.signal.aborted && !(error instanceof TrayActionCancelled)) {
        setFailedOpen({ message: String(error).replace(/^Error:\s*/, ""), sessionId, cwd });
      }
    } finally {
      if (openingRef.current === opening) {
        openingRef.current = null;
        setOpeningPhase(null);
      }
    }
  };

  // Keep native buttons and Tab navigation. Arrow keys make the task switcher
  // usable directly from its input without requiring dozens of Tab presses.
  const navigateResults = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    const fromInput = event.target === inputRef.current;
    const fromResult = event.target instanceof Element && event.target.matches(".conversation-search-modal__item");
    if (!fromInput && !fromResult) return;
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(".conversation-search-modal__item:not(:disabled)"));
    if (!buttons.length) return;
    if (event.key === "Enter" && fromInput) { event.preventDefault(); buttons[0].click(); }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const index = buttons.indexOf(event.target as HTMLButtonElement);
    const next = fromInput ? (event.key === "ArrowDown" ? 0 : buttons.length - 1)
      : index + (event.key === "ArrowDown" ? 1 : -1);
    if (next < 0 || next >= buttons.length) inputRef.current?.focus();
    else { buttons[next].focus(); buttons[next].scrollIntoView?.({ block: "nearest" }); }
  };

  if (!open) return null;
  const closeLabel = openingPhase === "restoring" ? "关闭搜索并进入会话"
    : openingPhase === "checking" ? "取消打开" : "关闭";

  return (
    <div
      ref={modalRef}
      className="conversation-search-modal__overlay"
      role="dialog"
      aria-modal="true"
      aria-label="搜索会话"
      tabIndex={-1}
      onKeyDown={navigateResults}
      onFocusCapture={event => {
        const target = event.target;
        focusedResultRef.current = target instanceof HTMLButtonElement && target.classList.contains("conversation-search-modal__item")
          ? target.dataset.resultKey ?? null : null;
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) dismiss();
      }}
    >
      <div className="conversation-search-modal">
        <div className="conversation-search-modal__input-wrapper">
          <Search size={18} strokeWidth={1.75} className="conversation-search-modal__icon" aria-hidden="true" />
          <Input embedded
            ref={inputRef}
            data-modal-initial-focus
            className="conversation-search-modal__input"
            placeholder="搜索任务标题、对话内容…"
            aria-label="搜索会话标题或内容"
            value={query}
            readOnly={openingPhase !== null}
            onChange={(e) => {
              searchGenerationRef.current += 1;
              setRemoteHits([]);
              setNextRemoteOffset(null);
              setIndexBootstrapping(false);
              setSearchError(null);
              setFailedOpen(null);
              setSearching(e.target.value.trim().length >= 2);
              setQuery(e.target.value);
            }}
          />
          {searching && (
            <span className="conversation-search-modal__spinner" role="status" aria-live="polite">搜索中…</span>
          )}
          <InlineButton
            className="conversation-search-modal__close"
            onClick={dismiss}
            aria-label={closeLabel}
            title={closeLabel}
            type="button"
          >
            <X size={16} strokeWidth={1.75} />
          </InlineButton>
        </div>

        <div className="conversation-search-modal__body">
          {openingPhase && <div className="conversation-search-modal__count" role="status">
            {openingPhase === "restoring" ? "会话已打开，正在恢复历史。可关闭搜索，先写草稿。" : "正在打开…"}
          </div>}
          {failedOpen && (
            <div className="conversation-search-modal__error" role="alert">
              <div className="conversation-search-modal__error-title">打开失败：{failedOpen.message}</div>
              <InlineButton type="button" className="conversation-search-modal__retry" disabled={openingPhase !== null} onClick={() => void openSession(failedOpen.sessionId, failedOpen.cwd)}>重试打开</InlineButton>
            </div>
          )}
          {searchError && (
            <div className="conversation-search-modal__error" role="alert">
              <div className="conversation-search-modal__error-title">全文搜索暂时不可用</div>
              <div className="conversation-search-modal__description">你仍可查看标题匹配的任务，稍后重试全文搜索。</div>
              <div className="conversation-search-modal__description">{searchError.message}</div>
              {query.trim().length >= 2 && (
                <InlineButton type="button" className="conversation-search-modal__retry" disabled={searching} onClick={() => void runRemoteSearch(query, searchError.offset)}>重试搜索</InlineButton>
              )}
            </div>
          )}
          {localOnly.length > 0 && (
            <section className="conversation-search-modal__section">
              <h2 className="conversation-search-modal__count">
                {hasQuery ? "任务标题匹配" : "最近任务"}
              </h2>
              <ul className="conversation-search-modal__list">
                {localOnly.slice(0, localLimit).map((s) => (
                  <li key={s.sessionId}>
                    <InlineButton
                      type="button"
                      className="conversation-search-modal__item"
                      data-result-key={`session:${s.sessionId}`}
                      onClick={() => void openSession(s.sessionId, s.cwd)}
                      disabled={openingPhase !== null}
                      title={s.title}
                    >
                      <span className="conversation-search-modal__item-heading">
                        <span className="conversation-search-modal__item-title">{s.title || "未命名任务"}</span>{" "}
                        <SearchWorkspace cwd={s.cwd} homeCwd={homeCwd} />
                      </span>
                    </InlineButton>
                  </li>
                ))}
              </ul>
              {localOnly.length > localLimit && <InlineButton type="button" className="conversation-search-modal__more" disabled={openingPhase !== null}
                onClick={() => setLocalLimit(value => value + 30)}>显示更多本地会话（还有 {localOnly.length - localLimit} 项）</InlineButton>}
            </section>
          )}

          {(visibleRemoteHits.length > 0 || indexBootstrapping || (nextRemoteOffset !== null && !searchError)) && (
            <section className="conversation-search-modal__section">
              {visibleRemoteHits.length > 0 && <>
                <h2 className="conversation-search-modal__count">
                  全文检索结果
                </h2>
                <ul className="conversation-search-modal__list">
                  {visibleRemoteHits.map((h) => (
                    <li key={h.sessionId}>
                      <InlineButton
                        type="button"
                        className="conversation-search-modal__item conversation-search-modal__item--remote"
                        data-result-key={`session:${h.sessionId}`}
                        onClick={() => void openSession(h.sessionId, h.cwd)}
                        disabled={openingPhase !== null}
                        title={h.title || undefined}
                      >
                        <span className="conversation-search-modal__item-body">
                          <span className="conversation-search-modal__item-heading">
                            <span className="conversation-search-modal__item-title">
                              {h.title || h.sessionId.slice(0, 8)}
                            </span>{" "}
                            {h.cwd && <SearchWorkspace cwd={h.cwd} homeCwd={homeCwd} />}
                          </span>
                          {(h.snippetSegments?.length || h.snippet) && <SearchSnippet hit={h} query={query} />}
                        </span>
                      </InlineButton>
                    </li>
                  ))}
                </ul>
              </>}
              {indexBootstrapping && (
                <div className="conversation-search-modal__count" role="status">
                  正在建立历史索引，全文结果可能尚未完整。
                  <InlineButton type="button" className="conversation-search-modal__more" disabled={searching || openingPhase !== null}
                    onClick={() => void runRemoteSearch(query)}>刷新全文结果</InlineButton>
                </div>
              )}
              {!indexBootstrapping && nextRemoteOffset !== null && !searchError && (
                <InlineButton type="button" className="conversation-search-modal__more" disabled={searching || openingPhase !== null}
                  onClick={() => void runRemoteSearch(query, nextRemoteOffset)}>继续检索历史正文</InlineButton>
              )}
            </section>
          )}

          {searching && (
            <div className="conversation-search-modal__search-status">
              <span>正在检索对话内容…</span>
              {localOnly.length > 0 && <span className="conversation-search-modal__description">标题匹配结果已可直接打开。</span>}
            </div>
          )}

          {!searching &&
            !searchError &&
            !failedOpen &&
            !indexBootstrapping &&
            nextRemoteOffset === null &&
            localOnly.length === 0 &&
            visibleRemoteHits.length === 0 &&
            hasQuery && (
              <div className="conversation-search-modal__empty">
                <span>没有匹配的会话</span>
                <span className="conversation-search-modal__description">试试其他关键词，或缩短搜索内容。</span>
              </div>
            )}
          {!searching &&
            !searchError &&
            !failedOpen &&
            localOnly.length === 0 &&
            remoteHits.length === 0 &&
            !hasQuery && (
              <div className="conversation-search-modal__empty">
                暂无最近任务
              </div>
            )}
        </div>
        <div className="conversation-search-modal__footer">
          <span className="conversation-search-modal__shortcut"><Kbd>↑ ↓</Kbd>选择</span>
          <span className="conversation-search-modal__shortcut"><Kbd>Enter</Kbd>打开</span>
          <span className="conversation-search-modal__shortcut"><Kbd>Esc</Kbd>关闭</span>
        </div>
      </div>
    </div>
  );
}
