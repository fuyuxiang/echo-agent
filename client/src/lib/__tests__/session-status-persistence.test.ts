import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import { invoke } from "@tauri-apps/api/core";
import {
  discardSessionStatus,
  onSessionStatusPersistenceIssue,
  persistSessionStatus,
  resetSessionStatusPersistenceForTests,
  retryPendingSessionStatuses,
} from "../session-status-persistence";

describe("session status persistence", () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.mocked(invoke).mockReset();
    vi.useFakeTimers();
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    resetSessionStatusPersistenceForTests();
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      value: {},
      configurable: true,
    });
  });
  afterEach(() => {
    resetSessionStatusPersistenceForTests();
    warnSpy.mockRestore();
    vi.useRealTimers();
    delete (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  });

  it("sends the lifecycle state and monotonic observation time to native storage", () => {
    vi.mocked(invoke).mockResolvedValue(undefined);
    persistSessionStatus("session-1", "awaiting_answer", "2026-09-14T08:00:00.001Z");

    expect(invoke).toHaveBeenCalledWith("agent_set_session_status", {
      sessionId: "session-1",
      status: "awaiting_answer",
      updatedAt: "2026-09-14T08:00:00.001Z",
    });
  });

  it("automatically retries transient failures and surfaces exhaustion", async () => {
    const listener = vi.fn();
    onSessionStatusPersistenceIssue(listener);
    vi.mocked(invoke).mockRejectedValue(new Error("disk busy"));

    persistSessionStatus("session-1", "failed", "2026-09-14T08:00:00.002Z");
    await vi.runAllTimersAsync();

    expect(invoke).toHaveBeenCalledTimes(3);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: "session-1",
      status: "failed",
      pendingCount: 1,
    }));
  });

  it("keeps only the newest transition while an older IPC write is in flight", async () => {
    let finishFirst!: () => void;
    vi.mocked(invoke)
      .mockImplementationOnce(() => new Promise<void>((resolve) => { finishFirst = resolve; }))
      .mockResolvedValue(undefined);

    persistSessionStatus("session-1", "working", "2026-09-14T08:00:00.001Z");
    persistSessionStatus("session-1", "completed", "2026-09-14T08:00:00.002Z");
    finishFirst();
    await vi.runAllTimersAsync();

    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke).toHaveBeenLastCalledWith("agent_set_session_status", {
      sessionId: "session-1",
      status: "completed",
      updatedAt: "2026-09-14T08:00:00.002Z",
    });
  });

  it("allows the user to retry an exhausted durable write", async () => {
    vi.mocked(invoke).mockRejectedValue(new Error("read only"));
    persistSessionStatus("session-1", "paused", "2026-09-14T08:00:00.003Z");
    await vi.runAllTimersAsync();
    expect(invoke).toHaveBeenCalledTimes(3);

    vi.mocked(invoke).mockResolvedValue(undefined);
    expect(retryPendingSessionStatuses()).toBe(1);
    await vi.runAllTimersAsync();
    expect(invoke).toHaveBeenCalledTimes(4);
    expect(retryPendingSessionStatuses()).toBe(0);
  });

  it("cancels delayed retries after deletion without alerting the user", async () => {
    const listener = vi.fn();
    onSessionStatusPersistenceIssue(listener);
    vi.mocked(invoke).mockRejectedValue(new Error("unbound"));
    persistSessionStatus("deleted", "completed", "2026-09-14T08:00:00Z");
    await vi.advanceTimersByTimeAsync(250);
    expect(invoke).toHaveBeenCalledTimes(2);
    discardSessionStatus("deleted");
    expect(vi.getTimerCount()).toBe(0);
    await vi.runAllTimersAsync();
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(listener).not.toHaveBeenCalled();
    expect(retryPendingSessionStatuses()).toBe(0);
  });

  it.each(["success", "failure"])("ignores a late %s even if an id was reused", async result => {
    const listener = vi.fn();
    onSessionStatusPersistenceIssue(listener);
    let finish!: () => void;
    vi.mocked(invoke)
      .mockImplementationOnce(() => new Promise<void>((resolve, reject) => {
        finish = () => result === "success" ? resolve() : reject(new Error("unbound"));
      }))
      .mockRejectedValue(new Error("disk busy"));
    persistSessionStatus("same", "working", "2026-09-14T08:00:00Z");
    discardSessionStatus("same");
    persistSessionStatus("same", "paused", "2026-09-14T08:01:00Z");
    finish();
    await vi.runAllTimersAsync();
    expect(invoke).toHaveBeenCalledTimes(4);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(expect.objectContaining({ status: "paused", pendingCount: 1 }));
  });

  it("counts and manually retries only failures, leaving other writes on their own schedules", async () => {
    const listener = vi.fn();
    onSessionStatusPersistenceIssue(listener);
    vi.mocked(invoke).mockRejectedValue(new Error("disk busy"));
    persistSessionStatus("failed", "completed", "2026-09-14T08:00:00Z");
    await vi.advanceTimersByTimeAsync(1200);
    persistSessionStatus("delayed", "working", "2026-09-14T08:00:00Z");
    await vi.advanceTimersByTimeAsync(50);
    expect(listener).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "failed", pendingCount: 1 }));
    vi.mocked(invoke).mockClear().mockResolvedValue(undefined);
    expect(retryPendingSessionStatuses()).toBe(1);
    expect(retryPendingSessionStatuses()).toBe(0);
    expect(listener).toHaveBeenLastCalledWith(null);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenLastCalledWith("agent_set_session_status", expect.objectContaining({ sessionId: "failed" }));
    await vi.runAllTimersAsync();
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke).toHaveBeenLastCalledWith("agent_set_session_status", expect.objectContaining({ sessionId: "delayed" }));
  });

  it("updates the outstanding failures after deletion and clears them on a newer transition", async () => {
    const listener = vi.fn();
    onSessionStatusPersistenceIssue(listener);
    vi.mocked(invoke).mockRejectedValue(new Error("disk busy"));
    for (const id of ["deleted", "kept"]) {
      persistSessionStatus(id, "working", "2026-09-14T08:00:00Z");
    }
    await vi.runAllTimersAsync();
    expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ pendingCount: 2 }));
    discardSessionStatus("deleted");
    expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: "kept", pendingCount: 1 }));
    vi.mocked(invoke).mockResolvedValue(undefined);
    persistSessionStatus("kept", "completed", "2026-09-14T08:01:00Z");
    await vi.runAllTimersAsync();
    expect(listener).toHaveBeenLastCalledWith(null);
    expect(retryPendingSessionStatuses()).toBe(0);
  });
});
