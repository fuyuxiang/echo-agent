import { invoke } from "@tauri-apps/api/core";
import { beforeEach, expect, it, vi } from "vitest";
import { useProjectsStore, type ProjectMeta } from "@/stores/projects-store";
import { handleProduct, type ProductTicket } from "../assistant-products";
import type { Automation } from "../types";
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), convertFileSrc: vi.fn() }));
const project = { id: "p", name: "123" };
const weekly: ProductTicket = {id:"card", generation:7, project,
  request: {operation:"weeklyReport", projectId:"p", name:"项目周报", day:"FR", time:"15:00"}};
let rows: Automation[];
beforeEach(() => {
  rows = [];
  vi.clearAllMocks();
  useProjectsStore.setState({projects:[{...project,createdAt:"2026-12-30"} as ProjectMeta],persistError:null,persisting:false});
  vi.mocked(invoke).mockImplementation(async (cmd,args) => {
    if (cmd === "automations_snapshot") return {automations:structuredClone(rows),records:[]};
    if (cmd === "assistant_product_authorize") return;
    if (cmd === "automations_save") {
      const entry = (args as {automation:Automation}).automation;
      rows = [{...entry,id:"auto",nextRunAt:"2027-01-01T15:00:00+08:00"}];
      return rows[0];
    }
    if (cmd === "automations_run") return "run-1";
    throw new Error(String(cmd));
  });
});
it("每周五重新取本机项目登记记录，独立运行，只回报已保存和下次运行", async () => {
  const {preview} = await handleProduct(weekly);
  expect(preview?.detail).toContain("15:00");
  expect(rows).toEqual([]);
  const {result} = await handleProduct({...weekly, approved:preview});
  expect(rows[0]).toMatchObject({projectId:"p", projectWeeklyReport:true, cwds:[], permissionMode:"default", newSessionEachRun:true,
    pushToWeChat:false, connectorIds:[], skills:[], schedule:{freq:"WEEKLY",byday:["FR"],byhour:15,byminute:0}});
  expect(result).toMatchObject({id:"auto",nextRunAt:rows[0].nextRunAt});
  expect(vi.mocked(invoke).mock.calls.flat()).not.toContain("automations_run");
  const run: ProductTicket = {...weekly,request:{operation:"runAutomation",target:"auto",projectId:"p"}};
  const ready = await handleProduct(run);
  rows[0].pushToWeChat = true;
  await expect(handleProduct({...run,approved:ready.preview})).rejects.toThrow();
  expect(vi.mocked(invoke).mock.calls.flat()).not.toContain("automations_run");
  rows[0].pushToWeChat = false;
  expect((await handleProduct({...run,approved:ready.preview})).result).toMatchObject({runId:"run-1",status:"submitted"});
});
it("拒绝不属于本人项目、过期附件和无效时间", async () => {
  await expect(handleProduct({...weekly,team:true})).rejects.toThrow();
  for (const bad of [{text:"每次读取本轮附件 /tmp/private.xlsx"},{time:"25:09"},{day:"unknown"},{projectId:"other"}]) {
    await expect(handleProduct({...weekly,request:{...weekly.request,...bad}})).rejects.toThrow();
  }
});
