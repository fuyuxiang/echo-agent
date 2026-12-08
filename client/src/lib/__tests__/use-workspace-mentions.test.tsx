import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { useWorkspaceMentions } from "../use-workspace-mentions";
import { buildFileIndex, type FileIndexResult } from "@/lib/file-index";

vi.mock("@/lib/tauri-kb-reader", () => ({ isTauriAvailable: () => true }));
vi.mock("@/lib/file-index", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/file-index")>(),
  buildFileIndex: vi.fn(),
}));

beforeEach(() => {
  vi.mocked(buildFileIndex).mockReset().mockResolvedValue({ paths: ["note.md"], truncated: false, unreadable: false });
});

it("ordinary drafts do not scan a workspace; requesting mentions loads candidates", async () => {
  const view = renderHook(({ enabled }) => useWorkspaceMentions("/original", enabled), { initialProps: { enabled: false } });
  expect(buildFileIndex).not.toHaveBeenCalled();
  view.rerender({ enabled: true });
  await waitFor(() => expect(view.result.current).toEqual({ filePaths: ["note.md"], loading: false }));
  expect(buildFileIndex).toHaveBeenCalledWith("/original", expect.any(Object));
  view.rerender({ enabled: false });
  expect(view.result.current).toEqual({ filePaths: [], loading: false });
});

it("keeps the loading state while files arrive and clears it after the final batch", async () => {
  let report!: (paths: string[]) => void;
  let finish!: (value: FileIndexResult) => void;
  vi.mocked(buildFileIndex).mockImplementationOnce((_root, options) => {
    report = options!.onProgress!;
    return new Promise((resolve) => { finish = resolve; });
  });
  const view = renderHook(() => useWorkspaceMentions("/original"));
  expect(view.result.current).toEqual({ filePaths: [], loading: true });
  act(() => report(["root.md"]));
  expect(view.result.current).toEqual({ filePaths: ["root.md"], loading: true });
  await act(async () => finish({ paths: ["nested/note.md", "root.md"], truncated: false, unreadable: false }));
  expect(view.result.current).toEqual({ filePaths: ["nested/note.md", "root.md"], loading: false });
});

it("a previous folder's late index cannot leak into another task", async () => {
  let finish!: (value: FileIndexResult) => void;
  vi.mocked(buildFileIndex).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const view = renderHook(({ cwd }) => useWorkspaceMentions(cwd), { initialProps: { cwd: "/first" } });
  view.rerender({ cwd: "/second" });
  await waitFor(() => expect(view.result.current).toEqual({ filePaths: ["note.md"], loading: false }));
  await act(async () => finish({ paths: ["first-only.md"], truncated: false, unreadable: false }));
  expect(view.result.current).toEqual({ filePaths: ["note.md"], loading: false });
});

it("retains matchable files and reports that the index is incomplete", async () => {
  vi.mocked(buildFileIndex).mockResolvedValueOnce({ paths: ["note.md"], truncated: false, unreadable: true });
  const view = renderHook(() => useWorkspaceMentions("/workspace"));
  await waitFor(() => expect(view.result.current).toEqual({
    filePaths: ["note.md"], loading: false, notice: "部分目录或文件无法读取。",
  }));
});
