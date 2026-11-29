// @vitest-environment node
import { invoke } from "@tauri-apps/api/core";
import { expect, it, vi } from "vitest";
import {
  orgFetchDocument, orgImportDocumentFolders, orgNewDocumentVersion, orgPreviewDocument,
  orgQaFeedback, orgSubmitDocument, orgSubmitSkill,
} from "../org-client";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn().mockResolvedValue(undefined) }));

it("forwards the pinned organization generation in document, Skill, and feedback IPC", async () => {
  await orgPreviewDocument("doc", false, "txt", "note.txt", 0);
  await orgQaFeedback("qa", "helpful", 0);
  await orgSubmitDocument("/workspace/note.txt", "scope", undefined, undefined, "folder", 0);
  await orgNewDocumentVersion("doc", "/workspace/new.txt", 0);
  await orgImportDocumentFolders("scope", ["notes"], null, 0);
  await orgSubmitSkill("/workspace/skill.zip", "scope", undefined, 0);
  expect(vi.mocked(invoke).mock.calls).toEqual([
    ["org_preview_document", { resourceId: "doc", submission: false, sourceType: "txt", fileName: "note.txt", expectedGeneration: 0 }],
    ["org_qa_feedback", { qaEventId: "qa", feedback: "helpful", expectedGeneration: 0 }],
    ["org_submit_document", { filePath: "/workspace/note.txt", scopeId: "scope", title: null, tags: null, folderId: "folder", expectedGeneration: 0 }],
    ["org_new_document_version", { docId: "doc", filePath: "/workspace/new.txt", expectedGeneration: 0 }],
    ["org_import_document_folders", { scopeId: "scope", paths: ["notes"], parentFolderId: null, expectedGeneration: 0 }],
    ["org_submit_skill", { filePath: "/workspace/skill.zip", scopeId: "scope", version: null, expectedGeneration: 0 }],
  ]);
});

it("pins both account identity and login generation for actions on a knowledge result", async () => {
  vi.mocked(invoke).mockClear();
  await orgFetchDocument("doc", 3, undefined, 7, "origin-account");
  await orgQaFeedback("qa", "helpful", 7, "origin-account");
  expect(vi.mocked(invoke).mock.calls).toEqual([
    ["org_fetch_document", { docId: "doc", page: 3, range: null, expectedGeneration: 7, expectedAccountId: "origin-account" }],
    ["org_qa_feedback", { qaEventId: "qa", feedback: "helpful", expectedGeneration: 7, expectedAccountId: "origin-account" }],
  ]);
});
