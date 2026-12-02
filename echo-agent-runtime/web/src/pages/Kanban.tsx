import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useSearchParams } from "react-router";
import {
  DndContext,
  DragEndEvent,
  DragStartEvent,
  closestCenter,
  useDroppable,
  useDraggable,
  useSensor,
  useSensors,
  PointerSensor,
  KeyboardSensor,
} from "@dnd-kit/core";
import {
  useKanbanStore,
  PRIMARY_COLUMNS,
  ARCHIVED_COLUMNS,
  statusMeta,
  isDefaultBoard,
  TaskCard,
  canTransition,
} from "../stores/kanban";
import { useWsSubscribe } from "../hooks/use-ws";
import { useApi } from "../hooks/use-api";
import { useIsAdmin } from "../stores/capabilities";
import { toast } from "../stores/toast";
import { TaskDetailDrawer } from "../components/TaskDetailDrawer";
import i18n from "../i18n";
import { Plus, X, RotateCcw, Check, Undo2, Play } from "lucide-react";

export function Kanban() {
  const { t } = useTranslation(["kanban", "common"]);
  const {
    tasks, loading, loaded, fetchError, fetchTasks, transitionTask, createTask, upsertTask, setLinkedTask,
  } = useKanbanStore();
  const [newTitle, setNewTitle] = useState("");
  const [creating, setCreating] = useState(false);
  const creatingRef = useRef(false);
  const [showArchived, setShowArchived] = useState(false);
  const [draggingFrom, setDraggingFrom] = useState<string | null>(null);
  const [params, setParams] = useSearchParams();
  const detailId = params.get("task");
  const setDetailId = (id: string | null) => setParams(current => {
    const next = new URLSearchParams(current);
    if (id) next.set("task", id);
    else next.delete("task");
    return next;
  }, { replace: true });
  // Board writes (create / transition / retry / delete) are admin-guarded
  // server-side: creating a task enqueues agent work, and a transition can
  // interrupt a running turn. Probe the scope so a read-only token sees a
  // read-only board instead of controls that answer 403 on every drag.
  // null = still probing, treated as allowed to avoid a disabled flash.
  const isAdmin = useIsAdmin();
  const canWrite = isAdmin !== false;

  // 键盘可拖拽:此前只配了默认(鼠标)传感器,键盘用户完全无法移动任务。
  // PointerSensor 设 8px 激活距离,避免“点击查看详情”被误判成拖拽。
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 8 } }),
    useSensor(KeyboardSensor),
  );

  useEffect(() => { void fetchTasks(); }, [fetchTasks]);
  useEffect(() => {
    setLinkedTask(detailId);
    return () => setLinkedTask(null);
  }, [detailId, setLinkedTask]);

  const boardTasks = tasks.filter(isDefaultBoard);
  const detailTask = detailId ? tasks.find(task => task.id === detailId) : undefined;
  const linkedPath = detailId && (!detailTask || !isDefaultBoard(detailTask))
    ? `/tasks/${encodeURIComponent(detailId)}` : null;
  const linkedTask = useApi<{ task: TaskCard }>(linkedPath, false);
  const linkedRecord = linkedTask.data?.task;
  useEffect(() => {
    if (linkedRecord && linkedRecord.id === detailId) upsertTask(linkedRecord);
  }, [detailId, linkedRecord, upsertTask]);

  useWsSubscribe(
    ["tasks"],
    (ev) => {
      const task = ev.payload as TaskCard;
      if (task?.id) upsertTask(task);
    },
    ["task_created", "task_transitioned", "task_updated"],
    () => {
      void fetchTasks();
      if (linkedPath) void linkedTask.refetch();
    },
  );

  const columns = useMemo(
    () => (showArchived ? [...PRIMARY_COLUMNS, ...ARCHIVED_COLUMNS] : [...PRIMARY_COLUMNS]),
    [showArchived],
  );

  const handleDragStart = (event: DragStartEvent) => {
    const task = tasks.find((t) => t.id === event.active.id);
    setDraggingFrom(task ? task.status : null);
  };

  const handleDragEnd = (event: DragEndEvent) => {
    setDraggingFrom(null);
    const { active, over } = event;
    if (!over) return;
    // A read-scope token cannot transition a task. Say so once instead of
    // optimistically moving the card and snapping it back on the 403.
    if (!canWrite) {
      toast.info(i18n.t("common:adminOnly"));
      return;
    }
    const targetColumn = over.id as string;
    const taskId = active.id as string;
    const task = tasks.find((t) => t.id === taskId);
    if (!task || task.status === targetColumn) return;
    // 非法流转不发请求,但要解释原因:此前静默弹回原位,对不熟悉状态机的用户看起来
    // 就是“拖拽坏了”。列高亮只在拖拽过程中可见,松手那一刻需要一条文字说明。
    if (!canTransition(task.status, targetColumn)) {
      const from = statusMeta(task.status);
      const to = statusMeta(targetColumn);
      toast.info(
        i18n.t("kanban:toast.invalidTransition", {
          from: from.label,
          to: to.label,
          hint: to.hint,
        }),
      );
      return;
    }
    void transitionTask(taskId, targetColumn).catch(() => {});
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTitle.trim() || creatingRef.current) return;
    creatingRef.current = true;
    setCreating(true);
    // 仅在创建成功后清空输入:失败时保留用户已输入的标题,避免网络/后端错误吞掉输入。
    try {
      const ok = await createTask(newTitle.trim());
      if (ok) setNewTitle("");
    } finally {
      creatingRef.current = false;
      setCreating(false);
    }
  };

  // 只有首屏(还没成功拉取过)才整页显示加载态。此前 loading 一置位就 return,
  // 会卸载整个 DndContext——任何一次 refetch 都让看板闪一下,拖拽状态也随之丢失。
  return (
    <div className="h-full flex flex-col">
      {!loaded && loading && <div className="p-8 text-center text-gray-500">{t("loading")}</div>}
      {!loaded && !loading && fetchError && <div className="p-8 text-center space-y-3">
        <p className="text-red-600 text-sm">{fetchError}</p>
        <button onClick={fetchTasks} className="text-blue-600 hover:underline text-sm">{t("common:retry")}</button>
      </div>}
      {(loaded || (!loading && !fetchError)) && <>
        <form onSubmit={handleCreate} className="flex gap-2 mb-2">
          <input
            value={newTitle}
            onChange={(e) => setNewTitle(e.target.value)}
            placeholder={t("newPlaceholder")}
            disabled={!canWrite || creating}
            className="border rounded px-3 py-1.5 flex-1 disabled:bg-gray-100 disabled:cursor-not-allowed"
          />
          <button
            type="submit"
            disabled={!canWrite || creating}
            aria-busy={creating}
            title={canWrite ? undefined : t("common:adminOnly")}
            className="bg-blue-600 text-white px-3 py-1.5 rounded flex items-center gap-1 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <Plus size={16} /> {t(creating ? "creating" : "create")}
          </button>
        </form>

        {!canWrite && (
          <div className="bg-amber-50 text-amber-700 rounded-lg px-4 py-2 text-sm mb-2">
            {t("common:adminOnly")}
          </div>
        )}

        <div className="flex items-center justify-between mb-3 text-xs text-gray-500">
          <span>{t("autoClaimHint")}</span>
          <label className="flex items-center gap-1 cursor-pointer select-none">
            <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} />
            {t("showArchived")}
          </label>
        </div>

        <DndContext sensors={sensors} collisionDetection={closestCenter} onDragStart={handleDragStart} onDragEnd={handleDragEnd}>
          <div className="flex gap-3 flex-1 overflow-x-auto">
            {columns.map((col) => (
              <KanbanColumn
                key={col}
                status={col}
                tasks={boardTasks.filter((t) => t.status === col)}
                draggingFrom={draggingFrom}
                onOpenDetail={setDetailId}
              />
            ))}
          </div>
        </DndContext>
      </>}

      {detailTask && <TaskDetailDrawer key={detailTask.id} task={detailTask} onClose={() => setDetailId(null)} />}
      {detailId && !detailTask && <div className="mt-2 flex gap-2 text-sm">
        <span role="status">{t(linkedTask.error ? "detail.linkUnavailable" : "detail.linkLoading")}</span>
        {linkedTask.error && <button onClick={() => void linkedTask.refetch()} className="text-blue-700 hover:underline">
          {t("common:retry")}
        </button>}
        <button onClick={() => setDetailId(null)} className="text-gray-700 hover:underline">{t("common:cancel")}</button>
      </div>}
    </div>
  );
}

