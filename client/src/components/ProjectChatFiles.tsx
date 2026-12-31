import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Download, Image as ImageIcon, X } from "lucide-react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { nativeDropTarget } from "@/lib/drop-utils";
import { useModalFocus } from "@/lib/use-modal-focus";
import { FileTypeIcon } from "@/lib/file-type-icon";
import { attachmentSizeLabel } from "@/lib/attachment-preview";
import { readChatImage, removeChatFiles, saveChatFile, updateChatFileDraft, type ChatFileDraft, type ChatFile } from "@/lib/project-chat-files";
import type { EchoInput, ProjectChatMessage } from "@/lib/project-conversation";
import type { ProjectEchoCapabilities } from "@/lib/team-project-client";
import { planReading } from "../../scripts/vendor/echo-document-core/plan";
import { pageList } from "../../scripts/vendor/echo-document-core/scope";
import { AttachmentAnalysis, DocumentReadingMode } from "./DocumentReadingMode";
import { InlineButton, IconButton } from "./Button";

export function useProjectFileDrop(enabled: boolean, add: (sources: string[]) => void) {
  const root = useRef<HTMLElement>(null);
  const onFiles = useRef(add);
  onFiles.current = add;
  const [over, setOver] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    let off: (() => void) | undefined;
    async function listen() {
      const unlisten = await getCurrentWebview().onDragDropEvent(({payload}) => {
        if (disposed) return;
        if (payload.type === "leave") { setOver(false); return; }
        const target = nativeDropTarget(payload.position);
        const inside = root.current?.contains(target) === true;
        setOver(inside && payload.type !== "drop");
        if (inside && payload.type === "drop") onFiles.current(payload.paths);
      });
      if (disposed) unlisten();
      else off = unlisten;
    }
    void listen().catch(() => { /* Browser fixtures use DOM file drops. */ });
    return () => { disposed = true; off?.(); };
  }, [enabled]);
  return { root, over };
}

export function ChatImageDialog({ name, src, onClose }: {name: string; src: string; onClose: () => void}) {
  const ref = useModalFocus<HTMLDivElement>(true, onClose);
  return createPortal(<div className="modal-overlay" onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div ref={ref} className="project-chat-image-dialog" role="dialog" aria-label={name} aria-modal="true" tabIndex={-1}>
      <header><h3>{name}</h3><IconButton label="关闭图片预览" onClick={onClose}><X size={18} /></IconButton></header>
      <img src={src} alt={name} />
    </div>
  </div>, document.body);
}

type Preview = (file: ChatFile, src: string) => void;

