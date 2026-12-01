import { useEffect, useRef, useState } from "react";
import { AttachmentList } from "./AttachmentList";
import { Composer } from "./Composer";
import { WaitingIndicator } from "./WaitingIndicator";
import type { ModelOption } from "./ModelSelector";
import type { WorkspaceInfo } from "@/lib/agent-client";
import type { AgentEntry } from "@/lib/types";
import { useSessionsStore, HOME_DRAFT_KEY } from "@/stores/sessions-store";
import { usePendingExpertStore } from "@/stores/pending-expert-store";
import type { SlashCommandInvocation } from "@/lib/slash-commands";
import type { AutomationMode } from "@/lib/automation-client";
import { stripInjectedUserContext } from "@/lib/user-message";

function homePlaceholder(attachmentCount: number): string {
  if (attachmentCount === 0) return "描述你的任务";
  return attachmentCount === 1
    ? "如何处理此文件？"
    : "这些文件用来做什么？";
}

/** EchoAgent 首页：单一任务入口。 */
export function HomePage({
  onSend,
  streaming,
  apiReady,
  modelLoading = false,
  setupHint,
  creatingSession,
  pendingTask,
  sendError,
  onOpenSettings,
  onPlaceholder,
  modelId,
  models,
  onModelChange,
  cwd,
  workspaces,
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
  taskMode,
  onTaskModeChange,
}: {
  onSend: (text: string, attachments?: string[]) => boolean | void | Promise<boolean | void>;
  streaming: boolean;
  apiReady: boolean;
  modelLoading?: boolean;
  setupHint?: string;
  creatingSession?: boolean;
  pendingTask?: { text: string; attachments: string[] };
  sendError?: string | null;
  onOpenSettings: () => void;
  onPlaceholder: (label: string) => void;
  modelId?: string;
  models?: ModelOption[];
  onModelChange?: (id: string) => void;
  cwd?: string;
  workspaces?: WorkspaceInfo[];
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
  taskMode?: AutomationMode;
  onTaskModeChange?: (mode: AutomationMode) => void;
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
  const pendingHandledRef = useRef<string | null>(null);

  useEffect(() => {
    if (!creatingSession && sendError && document.activeElement === document.body) {
      setFocusRequest((request) => request + 1);
    }
  }, [creatingSession, sendError]);

  // When a pending expert arrives with a quickPrompt, pre-fill the composer.
  useEffect(() => {
    if (!pendingExpert) {
      // 已被 dismiss 或未召唤:重置处理记录,使再次召唤同一专家能重新预填。
      pendingHandledRef.current = null;
      return;
    }
    // Only auto-fill once per expert (avoid re-filling on store churn).
    if (pendingHandledRef.current === pendingExpert.expertId) return;
    pendingHandledRef.current = pendingExpert.expertId;
    const currentDraft = useSessionsStore.getState().drafts[HOME_DRAFT_KEY] ?? "";
    if (pendingExpert.quickPrompt && currentDraft.length === 0) {
      fillComposer(pendingExpert.quickPrompt);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingExpert]);

  /** Dismiss the active expert: clear pending store + drop pre-fill guard. */
  const dismissPendingExpert = () => {
    usePendingExpertStore.getState().clear();
    pendingHandledRef.current = null;
  };

  /** 写入 Composer 并聚焦。 */
  const fillComposer = (text: string) => {
    setExternalText(text);
    setExternalTextNonce((n) => n + 1);
  };

  return (<>
    <div className="home" hidden={Boolean(pendingTask)}>
      <div className="home__inner">
        <header className="home__header">
          <h1 className="home__title">今天想完成什么？</h1>
        </header>

        <section className="home__composer-area">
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
            workspaces={workspaces}
            onSelectWorkspace={onSelectWorkspace}
            automaticWorkspace={automaticWorkspace}
            defaultWorkspaceCwd={defaultWorkspaceCwd}
            showMeta
            draft={homeDraft}
            draftKey={HOME_DRAFT_KEY}
            onDraftChange={(t) => setDraft(HOME_DRAFT_KEY, t)}
            onSelectExpert={onSelectExpert}
            onToast={onToast}
            automationMode={taskMode}
            automationModeDisabled={Boolean(creatingSession) || streaming}
            showAutomationModeBadge
            onAutomationModeChange={onTaskModeChange}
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
                  <div className="msg-progress-row">
                    <WaitingIndicator />
                    <span role="status">正在准备对话</span>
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
