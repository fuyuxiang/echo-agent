import { InlineButton } from "@/components/Button";
import { Button as MaiaButton } from "@/components/ui/button";
import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import { create } from "zustand";
import { Archive, ArchiveRestore, CopyPlus, MoreHorizontal, Pencil, Pin, Trash2 } from "lucide-react";
import { useAppDialog } from "@/components/AppDialog";
import { Toast, type ToastAction } from "@/components/Toast";
import { useToastQueue } from "@/lib/use-toast-queue";
import { groupControl, groupMetadata, groupSaveTeam, groupSnapshot, terminalWork, type Group } from "./group-client";
import { useGroupStore } from "./group-store";

type Menu = { id: string; x: number; y: number; trigger: HTMLButtonElement; returnFocus: HTMLElement };
const useActions = create<{ menu: Menu | null; busy: Record<string, boolean> }>(() => ({ menu: null, busy: {} }));
const errorText = (error: unknown) => String(error).replace(/^Error:\s*/, "");

function openGroupMenu(id: string, event: MouseEvent<HTMLButtonElement>) {
  const trigger = event.currentTarget;
  if (useActions.getState().menu?.trigger === trigger) {
    useActions.setState({ menu: null });
    trigger.focus({ preventScroll: true });
    return;
  }
  const box = trigger.getBoundingClientRect();
  useActions.setState({ menu: { id, trigger, returnFocus: trigger, x: box.right, y: box.bottom + 4 } });
}

export function GroupActionButton({ group }: { group: Group }) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const busy = useActions(state => !!state.busy[group.id]);
  const expanded = useActions(({ menu }) => menu?.id === group.id && menu.trigger === triggerRef.current);
  useEffect(() => {
    const trigger = triggerRef.current;
    return () => {
      if (useActions.getState().menu?.trigger === trigger) useActions.setState({ menu: null });
    };
  }, []);
  return <InlineButton ref={triggerRef} type="button" className="groups-icon group-action-trigger"
    aria-label={`管理专家团 ${group.name}`} aria-haspopup="menu" aria-expanded={expanded}
    aria-controls={expanded ? "group-action-menu" : undefined}
    disabled={busy} onClick={event => openGroupMenu(group.id, event)}>
    <MoreHorizontal size={16} />
  </InlineButton>;
}

async function refreshGroup(id: string) {
  await useGroupStore.getState().refresh();
  if (useGroupStore.getState().currentId === id) await useGroupStore.getState().select(id);
}
async function stopBeforeArchive(id: string) {
  await groupControl(id, "stop");
  const deadline = Date.now() + 20_000;
  while ((await groupSnapshot(id)).works.some(work => !terminalWork(work.status))) {
    if (Date.now() >= deadline) throw new Error("工作仍在停止，专家团尚未归档，请稍后重试。");
    await new Promise(resolve => setTimeout(resolve, 200));
  }
}

