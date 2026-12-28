import { InlineButton } from "@/components/Button";
import { Button as MaiaButton } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Select } from "@/components/Select";
/** Local memory browser/editor backed by the embedded Runtime's canonical storage. */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  BookIcon,
  SearchIcon,
  AddIcon,
  EditToolIcon,
  DeleteIcon,
  RefreshCwIcon,
  SparklesIcon,
} from "@/foundation/components/Icon/icons";
import {
  memoryAppend,
  memoryClearSessionSummaries,
  memoryDelete,
  memoryDream,
  memoryFlush,
  memoryList,
  memoryRewrite,
  memorySave,
} from "@/lib/agent-client";
import type { MemoryEntry } from "@/lib/types";
import { useModalFocus } from "@/lib/use-modal-focus";
import { useUnsavedClose } from "@/lib/use-unsaved-close";
import { useAppDialog } from "./AppDialog";
import { memoryDreamMessage, memoryFlushMessage } from "@/lib/memory-feedback";

interface ResourcesPanelProps {
  cwd?: string;
  sessionId?: string;
  onToast?: (msg: string) => void;
}

interface EditorState {
  /** The workspace/session where this draft was opened; switches never retarget it. */
  cwd?: string;
  sessionId?: string;
  scope: MemoryEntry["scope"];
  path: string;
  content: string;
  revision: string;
  isNew: boolean;
  readOnly: boolean;
}

function errorText(error: unknown): string {
  return String(error).replace(/^Error:\s*/, "");
}

function scopeLabel(scope: MemoryEntry["scope"]): string {
  if (scope === "global") return "全局";
  if (scope === "workspace") return "工作区";
  return "会话摘要";
}

function visibleMemoryContent(entry: MemoryEntry): string {
  if (entry.scope !== "session") return entry.content;
  let content = entry.content.trim();
  // Older runtimes sometimes saved the model's reasoning instead of a summary.
  // Keep those files available for deletion without showing private process text.
  while (/^<(think|thinking|reasoning|analysis)(?:\s[^>]*)?>/i.test(content)) {
    const opening = content.match(/^<(think|thinking|reasoning|analysis)(?:\s[^>]*)?>/i);
    if (!opening) break;
    const closing = new RegExp(`</${opening[1]}\\s*>`, "i").exec(content.slice(opening[0].length));
    if (!closing) return "";
    content = content.slice(opening[0].length + closing.index + closing[0].length).trimStart();
  }
  return content;
}

type MemoryTab = "longTerm" | "summaries";

