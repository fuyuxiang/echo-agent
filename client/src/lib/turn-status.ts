import type { PromptComplete, SessionStatus } from "@/lib/types";

const FAILURE_STOP_REASONS = new Set([
  "error",
  "rate_limit",
  "rate_limited",
  "refusal",
  "content_filter",
  "max_tokens",
  "max_turns",
]);

const FAILURE_CANCELLATION_CATEGORIES = new Set([
  "HookDenied",
  "max_turns_reached",
  "action_stationarity",
]);

/** Stationarity ends with end_turn. Its category still blocks successful settlement. */
export function isFailedTurn(stopReason: string, cancellationCategory?: string): boolean {
  return FAILURE_STOP_REASONS.has(stopReason)
    || FAILURE_CANCELLATION_CATEGORIES.has(cancellationCategory ?? "");
}

/** Translate a terminal protocol outcome into an honest sidebar lifecycle. */
export function terminalSessionStatus(
  outcome: Pick<PromptComplete, "stopReason" | "cancelTrigger" | "cancellationCategory">,
  requestedAction?: "pause" | "stop",
): SessionStatus {
  if (outcome.stopReason === "cancelled" && outcome.cancelTrigger === "send_now") return "working";
  if (isFailedTurn(outcome.stopReason, outcome.cancellationCategory)) return "failed";
  if (outcome.stopReason === "cancelled") {
    return outcome.cancelTrigger === "pause" || requestedAction === "pause" ? "paused" : "stopped";
  }
  return "completed";
}

export function isWaitingForUser(status: SessionStatus | undefined): boolean {
  return status === "awaiting_permission"
    || status === "awaiting_answer"
    || status === "awaiting_approval";
}

export function isAgentOwnedActiveStatus(status: SessionStatus | undefined): boolean {
  return status === "working"
    || status === "planning"
    || isWaitingForUser(status);
}
