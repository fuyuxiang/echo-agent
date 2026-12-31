import { invoke } from "@tauri-apps/api/core";
import { expect, it, vi } from "vitest";
import { automationsSave } from "../agent-client";
import { automationFromDraft, buildDraft, draftFromAutomation } from "@/components/automation/schedule-utils";

vi.mock("@tauri-apps/api/core", () => ({invoke:vi.fn()}));

it("普通编辑只发送已变更配置和打开时的版本，不能附带启停或会话状态", async () => {
  const base = {...buildDraft(),id:"task",name:"原名称",modelId:"old",editRevision:4,createdAt:"2026-12-31"};
  await automationsSave({...base,name:"标题",status:"PAUSED",contextGeneration:3,nextRunAt:"later"},base);
  expect(invoke).toHaveBeenCalledWith("automations_save", {
    automation:{id:"task",expectedRevision:4,changes:{name:"标题"}},
  });
  await automationsSave({...base,modelId:undefined},base);
  expect(invoke).toHaveBeenLastCalledWith("automations_save", {
    automation:{id:"task",expectedRevision:4,changes:{modelId:null}},
  });
  await expect(automationsSave(base)).rejects.toThrow("重新打开");
  await expect(automationsSave({...base,id:"other"},base)).rejects.toThrow("重新打开");
  expect(invoke).toHaveBeenCalledTimes(2);
});

it.each(["DAILY", "WEEKLY"] as const)("迁移的 %s 改为单次时，提交显示值和手动时间，保留调度器的启停决定", async freq => {
  const base = {...buildDraft(), id:"legacy", editRevision:7, createdAt:"2026-01-01",
    scheduledDate:undefined, scheduledTime:undefined};
  base.schedule.freq = freq;
  const initial = draftFromAutomation(base);
  for (const scheduledTime of [initial.scheduledTime,"16:25"]) {
    const submitted = automationFromDraft({...initial,scheduleType:"once",scheduledDate:"2099-02-26",
      scheduledTime,status:"PAUSED"},base);
    await automationsSave(submitted,{...base,...initial});
    expect(invoke).toHaveBeenLastCalledWith("automations_save", {
      automation:{id:"legacy",expectedRevision:7,changes:{scheduleType:"once",scheduledDate:"2099-02-26",scheduledTime}},
    });
  }
  expect(initial.scheduledTime).toBe("09:00");
});
