import { expect, it } from "vitest";
import { documentRequest } from "../project-document-request";
import type { ProjectConversationSettings } from "../team-project-client";

const legacy = { version:1, inputs:[{source:"upload" as const,index:2}], gatewayRevision:3,
  coverage:"question", intent:"auto", publicSearch:"off" } as const;
const settings: ProjectConversationSettings = {
  projectEchoMainOnly:true, activeModelId:"test", modelId:null, modelOptions:[], scopeIds:[], scopeOptions:[], canManage:false, revision:4,
  inputServices:{chat:"chat.org",analysis:true,documents:true},
  documentCapabilities:{model:"test",status:"verified",revision:"a".repeat(64),host:"chat.org",mainImages:2,scopedPdf:false},
};

it("grants visible images on the verified connection and binds each permitted page to input order", () => {
  expect(documentRequest({...legacy,inputs:[...legacy.inputs]}, settings, "auto", "看第2页")).toMatchObject({
    version:2,policyRevision:4,capabilityRevision:"a".repeat(64),
    allowedTransfers:[{index:0,recipient:"main",forms:["text","embeddedImage","pageImage"],pages:[2]}],
  });
});
it("requires a main-only policy and never gives a secondary service access", () => {
  const job = {...legacy,inputs:[...legacy.inputs]};
  const unverified = {...settings,documentCapabilities:{...settings.documentCapabilities!,status:"unknown" as const}};
  expect(documentRequest(job,unverified).allowedTransfers).toEqual([{index:0,recipient:"main",forms:["text"]}]);
  expect(() => documentRequest(job,{...settings,projectEchoMainOnly:undefined})).toThrow(/升级/);
  for (const status of ["unknown","unsupported","temporary"] as const) {
    expect(documentRequest(job,{...settings,documentCapabilities:{...settings.documentCapabilities!,status}}).allowedTransfers)
      .toEqual([{index:0,recipient:"main",forms:["text"]}]);
  }
  const stale = {...job,ocrFallbackHost:"old.org"};
  expect(documentRequest(stale,settings)).not.toHaveProperty("ocrFallbackHost");
  expect(documentRequest(job,settings,"layout","仅文字").allowedTransfers).toEqual([{index:0,recipient:"main",forms:["text"]}]);
  expect(() => documentRequest(job,undefined)).toThrow();
  expect(() => documentRequest(job,settings,"auto","不要外发")).toThrow();
  expect(() => documentRequest({...job,inputs:[...job.inputs,...job.inputs]},settings,"auto","第2页")).toThrow();
});
