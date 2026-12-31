import { invoke } from "@tauri-apps/api/core";
import { InlineButton } from "@/components/Button";
import { type ReactNode, lazy, Suspense, useEffect, useRef, useState } from "react";
import { openLocalPath } from "@/lib/markdown-host";
import { orgDownloadDocument } from "@/lib/org-client";
import { ArrowUpRight, Paperclip, RotateCw } from "lucide-react";
import type { ProjectChatAttachment } from "@/lib/project-conversation";
import { loadAttachmentPreview } from "@/lib/attachment-preview";
import { authorizeDocumentArtifact, type TaskArtifact } from "@/lib/artifact-catalog";
import { authorizeArtifactFile, isUnauthorizedPathError } from "@/lib/artifact-access";
import { orgPreviewDocument } from "@/lib/org-client";
import { captureTeamProjectOperation, teamReadDelivery, teamSaveDelivery, type ProjectDelivery, type TeamProjectOperation } from "@/lib/team-project-client";
import { projectAssetsUse } from "@/lib/agent-client";
import { flushProjectPersistence, type ProjectMeta } from "@/stores/projects-store";
import { detectPreviewKind } from "@/lib/file-kind";
import type { UnifiedAsset } from "@/lib/project-tasks";

const FilePreview = lazy(() => import("./FilePreview").then(m => ({ default: m.FilePreview })));
export type ProjectResource = { output: TaskArtifact; asset?: never } | { asset: UnifiedAsset; output?: never };

// Review copies must never enter the shared document cache or the public asset list.
async function reviewContent(bytes: Uint8Array, name: string) {
  const kind = detectPreviewKind(name);
  if (["markdown", "text", "code"].includes(kind)) {
    const max = 256 * 1024;
    const prefix = new TextDecoder().decode(bytes.subarray(0, max));
    return prefix + (bytes.length > max ? "\n\n… 预览已截断，请下载完整文件核对。" : "");
  }
  if (kind === "binary") return "";
  const type: Record<string, string> = {
    png: "image/png", webp: "image/webp", gif: "image/gif", jpg: "image/jpeg", jpeg: "image/jpeg",
    mp3: "audio/mpeg", mp4: "video/mp4", wav: "audio/wav", pdf: "application/pdf",
  };
  const extension = name.split(".").pop()?.toLowerCase() ?? "";
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("读取预览失败，请重新加载。"));
    reader.onload = () => resolve(String(reader.result));
    reader.readAsDataURL(new Blob([bytes.slice()], { type: type[extension] ?? "application/octet-stream" }));
  });
}

export function ProjectDeliveryPreview({ projectId, taskId, file, onBack, children }: {
  projectId: string; taskId: string; file: ProjectDelivery; onBack: () => void; children?: ReactNode;
}) {
  const [content, setContent] = useState<string>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [saving, setSaving] = useState(false);
  const busy = useRef(false);
  useEffect(() => {
    let active = true;
    const identity = captureTeamProjectOperation();
    setError(""); setContent(undefined);
    void (async () => {
      if (file.byteSize > 12 * 1024 * 1024) throw new Error("文件超过 12 MB，请下载后核对。");
      const data = await teamReadDelivery(projectId, taskId, file.id, identity);
      identity.assertCurrent();
      if (data.byteLength !== file.byteSize) throw new Error("文件大小与提交记录不符，请重新加载。");
      const value = await reviewContent(data, file.title);
      identity.assertCurrent();
      if (active) setContent(value);
    })().catch(failure => { if (active) setError(String(failure).replace(/^Error:\s*/, "")); });
    return () => { active = false; };
  }, [projectId, taskId, file.id, file.byteSize, file.title, attempt]);
  const download = async () => {
    if (busy.current) return;
    busy.current = true; setSaving(true);
    try { await teamSaveDelivery(projectId, taskId, file.id, file.title, captureTeamProjectOperation()); }
    catch (failure) { setError(String(failure).replace(/^Error:\s*/, "")); }
    finally { busy.current = false; setSaving(false); }
  };
  return <div className="project-resource-preview project-delivery-preview" role="region" aria-label={"成果预览 " + file.title}>
    <header><div><h2>{file.title}</h2>
      <small>V{file.version} · {file.documentId ? "项目成员可见" : "仅提交人和审核人可见"}</small>
    </div></header>
    <div className="project-resource-preview__body">
      {content !== undefined ? <Suspense fallback={<p role="status">正在准备文档预览…</p>}>
        <FilePreview filename={file.title} content={content} compactHeader onReload={() => setAttempt(n => n + 1)} />
      </Suspense> : !error && <p role="status">正在读取审核文件…</p>}
      {error && <div className="project-preview-error" role="alert"><p>{error}</p>
        <InlineButton className="pd-btn" onClick={() => setAttempt(n => n + 1)}><RotateCw size={14} />重新加载</InlineButton>
      </div>}
    </div>
    {content !== undefined && !error && children}
    <footer><InlineButton type="button" className="pd-btn" onClick={onBack}>返回任务详情</InlineButton>
      <InlineButton type="button" className="pd-btn" disabled={saving} onClick={() => void download()}>{saving ? "正在保存…" : "下载"}</InlineButton></footer>
  </div>;
}

