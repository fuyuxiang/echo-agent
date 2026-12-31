import { beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import {
  claimTeamExecution, preflightProjectWorkspace, startTeamExecutionOnce, UnconfirmedExecution,
} from "../project-execution";
import { taskExecutionReserved } from "@/components/ProjectTaskContext";
import type { TeamProjectSnapshot, TeamTask } from "../team-project-client";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
const call = vi.mocked(invoke);
const identity = { expectedGeneration: 4, assertCurrent: vi.fn() };
const payload = { expectedRevision: 2, sessionId: "local" };
const lease = { sessionId: "local", actorId: "me", expiresAt: Date.now() + 60_000 };
const task = { id: "work", assigneeId: "me", status: "in_progress", revision: 3, executionBusy: true, activeExecution: lease } as TeamTask;
const snapshot = { id: "team", tasks: [task], role: "admin", executionLeases: true } as TeamProjectSnapshot;
const claim = () => claimTeamExecution("team", "work", "me", payload, identity);

beforeEach(() => {
  call.mockReset();
  identity.assertCurrent.mockReset();
});

it("preflights explicit and independently allocated workspaces without creating a session", async () => {
  call.mockResolvedValueOnce(undefined).mockRejectedValueOnce("与项目「123」的工作目录重叠");
  await preflightProjectWorkspace("local", null);
  expect(call).toHaveBeenCalledWith("projects_preflight_workspace", { projectId: "local", cwd: null });
  await expect(preflightProjectWorkspace("local", "/old")).rejects.toThrow("123");
  expect(call).toHaveBeenLastCalledWith("projects_preflight_workspace", { projectId: "local", cwd: "/old" });
  expect(call).toHaveBeenCalledTimes(2);
});

it("allows one active launch per task and releases the lock on failure", async () => {
  let release!: () => void;
  const start = vi.fn(() => new Promise<string>(resolve => { release = () => resolve("result"); }));
  const first = startTeamExecutionOnce("org", "team", "work", start);
  await expect(startTeamExecutionOnce("org", "team", "work", start)).rejects.toThrow("正在启动");
  expect(start).toHaveBeenCalledOnce();
  expect(await startTeamExecutionOnce("org", "other", "work", async () => "other")).toBe("other");
  release();
  expect(await first).toBe("result");
  await expect(startTeamExecutionOnce("org", "team", "work", async () => { throw new Error("fail"); })).rejects.toThrow("fail");
  expect(await startTeamExecutionOnce("org", "team", "work", async () => "retry")).toBe("retry");
});

it("checks the exact live claim after a lost reply without creating another session or replaying a send", async () => {
  call.mockRejectedValueOnce("network timeout").mockResolvedValueOnce(snapshot);
  expect(await claim()).toEqual(snapshot);
  expect(call.mock.calls.map(([, args]) => (args as { action: string }).action)).toEqual(["claimTask", "snapshot"]);
  expect(call).toHaveBeenNthCalledWith(1, "org_project_request", expect.objectContaining({
    resourceId: "work", body: payload, expectedGeneration: 4,
  }));
});

it("checks local reading before claiming and never puts paths or names on the wire", async () => {
  const chatFileInputs = [{messageId:"m", fileId:"f", revision:1}];
  const input = {...payload, chatFileInputs};
  const check = { sessionId:"local", local:["/private/secret.txt"], chat:["群文件.pdf"] };
  const launch = () => claimTeamExecution("team", "work", "me", input, identity, check);
  call.mockRejectedValueOnce("文档阅读已关闭");
  await expect(launch()).rejects.toThrow("文档阅读已关闭");
  expect(call.mock.calls).toEqual([["org_preflight_task_documents", {
    sessionId:"local", expectedGeneration:4, names:["secret.txt", "群文件.pdf"], full:false
  }]]);
  call.mockResolvedValueOnce(undefined).mockResolvedValueOnce(snapshot);
  expect(await launch()).toEqual(snapshot);
  expect(call.mock.lastCall).toEqual(["org_project_request", expect.objectContaining({action:"claimTask", body:input})]);
  expect(JSON.stringify(call.mock.lastCall)).not.toMatch(/secret|群文件/);
  await expect(claimTeamExecution("team", "work", "me", input, identity)).rejects.toThrow("清单");
  expect(call).toHaveBeenCalledTimes(3);
});

it("stops before claiming if the organization changes during preflight", async () => {
  call.mockImplementationOnce(async () => {
    identity.assertCurrent.mockImplementationOnce(() => { throw new Error("已切换组织"); });
  });
  await expect(claimTeamExecution("team","work","me",payload,identity,
    {sessionId:"local", local:["C:\\docs\\test.txt"],chat:[]})).rejects.toThrow("已切换组织");
  expect(call).toHaveBeenCalledTimes(1);
  expect(call.mock.calls[0][1]).toMatchObject({names:["test.txt"]});
});

it("keeps an unresolved claim for manual recovery instead of sending again", async () => {
  call.mockRejectedValueOnce("连接中断").mockRejectedValueOnce("offline");
  await expect(claim()).rejects.toBeInstanceOf(UnconfirmedExecution);
  call.mockRejectedValueOnce("offline").mockResolvedValueOnce({
    ...snapshot, tasks: [{ ...task, activeExecution: { ...lease, runId: "already-started" } }],
  });
  await expect(claim()).rejects.toBeInstanceOf(UnconfirmedExecution);
  call.mockRejectedValueOnce("offline").mockResolvedValueOnce({ ...snapshot, tasks: [{ ...task, activeExecution: undefined }] });
  await expect(claim()).rejects.toBeInstanceOf(UnconfirmedExecution);
});

it("never takes over another session or continues with a stale lease", async () => {
  for (const change of [{ sessionId: "other" }, { actorId: "other" }, { expiresAt: 1 }]) {
    call.mockRejectedValueOnce("timeout").mockResolvedValueOnce({
      ...snapshot, tasks: [{ ...task, activeExecution: { ...lease, ...change } }],
    });
    await expect(claim()).rejects.toThrow();
  }
  call.mockRejectedValueOnce("已有成果等待审核");
  await expect(claim()).rejects.toThrow("已有成果等待审核");
  expect(call).toHaveBeenCalledTimes(7);
});

it("never reconciles a lost receipt with a replacement organization", async () => {
  call.mockImplementationOnce(async () => {
    identity.assertCurrent.mockImplementationOnce(() => { throw new Error("已切换组织"); });
    throw new Error("timeout");
  });
  await expect(claim()).rejects.toBeInstanceOf(UnconfirmedExecution);
  expect(call).toHaveBeenCalledOnce();
});

it("does not block recovery on an expired running record", () => {
  const row = { ...task, executionBusy: undefined, activeExecution: undefined };
  const run = { taskId: "work", status: "running" } as const;
  expect(taskExecutionReserved({ ...snapshot, runs: [run] } as TeamProjectSnapshot, row)).toBe(true);
  expect(taskExecutionReserved({ ...snapshot, runs: [{ ...run, executionExpired: true }] } as TeamProjectSnapshot, row)).toBe(false);
});
