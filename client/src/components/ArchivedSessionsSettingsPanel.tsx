import { Button as MaiaButton } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { InlineButton } from "@/components/Button";
import type { SessionHistoryControls } from "@/lib/types";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import {
  ArchiveRestore,
  CheckSquare2,
  Download,
  FolderKanban,
  ListChecks,
  Loader2,
  MessageSquare,
  Search,
  Square,
  Trash2,
  X,
} from "lucide-react";
import { useSessionsStore } from "@/stores/sessions-store";
import { useProjectsStore } from "@/stores/projects-store";
import { useProjectSessionVisibility } from "@/lib/project-session-visibility";
import { useSettingsDraft } from "@/lib/settings-drafts";
import { openWorkBackup } from "@/lib/work-backup";
import { SESSION_DELETION_NOTICE } from "@/lib/side-chat-lifecycle";
import type { SessionStatus } from "@/lib/types";
import { useAppDialog } from "./AppDialog";
import { SettingsSection } from "./SettingsSections";

type ArchiveScope = "all" | "standalone" | "project";
type BulkAction = "restore" | "delete";

interface ArchivedSessionEntry {
  sessionId: string;
  title: string;
  cwd?: string;
  updatedAt?: string;
  status?: SessionStatus;
  projectId?: string;
  projectName?: string;
  relation?: string;
}

interface ArchivedSessionsSettingsPanelProps {
  back?: ReactNode;
  sessionHistory?: SessionHistoryControls;
  onRestoreSession?: (sessionId: string, archived: boolean, cwd?: string) => Promise<void>;
  onDeleteSession?: (sessionId: string, cwd?: string) => Promise<void>;
  onOpenSession?: (sessionId: string, cwd?: string) => void | Promise<void>;
  onClose: () => void;
  onToast?: (message: string) => void;
}

const STATUS_LABELS: Partial<Record<SessionStatus, string>> = {
  pending: "未开始",
  planning: "规划中",
  working: "执行中",
  awaiting_permission: "等待授权",
  awaiting_answer: "等待回答",
  awaiting_approval: "等待批准",
  pausing: "正在暂停",
  paused: "已暂停",
  stopping: "正在停止",
  stopped: "已停止",
  completed: "本轮已结束",
  failed: "执行失败",
};

function formatRecentActivity(value?: string): string {
  if (!value) return "活动时间未知";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "活动时间未知";
  return `最近活动 ${new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date)}`;
}

