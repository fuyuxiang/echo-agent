import { Button, IconButton, InlineButton } from "@/components/Button";
import { ProjectChatLibrary, FileBadge, FileSearch } from "./ProjectChatLibrary";
import { ProjectDeliveryPreview } from "./ProjectResourcePreview";
import { attachmentSizeLabel } from "@/lib/attachment-preview";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { FileText, FolderOpen, MoreHorizontal, Upload, Trash2, Download, MessageSquareText } from "lucide-react";
import type { TaskArtifact } from "@/lib/artifact-catalog";
import type { ProjectResource } from "./ProjectResourcePreview";
import { flushProjectPersistence, useProjectsStore, type ProjectMeta, type AssetItem, type TaskItem } from "@/stores/projects-store";
import { filesystemPickFiles, projectAssetsImport, projectAssetsUse, openLocalPath, projectAssetRemove } from "@/lib/agent-client";
import { orgDownloadDocument } from "@/lib/org-client";
import { canEditTeamProject, captureTeamProjectOperation, type SharedAsset, type TeamProjectOperation } from "@/lib/team-project-client";
import { deliveryIsCurrent, isProjectOriginVisible, projectAssetRows, unarchivedProjectOutputs, type UnifiedAsset } from "@/lib/project-tasks";
import { projectPublicationLinks } from "@/lib/project-sharing";
import type { ProjectWorkspace } from "@/lib/use-project-workspace";
import { useAppDialog } from "./AppDialog";
import { ActionMenuItem, ActionMenu } from "./ActionMenu";
import { findProjectConversationDocuments } from "@/lib/project-conversation";
import { authorizeProjectCopy, importProjectOutput, isPersonalProjectDocument, shareProjectAsset } from "@/lib/project-files";
import { FileTypeIcon } from "@/lib/file-type-icon";
import { displayPath } from "@/lib/display-path";
import "@/styles/project-materials.css";

type Category = "all" | "reference" | "output";
const indexLabels = {pending:"已保存", indexing:"索引中", ready:"可检索", partial:"部分可检索", unavailable:"不可检索", failed:"索引失败"};
const reviewLabels = {submitted:"审核中",accepted:"已通过",returned:"需修改",published:"已发布"};
const filename = (path: string) => path.replace(/\\/g, "/").split("/").pop() || path;
const dateFormat = new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
function modified(value?: string | number) {
  if (!value) return;
  const time = new Date(value);
  if (Number.isFinite(time.getTime())) return dateFormat.format(time);
}
function FileGlyph({ name, folder }: { name: string; folder?: boolean }) {
  const extension = name.split(".").pop()?.toLowerCase();
  const type = folder ? "folder" : ["xlsx", "xls", "csv"].includes(extension ?? "") ? "sheet"
    : extension === "pdf" ? "pdf" : ["pptx", "ppt", "html"].includes(extension ?? "") ? "slides" : "file";
  return <span className="project-file-glyph" data-type={type}><FileTypeIcon name={name} kind={folder ? "directory" : "file"} size={21} /></span>;
}