export function useChatEchoInputs(scope: string, draft: ChatFileDraft, addressed: boolean,
  caps?: ProjectEchoCapabilities, reply?: ProjectChatMessage, currentUserId?: string, question = "") {
  const gatewayRevision = caps?.projectEchoAnalysis === true ? caps.projectEchoRevision : undefined;
  const enabled = addressed && gatewayRevision !== undefined;
  const v2 = caps?.documentPlanVersion === 1 && caps.projectEchoMainOnly === true && caps.documentSettings?.projectEchoMainOnly === true;
  const settings = v2 ? caps?.documentSettings : undefined;
  const connection = settings?.documentCapabilities;
  const direct = connection?.status === "verified" && connection.mainImages > 0;
  const services = settings?.inputServices;
  const mode = draft.documentMode ?? "auto";
  const binding = v2 ? JSON.stringify([settings?.revision, connection?.revision, services?.chat, connection?.model, connection?.status, connection?.mainImages]) : undefined;
  const hasSelection = !!draft.reply || draft.files.some(file => file.echoSelected);
  const documentBinding = hasSelection ? draft.documentBinding : binding;
  const documents = enabled && v2 && caps?.projectEchoDocuments === true && !!services?.analysis && !!services.documents && !!connection;
  const images = documents && direct;
  const allowed = (file: ChatFile) => file.mime.startsWith("image/") ? images : documents;
  const source = reply?.author.kind === "human" && reply.author.id === currentUserId && !reply.retracted && reply.revision !== undefined
    ? { messageId: reply.id, revision: reply.revision, files: reply.files ?? [] } : undefined;
  const selectedReply = source && draft.reply?.messageId === source.messageId && draft.reply.revision === source.revision
    ? draft.reply.fileIds : [];
  const selectedRevision = draft.reply || draft.files.some(file => file.echoSelected) ? draft.gatewayRevision : gatewayRevision;

  // Keep the displayed choices, including opt-outs, through drawer remounts and capability changes.
  useLayoutEffect(() => {
    if (draft.files.some(file => file.echoSelected === undefined && allowed(file))) {
      updateChatFileDraft(scope, { documentBinding, gatewayRevision: selectedRevision, files: draft.files.map(file => file.echoSelected === undefined && allowed(file)
        ? { ...file, echoSelected: true } : file) });
    }
  }, [scope, draft.files, images, documents, selectedRevision, documentBinding]);

  const inputs: EchoInput[] = [];
  const uploads = draft.files.map((file, index) => {
    const checked = addressed && (file.echoSelected ?? allowed(file));
    if (checked) inputs.push({ source: "upload", index });
    return { file, checked, quoted: false, change: (value: boolean) => updateChatFileDraft(scope, {
      documentBinding, gatewayRevision: selectedRevision,
      files: draft.files.map(item => item.id === file.id ? { ...item, echoSelected: value } : item),
    }) };
  });
  const quotedFiles = source && addressed && (enabled || selectedReply.length) ? source.files.map(file => {
    const { messageId, revision } = source;
    const checked = selectedReply.includes(file.id);
    if (checked) inputs.push({ source: "reply", messageId, revision, fileId: file.id });
    return { file, checked, quoted: true, change: (value: boolean) => {
      const fileIds = value ? [...selectedReply, file.id] : selectedReply.filter(id => id !== file.id);
      updateChatFileDraft(scope, { documentBinding, gatewayRevision: selectedRevision, reply: fileIds.length ? { messageId, revision, fileIds } : undefined });
    } };
  }) : [];
  const rows = [...uploads, ...quotedFiles];
  const unavailable = rows.filter(row => row.checked && !allowed(row.file));
  const staleReply = addressed && draft.reply && draft.reply.fileIds.length !== quotedFiles.filter(row => row.checked).length;
  const error = staleReply ? "引用的附件已变化，请重新选择或取消引用。"
    : unavailable.length ? `目前无法分析 ${unavailable.map(row => row.file.name).join("、")}，请取消勾选或稍后重试。`
    : inputs.length && selectedRevision !== gatewayRevision ? "组织模型配置已变化，请刷新分析能力并重新确认附件。"
    : inputs.length && documentBinding !== binding ? "阅读授权已变化，请取消勾选后重新选择附件。"
    : inputs.length > 10 ? "一次最多交给 Echo 分析 10 个附件，请取消部分勾选。" : undefined;
  const hasDocuments = rows.some(row => row.checked && !row.file.mime.startsWith("image/"));
  const onlyTextFiles = inputs.length > 0 && rows.every(row => !row.checked || row.file.mime.startsWith("text/"));
  const plan = planReading({question,mode,full:draft.full,multiFile:inputs.length>1});
  return { v2, connection, plan, direct, mode, onlyTextFiles, enabled, gatewayRevision, allowed, rows, inputs, error,
    hasDocuments, full: hasDocuments && draft.full === true,
    restricted: enabled && !!reply?.files?.length && !source && !reply.retracted };
}

export function ChatFileLabel({ name, size, version }: { name: string; size?: number; version?: number }) {
  const ext = name.includes(".") ? name.split(".").pop()!.toUpperCase() : "";
  return <>
    <span className="project-chat-glyph" data-ext={ext}><FileTypeIcon name={name} kind="file" size={21} /></span>
    <span className="project-chat-filename" title={name}>
      <strong>{name}</strong>
      <small>{size == null ? "项目资料" + (version != null ? " · 版本 " + version : "")
        : [ext, attachmentSizeLabel(size)].filter(Boolean).join(" · ")}</small>
    </span>
  </>;
}

function analysisSummary(selection: ReturnType<typeof useChatEchoInputs>) {
  if (!selection.inputs.length) return "选择附件";
  if (selection.onlyTextFiles) return "仅文字";
  if (!selection.connection) return "待确认";
  if (selection.plan.visual === "none") return "仅文字";
  if (!selection.direct) return selection.connection.status === "temporary" ? "识图暂不可用"
    : selection.connection.status === "unknown" ? "识图未验证" : "仅文字";
  return selection.mode === "layout" ? "核对版式" : "自动";
}

