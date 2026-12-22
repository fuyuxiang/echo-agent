import { agentCancel } from "./agent-client";
import { restoreSessionInteractions } from "./session-interactions";
import { isAgentOwnedActiveStatus } from "./turn-status";
import { sessionControlReceiptState, useSessionStore } from "@/stores/session-store";
import { useSessionsStore } from "@/stores/sessions-store";
import { useMessageQueueStore } from "@/stores/message-queue-store";
import { usePermissionStore } from "@/stores/permission-store";
import { useQuestionStore } from "@/stores/question-store";

/** Exactly the selected session is fenced; acknowledge only after native cancellation. */
export async function pauseProjectSession(sessionId: string, action: "pause" | "stop" = "pause") {
  const transcript = useSessionStore.getState().transcripts[sessionId];
  const previousStatus = useSessionsStore.getState().independent.find(s => s.sessionId === sessionId)?.status;
  const activePromptId = transcript?.messages.find(m => m.id === transcript.streamingMessageId)?.promptId;
  const promptId = transcript?.pendingSendNowPromptId ?? activePromptId;
  const request = useSessionStore.getState().requestControl(sessionId, action, promptId);
  useSessionsStore.getState().upsert({ sessionId, status: action === "pause" ? "pausing" : "stopping" });
  try {
    if (transcript?.pendingSendNowPromptId && activePromptId) {
      await agentCancel(sessionId, action, promptId, activePromptId);
    } else {
      await agentCancel(sessionId, action, promptId);
    }
    const receipt = sessionControlReceiptState(sessionId, request);
    if (!receipt) return;
    if (receipt === "pending") useSessionStore.getState().confirmControl(sessionId, action);
    useMessageQueueStore.getState().pauseQueued(sessionId);
    useMessageQueueStore.getState().settleSending(sessionId, "consume", promptId);
    useSessionsStore.getState().upsert({ sessionId, status: action === "pause" ? "paused" : "stopped", updatedAt: new Date().toISOString() });
    const permissions = usePermissionStore.getState();
    for (const r of permissions.queues[sessionId] ?? []) permissions.close(r.requestId, sessionId);
    const questions = useQuestionStore.getState();
    for (const r of questions.queues[sessionId] ?? []) questions.dismiss(r.requestId, sessionId);
  } catch (error) {
    const receipt = sessionControlReceiptState(sessionId, request);
    if (!receipt) return;
    if (receipt === "pending") {
      useSessionStore.getState().rejectControl(sessionId, action);
      const live = useSessionStore.getState().transcripts[sessionId];
      const stillActive = isAgentOwnedActiveStatus(previousStatus) || live?.streamingMessageId || live?.pendingSendNowPromptId;
      const fallback = previousStatus === "planning" ? "planning" : stillActive ? "working" : "pending";
      void restoreSessionInteractions(sessionId, fallback);
    }
    throw error;
  }
}
