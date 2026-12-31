import { beforeEach, expect, it, vi } from "vitest";
import { waitFor } from "@testing-library/react";
const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("../tauri-kb-reader", () => ({ isTauriAvailable: () => true }));
import { loadObservedOutputs, isTaskArtifact, indexTaskArtifacts, registerDocumentArtifact, loadTaskArtifacts, loadSessionDocumentArtifacts, authorizeDocumentArtifact, mergeTaskArtifacts } from "../artifact-catalog";
import { exportDocument, officeReceiptFromRawOutput, officeInputFromToolCall } from "../document-export";
import { collectSessionArtifacts, mergeSessionArtifacts } from "../session-artifacts";
import { projectReviewOutputs } from "../project-tasks";
import type { ChatMessage } from "@/stores/session-store";
const receipt = { path: "/synthetic/export.docx", format: "docx" as const, byteSize: 123, sha256: "a".repeat(64) };
beforeEach(() => { mocks.invoke.mockReset(); localStorage.clear(); });

it("Agent updates use validated native receipts while reads never register outputs", () => {
  const output = {type:"MCP",server_name:"echoagent-office",tool_name:"office_document_update",is_error:false,output:{OkayOutput:JSON.stringify({...receipt,revision:4})}};
  expect(officeReceiptFromRawOutput(output)).toMatchObject(receipt);
  expect(officeReceiptFromRawOutput({...output,tool_name:"office_document_read"})).toBeNull();
  expect(officeReceiptFromRawOutput({...output,is_error:true})).toBeNull();
  expect(officeInputFromToolCall({toolCallId:"u",kind:"mcp_tool",title:"use_tool",status:"completed",content:[],rawInput:{tool_name:"echoagent-office__office_document_update",tool_input:{path:receipt.path,expectedRevision:3}}})).toEqual({path:receipt.path,expectedRevision:3});
});

it("a delayed canonicalization cannot erase a newer manually exported artifact", async () => {
  let resolve!: (value: { canonicalPath: string }) => void;
  mocks.invoke.mockImplementation(() => new Promise(accept => { resolve = accept; }));
  const messages = [{ id: "m", role: "assistant", parts: [{ kind: "tool_call", toolCall: {
    toolCallId: "write", kind: "edit", title: "Write result", status: "completed",
    content: [{ type: "diff", diff: { path: "/synthetic/result.md", old: "", new: "result" } }],
  } }] }] as ChatMessage[];
  indexTaskArtifacts("s", "任务", "/synthetic", messages);
  registerDocumentArtifact(receipt, "s", "任务", "/synthetic");
  resolve({ canonicalPath: "/synthetic/result.md" });
  await waitFor(() => expect(loadTaskArtifacts().find(item => item.path === "/synthetic/result.md")?.canonicalPath).toBe("/synthetic/result.md"));
  expect(loadTaskArtifacts().map(item => item.path).sort()).toEqual(["/synthetic/export.docx", "/synthetic/result.md"]);
});

it("maps native review rows separately from verified files, including legacy entries", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  try {
    const row = { path: "/synthetic/create-report.csv", promptId: "p", size: 21, producedAt: 100, removed: false };
    mocks.invoke.mockResolvedValueOnce([
      { ...row, source: "observation", pendingVerification: false },
      { ...row, source: "receipt", pendingVerification: false, path: receipt.path },
      { ...row, path: "/synthetic/legacy.txt" },
      { ...row, source: "receipt", path: "/synthetic/deleted.txt", removed: true, size: 0 },
    ]);
    const files = await loadObservedOutputs("s");
    const [review, verified, legacy, deleted] = files;
    expect(legacy.pendingVerification).toBe(true);
    expect(deleted.verifiedOutput).toBeUndefined();
    const tasks = files.map(item => ({ ...item, sessionId:"s", sessionTitle:"任务", cwd:"/synthetic", updatedAt:1 }));
    expect(projectReviewOutputs({ id:"t", title:"任务", private:true, sessionId:"s" }, tasks, null)).toEqual([tasks[1]]);
    expect(review.pendingVerification).toBe(true);
    expect(review.verifiedOutput).toBeUndefined();
    expect(isTaskArtifact(review)).toBe(false);
    expect(verified.verifiedOutput).toBe(true);
    expect(mergeSessionArtifacts([review, verified])).toEqual([verified]);
  } finally {
    vi.unstubAllGlobals();
  }
});


it("manual exports bind the native receipt to the session and reload it from durable history", async () => {
  mocks.invoke.mockResolvedValueOnce(receipt);
  await expect(exportDocument("报告", "# 报告", "docx", "s")).resolves.toEqual(receipt);
  expect(mocks.invoke).toHaveBeenCalledWith("document_export", { request: { title: "报告", markdown: "# 报告", format: "docx" }, sessionId: "s" });
  localStorage.clear();
  mocks.invoke.mockResolvedValueOnce([{ receipt, title: "报告", createdAt: 1 }]);
  const entries = await loadSessionDocumentArtifacts("s");
  expect(mocks.invoke).toHaveBeenLastCalledWith("session_exports_list", { sessionId: "s" });
  expect(entries[0]).toMatchObject({ path: receipt.path, verifiedOutput: true, status: "completed" });
});

