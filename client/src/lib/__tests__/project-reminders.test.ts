import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { resetOrgSessionMirror, useOrgSessionStore } from "@/stores/org-session-store";
import { useHasProjectReminders, useProjectReminderPreferences, useProjectReminders } from "../project-reminders";
import { notifyProjectSharing } from "../project-sharing";
import type { ProjectDelivery, TeamProjectSnapshot, TeamTask } from "../team-project-client";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const send = vi.fn<(command: string, args: unknown) => Promise<boolean>>();
const load = vi.fn<() => Promise<TeamProjectSnapshot>>();
const session = {
  loggedIn: true, accountId: "account", accountGeneration: 3,
  user: { id: "me", username: "me", displayName: "我", clearance: 0, role: "member" },
} as const;
function task(id: string, patch: Partial<TeamTask> = {}): TeamTask {
  return { id, title: "保密任务标题", description: "文件内容", acceptance: "", assigneeId: "me", assigneeName: "我",
    status: "pending", revision: 1, updatedAt: 0, ...patch };
}
function delivery(id: string, reviewerId: string): ProjectDelivery {
  return { id, title: "成果原件", status: "submitted", version: 1, submittedAt: 0, byteSize: 10, submitterId: "other", reviewerId };
}
let project: TeamProjectSnapshot;
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 31, 16));
  localStorage.clear();
  resetOrgSessionMirror();
  useOrgSessionStore.getState().setSession(session);
  project = {
    id: "team", role: "admin", name: "团队", goal: "", scopeId: "scope", ownerId: "me", revision: 1, updatedAt: 0,
    reviewDocuments: true, assets: [], events: [], decisions: [], tasks: [task("new")],
    members: [{ userId: "me", username: "me", displayName: "我", role: "admin", status: "active" }],
  };
  load.mockReset().mockImplementation(async () => project);
  send.mockReset().mockResolvedValue(true);
  vi.mocked(invoke).mockReset().mockImplementation(async (command, args) => {
    const { action, projectId } = args as { action?: string; projectId?: string };
    if (command === "org_project_request" && action === "list") return [
      { id: "team", revision: project.revision, role: project.role }, { id: "other", revision: 2, role: "admin" },
    ];
    if (command === "org_project_request" && action === "snapshot" && projectId === "team") return load();
    if (command === "desktop_project_remind" || command === "weixin_project_remind") return send(command, args);
    throw new Error("Unexpected call: " + command);
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
const refresh = async () => { await act(async () => notifyProjectSharing()); };
const monitor = () => renderHook(() => {
  useProjectReminders();
  return useProjectReminderPreferences("account", "team");
});
const message = (taskId: string, kind: string) => ({ taskId, kind, projectId: "team", expectedGeneration: 3 });

it("无订阅时不请求目录，监测当前账号下首个开启和最后一个关闭的项目", () => {
  const { result } = renderHook(useHasProjectReminders);
  const team = renderHook(() => useProjectReminderPreferences("account", "team"));
  const other = renderHook(() => useProjectReminderPreferences("account", "other"));
  expect(result.current).toBe(false);
  act(() => { team.result.current[1]({ wechat: true }); });
  expect(result.current).toBe(true);
  act(() => { other.result.current[1]({ desktop: true }); team.result.current[1]({ wechat: false }); });
  expect(result.current).toBe(true);
  act(() => useOrgSessionStore.getState().setSession({ ...session, accountId: "other-account", accountGeneration: 4 }));
  expect(result.current).toBe(false);
  act(() => useOrgSessionStore.getState().setSession(session));
  expect(result.current).toBe(true);
  act(() => { other.result.current[1]({ desktop: false }); });
  expect(result.current).toBe(false);
  expect(invoke).not.toHaveBeenCalled();
});

it("默认关闭，设置独立于项目、账号和渠道，禁止个人项目、退出后的旧回调保存", async () => {
  const { result } = monitor();
  await act(async () => { await vi.advanceTimersByTimeAsync(32_000); });
  expect(result.current[0]).toEqual({ desktop: false, wechat: false });
  expect(load).not.toHaveBeenCalled();
  const save = result.current[1];
  await act(async () => { expect(save({ desktop: true })).toBe(true); });
  expect(send.mock.calls).toEqual([["desktop_project_remind", message("new", "assigned")]]);
  await act(async () => { save({ wechat: true }); });
  expect(send.mock.calls[1]).toEqual(["weixin_project_remind", message("new", "assigned")]);
  expect(result.current[0]).toEqual({ desktop: true, wechat: true });
  expect(renderHook(() => useProjectReminderPreferences("account", "other")).result.current[0].desktop).toBe(false);
  expect(renderHook(() => useProjectReminderPreferences("account")).result.current[1]({ desktop: true })).toBe(false);
  await act(async () => useOrgSessionStore.getState().setSession({ ...session, accountId: "next", accountGeneration: 4 }));
  expect(result.current[0]).toEqual({ desktop: false, wechat: false });
  expect(save({ desktop: false })).toBe(false);
  expect(send).toHaveBeenCalledTimes(2);
});

it("同类事项只提醒一次，临期覆盖同时分派，验收按实际审核人过滤，不存储原文", async () => {
  project.tasks = [
    task("new"), task("second"), task("not-mine", { assigneeId: "other" }),
    task("due", { dueAt: "2027-01-01" }), task("overdue", { dueAt: "2026-12-30", status: "blocked" }),
    task("future", { status: "in_progress", dueAt: "2027-01-02" }),
    task("done", { status: "accepted", dueAt: "2026-12-31" }),
    task("wrong-reviewer", { status: "review", delivery: delivery("draft", "other") }),
    task("missing-file", { status: "review", assignmentId: "batch", reviewerId: "me" }),
    task("review", { status: "review", assignmentId: "batch", delivery: delivery("v1", "me") }),
    task("admin", { status: "review" }),
  ];
  const { result, unmount } = monitor();
  await act(async () => { result.current[1]({ desktop: true }); });
  expect(send.mock.calls).toEqual([
    ["desktop_project_remind", message("new", "assigned")],
    ["desktop_project_remind", message("due", "due")],
    ["desktop_project_remind", message("review", "review")],
  ]);
  expect(JSON.stringify(localStorage)).not.toMatch(/保密任务标题|成果原件|文件内容/);
  await refresh();
  expect(load).toHaveBeenCalledTimes(1);
  project.revision++;
  project.tasks.reverse();
  await refresh();
  expect(load).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenCalledTimes(3);
  unmount();
  monitor();
  await refresh();
  expect(send).toHaveBeenCalledTimes(3);
  project.revision++;
  project.tasks.find(item => item.id === "review")!.delivery = delivery("v2", "me");
  await refresh();
  expect(send.mock.calls.slice(3)).toEqual([["desktop_project_remind", message("review", "review")]]);
});

it("不提醒他人、只读成员、停用成员、已验收以及尚未提交的任务", async () => {
  project.role = "collaborator";
  project.tasks = [
    task("other", { assigneeId: "other", dueAt: "2026-12-31" }),
    task("review", { status: "review" }), task("review-other", { status: "review", delivery: delivery("1", "other") }),
    task("not-submitted", { status: "review", reviewerId: "me", assignmentId: "batch" }),
    task("bad-date", { status: "in_progress", dueAt: "2026-02-30" }),
    task("accepted", { status: "accepted", dueAt: "2026-12-30" }),
  ];
  const { result } = monitor();
  await act(async () => { result.current[1]({ wechat: true }); });
  project.tasks = [task("new")];
  project.role = "viewer";
  await refresh();
  project.role = "admin";
  project.members[0].status = "disabled";
  await refresh();
  expect(send).not.toHaveBeenCalled();
});

it("日期跨年后重新检查临期，修改截止日期可再提醒，移出本人队列后允许重新分派", async () => {
  project.tasks = [task("one", { status: "in_progress", dueAt: "2027-01-02" })];
  const { result } = monitor();
  await act(async () => { result.current[1]({ desktop: true }); });
  expect(send).not.toHaveBeenCalled();
  vi.setSystemTime(new Date(2027, 0, 1, 2));
  await refresh();
  expect(send.mock.calls[0]).toEqual(["desktop_project_remind", message("one", "due")]);
  project.tasks[0].dueAt = "2027-01-01";
  project.revision++;
  await refresh();
  expect(send).toHaveBeenCalledTimes(2);
  for (const assigneeId of ["other", "me"]) {
    project.tasks = [task("one", { assigneeId })];
    project.revision++;
    await refresh();
  }
  expect(send.mock.calls.slice(2)).toEqual([["desktop_project_remind", message("one", "assigned")]]);
});

it("读取期间关闭或切换组织身份后，丢弃已失效的快照", async () => {
  let resolve!: (value: TeamProjectSnapshot) => void;
  load.mockImplementation(() => new Promise(done => { resolve = done; }));
  const { result } = monitor();
  await act(async () => { result.current[1]({ desktop: true }); });
  await act(async () => { result.current[1]({ desktop: false }); resolve(project); });
  await act(async () => { result.current[1]({ wechat: true }); });
  await act(async () => { useOrgSessionStore.getState().clearSession(); resolve(project); });
  expect(send).not.toHaveBeenCalled();
});

it("桌面提醒尚未返回时遇到新版本，待成功后去重，微信失败单独重试", async () => {
  let finish!: (value: boolean) => void;
  send.mockImplementationOnce(() => new Promise(done => { finish = done; })).mockRejectedValueOnce(new Error("离线"));
  const { result } = monitor();
  await act(async () => { result.current[1]({ desktop: true, wechat: true }); });
  project.revision++;
  await refresh();
  expect(send).toHaveBeenCalledTimes(1);
  await act(async () => finish(true));
  await act(async () => { await vi.advanceTimersByTimeAsync(72_000); });
  expect(send.mock.calls.map(([channel]) => channel)).toEqual([
    "desktop_project_remind", "weixin_project_remind", "weixin_project_remind",
  ]);
});

it("窗口隐藏期间只低频刷新项目清单，关闭提醒后停止", async () => {
  vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  const { result } = monitor();
  await act(async () => { result.current[1]({ desktop: true }); });
  project.tasks.push(task("next"));
  project.revision++;
  await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
  expect(send.mock.calls[1]).toEqual(["desktop_project_remind", message("next", "assigned")]);
  await act(async () => { result.current[1]({ desktop: false }); });
  const calls = vi.mocked(invoke).mock.calls.length;
  await act(async () => { await vi.advanceTimersByTimeAsync(240_000); });
  expect(invoke).toHaveBeenCalledTimes(calls);
});

it("窗口隐藏时首次目录读取失败，联网后仍可接收个人提醒", async () => {
  vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  const pref = renderHook(() => useProjectReminderPreferences("account", "team"));
  act(() => { pref.result.current[1]({ desktop: true }); });
  vi.mocked(invoke).mockRejectedValueOnce(new Error("offline"));
  monitor();
  await act(async () => {});
  expect(load).not.toHaveBeenCalled();
  await act(async () => { window.dispatchEvent(new Event("online")); });
  expect(send.mock.calls).toEqual([["desktop_project_remind", message("new", "assigned")]]);
});
