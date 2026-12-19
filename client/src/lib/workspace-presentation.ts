const STORAGE_KEY = "echoagent.workspace-presentation.v1";
const SESSION_LIMIT = 50;
const memory = new Map<string, Record<string, unknown>>();
const pendingWrites = new Set<string>();

export function workspacePresentationKey(sessionId?: string | null, cwd?: string): string | undefined {
  return sessionId ? JSON.stringify([sessionId, cwd ?? ""]) : undefined;
}

function read(): Record<string, Record<string, unknown>> | undefined {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}");
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, Record<string, unknown>>;
  } catch { /* Private webviews may have storage disabled. */ }
  return undefined;
}

export function getWorkspacePresentation<T>(owner: string | undefined, field: string): T | undefined {
  if (!owner) return undefined;
  const stored = read();
  return (stored && !pendingWrites.has(owner) ? stored[owner] : memory.get(owner))?.[field] as T | undefined;
}

export function saveWorkspacePresentation(owner: string | undefined, field: string, value: unknown): void {
  if (!owner) return;
  const stored = read();
  const current = stored && !pendingWrites.has(owner) ? stored[owner] : memory.get(owner);
  if (JSON.stringify(current?.[field]) === JSON.stringify(value)) return;
  const next = { ...current, [field]: value };
  memory.delete(owner);
  memory.set(owner, next);
  if (memory.size > SESSION_LIMIT) {
    const oldest = memory.keys().next().value!;
    memory.delete(oldest);
    pendingWrites.delete(oldest);
  }
  try {
    const entries = Object.entries(stored ?? {}).filter(([key]) => key !== owner);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries([...entries, [owner, next]].slice(-SESSION_LIMIT))));
    pendingWrites.delete(owner);
  } catch { pendingWrites.add(owner); }
}

export function clearWorkspaceWebTabs(): void {
  const owners = new Set([...Object.keys(read() ?? {}), ...memory.keys()]);
  for (const owner of owners) {
    const pages = getWorkspacePresentation<{ path?: string }[]>(owner, "browserPages");
    if (Array.isArray(pages)) saveWorkspacePresentation(owner, "browserPages", pages.filter(page => page?.path));
    const selected = getWorkspacePresentation<string>(owner, "browserSelected");
    if (typeof selected === "string" && selected.startsWith("url:")) saveWorkspacePresentation(owner, "browserSelected", undefined);
    const order = getWorkspacePresentation<string[]>(owner, "tabOrder");
    if (Array.isArray(order)) saveWorkspacePresentation(owner, "tabOrder", order.filter(key => typeof key === "string" && !key.startsWith("url:")));
  }
}

export function legacyWorkspaceSideChats(): Record<string, { childId?: string; draft?: string }> {
  const chats = new Map<string, { childId?: string; draft?: string }>();
  for (const [owner, record] of Object.entries(read() ?? {})) {
    try {
      const key: unknown = JSON.parse(owner);
      const parent = Array.isArray(key) ? key[0] : undefined;
      if (typeof parent !== "string" || !parent || !record) continue;
      const childId = typeof record.sideChatId === "string" ? record.sideChatId : undefined;
      const draft = typeof record.sideChatDraft === "string" ? record.sideChatDraft : undefined;
      if (childId || draft) chats.set(parent, { childId, draft });
    } catch { /* Ignore malformed legacy presentation keys. */ }
  }
  return Object.fromEntries(chats);
}

export function legacyOpenSideChatTabs(): Map<string, Set<string>> {
  const byParent = new Map<string, Set<string>>();
  for (const [owner, record] of Object.entries(read() ?? {})) {
    try {
      const key: unknown = JSON.parse(owner);
      const parent = Array.isArray(key) ? key[0] : undefined;
      if (typeof parent !== "string" || !Array.isArray(record?.tabs)) continue;
      const tabs = byParent.get(parent) ?? new Set<string>();
      for (const tab of record.tabs) {
        if (tab?.viewWhenActive === "sideChat" && typeof tab.id === "string") tabs.add(tab.id);
      }
      byParent.set(parent, tabs);
    } catch { /* Ignore malformed presentation keys. */ }
  }
  return byParent;
}

export function clearLegacyWorkspaceSideChats(): void {
  const stored = read();
  if (!stored) return;
  for (const presentation of Object.values(stored)) {
    if (!presentation || typeof presentation !== "object") continue;
    delete presentation.sideChatId;
    delete presentation.sideChatDraft;
  }
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(stored)); }
  catch { /* The migrated copy is already durable. */ }
}
