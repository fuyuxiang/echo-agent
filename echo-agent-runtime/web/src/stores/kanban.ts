import { create } from "zustand";
import { apiFetch } from "../lib/api";
import { toast } from "./toast";
import i18n from "../i18n";
import { useAuthStore } from "./auth";

export interface TaskCard {
  id: string;
  title: string;
  description: string;
  status: string;
  priority: number;
  labels: string[];
  assignee: string;
  source: string;
  session_id: string;
  board_id?: string;
  blocked_reason: string;
  review_summary: string;
  result: string;
  error: string;
  retry_count: number;
  max_retries: number;
  created_at: string;
  updated_at: string;
  metadata?: Record<string, unknown>;
  version?: number;
  dispatch_after_ms?: number;
}

export function isDefaultBoard(task: TaskCard): boolean {
  return !task.board_id || task.board_id === "default";
}

export function compareTaskRevision(a: TaskCard, b: TaskCard): number {
  if (a.version !== undefined && b.version !== undefined) return a.version - b.version;
  return a.updated_at.localeCompare(b.updated_at);
}

export function pendingTaskQuestion(task: TaskCard): { id: string; options?: unknown[] } | null {
  const question = task.metadata?._clarification as { id?: string; channel?: string; options?: unknown[] } | undefined;
  if (task.status !== "blocked" || task.metadata?._awaiting_clarification !== true
      || question?.channel !== "task" || typeof question.id !== "string") return null;
  return { id: question.id, options: question.options };
}

// 状态元数据:名称 + 配色 + 一句说明。覆盖后端全部 9 个状态(models.py TaskStatus)。
// 界面一律读这里,避免再出现英文状态直出与中英混杂。
export interface StatusMeta {
  label: string;
  hint: string;
  chip: string; // 列标题计数/卡片角标配色
}

// 配色留在代码里(与文案无关);label/hint 运行时按当前语言取。
const STATUS_CHIP: Record<string, string> = {
  pending: "bg-gray-200 text-gray-600",
  queued: "bg-blue-100 text-blue-700",
  running: "bg-indigo-100 text-indigo-700",
  blocked: "bg-orange-100 text-orange-700",
  review: "bg-purple-100 text-purple-700",
  success: "bg-green-100 text-green-700",
  failed: "bg-red-100 text-red-700",
  cancelled: "bg-gray-200 text-gray-500",
  suspended: "bg-yellow-100 text-yellow-700",
};

export function statusMeta(status: string): StatusMeta {
  return {
    label: i18n.t(`kanban:status.${status}.label`, { defaultValue: status }),
    hint: i18n.t(`kanban:status.${status}.hint`, { defaultValue: "" }),
    chip: STATUS_CHIP[status] ?? "bg-gray-200",
  };
}

export function statusLabel(status: string): string {
  return statusMeta(status).label;
}

// 常驻列:失败也常驻(需要人工重试),不再让失败任务从看板消失。
export const PRIMARY_COLUMNS = [
  "pending",
  "queued",
  "running",
  "blocked",
  "review",
  "success",
  "failed",
] as const;

// 归档列:默认隐藏,顶部开关打开后追加。用户主动取消/挂起的任务不必长期占位。
export const ARCHIVED_COLUMNS = ["cancelled", "suspended"] as const;

// 前端镜像后端状态机(models.py VALID_TASK_TRANSITIONS),用于拖拽时判定合法目标列:
// 高亮可落列、忽略非法拖拽,避免"拖了就报错"。后端仍是唯一权威校验。
// 注意:进入 running 是 dispatcher 的专属职责(它同时投递执行事件),手动/拖拽转入
// running 只会产生没有执行者的"幽灵 running",后端已在 transition 接口拒绝,这里也
// 一并移除 *→running 落点,避免拖拽给出会被后端打回的假可落提示。
export const VALID_TRANSITIONS: Record<string, string[]> = {
  pending: ["queued", "cancelled"],
  queued: ["cancelled"],
  running: ["review", "blocked", "failed", "suspended", "cancelled"],
  blocked: ["queued", "cancelled"],
  review: ["success", "queued", "cancelled"],
  suspended: ["queued", "cancelled"],
  failed: ["queued"],
  success: [],
  cancelled: [],
};

