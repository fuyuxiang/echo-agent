import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useRef, useState } from "react";
import { captureTeamProjectOperation, ProjectRequestFailure, teamProjectRequest, type ProjectReadState } from "./team-project-client";
import { updateSharedProjectReadState } from "./project-sharing";
import { useOrgSessionStore } from "@/stores/org-session-store";
import { chatFilesForSend, type ChatFile } from "./project-chat-files";
import { flushProjectPersistence } from "@/stores/projects-store";

export interface ProjectChatAuthor {
  id: string;
  name: string;
  kind: "human" | "expert" | "echo" | "system";
  avatarUrl?: string;
}

export interface ProjectChatReference {
  kind: "message" | "document" | "task" | "decision";
  id: string;
  title: string;
}

export interface ProjectChatAttachment {
  id: string;
  title: string;
  version?: number;
}

export interface ProjectDocumentReceipt {
  messageId: string;
  fileId: string;
  revision: number;
  title: string;
  model: string;
  requestedPages?: number[];
  textPages: number[];
  textLocations?: string[];
  textSent: boolean;
  images: Array<{
    form: "pageImage" | "embeddedImage";
    page: number;
    prepared: boolean;
    sent: boolean;
    checked: boolean;
  }>;
  gaps: string[];
}

export interface ProjectChatMessage {
  id: string;
  sequence: number;
  author: ProjectChatAuthor;
  text: string;
  createdAt: number;
  replyTo?: string | null;
  mentionIds?: string[];
  references?: ProjectChatReference[];
  attachments?: ProjectChatAttachment[];
  files?: ChatFile[];
  attachmentAnalysis?: true;
  documentReceipts?: ProjectDocumentReceipt[];
  echoCancelled?: boolean;
  missingDocuments?: boolean;
  revision?: number;
  retracted?: boolean;
  editedAt?: number;
  collaboration?: {
    groupId: string;
    state?: "queued" | "running" | "done" | "failed" | "uncertain" | "cancelled";
  };
}

export type ProjectExpertMode = "mention" | "proactive" | "paused";
export interface ProjectChatExpert {
  id: string;
  name: string;
  role?: string;
  mode: ProjectExpertMode;
  version?: number;
  revision?: number;
}

export type EchoInput =
  | { source: "upload"; index: number }
  | { source: "reply"; messageId: string; revision: number; fileId: string };

export interface LegacyDocumentRequest {
    version: 1;
    gatewayRevision: number;
    intent: "auto" | "answer";
    inputs: EchoInput[];
    coverage: "question" | "full";
    publicSearch: "off" | "policy";
    search?: { keywords: string; revision: string };
}

export type DocumentMode = "auto" | "text" | "layout";
export interface DocumentTransfer {
  index: number;
  recipient: "main";
  forms: ("text" | "embeddedImage" | "pageImage" | "scopedPdf")[];
  pages?: number[];
}
export interface DocumentRequest extends Omit<LegacyDocumentRequest,"version"> {
  version: 2;
  policyRevision: number;
  capabilityRevision: string;
  documentMode: DocumentMode;
  allowedTransfers: DocumentTransfer[];
}

export interface ProjectChatDraft {
  publicKeywords?: string;
  localVision?: {modelId:string; revision:string; assetIds:string[]};
  localDocuments?: {modelId:string; revision:string; assetIds:string[]; mode:DocumentMode; full:boolean};
  reviewInput?: { revision:number; gatewayRevision:number };
  echoRequest?: LegacyDocumentRequest | DocumentRequest;
  collaborate?: boolean;
  text: string;
  mentionIds: string[];
  replyTo?: string;
  attachmentIds?: string[];
  pendingFileIds?: string[];
  references?: ProjectChatReference[];
}

export interface ProjectChatComposition {
  mentions: { id: string; start: number; end: number }[];
  replyTo?: string;
  taskIds?: string[];
  text: string;
}