it("restores only the clicked native export capability and propagates invalid receipts", async () => {
  mocks.invoke.mockResolvedValueOnce([{ receipt, title: "报告", createdAt: 1 }]);
  const [artifact] = await loadSessionDocumentArtifacts("s");
  mocks.invoke.mockResolvedValueOnce(undefined);
  await authorizeDocumentArtifact("s", artifact);
  expect(mocks.invoke).toHaveBeenLastCalledWith("session_export_authorize", {sessionId: "s", path: receipt.path, sha256: receipt.sha256});
  mocks.invoke.mockRejectedValueOnce(new Error("导出文件已移动、删除或内容已变化"));
  await expect(authorizeDocumentArtifact("s", artifact)).rejects.toThrow("内容已变化");
  mocks.invoke.mockClear();
  await authorizeDocumentArtifact("s", {...artifact, kind: "edit", toolCallId: "ordinary-tool"});
  expect(mocks.invoke).not.toHaveBeenCalled();
});

it("canonical display keys preserve the exact native receipt path", async () => {
  const rawPath = "c:\\outside\\report.docx";
  const [artifact] = mergeSessionArtifacts([{id:"legacy",path:rawPath,kind:"document_export",title:"报告",toolCallId:`document-export:${receipt.sha256}`,status:"completed"}]);
  expect(artifact.path).toBe(rawPath);
  expect(artifact.id).toBe("C:/outside/report.docx");
  mocks.invoke.mockResolvedValueOnce(undefined);
  await authorizeDocumentArtifact("s", artifact);
  expect(mocks.invoke).toHaveBeenLastCalledWith("session_export_authorize", {sessionId:"s",path:rawPath,sha256:receipt.sha256});
});

it("a later Office completion for the same bytes keeps the exact native grant after replay", async () => {
  const path = "\\\\?\\C:\\Users\\Taurus\\Desktop\\report.docx";
  const native = { ...receipt, path };
  mocks.invoke.mockResolvedValueOnce([{ receipt: native, title: "报告", createdAt: 100 }]);
  const exports = await loadSessionDocumentArtifacts("s");
  const officeReceipt = { ...native, path: path.slice(4) };
  const messages: ChatMessage[] = [{ id: "assistant", role: "assistant", promptId: "turn", replayed: true, complete: true,
    parts: [{ kind: "tool_call", toolCall: { toolCallId: "create", title: "office_create", kind: "mcp_tool",
      status: "completed", completedAt: 101, officeReceipt, content: [] } }] }];
  const [output] = collectSessionArtifacts(messages, "C:\\Work", exports);
  expect(output).toMatchObject({ kind: "document_export", path, authorizationPath: path, promptId: "turn", size: receipt.byteSize });
  await authorizeDocumentArtifact("s", output);
  expect(mocks.invoke).toHaveBeenLastCalledWith("session_export_authorize", { sessionId: "s", path, sha256: receipt.sha256 });
  officeReceipt.sha256 = "b".repeat(64);
  const [changed] = collectSessionArtifacts(messages, "C:\\Work", exports);
  expect(changed).not.toHaveProperty("authorizationPath");
  mocks.invoke.mockClear();
  await authorizeDocumentArtifact("s", changed);
  expect(mocks.invoke).not.toHaveBeenCalled();
});

it("preserves the backup copy when a native receipt refers to the same file", async () => {
  const path = "/synthetic/restored-artifacts/copy/file-report.docx";
  const exported = registerDocumentArtifact({ ...receipt, path }, "s", "报告", "/missing");
  const restored = { ...exported, restoredCopy: true as const, producedAt: 0, updatedAt: 0 };
  expect(mergeTaskArtifacts([restored], [exported])[0]).toMatchObject({ path, restoredCopy: true });
  const [artifact] = mergeSessionArtifacts([restored, exported]);
  expect(artifact).toMatchObject({ path, restoredCopy: true });
  await authorizeDocumentArtifact("s", artifact);
  expect(mocks.invoke).not.toHaveBeenCalled();
});

it("reindexing old writes or deletes preserves the newer native receipt and its authorization", () => {
  registerDocumentArtifact(receipt,"s","报告","/synthetic");
  for (const kind of ["write","delete"]) {
    indexTaskArtifacts("s","报告","/synthetic",[{id:kind,role:"assistant",complete:true,completedAt:1,parts:[{kind:"tool_call",toolCall:{toolCallId:kind,kind,title:kind,status:"completed",rawInput:{path:receipt.path},content:[]}}]}]);
    expect(loadTaskArtifacts().find(item=>item.path===receipt.path)?.toolCallId).toBe(`document-export:${receipt.sha256}`);
  }
});
