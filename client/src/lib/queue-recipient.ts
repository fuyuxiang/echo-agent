/** The native revision covers the running client, provider configuration,
 * organization account generation and model policy. Never store credentials. */
export interface QueueRecipient {
  modelId: string;
  authority: string;
  boundary: number;
}

export const QUEUE_RECIPIENT_CHANGED = "已暂停自动续发。模型、账号或授权已变化，请核对附件及接收方后手动恢复。";

type Resolver = (sessionId: string) => QueueRecipient | undefined;
let resolve: Resolver | undefined;
const revoked = new WeakSet<QueueRecipient>();

/** Owned by the desktop shell. Read the live catalog, including background
 * sessions, at the instant the user queues or explicitly resumes a message. */
export function bindQueueRecipients(resolver: Resolver) {
  resolve = resolver;
  return () => { if (resolve === resolver) resolve = undefined; };
}

export function queueRecipient(sessionId: string) {
  return resolve?.(sessionId);
}

export function queueRecipientUnavailable(sessionId: string) {
  return !!resolve && !resolve(sessionId);
}

export function recipientMatches(sessionId: string, expected?: QueueRecipient) {
  const current = queueRecipient(sessionId);
  if (!expected || typeof expected !== "object" || revoked.has(expected)) return false;
  if (current && expected.modelId === current.modelId && expected.authority === current.authority
    && expected.boundary === current.boundary) return true;
  // Pin a loss of authority even when A is restored before preparation ends.
  revoked.add(expected);
  return false;
}
