import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { X, Pencil, Ban, Play, RotateCcw, Check, Undo2 } from "lucide-react";
import { relativeTime, fullTimestamp } from "../lib/datetime";
import { statusMeta, useKanbanStore, canTransition, pendingTaskQuestion, type TaskCard } from "../stores/kanban";
import { useIsAdmin } from "../stores/capabilities";
import { useConfirm } from "../components/ConfirmDialog";
import { toast, runMutation } from "../stores/toast";
import { apiFetch } from "../lib/api";

/**
 * Right-hand drawer with a task's full record, plus the edit and cancel paths.
 *
 * Uses the store's live task record (updated via WS) passed as the `task` prop.
 */
export function TaskDetailDrawer({ task, onClose }: { task: TaskCard; onClose: () => void }) {
  const { t } = useTranslation(["kanban", "common"]);
  const { editTask, transitionTask, retryTask, upsertTask } = useKanbanStore();
  const confirm = useConfirm();
  const canWrite = useIsAdmin() !== false;
  const detail = task;
  const meta = statusMeta(detail.status);

  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [answer, setAnswer] = useState("");
  const question = pendingTaskQuestion(detail);
  const choices = Array.isArray(question?.options) ? question.options.flatMap(option => {
    if (typeof option === "string") return [{ label: option, answer: option }];
    if (option && typeof option === "object" && "value" in option && option.value != null) {
      const value = String(option.value);
      const description = "description" in option ? String(option.description ?? "") : "";
      return [{ label: description ? `${value} — ${description}` : value, answer: value }];
    }
    return [];
  }) : [];
  useEffect(() => setAnswer(""), [detail.id, question?.id]);
  const submitAnswer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!answer.trim() || actionBusy || !question) return;
    setActionBusy(true);
    await runMutation(async () => {
      const result = await apiFetch<{ task: TaskCard }>(`/tasks/${encodeURIComponent(detail.id)}/clarification`, {
        method: "POST", body: JSON.stringify({ question_id: question.id, answer: answer.trim() }),
      });
      upsertTask(result.task);
      setAnswer("");
    }, { success: t("detail.answerQueued"), error: t("detail.answerFailed") });
    setActionBusy(false);
  };
  const [form, setForm] = useState({
    title: detail.title,
    description: detail.description,
    priority: String(detail.priority),
    assignee: detail.assignee,
    labels: (detail.labels ?? []).join(", "),
  });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const startEdit = () => {
    // Seed from the authoritative record at the moment the user opens the form,
    // not at mount: the fetch (or a WS push) may have landed since.
    setForm({
      title: detail.title,
      description: detail.description,
      priority: String(detail.priority),
      assignee: detail.assignee,
      labels: (detail.labels ?? []).join(", "),
    });
    setEditing(true);
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.title.trim()) return; // title is required server-side too
    // Clamp rather than reject: the backend takes any int, but the board's
    // sort and the 0-9 label only make sense inside that range.
    const parsed = Number.parseInt(form.priority, 10);
    const priority = Number.isNaN(parsed) ? detail.priority : Math.min(9, Math.max(0, parsed));
    setSaving(true);
    const ok = await editTask(detail.id, {
      title: form.title.trim(),
      description: form.description,
      priority,
      assignee: form.assignee.trim(),
      labels: form.labels.split(",").map((l) => l.trim()).filter(Boolean),
    });
    setSaving(false);
    if (ok) {
      setEditing(false);
      toast.success(t("toast.updated"));
    }
  };

  // DELETE /tasks/{id} is an alias for cancel (manager.cancel → CANCELLED), not
  // a hard delete, so this is worded and gated as a cancel: same state-machine
  // rule the board's drag uses, and it goes through transitionTask so a running
  // task's turn is interrupted the same way.
  const canCancel = canTransition(detail.status, "cancelled");

  const runTransition = async (status: string, success: string) => {
    setActionBusy(true);
    try {
      await transitionTask(detail.id, status);
      toast.success(success);
    } catch {
      // The store has reconciled the optimistic update and reported the error.
    } finally {
      setActionBusy(false);
    }
  };

  const runRetry = async () => {
    setActionBusy(true);
    try {
      await retryTask(detail.id);
      toast.success(t("toast.requeued"));
    } catch {
      // The store has reconciled the optimistic update and reported the error.
    } finally {
      setActionBusy(false);
    }
  };

  const doCancel = async () => {
    const confirmed = await confirm({
      title: t("detail.cancelConfirmTitle"),
      message: t("detail.cancelConfirmMessage", { title: detail.title }),
      confirmLabel: t("action.cancel"),
      destructive: true,
    });
    if (!confirmed) return;
    setActionBusy(true);
    try {
      await transitionTask(detail.id, "cancelled");
      toast.success(t("toast.cancelled"));
      onClose();
    } catch {
      // The store has reconciled the optimistic update and reported the error.
    } finally {
      setActionBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-40 flex justify-end bg-black/20" onClick={onClose}>
      <aside
        role="dialog"
        aria-modal="true"
        aria-labelledby="task-detail-title"
        className="bg-white w-full max-w-md h-full overflow-y-auto shadow-xl p-5 space-y-4"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <h2 id="task-detail-title" className="font-semibold text-base flex-1 min-w-0 break-words [overflow-wrap:anywhere]">{detail.title}</h2>
          <div className="flex items-center gap-1 shrink-0">
            {!editing && canWrite && (
              <button
                onClick={startEdit}
                aria-label={t("detail.editAria", { title: detail.title })}
                title={t("detail.edit")}
                className="p-1 rounded hover:bg-gray-100"
              >
                <Pencil size={16} />
              </button>
            )}
            {canCancel && canWrite && (
              <button
                onClick={doCancel}
                disabled={actionBusy}
                aria-label={t("detail.cancelTask")}
                title={t("detail.cancelTask")}
                className="p-1 rounded text-red-500 hover:bg-red-50"
              >
                <Ban size={16} />
              </button>
            )}
            <button
              onClick={onClose}
              aria-label={t("common:close")}
              className="p-1 rounded hover:bg-gray-100"
            >
              <X size={18} />
            </button>
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap text-xs">
          <span className={`px-2 py-0.5 rounded-full ${meta.chip}`}>{meta.label}</span>
          <span className="text-gray-500">P{detail.priority}</span>
          {detail.assignee && <span className="text-gray-500">@{detail.assignee}</span>}
          {detail.labels?.map((l) => (
            <span key={l} className="bg-blue-100 text-blue-700 px-1.5 rounded">{l}</span>
          ))}
          {detail.session_id && canWrite && (
            <Link className="text-blue-700 hover:underline"
              to={`/sessions?session=${encodeURIComponent(detail.session_id)}&task=${encodeURIComponent(detail.id)}`}>
              {t("detail.viewRun")}
            </Link>
          )}
        </div>

        {!editing && canWrite && ["pending", "failed", "review"].includes(detail.status) && (
          <div className="flex flex-wrap gap-2 border-y py-3">
            {canTransition(detail.status, "queued") && detail.status === "pending" &&
              <ActionButton icon={<Play size={14} />} label={t("action.start")} disabled={actionBusy}
                onClick={() => runTransition("queued", t("toast.queued"))} />}
            {detail.status === "failed" &&
              <ActionButton icon={<RotateCcw size={14} />} label={t("action.retry")} disabled={actionBusy}
                onClick={runRetry} />}
            {detail.status === "review" && <>
              <ActionButton icon={<Check size={14} />} label={t("action.approve")} disabled={actionBusy}
                onClick={() => runTransition("success", t("toast.approved"))} tone="success" />
              <ActionButton icon={<Undo2 size={14} />} label={t("action.reject")} disabled={actionBusy}
                onClick={() => runTransition("queued", t("toast.rejected"))} />
            </>}
          </div>
        )}

        {editing ? (
          <form onSubmit={save} className="space-y-2 border rounded p-3">
            {detail.status === "running" && <p className="text-xs text-gray-600">{t("detail.runningEditHint")}</p>}
            <label className="block text-xs text-gray-500">
              {t("detail.titleField")}
              <input
                value={form.title}
                onChange={(e) => setForm({ ...form, title: e.target.value })}
                className="mt-1 border rounded px-2 py-1 w-full text-sm text-gray-800"
              />
            </label>
            <label className="block text-xs text-gray-500">
              {t("detail.description")}
              <textarea
                value={form.description}
                onChange={(e) => setForm({ ...form, description: e.target.value })}
                rows={4}
                className="mt-1 border rounded px-2 py-1 w-full text-sm text-gray-800"
              />
            </label>
            <div className="flex gap-2">
              <label className="block text-xs text-gray-500 w-28">
                {t("detail.priorityField")}
                <input
                  type="number"
                  min={0}
                  max={9}
                  value={form.priority}
                  onChange={(e) => setForm({ ...form, priority: e.target.value })}
                  className="mt-1 border rounded px-2 py-1 w-full text-sm text-gray-800"
                />
              </label>
              <label className="block text-xs text-gray-500 flex-1">
                {t("detail.assigneeField")}
                <input
                  value={form.assignee}
                  onChange={(e) => setForm({ ...form, assignee: e.target.value })}
                  className="mt-1 border rounded px-2 py-1 w-full text-sm text-gray-800"
                />
              </label>
            </div>
            <label className="block text-xs text-gray-500">
              {t("detail.labelsField")}
              <input
                value={form.labels}
                onChange={(e) => setForm({ ...form, labels: e.target.value })}
                className="mt-1 border rounded px-2 py-1 w-full text-sm text-gray-800"
              />
            </label>
            <div className="flex gap-2 pt-1">
              <button
                type="submit"
                disabled={saving || !form.title.trim()}
                className="bg-blue-600 text-white px-3 py-1 rounded text-sm disabled:opacity-50"
              >
                {t("detail.save")}
              </button>
              <button
                type="button"
                onClick={() => setEditing(false)}
                className="bg-gray-100 px-3 py-1 rounded text-sm hover:bg-gray-200"
              >
                {t("common:cancel")}
              </button>
            </div>
          </form>
        ) : (
          <Field label={t("detail.description")} value={detail.description} />
        )}

        <Field label={t("detail.result")} value={detail.result} mono />
        {detail.status === "queued" && !!detail.dispatch_after_ms && <p role="status" className="text-sm text-gray-600">
          {t("detail.dispatchRetry")}
        </p>}
        <Field label={t("detail.error")} value={detail.error} mono tone="error" />
        <Field label={t("detail.blockedReason")} value={detail.blocked_reason} />
        {question && canWrite && <form onSubmit={submitAnswer} className="space-y-2 rounded border border-blue-200 bg-blue-50 p-3">
          <p className="text-sm text-blue-800">{t("detail.answerHint")}</p>
          {choices.length > 0 && <div className="flex flex-wrap gap-2">
            {choices.map((option, index) => <button key={index} type="button" disabled={actionBusy}
              onClick={() => setAnswer(option.answer)} className="text-sm rounded border bg-white px-2 py-1 disabled:opacity-40">{option.label}</button>)}
          </div>}
          <label className="block text-sm">{t("detail.answerLabel")}
            <textarea value={answer} onChange={e => setAnswer(e.target.value)} maxLength={10000} rows={3}
              disabled={actionBusy} className="mt-1 w-full rounded border p-2" />
          </label>
          <button type="submit" disabled={actionBusy || !answer.trim()}
            className="rounded bg-blue-600 px-3 py-1.5 text-sm text-white disabled:opacity-40">{t("detail.answerSubmit")}</button>
        </form>}
        <Field label={t("detail.reviewSummary")} value={detail.review_summary} />

        <dl className="text-xs text-gray-500 space-y-1 border-t pt-3">
          <Row label={t("detail.source")} value={detail.source || "-"} />
          <Row label={t("detail.sessionId")} value={detail.session_id || "-"} />
          <Row label={t("detail.retries")} value={`${detail.retry_count}/${detail.max_retries}`} />
          <Row
            label={t("detail.createdAt")}
            value={relativeTime(detail.created_at)}
            title={fullTimestamp(detail.created_at)}
          />
          <Row
            label={t("detail.updatedAt")}
            value={relativeTime(detail.updated_at)}
            title={fullTimestamp(detail.updated_at)}
          />
          <Row label={t("detail.id")} value={detail.id} />
        </dl>
      </aside>
    </div>
  );
}

