import { beforeEach, describe, expect, it } from "vitest";
import {
  parseSessionControlCommand,
  persistSessionControl,
  readPersistedSessionControl,
} from "../session-control";

describe("session control", () => {
  beforeEach(() => localStorage.removeItem("echoagent.session-controls.v1"));

  it("只有显式控制命令可以执行本地动作", () => {
    expect(parseSessionControlCommand(" /stop ")).toBe("stop");
    expect(parseSessionControlCommand("/pause")).toBe("pause");
    for (const text of ["暂停", "请暂停", "停止任务", "中止", "停一下", "停止", "请解释中止", "/pause 是什么", "/stop!"]) {
      expect(parseSessionControlCommand(text)).toBeNull();
    }
  });

  it("只持久化稳定状态并能按 session 恢复", () => {
    persistSessionControl("s1", {
      action: "pause",
      phase: "paused",
      promptId: "p1",
      requestedAt: 10,
    });
    expect(readPersistedSessionControl("s1")).toEqual({
      action: "pause",
      phase: "paused",
      promptId: "p1",
      requestedAt: 10,
    });
    persistSessionControl("s1");
    expect(readPersistedSessionControl("s1")).toBeUndefined();
  });
});
