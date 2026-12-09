import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { Quote, X } from "lucide-react";
import { Button } from "@/components/Button";
import { Composer } from "@/components/Composer";
import { MessageItem } from "@/components/MessageItem";
import type { ModelOption } from "@/components/ModelSelector";
import { agentCancel, agentLoadSession, agentNewSession, agentRenameSession, agentSessionLoadInFlight, agentSetModel } from "@/lib/agent-client";
import { beginAgentTurn } from "@/lib/agent-turn";
import { friendlyError } from "@/lib/error-format";
import { isConfiguredModelId } from "@/lib/model-selection";
import { manualSendQuotaError } from "@/lib/usage-quota";
import { sessionControlReceiptState, useSessionStore } from "@/stores/session-store";
import { useSessionsStore } from "@/stores/sessions-store";
import { PermissionInlineCard } from "@/components/PermissionDialog";
import { QuestionInlineCard } from "@/components/QuestionInlineCard";
import { selectPermissionForSession, usePermissionStore } from "@/stores/permission-store";
import { selectQuestionForSession, useQuestionStore } from "@/stores/question-store";

const sendingByOwner = new Set<string>();
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function setSending(owner: string, sending: boolean) {
  if (sending) sendingByOwner.add(owner);
  else sendingByOwner.delete(owner);
  listeners.forEach(listener => listener());
}

async function loadSideChat(sessionId: string, cwd: string) {
  const modelId = await agentLoadSession(sessionId, cwd);
  if (modelId) useSessionsStore.getState().upsert({ sessionId, currentModelId: modelId });
}