/** One persistent host keeps confirmations and undo available across all group surfaces. */
export function GroupActionsHost({ onFeedback }: { onFeedback?: (message: string, actions: ToastAction[]) => void } = {}) {
  const { menu } = useActions();
  const { groups, current, cleanupError } = useGroupStore();
  const [cleaning, setCleaning] = useState(false);
  const group = menu ? (current?.id === menu.id ? current : groups.find(group => group.id === menu.id)) : undefined;
  const dialog = useAppDialog();
  const { toasts, enqueueToast, dismissToast, pauseToast } = useToastQueue();
  const [position, setPosition] = useState({ left: 0, top: 0 });
  const menuRef = useRef<HTMLDivElement>(null);
  const close = (restore = true) => {
    const returnFocus = useActions.getState().menu?.returnFocus;
    useActions.setState({ menu: null });
    if (restore && returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
  };
  const notify = (message: string, actions: ToastAction[] = []) => { if (onFeedback) onFeedback(message, actions); else enqueueToast(message, actions); };
  useEffect(() => { if (menu && !group) useActions.setState({ menu: null }); }, [menu, group]);
  useLayoutEffect(() => {
    if (!menu || !menuRef.current) return;
    const box = menuRef.current.getBoundingClientRect();
    setPosition({ left: Math.max(8, Math.min(menu.x - box.width, window.innerWidth - box.width - 8)), top: Math.max(8, Math.min(menu.y, window.innerHeight - box.height - 8)) });
    menuRef.current.querySelector<HTMLButtonElement>('button[role="menuitem"]')?.focus({ preventScroll: true });
  }, [menu]);
  useEffect(() => {
    if (!menu) return;
    const outside = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && !menuRef.current?.contains(target) && !menu.trigger.contains(target)) close(false);
    };
    const reposition = () => close(false);
    document.addEventListener("pointerdown", outside);
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", reposition, true);
    return () => { document.removeEventListener("pointerdown", outside); window.removeEventListener("resize", reposition); window.removeEventListener("scroll", reposition, true); };
  }, [menu]);
  const run = async (id: string, action: () => Promise<void>) => {
    if (useActions.getState().busy[id]) throw new Error("该专家团正在处理中，请稍候。");
    useActions.setState(state => ({ busy: { ...state.busy, [id]: true } }));
    try { await action(); }
    finally { useActions.setState(state => { const busy = { ...state.busy }; delete busy[id]; return { busy }; }); }
  };
  const perform = (action: () => Promise<void>) => { void action().catch(error => notify(errorText(error))); };
  const request = (kind: "rename" | "save" | "delete" | "archive") => {
    if (!group) return;
    const target = group, returnFocus = menu?.returnFocus;
    close(false);
    const active = target.works.some(work => !terminalWork(work.status));
    if (kind === "rename" || kind === "save") {
      const save = kind === "save";
      dialog.requestInput({ title: save ? "保存为专家团模板" : "重命名专家团", description: save ? "保存成员、分工和模型，不包含聊天记录。同名模板会更新。" : undefined, fields: [{ name: "name", label: save ? "模板名称" : "专家团名称", defaultValue: target.name, required: true, maxLength: 80 }], confirmLabel: save ? "保存模板" : "保存名称", returnFocus, action: values => run(target.id, async () => {
        if (save) await groupSaveTeam(target.id, values.name.trim()); else await groupMetadata(target.id, { name: values.name.trim() });
        await refreshGroup(target.id);
        if (save) notify("专家团模板已保存");
      }) });
    } else if (kind === "delete") {
      dialog.requestConfirmation({ title: `删除专家团“${target.name}”？`, description: <><p>群聊、工作记录、群约定和记忆将永久删除，无法恢复。个人专家、模板和工作区文件保留。</p>{target.sourceSessionId && <p>来源任务和团队记录保留。</p>}<p>{active ? "将先停止进行中的工作。" : "如有新工作启动，将先停止。"}</p></>, danger: true, confirmLabel: active ? "停止并删除" : "删除", returnFocus, action: () => run(target.id, async () => {
        await useGroupStore.getState().remove(target.id, true);
        requestAnimationFrame(() => {
          const next = document.querySelector<HTMLButtonElement>(".sidebar__nav-item--active");
          next?.focus();
        });
      }) });
    } else {
      const archive = async () => run(target.id, async () => {
        if (active) await stopBeforeArchive(target.id);
        await groupMetadata(target.id, { archived: true });
        await refreshGroup(target.id);
        notify(`专家团“${target.name}”已归档`, [{ label: "撤销", onClick: () => perform(async () => { await groupMetadata(target.id, { archived: false }); await refreshGroup(target.id); }) }]);
      });
      if (active) dialog.requestConfirmation({ title: "停止工作并归档？", description: `将停止“${target.name}”的工作，保留聊天和工作成果。`, confirmLabel: "停止并归档", returnFocus, action: archive });
      else perform(archive);
    }
  };
  return <>
    {menu && group && createPortal(<div ref={menuRef} id="group-action-menu" className="context-menu group-action-menu" role="menu" aria-label={`${group.name} 专家团操作`} style={{ position: "fixed", left: position.left, top: position.top, zIndex: "var(--echo-layer-popover)" }} onKeyDown={event => {
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'));
      const index = items.indexOf(document.activeElement as HTMLButtonElement);
      if (event.key === "Escape" || event.key === "Tab") { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); } close(); }
      else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) { event.preventDefault(); event.stopPropagation(); items[event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus(); }
    }}>
      <InlineButton role="menuitem" className="context-menu__item" onClick={() => request("rename")}><Pencil size={14} />重命名</InlineButton>
      <InlineButton role="menuitem" className="context-menu__item" onClick={() => { const target = group; close(); perform(() => run(target.id, async () => { await groupMetadata(target.id, { pinned: !target.pinned }); await refreshGroup(target.id); })); }}><Pin size={14} />{group.pinned ? "取消置顶" : "置顶"}</InlineButton>
      <InlineButton role="menuitem" className="context-menu__item" onClick={() => request("save")}><CopyPlus size={14} />保存为模板</InlineButton>
      <div className="context-menu__divider" role="separator" />
      <InlineButton role="menuitem" className="context-menu__item" onClick={() => { if (!group.archived) request("archive"); else { const target = group; close(); perform(() => run(target.id, async () => { await groupMetadata(target.id, { archived: false }); await refreshGroup(target.id); })); } }}>{group.archived ? <ArchiveRestore size={14} /> : <Archive size={14} />}{group.archived ? "恢复专家团" : "归档专家团"}</InlineButton>
      <InlineButton role="menuitem" className="context-menu__item context-menu__item--danger" onClick={() => request("delete")}><Trash2 size={14} />删除专家团…</InlineButton>
    </div>, document.body)}
    {dialog.dialog}
    {cleanupError && <div className="group-cleanup-notice" role="alert"><span>{cleanupError}</span><MaiaButton variant="ghost" type="button" className="btn btn--ghost" disabled={cleaning} onClick={() => { setCleaning(true); void useGroupStore.getState().retryCleanup().finally(() => setCleaning(false)); }}>{cleaning ? "正在清理…" : "重试清理"}</MaiaButton></div>}
    {!cleanupError && toasts.length > 0 && <div className="toast-stack" aria-label="操作提示">
      {toasts.map(toast => <Toast key={toast.id} message={toast.message} actions={toast.actions} kind={toast.kind} stacked
        onDismiss={() => dismissToast(toast.id)} onPause={paused => pauseToast(toast.id, paused)}
        onActionError={error => notify(`操作未完成：${errorText(error)}`)} />)}
    </div>}
  </>;
}
