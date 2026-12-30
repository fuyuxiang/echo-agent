import { planReading } from "../../scripts/vendor/echo-document-core/plan";
import type { DocumentMode, DocumentRequest, LegacyDocumentRequest } from "./project-conversation";
import type { ProjectConversationSettings } from "./team-project-client";

export function documentRequest(legacy: LegacyDocumentRequest, settings?: ProjectConversationSettings,
  mode: DocumentMode = "auto", question = "", auxiliary = false): DocumentRequest {
  const caps = settings?.documentCapabilities;
  const services = settings?.inputServices;
  if (!caps || !services?.analysis || !services.documents || !settings?.revision ||
      !/^[0-9a-f]{64}$/.test(caps.revision) || !caps.host || !caps.model ||
      caps.model !== settings.activeModelId || caps.host !== services.chat) {
    throw new Error("无法确认组织模型的接收范围，请刷新分析能力或取消勾选。");
  }
  const plan = planReading({question, mode, multiFile:legacy.inputs.length > 1, full:legacy.coverage === "full"});
  if (!plan.allowTransfer) throw new Error(plan.blocked ?? "本次要求仅在本机处理，请移除群附件并使用个人助理。");
  const request: DocumentRequest = { ...legacy, version:2, policyRevision:settings.revision,
    capabilityRevision:caps.revision, documentMode:plan.visual === "none" ? "text" : mode, allowedTransfers:[] };
  delete request.ocrFallbackHost;
  const images = plan.visual !== "none";
  const direct = images && caps.status === "verified" && Number.isSafeInteger(caps.mainImages) && caps.mainImages > 0;
  for (const [index] of legacy.inputs.entries()) {
    const target = {index,...(plan.pages && {pages:plan.pages})};
    request.allowedTransfers.push({...target, recipient:"main", forms:direct ? ["text","embeddedImage","pageImage"] : ["text"]});
    if (!images || !auxiliary) continue;
    if (services.vision) {
      request.allowedTransfers.push({...target,recipient:"vision",forms:["embeddedImage","pageImage"]});
    }
    if (services.ocr && (!services.vision || services.vision === services.ocr || legacy.ocrFallbackHost === services.ocr)) {
      if (services.vision && services.vision !== services.ocr) request.ocrFallbackHost = services.ocr;
      request.allowedTransfers.push({...target,recipient:"ocr",forms:["embeddedImage","pageImage"]});
    }
  }
  return request;
}
