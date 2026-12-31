import { agentSend, type AgentTurnOptions } from "@/lib/agent-client";
import { friendlyError } from "@/lib/error-format";
import { sessionControlStatus } from "@/lib/session-control";
import { useSessionsStore } from "@/stores/sessions-store";
import { useSessionStore } from "@/stores/session-store";
import { useMessageQueueStore } from "@/stores/message-queue-store";
import { useProjectsStore } from "@/stores/projects-store";

export type AgentTurnSender = (
  sessionId: string,
  promptText: string,
  attachments: string[],
  displayText: string,
  promptId: string,
  options?: AgentTurnOptions,
) => Promise<void>;

export interface AgentTurnInput {
  sessionId: string;
  promptText: string;
  displayText: string;
  attachments?: string[];
  options?: AgentTurnOptions;
  /** Reuse the id assigned while atomically claiming a queued row. */
  promptId?: string;
  /** Message replacement may finish after navigation and must remain scoped to
   * its original session. Ordinary composer sends never enable this. */
  allowBackgroundSession?: boolean;
  /** Observe asynchronous native rejection without delaying local admission. */
  onRejected?: (error: unknown, promptId: string) => void;
}

let promptSequence = 0;

/** Hold the local grant until native dispatch, never for the model's whole reply.
 * A cancellation or error before dispatch must also release the launcher. */
export function beginProjectExecutionTurn(
  input: Pick<AgentTurnInput, "sessionId" | "promptText" | "displayText" | "attachments">,
  assertCurrent: () => void,
  command?: "/read-all",
  expectedRecipient?: AgentTurnOptions["expectedRecipient"],
): Promise<void> {
  return new Promise((resolve, reject) => {
    assertCurrent();
    const accepted = beginAgentTurn({
      ...input, allowBackgroundSession: true,
      displayText: command ? `${command} 项目任务「${input.displayText}」` : input.displayText,
      options: { projectExecution: { assertCurrent, onSubmitted: resolve, command },
        ...(expectedRecipient ? { expectedRecipient } : {}) },
    }, (...args) => {
      const sending = agentSend(...args);
      void sending.then(resolve, reject);
      return sending;
    });
    if (!accepted) reject(new Error("执行未能发送，请重新打开执行后重试"));
  });
}

/** Stable across the optimistic placeholder and both completion event rails. */
export function createAgentPromptId(): string {
  const randomUUID = globalThis.crypto?.randomUUID?.bind(globalThis.crypto);
  if (randomUUID) return randomUUID();
  promptSequence += 1;
  return `desktop-${Date.now()}-${promptSequence}`;
}

/**
 * `prompt_complete` is delivered before the long-running ACP request settles.
 * A later transport rejection must not overwrite that authoritative terminal
 * event or cause an already-executed queue row to be sent again.
 */
export function isAgentPromptSettled(sessionId: string, promptId: string): boolean {
  const transcript = useSessionStore.getState().transcripts[sessionId];
  if (!transcript) return true;
  const matching = transcript.messages.filter(
    (message) => message.role === "assistant" && message.promptId === promptId,
  );
  if (matching.some((message) => message.complete)) return true;
  return transcript.pendingSendNowPromptId !== promptId
    && !matching.some((message) => !message.complete);
}

/**
 * Admit a user turn locally and observe the long-running ACP request without
 * returning its completion promise to the composer.
 *
 * ACP's PromptRequest resolves after the whole model turn, not when the prompt
 * is merely accepted. Keeping that promise out of the submit path lets the UI
 * clear immediately while the transcript continues streaming normally.
 */
export function beginAgentTurn(
  input: AgentTurnInput,
  send: AgentTurnSender = agentSend,
): boolean {
  const { sessionId, promptText, displayText } = input;
  const attachments = input.attachments ?? [];
  const promptId = input.promptId ?? createAgentPromptId();
  const transcript = useSessionStore.getState();
  if (transcript.sessionId !== sessionId && !input.allowBackgroundSession) {
    return false;
  }
  const targetTranscript = transcript.transcripts[sessionId];
  const previousStatus = input.options?.editTarget
    ? useSessionsStore.getState().independent.find(row => row.sessionId === sessionId)?.status
    : undefined;
  // startStreaming deliberately clears a paused/stopped barrier because a new
  // prompt is an explicit continue action. Keep the prior value until native
  // admission succeeds so an asynchronous rejection can restore honest UI.
  const previousControl = targetTranscript?.control;

  useSessionsStore.getState().upsert({ sessionId, status: "working" });
  // This records the admitted turn, not the next composer selection. Runtime
  // receives the same immutable mode, including background/queued turns.
  if (input.options?.mode) transcript.setAgentMode(input.options.mode === "agent" ? "default" : input.options.mode, sessionId);
  if (input.options?.replyQuotes?.length && !input.options.editTarget) {
    transcript.pushUser(displayText, attachments, sessionId, promptText, input.options.continuationOf, input.options.replyQuotes);
  } else if (input.options?.continuationOf) {
    transcript.pushUser(displayText, attachments, sessionId, promptText, input.options.continuationOf);
  } else if (!input.options?.editTarget) {
    transcript.pushUser(displayText, attachments, sessionId, promptText);
  }
  transcript.startStreaming(sessionId, promptId);
  // A new request reopens an accepted local task; merely viewing it does not.
  for (const project of useProjectsStore.getState().projects) {
    for (const task of project.tasks) {
      if (task.sessionId === sessionId && task.status === "completed") useProjectsStore.getState().updateTask(project.id, task.id, { status: "in_progress", acceptedAt: undefined });
    }
  }

  const sending = input.options
    ? send(sessionId, promptText, attachments, displayText, promptId, input.options)
    : send(sessionId, promptText, attachments, displayText, promptId);
  void sending.catch((error) => {
    if (isAgentPromptSettled(sessionId, promptId)) return;
    const latest = useSessionStore.getState();
    const detail = friendlyError(error);
    if (input.options?.editTarget && latest.rejectPendingEdit(sessionId, promptId)) {
      if (previousControl) latest.restoreControl(sessionId, previousControl);
      if (previousStatus) useSessionsStore.getState().upsert({ sessionId, status: previousStatus });
      input.onRejected?.(error, promptId);
      return;
    }
    const completedCurrentTurn = latest.markComplete({
      sessionId,
      promptId,
      stopReason: "error",
      agentResult: detail,
    });
    // The old turn can settle its own transcript and queue row after Send Now
    // starts. Only the current turn can change the session's control and status.
    if (completedCurrentTurn) {
      if (previousControl) latest.restoreControl(sessionId, previousControl);
      if (latest.sessionId === sessionId) {
        latest.setError(detail, { sessionId, promptId });
      }
      useSessionsStore.getState().upsert({
        sessionId,
        status: previousControl ? sessionControlStatus(previousControl) : "failed",
      });
    }
    input.onRejected?.(error, promptId);
    const current = useSessionStore.getState().transcripts[sessionId];
    if (completedCurrentTurn && !current?.streamingMessageId && !current?.pendingSendNowPromptId) {
      useMessageQueueStore.getState().pauseQueued(sessionId);
    }
  });
  return true;
}
