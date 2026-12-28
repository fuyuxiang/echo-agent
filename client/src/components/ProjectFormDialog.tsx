import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { FolderOpen, FolderPlus, X } from "lucide-react";
import { InlineButton } from "@/components/Button";
import { Button as MaiaButton } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { filesystemPickDirectory } from "@/lib/agent-client";
import { displayPath } from "@/lib/display-path";
import { basenameOf } from "@/lib/drop-utils";
import { useModalFocus } from "@/lib/use-modal-focus";
import type { RefItem } from "@/stores/projects-store";
import { ConfigRow, RefPickerDialog, type ProjectResourceKind, type useProjectPickerOptions } from "./project-picker";

type ProjectRefs = Record<ProjectResourceKind, RefItem[]>;

export function useProjectForm(initial?: { name: string; cwd?: string; instructions: string; refs: ProjectRefs }) {
  const [name, setName] = useState(initial?.name ?? "");
  const [cwd, setCwd] = useState(initial?.cwd);
  const [instructions, setInstructions] = useState(initial?.instructions ?? "");
  const [refs, setRefs] = useState<ProjectRefs>(initial?.refs ?? { connectors: [], experts: [], skills: [] });
  const [saving, setSaving] = useState(false);
  const [pickingDirectory, setPickingDirectory] = useState(false);
  const [error, setError] = useState("");
  const busy = saving || pickingDirectory;

  const chooseDirectory = async (startDirectory?: string) => {
    if (busy) return;
    setPickingDirectory(true);
    setError("");
    try {
      const selected = await filesystemPickDirectory(startDirectory);
      if (selected) setCwd(selected);
    } catch (error) {
      setError(`选择文件夹失败：${String(error).replace(/^Error:\s*/, "")}`);
    } finally {
      setPickingDirectory(false);
    }
  };

  return {
    name, setName, cwd, setCwd, instructions, setInstructions, refs, setRefs,
    saving, setSaving, busy, error, setError, chooseDirectory,
  };
}