export function ResourcesPanel({ cwd, sessionId, onToast }: ResourcesPanelProps) {
  const [entries, setEntries] = useState<MemoryEntry[]>([]);
  const [entriesCwd, setEntriesCwd] = useState(cwd);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [activeTab, setActiveTab] = useState<MemoryTab>("longTerm");
  const [editing, setEditing] = useState<EditorState | null>(null);
  const [busy, setBusy] = useState(false);
  const { requestConfirmation, dialog } = useAppDialog(JSON.stringify([cwd ?? null, sessionId ?? null]));
  const reloadGeneration = useRef(0);
  const currentCwd = useRef(cwd);
  currentCwd.current = cwd;
  const searchInputRef = useRef<HTMLInputElement>(null);

  const reload = useCallback(async () => {
    if (currentCwd.current !== cwd) return;
    const generation = ++reloadGeneration.current;
    setLoading(true);
    setLoadError(null);
    try {
      const next = await memoryList(cwd);
      if (reloadGeneration.current === generation && currentCwd.current === cwd) {
        setEntries(next);
        setEntriesCwd(cwd);
      }
    } catch (error) {
      if (reloadGeneration.current !== generation) return;
      const message = errorText(error);
      setLoadError(message);
      onToast?.(`加载个人记忆失败：${message}`);
    } finally {
      if (reloadGeneration.current === generation) setLoading(false);
    }
  }, [cwd, onToast]);
  const latestReload = useRef(reload);
  latestReload.current = reload;

  useEffect(() => {
    void reload();
    return () => {
      reloadGeneration.current += 1;
    };
  }, [reload]);

  useEffect(() => {
    if (!cwd) setActiveTab("longTerm");
  }, [cwd]);

  const handleSave = useCallback(async (draft: EditorState) => {
    if (!draft.content.trim()) {
      onToast?.("记忆内容不能为空");
      return;
    }
    if (draft.scope === "session") {
      onToast?.("自动摘要只能查看或删除");
      return;
    }
    setBusy(true);
    try {
      if (draft.isNew) {
        await memoryAppend(draft.scope, draft.content, draft.cwd);
      } else {
        await memorySave(
          draft.scope,
          draft.path,
          draft.content,
          draft.cwd,
          draft.revision,
        );
      }
      setEditing(null);
      await latestReload.current();
    } catch (error) {
      const message = errorText(error);
      if (message.startsWith("记忆文件已保存，但检索索引更新失败")) {
        setEditing(null);
        await latestReload.current();
        onToast?.(message);
      } else {
        onToast?.(`保存失败：${message}`);
      }
    } finally {
      setBusy(false);
    }
  }, [cwd, onToast, reload]);

  const handleDelete = useCallback((entry: MemoryEntry) => {
    const isSummary = entry.scope === "session";
    requestConfirmation({
      title: isSummary ? "删除这条会话摘要？" : `删除${scopeLabel(entry.scope)}记忆文件？`,
      description: isSummary
        ? `“${entry.path}”将永久删除。原会话和长期记忆保留。`
        : `“${entry.path}”中的全部长期记忆将永久删除，无法恢复。`,
      confirmLabel: "删除",
      danger: true,
      action: async () => {
        setBusy(true);
        try {
          await memoryDelete(entry.scope, entry.path, cwd, entry.revision);
          if (currentCwd.current === cwd) {
            setEntries((current) => current.filter((candidate) => !(
              candidate.scope === entry.scope && candidate.path === entry.path
            )));
          }

          await latestReload.current();
        } finally {
          setBusy(false);
        }
      },
    });
  }, [cwd, onToast, reload, requestConfirmation]);

  const handleClearSummaries = useCallback(() => {
    if (!cwd) {
      onToast?.("清空会话摘要需要当前工作区");
      return;
    }
    requestConfirmation({
      title: "清空当前工作区的会话摘要？",
      description: "所有摘要及归档将永久删除。原会话和长期记忆保留。",
      confirmLabel: "清空",
      danger: true,
      action: async () => {
        setBusy(true);
        try {
          const removed = await memoryClearSessionSummaries(cwd);
          if (currentCwd.current === cwd) setEntries((current) => current.filter((entry) => entry.scope !== "session"));
          onToast?.(removed > 0 ? `已清除 ${removed} 个会话摘要` : "没有需要清除的会话摘要");
          await latestReload.current();
        } finally {
          setBusy(false);
        }
      },
    });
  }, [cwd, onToast, reload, requestConfirmation]);

  const handleFlush = useCallback(async () => {
    if (!sessionId) {
      onToast?.("请先打开任务会话，再提取会话摘要");
      return;
    }
    setBusy(true);
    try {
      const completed = await memoryFlush(sessionId);
      onToast?.(memoryFlushMessage(completed));
      await latestReload.current();
    } catch (error) {
      onToast?.(`提取摘要失败：${errorText(error)}`);
    } finally {
      setBusy(false);
    }
  }, [onToast, reload, sessionId]);

  const handleDream = useCallback(() => {
    if (!sessionId) {
      onToast?.("整理记忆需要一个已打开的会话");
      return;
    }
    requestConfirmation({
      title: "整理历史会话摘要？",
      description: "摘要将并入长期记忆，可能更改已有内容。",
      confirmLabel: "整理",
      action: async () => {
        setBusy(true);
        try {
          const changed = await memoryDream(sessionId);
          onToast?.(memoryDreamMessage(changed));
        } finally {
          await latestReload.current();
          setBusy(false);
        }
      },
    });
  }, [onToast, reload, requestConfirmation, sessionId]);

  const handleRewriteDraft = useCallback(async (draft: EditorState) => {
    if (!sessionId || sessionId !== draft.sessionId || cwd !== draft.cwd) {
      onToast?.("AI 整理需要一个已打开的会话");
      return;
    }
    setBusy(true);
    try {
      const rewritten = await memoryRewrite(
        sessionId,
        draft.content,
        `${scopeLabel(draft.scope)}记忆 ${draft.path}`,
      );
      setEditing((current) => current ? { ...current, content: rewritten } : current);
    } catch (error) {
      onToast?.(`AI 整理失败：${errorText(error)}`);
    } finally {
      setBusy(false);
    }
  }, [cwd, onToast, sessionId]);

  const normalizedQuery = query.trim().toLowerCase();
  const currentEntries = entriesCwd === cwd ? entries : [];
  const visibleEntries = currentEntries.filter((entry) => activeTab === "summaries"
    ? entry.scope === "session"
    : entry.scope !== "session");
  const filtered = visibleEntries.filter((entry) => (
    !normalizedQuery
    || entry.path.toLowerCase().includes(normalizedQuery)
    || visibleMemoryContent(entry).toLowerCase().includes(normalizedQuery)
  ));
  const globalCount = currentEntries.filter((entry) => entry.scope === "global").length;
  const workspaceCount = currentEntries.filter((entry) => entry.scope === "workspace").length;
  const sessionCount = currentEntries.filter((entry) => entry.scope === "session").length;
  const clearSearch = () => {
    setQuery("");
    searchInputRef.current?.focus();
  };

  return (
    <div className="resources-panel">
      <div className="resources-panel__header">
        <div>
          <h2 className="resources-panel__title">个人记忆</h2>
          <p className="resources-panel__subtitle">
            {activeTab === "longTerm"
              ? "管理跨会话复用的全局与工作区记忆文档"
              : "管理 Agent 从会话中自动提取的待整理摘要"}
          </p>
          <div className="resources-panel__context" aria-label="当前记忆上下文">
            <span className="resources-panel__context-label">{cwd ? "当前工作区" : "全局记忆"}</span>
            {cwd && <code className="resources-panel__context-path" data-tip-overflow={cwd}>{cwd}</code>}
            <span className={sessionId
              ? "resources-panel__session-state resources-panel__session-state--connected"
              : "resources-panel__session-state"}
            >
              {sessionId ? "已连接当前会话" : "未连接会话，仅支持查看和手动编辑"}
            </span>
          </div>
        </div>
      </div>

      <div className="resources-panel__toolbar">
        <div className="resources-panel__tabs" role="tablist" aria-label="记忆类型">
          <InlineButton
            type="button"
            role="tab"
            aria-selected={activeTab === "longTerm"}
            className={`resources-panel__tab${activeTab === "longTerm" ? " resources-panel__tab--active" : ""}`}
            onClick={() => {
              setActiveTab("longTerm");
              setQuery("");
            }}
          >
            长期记忆文档 <span>{globalCount + workspaceCount}</span>
          </InlineButton>
          {cwd && (
            <InlineButton
              type="button"
              role="tab"
              aria-selected={activeTab === "summaries"}
              className={`resources-panel__tab${activeTab === "summaries" ? " resources-panel__tab--active" : ""}`}
              onClick={() => {
                setActiveTab("summaries");
                setQuery("");
              }}
            >
              会话摘要 <span>{sessionCount}</span>
            </InlineButton>
          )}
        </div>
        <div className="resources-panel__header-actions">
          {activeTab === "summaries" && sessionId && (
            <>
              <MaiaButton variant="secondary" className="settings-btn resources-panel__action-btn" onClick={handleFlush} disabled={busy} title="提取当前会话中的可复用信息并写入会话摘要">
                立即提取
              </MaiaButton>
              <MaiaButton variant="secondary" className="settings-btn resources-panel__action-btn" onClick={handleDream} disabled={busy} title="把历史会话摘要归纳为长期记忆">
                <SparklesIcon size="sm" /> 整理到长期记忆
              </MaiaButton>
            </>
          )}
          {activeTab === "summaries" && sessionCount > 0 && (
            <MaiaButton variant="destructive" className="settings-btn settings-btn--danger resources-panel__action-btn" onClick={handleClearSummaries} disabled={busy}>
              清空摘要
            </MaiaButton>
          )}
          <MaiaButton variant="secondary" className="settings-btn resources-panel__action-btn" onClick={() => void reload()} disabled={loading} title="刷新">
            <RefreshCwIcon size="sm" /> 刷新
          </MaiaButton>
        </div>
      </div>

      {activeTab === "summaries" && (
        <div className="resources-panel__notice" role="note">
          <strong>这里不是完整聊天记录。</strong>
          <span>Agent 会自动提取可复用信息，用于后续检索和整理；可单独删除，删除原会话时也会自动清理。</span>
        </div>
      )}

      <div className="resources-panel__list-controls">
        <div className="resources-panel__search">
          <SearchIcon size="md" className="resources-panel__search-icon" />
          <Input ref={searchInputRef} className="form-control resources-panel__search-input" aria-label="搜索记忆" placeholder={activeTab === "summaries" ? "搜索会话摘要…" : "搜索长期记忆…"} value={query} onChange={(event) => setQuery(event.target.value)} />
        </div>
        <div className="resources-panel__stats">
          {activeTab === "summaries" ? (
            <span>{sessionCount} 条自动摘要</span>
          ) : (
            <>
              <span>全局文档 {globalCount}</span>
              {cwd && <span>· 工作区文档 {workspaceCount}</span>}
            </>
          )}
        </div>
      </div>

      {loadError && (
        <div className="panel-inline-error" role="alert">
          <span>个人记忆加载失败：{loadError}</span>
          <MaiaButton variant="secondary" type="button" className="settings-btn" onClick={() => void reload()} disabled={loading}>
            {loading ? "重试中…" : "重试"}
          </MaiaButton>
        </div>
      )}

      {activeTab === "longTerm" && (
        <MaiaButton variant="secondary"
          className="settings-btn resources-panel__create-btn"
          onClick={() => setEditing({
            cwd,
            sessionId,
            scope: cwd ? "workspace" : "global",
            path: "MEMORY.md",
            content: "",
            revision: "",
            isNew: true,
            readOnly: false,
          })}
        >
          <AddIcon size="sm" /> 追加记忆到文档
        </MaiaButton>
      )}

      <div className="resources-panel__list">
        {!loading && !loadError && filtered.length === 0 && (
          <div className="resources-panel__empty" role="status">
            <BookIcon size="xl" color="var(--echo-text-tertiary)" />
            {visibleEntries.length === 0 && activeTab === "summaries" ? (
              <p>暂无会话摘要。Agent 只会在会话中出现值得跨会话复用的信息时生成摘要。</p>
            ) : visibleEntries.length === 0 ? (
              <p>
                暂无长期记忆文档。可手动添加，或在对话中使用 <code>/remember</code> 保存。
              </p>
            ) : (
              <p>没有找到匹配的{activeTab === "summaries" ? "会话摘要" : "长期记忆文档"}，请尝试其他关键词。</p>
            )}
            {query && (
              <MaiaButton variant="ghost" type="button" className="btn btn--ghost" onClick={clearSearch}>清除搜索</MaiaButton>
            )}
          </div>
        )}
        {filtered.map((entry) => {
          const visibleContent = visibleMemoryContent(entry);
          return <div key={`${entry.scope}/${entry.path}`} className="resources-panel__item">
            <div className="resources-panel__item-icon"><BookIcon size="md" /></div>
            <div className="resources-panel__item-content">
              <div className="resources-panel__item-name">
                <span className="resources-panel__item-path" data-tip-overflow={entry.path}>{entry.path}</span>
                <span className="resources-panel__item-scope">{scopeLabel(entry.scope)}</span>
              </div>
              <pre className="resources-panel__item-preview">
                {visibleContent
                  ? `${visibleContent.slice(0, 200)}${visibleContent.length > 200 ? "…" : ""}`
                  : "旧版摘要没有可展示的内容，可删除这条无效摘要。"}
              </pre>
            </div>
            <div className="resources-panel__item-actions">
              <MaiaButton variant="ghost" size="sm"
                className="settings-btn settings-btn--ghost settings-btn--compact settings-btn--icon-only resources-panel__icon-btn"
                onClick={() => setEditing({ ...entry, cwd, sessionId, content: visibleContent || "旧版摘要没有可展示的内容。", isNew: false })}
                title={entry.readOnly ? "查看" : "编辑"}
              >
                <EditToolIcon size="sm" />
              </MaiaButton>
              <MaiaButton variant="destructive" size="sm" className="settings-btn settings-btn--ghost settings-btn--danger settings-btn--compact settings-btn--icon-only resources-panel__icon-btn" onClick={() => void handleDelete(entry)} title={entry.scope === "session" ? "删除摘要" : "删除"}>
                <DeleteIcon size="sm" />
              </MaiaButton>
            </div>
          </div>;
        })}
        {loading && <div className="resources-panel__empty">加载中…</div>}
      </div>

      {editing && (
        <MemoryEditor
          draft={editing}
          cwd={editing.cwd}
          canRewrite={Boolean(sessionId) && sessionId === editing.sessionId && cwd === editing.cwd && !editing.readOnly}
          busy={busy}
          onChange={setEditing}
          onCancel={() => setEditing(null)}
          onRewrite={() => void handleRewriteDraft(editing)}
          onSave={() => void handleSave(editing)}
        />
      )}
      {dialog}
    </div>
  );
}