export function ChatFileDrafts({ selection, scope, pending, preview }: {
  selection: ReturnType<typeof useChatEchoInputs>; scope: string; pending: boolean; preview: Preview;
}) {
  const { enabled, allowed, rows, inputs, full, restricted, hasDocuments } = selection;
  const uploads = rows.filter(row => !row.quoted);
  const canChoose = rows.some(row => row.checked || allowed(row.file));

  return <>
    {!!uploads.length && <div className="project-chat-drafts" aria-label="待发群附件">
      {uploads.map(({ file }) => {
        const src = "base64" in file && file.mime.startsWith("image/") ? "data:" + file.mime + ";base64," + file.base64 : "";
        return <div key={file.id} className="project-chat-draft" data-image={!!src || undefined}>
          {src ? <InlineButton type="button" className="project-chat-thumbnail" title={file.name}
            aria-label={"预览" + file.name} onClick={() => preview(file, src)}>
            <img src={src} alt="" />
          </InlineButton> : <ChatFileLabel name={file.name} size={file.size} />}
          <IconButton label={"移除" + file.name} disabled={pending} onClick={() => removeChatFiles(scope, [file.id])}>
            <X size={14} />
          </IconButton>
        </div>;
      })}
    </div>}
    {restricted && <small className="project-conversation__status">仅能选择自己发送的附件交给 Echo。</small>}
    {canChoose && <AttachmentAnalysis count={inputs.length} summary={analysisSummary(selection)}>
      <span role="status">勾选的附件交给组织模型分析，取消勾选仍会发送到群里。
        {rows.some(row => row.checked && row.file.mime === "image/gif") && "GIF 仅读取首帧。"}
        {full && "仅分析可读部分，未读内容会单独说明。"}</span>
      {rows.map(({ file, checked, quoted, change }) => <label key={file.id} className="project-chat-choice">
        {(checked || allowed(file)) && <input type="checkbox" disabled={pending} checked={checked}
          aria-label={`本次交给 Echo · ${quoted ? "引用 " : ""}${file.name}`}
          onChange={event => change(event.target.checked)} />}
        <span title={file.name}>{quoted && "引用 · "}{file.name}</span>
        {!checked && <span>{allowed(file) ? "仅群内分享" : file.mime.startsWith("image/") ? "未启用识图" : "未启用文档分析"}</span>}
      </label>)}
      {selection.v2 && !!inputs.length && <>
        {!selection.onlyTextFiles && <DocumentReadingMode mode={selection.mode} disabled={pending}
          onChange={documentMode => updateChatFileDraft(scope, {documentMode})} />}
        <span className="project-document-recipient">{selection.connection
          ? [selection.plan.pages ? "第 " + pageList(selection.plan.pages) + " 页" : full ? "逐项" : "按问题选取",
            selection.connection.model, selection.connection.host, selection.onlyTextFiles || selection.plan.visual === "none" ? "仅读文字"
              : selection.direct ? "已验证识图，按需发送图片" : "主模型仅接收文字"].join(" · ")
          : "接收服务待确认，请刷新分析能力。"} 已外发的材料无法通过撤回收回。</span>
      </>}
      {hasDocuments && <label><input type="checkbox" checked={full} disabled={pending}
        onChange={event => updateChatFileDraft(scope, { full: event.target.checked })} />逐项分析</label>}
    </AttachmentAnalysis>}
    {enabled && rows.length > 0 && !canChoose &&
      <small className="project-conversation__status">仅群内分享。{!selection.v2 ? "请升级组织服务或刷新分析能力后再分析附件。"
        : selection.connection?.status === "unknown" ? "尚未确认当前模型能否看图。"
        : selection.connection?.status === "temporary" ? "识图暂不可用，请稍后重试。" : "当前模型无法分析这些附件。"}</small>}
  </>;
}

export function ChatMessageFile({ projectId, file, preview }: {projectId: string; file: ChatFile; preview: Preview}) {
  const image = /^image\/(png|jpeg|gif|webp)$/.test(file.mime);
  const wrapper = useRef<HTMLDivElement>(null);
  const [src, setSrc] = useState("");
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!image || !wrapper.current) return;
    let url = "";
    let disposed = false;
    function load() {
      void readChatImage(projectId, file).then(value => {
        if (disposed) URL.revokeObjectURL(value);
        else { url = value; setSrc(value); }
      }).catch(reason => { if (!disposed) setError(String(reason)); });
    }
    const observer = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) { observer?.disconnect(); load(); }
    });
    if (observer) observer.observe(wrapper.current);
    else load();
    return () => { disposed = true; observer?.disconnect(); if (url) URL.revokeObjectURL(url); };
    // Each poll returns new metadata objects for the same immutable file ID.
  }, [projectId, file.id, image, retry]);
  return <div ref={wrapper} className="project-chat-attachment" data-image={image && !error || undefined}>
    {image && !error ? <InlineButton type="button" className="project-chat-thumbnail" aria-label={"查看大图 " + file.name} disabled={!src}
      onClick={() => preview(file, src)}>{src
        ? <img alt={file.name} src={src} onError={() => setError("图片加载失败")} />
        : <span><ImageIcon size={16} /> 正在加载图片</span>}</InlineButton>
      : <InlineButton type="button" className="project-conversation__file" onClick={() => {
        setError("");
        if (image) { setSrc(""); setRetry(value => value + 1); }
        else void saveChatFile(projectId, file).catch(reason => setError(String(reason)));
      }}><ChatFileLabel name={file.name} size={file.size} />
        {image ? "重试" : <Download size={17} aria-label="下载" />}</InlineButton>}
    {error && <small role="alert">{error}</small>}
  </div>;
}
