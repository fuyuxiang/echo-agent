import { useCallback, useEffect, useRef, useState } from "react";
import { useModalPresence } from "@/lib/use-modal-focus";
import { AttachmentList } from "./AttachmentList";
import { Button } from "./Button";
import { Composer } from "./Composer";
import { WaitingIndicator } from "./WaitingIndicator";
import type { ModelOption } from "./ModelSelector";
import type { AgentEntry } from "@/lib/types";
import { useSessionsStore, HOME_DRAFT_KEY } from "@/stores/sessions-store";
import { usePendingExpertStore } from "@/stores/pending-expert-store";
import type { SlashCommandInvocation } from "@/lib/slash-commands";
import { stripInjectedUserContext } from "@/lib/user-message";

function homePlaceholder(attachmentCount: number): string {
  if (attachmentCount === 0) return "描述你的任务，/ 查找命令，@ 引用文件";
  return attachmentCount === 1
    ? "如何处理此文件？"
    : "这些文件用来做什么？";
}

/** EchoAgent 首页：单一任务入口。 */
export function HomePage({
  onSend,
  newTaskRequest,
  onNewTaskRequestHandled,
  streaming,
  apiReady,
  modelLoading = false,
  setupHint,
  creatingSession,
  pendingTask,
  onCancelPendingTask,
  sendError,
  onOpenSettings,
  onPlaceholder,
  modelId,
  models,
  onModelChange,
  cwd,
  onSelectWorkspace,
  automaticWorkspace,
  defaultWorkspaceCwd,
  onSelectExpert,
  onToast,
  onOpenKnowledgeBase,
  onOpenMeetingMinutes,
  onOpenOrganization,
  commandRefreshKey,
  onClientSlashCommand,
}: {
  onSend: (text: string, attachments?: string[]) => boolean | void | Promise<boolean | void>;
  /** One-shot id issued by explicit "new task" entry points to refocus the composer. */
  newTaskRequest?: number;
  /** Acknowledges a handled request so later mounts do not replay it. */
  onNewTaskRequestHandled?: (request: number) => void;
  streaming: boolean;
  apiReady: boolean;
  modelLoading?: boolean;
  setupHint?: string;
  creatingSession?: boolean;
  pendingTask?: { text: string; attachments: string[] };
  onCancelPendingTask?: () => void;
  sendError?: string | null;
  onOpenSettings: () => void;
  onPlaceholder: (label: string) => void;
  modelId?: string;
  models?: ModelOption[];
  onModelChange?: (id: string) => void;
  cwd?: string;
  onSelectWorkspace?: (cwd: string) => void;
  automaticWorkspace?: boolean;
  defaultWorkspaceCwd?: string;
  onSelectExpert?: (agent: AgentEntry) => void;
  onToast?: (message: string) => void;
  onOpenKnowledgeBase?: () => void;
  onOpenMeetingMinutes?: () => void;
  onOpenOrganization?: () => void;
  commandRefreshKey?: number;
  onClientSlashCommand?: (
    invocation: SlashCommandInvocation,
  ) => boolean | void | Promise<boolean | void>;
}) {
  // 受控填充 Composer 的内容 + nonce（召唤专家后写入 quick prompt）。
  const [externalText, setExternalText] = useState("");
  const [externalTextNonce, setExternalTextNonce] = useState(0);
  const [focusRequest, setFocusRequest] = useState(0);
  // 首页草稿(哨兵 key):用户离开首页再回来,未发送的字还在。
  const homeDraft = useSessionsStore((s) => s.drafts[HOME_DRAFT_KEY] ?? "");
  const setDraft = useSessionsStore((s) => s.setDraft);

  // Pending expert (set after "召唤" in the detail modal).
  const pendingExpert = usePendingExpertStore((s) => s.expert);
  const hasDraft = homeDraft.length > 0;
  const modalOpen = useModalPresence();
  const composerReady = Boolean(apiReady) && !creatingSession && !pendingTask;
  const handledNewTaskRequest = useRef(0);

  // A ready home composer should receive the caret when entering the page,
  // without taking focus from a control the user already moved to or a dialog.
  useEffect(() => {
    if (!composerReady || modalOpen) return;
    const frame = requestAnimationFrame(() => {
      const active = document.activeElement;
      if ((!active || active === document.body || active === document.documentElement)
          && !document.querySelector('[aria-modal="true"]')) {
        setFocusRequest((request) => request + 1);
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [composerReady, modalOpen]);

  // Explicit new-task actions (sidebar, shortcut, tray, slash command) refocus
  // the composer even while focus rests on the triggering control. Requests
  // are one-shot ids acknowledged once handled, so a later mount never replays
  // one that already received focus.
  useEffect(() => {
    const request = newTaskRequest ?? 0;
    if (!request || request === handledNewTaskRequest.current || !composerReady || modalOpen) return;
    const frame = requestAnimationFrame(() => {
      if (document.querySelector('[aria-modal="true"]')) return;
      handledNewTaskRequest.current = request;
      onNewTaskRequestHandled?.(request);
      setFocusRequest((value) => value + 1);
    });
    return () => cancelAnimationFrame(frame);
  }, [newTaskRequest, composerReady, modalOpen, onNewTaskRequestHandled]);

  useEffect(() => {
    if (!creatingSession && sendError && document.activeElement === document.body) {
      setFocusRequest((request) => request + 1);
    }
  }, [creatingSession, sendError]);

  const dismissPendingExpert = () => {
    usePendingExpertStore.getState().clear();
  };

  /** 写入 Composer 并聚焦。 */
  const fillComposer = useCallback((text: string) => {
    setExternalText(text);
    setExternalTextNonce((n) => n + 1);
  }, []);

  useEffect(() => {
    if (creatingSession || !pendingExpert?.quickPrompt
      || useSessionsStore.getState().drafts[HOME_DRAFT_KEY]?.length) return;
    const example = usePendingExpertStore.getState().takeQuickPrompt(pendingExpert);
    if (example) fillComposer(example);
  }, [creatingSession, pendingExpert, fillComposer]);

  const insertExpertExample = () => {
    if (creatingSession || !pendingExpert) return;
    const example = usePendingExpertStore.getState().takeQuickPrompt(pendingExpert);
    if (!example) return;
    const draft = useSessionsStore.getState().drafts[HOME_DRAFT_KEY] ?? "";
    fillComposer(draft ? `${draft}\n\n${example}` : example);
  };

  return (<>
    <div className="home" hidden={Boolean(pendingTask)}>
      <div className="home__inner">
        <header className="home__header">
          <h1 className="home__title">今天想完成什么？</h1>
        </header>

        <section className="home__composer-area">
          {hasDraft && pendingExpert?.quickPrompt && <div className="home__expert-example">
            <p>{pendingExpert.quickPrompt}</p>
            <button type="button" className="capability-button" disabled={creatingSession} onClick={insertExpertExample}>
              添加示例到草稿
            </button>
          </div>}
          <Composer
            streaming={streaming}
            disabled={creatingSession}
            onSend={onSend}
            onCancel={() => {}}
            placeholder={homePlaceholder}
            focusRequest={focusRequest}
            apiReady={apiReady}
            modelLoading={modelLoading}
            setupHint={
              modelLoading
                ? "正在同步可用模型…"
                : models?.length
                  ? setupHint ?? "当前模型不可用"
                  : "暂无可用模型"
            }
            onOpenSettings={modelLoading ? undefined : onOpenSettings}
            onPlaceholder={onPlaceholder}
            externalText={externalText}
            externalTextNonce={externalTextNonce}
            modelId={modelId}
            models={models}
            onModelChange={onModelChange}
            cwd={cwd}
            onSelectWorkspace={onSelectWorkspace}
            automaticWorkspace={automaticWorkspace}
            defaultWorkspaceCwd={defaultWorkspaceCwd}
            showMeta
            homeLayout
            draft={homeDraft}
            draftKey={HOME_DRAFT_KEY}
            onDraftChange={(t) => setDraft(HOME_DRAFT_KEY, t)}
            onSelectExpert={onSelectExpert}
            onToast={onToast}
            onOpenKnowledgeBase={onOpenKnowledgeBase}
            onOpenMeetingMinutes={onOpenMeetingMinutes}
            onOpenOrganization={onOpenOrganization}
            commandRefreshKey={commandRefreshKey}
            onClientSlashCommand={onClientSlashCommand}
            activeExpertName={pendingExpert?.name}
            activeExpertAvatar={pendingExpert?.avatarLocal}
            onDismissExpert={dismissPendingExpert}
          />
          {!creatingSession && sendError && (
            <div className="home__send-error" role="alert">
              <span>创建任务失败。输入已保留，可以再次发送。</span>
              <details><summary>查看原因</summary><p>{sendError}</p></details>
            </div>
          )}
        </section>
      </div>
    </div>
    {pendingTask && (
      <div className="chatview">
        <div className="chatview__main">
          <div className="chatview__scroll-shell">
            <div className="chatview__scroll">
              <div className="chatview__inner">
                <div className="msg msg--user">
                  <div>
                    <div className={"msg__bubble" + (pendingTask.attachments.length ? " msg__bubble--with-attachments" : "")}>
                      <AttachmentList paths={pendingTask.attachments} cwd={cwd} variant="message" />
                      {stripInjectedUserContext(pendingTask.text)}
                    </div>
                  </div>
                </div>
                <div className="msg__loading">
                  <div className="msg-progress-row home__pending-row">
                    <WaitingIndicator />
                    <span role="status">正在准备对话</span>
                    {onCancelPendingTask && <Button type="button" size="compact" variant="ghost"
                      className="home__pending-cancel" data-tip="返回编辑，保留输入和附件" onClick={onCancelPendingTask}>取消创建</Button>}
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    )}
  </>);
}
