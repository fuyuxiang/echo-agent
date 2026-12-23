import { useCallback, useMemo, useState } from "react";
import type { TimelineNode } from "./timeline-utils";

const PAGE_SIZE = 120;
const PAGE_OVERLAP = 12;

function nodeKey(node: TimelineNode | undefined) {
  return node?.kind === "message" ? node.message.id : node?.key;
}

/** Retain the whole timeline for navigation, mounting one overlapping page. */
export function useConversationPage(nodes: readonly TimelineNode[], sessionId: string | null) {
  const [anchors, setAnchors] = useState<Map<string, string>>(() => new Map());
  const positions = useMemo(() => new Map(nodes.map((node, index) => [nodeKey(node), index])), [nodes]);
  const anchor = sessionId ? anchors.get(sessionId) : undefined;
  const end = Math.min(nodes.length, (positions.get(anchor) ?? nodes.length - 1) + 1);
  const start = Math.max(0, end - PAGE_SIZE);
  const visible = useMemo(() => nodes.slice(start, end), [nodes, start, end]);
  const showThrough = useCallback((endExclusive: number) => {
    if (!sessionId) return;
    const key = endExclusive < nodes.length ? nodeKey(nodes[endExclusive - 1]) : undefined;
    setAnchors(previous => {
      if (previous.get(sessionId) === key) return previous;
      const next = new Map(previous);
      next.delete(sessionId);
      if (key) next.set(sessionId, key);
      if (next.size > 50) next.delete(next.keys().next().value!);
      return next;
    });
  }, [nodes, sessionId]);
  const reveal = useCallback((id: string) => {
    const position = positions.get(id);
    if (position === undefined) return false;
    if (position < start || position >= end) showThrough(position + Math.ceil(PAGE_SIZE / 2));
    return true;
  }, [positions, start, end, showThrough]);
  const latest = useCallback(() => showThrough(nodes.length), [nodes.length, showThrough]);

  return {
    visible, start, end, paged: nodes.length > PAGE_SIZE,
    hasEarlier: start > 0, hasLater: end < nodes.length,
    earlier: () => showThrough(start + PAGE_OVERLAP),
    later: () => showThrough(end + PAGE_SIZE - PAGE_OVERLAP),
    latest,
    reveal,
  };
}