function ActionButton({ icon, label, onClick, disabled, tone }: {
  icon: React.ReactNode; label: string; onClick: () => void; disabled: boolean; tone?: "success";
}) {
  return <button onClick={onClick} disabled={disabled}
    className={`flex items-center gap-1.5 border rounded px-2.5 py-1.5 text-xs disabled:opacity-40 ${tone === "success" ? "text-green-700 border-green-200 hover:bg-green-50" : "text-blue-700 border-blue-200 hover:bg-blue-50"}`}>
    {icon}{label}
  </button>;
}

function Field({
  label,
  value,
  mono,
  tone,
}: {
  label: string;
  value: string;
  mono?: boolean;
  tone?: "error";
}) {
  if (!value) return null;
  return (
    <section>
      <h3 className="text-xs font-medium text-gray-500 mb-1">{label}</h3>
      <div
        className={`text-sm whitespace-pre-wrap break-words rounded p-2 ${
          tone === "error" ? "bg-red-50 text-red-700" : "bg-gray-50 text-gray-800"
        } ${mono ? "font-mono text-xs" : ""}`}
      >
        {value}
      </div>
    </section>
  );
}

function Row({ label, value, title }: { label: string; value: string; title?: string }) {
  return (
    <div className="flex gap-2">
      <dt className="shrink-0 w-20">{label}</dt>
      <dd className="flex-1 break-all font-mono" title={title}>{value}</dd>
    </div>
  );
}