function MemoryEditor({
  draft,
  cwd,
  canRewrite,
  busy,
  onChange,
  onCancel,
  onRewrite,
  onSave,
}: {
  draft: EditorState;
  cwd?: string;
  canRewrite: boolean;
  busy: boolean;
  onChange: (draft: EditorState) => void;
  onCancel: () => void;
  onRewrite: () => void;
  onSave: () => void;
}) {
  const initialDraft = useRef({ content: draft.content, scope: draft.scope });
  const { requestClose, closeDialog } = useUnsavedClose({
    dirty: !draft.readOnly && (draft.content !== initialDraft.current.content || draft.scope !== initialDraft.current.scope),
    busy,
    onClose: onCancel,
  });
  const dialogRef = useModalFocus<HTMLDivElement>(true, requestClose);
  const dialogLabel = draft.isNew ? "追加记忆到文档" : `${draft.readOnly ? "查看" : "编辑"} ${draft.path}`;

  return (
    <div className="modal-overlay memory-editor__overlay" onClick={requestClose}>
      <div ref={dialogRef} className="memory-editor" onClick={(event) => event.stopPropagation()} role="dialog" aria-modal="true" aria-label={dialogLabel} tabIndex={-1}>
        <div className="memory-editor__header">
          <h3>{draft.isNew ? "追加记忆到文档" : `${draft.readOnly ? "查看" : "编辑"} ${draft.path}`}</h3>
          <InlineButton className="memory-editor__close" disabled={busy} onClick={requestClose} aria-label="关闭">✕</InlineButton>
        </div>
        <div className="memory-editor__meta">
          <label>
            范围
            <Select className="form-control"
              value={draft.scope}
              disabled={!draft.isNew || busy}
              onChange={(event) => onChange({ ...draft, scope: event.target.value as EditorState["scope"] })}
            >
              <option value="global">全局记忆</option>
              {cwd && <option value="workspace">当前工作区</option>}
              {draft.scope === "session" && <option value="session">会话摘要（只读）</option>}
            </Select>
          </label>
          <label>
            文件
            <Input className="form-control" type="text" value={draft.path} disabled />
          </label>
        </div>
        {draft.scope !== "global" && draft.cwd && <p className="resources-panel__notice" role="note">此草稿保存到工作区：{draft.cwd}</p>}
        <Textarea
          className="form-control memory-editor__content"
          aria-label={draft.isNew ? "记忆内容" : `记忆内容 ${draft.path}`}
          value={draft.content}
          readOnly={draft.readOnly || busy}
          onChange={(event) => onChange({ ...draft, content: event.target.value })}
          placeholder={draft.isNew ? "例如：代码示例优先使用 TypeScript，并说明关键设计取舍。" : undefined}
          spellCheck={false}
          data-modal-initial-focus
        />
        <div className="memory-editor__footer">
          <MaiaButton variant="ghost" className="btn btn--ghost" disabled={busy} onClick={requestClose}>{draft.readOnly ? "关闭" : "取消"}</MaiaButton>
          {!draft.readOnly && (
            <>
              <MaiaButton variant="ghost" className="btn btn--ghost" disabled={busy || !canRewrite || !draft.content.trim()} onClick={onRewrite} title={canRewrite ? "使用当前会话模型整理这份文本" : "需要一个已打开的会话"}>
                {busy ? "处理中…" : "AI 整理"}
              </MaiaButton>
              <MaiaButton variant="default" className="btn btn--primary" disabled={busy || !draft.content.trim()} onClick={onSave}>
                {busy ? "保存中…" : draft.isNew ? "添加" : "保存"}
              </MaiaButton>
            </>
          )}
        </div>
      </div>
      {closeDialog}
    </div>
  );
}