export function canTransition(from: string, to: string): boolean {
  return (VALID_TRANSITIONS[from] ?? []).includes(to);
}

interface KanbanState {
  tasks: TaskCard[];
  loading: boolean;
  /** true 表示已成功拉取过一次;用于区分”首屏加载”与”刷新中”。 */
  loaded: boolean;
  /** 首次加载失败时的错误信息，用于持久渲染错误 + 重试。 */
  fetchError: string | null;
  /** Local changes made while a board snapshot is in flight. */
  dirtyIds: Set<string>;
  linkedTaskId: string | null;
  setLinkedTask: (id: string | null) => void;
  fetchTasks: () => Promise<void>;
  transitionTask: (id: string, to: string) => Promise<void>;
  retryTask: (id: string) => Promise<void>;
  createTask: (title: string, description?: string) => Promise<boolean>;
  editTask: (id: string, fields: EditableTaskFields) => Promise<boolean>;
  setOptimisticStatus: (id: string, status: string) => () => void;
  upsertTask: (task: TaskCard) => void;
}

/**
 * 可编辑字段,与 PUT /tasks/{id} 的 allowed 白名单对齐(tasks.py update_task)。
 * 状态不在其中:状态只能走 transition/retry,那里有状态机校验。
 */
export type EditableTaskFields = Partial<
  Pick<TaskCard, "title" | "description" | "priority" | "labels" | "assignee">
>;

function mergeSnapshot(
  local: TaskCard[],
  snapshot: TaskCard[],
  idsAtRequestStart: Set<string>,
  dirtyIds: Set<string>,
): TaskCard[] {
  const inSnapshot = new Set(snapshot.map((t) => t.id));
  const localById = new Map(local.map((t) => [t.id, t]));
  const authoritative = snapshot.map((t) => {
    const current = localById.get(t.id);
    if (!current) return t;
    const order = compareTaskRevision(current, t);
    return order > 0 || (order === 0 && dirtyIds.has(t.id)) ? current : t;
  });
  // The default board response only covers its own tasks. It may also predate
  // tasks that were added to the store while the request was in flight.
  const arrivedDuringRequest = local.filter(
    (t) => !inSnapshot.has(t.id) && (!isDefaultBoard(t) || !idsAtRequestStart.has(t.id)),
  );
  return [...authoritative, ...arrivedDuringRequest];
}

let fetchGeneration = 0;
const confirmedTaskByOptimisticRecord = new WeakMap<TaskCard, TaskCard>();

