import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import type { WorkspaceLauncherId } from "./workspace-launcher";

type Drag = {
  id: WorkspaceLauncherId; pointerId: number; handle: HTMLButtonElement;
  startX: number; startY: number; x: number; y: number;
  offsetX: number; offsetY: number; width: number; height: number; moved: boolean;
};
type Preview = { id: WorkspaceLauncherId; left: number; top: number; width: number; height: number };

/** Pointer capture keeps internal card sorting separate from Tauri file drops. */
export function useWorkspaceLauncherDrag(grid: RefObject<HTMLDivElement>, onMove: (id: WorkspaceLauncherId, target: number) => void) {
  const drag = useRef<Drag | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [targetId, setTargetId] = useState<string | null>(null);
  const moveRef = useRef(onMove);
  moveRef.current = onMove;

  const targetAt = (x: number, y: number) => {
    const bounds = grid.current?.getBoundingClientRect();
    if (!bounds || x < bounds.left || x > bounds.right || y < bounds.top || y > bounds.bottom) return null;
    const cards = [...grid.current!.querySelectorAll<HTMLElement>("[data-launcher-card]")];
    return cards.reduce<{ index: number; distance: number; id: string } | null>((nearest, card, index) => {
      const rect = card.getBoundingClientRect();
      const distance = (x - rect.left - rect.width / 2) ** 2 + (y - rect.top - rect.height / 2) ** 2;
      return !nearest || distance < nearest.distance ? { index, distance, id: card.dataset.launcherCard! } : nearest;
    }, null);
  };
  const finishRef = useRef<(commit: boolean) => void>(() => {});
  finishRef.current = commit => {
    const current = drag.current;
    if (!current) return;
    const target = commit && current.moved ? targetAt(current.x, current.y) : null;
    drag.current = null;
    if (current.handle.hasPointerCapture?.(current.pointerId)) current.handle.releasePointerCapture(current.pointerId);
    setPreview(null);
    setTargetId(null);
    if (target) moveRef.current(current.id, target.index);
  };

  useEffect(() => {
    const cancel = () => finishRef.current(false);
    const keydown = (event: KeyboardEvent) => {
      if (drag.current && event.key === "Escape") {
        event.preventDefault(); event.stopImmediatePropagation(); cancel();
      }
    };
    window.addEventListener("blur", cancel);
    window.addEventListener("keydown", keydown, true);
    return () => {
      const current = drag.current;
      drag.current = null;
      if (current?.handle.hasPointerCapture?.(current.pointerId)) current.handle.releasePointerCapture(current.pointerId);
      window.removeEventListener("blur", cancel);
      window.removeEventListener("keydown", keydown, true);
    };
  }, []);

  return {
    preview, targetId,
    begin(event: ReactPointerEvent<HTMLButtonElement>, id: WorkspaceLauncherId) {
      if (!event.isPrimary || event.button !== 0) return;
      const card = event.currentTarget.closest<HTMLElement>("[data-launcher-card]");
      if (!card) return;
      event.preventDefault();
      event.currentTarget.focus();
      const rect = card.getBoundingClientRect();
      drag.current = { id, pointerId: event.pointerId, handle: event.currentTarget,
        startX: event.clientX, startY: event.clientY, x: event.clientX, y: event.clientY,
        offsetX: event.clientX - rect.left, offsetY: event.clientY - rect.top,
        width: rect.width, height: rect.height, moved: false };
      event.currentTarget.setPointerCapture(event.pointerId);
    },
    move(event: ReactPointerEvent<HTMLButtonElement>) {
      const current = drag.current;
      if (!current || event.pointerId !== current.pointerId) return;
      current.x = event.clientX; current.y = event.clientY;
      current.moved ||= Math.hypot(current.x - current.startX, current.y - current.startY) >= 4;
      if (!current.moved) return;
      event.preventDefault();
      setPreview({ id: current.id, left: current.x - current.offsetX, top: current.y - current.offsetY, width: current.width, height: current.height });
      setTargetId(targetAt(current.x, current.y)?.id ?? null);
    },
    end(event: ReactPointerEvent<HTMLButtonElement>, commit: boolean) {
      if (event.pointerId !== drag.current?.pointerId) return;
      if (commit) { drag.current.x = event.clientX; drag.current.y = event.clientY; }
      finishRef.current(commit);
    },
  };
}