export function readProjectChatComposition(raw: string | undefined, draft: string): ProjectChatComposition | undefined {
  if (!raw) return undefined;
  try {
    const value = JSON.parse(raw) as Partial<ProjectChatComposition> | null;
    if (!value || value.text !== draft || !Array.isArray(value.mentions)) return undefined;
    const mentions = value.mentions.filter(item => typeof item?.id === "string"
      && Number.isSafeInteger(item.start) && Number.isSafeInteger(item.end)
      && item.start >= 0 && item.start < item.end && item.end <= draft.length && draft[item.start] === "@");
    const taskIds = Array.isArray(value.taskIds)
      ? [...new Set(value.taskIds.filter(id => typeof id === "string" && id.length > 0))] : [];
    return { text: draft, mentions, ...(taskIds.length && { taskIds }), replyTo: typeof value.replyTo === "string" ? value.replyTo : undefined };
  } catch {
    return undefined;
  }
}

type OutgoingMessage = ProjectChatDraft & { clientRequestId: string };

// Include future grants and nested request fields by default. The receipt
// can supply an idempotency key, never the content of the next request.
function canonicalJson(value: unknown) {
  return JSON.stringify(value, (_key, entry) => entry && typeof entry === "object" && !Array.isArray(entry)
    ? Object.fromEntries(Object.keys(entry).sort().map(key => [key, entry[key]])) : entry);
}

export function prepareProjectChatRequest(draft: ProjectChatDraft, receipt: string | undefined, modelId?: string, planning = false) {
  const fingerprint = canonicalJson({draft, modelId, planning});
  let previousId: string | undefined;
  let uncertain = false;
  let retry = false;
  try {
    const previous = JSON.parse(receipt ?? "{}");
    if (typeof previous?.id === "string" && /^[\w-]{1,160}$/.test(previous.id)) {
      previousId = previous.id;
      uncertain = previous.uncertain === true;
      retry = previous.fingerprint === fingerprint ||
        // Receipts saved before request metadata was included.
        (!!previous.draft && previous.fingerprint === JSON.stringify(previous.draft) &&
          canonicalJson(previous.draft) === canonicalJson(draft));
    }
  } catch { /* A damaged receipt cannot grant permission to reuse a request. */ }
  const id = retry && previousId ? previousId : crypto.randomUUID();
  return { previousId, retry, uncertain, fingerprint, message: { ...draft, clientRequestId:id },
    receipt:JSON.stringify({id, fingerprint}), pendingReceipt:JSON.stringify({id, fingerprint, uncertain:true}) };
}

export function isProjectChatDeliveryUncertain(error: unknown) {
  // A transport error can contain arbitrary server text, including an
  // authentication message from a proxy. Only a native rejection is conclusive.
  return !(error instanceof ProjectRequestFailure) || error.kind === "unknown" || error.kind === "connection";
}

export function projectChatReceipt(projectId: string, clientRequestId: string) {
  return invoke<ProjectChatMessage | null>("project_conversation_receipt", { projectId, clientRequestId });
}

type SharedMessage = ProjectChatMessage & { withdrawn?: boolean; mentions?: string[] };
export function sharedChatMessage({ withdrawn, mentions, ...message }: SharedMessage): ProjectChatMessage {
  return { ...message, mentionIds: message.mentionIds ?? mentions, retracted: message.retracted || withdrawn };
}

export function sendLocalProjectConversation(projectId: string, message: OutgoingMessage, modelId?: string, allowReplies = false) {
  return invoke<ProjectChatMessage>("project_conversation_send", { projectId, message, modelId, allowReplies });
}

export interface ProjectConversationPage extends Partial<ProjectReadState> {
  publicSearch?: {host: string; revision: string};
  expertAnalysisReview?: boolean;
  modelConfigRevision?: string;
  messages: ProjectChatMessage[];
  experts: ProjectChatExpert[];
  pendingReplies?: number;
  hasOlder?: boolean;
  replyFailures?: { messageId: string; error?: string; uncertain?: boolean; count?: number }[];
  historyRevision?: number | string;
  localDocumentIds?: string[];
}

interface ConversationState extends ProjectConversationPage {
  scope: string;
  loading: boolean;
  loadingOlder?: boolean;
  error?: string;
}

export const echoProjectMember: ProjectChatAuthor = { id: "echo", name: "Echo", kind: "echo" };

