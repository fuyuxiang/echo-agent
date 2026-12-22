import { useEffect, useRef, useState } from "react";
import { FileText, FolderOpen, MoreHorizontal, Plus, Trash2 } from "lucide-react";
import type { TaskArtifact } from "@/lib/artifact-catalog";
import type { ProjectResource } from "./ProjectResourcePreview";
import { flushProjectPersistence, useProjectsStore, type ProjectMeta, type AssetItem, type TaskItem } from "@/stores/projects-store";
import { filesystemPickFiles, projectAssetsImport, projectAssetsUse, openLocalPath, projectAssetRemove } from "@/lib/agent-client";
import { orgDownloadDocument } from "@/lib/org-client";
import { canEditTeamProject, captureTeamProjectOperation, teamProjectUpload, type SharedAsset, type TeamProjectOperation } from "@/lib/team-project-client";
import { deliveryIsCurrent, isProjectOriginVisible, projectAssetRows, unarchivedProjectOutputs, type UnifiedAsset } from "@/lib/project-tasks";
import { projectPublicationLinks } from "@/lib/project-sharing";
import type { ProjectWorkspace } from "@/lib/use-project-workspace";
import { useAppDialog } from "./AppDialog";
import { ActionMenu } from "./ActionMenu";
import { withProjectAssetSharing } from "@/lib/project-asset-sharing";
import { findProjectConversationDocuments } from "@/lib/project-conversation";
import { importProjectOutput, isPersonalProjectDocument } from "@/lib/project-files";
import { FileTypeIcon } from "@/lib/file-type-icon";
import { displayPath } from "@/lib/display-path";
import "@/styles/project-materials.css";

const categories = [["all", "全部"], ["reference", "参考资料"], ["work", "工作文件"], ["output", "交付成果"]] as const;
type Category = typeof categories[number][0];
const filename = (path: string) => path.replace(/\\/g, "/").split("/").pop() || path;
const dateFormat = new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
function modified(value?: string | number) {
  if (!value) return;
  const time = new Date(value);
  if (Number.isFinite(time.getTime())) return dateFormat.format(time);
}
async function authorizeCopy(projectId: string, path: string, revision?: string) {
  const [granted] = revision
    ? await projectAssetsUse(projectId, [path], "share", { [path]: revision })
    : await projectAssetsUse(projectId, [path], "share");
  if (!granted) throw new Error("文件副本授权尚未完成");
  return granted;
}
function FileGlyph({ name, folder }: { name: string; folder?: boolean }) {
  const extension = name.split(".").pop()?.toLowerCase();
  const type = folder ? "folder" : ["xlsx", "xls", "csv"].includes(extension ?? "") ? "sheet"
    : extension === "pdf" ? "pdf" : ["pptx", "ppt", "html"].includes(extension ?? "") ? "slides" : "file";
  return <span className="project-file-glyph" data-type={type}><FileTypeIcon name={name} kind={folder ? "directory" : "file"} size={21} /></span>;
}