export function ProjectResourcePreview({ project, resource, organization, onClose, onUse, onUseForTeam, onOpenSession, onTask, onDiscussion, onReview, onQuote, inputs, onInput, reviewActions, verifyForReview }: {
  verifyForReview?: boolean;
  reviewActions?: (file?: {absolute:string; revision:string})=>ReactNode;
  onTask?: () => void; onDiscussion?: () => void; onReview?: () => void; onQuote?: () => void;
  inputs?: ProjectChatAttachment[]; onInput?: (id: string) => void;
  project: ProjectMeta; resource: ProjectResource; onClose: () => void;
  organization?: TeamProjectOperation;
  onUseForTeam?: (resource: ProjectResource) => Promise<void>;
  onUse?: (resource: ProjectResource) => Promise<void>; onOpenSession?: (id: string, cwd?: string) => void;
}) {
  const name = resource.output ? resource.output.path.replace(/\\/g, "/").split("/").pop()! : resource.asset.name;
  const [content, setContent] = useState<string>();
  const [error, setError] = useState("");
  const [verified, setVerified] = useState<{absolute:string; revision:string}>();
  const [unauthorized, setUnauthorized] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const operation = useRef(false);
  useEffect(() => {
    let active = true; setContent(undefined); setError(""); setUnauthorized(false); setVerified(undefined);
    void (async () => {
      if (resource.output) {
        const output=resource.output;
        const path=output.canonicalPath ?? output.path;
        await authorizeDocumentArtifact(output.sessionId, output);
        if (!verifyForReview) return loadAttachmentPreview(path,output.cwd);
        const {absolute}=await invoke<{absolute:string}>("path_stat",{path,cwd:output.cwd ?? null});
        const readRevision=()=>invoke<string>("projects_review_revision",{path,cwd:output.cwd ?? null});
        const revision=await readRevision();
        if (!/^[0-9a-f]{64}$/.test(revision)) throw new Error("无法核对文件版本，请更新桌面端后重试。");
        const data=await loadAttachmentPreview(absolute);
        if (revision!==await readRevision()) throw new Error("文件在读取期间发生变化，请重新预览。");
        if (active) setVerified({absolute,revision});
        return data;
      }
      if (resource.asset.remote) {
        if (!organization) throw new Error("共享资料所属账号未确认，请重新打开预览");
        organization.assertCurrent();
        const result = await orgPreviewDocument(resource.asset.remote.id, false, ["markdown", "code", "text"].includes(detectPreviewKind(name)) ? "txt" : "binary", name, organization.expectedGeneration);
        organization.assertCurrent();
        return result.content;
      }
      if (!resource.asset.local?.path) throw new Error("文件副本不可用，请重新添加");
      await flushProjectPersistence();
      const { path, fileRevision } = resource.asset.local;
      if (fileRevision) await projectAssetsUse(project.id, [path], undefined, { [path]: fileRevision });
      else await projectAssetsUse(project.id, [path]);
      return loadAttachmentPreview(resource.asset.local.path);
    })().then(value => { if (active) setContent(value); }).catch(e => { if (active) { setError(String(e).replace(/^Error:\s*/, "")); setUnauthorized(!!resource.output && isUnauthorizedPathError(e)); } });
    return () => { active = false; };
  }, [project.id, resource, name, attempt, organization, verifyForReview]);
  const use = async (apply = onUse) => {
    if (!apply || operation.current) return; operation.current = true; setBusy(true); setError("");
    try { organization?.assertCurrent(); await apply(resource); } catch (e) { setError(String(e).replace(/^Error:\s*/, "")); }
    finally { operation.current = false; setBusy(false); }
  };
  const sourceSessionId = resource.output?.sessionId ?? resource.asset?.local?.sourceSessionId;
  const path = resource.output?.canonicalPath ?? resource.output?.path ?? resource.asset?.local?.path;
  const remote = resource.asset?.remote;
  const openOriginal = async (reveal: boolean) => {
    if (operation.current) return;
    operation.current = true; setBusy(true); setError("");
    try {
      if (remote && organization) {
        organization.assertCurrent();
        await orgDownloadDocument(remote.id, false, name, organization.expectedGeneration);
        organization.assertCurrent();
      } else if (path) {
        if (resource.output) await authorizeDocumentArtifact(resource.output.sessionId, resource.output);
        else await projectAssetsUse(project.id, [path], "share");
        await openLocalPath(path, { cwd: resource.output?.cwd, revealFile: reveal, revealOnly: reveal, onToast: setError });
      }
    } catch (e) { setError(String(e).replace(/^Error:\s*/, "")); }
    finally { operation.current = false; setBusy(false); }
  };
  return <div className="project-resource-preview" role="dialog" aria-label={`预览：${name}`} tabIndex={-1}>
    <header><div><h2>{name}</h2>
      <small>{resource.output ? `任务成果 · 仅本机 · ${resource.output.sessionTitle}` : remote ? `项目成员可见${remote.version > 0 ? ` · v${remote.version}` : ""}` : "本机项目资料"}</small>
    </div></header>
    <div className="project-resource-preview__body">{content !== undefined ? <Suspense fallback={<p role="status">正在准备文档预览…</p>}><FilePreview filename={name} content={content} path={resource.output?.canonicalPath ?? resource.output?.path ?? (resource.asset?.remote ? undefined : resource.asset?.local?.path)} onReload={() => setAttempt(n => n + 1)} /></Suspense> : !error && <p role="status">正在读取文件…</p>}{error && <div className="project-preview-error" role="alert"><p>{error}</p><InlineButton className="pd-btn" onClick={() => setAttempt(n => n + 1)}><RotateCw size={14} />重新加载</InlineButton>{unauthorized && resource.output && <InlineButton className="pd-btn" onClick={() => { void authorizeArtifactFile(resource.output.canonicalPath ?? resource.output.path, resource.output.cwd).then(result => { if (result === "authorized") setAttempt(n => n + 1); else if (result === "mismatch") setError("所选文件与成果不一致，请重试"); }).catch(e => setError(String(e))); }}>选择并授权原文件</InlineButton>}</div>}</div>
    {!!inputs?.length && <details className="project-preview-inputs"><summary>来源资料 · {inputs.length}</summary>
      {inputs.map(input => <InlineButton className="project-context-file" key={input.id} onClick={() => onInput?.(input.id)}>{input.title}{input.version ? ` · v${input.version}` : ""}</InlineButton>)}</details>}
    {!error && content !== undefined && reviewActions?.(verified)}
    <footer>
      {onTask ? <InlineButton className="pd-btn" onClick={onTask}>查看来源任务<ArrowUpRight size={14} /></InlineButton>
        : sourceSessionId && onOpenSession && <InlineButton className="pd-btn" onClick={() => { onClose(); onOpenSession(sourceSessionId, resource.output?.cwd); }}>查看来源任务<ArrowUpRight size={14} /></InlineButton>}
      {onDiscussion && <InlineButton className="pd-btn" onClick={onDiscussion}>原讨论</InlineButton>}
      {onQuote && <InlineButton className="pd-btn" onClick={onQuote}>引用到讨论</InlineButton>}
      {onReview && <InlineButton className="pd-btn" onClick={onReview}>请专家评审</InlineButton>}
      {(path || remote) && <InlineButton className="pd-btn" disabled={busy} onClick={() => void openOriginal(false)}>{remote ? "下载" : "系统打开"}</InlineButton>}
      {path && !remote && <InlineButton className="pd-btn" disabled={busy} onClick={() => void openOriginal(true)}>定位文件</InlineButton>}
      {onUseForTeam && <InlineButton type="button" className="pd-btn" disabled={busy} onClick={() => void use(onUseForTeam)}>用于团队任务</InlineButton>}
      {onUse && <InlineButton className="pd-btn pd-btn--primary" disabled={busy} onClick={() => void use()}><Paperclip size={14} />{busy ? "准备文件中…" : "用于新任务"}</InlineButton>}
    </footer>
  </div>;
}