export async function readLocalProjectConversation(projectId: string, before?: number, resumeReplies = true): Promise<ProjectConversationPage> {
  await flushProjectPersistence();
  const page = await invoke<ProjectConversationPage & { missingDocumentMessages?: string[] }>(
    "project_conversation_snapshot", { projectId, before, resumeReplies });
  if (!page?.missingDocumentMessages?.length) return page;
  const missing = new Set(page.missingDocumentMessages);
  return { ...page, messages: page.messages.map(item => missing.has(item.id) ? { ...item, missingDocuments: true } : item) };
}

export async function findProjectConversationDocuments(projectId: string, sharedId: string | undefined, query: string): Promise<{ ids: string[]; incomplete?: boolean }> {
  if (!sharedId) {
    await flushProjectPersistence();
    return invoke("project_conversation_find_documents", { projectId, query });
  }
  const identity = captureTeamProjectOperation();
  const matches = await teamProjectRequest<{ ids: string[] }>("searchConversationDocuments", sharedId, { query }, undefined, identity);
  identity.assertCurrent();
  return matches;
}

function emptyConversation(scope: string, loading: boolean): ConversationState {
  return { scope, loading, messages: [], experts: [] };
}

function mergeMessages(older: ProjectChatMessage[], newer: ProjectChatMessage[]): ProjectChatMessage[] {
  return [...new Map([...older, ...newer].map(message => [message.id, message])).values()]
    .sort((left, right) => left.sequence - right.sequence);
}

interface Options {
  projectId: string;
  sharedId?: string;
  scope: string;
  enabled: boolean;
  poll?: boolean;
  modelId?: string;
}

