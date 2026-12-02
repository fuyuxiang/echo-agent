import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

beforeEach(() => { localStorage.clear(); vi.resetModules(); });
afterEach(() => vi.restoreAllMocks());

describe("draft and outbox recovery", () => {
  it.each(["sending", "accepted"])("restores text, attachments and queue order; %s prompts stay uncertain", async status => {
    const { useMessageQueueStore } = await import("@/stores/message-queue-store");
    const { useSessionsStore } = await import("@/stores/sessions-store");
    const { saveDraftAttachments } = await import("../draft-attachments");
    useSessionsStore.getState().setDraft("s1", "尚未发送的长需求");
    saveDraftAttachments("s1", ["/work/image.png"]);
    const id = useMessageQueueStore.getState().enqueue("s1", "修改文件", ["/work/a.txt"]);
    useMessageQueueStore.getState().enqueue("s1", "核对结果");
    useMessageQueueStore.getState().claimById("s1", id, "prompt-1");
    if (status === "accepted") useMessageQueueStore.getState().acknowledgePrompt("s1", "prompt-1");
    vi.resetModules();
    const recovered = (await import("@/stores/message-queue-store")).useMessageQueueStore;
    expect((await import("@/stores/sessions-store")).useSessionsStore.getState().drafts.s1).toBe("尚未发送的长需求");
    expect((await import("../draft-attachments")).draftAttachments("s1")).toEqual(["/work/image.png"]);
    expect(recovered.getState().getQueue("s1")).toMatchObject([
      { id, status: "paused", recovery: "uncertain", promptId: "prompt-1", attachments: ["/work/a.txt"] },
      { status: "paused", recovery: "queued", text: "核对结果" },
    ]);
    expect(recovered.getState().claimNext("s1", "new")).toBeNull();
    expect(recovered.getState().settleSending("s1", "consume", "other-prompt")).toBeNull();
    recovered.getState().settleSending("s1", "consume", "prompt-1");
    expect(recovered.getState().getQueue("s1").map((item) => item.text)).toEqual(["核对结果"]);
  });

  it("rejects enqueue/admission on storage failure without consuming the draft", async () => {
    const { useMessageQueueStore: queue } = await import("@/stores/message-queue-store");
    queue.getState().enqueue("s1", "already saved");
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new DOMException("Full", "QuotaExceededError"); });
    expect(() => queue.getState().enqueue("s1", "new input")).toThrow("队列未能保存");
    expect(queue.getState().claimNext("s1", "prompt")).toBeNull();
    expect(queue.getState().getQueue("s1")).toMatchObject([{ status: "queued", text: "already saved" }]);
    expect(Object.keys((await import("../durable-ui-state")).useStorageHealth.getState().errors)).toContain("echoagent.outbox.v1");
  });

  it("restores a historical edit with its original destination and transfers it only after the branch exists", async () => {
    const { useMessageQueueStore } = await import("@/stores/message-queue-store");
    const edit = { requestId: "new-session", targetPromptIndex: 1, sourcePromptId: "original-prompt" };
    const id = useMessageQueueStore.getState().enqueue("source", "edited", ["/work/a.txt"], undefined, "paused", edit);
    vi.resetModules();
    const recovered = (await import("@/stores/message-queue-store")).useMessageQueueStore.getState();
    expect(recovered.getQueue("source")).toMatchObject([{ id, status: "paused", recovery: "queued", pendingConversationEdit: edit }]);
    expect(recovered.setStatus("source", id, "queued")).toBe(false);
    expect(recovered.claimById("source", id, "prompt", "paused")).toBeNull();
    expect(recovered.moveConversationEdit("source", "other-session", id)).toBe(false);
    const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("disk full"); });
    expect(recovered.moveConversationEdit("source", "new-session", id)).toBe(false);
    expect(recovered.getQueue("source")).toHaveLength(1);
    expect(recovered.getQueue("new-session")).toEqual([]);
    write.mockRestore();
    expect(recovered.moveConversationEdit("source", "new-session", id)).toBe(true);
    vi.resetModules();
    const afterMove = (await import("@/stores/message-queue-store")).useMessageQueueStore.getState();
    expect(afterMove.getQueue("source")).toEqual([]);
    const [item] = afterMove.getQueue("new-session");
    expect(item).toMatchObject({ id, text: "edited", attachments: ["/work/a.txt"], status: "paused" });
    expect(item.pendingConversationEdit).toBeUndefined();
  });

  it("recovers same-conversation edits without adding them to automatic follow-ups", async () => {
    const { useMessageQueueStore } = await import("@/stores/message-queue-store");
    const draft = useMessageQueueStore.getState();
    const editTarget = { targetPromptIndex: 1, sourcePromptId: "original" };
    const id = draft.enqueue("s1", "edited", [], undefined, "paused", undefined, editTarget);
    expect(draft.setStatus("s1", id, "queued")).toBe(false);
    expect(draft.claimNext("s1", "automatic")).toBeNull();
    expect(draft.claimById("s1", id, "edit", "paused")).toMatchObject({ editTarget });
    vi.resetModules();
    const recovered = (await import("@/stores/message-queue-store")).useMessageQueueStore.getState();
    expect(recovered.getQueue("s1")).toMatchObject([{ id, editTarget, status: "paused", recovery: "uncertain" }]);
    expect(recovered.claimById("s1", id, "retry", "paused")).toBeNull();
    expect(recovered.settleSending("s1", "consume", "edit")).toMatchObject({ id });
  });

  it("preserves corrupt persisted state instead of replacing it with an empty queue", async () => {
    const raw = "{broken";
    localStorage.setItem("echoagent.outbox.v1", raw);
    const queue = (await import("@/stores/message-queue-store")).useMessageQueueStore;
    expect(() => queue.getState().enqueue("s1", "draft")).toThrow();
    expect(localStorage.getItem("echoagent.outbox.v1")).toBe(raw);
  });

  it("does not acknowledge queue edits, deletion, reordering or resume that failed to persist", async () => {
    const queue = (await import("@/stores/message-queue-store")).useMessageQueueStore;
    const first = queue.getState().enqueue("s1", "first");
    queue.getState().enqueue("s1", "second");
    queue.getState().setStatus("s1", first, "paused");
    const saved = queue.getState().getQueue("s1");
    const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("disk full"); });
    expect(queue.getState().update("s1", first, "edited")).toBe(false);
    expect(queue.getState().remove("s1", first)).toBe(false);
    expect(queue.getState().reorder("s1", 0, 1)).toBe(false);
    expect(queue.getState().setStatus("s1", first, "queued")).toBe(false);
    expect(queue.getState().getQueue("s1")).toEqual(saved);
    write.mockRestore();
    expect(queue.getState().update("s1", first, "edited")).toBe(true);
    vi.resetModules();
    const recovered = (await import("@/stores/message-queue-store")).useMessageQueueStore;
    expect(recovered.getState().getQueue("s1").map((item) => item.text)).toEqual(["edited", "second"]);
  });

  it("keeps attachment edits available when disk persistence fails and retries later", async () => {
    const { draftAttachments, saveDraftAttachments } = await import("../draft-attachments");
    saveDraftAttachments("s1", ["/work/old.png"]);
    const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new DOMException("Full", "QuotaExceededError"); });
    saveDraftAttachments("s1", ["/work/new.png"]);
    expect(draftAttachments("s1")).toEqual(["/work/new.png"]);
    write.mockRestore();
    saveDraftAttachments("s1", ["/work/new.png"]);
    vi.resetModules();
    expect((await import("../draft-attachments")).draftAttachments("s1")).toEqual(["/work/new.png"]);
  });
});
