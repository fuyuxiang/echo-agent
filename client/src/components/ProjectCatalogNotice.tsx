import { useState, type ReactNode } from "react";
import { Info } from "lucide-react";
import { formatFileSize } from "@/lib/file-utils";
import { formatMessageTime } from "@/lib/message-time";
import { projectSharingAccount, projectVisibleToAccount } from "@/lib/project-sharing";
import { useOrgSessionStore } from "@/stores/org-session-store";
import { resolveProjectMerge, useProjectsStore } from "@/stores/projects-store";
import { useAppDialog } from "./AppDialog";
import { Button, InlineButton } from "./Button";
import "@/styles/project-collaboration.css";

type Conflict = Parameters<typeof resolveProjectMerge>[0];

// Only show user-facing fields from the store's redacted snapshots. The choice
// still applies to the complete version, including fields omitted here.
function versionSummary(snapshot: string) {
  const row: Record<string, unknown> = JSON.parse(snapshot);
  const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
  const status: Record<string, string> = {
    pending: "待开始", in_progress: "进行中", paused: "已暂停", completed: "已完成", active: "生效中", retired: "已停用",
  };
  const info = [
    text(row.sizeLabel) || (typeof row.sizeBytes === "number" && formatFileSize(row.sizeBytes)),
    status[text(row.status)], row.archived === true && "已归档",
    text(row.updater), formatMessageTime(Date.parse(text(row.updatedAt)))?.text,
    Array.isArray(row.tasks) && `${row.tasks.length} 个任务`,
    Array.isArray(row.assets) && `${row.assets.length} 份资料`,
  ].filter(Boolean).join(" · ");
  const name = text(row.name) || text(row.title) || text(row.content);
  const summary = [name, info, text(row.description), text(row.instructions), text(row.rationale),
    text(row.dueAt) && `截止日期 ${text(row.dueAt)}`, text(row.expectedOutputs), text(row.acceptance),
    text(row.reviewNote)].filter(Boolean).join("\n");
  return { name, summary };
}

function Notice({ title, children, actions }: { title: string; children: string; actions: ReactNode }) {
  return <div className="project-connection-notice project-catalog-conflict" role="alert">
    <Info size={16} aria-hidden="true" />
    <div className="project-connection-notice__copy"><p>{title}</p><span data-tip-overflow={children}>{children}</span></div>
    <div className="project-catalog-conflict__actions">{actions}</div>
  </div>;
}

function ConflictNotice({ conflict, disabled, save }: {
  conflict: Conflict; disabled: boolean; save: (side: "local" | "disk") => Promise<void>;
}) {
  const { requestConfirmation, requestInput, dialog } = useAppDialog(conflict.key);
  const { project, deletedSide } = conflict;
  const whole = conflict.label === "项目记录";
  const label = whole ? "项目" : conflict.label;
  const subject = whole ? `项目「${project.name}」` : `「${project.name}」中的${label}`;

  if (deletedSide) {
    const keep = deletedSide === "local" ? "disk" : "local";
    const { name, summary } = versionSummary(conflict[keep]);
    const remove = () => requestConfirmation({
      title: `确认删除${label}？`,
      description: `${summary}\n\n` + (whole
        ? "将移除本机项目和资料副本，未保存的修改也会丢失。"
        : `将从「${project.name}」中移除这条${label}，并丢弃它的修改。`),
      confirmLabel: `删除${label}`, danger: true, action: () => save(deletedSide),
    });
    return <>
      <Notice title={deletedSide === "local" ? `待删除的${label}有新修改` : `${label}已在别处删除，本次修改尚未保存`}
        actions={<>
          <Button size="compact" variant="ghost" className="echo-button--danger" disabled={disabled} onClick={remove}>删除{label}</Button>
          <Button size="compact" disabled={disabled} onClick={() => void save(keep)}>保留{label}</Button>
        </>}>
        {whole ? subject : `${project.name} · ${name || label}`}
      </Notice>
      {dialog}
    </>;
  }

  const versions = { local: versionSummary(conflict.local), disk: versionSummary(conflict.disk) };
  const compare = () => requestInput({
    title: "选择要保留的版本",
    description: `${subject}有两份修改。未选中的版本将被覆盖。`,
    fields: [{ name: "version", label: "要保留的版本" }],
    renderPrompt: ({ values, set, busy }) => <div role="radiogroup" aria-label="要保留的版本" className="project-version-choices">
      {(["local", "disk"] as const).map(side => <label key={side}>
        <input type="radio" name="version" value={side} data-modal-initial-focus={side === "local" || undefined}
          checked={values.version === side} disabled={busy} onChange={() => set("version", side)} />
        <span><strong>{side === "local" ? "本次修改" : "已保存的版本"}</strong>{versions[side].summary}</span>
      </label>)}
    </div>,
    confirmLabel: "保留所选版本",
    validate: values => values.version ? null : "请选择要保留的版本。",
    action: values => save(values.version === "local" ? "local" : "disk"),
  });
  return <>
    <Notice title={`${subject}有两个版本`} actions={
      <Button size="compact" disabled={disabled} onClick={compare}>查看变更</Button>
    }>{!whole && versions.local.name && versions.local.name === versions.disk.name
        ? versions.local.name : "请选择要保留的版本，再继续保存。"}</Notice>
    {dialog}
  </>;
}

export function ProjectCatalogNotice() {
  const error = useProjectsStore(state => state.persistError);
  const conflict = useProjectsStore(state => state.mergeConflict);
  const persisting = useProjectsStore(state => state.persisting);
  const account = useOrgSessionStore(state => state.session?.loggedIn ? projectSharingAccount(state.session) : undefined);
  const [busy, setBusy] = useState(false);
  if (!error) return null;
  const act = async (work: () => Promise<void>) => {
    setBusy(true);
    try { await work(); } catch { /* The store retains the specific error and both versions. */ }
    finally { setBusy(false); }
  };
  if (conflict) {
    const save = (side: "local" | "disk") => act(() => resolveProjectMerge(conflict, side));
    const visible = projectVisibleToAccount(conflict.project, account);
    if (!visible || conflict.accounts.some(owner => owner !== account)) {
      // For a multi-account project allow preservation only, without showing either snapshot.
      if (visible && conflict.label === "项目记录" && conflict.deletedSide) {
        const restore = conflict.deletedSide === "disk";
        return <Notice title="项目中有其他账号的记录" actions={
          <Button size="compact" disabled={busy || persisting} onClick={() => void save(restore ? "local" : "disk")}>
            {restore ? "确认恢复本机项目" : "取消删除并保留项目"}
          </Button>
        }>{restore ? "项目已在别处删除。恢复会保留整个本机项目和未保存的修改。" : "删除前项目有新修改，可取消删除以保留已保存的内容。"}</Notice>;
      }
      return <p className="project-inline-error" role="alert">项目目录有冲突，请登录原组织账号核对后保存。</p>;
    }
    return <ConflictNotice key={account} conflict={conflict} disabled={busy || persisting} save={save} />;
  }
  return <div className="project-persist-alert" role="alert">
    <span>项目同步失败，{error}</span>
    <InlineButton type="button" disabled={busy || persisting} onClick={() => void act(useProjectsStore.getState().retryPersist)}>
      {busy || persisting ? "正在保存…" : "重试保存"}
    </InlineButton>
  </div>;
}
