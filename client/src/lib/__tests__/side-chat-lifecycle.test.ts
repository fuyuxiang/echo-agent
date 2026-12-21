import { beforeEach, describe, expect, it, vi } from "vitest";
import { draftAttachments, saveDraftAttachments } from "@/lib/draft-attachments";
import { beginSideChatWork, closeWorkspaceSideChat, deleteSessionWithSideChats, sideChatClosing } from "@/lib/side-chat-lifecycle";
import { getSideChatThread, sideChatDraftKey, useSessionsStore } from "@/stores/sessions-store";

const parentId = "parent";
const workspace = "/workspace";
const store = useSessionsStore.getState;

function addThread(parent: string, childId?: string) {
  if (childId) store().upsert({ sessionId: childId, cwd: workspace, title: childId });
  store().createSideChatThread(parent, { childId, draft: "侧聊草稿" });
  const thread = getSideChatThread(store().sideChats[parent])!;
  const key = sideChatDraftKey(parent, thread.id);
  saveDraftAttachments(key, ["/workspace/draft.txt"]);
  return { ...thread, key };
}

function deleteMock() {
  return vi.fn(async (id: string, cwd?: string) => { store().remove(id, cwd); });
}

beforeEach(() => {
  localStorage.clear();
  useSessionsStore.setState({
    independent: [], workspaces: [], pendingSessionPatches: {}, currentSessionId: null,
    deletingSessionIds: new Set(), deletedSessionIds: [], sideChats: {},
  });
  store().upsert({ sessionId: parentId, cwd: workspace, title: "主会话" });
});

describe("deleting a session with side chats", () => {
  it("deletes every child before the parent and clears all their draft attachments", async () => {
    const first = addThread(parentId, "first");
    const second = addThread(parentId, "second");
    const unsent = addThread(parentId);
    const unrelated = addThread("another-parent", "another-child");
    const deleteSession = deleteMock();

    await deleteSessionWithSideChats(parentId, workspace, deleteSession);

    expect(deleteSession.mock.calls).toEqual([["first", undefined], ["second", undefined], [parentId, workspace]]);
    expect(store().sideChats[parentId]).toBeUndefined();
    expect(store().independent.map(item => item.sessionId)).toEqual(["another-child"]);
    expect([first, second, unsent].map(thread => draftAttachments(thread.key))).toEqual([[], [], []]);
    expect(draftAttachments(unrelated.key)).toEqual(["/workspace/draft.txt"]);
  });

  it("keeps the parent, failed child and unsent draft available for retry", async () => {
    const first = addThread(parentId, "first");
    const second = addThread(parentId, "second");
    const unsent = addThread(parentId);
    const deleteSession = deleteMock()
      .mockImplementationOnce(async (id) => { store().remove(id); })
      .mockRejectedValueOnce(new Error("second failed"));

    await expect(deleteSessionWithSideChats(parentId, workspace, deleteSession)).rejects.toThrow("主会话已保留");
    expect(store().sideChats[parentId].threads.map(thread => thread.id)).toEqual([second.id, unsent.id]);
    expect(store().independent.map(item => item.sessionId)).toEqual(["second", parentId]);
    expect(store().deletingSessionIds.has(parentId)).toBe(false);
    expect([first, second, unsent].map(thread => draftAttachments(thread.key))).toEqual([[], ["/workspace/draft.txt"], ["/workspace/draft.txt"]]);

    await deleteSessionWithSideChats(parentId, workspace, deleteSession);

    expect(deleteSession.mock.calls.map(([id]) => id)).toEqual(["first", "second", "second", parentId]);
    expect(store().sideChats[parentId]).toBeUndefined();
    expect(draftAttachments(unsent.key)).toEqual([]);
  });

  it("waits for an in-flight child creation before deleting the parent", async () => {
    const thread = addThread(parentId);
    const finish = beginSideChatWork(thread.key);
    const deleteSession = deleteMock();
    const deleting = deleteSessionWithSideChats(parentId, workspace, deleteSession);

    expect(deleteSessionWithSideChats(parentId, workspace, deleteSession)).toBe(deleting);
    expect(sideChatClosing(parentId, thread.key)).toBe(true);
    store().createSideChatThread(parentId);
    expect(store().sideChats[parentId].threads).toHaveLength(1);
    await Promise.resolve();
    expect(deleteSession).not.toHaveBeenCalled();

    store().updateSideChatThread(parentId, thread.id, { childId: "late-child" });
    finish();
    await deleting;

    expect(deleteSession.mock.calls).toEqual([["late-child", undefined], [parentId, workspace]]);
    expect(store().sideChats[parentId]).toBeUndefined();
    expect(draftAttachments(thread.key)).toEqual([]);
  });

  it("joins a tab close that is already deleting a child", async () => {
    const thread = addThread(parentId, "child");
    const finish = beginSideChatWork(thread.key);
    const deleteSession = deleteMock();
    const closing = closeWorkspaceSideChat(parentId, thread.id, workspace, deleteSession);
    const deleting = deleteSessionWithSideChats(parentId, workspace, deleteSession);

    finish();
    await Promise.all([closing, deleting]);

    expect(deleteSession.mock.calls).toEqual([["child", workspace], [parentId, workspace]]);
  });
});