export function ProjectFormDialog({
  form, projectId, shared, picker, pickerStartDirectory, focusDirectory, onCancel, onSubmit, submitLabel, errorPrefix, children,
}: {
  form: ReturnType<typeof useProjectForm>;
  projectId?: string;
  shared?: { writable: boolean; goal: string; onChangeGoal: (value: string) => void };
  picker: ReturnType<typeof useProjectPickerOptions>;
  pickerStartDirectory?: string;
  focusDirectory?: boolean;
  onCancel: () => void;
  onSubmit: () => Promise<void>;
  submitLabel: string;
  errorPrefix?: string;
  children?: ReactNode;
}) {
  const { name, cwd, instructions, refs, busy, saving, error } = form;
  const editing = projectId !== undefined;
  const title = editing ? "项目设置" : "新建项目";
  const prefix = editing ? "project-settings" : "create-project";
  const readOnly = shared?.writable === false;
  const focusPicker = focusDirectory || readOnly;
  const dialogRef = useModalFocus<HTMLFormElement>(true, onCancel);
  const [pickerFor, setPickerFor] = useState<ProjectResourceKind>();
  const directoryButton = useRef<HTMLButtonElement>(null);
  const restoreDirectoryFocus = useRef(false);
  const path = cwd ? displayPath(cwd) : "";
  const folder = path.replaceAll("\\", "/").replace(/\/+$/, "");
  const customDirectory = Boolean(cwd) && !(editing && folder.endsWith(`/Projects/${projectId}`));
  const directoryAction = editing || customDirectory ? "更换本机文件夹" : "选择本机文件夹";
  const directoryHint = !editing ? "留空时自动创建项目目录"
    : cwd ? "当前使用项目默认目录" : "保存后将使用项目默认目录";
  const clearLabel = editing ? "恢复项目默认目录" : "清除选择";

  useLayoutEffect(() => {
    if (busy || !restoreDirectoryFocus.current) return;
    restoreDirectoryFocus.current = false;
    directoryButton.current?.focus();
  }, [busy, cwd]);

  return (
    <div className="modal-overlay create-colleague-overlay" onClick={onCancel}>
      <form
        ref={dialogRef}
        className="create-colleague-dialog create-project-dialog"
        onClick={e => e.stopPropagation()}
        onSubmit={e => { e.preventDefault(); void onSubmit(); }}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
      >
        <div className="create-colleague-header">
          <h3>{title}</h3>
          <InlineButton type="button" className="create-colleague-close" onClick={onCancel} disabled={busy}
            aria-label={editing ? "关闭项目设置" : "关闭"}><X size={18} /></InlineButton>
        </div>

        <div className="create-colleague-body">
          <label className="create-colleague-field">
            <span className="create-colleague-label">项目名称</span>
            <Input embedded id={`${prefix}-name`} type="text" className="create-colleague-input"
              value={name} maxLength={120} required disabled={busy || readOnly}
              onChange={e => form.setName(e.target.value)} placeholder="请输入项目名称"
              data-modal-initial-focus={focusPicker ? undefined : true} />
          </label>
          {shared && <label className="create-colleague-field">
            <span className="create-colleague-label">共享项目目标{readOnly &&
              <span className="proj-config-row__opt" aria-hidden="true">（仅管理员可编辑）</span>}
            </span>
            <Textarea embedded className="create-colleague-textarea" rows={3} value={shared.goal} maxLength={12000}
              disabled={busy || readOnly} onChange={e => shared.onChangeGoal(e.target.value)} />
          </label>}
          <div className="create-colleague-field">
            <span id={`${prefix}-directory-label`} className="create-colleague-label">
              工作目录 <span className="proj-config-row__opt">（可选）</span>
            </span>
            <div className="create-project-directory" role="group" aria-labelledby={`${prefix}-directory-label`}>
              <div className="create-project-directory__summary">
                {customDirectory && <FolderOpen size={16} aria-hidden="true" />}
                <div className="create-project-directory__status" aria-live="polite">
                  {customDirectory ? <span className="create-project-directory__name" title={path}>{basenameOf(folder) || "根目录"}</span>
                    : <small title={path || undefined}>{directoryHint}</small>}
                </div>
                {customDirectory && <InlineButton
                  type="button"
                  className="create-project-directory__clear"
                  aria-label={clearLabel}
                  title={clearLabel}
                  disabled={busy}
                  onClick={() => {
                    restoreDirectoryFocus.current = true;
                    form.setCwd(undefined);
                    form.setError("");
                  }}
                ><X size={16} aria-hidden="true" /></InlineButton>}
              </div>
              <InlineButton ref={directoryButton} type="button" className="pd-btn create-project-directory__pick"
                data-modal-initial-focus={focusPicker || undefined} disabled={busy}
                onClick={() => {
                  restoreDirectoryFocus.current = true;
                  void form.chooseDirectory(pickerStartDirectory);
                }}>
                <FolderPlus size={16} aria-hidden="true" />
                {directoryAction}
              </InlineButton>
            </div>
          </div>
          <label className="create-colleague-field">
            <span className="create-colleague-label">
              {shared ? "本机项目指令" : "项目指令"} <span className="proj-config-row__opt">（可选）</span>
            </span>
            <Textarea embedded id={`${prefix}-instructions`} className="create-colleague-textarea" value={instructions}
              maxLength={128000} disabled={busy} onChange={e => form.setInstructions(e.target.value)}
              rows={3} placeholder="长期适用的背景、工作规范和输出要求" />
          </label>
          <div className="create-project-capabilities">
            {(["connectors", "experts", "skills"] as const).map(kind => (
              <ConfigRow key={kind} kind={kind} items={refs[kind]} disabled={busy} onAdd={() => setPickerFor(kind)}
                onRemove={id => form.setRefs(previous => ({ ...previous, [kind]: previous[kind].filter(item => item.id !== id) }))} />
            ))}
          </div>
          {children}
        </div>

        {error && <p role="alert" className="project-inline-error">{errorPrefix}{error}</p>}
        <div className="create-colleague-footer">
          <MaiaButton variant="ghost" type="button" className="btn btn--ghost" onClick={onCancel} disabled={busy}>取消</MaiaButton>
          <MaiaButton variant="default" type="submit" className="btn btn--primary" disabled={!name.trim() || busy}>
            {saving ? "保存中…" : submitLabel}
          </MaiaButton>
        </div>
      </form>
      {pickerFor && (
        <RefPickerDialog
          kind={pickerFor}
          options={picker.options[pickerFor]}
          loading={picker.loading}
          error={picker.error}
          selected={refs[pickerFor]}
          onCancel={() => setPickerFor(undefined)}
          onConfirm={items => {
            form.setRefs(previous => ({ ...previous, [pickerFor]: items }));
            setPickerFor(undefined);
          }}
        />
      )}
    </div>
  );
}
