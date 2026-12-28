import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useSessionArtifactAvailability } from "../use-session-artifact-availability";
import type { SessionArtifact } from "../session-artifacts";

const output = (path: string, extra: Partial<SessionArtifact> = {}): SessionArtifact => ({
  id: path, path, kind: "edit", title: "Write", toolCallId: "write", status: "completed", ...extra,
});
const file = { exists: true, kind: "file" };
afterEach(() => vi.unstubAllGlobals());

it("distinguishes denied, missing and transient failures, then rechecks on focus", async () => {
  let online = false;
  const ipc = vi.fn(async (_command: string, { path }: { path: string }) => {
    if (online) return file;
    if (path === "deleted") return { exists: false, kind: "missing" };
    if (path === "directory") return { exists: true, kind: "directory" };
    if (path === "incomplete") return undefined;
    if (path === "blocked") throw "拒绝访问未授权的路径：blocked";
    throw new Error("offline");
  });
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke: ipc });
  const artifacts = [
    ...["deleted", "directory", "incomplete", "blocked", "offline"].map(path => output(path)),
    output("final", { explicitOutput: true }),
    output("copy", { restoredCopy: true }), output("observed", { kind: "observed_output" }),
    output("receipt", { kind: "document_export" }),
  ];
  const hidden = new Set(["temporary"]);
  const { result } = renderHook(() => useSessionArtifactAvailability(artifacts, "s", "/work", true, true, hidden));
  await waitFor(() => expect(result.current.artifacts[0]).toMatchObject({ id: "final", previewIssue: "unknown" }));
  expect(result.current.artifacts.map(a => a.id)).toEqual(["final", "copy", "observed", "receipt"]);
  expect(result.current.missingArtifactIds).toEqual(new Set(["deleted", "directory"]));
  expect(result.current.suppressedArtifactIds).toEqual(new Set(["blocked", "temporary"]));
  expect(ipc).toHaveBeenCalledTimes(6);
  online = true;
  act(() => { window.dispatchEvent(new Event("focus")); });
  await waitFor(() => expect(result.current.artifacts).toEqual(artifacts));
  expect(result.current.missingArtifactIds.size).toBe(0);
  expect(result.current.suppressedArtifactIds).toEqual(hidden);
});

it("ignores a denied check from the previous session even for the same path", async () => {
  let deny!: (error: Error) => void;
  const pending = new Promise((_, reject) => { deny = reject; });
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke: vi.fn().mockReturnValueOnce(pending).mockResolvedValue(file) });
  const artifacts = [output("/work/source.js")];
  const hidden = new Set<string>();
  const { result, rerender } = renderHook(owner => useSessionArtifactAvailability(artifacts, owner, "/work", true, true, hidden),
    { initialProps: "previous" });
  rerender("current");
  await waitFor(() => expect(result.current.artifacts).toEqual(artifacts));
  await act(async () => { deny(new Error("unauthorized path")); });
  expect(result.current.artifacts).toEqual(artifacts);
  expect(result.current.suppressedArtifactIds.size).toBe(0);
});
