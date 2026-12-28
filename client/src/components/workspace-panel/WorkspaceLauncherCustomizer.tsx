import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, GripVertical, MoreHorizontal, RotateCcw, X } from "lucide-react";
import { InlineButton, Button } from "@/components/Button";
import { ActionMenuItem, ActionMenu } from "@/components/ActionMenu";
import { useWorkspaceLauncherDrag } from "@/lib/use-workspace-launcher-drag";
import {
  WORKSPACE_LAUNCHER_ITEMS, moveWorkspaceLauncherItemTo, normalizeWorkspaceLauncherLayout,
  type WorkspaceLauncherId, type WorkspaceLauncherLayout,
} from "@/lib/workspace-launcher";

export function WorkspaceLauncherCustomizer({ layout, onSave, onClose }: {
  layout: WorkspaceLauncherLayout;
  onSave: (layout: WorkspaceLauncherLayout) => void; onClose: () => void;
}) {
  const [draft, setDraft] = useState(() => normalizeWorkspaceLauncherLayout(layout));
  const [error, setError] = useState("");
  const [announcement, setAnnouncement] = useState("");
  const grid = useRef<HTMLDivElement>(null);
  const restoreHandle = useRef<WorkspaceLauncherId | null>(null);
  const move = (id: WorkspaceLauncherId, target: number) => {
    const next = moveWorkspaceLauncherItemTo(draft, id, target);
    restoreHandle.current = id;
    setDraft(next);
    setError("");
    setAnnouncement(`${WORKSPACE_LAUNCHER_ITEMS[id].label}已移至第 ${next.order.indexOf(id) + 1} 位`);
  };
  const drag = useWorkspaceLauncherDrag(grid, move);
  useEffect(() => { grid.current?.querySelector<HTMLInputElement>("input")?.focus(); }, []);
  useLayoutEffect(() => {
    if (restoreHandle.current) grid.current?.querySelector<HTMLButtonElement>(`[data-launcher-card="${restoreHandle.current}"] button`)?.focus();
    restoreHandle.current = null;
  }, [draft]);
  const save = () => {
    try { onSave(draft); onClose(); }
    catch { setError("快捷入口设置保存失败，请重试。当前调整已保留。"); }
  };
  const cardContents = (id: WorkspaceLauncherId) => <>
    <div className="workspace-launcher-customizer__controls">
      <span className={"workspace-launcher-customizer__check" + (draft.pinned.includes(id) ? " is-checked" : "")}><Check size={12} /></span>
      <GripVertical size={17} />
    </div>
    <span>{WORKSPACE_LAUNCHER_ITEMS[id].label}</span>
  </>;

  return <section className="workspace-launcher__open workspace-launcher-customizer" aria-label="自定义快捷入口"
    onKeyDown={event => {
      if (event.key === "Escape" && !event.defaultPrevented && !event.nativeEvent.isComposing) {
        event.preventDefault(); event.stopPropagation(); onClose();
      }
    }}>
    <header className="workspace-launcher__heading">
      <h2>自定义</h2>
      <div className="workspace-launcher-customizer__actions">
        <ActionMenu label="自定义选项" menuLabel="快捷入口选项" trigger={<MoreHorizontal size={18} aria-hidden />}>
          {({ close }) => <>
            <ActionMenuItem type="button" role="menuitem" className="topbar-actions__item" onClick={() => {
              setDraft(normalizeWorkspaceLauncherLayout(null)); setError(""); setAnnouncement("已恢复默认布局，完成后生效"); close(true);
            }}><RotateCcw size={16} aria-hidden />恢复默认</ActionMenuItem>
            <ActionMenuItem type="button" role="menuitem" className="topbar-actions__item" onClick={() => { close(); onClose(); }}><X size={16} aria-hidden />取消</ActionMenuItem>
          </>}
        </ActionMenu>
        <Button variant="ghost" className="workspace-launcher-customizer__done" onClick={save}>完成</Button>
      </div>
    </header>
    <div ref={grid} className="workspace-launcher__entries" data-count={draft.order.length} role="group" aria-label="快捷入口顺序">
      {draft.order.map((id, index) => <div key={id} data-launcher-card={id}
        className={"workspace-launcher-customizer__card" + (drag.preview?.id === id ? " is-dragging" : "") + (drag.targetId === id && drag.preview?.id !== id ? " is-drop-target" : "")}>
        <div className="workspace-launcher-customizer__controls">
          <label className="workspace-launcher-customizer__toggle">
            <input type="checkbox" aria-label={`在首页显示${WORKSPACE_LAUNCHER_ITEMS[id].label}`} checked={draft.pinned.includes(id)}
              onChange={event => { setDraft({ ...draft, pinned: event.target.checked ? [...draft.pinned, id] : draft.pinned.filter(item => item !== id) }); setError(""); }} />
            <span className={"workspace-launcher-customizer__check" + (draft.pinned.includes(id) ? " is-checked" : "")} aria-hidden><Check size={12} /></span>
          </label>
          <InlineButton type="button" className="workspace-launcher-customizer__grip" aria-label={`调整${WORKSPACE_LAUNCHER_ITEMS[id].label}顺序`}
            title="拖动调整顺序，也可使用方向键" onDragStart={event => event.preventDefault()}
            onPointerDown={event => drag.begin(event, id)} onPointerMove={drag.move}
            onPointerUp={event => drag.end(event, true)} onPointerCancel={event => drag.end(event, false)}
            onLostPointerCapture={event => drag.end(event, false)}
            onKeyDown={event => {
              if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return;
              const target = ["ArrowLeft", "ArrowUp"].includes(event.key) ? index - 1
                : ["ArrowRight", "ArrowDown"].includes(event.key) ? index + 1
                : event.key === "Home" ? 0 : event.key === "End" ? draft.order.length - 1 : undefined;
              if (target !== undefined) { event.preventDefault(); event.stopPropagation(); move(id, target); }
            }}><GripVertical size={17} aria-hidden /></InlineButton>
        </div>
        <span className="workspace-launcher-customizer__label">{WORKSPACE_LAUNCHER_ITEMS[id].label}</span>
      </div>)}
    </div>
    <span className="workspace-launcher-customizer__status" role="status">{announcement}</span>
    {error && <p className="workspace-launcher-menu__error" role="alert">{error}</p>}
    {drag.preview && createPortal(<div aria-hidden="true" className="workspace-launcher-customizer__card workspace-launcher-customizer__preview"
      style={{ left: drag.preview.left, top: drag.preview.top, width: drag.preview.width, height: drag.preview.height }}>{cardContents(drag.preview.id)}</div>, document.body)}
  </section>;
}