export const useKanbanStore = create<KanbanState>((set, get) => ({
  tasks: [],
  loading: false,
  loaded: false,
  fetchError: null,
  dirtyIds: new Set<string>(),
  linkedTaskId: null,

  setLinkedTask: (id) => {
    set(s => s.linkedTaskId === id ? s : {
      linkedTaskId: id,
      tasks: s.tasks.filter(task => isDefaultBoard(task) || task.id === id),
    });
  },

  fetchTasks: async () => {
    const generation = ++fetchGeneration;
    const idsAtRequestStart = new Set(get().tasks.map((t) => t.id));
    set({ loading: true, dirtyIds: new Set<string>(), fetchError: null });
    try {
      const data = await apiFetch<{ tasks: TaskCard[] }>("/tasks?board_id=default");
      if (generation !== fetchGeneration) return;
      set((s) => ({
        tasks: mergeSnapshot(s.tasks, data.tasks ?? [], idsAtRequestStart, s.dirtyIds),
        loaded: true,
      }));
    } catch (e) {
      if (generation !== fetchGeneration || (e instanceof DOMException && e.name === "AbortError")) return;
      const msg = e instanceof Error ? e.message : String(e);
      toast.error(i18n.t("kanban:toast.loadFailed", { error: msg }));
      set({ fetchError: msg });
    } finally {
      if (generation === fetchGeneration) set({ loading: false });
    }
  },

  transitionTask: async (id, to) => {
    const rollback = get().setOptimisticStatus(id, to);
    try {
      const data = await apiFetch<{ task: TaskCard }>(`/tasks/${id}/transition`, {
        method: "POST",
        body: JSON.stringify({ to }),
      });
      get().upsertTask(data.task);
    } catch (e) {
      rollback();
      if (!(e instanceof DOMException && e.name === "AbortError")) {
        toast.error(i18n.t("kanban:toast.transitionFailed", { error: e instanceof Error ? e.message : String(e) }));
      }
      throw e;
    }
  },

  retryTask: async (id) => {
    // 重试走专用端点(manager.retry):递增 retry_count 且校验 max_retries。
    // 不能走通用 transition(failed→queued),那会绕过计数与上限,任务可被无限重试。
    const rollback = get().setOptimisticStatus(id, "queued");
    try {
      const data = await apiFetch<{ task: TaskCard }>(`/tasks/${id}/retry`, {
        method: "POST",
      });
      get().upsertTask(data.task);
    } catch (e) {
      rollback();
      if (!(e instanceof DOMException && e.name === "AbortError")) {
        toast.error(i18n.t("kanban:toast.retryFailed", { error: e instanceof Error ? e.message : String(e) }));
      }
      throw e;
    }
  },

  createTask: async (title, description = "") => {
    // 返回成功布尔值:创建失败(网络/后端)时调用方据此保留用户输入,不清空标题框。
    try {
      const data = await apiFetch<{ task: TaskCard }>("/tasks", {
        method: "POST",
        body: JSON.stringify({ title, description, source: "human" }),
      });
      get().upsertTask(data.task);
      return true;
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") return false;
      toast.error(i18n.t("kanban:toast.createFailed", { error: e instanceof Error ? e.message : String(e) }));
      return false;
    }
  },

  editTask: async (id, fields) => {
    // PUT /tasks/{id}:改标题/描述/优先级/负责人/标签。此前看板完全没有编辑入口——
    // 一个标题打错字的任务只能取消重建,而重建会丢掉 result/重试计数与工作流关联。
    // 与 createTask 同样返回布尔值,失败时调用方保留表单内容而不是清空。
    try {
      const data = await apiFetch<{ task: TaskCard }>(`/tasks/${id}`, {
        method: "PUT",
        body: JSON.stringify(fields),
      });
      get().upsertTask(data.task);
      return true;
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") return false;
      toast.error(i18n.t("kanban:toast.updateFailed", { error: e instanceof Error ? e.message : String(e) }));
      return false;
    }
  },

  setOptimisticStatus: (id, status) => {
    const previous = get().tasks.find(task => task.id === id);
    if (!previous || previous.status === status) return () => {};
    const optimistic = { ...previous, status };
    // A second action may start before the first response arrives. Both can
    // fail, so the rollback base must be the last confirmed record.
    const confirmed = confirmedTaskByOptimisticRecord.get(previous) ?? previous;
    confirmedTaskByOptimisticRecord.set(optimistic, confirmed);
    const replace = (from: TaskCard, to: TaskCard) => set(s => s.tasks.includes(from) ? {
      tasks: s.tasks.map(task => task === from ? to : task),
      dirtyIds: new Set(s.dirtyIds).add(id),
    } : s);
    replace(previous, optimistic);
    // A newer server record may have arrived while the mutation was pending.
    return () => replace(optimistic, confirmed);
  },

  upsertTask: (task) => {
    set(s => {
      if (!isDefaultBoard(task) && s.linkedTaskId !== task.id) return s;
      const current = s.tasks.find(t => t.id === task.id);
      if (current) {
        const order = compareTaskRevision(task, current);
        if (order < 0 || (order === 0 && task.version !== undefined && current.version !== undefined)) return s;
      }
      return {
        tasks: current ? s.tasks.map(t => t === current ? task : t) : [...s.tasks, task],
        dirtyIds: new Set(s.dirtyIds).add(task.id),
      };
    });
  },
}));

// This store outlives routed pages. Expire both its snapshot and any older
// fetch when credentials change, even if the next request is slow or fails.
useAuthStore.subscribe((state, previous) => {
  if (state.generation === previous.generation && state.token === previous.token) return;
  fetchGeneration += 1;
  useKanbanStore.setState({ tasks: [], loaded: false, loading: false, fetchError: null, dirtyIds: new Set() });
});
