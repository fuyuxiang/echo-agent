import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { startRendererHealth, useRendererRecoveryStatus, type RendererRecoveryStatus } from "../renderer-recovery";
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), isTauri: vi.fn(() => true) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
let ready: RendererRecoveryStatus;
let generation = 0;
let stop: (() => void) | undefined;
const unlisten = vi.fn();
beforeEach(() => {
  vi.useFakeTimers(); vi.clearAllMocks();
  // Each test models a later native window lifespan within this module.
  generation += 2;
  ready = { phase: "ready", attempt: 0, maxAttempts: 3, message: "", windowGeneration: generation };
  vi.mocked(isTauri).mockReturnValue(true);
  vi.mocked(listen).mockResolvedValue(unlisten);
  vi.mocked(invoke).mockResolvedValue(ready);
});
afterEach(() => { stop?.(); stop = undefined; vi.useRealTimers(); });

it("acknowledges the new document and publishes recovery without initializing or replaying agent work", async () => {
  const restored = { ...ready, phase: "restored" as const, attempt: 1, message: "界面已恢复" };
  vi.mocked(invoke).mockImplementation(async (command) => command === "desktop_recovery_status" ? ready : restored);
  const hook = renderHook(useRendererRecoveryStatus);
  await act(async () => { stop = startRendererHealth(); await vi.advanceTimersByTimeAsync(0); });
  expect(hook.result.current).toEqual(restored);
  const heartbeat = vi.mocked(invoke).mock.calls.find(([command]) => command === "desktop_renderer_heartbeat")!;
  expect(heartbeat[1]).toMatchObject({ documentId: expect.any(String), windowGeneration: ready.windowGeneration });
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(vi.mocked(invoke).mock.calls.filter(([command]) => command === "desktop_renderer_heartbeat")[1][1]).toEqual(heartbeat[1]);
  expect(vi.mocked(invoke).mock.calls.every(([command]) => command.startsWith("desktop_"))).toBe(true);
  stop?.(); stop = undefined;
  await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
  expect(unlisten).toHaveBeenCalledTimes(1);
  expect(vi.mocked(invoke).mock.calls.filter(([command]) => command === "desktop_renderer_heartbeat")).toHaveLength(2);
});

it("reacquires the window generation after replacement instead of looping on a stale receipt", async () => {
  let epoch = ready.windowGeneration;
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "desktop_recovery_status") return { ...ready, windowGeneration: epoch };
    if ((args as { windowGeneration: number }).windowGeneration !== epoch) throw new Error("stale");
    return { ...ready, windowGeneration: epoch };
  });
  await act(async () => { stop = startRendererHealth(); await vi.advanceTimersByTimeAsync(0); });
  epoch += 1;
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  expect(invoke).toHaveBeenLastCalledWith("desktop_renderer_heartbeat", expect.objectContaining({ windowGeneration: epoch }));
});

it("keeps browser previews free of native heartbeat traffic", () => {
  vi.mocked(isTauri).mockReturnValue(false);
  stop = startRendererHealth();
  expect(invoke).not.toHaveBeenCalled();
  expect(listen).not.toHaveBeenCalled();
});

it("keeps the newer window state when an earlier heartbeat receipt arrives late", async () => {
  const initial = ready;
  const recovering: RendererRecoveryStatus = { ...initial, phase: "recovering", attempt: 1, windowGeneration: initial.windowGeneration + 1 };
  let completeHeartbeat!: (status: RendererRecoveryStatus) => void;
  vi.mocked(invoke).mockImplementation(async command => command === "desktop_recovery_status"
    ? initial : new Promise(resolve => { completeHeartbeat = resolve as typeof completeHeartbeat; }));
  let emit!: (payload: RendererRecoveryStatus) => void;
  vi.mocked(listen).mockImplementation(async (event, callback) => {
    emit = payload => callback({ event, id: 1, payload } as Parameters<typeof callback>[0]);
    return unlisten;
  });
  const hook = renderHook(useRendererRecoveryStatus);
  await act(async () => { stop = startRendererHealth(); await vi.advanceTimersByTimeAsync(0); });
  expect(hook.result.current).toEqual(initial);
  act(() => emit(recovering));
  expect(hook.result.current).toEqual(recovering);
  await act(async () => completeHeartbeat(initial));
  expect(hook.result.current).toEqual(recovering);
});