export function ProjectMaterials({ project, account, sharedId, workspace, selectedAssetIds, onUseAsset, outputs = [], onPreview, onUseOutput, initialFilter = "all", addRequested, onAddHandled, onAttach, searchContent, localDocumentIds, onWorkspaceSettings }: {
  project: ProjectMeta; account: string; sharedId?: string; workspace: ProjectWorkspace; selectedAssetIds: string[]; onUseAsset?: (asset: AssetItem) => void;
  outputs?: TaskArtifact[]; onPreview?: (resource: ProjectResource) => void; onUseOutput?: (output: TaskArtifact) => Promise<void>;
  initialFilter?: Category; addRequested?: boolean; onAddHandled?: () => void;
  onWorkspaceSettings?: () => void;
  onAttach?: (document: { id: string; title: string; version?: number }) => void;
  searchContent?: boolean;
  localDocumentIds?: string[];
}) {
  const [query, setQuery] = useState("");
  const [contentMatches, setContentMatches] = useState<{ key: string; ids: string[]; incomplete?: boolean }>();
  const matchKey = `${project.id}:${sharedId ?? "local"}:${account}:${query}`;
  const canSearch = searchContent && (!sharedId || workspace.snapshot?.id === sharedId);
  const matches = canSearch && contentMatches?.key === matchKey ? contentMatches : undefined;
  useEffect(() => {
    if (!canSearch || !query.trim()) return;
    let active = true;
    const timer = window.setTimeout(() => {
      void findProjectConversationDocuments(project.id, sharedId, query.trim()).then(result => {
        if (active) setContentMatches({ key: matchKey, ids: result?.ids ?? [], incomplete: result?.incomplete });
      }).catch(() => { if (active) setContentMatches({ key: matchKey, ids: [], incomplete: true }); });
    }, 250);
    return () => { active = false; window.clearTimeout(timer); };
  }, [canSearch, matchKey, project.id, query, sharedId]);
  const [filter, setFilter] = useState(initialFilter);
  useEffect(() => setFilter(initialFilter), [initialFilter]);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const scope = JSON.stringify([project.id, account, sharedId]);
  const { requestConfirmation, confirm, dialog } = useAppDialog(scope);
  const snapshot = sharedId && workspace.snapshot?.id === sharedId ? workspace.snapshot : null;
  const writable = !sharedId || canEditTeamProject(snapshot?.role);
  const current = useRef({ scope, writable, snapshot });
  current.current = { scope, writable, snapshot };
  useEffect(() => {
    current.current.scope = scope;
    return () => { current.current.scope = ""; };
  }, [scope]);
  const documents = projectAssetRows(project, snapshot, account, projectPublicationLinks(project.id, account, sharedId).assets, sharedId);
  const assets = project.assets.filter(asset => isProjectOriginVisible(asset.originShared, account, sharedId));
  const tasks = project.tasks.filter(task => isProjectOriginVisible(task.originShared, account, sharedId));
  const bySession = new Map(tasks.filter(task => task.sessionId).map(task => [task.sessionId, task]));
  const deliveries = new Map<string, TaskItem>();
  const remoteTasks = new Map(snapshot?.tasks.map(task => [task.id, task]));
  for (const task of tasks) {
    if (task.delivery && (!task.originShared || deliveryIsCurrent(task, remoteTasks.get(task.sharedTasks?.[account]?.taskId ?? "")))) {
      deliveries.set(task.delivery.id, task);
    }
    for (const record of task.reviewHistory ?? []) {
      if (record.action !== "returned") for (const id of record.assetIds) deliveries.set(id, task);
    }
  }
  const source = ({ local, remote }: UnifiedAsset) => (local?.sourceSessionId && bySession.get(local.sourceSessionId))
    || (local && deliveries.get(local.id)) || (remote && deliveries.get(remote.id));
  const category = (row: UnifiedAsset): Category => row.local?.kind === "folder" ? "work"
    : row.local?.purpose === "output" || source(row) || row.local?.sharedAssets?.[account]?.discussionSourceId ? "output" : "reference";
  const needle = query.trim().toLocaleLowerCase();
  const rows = documents.filter(row => (
    (!searchContent || !!sharedId || !row.local || isPersonalProjectDocument(row.local)
      && (row.local.kind !== "file" || !localDocumentIds || localDocumentIds.includes(row.local.id)))
    && (row.name.toLocaleLowerCase().includes(needle) || matches?.ids.includes(row.remote?.id ?? row.local?.id ?? "") || (row.remote?.currentDocumentId && matches?.ids.includes(row.remote.currentDocumentId)))
    && (filter === "all" || filter === category(row))
  ));
  const hiddenSessions = new Set([...project.tasks, ...project.conversations]
    .filter(item => !isProjectOriginVisible(item.originShared, account, sharedId)).map(item => item.sessionId));
  const visibleOutputs = filter === "reference" ? [] : unarchivedProjectOutputs(outputs, assets)
    .filter(o => !hiddenSessions.has(o.sessionId) && filename(o.path).toLocaleLowerCase().includes(needle));
  const showWorkspace = filter === "work" && !searchContent && !onAttach && !needle;
  const run = async (work: () => Promise<void>) => {
    if (lock.current) return;
    lock.current = true; setBusy(true); setError(""); setNotice("");
    try { await work(); } catch (e) { setError(String(e).replace(/^Error:\s*/, "")); }
    finally { lock.current = false; setBusy(false); }
  };
  const assertWritable = (identity?: TeamProjectOperation, previous?: SharedAsset) => {
    identity?.assertCurrent();
    const live = current.current;
    if (live.scope !== scope || !live.writable) throw new Error("项目或共享权限已变化，请重新打开项目");
    if (previous && !live.snapshot?.assets.some(a => a.id === previous.id && a.familyId === previous.familyId && a.version === previous.version)) {
      throw new Error("团队资料版本已变化，请刷新后重新选择");
    }
  };
  const share = async (asset: AssetItem, identity: TeamProjectOperation, previous?: SharedAsset) => {
    if (!sharedId || !asset.path || asset.kind !== "file") throw new Error("文件副本未就绪");
    const path = asset.path;
    await withProjectAssetSharing(project.id, account, sharedId, asset.id, async () => {
      const check = () => {
        assertWritable(identity, previous);
        const live = useProjectsStore.getState().projects.find(p => p.id === project.id)?.assets.find(a => a.id === asset.id);
        if (!live || live.path !== path || live.fileRevision !== asset.fileRevision || !isProjectOriginVisible(live.originShared, account, sharedId))
          throw new Error("文件副本已变化或不可访问，请重新选择");
        return live.sharedAssets?.[account];
      };
      const link = check();
      if (link?.projectId === sharedId && link.documentId) return;
      await flushProjectPersistence();
      check();
      const granted = await authorizeCopy(project.id, path, asset.fileRevision);
      check();
      const result = await teamProjectUpload(sharedId, granted, previous, identity);
      identity.assertCurrent();
      await useProjectsStore.getState().linkSharedAsset(project.id, asset.id, account, { projectId: sharedId, documentId: result.docId, familyId: result.familyId ?? previous?.familyId });
    });
  };
  const upload = (previous?: SharedAsset) => run(async () => {
    const identity = sharedId ? captureTeamProjectOperation() : undefined;
    assertWritable(identity, previous);
    const paths = await filesystemPickFiles(previous ? { title: `为「${previous.title}」选择新版本`, multiple: false, maxFiles: 1 } : { title: sharedId ? "添加资料（项目成员可见）" : "添加项目资料" });
    assertWritable(identity, previous);
    if (!paths.length) return;
    if (previous && paths.length !== 1) throw new Error("请选择一个文件作为新版本");
    if (identity && !await confirm({
      title: previous ? `更新「${previous.title}」的共享版本？` : `共享 ${paths.length} 份资料到项目？`,
      description: <>
        {previous && <p>当前版本为 v{previous.version}。更新后，引用旧版的任务可能需重新核对输入。</p>}
        <p>以下文件将上传给「{snapshot?.name}」的项目成员，原文件保留在本机。</p>
        <ul className="project-sharing-file-list">{paths.map((path, i) => <li key={i}>{filename(path)}</li>)}</ul>
      </>,
      confirmLabel: previous ? "上传新版本" : "确认共享",
    })) return;
    assertWritable(identity, previous);
    await flushProjectPersistence();
    assertWritable(identity, previous);
    const imported = await projectAssetsImport(project.id, paths);
    assertWritable(identity, previous);
    const store = useProjectsStore.getState();
    store.addAssets(project.id, imported.map(file => ({ ...file, localDocumentSource: true })));
    store.recordActivity(project.id, { kind: "file", content: `添加了 ${imported.length} 份项目资料` });
    await flushProjectPersistence();
    if (identity) {
      let published = 0;
      try {
        const assets = useProjectsStore.getState().projects.find(p => p.id === project.id)?.assets ?? [];
        for (const file of imported) {
          const local = assets.find(a => a.path === file.path && a.fileRevision === file.fileRevision);
          if (!local) throw new Error("文件副本未就绪");
          await share(local, identity, previous);
          published++;
        }
      } catch (e) { throw new Error(`已共享 ${published} 份，其余副本保留在本机。请刷新核对后再共享。${String(e)}`); }
      finally { if (current.current.scope === scope) await workspace.refresh(); }
    }
    setFilter("all");
    setQuery("");
  });
  const shareOutput = (output: TaskArtifact) => run(async () => {
    if (!sharedId) return;
    const identity = captureTeamProjectOperation();
    assertWritable(identity);
    if (!await confirm({
      title: `共享成果「${filename(output.path)}」？`,
      description: `文件将上传给「${snapshot?.name}」的项目成员。请核对文件内容。个人会话和其他文件保留在本机。`,
      confirmLabel: "确认共享",
    })) return;
    assertWritable(identity);
    const fromTeam = snapshot?.runs?.some(run => run.sessionId === output.sessionId);
    const copy = await importProjectOutput(project.id, output, fromTeam ? { account, projectId: sharedId } : undefined);
    assertWritable(identity);
    if (!copy) return;
    try {
      await share(copy, identity);
      setNotice("已共享成果，任务验收状态未改变。");
    } finally { if (current.current.scope === scope) await workspace.refresh(); }
  });
  const shareLocal = (asset: AssetItem) => run(async () => {
    const identity = captureTeamProjectOperation();
    assertWritable(identity);
    if (!await confirm({ title: `共享「${asset.name}」到项目？`,
      description: "项目成员可访问此文件，私人对话不会上传。", confirmLabel: "共享文件" })) return;
    try { await share(asset, identity); }
    finally { if (current.current.scope === scope) await workspace.refresh(); }
  });
  const openCopy = (asset: AssetItem) => run(async () => {
    if (!asset.path) throw new Error("本机副本不可用，请重新添加");
    const path = asset.path;
    if (asset.kind === "file") {
      await flushProjectPersistence();
      const granted = await authorizeCopy(project.id, path, asset.fileRevision);
      if (current.current.scope === scope) await openLocalPath(granted);
    } else await openLocalPath(path);
  });
  useEffect(() => { if (addRequested) { onAddHandled?.(); void upload(); } }, [addRequested]);
  const removeLocal = (asset: AssetItem) => requestConfirmation({ title: `移除资料「${asset.name}」？`, description: "仅删除本机副本，原文件和共享版本保留。", confirmLabel: "移除", danger: true, action: async () => { if (asset.path) await projectAssetRemove(project.id, asset.path); useProjectsStore.getState().removeAsset(project.id, asset.id); } });
  // Identify dependencies only by recorded input ids and project-scoped version links.
  const byLocal = new Map(assets.filter(isPersonalProjectDocument).map(asset => [asset.id, asset]));
  const byDocument = new Map(snapshot?.assets.map(asset => [asset.id, asset]));
  const byFamily = new Map(snapshot?.assets.map(asset => [asset.familyId, asset]));
  for (const asset of assets) {
    const link = asset.sharedAssets?.[account];
    if (link && link.projectId === sharedId && link.familyId) {
      const next = byFamily.get(link.familyId);
      if (next && !byDocument.has(link.documentId)) byDocument.set(link.documentId, next);
    }
  }
  const inputStatus = (task?: TaskItem) => {
    const inputs = task?.executionInputs ?? task?.inputResources;
    if (!task || !inputs?.length) return null;
    const changes: string[] = [];
    const replacements = new Map<string, UnifiedAsset>();
    const revisions: Record<string, string> = {};
    for (const input of inputs) {
      const recorded = task.executionInputs?.find(file => file.id === input.id);
      if (!recorded?.localOnly && (task.originShared || task.scope === "shared")) {
        if (!snapshot) continue;
        const current = recorded?.familyId ? byFamily.get(recorded.familyId) : byDocument.get(input.id);
        if (!current || current.status !== "ready" || (current.currentDocumentId && current.id !== current.currentDocumentId))
          changes.push(`「${input.title}」无法核对，请检查项目资料`);
        else if (current.id !== input.id || (input.version != null && input.version !== current.version)) {
          changes.push(`「${input.title}」${input.version != null ? `从 v${input.version} ` : ""}已更新至 v${current.version}，成果可能需要更新`);
          const row = documents.find(d => d.remote?.id === current.id);
          if (row) replacements.set(current.id, row);
        }
      } else {
        const asset = recorded?.localOnly ? assets.find(a => a.id === input.id) : byLocal.get(input.id);
        const revision = recorded?.fileRevision ?? task.inputRevisions?.[input.id];
        if (!asset?.path) changes.push(`「${input.title}」已移除或不可访问`);
        else if (revision && asset.fileRevision && revision !== asset.fileRevision) {
          changes.push(`「${input.title}」版本已变化，成果可能需要更新`);
          replacements.set(asset.id, { id: asset.id, name: asset.name, local: asset });
        } else if (revision) revisions[asset.path] = revision;
      }
    }
    if (changes.length) return <details className="project-material-changes">
      <summary>需核对输入资料（{changes.length}）</summary>
      {changes.map((change, index) => <small key={index}>{change}</small>)}
      {onPreview && Array.from(replacements, ([id, asset]) => <button type="button" key={id} className="project-check-inputs"
        onClick={() => onPreview({ asset })}>查看新版「{asset.name}」</button>)}
    </details>;
    if (Object.keys(revisions).length) return <button type="button" className="project-check-inputs" disabled={busy} onClick={() => void run(async () => {
      await flushProjectPersistence();
      await projectAssetsUse(project.id, Object.keys(revisions), undefined, revisions);
      if (current.current.scope === scope) setNotice(`「${task.title}」的 ${Object.keys(revisions).length} 份本机输入与任务记录的版本一致。`);
    })}>核对本机输入版本</button>;
    return null;
  };
  return <div className="project-unified-materials">
    <div className="project-material-toolbar">
      <div className="project-state-filters" role="group" aria-label="资料分类">
        {categories.filter(([id]) => id !== "work" || (!onAttach && !searchContent)).map(([value, label]) =>
          <button key={value} className="pd-btn pd-btn--ghost" aria-pressed={filter === value} onClick={() => setFilter(value)}>{label}</button>)}
      </div>
      <button className="pd-btn" disabled={busy || !writable} onClick={() => void upload()}><Plus size={14} />添加资料</button>
    </div>
    <div className="project-material-search">
      <span>{sharedId ? writable ? "确认共享后，项目成员可访问文件" : "可查看项目成员共享的资料" : "本机资料仅自己可见"}</span>
      <input className="pd-search-inline" aria-label="搜索资料" placeholder={canSearch ? "搜索文件名或正文…" : "搜索文件…"} maxLength={120} value={query} onChange={e => setQuery(e.target.value)} />
    </div>
    {canSearch && needle && !matches && <p className="project-workspace-hint" role="status">正在搜索文档正文…</p>}
    {matches?.incomplete && <p className="project-workspace-hint" role="status">部分文档正文暂不可搜索，仍可按文件名查询。</p>}
    {error && <p role="alert" className="project-inline-error">{error}</p>}
    {notice && <p role="status" className="project-workspace-hint">{notice}</p>}
    {showWorkspace && <section className="project-material-row project-working-folder" aria-label="本机工作目录">
      <FileGlyph name="工作目录" folder />
      <div className="project-material-name"><strong>项目工作目录</strong>
        <small>{project.cwd ? displayPath(project.cwd) : "新任务使用自动分配的本机目录"}</small>
      </div>
      <div className="project-material-actions">
        {project.cwd && <button className="pd-btn pd-btn--small" disabled={busy} onClick={() => void run(() => openLocalPath(project.cwd!))}><FolderOpen size={15} />打开目录</button>}
        {onWorkspaceSettings && <button className="pd-btn pd-btn--small" onClick={onWorkspaceSettings}>{project.cwd ? "更换目录" : "关联目录"}</button>}
      </div>
    </section>}
    {!rows.length && !visibleOutputs.length && !showWorkspace && <div className="project-workspace-empty">
      <FileText size={28} /><strong>{needle ? "没有匹配的文件" : filter === "output" ? "暂无任务成果" : "暂无资料"}</strong>
      <p>{needle ? "试试其他关键词或切换分类。" : filter === "output" ? "任务生成的文件会显示在这里，也可从原任务中继续处理。" : writable ? "添加参考文件，供后续任务使用。" : "项目成员共享文件后会显示在这里。"}</p>
    </div>}
    {visibleOutputs.map(output => {
      const name = filename(output.path);
      const task = bySession.get(output.sessionId);
      return <article className="project-material-row" key={`${output.sessionId}:${output.id}`}>
        <FileGlyph name={name} />
        <div className="project-material-name">
          <button className="project-file-title" disabled={!onPreview} onClick={() => onPreview?.({ output })}>{name}</button>
          <small>{["任务成果", "仅自己可见", modified(output.producedAt ?? output.updatedAt)].filter(Boolean).join(" · ")}</small>
          <small>来源任务 · {task?.title ?? output.sessionTitle}</small>
          {inputStatus(task)}
        </div>
        <div className="project-material-actions">
          {onPreview && <button className="pd-btn pd-btn--small" disabled={busy} onClick={() => onPreview({ output })}>预览</button>}
          {sharedId && writable && !onAttach && !searchContent && <button type="button" className="pd-btn pd-btn--small" disabled={busy} onClick={() => void shareOutput(output)}>共享成果</button>}
          {onUseOutput && <button className="pd-btn pd-btn--small" disabled={busy} onClick={() => void run(() => onUseOutput(output))}>用于新任务</button>}
        </div>
      </article>;
    })}
    {rows.map(row => {
      const { local, remote } = row;
      const localDocumentId = local?.sharedAssets?.[account]?.documentId;
      const oldCopy = !!remote && !!localDocumentId && localDocumentId !== remote.id;
      const linked = source(row);
      const folder = local?.kind === "folder";
      const ready = remote?.status === "ready" && (!remote.currentDocumentId || remote.currentDocumentId === remote.id);
      const author = remote ? snapshot?.events.find(event => event.resourceId === remote.id && event.kind.startsWith("document_"))?.actorName
        : local?.updater === "-" ? undefined : local?.updater;
      const metadata = [
        category(row) === "output" ? remote ? "已共享成果" : "任务成果" : folder ? "工作文件夹" : null,
        remote ? "项目成员可见" : "仅自己可见",
        remote && `v${remote.version}`,
        remote && (ready ? "已就绪" : remote.status === "failed" ? "处理失败" : "处理中"),
        author, modified(remote?.updatedAt ?? local?.updatedAt),
      ];
      return <article className="project-material-row" key={row.id}>
        <FileGlyph name={row.name} folder={folder} />
        <div className="project-material-name">
          <button className="project-file-title" disabled={folder ? !local.path : !onPreview}
            onClick={() => folder ? void run(() => openLocalPath(local.path!)) : onPreview?.({ asset: row })}>{row.name}</button>
          <small>{metadata.filter(Boolean).join(" · ")}</small>
          {linked ? <small>来源任务 · {linked.title}</small> : local?.sourceSessionId && <small>来自原任务 · 可在预览中打开来源</small>}
          {oldCopy && <small className="project-material-notice">本机副本为旧版，预览和下载使用团队版本。</small>}
          {remote?.currentDocumentId && remote.currentDocumentId !== remote.id && <small>上一有效版本可用</small>}
          {!remote && !local?.path && <small className="project-material-notice">本机副本不可用，请重新添加。</small>}
          {inputStatus(linked)}
        </div>
        <div className="project-material-actions">
          {onPreview && !folder && <button className="pd-btn pd-btn--small" disabled={busy || (!remote && !local?.path)} onClick={() => onPreview({ asset: row })}>预览</button>}
          {remote && <button className="pd-btn pd-btn--small" disabled={busy} onClick={() => void run(async () => {
            const identity = captureTeamProjectOperation();
            await orgDownloadDocument(remote.id, false, row.name, identity.expectedGeneration);
          })}>下载</button>}
          {onAttach && (sharedId ? ready : local?.kind === "file" && local.path) && <button type="button" className="pd-btn pd-btn--small" disabled={busy}
            onClick={() => onAttach({ id: remote?.id ?? local!.id, title: row.name, version: remote?.version })}>添加到消息</button>}
          {onPreview && remote && (!local?.path || oldCopy) && <button className="pd-btn pd-btn--small" disabled={busy || !ready} onClick={() => onPreview({ asset: row })}>用于新任务</button>}
          {onUseAsset && local?.path && !folder && !(oldCopy && local.originShared?.documentId) && <button className="pd-btn pd-btn--small" disabled={busy || selectedAssetIds.includes(local.id)} onClick={() => onUseAsset(local)}>
            {selectedAssetIds.includes(local.id) ? "已选入任务" : oldCopy ? "用于任务（本机旧版）" : "用于任务"}</button>}
          {sharedId && writable && !remote && local?.path && !folder && <button className="pd-btn pd-btn--small" disabled={busy} onClick={() => void shareLocal(local)}>共享到项目</button>}
          {remote && writable && <button className="pd-btn pd-btn--small" disabled={busy} onClick={() => void upload(remote)}>更新版本</button>}
          {local && <ActionMenu label={`${row.name} 更多操作`} menuLabel="本机副本操作" resetKey={scope} busy={busy}
            menuZIndex="var(--echo-layer-dialog-popover)" triggerClassName="pd-btn pd-btn--small pd-btn--ghost" trigger={<MoreHorizontal size={16} aria-hidden="true" />}>
            {({ close }) => <>
              {local.path && <button type="button" role="menuitem" className="topbar-actions__item" onClick={() => {
                close(true); void openCopy(local);
              }}><FolderOpen size={15} />{oldCopy ? "打开本机旧版" : "打开本机副本"}</button>}
              <button type="button" role="menuitem" className="topbar-actions__item" aria-haspopup="dialog" onClick={() => {
                close(true); removeLocal(local);
              }}><Trash2 size={15} />移除副本</button>
            </>}
          </ActionMenu>}
        </div>
        {!!row.previousLocals?.length && <details className="project-material-history">
          <summary>本机历史版本（{row.previousLocals.length}）</summary>
          {row.previousLocals.map(file => <div key={file.id}><span>{file.name}</span>
            <button className="pd-btn pd-btn--small" disabled={!file.path || busy} onClick={() => void openCopy(file)}>打开旧副本</button>
          </div>)}
        </details>}
      </article>;
    })}
    {dialog}
  </div>;
}
