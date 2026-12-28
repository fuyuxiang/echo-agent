import { InlineButton } from "@/components/Button";
import { Button as MaiaButton } from "@/components/ui/button";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useAppDialog } from "./AppDialog";
import { useOrgSessionStore } from "@/stores/org-session-store";
import { useProjectsStore, type ProjectMeta, type ProjectOrganizationOrigin } from "@/stores/projects-store";
import { projectAssetsUse } from "@/lib/agent-client";
import { captureTeamProjectOperation, PROJECT_DELETED_MESSAGE, teamProjectRequest, teamProjectUpload, type TeamProject, type TeamProjectSnapshot } from "@/lib/team-project-client";
import { projectCollaborationCapabilities } from "@/lib/team-project-client";
import { projectSharingAccount, publicationKey, notifyProjectSharing, sharedProjectId } from "@/lib/project-sharing";
import { withProjectAssetSharing } from "@/lib/project-asset-sharing";
import { readLocalProjectConversation, type ProjectChatMessage } from "@/lib/project-conversation";

interface Publication {
  projectId?: string;
  creating?: boolean;
  complete?: boolean;
  files: string[];
  tasks: string[];
  createdTasks: Record<string, string>;
  createdAssets?: Record<string, string>;
  createdAssetFamilies?: Record<string, string>;
  taskRequestIds?: Record<string, string>;
  selectedFiles: string[];
  selectedTasks: string[];
  selectedMessages?: string[];
  selectedMessageVersions?: Record<string, string>;
  createdMessages?: Record<string, string>;
  messageRequests?: Record<string, { id: string; revision?: number }>;
  requestId?: string;
}
const empty = (): Publication => ({ files: [], tasks: [], createdTasks: {}, selectedFiles: [], selectedTasks: [] });
const activePublications = new Set<string>();
const publicationListeners = new Set<() => void>();
const subscribePublication = (listener: () => void) => { publicationListeners.add(listener); return () => { publicationListeners.delete(listener); }; };
async function publishOnce(key: string, work: () => Promise<void>) {
  if (activePublications.has(key)) throw new Error("项目仍在发布中，请等待当前发布结束");
  activePublications.add(key); publicationListeners.forEach(listener => listener());
  try { await work(); }
  finally { activePublications.delete(key); publicationListeners.forEach(listener => listener()); }
}
function readPublication(key: string): Publication {
  const raw = localStorage.getItem(key);
  if (!raw) return empty();
  const value = JSON.parse(raw) as Publication;
  if (!Array.isArray(value.files) || !Array.isArray(value.tasks) || !value.createdTasks || !Array.isArray(value.selectedFiles) || !Array.isArray(value.selectedTasks)) {
    throw new Error("发布恢复记录无法读取，请先在团队项目中核对已共享内容");
  }
  return value;
}

function canShareExcerpt(message: ProjectChatMessage) {
  return !message.retracted && !!message.text.trim() && message.author.kind !== "system";
}

async function excerptVersion(message: ProjectChatMessage): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify([message.revision, message.text, message.author.name, message.createdAt]));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

async function findDiscussionExcerpts(projectId: string, ids: string[]) {
  const unmatched = new Set(ids);
  const result: ProjectChatMessage[] = [];
  let before: number | undefined;
  while (unmatched.size) {
    const page = await readLocalProjectConversation(projectId, before, false);
    for (const message of page.messages) {
      if (canShareExcerpt(message) && unmatched.delete(message.id)) result.push(message);
    }
    const next = page.messages[0]?.sequence;
    if (!page.hasOlder || next === undefined || before !== undefined && next >= before) break;
    before = next;
  }
  if (unmatched.size) throw new Error("部分已选讨论已撤回或不可用。请核对选择后重试。");
  return result.sort((left, right) => left.sequence - right.sequence);
}