function KanbanColumn({
  status,
  tasks,
  draggingFrom,
  onOpenDetail,
}: {
  status: string;
  tasks: TaskCard[];
  draggingFrom: string | null;
  onOpenDetail: (id: string) => void;
}) {
  const { setNodeRef, isOver } = useDroppable({ id: status });
  const { t } = useTranslation("kanban");
  const meta = statusMeta(status);

  // 拖拽中:高亮合法落点、灰化非法列,给出“能不能放这里”的即时反馈。
  const isValidTarget = draggingFrom !== null && draggingFrom !== status && canTransition(draggingFrom, status);
  const isInvalidTarget = draggingFrom !== null && draggingFrom !== status && !isValidTarget;

  // 列内按优先级降序(priority 大在前),同级按创建时间。
  const sorted = useMemo(
    () =>
      [...tasks].sort(
        (a, b) => b.priority - a.priority || a.created_at.localeCompare(b.created_at),
      ),
    [tasks],
  );

  let bg = "bg-gray-100";
  if (isOver && isValidTarget) bg = "bg-blue-50 ring-2 ring-blue-300";
  else if (isValidTarget) bg = "bg-blue-50/50";
  else if (isInvalidTarget) bg = "bg-gray-100 opacity-40";

  return (
    <div
      ref={setNodeRef}
      className={`flex-shrink-0 w-64 rounded-lg p-2 flex flex-col transition-colors ${bg}`}
    >
      <div className="font-semibold text-sm mb-2 flex items-center gap-2" title={meta.hint}>
        {meta.label}
        <span className={`text-xs rounded-full px-2 ${meta.chip}`}>{tasks.length}</span>
      </div>
      <div className="flex-1 space-y-2 overflow-y-auto">
        {sorted.length === 0 && <div className="text-xs text-gray-400 py-2 text-center">{t("emptyColumn")}</div>}
        {sorted.map((task) => (
          <KanbanCard key={task.id} task={task} onOpenDetail={onOpenDetail} />
        ))}
      </div>
    </div>
  );
}