export function ProjectMaterials({ project, account, sharedId, workspace, selectedAssetIds, onUseAsset, outputs = [], onPreview, onUseOutput, initialFilter = "all", addRequested, onAddHandled, onAttach, searchContent, localDocumentIds, onWorkspaceSettings,
  mainOnly, actorId, onLocate, onTask, outputNotice }: {
  mainOnly?: boolean; actorId?: string; onLocate?: (id:string)=>void; onTask?: (id:string)=>void; outputNotice?: React.ReactNode;
  project: ProjectMeta; account: string; sharedId?: string; workspace: ProjectWorkspace; selectedAssetIds: string[]; onUseAsset?: (asset: AssetItem) => void;
  outputs?: TaskArtifact[]; onPreview?: (resource: ProjectResource) => void; onUseOutput?: (output: TaskArtifact) => Promise<void>;
  initialFilter?: Category; addRequested?: boolean; onAddHandled?: () => void;
  onWorkspaceSettings?: () => void;
  onAttach?: (document: { id: string; title: string; version?: number }) => void;
  searchContent?: boolean;
  localDocumentIds?: string[];
}) {
  const [filter, setFilter] = useState<"docs"|"chat"|"output">(initialFilter === "output" ? "output" : "docs");
  const [type, setType] = useState("");
  const [query, setQuery] = useState("");
  const [count, setCount] = useState<number>();
  const [highlight, setHighlight] = useState<string>();
  const [preview, setPreview] = useState<string>();
  const [showWorkspace, toggleWorkspace] = useState(false);
  const highlighted = useRef<HTMLElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const views = useRef<Partial<Record<typeof filter,{query:string;type:string;top:number}>>>({});
  useLayoutEffect(()=>{
    if (list.current) list.current.scrollTop=views.current[filter]?.top ?? 0;
  },[filter,preview]);
  useEffect(() => {
    if (filter === "docs" && highlight) highlighted.current?.scrollIntoView?.({block:"nearest"});
  }, [filter, highlight, workspace.snapshot]);
  const [contentMatches, setContentMatches] = useState<{ key: string; ids: string[]; incomplete?: boolean }>();
  const matchKey = `${project.id}:${sharedId ?? "local"}:${account}:${query}`;
  const canSearch = searchContent && filter === "docs" && (!sharedId || workspace.snapshot?.id === sharedId);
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
  const category = (row: UnifiedAsset) => row.local?.kind === "folder" ? "work"
    : row.local?.purpose === "output" || source(row) || row.local?.sharedAssets?.[account]?.discussionSourceId ? "output" : "reference";
  const needle = query.trim().toLocaleLowerCase();
  const matchesType = (name:string) => !type || (/\.(?:png|jpe?g|webp|gif|bmp|heic)$/i.test(name) === (type === "image"));
  const matchName = (name:string) => name.toLocaleLowerCase().includes(needle);
  const hiddenSessions = new Set<string>();
  for (const item of [...project.tasks, ...project.conversations]) {
    const origin = item.originShared;
    if (!origin || !item.sessionId) continue;
    const taskId = "sharedTasks" in item ? item.sharedTasks?.[account]?.taskId :
      "taskId" in origin && typeof origin.taskId==="string" ? origin.taskId : undefined;
    if (!snapshot || !isProjectOriginVisible(origin, account, sharedId) || taskId && !remoteTasks.has(taskId))
      hiddenSessions.add(item.sessionId);
  }
  const available = documents.filter(({local,remote}) => {
    if (remote) return true;
    if (!local || local.sourceSessionId && hiddenSessions.has(local.sourceSessionId)) return false;
    const original = local.originShared?.documentId;
    if (local.originShared && (!snapshot || original && !snapshot.assets.some(item=>item.id===original))) return false;
    return !onAttach || !!sharedId || isPersonalProjectDocument(local) &&
      (local.kind!=="file" || !localDocumentIds || localDocumentIds.includes(local.id));
  });
  const docs = available.filter(row => row.remote || category(row) !== "output");
  const archived = available.filter(row => !row.remote && category(row) === "output");
  const rows = (filter === "output" ? archived : docs).filter(row => matchesType(row.name) &&
    (matchName(row.name) || filter==="output" && matchName(source(row)?.title ?? "") || matches?.ids.includes(row.remote?.id ?? row.local?.id ?? "") ||
      (row.remote?.currentDocumentId && matches?.ids.includes(row.remote.currentDocumentId))));
  const localOutputs = unarchivedProjectOutputs(outputs, assets).filter(o => !hiddenSessions.has(o.sessionId)
    && !snapshot?.runs?.some(r => r.sessionId === o.sessionId && r.actorId !== actorId));
  const visibleOutputs = filter === "output" ? localOutputs.filter(o => matchesType(filename(o.path)) && (matchName(filename(o.path)) || matchName(bySession.get(o.sessionId)?.title ?? o.sessionTitle))) : [];
  const versions = snapshot?.tasks.flatMap(task => (task.deliveries ?? (task.delivery ? [task.delivery] : []))
    .filter(file => file.status === "published" || writable && actorId &&
      (file.submitterId === actorId || (file.reviewerId ? file.reviewerId === actorId : snapshot.role === "admin")))
    .map(file => ({task,file}))) ?? [];
  const visibleVersions = filter === "output" ? versions.filter(({file,task}) => matchesType(file.title) && (matchName(file.title) || matchName(task.title))) : [];
  const delivery = visibleVersions.find(({file}) => file.id === preview);
  const tabs = [
    {id:"docs",label:"项目文档",count:docs.length},
    ...(sharedId ? [{id:"chat" as const,label:"群聊文件",count}] : []),
    {id:"output",label:"任务成果",count:archived.length + localOutputs.length + versions.length},
  ] as const;
  const switchTo = (tab: typeof filter) => {
    if (filter===tab) return;
    if (list.current) views.current[filter]={query,type,top:list.current.scrollTop};
    const previous=views.current[tab];
    setFilter(tab); setQuery(previous?.query ?? ""); setType(previous?.type ?? "");
    setPreview(undefined); setHighlight(undefined); toggleWorkspace(false);
  };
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
  const share = (asset: AssetItem, identity: TeamProjectOperation, previous?: SharedAsset) => {
    if (!sharedId) throw new Error("项目尚未开启共享");
    return shareProjectAsset(project.id, account, sharedId, asset, identity, () => assertWritable(identity, previous), previous);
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
    switchTo("docs");
    setQuery(""); setType("");
  });
  const isTeamSession = (id: string) => !!(bySession.get(id)?.originShared ||
    project.conversations.some(item => item.sessionId===id && item.originShared) ||
    snapshot?.runs?.some(item => item.sessionId===id));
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
    if (isTeamSession(output.sessionId)) throw new Error("团队成果需先送审，请打开来源任务。");
    const copy = await importProjectOutput(project.id, output);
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
      const granted = await authorizeProjectCopy(project.id, path, asset.fileRevision);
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
      {onPreview && Array.from(replacements, ([id, asset]) => <InlineButton type="button" key={id} className="project-check-inputs"
        onClick={() => onPreview({ asset })}>查看新版「{asset.name}」</InlineButton>)}
    </details>;
    if (Object.keys(revisions).length) return <InlineButton type="button" className="project-check-inputs" disabled={busy} onClick={() => void run(async () => {
      await flushProjectPersistence();
      await projectAssetsUse(project.id, Object.keys(revisions), undefined, revisions);
      if (current.current.scope === scope) setNotice(`「${task.title}」的 ${Object.keys(revisions).length} 份本机输入与任务记录的版本一致。`);
    })}>核对本机输入版本</InlineButton>;
    return null;
  };
  if (delivery && snapshot) return <ProjectDeliveryPreview projectId={snapshot.id} taskId={delivery.task.id} file={delivery.file} onBack={()=>setPreview(undefined)}/>;
  return <>
    <div role="tablist" aria-label="文件分类" className="project-file-tabs">
      {tabs.map(({id,label,count},i)=><InlineButton role="tab" key={id} tabIndex={filter===id ? 0 : -1} aria-selected={filter===id}
        onClick={()=>switchTo(id)} onKeyDown={e=>{
          if (!["ArrowLeft","ArrowRight","Home","End"].includes(e.key)) return;
          e.preventDefault();
          const next = e.key==="Home" ? 0 : e.key==="End" ? tabs.length-1 : (i+(e.key==="ArrowRight"?1:-1)+tabs.length)%tabs.length;
          switchTo(tabs[next].id);
          e.currentTarget.parentElement?.querySelectorAll("button")[next]?.focus();
        }}>{label}{count!==undefined && <small>{count}</small>}</InlineButton>)}
    </div>
    {sharedId && !snapshot && <div role="status" className="project-files-toolbar">
      {workspace.loading ? "正在加载项目文件…" : workspace.error || "项目文件暂不可用"}
      <Button variant="secondary" disabled={workspace.loading} onClick={()=>void workspace.refresh()}>重试</Button>
    </div>}
    {snapshot && <section role="tabpanel" className="project-files-pane" hidden={filter!=="chat"}>
      <ProjectChatLibrary snapshot={snapshot} mainOnly={!!mainOnly} active={filter==="chat"} onCount={setCount} refresh={workspace.refresh}
        onLocate={id=>onLocate?.(id)} onSaved={id=>{switchTo("docs");setQuery("");setType("");setHighlight(id);}}/>
    </section>}
    {filter!=="chat" && <section key={filter} role="tabpanel" className="project-files-pane">
    <div className="project-files-toolbar">
      <FileSearch {...{query,setQuery,type,setType}} label={filter==="output" ? "搜索文件名或任务" : canSearch ? "搜索文件名或正文" : "搜索文件名"}/>
      {filter==="docs" && <>
        {onWorkspaceSettings && <IconButton label="工作文件" onClick={()=>toggleWorkspace(!showWorkspace)}><FolderOpen size={16}/></IconButton>}
        <Button variant="primary" aria-label="添加资料" disabled={busy || !writable} onClick={()=>void upload()}><Upload size={15}/>上传</Button>
      </>}
    </div>
    <div className="project-files-list" ref={list}>
    {filter==="output" && outputNotice}
    {highlight && !docs.some(r=>r.remote?.id===highlight) && <p role="status">文档已更新或暂不可见。<InlineButton onClick={()=>void workspace.refresh()}>刷新</InlineButton></p>}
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
        {project.cwd && <InlineButton className="pd-btn pd-btn--small" disabled={busy} onClick={() => void run(() => openLocalPath(project.cwd!))}><FolderOpen size={15} />打开目录</InlineButton>}
        {onWorkspaceSettings && <InlineButton className="pd-btn pd-btn--small" onClick={onWorkspaceSettings}>{project.cwd ? "更换目录" : "关联目录"}</InlineButton>}
      </div>
    </section>}
    {!rows.length && !visibleOutputs.length && !visibleVersions.length && !showWorkspace && <div className="project-workspace-empty">
      <FileText size={28} /><strong>{needle || type ? "没有匹配的文件" : filter === "output" ? "暂无任务成果" : "暂无资料"}</strong>
      {(needle || type) && <Button variant="secondary" onClick={()=>{setQuery("");setType("");}}>清空筛选</Button>}
      <p>{needle || type ? "试试其他关键词或切换分类。" : filter === "output" ? "任务生成的文件会显示在这里，也可从原任务中继续处理。" : writable ? "添加参考文件，供后续任务使用。" : "项目成员共享文件后会显示在这里。"}</p>
    </div>}
    {visibleVersions.map(({file,task})=><article key={file.id} className="project-library-row">
      <FileBadge name={file.title}/><div>
        <InlineButton className="project-file-title" title={file.title} onClick={()=>{views.current.output={query,type,top:list.current?.scrollTop ?? 0};setPreview(file.id);}}>{file.title}</InlineButton>
        <small>{task.title} · v{file.version} · {attachmentSizeLabel(file.byteSize)} · {modified(file.submittedAt)}</small>
      </div>
      <div className="project-library-actions">
        <span className="project-file-state" data-state={file.status}>{reviewLabels[file.status]}</span>
        {onTask && <Button variant="secondary" size="compact" onClick={()=>onTask(task.id)}>查看任务</Button>}
      </div>
    </article>)}
    {visibleOutputs.map(output => {
      const name = filename(output.path);
      const task = bySession.get(output.sessionId);
      const teamRun = snapshot?.runs?.find(r=>r.sessionId===output.sessionId);
      const taskId = teamRun?.taskId ?? task?.id;
      return <article className="project-library-row" key={`${output.sessionId}:${output.id}`}>
        <FileBadge name={name} />
        <div className="project-material-name">
          <InlineButton className="project-file-title" disabled={!onPreview} onClick={() => onPreview?.({ output })}>{name}</InlineButton>
          <small>{["任务成果", "仅自己可见", modified(output.producedAt ?? output.updatedAt)].filter(Boolean).join(" · ")}</small>
          <small>来源任务 · {(teamRun && remoteTasks.get(teamRun.taskId)?.title) || task?.title || output.sessionTitle}</small>
          {inputStatus(task)}
        </div>
        <div className="project-library-actions">
          {taskId && onTask && <Button variant="ghost" size="compact" onClick={()=>onTask(taskId)}>查看任务</Button>}
          {onPreview && <Button variant="secondary" size="compact" disabled={busy} onClick={()=>onPreview({output})}>预览</Button>}
          {sharedId && writable && !onAttach && !isTeamSession(output.sessionId) &&
            <Button variant="ghost" size="compact" disabled={busy} onClick={()=>void shareOutput(output)}>共享成果</Button>}
          {!teamRun && onUseOutput && <InlineButton disabled={busy} onClick={()=>void run(()=>onUseOutput(output))}>用于新任务</InlineButton>}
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
        remote?.indexStatus ? indexLabels[remote.indexStatus] : remote && (ready ? "已就绪" : remote.status === "failed" ? "处理失败" : "处理中"),
        remote?.ownerName || author, modified(remote?.updatedAt ?? local?.updatedAt),
        (remote || local?.sizeBytes !== undefined) && attachmentSizeLabel(remote?.byteSize ?? local?.sizeBytes ?? 0),
        remote?.visualStatus === "unavailable" && "未识图",
      ];
      const selected = !!highlight && remote?.id===highlight;
      const taskId = linked?.id ?? (remote && (versions.find(v=>v.file.documentId===remote.id)?.task.id
        ?? snapshot?.tasks.find(t=>t.publishedDocument?.id===remote.id)?.id));
      return <article className="project-library-row" key={row.id} ref={selected ? highlighted : undefined} data-highlight={selected || undefined}>
        {folder ? <FileGlyph name={row.name} folder/> : <FileBadge name={row.name}/>}
        <div className="project-material-name">
          <InlineButton className="project-file-title" title={row.name} disabled={folder ? !local.path : !onPreview}
            onClick={() => folder ? void run(() => openLocalPath(local.path!)) : onPreview?.({ asset: row })}>{row.name}</InlineButton>
          <small>{metadata.filter(Boolean).join(" · ")}</small>
          {linked ? <small>来源任务 · {linked.title}</small> : local?.sourceSessionId && <small>来自原任务 · 可在预览中打开来源</small>}
          {oldCopy && <small className="project-material-notice">本机副本为旧版，预览和下载使用团队版本。</small>}
          {remote?.currentDocumentId && remote.currentDocumentId !== remote.id && <small>上一有效版本可用</small>}
          {!remote && !local?.path && <small className="project-material-notice">本机副本不可用，请重新添加。</small>}
          {inputStatus(linked)}
        </div>
        <div className="project-library-actions">
          {onAttach && filter==="docs" && (sharedId ? ready : local?.kind === "file" && local.path) &&
            <Button variant="secondary" size="compact" disabled={busy}
              onClick={()=>onAttach({id:remote?.id ?? local!.id,title:row.name,version:remote?.version})}>添加到消息</Button>}
          {taskId && onTask && <InlineButton onClick={()=>onTask(taskId)}>查看任务</InlineButton>}
          {remote?.chatSource && onLocate && <IconButton label="定位原消息" onClick={()=>onLocate(remote.chatSource!.messageId)}><MessageSquareText size={16}/></IconButton>}
          {remote && <IconButton label="下载" disabled={busy} onClick={()=>void run(async()=>{
            const identity = captureTeamProjectOperation();
            await orgDownloadDocument(remote.id,false,row.name,identity.expectedGeneration);
          })}><Download size={16}/></IconButton>}
          {(local || remote && writable) && <ActionMenu label={`${row.name} 更多操作`} menuLabel="文件操作" resetKey={scope} busy={busy}
            menuZIndex="var(--echo-layer-dialog-popover)" triggerClassName="pd-btn pd-btn--small pd-btn--ghost" trigger={<MoreHorizontal size={16} aria-hidden="true" />}>
            {({ close }) => <>
              {remote && writable && <ActionMenuItem role="menuitem" className="topbar-actions__item" onClick={()=>{close(true);void upload(remote);}}>更新版本</ActionMenuItem>}
              {mainOnly && writable && remote?.canReindex && <ActionMenuItem role="menuitem" className="topbar-actions__item" onClick={()=>{
                close(true); void run(async()=>{
                  assertWritable(captureTeamProjectOperation(),remote);
                  await workspace.mutate("reindexProjectAsset",{version:remote.version},remote.id);
                  setNotice("已请求重新索引，完成后可在此查看状态。");
                });
              }}>重新索引</ActionMenuItem>}
              {onUseAsset && local?.path && !folder && !(oldCopy && local.originShared?.documentId) &&
                <ActionMenuItem role="menuitem" className="topbar-actions__item" disabled={selectedAssetIds.includes(local.id)} onClick={()=>{close(true); onUseAsset(local);}}>
                {selectedAssetIds.includes(local.id) ? "已选入任务" : oldCopy ? "用于任务（本机旧版）" : "用于任务"}</ActionMenuItem>}
              {sharedId && writable && !remote && local?.path && !folder && !local.originShared && !(local.sourceSessionId && isTeamSession(local.sourceSessionId)) &&
                <ActionMenuItem role="menuitem" className="topbar-actions__item" onClick={()=>{close(true);void shareLocal(local);}}>共享到项目</ActionMenuItem>}
              {local?.path && <ActionMenuItem role="menuitem" className="topbar-actions__item" onClick={()=>{ close(true); void openCopy(local); }}>
                <FolderOpen size={15} />{oldCopy ? "打开本机旧版" : "打开本机副本"}</ActionMenuItem>}
              {local && <ActionMenuItem role="menuitem" className="topbar-actions__item" aria-haspopup="dialog" onClick={()=>{close(true);removeLocal(local);}}>
                <Trash2 size={15}/>移除副本</ActionMenuItem>}
            </>}
          </ActionMenu>}
        </div>
        {!!row.previousLocals?.length && <details className="project-material-history">
          <summary>本机历史版本（{row.previousLocals.length}）</summary>
          {row.previousLocals.map(file => <div key={file.id}><span>{file.name}</span>
            <InlineButton className="pd-btn pd-btn--small" disabled={!file.path || busy} onClick={() => void openCopy(file)}>打开旧副本</InlineButton>
          </div>)}
        </details>}
      </article>;
    })}
    </div></section>}
    {dialog}
  </>;
}
