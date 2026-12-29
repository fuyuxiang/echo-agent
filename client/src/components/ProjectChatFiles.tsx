import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Download, Image as ImageIcon, X } from "lucide-react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { nativeDropTarget } from "@/lib/drop-utils";
import { useModalFocus } from "@/lib/use-modal-focus";
import { FileTypeIcon } from "@/lib/file-type-icon";
import { attachmentSizeLabel } from "@/lib/attachment-preview";
import { readChatImage, removeChatFiles, saveChatFile, type ChatFile, type LocalChatFile } from "@/lib/project-chat-files";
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
export function ChatFileDrafts({ files, scope, pending, preview }: {
  files: LocalChatFile[]; scope: string; pending: boolean; preview: Preview;
}) {
  return <div className="project-chat-drafts" aria-label="待发群附件">
    {files.map(file => {
      const src = file.mime.startsWith("image/") ? "data:" + file.mime + ";base64," + file.base64 : "";
      return <div key={file.id} className="project-chat-draft">
        <div>{src ? <InlineButton type="button" className="project-chat-thumbnail" aria-label={"预览" + file.name} onClick={() => preview(file, src)}>
          <img src={src} alt="" />
        </InlineButton> : <FileTypeIcon name={file.name} kind="file" size={34} />}
          <IconButton label={"移除" + file.name} disabled={pending} onClick={() => removeChatFiles(scope, [file.id])}><X size={12} /></IconButton>
        </div>
        <span><strong>{file.name}</strong><small>仅自己可见，发送后共享</small></span>
      </div>;
    })}
  </div>;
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
  return <div ref={wrapper} className="project-chat-attachment">
    {image && !error ? <InlineButton type="button" className="project-chat-thumbnail" aria-label={"查看大图 " + file.name} disabled={!src}
      onClick={() => preview(file, src)}>{src
        ? <img alt={file.name} src={src} onError={() => setError("图片加载失败")} />
        : <span><ImageIcon size={16} /> 正在加载图片</span>}</InlineButton>
      : <InlineButton type="button" className="project-conversation__file" onClick={() => {
        setError("");
        if (image) { setSrc(""); setRetry(value => value + 1); }
        else void saveChatFile(projectId, file).catch(reason => setError(String(reason)));
      }}><FileTypeIcon name={file.name} kind="file" size={18} />
        <span>{file.name}<small>{attachmentSizeLabel(file.size)}</small></span>
        {image ? "重试" : <Download size={15} aria-label="下载" />}</InlineButton>}
    {error && <small role="alert">{error}</small>}
  </div>;
}