function useCardActions(task: TaskCard) {
  const { transitionTask, retryTask } = useKanbanStore();

  const run = async (to: string, okMsg: string) => {
    try {
      await transitionTask(task.id, to);
      toast.success(okMsg);
    } catch {
      // The store has reconciled the optimistic update and reported the error.
    }
  };

  // 重试走专用 retry 端点(递增 retry_count + 校验 max_retries),不走通用 transition。
  const doRetry = async () => {
    try {
      await retryTask(task.id);
      toast.success(i18n.t("kanban:toast.requeued"));
    } catch {
      // The store has reconciled the optimistic update and reported the error.
    }
  };

  return {
    start: () => run("queued", i18n.t("kanban:toast.queued")),
    cancel: () => run("cancelled", i18n.t("kanban:toast.cancelled")),
    retry: doRetry,
    approve: () => run("success", i18n.t("kanban:toast.approved")),
    reject: () => run("queued", i18n.t("kanban:toast.rejected")),
  };
}

function KanbanCard({ task, onOpenDetail }: { task: TaskCard; onOpenDetail: (id: string) => void }) {
  const { t } = useTranslation("kanban");
  const { attributes, listeners, setNodeRef, transform, isDragging } = useDraggable({ id: task.id });
  const actions = useCardActions(task);
  // Same server-side admin guard as the board's other writes. Read here rather
  // than threaded down from Kanban: it is a store selector, so both components
  // observe the same probed value.
  const canWrite = useIsAdmin() !== false;

  const style = transform
    ? { transform: `translate(${transform.x}px, ${transform.y}px)` }
    : undefined;

  // 卡片上展示的可用操作,依状态而定。只读令牌下全部禁用。
  const canStart = canWrite && task.status === "pending"; // 收件箱任务显式排队 → 触发 dispatcher 执行
  const canCancel = canWrite && ["pending", "queued", "running", "blocked", "suspended"].includes(task.status);
  const canRetry = canWrite && task.status === "failed";
  const inReview = canWrite && task.status === "review";

  const detail =
    task.status === "failed"
      ? task.error
      : task.status === "blocked"
        ? task.blocked_reason
        : task.status === "review"
          ? task.review_summary
          : "";

  return (
    <div
      ref={setNodeRef}
      style={style}
      className={`group bg-white rounded-md border p-3 shadow-sm ${isDragging ? "opacity-50" : ""}`}
    >
      {/* 拖拽把手区域:标题栏可拖,操作按钮不带 listeners 以免误触发拖拽。
          同一区域点击(未达 8px 拖拽阈值)打开详情抽屉——卡片上只能放两行截断文本,
          description 与执行结果 result 需要一个完整的查看入口。 */}
      <div
        {...listeners}
        {...attributes}
        role="button"
        tabIndex={0}
        aria-label={t("detail.openAria", { title: task.title })}
        onClick={() => onOpenDetail(task.id)}
        onKeyDown={(e) => {
          // Enter 打开详情;空格留给 dnd-kit 的键盘拖拽,不要抢。
          if (e.key === "Enter") {
            e.preventDefault();
            onOpenDetail(task.id);
          }
        }}
        className="cursor-grab active:cursor-grabbing text-left w-full"
      >
        <div className="flex items-start justify-between gap-2">
          <div className="text-sm font-medium flex-1 min-w-0 break-words [overflow-wrap:anywhere]">{task.title}</div>
          <span className="text-[10px] text-gray-400 shrink-0 mt-0.5" title={t("priorityTitle")}>P{task.priority}</span>
        </div>
        {detail && <div className="text-xs text-gray-500 mt-1 line-clamp-2">{detail}</div>}
        {task.assignee && <div className="text-xs text-gray-500 mt-1">@{task.assignee}</div>}
        {task.labels.length > 0 && (
          <div className="flex gap-1 mt-1 flex-wrap">
            {task.labels.map((l) => (
              <span key={l} className="text-xs bg-blue-100 text-blue-700 px-1.5 rounded">{l}</span>
            ))}
          </div>
        )}
        {task.status === "failed" && task.retry_count > 0 && (
          <div className="text-[10px] text-gray-400 mt-1">{t("retried", { count: task.retry_count, max: task.max_retries })}</div>
        )}
      </div>

      {/* 鼠标、键盘聚焦、触屏都能到达操作条。 */}
      <div className="flex gap-1 mt-2 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100 transition-opacity">
        {canStart && (
          <button onClick={actions.start} aria-label={t("action.start")} className="p-1 hover:bg-blue-50 rounded text-blue-600" title={t("action.start")}>
            <Play size={14} />
          </button>
        )}
        {inReview && (
          <>
            <button onClick={actions.approve} aria-label={t("action.approve")} className="p-1 hover:bg-green-50 rounded text-green-600" title={t("action.approve")}>
              <Check size={14} />
            </button>
            <button onClick={actions.reject} aria-label={t("action.reject")} className="p-1 hover:bg-gray-100 rounded text-gray-500" title={t("action.reject")}>
              <Undo2 size={14} />
            </button>
          </>
        )}
        {canRetry && (
          <button onClick={actions.retry} aria-label={t("action.retry")} className="p-1 hover:bg-blue-50 rounded text-blue-600" title={t("action.retry")}>
            <RotateCcw size={14} />
          </button>
        )}
        {canCancel && (
          <button onClick={actions.cancel} aria-label={t("action.cancel")} className="p-1 hover:bg-red-50 rounded text-red-500" title={t("action.cancel")}>
            <X size={14} />
          </button>
        )}
      </div>
    </div>
  );
}
