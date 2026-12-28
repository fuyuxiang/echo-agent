import { forwardRef, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { FileText, Users } from "lucide-react";

import { atTokenAtCursor } from "@/lib/at-commands";
import { useAnchoredFloating } from "@/lib/use-anchored-floating";
import { InlineButton, Button } from "./Button";

interface AtMentionResultsProps {
  anchorRef: RefObject<HTMLElement>;
  /** Workspace-relative file paths from the file index. */
  filePaths: string[];
  loading?: boolean;
  fileNotice?: string;
  members?: { id: string; name: string; role?: string }[];
  onPick: (mention: string, replacement: string, memberId?: string) => void;
}

interface AtMentionMenuProps extends AtMentionResultsProps {
  text: string;
  cursor: number;
}

type MentionKeyEvent = Pick<KeyboardEvent, "key" | "preventDefault">
  & Partial<Pick<KeyboardEvent, "altKey" | "ctrlKey" | "metaKey" | "shiftKey" | "repeat">>;

export interface AtMentionHandle {
  handleKeyDown: (event: MentionKeyEvent) => boolean;
}

interface Match {
  key: string;
  kind: "file" | "member";
  memberId?: string;
  label: string;
  hint?: string;
  mention: string;
  replacement: string;
}

const PAGE_SIZE = 8;

function isSubsequence(query: string, text: string): boolean {
  let offset = 0;
  for (const char of query) {
    const index = text.indexOf(char, offset);
    if (index === -1) return false;
    offset = index + char.length;
  }
  return true;
}

function fileMatchRank(path: string, name: string, query: string): number {
  if (!query || name === query || path === query) return 0;
  if (name.startsWith(query)) return 1;
  if (name.includes(query)) return 2;
  if (isSubsequence(query, name)) return 3;
  if (path.includes(query)) return 4;
  if (isSubsequence(query, path)) return 5;
  return -1;
}

function matchingFiles(filePaths: string[], query: string): Match[] {
  const matches: Array<{ match: Match; rank: number }> = [];
  for (const path of filePaths) {
    const separator = path.lastIndexOf("/");
    const name = path.slice(separator + 1);
    const rank = fileMatchRank(path.toLowerCase(), name.toLowerCase(), query);
    if (rank < 0) continue;
    matches.push({
      rank,
      match: {
        key: `file:${path}`,
        kind: "file",
        label: name,
        hint: separator >= 0 ? path.slice(0, separator) : undefined,
        mention: `@${path}`,
        replacement: path,
      },
    });
  }
  return matches.sort((a, b) => a.rank - b.rank).map(({ match }) => match);
}

function retainShownOrder(shown: Match[], incoming: Match[]): Match[] {
  const remaining = new Map(incoming.map((match) => [match.key, match]));
  const retained: Match[] = [];
  for (const { key } of shown) {
    const match = remaining.get(key);
    if (!match) continue;
    retained.push(match);
    remaining.delete(key);
  }
  return [...retained, ...remaining.values()];
}

const AtMentionResults = forwardRef<AtMentionHandle, AtMentionResultsProps & { query: string }>(
  function AtMentionResults({ anchorRef, filePaths, loading = false, fileNotice, members, onPick, query }, ref) {
    const ranked = useMemo(() => {
      const people = (members ?? [])
        .filter(({ name }) => !query || name.toLowerCase().includes(query))
        .map(({ id, name, role }): Match => ({
          kind: "member", key: `member:${id}`, memberId: id,
          label: name, hint: role, mention: `@${name}`, replacement: id,
        }));
      return [...people, ...matchingFiles(filePaths, query)];
    }, [filePaths, members, query]);
    const [results, setResults] = useState(() => ({
      source: ranked, ordered: ranked, limit: PAGE_SIZE, activeKey: ranked[0]?.key,
    }));
    const [dismissed, setDismissed] = useState(false);
    const popup = useRef<HTMLDivElement>(null);
    const list = useRef<HTMLUListElement>(null);
    const scrollToActive = useRef(false);
    const { style } = useAnchoredFloating(anchorRef, popup, !dismissed, {
      width: "anchor", maxHeight: 248, offset: 4,
    });

    if (results.source !== ranked) {
      // Keep rows already offered for this query in place when more files arrive.
      const ordered = retainShownOrder(results.ordered.slice(0, results.limit), ranked);
      setResults({ ...results, source: ranked, ordered, activeKey: results.activeKey ?? ordered[0]?.key });
    }

    const shown = results.ordered.slice(0, results.limit);
    const remaining = results.ordered.length - shown.length;
    const activeIndex = shown.findIndex((match) => match.key === results.activeKey);
    const pick = (match: Match) => {
      if (match.memberId) onPick(match.mention, match.replacement, match.memberId);
      else onPick(match.mention, match.replacement);
    };

    useLayoutEffect(() => {
      if (!scrollToActive.current) return;
      scrollToActive.current = false;
      const viewport = list.current;
      const row = viewport?.querySelector('[aria-selected="true"]');
      if (!viewport || !row) return;
      const bounds = viewport.getBoundingClientRect();
      const option = row.getBoundingClientRect();
      if (option.top < bounds.top) viewport.scrollTop += option.top - bounds.top;
      else if (option.bottom > bounds.bottom) viewport.scrollTop += option.bottom - bounds.bottom;
    });

    useImperativeHandle(ref, () => ({
      handleKeyDown(event) {
        if (dismissed) return false;
        if (event.key === "Escape") {
          event.preventDefault();
          setDismissed(true);
          return true;
        }
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false;

        const active = shown[activeIndex];
        if (event.key === "Enter" || (event.key === "Tab" && active)) {
          event.preventDefault();
          if (active && !event.repeat) pick(active);
          return true;
        }
        if (shown.length === 0) return false;

        let limit = results.limit;
        let nextIndex: number;
        switch (event.key) {
          case "ArrowDown":
            if (activeIndex === shown.length - 1 && remaining > 0) limit += PAGE_SIZE;
            nextIndex = (activeIndex + 1) % Math.min(limit, results.ordered.length);
            break;
          case "ArrowUp":
            nextIndex = activeIndex > 0 ? activeIndex - 1 : shown.length - 1;
            break;
          case "Home":
            nextIndex = 0;
            break;
          case "End":
            nextIndex = shown.length - 1;
            break;
          default:
            return false;
        }
        event.preventDefault();
        scrollToActive.current = true;
        setResults({ ...results, limit, activeKey: results.ordered[nextIndex].key });
        return true;
      },
    }));

    if (dismissed) return null;

    const hasMembers = Boolean(members?.length);
    const title = hasMembers ? "成员 · 文件" : "引用工作区文件";
    const empty = query
      ? hasMembers ? "没有匹配的成员或文件" : "没有匹配的文件"
      : hasMembers ? "没有可提及的成员或可引用的文件" : "没有可引用的工作区文件";
    return createPortal(
      <div className="at-menu" data-testid="at-menu" ref={popup} style={{ ...style, overflowY: "hidden" }}>
        <div className="at-menu__header">
          {title}
          {!query && <span>{hasMembers ? "输入成员名、文件名或路径搜索" : "输入文件名或路径搜索"}</span>}
        </div>
        {shown.length > 0 && (
          <ul
            className="at-menu__list"
            ref={list}
            role="listbox"
            aria-label={hasMembers ? "选择成员或引用资料" : title}
          >
            {shown.map((match) => {
              const active = match.key === results.activeKey;
              return (
                <li key={match.key} role="presentation">
                  <InlineButton
                    type="button"
                    className={`at-menu__item${active ? " at-menu__item--active" : ""}`}
                    role="option"
                    aria-selected={active}
                    tabIndex={-1}
                    data-testid="at-menu-item"
                    data-kind={match.kind}
                    title={match.kind === "file" ? match.replacement : undefined}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => pick(match)}
                    onMouseMove={() => {
                      if (!active) setResults((current) => ({ ...current, activeKey: match.key }));
                    }}
                  >
                    {match.kind === "member" ? <Users size={14} aria-hidden /> : <FileText size={14} aria-hidden />}
                    <span className="at-menu__label">{match.label}</span>
                    {match.hint && <span className="at-menu__hint">{match.hint}</span>}
                    <span className="at-menu__kind" aria-hidden="true">{match.kind === "member" ? "成员" : "文件"}</span>
                  </InlineButton>
                </li>
              );
            })}
          </ul>
        )}
        {(loading || fileNotice || shown.length === 0) && <div className="at-menu__status" role="status">
          {loading ? "正在扫描工作区文件…" : fileNotice || empty}
        </div>}
        {remaining > 0 && <div className="at-menu__footer">
          <Button
            size="compact"
            variant="ghost"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => setResults((current) => ({ ...current, limit: current.limit + PAGE_SIZE }))}
          >
            显示更多（{remaining}）
          </Button>
        </div>}
      </div>,
      document.body,
    );
  },
);

export const AtMentionMenu = forwardRef<AtMentionHandle, AtMentionMenuProps>(function AtMentionMenu(
  { text, cursor, ...props },
  ref,
) {
  const token = atTokenAtCursor(text, cursor);
  if (!token) return null;
  return <AtMentionResults key={`${token.start}:${token.value}`} ref={ref} query={token.query} {...props} />;
});