export function ArchivedSessionsSettingsPanel({
  back,
  onRestoreSession,
  sessionHistory,
  onDeleteSession,
  onOpenSession,
  onClose,
  onToast,
}: ArchivedSessionsSettingsPanelProps) {
  const sessions = useSessionsStore((state) => state.independent);
  const { blocked } = useProjectSessionVisibility(sessions);
  const projects = useProjectsStore((state) => state.projects);
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<ArchiveScope>("all");
  const [busyIds, setBusyIds] = useState<Set<string>>(() => new Set());
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [bulkAction, setBulkAction] = useState<BulkAction | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { requestConfirmation, dialog } = useAppDialog("archived-session-settings");

  const projectContextBySession = useMemo(() => {
    const contexts = new Map<string, Pick<ArchivedSessionEntry, "projectId" | "projectName" | "relation">>();
    for (const project of projects) {
      for (const conversation of project.conversations) {
        contexts.set(conversation.sessionId, {
          projectId: project.id,
          projectName: project.name,
          relation: "项目对话",
        });
      }
      for (const plan of project.plans) {
        if (!plan.sessionId) continue;
        contexts.set(plan.sessionId, {
          projectId: project.id,
          projectName: project.name,
          relation: `计划：${plan.title}`,
        });
      }
      for (const task of project.tasks) {
        if (!task.sessionId) continue;
        contexts.set(task.sessionId, {
          projectId: project.id,
          projectName: project.name,
          relation: `任务：${task.title}`,
        });
      }
    }
    return contexts;
  }, [projects]);

  const archived = useMemo<ArchivedSessionEntry[]>(() => sessions
    .filter((session) => session.archived && !session.hidden && !blocked.has(session.sessionId))
    .map((session) => ({
      sessionId: session.sessionId,
      title: session.title || "未命名会话",
      cwd: session.cwd,
      updatedAt: session.updatedAt,
      status: session.status,
      ...projectContextBySession.get(session.sessionId),
    }))
    .sort((a, b) => {
      const aTime = a.updatedAt ? new Date(a.updatedAt).getTime() : 0;
      const bTime = b.updatedAt ? new Date(b.updatedAt).getTime() : 0;
      return bTime - aTime;
    }), [projectContextBySession, sessions, blocked]);

  const standaloneCount = archived.filter((entry) => !entry.projectId).length;
  const projectCount = archived.length - standaloneCount;
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const visible = archived.filter((entry) => {
    if (scope === "standalone" && entry.projectId) return false;
    if (scope === "project" && !entry.projectId) return false;
    if (!normalizedQuery) return true;
    return [entry.title, entry.projectName, entry.relation, entry.cwd]
      .some((value) => value?.toLocaleLowerCase().includes(normalizedQuery));
  });
  const selectedEntries = archived.filter((entry) => selectedIds.has(entry.sessionId));
  const allVisibleSelected = visible.length > 0
    && visible.every((entry) => selectedIds.has(entry.sessionId));
  const bulkBusy = bulkAction !== null;
  const busy = bulkBusy || busyIds.size > 0;
  useSettingsDraft({ dirty: false, busy, label: "已归档会话" });

  useEffect(() => {
    const archivedIds = new Set(archived.map((entry) => entry.sessionId));
    setSelectedIds((current) => {
      const next = new Set([...current].filter((sessionId) => archivedIds.has(sessionId)));
      if (next.size === current.size) return current;
      return next;
    });
    if (selectionMode && archived.length === 0 && !bulkBusy) {
      setSelectionMode(false);
    }
  }, [archived, bulkBusy, selectionMode]);

  const markBusy = (sessionId: string, busy: boolean) => {
    setBusyIds((current) => {
      const next = new Set(current);
      if (busy) next.add(sessionId);
      else next.delete(sessionId);
      return next;
    });
  };

  const restore = async (entry: ArchivedSessionEntry, openAfterRestore: boolean) => {
    if (!onRestoreSession || busyIds.has(entry.sessionId) || bulkBusy) return;
    setError(null);
    markBusy(entry.sessionId, true);
    try {
      await onRestoreSession(entry.sessionId, false, entry.cwd);
      if (openAfterRestore && onOpenSession) {
        onClose();
        await onOpenSession(entry.sessionId, entry.cwd);
      }
    } catch (cause) {
      const message = `恢复失败：${String(cause).replace(/^Error:\s*/, "")}`;
      setError(message);
      onToast?.(message);
    } finally {
      markBusy(entry.sessionId, false);
    }
  };

  const toggleSelectionMode = () => {
    if (bulkBusy) return;
    setError(null);
    setSelectedIds(new Set());
    setSelectionMode((current) => !current);
  };

  const toggleSelected = (sessionId: string) => {
    if (bulkBusy) return;
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(sessionId)) next.delete(sessionId);
      else next.add(sessionId);
      return next;
    });
  };

  const toggleAllVisible = () => {
    if (bulkBusy || visible.length === 0) return;
    setSelectedIds((current) => {
      const next = new Set(current);
      if (allVisibleSelected) {
        for (const entry of visible) next.delete(entry.sessionId);
      } else {
        for (const entry of visible) next.add(entry.sessionId);
      }
      return next;
    });
  };

  const updateQuery = (value: string) => {
    setQuery(value);
    if (selectionMode) setSelectedIds(new Set());
  };

  const updateScope = (value: ArchiveScope) => {
    setScope(value);
    if (selectionMode) setSelectedIds(new Set());
  };

  const requestBulkRestore = () => {
    if (!onRestoreSession || selectedEntries.length === 0 || bulkBusy) return;
    const snapshot = [...selectedEntries];
    requestConfirmation({
      title: `恢复 ${snapshot.length} 个会话？`,
      description: "所选会话将恢复到原任务或项目中。",
      confirmLabel: "恢复",
      action: async () => {
        setBulkAction("restore");
        setError(null);
        const failedIds = new Set<string>();
        try {
          for (const entry of snapshot) {
            try {
              await onRestoreSession(entry.sessionId, false, entry.cwd);
            } catch {
              failedIds.add(entry.sessionId);
            }
          }
          setSelectedIds(failedIds);
          if (failedIds.size > 0) {
            const message = `已恢复 ${snapshot.length - failedIds.size} 个，${failedIds.size} 个恢复失败`;
            setError(message);
            onToast?.(message);
          } else {
            onToast?.(`已恢复 ${snapshot.length} 个会话`);
            setSelectionMode(false);
          }
        } finally {
          setBulkAction(null);
        }
      },
    });
  };

  const requestBulkDelete = () => {
    if (!onDeleteSession || selectedEntries.length === 0 || bulkBusy) return;
    const snapshot = [...selectedEntries];
    requestConfirmation({
      title: `永久删除 ${snapshot.length} 个会话？`,
      description: SESSION_DELETION_NOTICE,
      confirmLabel: "删除",
      danger: true,
      action: async () => {
        setBulkAction("delete");
        setError(null);
        const failedIds = new Set<string>();
        try {
          for (const entry of snapshot) {
            try {
              await onDeleteSession(entry.sessionId, entry.cwd);
            } catch {
              failedIds.add(entry.sessionId);
            }
          }
          setSelectedIds(failedIds);
          if (failedIds.size > 0) {
            const message = `已永久删除 ${snapshot.length - failedIds.size} 个，${failedIds.size} 个删除失败`;
            setError(message);
            onToast?.(message);
          } else {
            onToast?.(`已永久删除 ${snapshot.length} 个对话`);
            setSelectionMode(false);
          }
        } finally {
          setBulkAction(null);
        }
      },
    });
  };

  const requestDelete = (entry: ArchivedSessionEntry) => {
    if (!onDeleteSession || busyIds.has(entry.sessionId) || bulkBusy) return;
    requestConfirmation({
      title: "永久删除该会话？",
      description: SESSION_DELETION_NOTICE,
      confirmLabel: "删除",
      danger: true,
      action: async () => {
        markBusy(entry.sessionId, true);
        setError(null);
        try {
          await onDeleteSession(entry.sessionId, entry.cwd);
        } catch (cause) {
          const message = `删除失败：${String(cause).replace(/^Error:\s*/, "")}`;
          setError(message);
          onToast?.(message);
          throw cause;
        } finally {
          markBusy(entry.sessionId, false);
        }
      },
    });
  };

  return (
    <SettingsSection back={back} title="已归档会话" busy={busy}
      desc="恢复会话可让它重新出现在原任务或项目中。"
      actions={archived.length > 0 && (
        <MaiaButton variant="secondary"
          type="button"
          className="settings-btn"
          onClick={toggleSelectionMode}
          disabled={bulkBusy}
          aria-pressed={selectionMode}
        >
          {selectionMode ? <X size={15} /> : <ListChecks size={15} />}
          {selectionMode ? "完成" : "批量管理"}
        </MaiaButton>
      )}>
      {archived.length > 0 && <div className="archived-settings__toolbar">
        <label className="archived-settings__search">
          <Search size={16} aria-hidden="true" />
          <Input embedded
            type="search"
            aria-label="搜索已归档会话"
            value={query}
            onChange={(event) => updateQuery(event.target.value)}
            placeholder="搜索标题、项目或工作目录"
            disabled={bulkBusy}
          />
        </label>
        <div className="archived-settings__scopes" role="group" aria-label="归档范围">
          {([
            ["all", `全部 ${archived.length}`],
            ["standalone", `独立任务 ${standaloneCount}`],
            ["project", `项目 ${projectCount}`],
          ] as const).map(([value, label]) => (
            <InlineButton
              key={value}
              type="button"
              aria-pressed={scope === value}
              className={scope === value ? "archived-settings__scope archived-settings__scope--active" : "archived-settings__scope"}
              onClick={() => updateScope(value)}
              disabled={bulkBusy}
            >
              {label}
            </InlineButton>
          ))}
        </div>
      </div>}

      {selectionMode && archived.length > 0 && (
        <div className="archived-settings__bulk-bar" aria-label="批量管理已归档会话">
          <div className="archived-settings__bulk-selection">
            <MaiaButton variant="secondary"
              type="button"
              className="settings-btn archived-settings__select-all"
              aria-pressed={allVisibleSelected}
              onClick={toggleAllVisible}
              disabled={visible.length === 0 || bulkBusy}
            >
              {allVisibleSelected ? <CheckSquare2 size={15} /> : <Square size={15} />}
              {allVisibleSelected ? `取消选择当前 ${visible.length} 项` : `选择当前 ${visible.length} 项`}
            </MaiaButton>
            <span className="archived-settings__selected-count" aria-live="polite">
              已选 {selectedEntries.length} 项
            </span>
          </div>
          <div className="archived-settings__bulk-actions">
            <MaiaButton variant="secondary" type="button" className="settings-btn" disabled={busy || !selectedEntries.length}
              onClick={() => openWorkBackup({ mode: "export", sessionIds: selectedEntries.map(entry => entry.sessionId) })}>
              <Download size={15} aria-hidden="true" />备份所选
            </MaiaButton>
            <MaiaButton variant="default"
              type="button"
              className="settings-btn settings-btn--primary"
              onClick={requestBulkRestore}
              disabled={!onRestoreSession || selectedEntries.length === 0 || bulkBusy}
            >
              {bulkAction === "restore" ? <Loader2 size={15} className="archive-spin" /> : <ArchiveRestore size={15} />}
              {bulkAction === "restore" ? "恢复中…" : "恢复所选"}
            </MaiaButton>
            <MaiaButton variant="destructive"
              type="button"
              className="settings-btn settings-btn--danger archived-settings__bulk-delete"
              onClick={requestBulkDelete}
              disabled={!onDeleteSession || selectedEntries.length === 0 || bulkBusy}
            >
              {bulkAction === "delete" ? <Loader2 size={15} className="archive-spin" /> : <Trash2 size={15} />}
              {bulkAction === "delete" ? "删除中…" : "永久删除"}
            </MaiaButton>
          </div>
        </div>
      )}

      {error && <div className="archived-settings__error" role="alert">{error}</div>}

      {archived.length === 0 && sessionHistory?.loading ? (
        <p role="status">正在读取归档会话…</p>
      ) : archived.length === 0 ? (
        <div className="archived-settings__empty">
          <ArchiveRestore size={34} aria-hidden="true" />
          <strong>{sessionHistory?.hasMore || sessionHistory?.incomplete ? "已加载历史中暂无归档会话" : "暂无已归档会话"}</strong>
          {!sessionHistory?.hasMore && !sessionHistory?.incomplete && <span>从会话的“…”菜单选择“归档”后，会显示在这里。</span>}
        </div>
      ) : visible.length === 0 ? (
        <div className="archived-settings__empty">
          <Search size={32} aria-hidden="true" />
          <strong>{sessionHistory?.hasMore ? "已加载历史中没有匹配的归档会话" : "没有匹配的归档会话"}</strong>
          <span>尝试更换关键词或范围。</span>
        </div>
      ) : (
        <ul className="archived-settings__list" aria-label={selectionMode ? "选择已归档会话" : "已归档会话列表"}>
          {visible.map((entry) => {
            const busy = busyIds.has(entry.sessionId);
            const selected = selectedIds.has(entry.sessionId);
            return (
              <li
                className={`archived-settings__item${selectionMode ? " archived-settings__item--selecting" : ""}${selected ? " archived-settings__item--selected" : ""}`}
                key={entry.sessionId}
              >
                {selectionMode && (
                  <label className="archived-settings__item-select">
                    <input
                      type="checkbox"
                      checked={selected}
                      onChange={() => toggleSelected(entry.sessionId)}
                      disabled={bulkBusy}
                      aria-label={`选择 ${entry.title}`}
                    />
                  </label>
                )}
                <div className="archived-settings__item-icon" aria-hidden="true">
                  {entry.projectId ? <FolderKanban size={18} /> : <MessageSquare size={18} />}
                </div>
                <div className="archived-settings__item-content">
                  <strong className="archived-settings__item-title" title={entry.title}>{entry.title}</strong>
                  <span className="archived-settings__item-meta">
                    {entry.projectName ? `${entry.projectName} · ${entry.relation}` : "独立任务"}
                    {entry.status ? ` · ${STATUS_LABELS[entry.status] ?? entry.status}` : ""}
                  </span>
                  <span className="archived-settings__item-time">{formatRecentActivity(entry.updatedAt)}</span>
                </div>
                {!selectionMode && <div className="archived-settings__item-actions">
                  <MaiaButton variant="secondary" type="button" className="settings-btn" disabled={busy || bulkBusy}
                    aria-label={`备份此对话 ${entry.title}`}
                    onClick={() => openWorkBackup({ mode: "export", sessionIds: [entry.sessionId] })}>
                    <Download size={14} aria-hidden="true" />备份此对话
                  </MaiaButton>
                  <MaiaButton variant="default"
                    type="button"
                    className="settings-btn settings-btn--primary"
                    onClick={() => void restore(entry, true)}
                    disabled={busy || bulkBusy || !onRestoreSession || !onOpenSession}
                  >
                    {busy ? <Loader2 size={14} className="archive-spin" /> : <ArchiveRestore size={14} />}
                    恢复并打开
                  </MaiaButton>
                  <MaiaButton variant="secondary"
                    type="button"
                    className="settings-btn"
                    onClick={() => void restore(entry, false)}
                    disabled={busy || bulkBusy || !onRestoreSession}
                  >
                    仅恢复
                  </MaiaButton>
                  <MaiaButton variant="destructive" size="sm"
                    type="button"
                    className="settings-btn settings-btn--ghost settings-btn--danger settings-btn--compact settings-btn--icon-only archived-settings__delete"
                    aria-label={`永久删除 ${entry.title}`}
                    title="永久删除"
                    onClick={() => requestDelete(entry)}
                    disabled={busy || bulkBusy || !onDeleteSession}
                  >
                    <Trash2 size={16} />
                  </MaiaButton>
                </div>}
              </li>
            );
          })}
        </ul>
      )}
      {sessionHistory?.hasMore && (
        <MaiaButton variant="secondary" type="button" className="settings-btn" disabled={sessionHistory.loading || bulkBusy}
          onClick={sessionHistory.loadMore}>
          {sessionHistory.loading ? "正在加载历史…" : "加载更多历史"}
        </MaiaButton>
      )}
      {sessionHistory?.incomplete && <p role="status">部分历史暂未列出，可刷新历史后重试。</p>}
      {sessionHistory?.incomplete && (
        <MaiaButton variant="secondary" type="button" className="settings-btn" disabled={sessionHistory.loading} onClick={sessionHistory.refresh}>刷新历史</MaiaButton>
      )}
      {dialog}
    </SettingsSection>
  );
}