export function WorkspaceSideChat({ parentId, cwd, modelId, models, ready, active, onOpenSettings, onToast, onUseContext }: {
  parentId?: string; cwd?: string; modelId?: string; models?: ModelOption[]; ready: boolean; active: boolean;
  onOpenSettings?: () => void; onToast?: (message: string) => void; onUseContext?: (text: string) => void;
}) {
  const chat = useSessionsStore(state => parentId ? state.sideChats?.[parentId] : undefined);
  const { childId: child, draft = "", reference = "", draftModelId } = chat ?? {};
  const updateChat = useSessionsStore(state => state.updateSideChat);
  const [mainSelection, setMainSelection] = useState("");
  const [error, setError] = useState("");
  const sending = useSyncExternalStore(subscribe, () => Boolean(parentId && sendingByOwner.has(parentId)));
  const resumedId = useRef<string>();
  const transcript = useSessionStore(state => child ? state.transcripts[child] : undefined);
  const deleted = useSessionsStore(state => Boolean(child && state.deletedSessionIds.includes(child)));
  const summary = useSessionsStore(state => child ? state.independent.find(item => item.sessionId === child) : undefined);
  const pendingPermission = usePermissionStore(selectPermissionForSession(child ?? null));
  const pendingQuestion = useQuestionStore(selectQuestionForSession(child ?? null));
  const root = useRef<HTMLElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const following = useRef(true);

  useEffect(() => {
    if (!ready) { resumedId.current = undefined; return; }
    if (!active || !child || !cwd || deleted || sending || resumedId.current === child || transcript?.streamingMessageId) return;
    resumedId.current = child;
    void loadSideChat(child, cwd).catch(cause => {
      if (resumedId.current === child) resumedId.current = undefined;
      setError(friendlyError(cause));
    });
  }, [active, child, cwd, deleted, ready, sending, transcript?.streamingMessageId]);

  const selectedModel = child ? summary?.currentModelId : draftModelId ?? modelId;
  const ensureLoaded = async (id: string, path: string) => {
    if (resumedId.current === id && !agentSessionLoadInFlight(id) && useSessionStore.getState().transcripts[id]) return;
    await loadSideChat(id, path);
    resumedId.current = id;
  };
  const changeModel = async (id: string) => {
    if (!parentId || !cwd || !ready || busy || sendingByOwner.has(parentId) || deleted || pendingPermission || pendingQuestion
      || !isConfiguredModelId(models ?? [], id)) return;
    setError("");
    if (!child) {
      updateChat(parentId, { draftModelId: id });
      return;
    }
    setSending(parentId, true);
    try {
      await ensureLoaded(child, cwd);
      if (useSessionsStore.getState().sideChats[parentId]?.childId !== child) return;
      await agentSetModel(child, id);
      useSessionsStore.getState().upsert({ sessionId: child, currentModelId: id });
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setSending(parentId, false);
    }
  };
  const send = async (message: string, attachments: string[] = []): Promise<boolean> => {
    if (!parentId || !cwd || !ready || (!message.trim() && !attachments.length) || sendingByOwner.has(parentId)
      || busy || deleted || pendingPermission || pendingQuestion) return false;
    if (selectedModel && models && !isConfiguredModelId(models, selectedModel)) {
      setError("当前模型已不在配置列表中，请选择其他模型。");
      return false;
    }
    const quotaError = manualSendQuotaError();
    if (quotaError) { setError(quotaError); return false; }
    setSending(parentId, true);
    setError("");
    let id = child;
    try {
      if (!id) {
        id = await agentNewSession(cwd, selectedModel, "ask");
        resumedId.current = id;
        updateChat(parentId, { childId: id, draftModelId: undefined });
        useSessionsStore.getState().upsert({ sessionId: id, cwd, title: "侧边聊天", currentModelId: selectedModel, permissionMode: "ask" });
        void agentRenameSession(id, "侧边聊天", cwd).catch(() => {});
      } else await ensureLoaded(id, cwd);
      const currentChat = useSessionsStore.getState().sideChats[parentId];
      const latest = useSessionStore.getState().transcripts[id];
      if (currentChat?.childId !== id || latest?.streamingMessageId || latest?.pendingSendNowPromptId
        || selectPermissionForSession(id)(usePermissionStore.getState()) || selectQuestionForSession(id)(useQuestionStore.getState())) return false;
      const quotaAfterLoad = manualSendQuotaError();
      if (quotaAfterLoad) { setError(quotaAfterLoad); return false; }
      const text = reference ? `用户从主会话引用的文字：\n${reference}\n\n${message}` : message;
      const accepted = beginAgentTurn({ sessionId: id, promptText: text, displayText: message, attachments, options: { mode: "ask" }, allowBackgroundSession: true,
        onRejected: cause => setError(friendlyError(cause)) });
      if (accepted && reference && currentChat.reference === reference) updateChat(parentId, { reference: undefined });
      return accepted;
    } catch (cause) {
      setError(friendlyError(cause));
      return false;
    } finally {
      setSending(parentId, false);
    }
  };

  useEffect(() => {
    if (!active) return;
    const updateSelection = () => {
      const selection = document.getSelection();
      const chat = root.current?.closest(".chatview")?.querySelector(".chatview__main");
      if (!selection?.anchorNode || !selection.focusNode || !chat?.contains(selection.anchorNode) || !chat.contains(selection.focusNode)) {
        setMainSelection("");
        return;
      }
      setMainSelection(selection.toString().trim().slice(0, 5000));
    };
    updateSelection();
    document.addEventListener("selectionchange", updateSelection);
    return () => document.removeEventListener("selectionchange", updateSelection);
  }, [active]);
  const messages = transcript?.messages;
  useLayoutEffect(() => {
    if (active && following.current && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [active, messages]);
  const streaming = Boolean(transcript?.streamingMessageId);
  const busy = sending || streaming || summary?.status === "working" || summary?.status === "awaiting_permission" || summary?.status === "stopping";
  const stop = async () => {
    if (!child) return false;
    const state = useSessionStore.getState();
    const current = state.transcripts[child];
    const turn = current?.messages.find(message => message.id === current.streamingMessageId);
    if (!turn?.promptId || current?.control?.phase === "stopping") return false;
    setError("");
    const request = state.requestControl(child, "stop", turn.promptId);
    try {
      await agentCancel(child, "stop", turn.promptId);
      const receipt = sessionControlReceiptState(child, request);
      if (!receipt) return false;
      if (receipt === "pending") useSessionStore.getState().confirmControl(child, "stop");
      useSessionsStore.getState().upsert({ sessionId: child, status: "stopped" });
      const permissions = usePermissionStore.getState();
      for (const pending of permissions.queues[child] ?? []) permissions.close(pending.requestId, child);
      const questions = useQuestionStore.getState();
      for (const pending of questions.queues[child] ?? []) questions.dismiss(pending.requestId, child);
      return true;
    } catch (cause) {
      if (sessionControlReceiptState(child, request) === "pending") useSessionStore.getState().rejectControl(child, "stop");
      setError(friendlyError(cause));
      return false;
    }
  };
  const quote = () => {
    if (parentId && mainSelection) updateChat(parentId, { reference: mainSelection });
    root.current?.querySelector<HTMLTextAreaElement>(".echo-composer__input")?.focus();
  };
  return <section ref={root} className="workspace-side-chat" aria-label="侧边聊天" data-composer-pane>
    <div className="workspace-side-chat__scroll" onScroll={event => {
      const node = event.currentTarget;
      following.current = node.scrollHeight - node.clientHeight - node.scrollTop < 48;
    }}>
      <div className="chatview__inner workspace-side-chat__messages" aria-live="polite">
        {messages?.map((message, index) => <MessageItem key={message.id} message={message}
          sessionId={child} cwd={cwd} streaming={streaming} waitingForModel={!pendingPermission && !pendingQuestion}
          latest={index === messages.length - 1} compactActions onReferenceReply={onUseContext} />)}
      </div>
    </div>
    <div className="chatview__footer workspace-side-chat__footer">
      {deleted && <div className="workspace-surface__bar"><p>原侧边聊天已删除。</p><Button variant="ghost" onClick={() => {
        if (parentId) updateChat(parentId, { childId: undefined }); setError("");
      }}>新建侧边聊天</Button></div>}
      {error && <p role="alert" className="workspace-surface__note">{error}</p>}
      {child && (pendingPermission ? <PermissionInlineCard sessionId={child} visible={active} /> : <QuestionInlineCard sessionId={child} />)}
      <Composer active={active} filesOnly compact showDisclaimer inputLabel="侧边聊天输入" placeholder="描述你的任务"
        streaming={streaming} sendNowPending={sending} disabled={deleted} sendDisabled={!cwd || !parentId}
        cancelling={transcript?.control?.phase === "stopping"}
        awaitingQuestion={Boolean(pendingPermission || pendingQuestion)}
        apiReady={ready} draftOnly={!ready} slashCommandsEnabled={false}
        cwd={cwd} modelId={selectedModel} models={models} onModelChange={changeModel}
        modelDisabled={busy || deleted || !cwd || Boolean(pendingPermission || pendingQuestion)}
        onOpenSettings={onOpenSettings} onToast={onToast} usageSessionId={child}
        onSend={send} onCancel={stop} draft={draft} draftKey={`side-chat:${parentId}`}
        onDraftChange={value => {
          if (parentId) updateChat(parentId, { draft: value });
        }}
        leadingTools={<>
          <span className="workspace-side-chat__mode">问答模式</span>
          {mainSelection && <Button variant="ghost" className="echo-composer__tool"
            aria-label="引用主会话选区" title="引用主会话选区" onMouseDown={event => event.preventDefault()} onClick={quote}><Quote size={16} aria-hidden /></Button>}
        </>}
        draftAttachmentControls={reference && <div className="workspace-side-chat__reference" title={reference}>
          <Quote size={14} aria-hidden /><span>{reference}</span>
          <button type="button" onClick={() => { if (parentId) updateChat(parentId, { reference: undefined }); }} aria-label="移除引用"><X size={14} aria-hidden /></button>
        </div>} />
    </div>
  </section>;
}
