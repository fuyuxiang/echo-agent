import { invoke } from "@tauri-apps/api/core";
import { create } from "zustand";
import { useOrgSessionStore } from "@/stores/org-session-store";
import { filesystemAttachmentStats } from "./agent-client";
import { captureTeamProjectOperation } from "./team-project-client";

const formats: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
  txt: "text/plain", md: "text/markdown", csv: "text/csv", pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};
export const chatFileAccept = Object.keys(formats).map(ext => "." + ext).join(",");
const byteLimit = 5 * 1024 * 1024;
export interface ChatFile { id: string; name: string; mime: string; size: number }
export interface LocalChatFile extends ChatFile { base64: string }

// Only opaque IDs enter the persisted send receipt. File bytes belong to this
// authenticated desktop session, even when the user closes the group drawer.
const drafts = create<Record<string, LocalChatFile[]>>(() => ({}));
const empty: LocalChatFile[] = [];
useOrgSessionStore.subscribe((current, previous) => {
  if (current.boundaryRevision !== previous.boundaryRevision) drafts.setState({}, true);
});
export const useChatFiles = (scope: string) => drafts(state => state[scope] ?? empty);
export function removeChatFiles(scope: string, ids: string[]) {
  drafts.setState(state => ({ [scope]: (state[scope] ?? []).filter(item => !ids.includes(item.id)) }));
}

export function chatFilesForSend(scope: string, ids: string[]) {
  return ids.map(id => {
    const file = drafts.getState()[scope]?.find(item => item.id === id);
    if (!file) throw new Error("群附件已变化，请重新选择");
    return { name: file.name, mime: file.mime, base64: file.base64 };
  });
}

function readBase64(blob: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1]);
    reader.onerror = () => reject(new Error("无法读取群附件"));
    reader.readAsDataURL(blob);
  });
}

export async function stageChatFiles(scope: string, inputs: File[] | string[], documents: number) {
  const boundary = useOrgSessionStore.getState().boundaryRevision;
  const validate = (sizes: number[]) => {
    const current = drafts.getState()[scope] ?? [];
    if (documents + current.length + sizes.length > 10) throw new Error("一条消息最多添加 10 个附件");
    if (sizes.some(size => size <= 0)) throw new Error("无法发送空文件");
    if (sizes.concat(current.map(f => f.size)).reduce((a, b) => a + b, 0) > byteLimit)
      throw new Error("本次群附件合计不能超过 5 MB");
  };
  if (!inputs.length) return;
  if (inputs.length > 10) throw new Error("一条消息最多添加 10 个附件");
  const paths = inputs.filter((item): item is string => typeof item === "string");
  const stats = paths.length ? await filesystemAttachmentStats(paths) : undefined;
  if (stats?.rejected.length) throw new Error(stats.rejected[0].reason);
  const sources = stats ? stats.files.map(file => ({ name: file.path.split(/[\\/]/).pop()!, size: file.sizeBytes, source: file.path }))
    : (inputs as File[]).map(file => ({ name: file.name, size: file.size, source: file }));
  validate(sources.map(file => file.size));
  const files = await Promise.all(sources.map(async ({name, source, size}) => {
    const ext = name.split(".").pop()?.toLowerCase() ?? "";
    const mime = Object.prototype.hasOwnProperty.call(formats, ext) && formats[ext];
    if (!mime || !name.includes(".") || /[\\/]/.test(name)) throw new Error("不支持该附件类型：" + name);
    const base64 = typeof source !== "string" ? await readBase64(source)
      : await invoke<string>("project_chat_file_data", { path: source });
    if (atob(base64).length !== size) throw new Error("文件已变化，请重新添加");
    return { id: crypto.randomUUID(), name, mime, size, base64 };
  }));
  if (boundary !== useOrgSessionStore.getState().boundaryRevision) return;
  validate(files.map(file => file.size));
  drafts.setState(state => ({ [scope]: [...(state[scope] ?? []), ...files] }));
}

export async function readChatImage(projectId: string, file: ChatFile) {
  const identity = captureTeamProjectOperation();
  identity.assertCurrent();
  const data = await invoke<ArrayBuffer>("org_project_read_chat_image",
    { projectId, fileId: file.id, expectedGeneration: identity.expectedGeneration });
  identity.assertCurrent();
  return URL.createObjectURL(new Blob([data], { type: file.mime }));
}

export async function saveChatFile(projectId: string, file: ChatFile) {
  const identity = captureTeamProjectOperation();
  identity.assertCurrent();
  await invoke("org_project_save_chat_file", { projectId, fileId: file.id, suggestedName: file.name, expectedGeneration: identity.expectedGeneration });
  identity.assertCurrent();
}
