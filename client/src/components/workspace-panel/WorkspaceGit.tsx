import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { FileText, MessageSquarePlus, RefreshCw } from "lucide-react";
import { InlineButton, Button } from "@/components/Button";
import { friendlyError } from "@/lib/error-format";
import { getWorkspacePresentation, saveWorkspacePresentation } from "@/lib/workspace-presentation";

type Scope = "staged" | "unstaged" | "untracked";
type Change = { path: string; index: string; worktree: string };
type Selection = { path: string; scope: Scope };
const scopes = [["staged", "已暂存"], ["unstaged", "未暂存"], ["untracked", "未跟踪"]] as const;
const applies = (change: Change, scope: Scope) => scope === "untracked" ? change.index === "?"
  : change.index !== "?" && (scope === "staged" ? change.index : change.worktree) !== " ";

function cancelQuery(sessionId: string, requestId: string) {
  void invoke("cancel_workspace_git_query", { sessionId, requestId }).catch(() => {});
}

export function WorkspaceGit({ sessionId, owner, active, visible, onRepositoryChange, onOpenFile, onUseContext }: {
  sessionId?: string; owner?: string; active: boolean; visible: boolean;
  onRepositoryChange: (available: boolean) => void;
  onOpenFile: (path: string) => void; onUseContext?: (text: string) => void;
}) {
  const [files, setFiles] = useState<Change[] | null>();
  const [selection, setSelection] = useState(() => getWorkspacePresentation<Selection>(owner, "gitSelection"));
  const [patch, setPatch] = useState<{ selection: Selection; content: string }>();
  const [error, setError] = useState("");
  const [patchError, setPatchError] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [revision, setRevision] = useState(0);
  const generation = useRef(0);
  const statusQuery = useRef<string>();
  const diffQuery = useRef<string>();
  const diffRef = useRef<HTMLPreElement>(null);

  const refresh = useCallback(async () => {
    if (!sessionId) return;
    const request = ++generation.current;
    if (statusQuery.current) cancelQuery(sessionId, statusQuery.current);
    const requestId = crypto.randomUUID();
    statusQuery.current = requestId;
    setRefreshing(true);
    setError("");
    try {
      const status = await invoke<Change[] | null>("workspace_git_status", { sessionId, requestId });
      if (request === generation.current) {
        setFiles(status ?? null);
        onRepositoryChange(status != null);
        setRevision(value => value + 1);
      }
    } catch (cause) {
      if (request === generation.current) setError(friendlyError(cause));
    } finally {
      if (statusQuery.current === requestId) statusQuery.current = undefined;
      if (request === generation.current) setRefreshing(false);
    }
  }, [sessionId, onRepositoryChange]);

  const cancelStatus = () => {
    if (sessionId && statusQuery.current) cancelQuery(sessionId, statusQuery.current);
  };

  useEffect(() => {
    if (!active) return;
    void refresh();
    return () => {
      generation.current++;
      if (sessionId && statusQuery.current) cancelQuery(sessionId, statusQuery.current);
      statusQuery.current = undefined;
    };
  }, [active, refresh, sessionId]);
  useEffect(() => {
    saveWorkspacePresentation(owner, "gitSelection", selection);
  }, [owner, selection]);
  useEffect(() => {
    if (!active || !visible || !sessionId || !selection || !files) return;
    let current = true;
    setPatchError("");
    setPatch(undefined);
    if (files && !files.some(file => file.path === selection.path && applies(file, selection.scope))) {
      setPatchError("这项变更已不在所选范围内，请重新选择。");
      return;
    }
    const requestId = crypto.randomUUID();
    diffQuery.current = requestId;
    void invoke<string>("workspace_git_diff", { sessionId, requestId, ...selection }).then(
      content => { if (current) setPatch({ selection, content }); },
      cause => { if (current) setPatchError(friendlyError(cause)); },
    ).finally(() => { if (diffQuery.current === requestId) diffQuery.current = undefined; });
    return () => {
      current = false;
      if (diffQuery.current === requestId) {
        diffQuery.current = undefined;
        cancelQuery(sessionId, requestId);
      }
    };
  }, [active, visible, sessionId, selection, files, revision]);

  const content = patch?.selection === selection ? patch?.content : undefined;
  const addContext = () => {
    if (!selection) return;
    const selected = document.getSelection();
    const text = selected?.anchorNode && selected.focusNode && diffRef.current?.contains(selected.anchorNode)
      && diffRef.current.contains(selected.focusNode) ? selected.toString().slice(0, 5000) : "";
    onUseContext?.(`请查看 Git 工作区的 ${JSON.stringify(selection.path)}（${scopes.find(([scope]) => scope === selection.scope)?.[1]}）。${text ? "\n\n选中的差异：\n" + text : ""}`);
  };

  if (!visible) return files === undefined && (error || refreshing) ? <div className="workspace-surface__bar">
    {error ? <p role="alert" className="workspace-surface__note">无法读取 Git 工作区。{error}</p>
      : <p role="status" className="workspace-surface__note">正在读取 Git 工作区…</p>}
    <Button variant="ghost" onClick={refreshing ? cancelStatus : () => void refresh()}>{refreshing ? "取消查询" : "重试"}</Button>
  </div> : null;

  return <section className="workspace-surface" aria-label="Git 工作区">
    <div className="workspace-surface__bar workspace-surface__bar--actions">
      {refreshing ? <Button variant="ghost" onClick={cancelStatus}>取消查询</Button>
        : <Button variant="ghost" onClick={() => void refresh()}><RefreshCw size={15} />刷新</Button>}
    </div>
    {error && <p role="alert" className="workspace-surface__note">{error}</p>}
    {!error && files === undefined && <p role="status" className="workspace-surface__note">正在读取 Git 工作区…</p>}
    {files === null && <p className="workspace-surface__note">当前任务目录没有 Git 仓库。仍可在「变更」中查看本任务记录。</p>}
    {files?.length === 0 && <p className="workspace-surface__note">Git 工作区没有待审阅的变更。</p>}
    {files && scopes.map(([scope, label]) => {
      const group = files.filter(file => applies(file, scope));
      return group.length > 0 && <div className="workspace-git__group" key={scope}><h4>{label}</h4>
        {group.map(file => <InlineButton className="workspace-git__file" type="button" key={file.path}
          aria-pressed={selection?.path === file.path && selection.scope === scope}
          onClick={() => setSelection({ path: file.path, scope })}><FileText size={15} /><span>{file.path}</span></InlineButton>)}
      </div>;
    })}
    {selection && <div className="workspace-git__diff">
      <div className="workspace-surface__bar"><strong data-tip-overflow={selection.path}>{selection.path}</strong>
        <Button variant="ghost" onClick={() => onOpenFile(selection.path)}>打开文件</Button>
        {onUseContext && <Button variant="ghost" onMouseDown={event => event.preventDefault()} onClick={addContext}><MessageSquarePlus size={15} />引用到会话</Button>}
      </div>
      {patchError ? <div className="workspace-surface__bar"><p role="alert">{patchError}</p>
          <Button variant="ghost" onClick={() => setRevision(value => value + 1)}>重试读取差异</Button></div>
        : content === undefined ? <div className="workspace-surface__bar"><p role="status">正在读取变更…</p>
          <Button variant="ghost" onClick={() => { if (sessionId && diffQuery.current) cancelQuery(sessionId, diffQuery.current); }}>取消读取差异</Button></div>
        : content ? <pre ref={diffRef} tabIndex={0}>{content}</pre> : <p>当前范围没有文本差异。</p>}
    </div>}
  </section>;
}
