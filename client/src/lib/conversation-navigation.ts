import type { ChatMessage } from "@/stores/session-store";
import type { QuestionHistoryItem } from "@/components/QuestionHistoryPopover";
import { partitionAssistantParts, summarizeExecutionProcess } from "./execution-process";
import { getExecutionNotice } from "./execution-notice";
import { executionSource, resolveExecutionTurn } from "./execution-turn";
import type { SubagentRuntime } from "@/stores/subagent-store";

export interface ConversationTurn extends QuestionHistoryItem {
  answer: string;
  status: string;
}

/** Public answers only: reasoning, tool input/output and injected context never enter previews. */
export function buildConversationTurns(messages: ChatMessage[], questions: QuestionHistoryItem[], subagents?: SubagentRuntime[]): ConversationTurn[] {
  const byId = new Map(questions.map(item => [item.id, item]));
  const byPrompt = new Map<string, ConversationTurn>();
  const replies = new Map<string, ChatMessage>();
  const turns: ConversationTurn[] = [];
  let current: ConversationTurn | undefined;
  for (const message of messages) {
    if (message.role === "user") {
      if (message.continuationOf) {
        current = byPrompt.get(message.continuationOf);
        if (!current) {
          const source = replies.get(message.continuationOf);
          const root = source && executionSource(source, messages, subagents).rootPromptId;
          if (root) current = byPrompt.get(root);
        }
        if (current && message.promptId) byPrompt.set(message.promptId, current);
        continue;
      }
      const question = byId.get(message.id);
      current = question ? { ...question, answer: "", status: "等待回复" } : undefined;
      if (current) {
        turns.push(current);
        if (message.promptId) byPrompt.set(message.promptId, current);
      }
    } else if (message.role === "assistant") {
      if (message.promptId) replies.set(message.promptId, message);
      if (resolveExecutionTurn(message).origin !== "user") continue;
      const turn = (message.promptId ? byPrompt.get(message.promptId) : undefined) ?? current;
      if (!turn) continue;
      const groups = partitionAssistantParts(message.parts);
      turn.status = message.complete
        ? getExecutionNotice(message)?.title ?? (groups.responseParts.some(part => part.text.trim()) ? "已回复" : "本轮已结束")
        : summarizeExecutionProcess(groups.processParts, true).title;
      if (message.complete) {
        const answer = groups.responseParts.map(part => part.text).join(" ")
          .replace(/!\[[^\]]*\]\([^)]*\)/g, "[图片]")
          .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
          .replace(/[#*_`>]+/g, "").replace(/\s+/g, " ").trim();
        if (answer) turn.answer = answer.slice(0, 180);
      }
    }
  }
  return turns;
}

/** The reading turn is the interval from its prompt to the next prompt. */
export function readingTurnIndex(tops: number[], anchor: number): number {
  let index = 0;
  for (let i = 0; i < tops.length; i++) {
    if (tops[i] > anchor) break;
    index = i;
  }
  return index;
}
