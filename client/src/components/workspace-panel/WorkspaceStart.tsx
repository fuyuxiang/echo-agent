import { useEffect, useState, type FormEvent } from "react";
import { ArrowUpRight, ChevronDown, FileText, Folder, GitCompareArrows, MessageSquare, Search, Terminal } from "lucide-react";
import { buildFileIndex } from "@/lib/file-index";
import { normalizePreviewUrl } from "@/lib/browser-preview";
import type { WorkspaceView } from "@/lib/use-unified-tabs";
import { Button } from "@/components/Button";

function address(value: string): string | undefined {
  const input = value.trim();
  const explicitUrl = /^https?:\/\//i.test(input);
  const localAddress = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(input);
  const domain = /^(?:[a-z0-9-]+\.)+(?:com|org|net|edu|gov|cn|io|dev|app)(?::\d+)?(?:[/?#]|$)/i.test(input);
  if (!explicitUrl && !localAddress && !domain) return;
  return normalizePreviewUrl(input) ?? undefined;
}

export function WorkspaceStart({ cwd, hasChanges, onView, onFile, onWeb }: {
  cwd?: string; onView: (view: WorkspaceView) => void;
  hasChanges: boolean;
  onFile: (path: string) => void; onWeb: (url: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState<{ paths: string[]; complete: boolean; truncated?: boolean }>();
  const url = address(query);
  const search = Boolean(cwd && query.trim() && !url);
  useEffect(() => {
    if (!search || !cwd) return;
    const signal = { aborted: false };
    const timer = window.setTimeout(() => {
      void buildFileIndex(cwd, { signal, onProgress: paths => setIndex({ paths, complete: false }) })
        .then(result => { if (!signal.aborted) setIndex({ ...result, complete: true }); });
    }, 100);
    return () => { signal.aborted = true; window.clearTimeout(timer); };
  }, [cwd, search]);
  const matches = search ? (index?.paths ?? []).filter(path => path.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())).slice(0, 30) : [];
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (url) onWeb(url);
    else if (matches[0]) onFile(matches[0]);
  };
  const searchStatus = !cwd ? "恢复工作目录后可查找文件。"
    : !index?.complete ? "正在查找…" : matches.length === 0 ? "没有找到匹配的文件。"
    : index.truncated ? "显示已索引的文件。" : undefined;

  return <section className="workspace-launcher" aria-label="新标签页">
    <form className="workspace-launcher__search" onSubmit={submit}>
      <Search size={17} aria-hidden />
      <input type="search" aria-label="查找工作区文件或输入网址"
        placeholder="查找文件或输入网址" value={query} onChange={event => setQuery(event.target.value)} />
      {url && <Button type="submit" variant="ghost" aria-label="打开网址"><ArrowUpRight size={16} /></Button>}
    </form>
    {query.trim() ? !url && <>
        {matches.length > 0 && <ul className="workspace-launcher__results">{matches.map(path => <li key={path}>
          <button type="button" onClick={() => onFile(path)} title={path}><FileText size={16} /><span>{path}</span></button>
        </li>)}</ul>}
        {searchStatus && <p role="status" className="workspace-surface__note">{searchStatus}</p>}
    </> : <>
      <div className="workspace-launcher__entries" aria-label="常用入口" role="group">
        <Button variant="ghost" onClick={() => onView("fileTree")}><Folder size={17} aria-hidden />任务文件</Button>
        <Button variant="ghost" onClick={() => onView("sideChat")}><MessageSquare size={17} aria-hidden />侧边聊天</Button>
        {hasChanges && <Button variant="ghost" onClick={() => onView("changes")}><GitCompareArrows size={17} aria-hidden />变更</Button>}
      </div>
      <details className="workspace-launcher__more">
        <summary>更多工具<ChevronDown size={15} aria-hidden /></summary>
        <div className="workspace-launcher__entries">
          {!hasChanges && <Button variant="ghost" onClick={() => onView("changes")}><GitCompareArrows size={17} aria-hidden />变更</Button>}
          <Button variant="ghost" onClick={() => onView("terminal")}><Terminal size={17} aria-hidden />终端</Button>
        </div>
      </details>
    </>}
  </section>;
}