function DiscussionExcerptPicker({ projectId, selected, previewed, published }: {
  projectId: string;
  selected: Set<string>;
  previewed: Map<string, ProjectChatMessage>;
  published?: Record<string, string>;
}) {
  const [messages, setMessages] = useState<ProjectChatMessage[]>([]);
  const [next, setNext] = useState<number>();
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [selection, updateSelection] = useState(0);
  const load = async (before?: number) => {
    if (loading) return;
    setLoading(true);
    setError("");
    try {
      const page = await readLocalProjectConversation(projectId, before, false);
      const cursor = page.messages[0]?.sequence;
      setMessages(previous => [...new Map([...previous, ...page.messages.filter(canShareExcerpt)].map(message => [message.id, message])).values()]);
      setNext(page.hasOlder && cursor !== undefined && (before === undefined || cursor < before) ? cursor : undefined);
      setLoaded(true);
    } catch (failure) {
      setError(String(failure).replace(/^Error:\s*/, ""));
    } finally { setLoading(false); }
  };
  return <details onToggle={event => { if (event.currentTarget.open && !loaded && !error) void load(); }}>
    <summary>选择个人项目中的讨论摘录</summary>
    <p>所选文字将以历史留言发布。文件可在资料列表中选择。</p>
    {!!selected.size && <p>
      已选 {selected.size} 条
      <InlineButton type="button" className="pd-btn pd-btn--small" onClick={() => { selected.clear(); previewed.clear(); updateSelection(selection + 1); }}>清除摘录选择</InlineButton>
    </p>}
    {messages.map(message => <label key={message.id} style={{ display: "block" }}>
      <input type="checkbox" checked={Boolean(published?.[message.id]) || selected.has(message.id)} disabled={Boolean(published?.[message.id])} onChange={event => {
        if (event.target.checked) { selected.add(message.id); previewed.set(message.id, message); }
        else { selected.delete(message.id); previewed.delete(message.id); }
        updateSelection(selection + 1);
      }} /> {message.author.name} · {new Date(message.createdAt).toLocaleDateString()}
      <span style={{ display: "block", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{message.text}</span>
    </label>)}
    {loading && <p role="status">正在读取本机讨论…</p>}
    {error && <p role="alert">{error}<InlineButton type="button" className="pd-btn pd-btn--small" onClick={() => void load(next)}>重试读取</InlineButton></p>}
    {loaded && !loading && !messages.length && !next && <p>暂无可共享的讨论摘录。</p>}
    {!loading && !error && next !== undefined && <InlineButton type="button" className="pd-btn pd-btn--small" onClick={() => void load(next)}>加载更早的讨论</InlineButton>}
  </details>;
}

/** Persist publication IDs and selection progress by account and local project. */
export function PublishTeamProjectButton({ project, onPublished, onLinked, collaborationMode = false }: { project: ProjectMeta; onPublished?: (id: string) => void; onLinked?: (id: string) => void | Promise<void>; collaborationMode?: boolean }) {
  const live = useProjectsStore(s => s.projects.find(p => p.id === project.id)) ?? project;
  const account = useOrgSessionStore(s => projectSharingAccount(s.session));
  const loggedIn = useOrgSessionStore(s => s.session?.loggedIn);
  const key = publicationKey(project.id, account);
  const deletedProjectId = live.deletedSharedProjects?.[account];
  const linkedProjectId = sharedProjectId(live, account);
  const publishing = useSyncExternalStore(subscribePublication, () => activePublications.has(key));
  const currentKey = useRef(key);
  const mounted = useRef(true);
  const callbacks = useRef({ onLinked, onPublished });
  callbacks.current = { onLinked, onPublished };
  currentKey.current = key;
  const pending = useRef<Publication>(empty());
  const [state, setState] = useState<Publication>(empty());
  const [error, setError] = useState("");
  const { requestConfirmation, requestInput, dialog } = useAppDialog(`${project.id}:${account}:${deletedProjectId ?? ""}`);
  useEffect(() => {
    mounted.current = true;
    pending.current = empty(); setState(empty()); setError("");
    try {
      const publication = readPublication(key);
      const previousId = publication.projectId;
      const targetId = linkedProjectId ?? (previousId === deletedProjectId ? undefined : previousId);
      pending.current = previousId && previousId !== targetId ? empty() : publication;
      pending.current.projectId = targetId;
      setState(pending.current);
    }
    catch (error) { setError(String(error)); }
    return () => { mounted.current = false; };
  }, [key, publishing, deletedProjectId, linkedProjectId]);
  if (!loggedIn) return null;
  const save = (value: Publication) => {
    const currentProject = useProjectsStore.getState().projects.find(item => item.id === project.id) ?? live;
    if (value.projectId && currentProject.deletedSharedProjects?.[account] === value.projectId) {
      throw new Error(PROJECT_DELETED_MESSAGE);
    }
    localStorage.setItem(key, JSON.stringify(value));
    notifyProjectSharing();
    if (mounted.current && currentKey.current === key) {
      pending.current = value;
      setState({ ...value });
    }
  };
  const recoverCreation = async () => {
    try {
      const identity = captureTeamProjectOperation();
      const projects = await teamProjectRequest<TeamProject[]>("list", undefined, undefined, undefined, identity);
      identity.assertCurrent();
      if (!mounted.current || currentKey.current !== key) return;
      const candidates = projects.filter(item => item.role === "admin");
      requestInput({ title: "恢复项目发布", description: "上次创建结果未知。请核对已有项目，确认未创建后再重建。", fields: [{ name: "target", label: "发布目标", defaultValue: "", required: true, options: [{ value: "", label: "请选择目标项目" }, ...candidates.map(item => ({ value: item.id, label: `${item.name} · ${item.id.slice(-8)}` })), { value: "new", label: "已核对，没有创建成功，重新创建" }] }], action: async values => {
        identity.assertCurrent();
        if (!values.target || (values.target !== "new" && !candidates.some(item => item.id === values.target))) throw new Error("请选择有效目标");
        save({ ...pending.current, projectId: values.target === "new" ? undefined : values.target, creating: false });
      } });
    } catch (error) { setError(String(error)); }
  };
  const publish = () => {
    const identity = captureTeamProjectOperation();
    const selectedFiles = new Set(pending.current.selectedFiles), selectedTasks = new Set(pending.current.selectedTasks);
    const selectedMessages = new Set(pending.current.selectedMessages);
    const previewed = new Map<string, ProjectChatMessage>();
    const canShare = (origin?: ProjectOrganizationOrigin) => !origin || origin.account === account && origin.projectId === state.projectId;
    const taskShared = (task: ProjectMeta["tasks"][number]) => state.tasks.includes(task.id)
      || !!state.projectId && task.sharedTasks?.[account]?.projectId === state.projectId && !!task.sharedTasks[account].taskId;
    const assetShared = (asset: ProjectMeta["assets"][number]) => state.files.includes(asset.id)
      || !!state.projectId && asset.sharedAssets?.[account]?.projectId === state.projectId && !!asset.sharedAssets[account].documentId;
    requestConfirmation({ title: collaborationMode ? state.projectId ? "共享项目内容" : "开启项目协作" : state.projectId ? "继续发布项目内容" : "发布为团队项目", confirmLabel: collaborationMode ? "确认共享" : "发布并管理成员", description: <>
      <p>成员可见项目目标和所选内容。个人会话、备注和专家工作记忆仅留在本机。</p>
      <p>{state.projectId ? "将更新已有团队项目。" : "发布后可邀请组织成员。"}</p>
      {live.assets.filter(a => a.kind === "file" && a.path && canShare(a.originShared)).map(a => <label key={a.id} style={{ display: "block" }}><input type="checkbox" defaultChecked={assetShared(a) || selectedFiles.has(a.id)} disabled={assetShared(a)} onChange={e => { if (e.target.checked) selectedFiles.add(a.id); else selectedFiles.delete(a.id); }} /> {a.name}{assetShared(a) && "（已发布）"}</label>)}
      {live.tasks.filter(t => canShare(t.originShared)).map(t => <label key={t.id} style={{ display: "block" }}><input type="checkbox" defaultChecked={taskShared(t) || selectedTasks.has(t.id)} disabled={taskShared(t)} onChange={e => { if (e.target.checked) selectedTasks.add(t.id); else selectedTasks.delete(t.id); }} /> 任务：{t.title}{taskShared(t) && "（已发布）"}</label>)}
      {collaborationMode && <DiscussionExcerptPicker projectId={project.id} selected={selectedMessages} previewed={previewed} published={state.createdMessages} />}
    </>, action: () => publishOnce(key, async () => {
      identity.assertCurrent();
      const value = pending.current;
      const currentProject = useProjectsStore.getState().projects.find(item => item.id === live.id) ?? live;
      for (const task of currentProject.tasks) {
        if (!canShare(task.originShared)) selectedTasks.delete(task.id);
      }
      for (const asset of currentProject.assets) {
        if (!canShare(asset.originShared)) selectedFiles.delete(asset.id);
      }
      const messageIds = [...selectedMessages].filter(id => !value.createdMessages?.[id]);
      const messages = await findDiscussionExcerpts(project.id, messageIds);
      identity.assertCurrent();
      const versions: Record<string, string> = {};
      for (const message of messages) {
        const currentVersion = await excerptVersion(message);
        const preview = previewed.get(message.id);
        const expected = preview ? await excerptVersion(preview) : value.selectedMessageVersions?.[message.id];
        if (!expected || expected !== currentVersion) throw new Error("已选讨论缺少可核对的版本或已经变更，请重新选择后发布。");
        versions[message.id] = currentVersion;
      }
      identity.assertCurrent();
      value.selectedFiles = [...selectedFiles]; value.selectedTasks = [...selectedTasks]; value.selectedMessages = messageIds; value.selectedMessageVersions = versions; value.complete = false;
      save(value);
      const capabilities = collaborationMode ? await projectCollaborationCapabilities(identity) : undefined;
      if (messages.length && !capabilities?.projectConversation) throw new Error("请先升级组织服务，再共享选择的项目讨论。");
      if (!value.projectId) {
        if (value.creating && !(capabilities?.idempotentCreate && value.requestId)) throw new Error("请先确认上次创建结果，避免重复创建项目");
        if (capabilities?.idempotentCreate) value.requestId ??= crypto.randomUUID();
        value.creating = true; save(value);
        try {
          const created = await teamProjectRequest<TeamProjectSnapshot>("create", undefined, { name: project.name, goal: project.description ?? "", ...(value.requestId ? { clientRequestId: value.requestId } : {}) }, undefined, identity);
          if (typeof created?.id !== "string" || !created.id) throw new Error("服务端未返回可确认的项目，原项目数据未修改");
          value.projectId = created.id;
          value.creating = false; save(value);
        } catch (error) {
          throw new Error(`创建结果尚未确认。关闭此提示后点击“确认创建结果”，选择目标再继续发布。${String(error)}`);
        }
      }
      identity.assertCurrent();
      const targetId = value.projectId;
      try {
        await useProjectsStore.getState().linkSharedProject(project.id, account, targetId);
      } catch (error) {
        throw new Error(`共享项目已建立，本机关联尚未保存。请重试以继续共享。${String(error)}`);
      }
      identity.assertCurrent();
      if (mounted.current && currentKey.current === key) await callbacks.current.onLinked?.(targetId);
      try {
        // Re-read durable links after every await. Sharing from another surface
        // must not create a second remote identity or overwrite current state.
        const latest = () => useProjectsStore.getState().projects.find(p => p.id === project.id) ?? live;
        if (messages.length) {
          const current = await findDiscussionExcerpts(project.id, messageIds);
          identity.assertCurrent();
          for (const message of current) {
            if (versions[message.id] !== await excerptVersion(message)) throw new Error("已选择的讨论发生变更，请重新预览后发布。");
            identity.assertCurrent();
            value.messageRequests ??= {};
            const request = value.messageRequests[message.id] ??= { id: crypto.randomUUID(), revision: message.revision };
            if (request.revision !== message.revision) throw new Error("上次发布的讨论版本待核对，请先查看共享项目中的历史留言。");
            save(value);
            const header = `个人项目讨论摘录 · ${message.author.name} · ${new Date(message.createdAt).toISOString()}\n\n`;
            if (header.length + message.text.length > 8000) throw new Error("所选讨论过长，请在共享项目中发送经核对的摘录。");
            const published = await teamProjectRequest<{ id: string }>("createComment", targetId, { content: header + message.text, clientRequestId: request.id }, undefined, identity);
            identity.assertCurrent();
            if (!published.id) throw new Error("讨论发布结果未确认，请重试同一请求。");
            value.createdMessages ??= {};
            value.createdMessages[message.id] = published.id;
            save(value);
          }
        }
        for (const selected of latest().tasks.filter(t => selectedTasks.has(t.id) && !value.tasks.includes(t.id))) {
          identity.assertCurrent();
          const task = latest().tasks.find(t => t.id === selected.id);
          if (!task) continue;
          const link = task.sharedTasks?.[account];
          const existing = link?.projectId === value.projectId ? link : undefined;
          if (existing?.taskId && value.createdTasks[task.id] !== existing.taskId) {
            value.createdTasks[task.id] = existing.taskId;
            value.tasks.push(task.id); save(value);
            continue;
          }
          let taskId = existing?.taskId ?? value.createdTasks[task.id];
          if (!taskId) {
            if (existing?.requestId || capabilities?.taskIdentity) {
              value.taskRequestIds ??= {}; value.taskRequestIds[task.id] ??= existing?.requestId ?? crypto.randomUUID(); save(value);
              await useProjectsStore.getState().linkSharedTask(project.id, task.id, account, { projectId: value.projectId, requestId: value.taskRequestIds[task.id] });
              identity.assertCurrent();
            }
            const sourceMessageId = task.sourceMessageId ? value.createdMessages?.[task.sourceMessageId] : undefined;
            taskId = (await teamProjectRequest<{ id: string }>("createTask", value.projectId, { title: task.title, ...(task.description ? { description: task.description } : {}), ...(task.acceptance ? { acceptance: task.acceptance } : {}), ...(value.taskRequestIds?.[task.id] ? { clientRequestId: value.taskRequestIds[task.id] } : {}), ...(sourceMessageId ? { sourceMessageId } : {}) }, undefined, identity)).id;
            if (!taskId) throw new Error("创建任务结果未确认，请刷新核对");
            value.createdTasks[task.id] = taskId; save(value);
          }
          identity.assertCurrent();
          await useProjectsStore.getState().linkSharedTask(project.id, task.id, account, { projectId: value.projectId, taskId, requestId: value.taskRequestIds?.[task.id] });
          if (task.status !== "pending") {
            const snapshot = await teamProjectRequest<TeamProjectSnapshot>("snapshot", value.projectId, undefined, undefined, identity);
            const remoteTask = snapshot.tasks.find(t => t.id === taskId);
            if (!remoteTask) throw new Error("已发布任务已删除，请先打开团队项目核对");
            const status = task.status === "completed" ? "accepted" : task.status === "paused" ? "blocked" : "in_progress";
            if (remoteTask.status !== status) {
              if (remoteTask.revision !== 1) throw new Error("已发布任务被其他成员更新，请先打开团队项目核对");
              await teamProjectRequest("updateTask", value.projectId, { expectedRevision: remoteTask.revision, status }, taskId, identity);
            }
          }
          value.tasks.push(task.id); save(value);
        }
        for (const selected of latest().assets.filter(a => selectedFiles.has(a.id) && a.path && !value.files.includes(a.id))) {
          await withProjectAssetSharing(project.id, account, targetId, selected.id, async () => {
            identity.assertCurrent();
            const asset = latest().assets.find(a => a.id === selected.id);
            if (!asset?.path) return;
            const link = asset.sharedAssets?.[account];
            if (link?.projectId === targetId && link.documentId) {
              value.createdAssets ??= {}; value.createdAssets[asset.id] = link.documentId;
              value.files.push(asset.id); save(value);
              return;
            }
            let uploaded: { docId: string; familyId?: string } | undefined = value.createdAssets?.[asset.id]
              ? { docId: value.createdAssets[asset.id], familyId: value.createdAssetFamilies?.[asset.id] } : undefined;
            if (!uploaded) {
              const [path] = asset.fileRevision
                ? await projectAssetsUse(project.id, [asset.path], "share", { [asset.path]: asset.fileRevision })
                : await projectAssetsUse(project.id, [asset.path], "share");
              identity.assertCurrent();
              if (!path) throw new Error("所选文件不可用，请重新添加文件");
              const currentLink = latest().assets.find(a => a.id === asset.id)?.sharedAssets?.[account];
              uploaded = currentLink?.projectId === targetId && currentLink.documentId
                ? { docId: currentLink.documentId, familyId: currentLink.familyId }
                : await teamProjectUpload(targetId, path, undefined, identity);
            }
            identity.assertCurrent();
            value.createdAssets ??= {}; value.createdAssets[asset.id] = uploaded.docId;
            if (uploaded.familyId) { value.createdAssetFamilies ??= {}; value.createdAssetFamilies[asset.id] = uploaded.familyId; }
            save(value);
            await useProjectsStore.getState().linkSharedAsset(project.id, asset.id, account, { projectId: targetId, documentId: uploaded.docId, familyId: uploaded.familyId });
            value.files.push(asset.id); save(value);
          });
        }
      } catch (error) { throw new Error(`${collaborationMode ? "协作已开启，部分内容尚未共享；可以继续共享剩余内容。" : "团队项目已创建，部分内容尚未发布；离开页面后也可继续发布到同一项目。"}${String(error)}`); }
      identity.assertCurrent(); value.complete = true; save(value);
      if (mounted.current && currentKey.current === key) callbacks.current.onPublished?.(value.projectId);
    }) });
  };
  return <><div className="team-publication-actions">
    {state.projectId && !collaborationMode && <MaiaButton variant="secondary" type="button" className="capability-button" onClick={() => onPublished?.(state.projectId!)}>打开团队项目</MaiaButton>}
    {state.creating && !state.projectId && !state.requestId ? <MaiaButton variant="secondary" type="button" className="capability-button" disabled={publishing} onClick={() => void recoverCreation()}>确认创建结果</MaiaButton> : <MaiaButton variant="secondary" type="button" className="capability-button" disabled={!!error || publishing} onClick={publish}>{collaborationMode ? state.projectId ? "共享更多内容" : state.creating ? "重试开启协作" : "开启协作并选择共享内容" : state.projectId ? state.complete ? "补充发布内容" : "继续发布" : "发布为团队项目"}</MaiaButton>}
  </div>{publishing && <p role="status">正在发布，离开页面后会继续处理。</p>}{error && <p role="alert">{error}</p>}{dialog}</>;
}
