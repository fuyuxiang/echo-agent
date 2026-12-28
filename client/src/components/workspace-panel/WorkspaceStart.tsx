import { Input } from "@/components/ui/input";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowUpRight, FileText, MoreHorizontal, Pin, Search, SlidersHorizontal } from "lucide-react";
import { buildFileIndex, fileIndexNotice } from "@/lib/file-index";
import { normalizePreviewUrl } from "@/lib/browser-preview";
import type { WorkspaceView } from "@/lib/use-unified-tabs";
import { InlineButton, Button } from "@/components/Button";
import { ActionMenuItem, ActionMenu } from "@/components/ActionMenu";
import { WORKSPACE_LAUNCHER_ITEMS, useWorkspaceLauncherLayout, type WorkspaceLauncherId } from "@/lib/workspace-launcher";
import { WorkspaceLauncherCustomizer } from "./WorkspaceLauncherCustomizer";

function address(value: string): string | undefined {
  const input = value.trim();
  const explicitUrl = /^https?:\/\//i.test(input);
  const localAddress = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(input);
  const domain = /^(?:[a-z0-9-]+\.)+(?:com|org|net|edu|gov|cn|io|dev|app)(?::\d+)?(?:[/?#]|$)/i.test(input);
  if (!explicitUrl && !localAddress && !domain) return;
  return normalizePreviewUrl(input) ?? undefined;
}

export function WorkspaceStart({ cwd, onView, onFile, onWeb }: {
  cwd?: string; onView: (view: WorkspaceView) => void;
  onFile: (path: string) => void; onWeb: (url: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState<{ root: string; paths: string[]; complete: boolean; notice?: string; unreadable?: boolean; error?: string }>();
  const [attempt, setAttempt] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const { layout, save } = useWorkspaceLauncherLayout();
  const [customizerTrigger, setCustomizerTrigger] = useState<HTMLElement | null>(null);
  const [pinError, setPinError] = useState("");
  const closeCustomizer = () => {
    setCustomizerTrigger(null);
    requestAnimationFrame(() => input.current?.closest(".workspace-launcher")?.querySelector<HTMLButtonElement>('button[aria-label="更多工具"]')?.focus());
  };
  const pinnedEntries = layout.order.filter(id => layout.pinned.includes(id));
  const togglePin = (id: WorkspaceLauncherId) => {
    try {
      save({ ...layout, pinned: layout.pinned.includes(id) ? layout.pinned.filter(item => item !== id) : [...layout.pinned, id] });
      setPinError("");
    } catch { setPinError("快捷入口设置保存失败，请重试。"); }
  };
  const url = address(query);
  const search = Boolean(cwd && query.trim() && !url);
  useEffect(() => {
    if (!search || !cwd) return;
    const signal = { aborted: false };
    setIndex({ root: cwd, paths: [], complete: false });
    const timer = window.setTimeout(() => {
      void buildFileIndex(cwd, {
        signal,
        onProgress: paths => {
          if (!signal.aborted) setIndex({ root: cwd, paths, complete: false });
        },
      }).then(result => {
        if (!signal.aborted) setIndex({
          root: cwd, paths: result.paths, complete: true, notice: fileIndexNotice(result), unreadable: result.unreadable,
        });
      }, error => {
        if (!signal.aborted) setIndex({ root: cwd, paths: [], complete: true, error: String(error).replace(/^Error:\s*/, "") });
      });
    }, 100);
    return () => { signal.aborted = true; window.clearTimeout(timer); };
  }, [cwd, search, attempt]);
  const current = index?.root === cwd ? index : undefined;
  const term = query.trim().toLocaleLowerCase();
  const matches = search ? (current?.paths ?? []).filter(path => path.toLocaleLowerCase().includes(term)).slice(0, 30) : [];
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (url) onWeb(url);
    else if (matches[0]) onFile(matches[0]);
  };
  const retry = () => {
    input.current?.focus();
    setAttempt(value => value + 1);
  };
  const searchStatus = !cwd ? "恢复工作目录后可查找文件。"
    : !current?.complete ? "正在查找…"
    : matches.length > 0 ? current.notice
    : current.notice ? `已搜索范围内无匹配。${current.notice}` : "没有找到匹配的文件。";

  return <section className="workspace-launcher" aria-label="新标签页">
    <form className="workspace-launcher__search" onSubmit={submit}>
      <Search size={18} strokeWidth={1.75} aria-hidden />
      <Input embedded ref={input} type="search" aria-label="查找工作区文件或输入网址" disabled={Boolean(customizerTrigger)}
        placeholder="搜索文件或输入 URL" value={query} onChange={event => setQuery(event.target.value)} />
      {url && <Button type="submit" variant="ghost" aria-label="打开网址"><ArrowUpRight size={16} /></Button>}
    </form>
    {customizerTrigger ? <WorkspaceLauncherCustomizer layout={layout} onSave={save} onClose={closeCustomizer} /> : query.trim() ? !url && <>
        {matches.length > 0 && <ul className="workspace-launcher__results">{matches.map(path => <li key={path}>
          <InlineButton type="button" onClick={() => onFile(path)}><FileText size={16} /><span data-tip-overflow={path}>{path}</span></InlineButton>
        </li>)}</ul>}
        {(current?.error || searchStatus) && <div className="workspace-surface__bar">
          {current?.error
            ? <p role="alert" className="workspace-surface__note">无法查找文件。{current.error}</p>
            : <p role="status" className="workspace-surface__note">{searchStatus}</p>}
          {(current?.error || current?.unreadable) && <Button variant="ghost" onClick={retry}>重试查找</Button>}
        </div>}
    </> : <>
      <section className="workspace-launcher__open" aria-label="打开工具">
        <header className="workspace-launcher__heading">
          <h2>打开</h2>
          <ActionMenu label="更多工具" menuLabel="工作区工具" trigger={<MoreHorizontal size={18} aria-hidden />}
            menuClassName="topbar-actions__menu workspace-launcher-menu" onOpenChange={() => setPinError("")}>
            {({ close, triggerRef }) => <>
              {layout.order.map(id => {
                const { label, icon: Icon } = WORKSPACE_LAUNCHER_ITEMS[id];
                const pinned = layout.pinned.includes(id);
                return <div key={id} className="workspace-launcher-menu__row">
                  <ActionMenuItem type="button" role="menuitem" className="topbar-actions__item"
                    onClick={() => { close(); onView(id); }}><Icon size={17} aria-hidden />{label}</ActionMenuItem>
                  <ActionMenuItem type="button" role="menuitemcheckbox" className="workspace-launcher-menu__pin"
                    aria-checked={pinned} aria-label={`${pinned ? "取消固定" : "固定"}${label}`} title={pinned ? "从首页取消固定" : "固定到首页"}
                    onClick={() => togglePin(id)}><Pin size={16} fill={pinned ? "currentColor" : "none"} aria-hidden /></ActionMenuItem>
                </div>;
              })}
              {pinError && <p className="workspace-launcher-menu__error" role="alert">{pinError}</p>}
              <div className="workspace-launcher-menu__separator" role="separator" />
              <ActionMenuItem type="button" role="menuitem" className="topbar-actions__item" onClick={() => {
                setCustomizerTrigger(triggerRef.current); close();
              }}><SlidersHorizontal size={17} aria-hidden />自定义</ActionMenuItem>
            </>}
          </ActionMenu>
        </header>
        {pinnedEntries.length ? <div className="workspace-launcher__entries" data-count={pinnedEntries.length} aria-label="常用入口" role="group">
          {pinnedEntries.map(id => {
            const { label, icon: Icon } = WORKSPACE_LAUNCHER_ITEMS[id];
            return <Button key={id} variant="ghost" className="workspace-launcher__entry" onClick={() => onView(id)}>
              <Icon size={18} strokeWidth={1.75} aria-hidden /><span>{label}</span>
            </Button>;
          })}
        </div> : <p className="workspace-launcher__empty">在“更多工具”中固定常用入口，或选择“自定义”调整布局。</p>}
      </section>
    </>}
  </section>;
}
