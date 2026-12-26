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

  it.each(["{broken", ""])("preserves corrupt persisted state %j instead of replacing it with an empty queue", async raw => {
    localStorage.setItem("echoagent.outbox.v1", raw);
    const queue = (await import("@/stores/message-queue-store")).useMessageQueueStore;
    expect(() => queue.getState().enqueue("s1", "draft")).toThrow();
    expect(localStorage.getItem("echoagent.outbox.v1")).toBe(raw);
  });

  it("can save a draft after verifying its restored value without releasing a different unreadable key", async () => {
    const { draftAttachments, saveDraftAttachments } = await import("../draft-attachments");
    const { useStorageHealth } = await import("../durable-ui-state");
    const draftKey = "echoagent.draft-attachments.v1";
    const queueKey = "echoagent.outbox.v1";
    localStorage.setItem(draftKey, "{broken");
    localStorage.setItem(queueKey, "{broken");
    const { useMessageQueueStore } = await import("@/stores/message-queue-store");
    expect(draftAttachments("restored")).toEqual([]);
    expect(useStorageHealth.getState().errors).toHaveProperty([draftKey]);
    expect(saveDraftAttachments("other-draft", ["/work/before.png"])).toBe(false);
    expect(localStorage.getItem(draftKey)).toBe("{broken");

    localStorage.setItem(draftKey, JSON.stringify({ version: 1, data: { restored: ["/work/backup.png"] } }));
    expect(draftAttachments("restored")).toEqual(["/work/backup.png"]);
    expect(saveDraftAttachments("restored", ["/work/backup.png", "/work/after.png"])).toBe(true);
    expect(useStorageHealth.getState().errors).not.toHaveProperty([draftKey]);
    expect(JSON.parse(localStorage.getItem(draftKey)!).data).toEqual({
      restored: ["/work/backup.png", "/work/after.png"],
      "other-draft": ["/work/before.png"],
    });
    expect(() => useMessageQueueStore.getState().enqueue("restored", "queued")).toThrow();
    expect(localStorage.getItem(queueKey)).toBe("{broken");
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

  it.each(["keep", "clear"])("retries a %s draft edit without replacing attachments recovered in its scope", async action => {
    const { draftAttachments, saveDraftAttachments } = await import("../draft-attachments");
    const key = "echoagent.draft-attachments.v1";
    saveDraftAttachments("first", ["/work/old.png"]);
    const storedBeforeFailure = localStorage.getItem(key);
    const getItem = Storage.prototype.getItem;
    const failure = vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (this: Storage, name) {
      if (name === key) throw new DOMException("Unavailable", "SecurityError");
      return getItem.call(this, name);
    });
    expect(draftAttachments("first")).toEqual([]);
    expect(saveDraftAttachments("first", ["/work/staged.png"])).toBe(false);
    if (action === "clear") expect(saveDraftAttachments("first", [])).toBe(false);
    failure.mockRestore();
    expect(localStorage.getItem(key)).toBe(storedBeforeFailure);

    expect(saveDraftAttachments("second", ["/work/second.png"])).toBe(true);
    expect(draftAttachments("first")).toEqual(action === "keep"
      ? ["/work/old.png", "/work/staged.png"]
      : ["/work/old.png"]);
    expect(draftAttachments("second")).toEqual(["/work/second.png"]);
  });

  it("retries deleting only the files the draft showed before a quota failure", async () => {
    const { draftAttachments, saveDraftAttachments } = await import("../draft-attachments");
    const key = "echoagent.draft-attachments.v1";
    saveDraftAttachments("first", ["/work/remove.png", "/work/keep.png"]);
    const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("disk full"); });
    expect(saveDraftAttachments("first", ["/work/keep.png"])).toBe(false);
    write.mockRestore();
    localStorage.setItem(key, JSON.stringify({ version: 1, data: {
      first: ["/work/remove.png", "/work/keep.png", "/work/restored.png"],
    } }));

    expect(saveDraftAttachments("second", ["/work/second.png"])).toBe(true);
    expect(draftAttachments("first")).toEqual(["/work/keep.png", "/work/restored.png"]);
  });
});
