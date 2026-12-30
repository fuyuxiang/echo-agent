import { invoke } from "@tauri-apps/api/core";
import { expect, it, vi } from "vitest";
import { orgArchiveDocument, orgListDocuments, orgPublishDocument, orgRemoveOwnSubmission, orgDocumentSubmissionsMinePage } from "../org-client";
vi.mock("@tauri-apps/api/core", () => ({invoke:vi.fn()}));
it("列表、撤回、归档和发布都绑定原生账号，兼容未传版本的旧入口", async () => {
  await orgListDocuments("personal","周报",1,20,7);
  await orgDocumentSubmissionsMinePage(1,20,7);
  await orgArchiveDocument("d",7);
  await orgPublishDocument("d","team",7);
  await orgRemoveOwnSubmission("s",7);
  expect(vi.mocked(invoke).mock.calls).toHaveLength(5);
  for (const [,args] of vi.mocked(invoke).mock.calls) expect(args).toMatchObject({expectedGeneration:7});
  await orgArchiveDocument("d");
  expect(invoke).toHaveBeenLastCalledWith("org_archive_document",{docId:"d"});
});
