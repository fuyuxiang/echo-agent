import { invoke } from "@tauri-apps/api/core";
import { check, digest, type Navigation, type Outcome, type Plan, type ProductTicket } from "./common";
import { projectAction } from "./projects";
import { automationAction } from "./automations";
import { libraryAction } from "./library";
import { meetingAction } from "./meetings";
import { memoryAction } from "./memory";
import { capabilityAction } from "./capabilities";
import { deviceAction } from "./device";
import catalog from "./catalog.json";

export type { Navigation, ProductTicket } from "./common";
async function prepare(ticket: ProductTicket, _navigation?: Navigation): Promise<Plan> {
  const { operation } = ticket.request;
  check(Object.hasOwnProperty.call(catalog, operation), "未登记的产品操作。");
  if (operation.includes("Automation") || operation === "weeklyReport") return automationAction(ticket, _navigation);
  if (operation.startsWith("library") || ["personalKnowledge","reindexKnowledge","projectImport","projectRead","projectExport"].includes(operation)) return libraryAction(ticket, _navigation);
  if (operation.startsWith("meeting")) return meetingAction(ticket, _navigation);
  if (operation.startsWith("memory")) return memoryAction(ticket, _navigation);
  if (/^(model|expert|skill|connector|plugin|session)/.test(operation)) return capabilityAction(ticket, _navigation);
  if (operation.startsWith("device")) return deviceAction(ticket, _navigation);
  return projectAction(ticket, _navigation);
}

export async function handleProduct(ticket: ProductTicket, navigation?: Navigation): Promise<Outcome> {
  const plan = await prepare(ticket, navigation);
  if ("result" in plan) {
    check(!ticket.approved);
    return plan;
  }
  const { title, detail } = plan;
  const revision = await digest([ticket.request, ticket.generation, !!ticket.remote, ticket.team, ticket.project, plan.version]);
  const preview = { title, detail, revision };
  if (!ticket.approved) return { preview };
  check(ticket.approved.revision === revision && ticket.approved.title === title && ticket.approved.detail === detail);
  // Only a matching one-use native approval can release this freshly rebuilt action.
  await invoke("assistant_product_authorize", { id: ticket.id, preview });
  return { result: await plan.apply() };
}

export async function processTicket(id: string, navigation?: Navigation) {
  let reply: Outcome | {error: string};
  try {
    const ticket = await invoke<ProductTicket>("assistant_product_authorize", { id });
    reply = await handleProduct(ticket, navigation);
  } catch (error) {
    // Do not relay raw IPC errors, which can contain local paths, remote URLs or server bodies.
    reply = {error: error instanceof Error && error.name === "AssistantError"
      ? error.message : "未能核对授权、版本或操作结果，请到桌面查看最新状态。"};
  }
  await invoke("assistant_product_reply", { id, reply });
}
