import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ArrowDown, CircleAlert, MessageCirclePlus, Quote, X } from "lucide-react";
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
import type { ProjectDraftPermission } from "@/components/PermissionPicker";
import { selectProjectPermissionMode, usePermissionModeStore } from "@/stores/permission-mode-store";
import { selectPermissionForSession, usePermissionStore } from "@/stores/permission-store";
import { selectQuestionForSession, useQuestionStore } from "@/stores/question-store";
import { useStickToBottom } from "@/components/use-stick-to-bottom";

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
  const { childId: child, draft = "", reference = "", draftModelId, draftPermissionMode } = chat ?? {};
  const updateChat = useSessionsStore(state => state.updateSideChat);
  const selectedPermission = usePermissionModeStore(state => selectProjectPermissionMode(state, draftPermissionMode ?? "ask"));
  const [mainSelection, setMainSelection] = useState("");
  const [error, setError] = useState("");
  const [restoreState, setRestoreState] = useState<{ sessionId: string; status: "loading" | "ready" | "failed"; error?: string }>();
  const [restoreAttempt, setRestoreAttempt] = useState(0);
  const sending = useSyncExternalStore(subscribe, () => Boolean(parentId && sendingByOwner.has(parentId)));
  const resumedId = useRef<string>();
  const transcript = useSessionStore(state => child ? state.transcripts[child] : undefined);
  const deleted = useSessionsStore(state => Boolean(child && state.deletedSessionIds.includes(child)));
  const summary = useSessionsStore(state => child ? state.independent.find(item => item.sessionId === child) : undefined);
  const pendingPermission = usePermissionStore(selectPermissionForSession(child ?? null));
  const pendingQuestion = useQuestionStore(selectQuestionForSession(child ?? null));
  const root = useRef<HTMLElement>(null);
  const messages = transcript?.messages;
  const streaming = Boolean(transcript?.streamingMessageId);
  const { scrollRef, contentRef, readingHistory, scrollToBottom } = useStickToBottom({
    contentVersion: messages, streaming, sessionId: child ?? parentId ?? null,
  });

  useEffect(() => {
    if (!ready) { resumedId.current = undefined; return; }
    if (!active || !child || !cwd || deleted || sending || resumedId.current === child || transcript?.streamingMessageId) return;
    resumedId.current = child;
    let disposed = false;
    let settled = false;
    setRestoreState({ sessionId: child, status: "loading" });
    void loadSideChat(child, cwd).then(() => {
      settled = true;
      if (!disposed) setRestoreState({ sessionId: child, status: "ready" });
    }).catch(cause => {
      settled = true;
      if (disposed) return;
      if (resumedId.current === child) resumedId.current = undefined;
      setRestoreState({ sessionId: child, status: "failed", error: friendlyError(cause) });
    });
    return () => {
      disposed = true;
      // A different pane/session can join the same native history request;
      // only the current effect may publish its recovery state.
      if (!settled && resumedId.current === child) resumedId.current = undefined;
    };
  }, [active, child, cwd, deleted, ready, sending, transcript?.streamingMessageId, restoreAttempt]);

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
    if (!child && !selectedPermission) {
      setError("侧边聊天权限尚未就绪，请检查权限设置后重试。");
      return false;
    }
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
        id = await agentNewSession(cwd, selectedModel, selectedPermission, selectedPermission);
        resumedId.current = id;
        updateChat(parentId, { childId: id, draftModelId: undefined, draftPermissionMode: undefined });
        useSessionsStore.getState().upsert({ sessionId: id, cwd, title: "侧边聊天", currentModelId: selectedModel, permissionMode: selectedPermission });
        void agentRenameSession(id, "侧边聊天", cwd).catch(() => {});
      } else await ensureLoaded(id, cwd);
      const currentChat = useSessionsStore.getState().sideChats[parentId];
      const latest = useSessionStore.getState().transcripts[id];
      if (currentChat?.childId !== id || latest?.streamingMessageId || latest?.pendingSendNowPromptId
        || selectPermissionForSession(id)(usePermissionStore.getState()) || selectQuestionForSession(id)(useQuestionStore.getState())) return false;
      const quotaAfterLoad = manualSendQuotaError();
      if (quotaAfterLoad) { setError(quotaAfterLoad); return false; }
      const text = reference ? `用户从主会话引用的文字：\n${reference}\n\n${message}` : message;
      const accepted = beginAgentTurn({ sessionId: id, promptText: text, displayText: message, attachments, options: { mode: "agent" }, allowBackgroundSession: true,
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
  const busy = sending || streaming || summary?.status === "working" || summary?.status === "awaiting_permission" || summary?.status === "stopping";
  const restoration = restoreState?.sessionId === child ? restoreState : undefined;
  const restoreFailed = !deleted && Boolean(cwd) && ready && restoration?.status === "failed";
  const restoring = Boolean(child && !deleted && (!ready || restoration?.status === "loading"
    || !restoration && resumedId.current !== child && !streaming && !sending));
  const retryRestore = () => { setRestoreState(undefined); setRestoreAttempt(value => value + 1); };
  const permissionDraft: ProjectDraftPermission | undefined = child ? undefined : {
    mode: draftPermissionMode ?? "ask",
    onChange: mode => { if (parentId) updateChat(parentId, { draftPermissionMode: mode }); },
  };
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
  const showState = deleted || !messages?.length && !streaming && !sending && !pendingPermission && !pendingQuestion;
  const stateTitle = deleted ? "原侧边聊天已删除" : !cwd ? "工作目录不可用"
    : restoreFailed ? "暂时无法恢复侧边聊天" : restoring ? "正在恢复侧边聊天" : "侧边聊天";
  const stateDescription = deleted ? "可以新建侧边聊天，继续讨论当前任务。" : !cwd ? "恢复主任务的工作目录后，即可继续提问。"
    : restoreFailed ? restoration.error : restoring ? "正在连接并读取聊天记录，请稍候。" : "这里继续提问，不会打断主聊天";
  return <section ref={root} className="workspace-side-chat" aria-label="侧边聊天" data-composer-pane>
    <div className="workspace-side-chat__timeline">
      <div ref={scrollRef} className="workspace-side-chat__scroll">
        <div ref={contentRef} className={"chatview__inner workspace-side-chat__messages" + (showState ? " workspace-side-chat__messages--empty" : "")} aria-live="polite" aria-busy={restoring}>
          {showState ? <div className="workspace-side-chat__empty">
            {restoreFailed || deleted || !cwd ? <CircleAlert size={28} strokeWidth={1.5} aria-hidden /> : <MessageCirclePlus size={28} strokeWidth={1.5} aria-hidden />}
            <h2>{stateTitle}</h2>
            <p>{stateDescription}</p>
            {restoreFailed && <Button variant="ghost" onClick={retryRestore}>重试恢复</Button>}
            {deleted && <Button variant="ghost" onClick={() => {
              if (parentId) updateChat(parentId, { childId: undefined });
              setRestoreState(undefined); setError("");
            }}>新建侧边聊天</Button>}
          </div> : messages?.map((message, index) => <MessageItem key={message.id} message={message}
            sessionId={child} cwd={cwd} streaming={streaming} waitingForModel={!pendingPermission && !pendingQuestion}
            latest={index === messages.length - 1} compactActions onReferenceReply={onUseContext} />)}
        </div>
      </div>
      {readingHistory && !showState && <button type="button" className="chatview__jump-latest" onClick={scrollToBottom} aria-label="回到最新消息">
        <ArrowDown size={20} strokeWidth={1.75} aria-hidden="true" />
      </button>}
    </div>
    <div className="chatview__footer workspace-side-chat__footer">
      {!showState && restoreFailed && <div role="alert" className="workspace-side-chat__recovery">
        <span>聊天记录恢复失败：{restoration.error}</span><Button variant="ghost" onClick={retryRestore}>重试恢复</Button>
      </div>}
      {error && <p role="alert" className="workspace-surface__note">{error}</p>}
      {child && (pendingPermission ? <PermissionInlineCard sessionId={child} visible={active} /> : <QuestionInlineCard sessionId={child} />)}
      <Composer active={active} filesOnly compact showMeta showDisclaimer
        commandSessionId={child} projectDraftPermission={permissionDraft}
        permissionDisabled={deleted || !cwd || !ready || sending || restoring || restoreFailed}
        inputLabel="侧边聊天输入" placeholder="描述你的任务"
        streaming={streaming} sendNowPending={sending} disabled={deleted} sendDisabled={!cwd || !parentId || restoring || restoreFailed || !child && !selectedPermission}
        cancelling={transcript?.control?.phase === "stopping"}
        awaitingQuestion={Boolean(pendingPermission || pendingQuestion)}
        apiReady={ready} draftOnly={!ready} slashCommandsEnabled={false}
        cwd={cwd} modelId={selectedModel} models={models} onModelChange={changeModel}
        modelDisabled={busy || deleted || !cwd || restoring || restoreFailed || Boolean(pendingPermission || pendingQuestion)}
        onOpenSettings={onOpenSettings} onToast={onToast} usageSessionId={child}
        onSend={send} onCancel={stop} draft={draft} draftKey={`side-chat:${parentId}`}
        onDraftChange={value => {
          if (parentId) updateChat(parentId, { draft: value });
        }}
        leadingTools={<>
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