export function useProjectConversation({ projectId, sharedId, scope, enabled, poll = enabled, modelId }: Options) {
  const [stored, setStored] = useState(() => emptyConversation(scope, enabled));
  const current = useRef({ scope, enabled });
  if (current.current.scope !== scope || current.current.enabled !== enabled) current.current = { scope, enabled };
  const generation = current.current;
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const pending = useRef<{ scope: string; generation: typeof generation; request: Promise<boolean>; readAgain: boolean }>();
  const marking = useRef<{ scope: string; confirmed: number; pending?: number }>();
  const state = enabled && stored.scope === scope ? stored : emptyConversation(scope, enabled);
  const active = useCallback(() => mounted.current && current.current === generation && generation.enabled, [generation]);

  const read = useCallback(async (before?: number) => {
    if (!sharedId) return readLocalProjectConversation(projectId, before);
    const identity = captureTeamProjectOperation();
    const data = await teamProjectRequest<Omit<ProjectConversationPage, "messages"> & { messages: SharedMessage[] }>("conversation", sharedId, { before }, undefined, identity);
    identity.assertCurrent();
    return { ...data, messages: data.messages.map(sharedChatMessage) };
  }, [projectId, sharedId]);

  const refresh = useCallback((afterChange = false) => {
    if (!active()) return Promise.resolve(false);
    if (pending.current?.scope === scope && pending.current.generation === generation) {
      if (afterChange) pending.current.readAgain = true;
      return pending.current.request;
    }
    const entry = { scope, generation, request: Promise.resolve(false), readAgain: false };
    const applyPage = (page: ProjectConversationPage) => {
      if (!active()) return;
      if (!page || !Array.isArray(page.messages) || !Array.isArray(page.experts)) throw new Error("项目对话数据不可用，请刷新后重试");
      setStored(previous => {
        const newestPrevious = previous.messages[previous.messages.length - 1];
        const oldestFresh = page.messages[0];
        const retained = oldestFresh && newestPrevious && previous.scope === scope && previous.historyRevision === page.historyRevision
          && newestPrevious.sequence >= oldestFresh.sequence && previous.messages[0].sequence < oldestFresh.sequence
          ? previous.messages.filter(message => message.sequence < page.messages[0].sequence) : [];
        const lastReadSequence = previous.scope === scope && (previous.lastReadSequence ?? 0) > (page.lastReadSequence ?? 0)
          ? previous.lastReadSequence : page.lastReadSequence;
        return { ...page, lastReadSequence, messages: mergeMessages(retained, page.messages), hasOlder: retained.length ? previous.hasOlder : page.hasOlder, scope, loading: false };
      });
    };
    entry.request = (async () => {
      let successful = false;
      do {
        entry.readAgain = false;
        try { applyPage(await read()); successful = true; }
        catch (error) {
          successful = false;
          if (active()) setStored({ ...emptyConversation(scope, false), error: String(error).replace(/^Error:\s*/, "") });
        }
      } while (entry.readAgain && active());
      return successful && active();
    })().finally(() => { if (pending.current === entry) pending.current = undefined; });
    pending.current = entry;
    return entry.request;
  }, [active, generation, read, scope]);

  const markRead = useCallback((throughSequence: number) => {
    if (!sharedId || !active() || state.lastReadSequence === undefined) return;
    if (marking.current?.scope !== scope) marking.current = { scope, confirmed: 0 };
    const receipt = marking.current;
    if (receipt.pending || throughSequence <= Math.max(state.lastReadSequence, receipt.confirmed)) return;
    const boundary = useOrgSessionStore.getState().boundaryRevision;
    const identity = captureTeamProjectOperation();
    receipt.pending = throughSequence;
    void teamProjectRequest<ProjectReadState>("readConversation", sharedId, { throughSequence }, undefined, identity).then(value => {
      identity.assertCurrent();
      receipt.confirmed = value.lastReadSequence;
      if (active()) setStored(previous => ({ ...previous, lastReadSequence: Math.max(previous.lastReadSequence ?? 0, value.lastReadSequence) }));
      updateSharedProjectReadState(boundary, sharedId, value);
    }).catch(() => { /* A later visibility check can safely retry this monotonic receipt. */ })
      .finally(() => { receipt.pending = undefined; });
  }, [active, scope, sharedId, state.lastReadSequence]);

  useEffect(() => {
    if (!poll) return;
    void refresh();
    const update = () => { if (!document.hidden) void refresh(); };
    const timer = sharedId ? window.setInterval(update, 3000) : undefined;
    let closeListener: (() => void) | undefined;
    let mounted = true;
    if (!sharedId) void listen<{ projectId: string }>("project-conversation://changed", ({ payload }) => {
      if (payload.projectId === projectId && !document.hidden) void refresh(true);
    }).then(close => {
      if (mounted) { closeListener = close; if (!document.hidden) void refresh(true); }
      else close();
    }).catch(() => {});
    window.addEventListener("focus", update);
    document.addEventListener("visibilitychange", update);
    return () => { mounted = false; closeListener?.(); window.clearInterval(timer); window.removeEventListener("focus", update); document.removeEventListener("visibilitychange", update); };
  }, [poll, projectId, refresh, sharedId]);

  const loadOlder = async () => {
    const before = state.messages[0]?.sequence;
    if (!active() || !before || !state.hasOlder || state.loadingOlder) return;
    setStored(previous => ({ ...previous, loadingOlder: true }));
    try {
      const page = await read(before);
      if (active()) setStored(previous => previous.historyRevision !== page.historyRevision
        ? { ...previous, loadingOlder: false }
        : { ...previous, messages: mergeMessages(page.messages, previous.messages), hasOlder: page.hasOlder, loadingOlder: false });
    } catch (error) {
      if (active()) setStored(previous => ({ ...previous, error: String(error).replace(/^Error:\s*/, ""), loadingOlder: false }));
    }
  };

  const mutate = async (work: () => Promise<unknown>) => {
    if (!active()) throw new Error("项目对话尚不可用");
    await work();
    if (!active()) return;
    // An overlapping read may have started before the write was acknowledged.
    await refresh(true);
  };

  const findMessage = async (id: string) => {
    if (!active()) return false;
    if (state.messages.some(message => message.id === id)) return true;
    const revisionAtStart = state.historyRevision;
    let page = await read();
    let messages = page.messages;
    const revision = page.historyRevision;
    while (active() && page.hasOlder && page.messages.length && !messages.some(message => message.id === id)) {
      const before = page.messages[0].sequence;
      page = await read(before);
      if (page.historyRevision !== revision) { await refresh(); return false; }
      if (page.messages.some(message => message.sequence >= before)) break;
      messages = mergeMessages(page.messages, messages);
    }
    if (!active()) return false;
    const found = messages.some(message => message.id === id);
    setStored(previous => {
      const sameScope = previous.scope === scope;
      if (sameScope && previous.historyRevision !== revisionAtStart && previous.historyRevision !== revision) return previous;
      return { ...previous, scope, loading: false, messages: mergeMessages(messages, sameScope && previous.historyRevision === revision ? previous.messages : []), experts: page.experts, hasOlder: page.hasOlder, historyRevision: revision, localDocumentIds: page.localDocumentIds ?? previous.localDocumentIds };
    });
    return found;
  };

  const send = async (message: OutgoingMessage, allowReplies = true): Promise<ProjectChatMessage | undefined> => {
    let saved: ProjectChatMessage | undefined;
    await mutate(async () => {
      if (sharedId) {
        const identity = captureTeamProjectOperation();
        if (message.localDocuments || message.localVision) throw new Error("本机阅读授权不能发送至团队项目。");
        const { pendingFileIds, ...body } = message;
        const payload = pendingFileIds?.length ? { ...body, files: chatFilesForSend(scope, pendingFileIds) } : body;
        const reply = await teamProjectRequest<SharedMessage>("sendConversationMessage", sharedId, payload, undefined, identity);
        identity.assertCurrent();
        if (!reply?.id) throw new Error("未收到有效的项目消息回执，请刷新历史记录后核对。");
        saved = sharedChatMessage(reply);
      } else saved = await sendLocalProjectConversation(projectId, message, modelId, allowReplies);
    });
    return active() && saved?.id && saved.author?.kind === "human" && !saved.retracted ? saved : undefined;
  };

  const saveExpert = (expert: ProjectChatExpert, definition?: { agentPath: string; instructions?: string }) => mutate(async () => {
    const { id, name, role, mode } = expert;
    const profile = { name, role, mode };
    if (sharedId) {
      const identity = captureTeamProjectOperation();
      await teamProjectRequest("setConversationExpert", sharedId, { ...profile, instructions: definition?.instructions }, id, identity);
      identity.assertCurrent();
    } else await invoke("project_conversation_set_expert", { projectId, expertId: id, profile, agentPath: definition?.agentPath });
  });

  const removeExpert = (id: string) => mutate(async () => {
    if (sharedId) {
      const identity = captureTeamProjectOperation();
      await teamProjectRequest("removeConversationExpert", sharedId, undefined, id, identity);
      identity.assertCurrent();
    } else await invoke("project_conversation_remove_expert", { projectId, expertId: id });
  });

  const retryReply = (id: string) => mutate(async () => {
    if (sharedId) {
      const identity = captureTeamProjectOperation();
      await teamProjectRequest("retryConversationReply", sharedId, undefined, id, identity);
      identity.assertCurrent();
    } else await invoke("project_conversation_retry", { projectId, messageId: id });
  });

  const clearExpertMemory = (id: string) => mutate(async () => {
    if (sharedId) {
      const identity = captureTeamProjectOperation();
      await teamProjectRequest("clearConversationExpertMemory", sharedId, undefined, id, identity);
      identity.assertCurrent();
    } else await invoke("project_conversation_clear_expert_memory", { projectId, expertId: id });
  });

  const rewriteMessage = (id: string, expectedRevision: number, text?: string) => mutate(async () => {
    if (sharedId) {
      const identity = captureTeamProjectOperation();
      await teamProjectRequest(text === undefined ? "retractConversationMessage" : "editConversationMessage", sharedId, { text, expectedRevision }, id, identity);
      identity.assertCurrent();
    } else await invoke(text === undefined ? "project_conversation_retract" : "project_conversation_edit", { projectId, messageId: id, expectedRevision, text });
  });

  return { ...state, refresh, markRead, loadOlder, findMessage, send, saveExpert, removeExpert, retryReply, clearExpertMemory, rewriteMessage };
}
