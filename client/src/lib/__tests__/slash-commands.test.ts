import { describe, expect, it } from "vitest";
import {
  availableClientSlashCommands,
  isClientSlashCommand,
  mergeSlashCommands,
  parseRememberArguments,
  parseSlashInvocation,
  replaceSlashToken,
  resolveBuiltinSkillCommand,
  slashCommandSourceLabel,
  slashTokenAtCursor,
} from "../slash-commands";

describe("slash command helpers", () => {
  it("only completes a leading slash token", () => {
    expect(slashTokenAtCursor("  /comp", 7)).toMatchObject({
      start: 2,
      end: 7,
      value: "/comp",
      query: "comp",
    });
    expect(slashTokenAtCursor("please /comp", 12)).toBeNull();
    expect(slashTokenAtCursor("/one/two", 8)).toBeNull();
    expect(slashTokenAtCursor("/PPT 制作", 7)?.query).toBe("ppt 制作");
    expect(slashTokenAtCursor("/echo-presentation-outline 复盘", 29)).toBeNull();
  });

  it("replaces qualified command tokens without leaving stale text", () => {
    expect(replaceSlashToken("/acme:dep trailing", 9, "/acme:deploy")).toEqual({
      text: "/acme:deploy trailing",
      cursor: 13,
    });
  });

  it("parses submitted commands and arguments", () => {
    expect(parseSlashInvocation("  /PLAN off  ")).toEqual({ name: "plan", args: "off" });
    expect(parseSlashInvocation("normal prompt")).toBeNull();
  });

  it("resolves an exact bundled title and preserves its multiline arguments", () => {
    expect(resolveBuiltinSkillCommand("/ppt 制作\n季度汇报\n5 页")).toBe("/echo-presentation-outline\n季度汇报\n5 页");
    expect(resolveBuiltinSkillCommand("/ppt 提纲\n季度汇报\n5 页")).toBe("/echo-presentation-outline\n季度汇报\n5 页");
    expect(resolveBuiltinSkillCommand("/发票识别 台账")).toBe("/echo-invoice-recognition 台账");
    expect(resolveBuiltinSkillCommand("/发票识别失败")).toBeNull();
    expect(resolveBuiltinSkillCommand("/PDF 处理/报告.pdf")).toBeNull();
  });

  it("解析 remember 范围并保留多行内容", () => {
    expect(parseRememberArguments("global 优先中文")).toEqual({
      scope: "global",
      content: "优先中文",
    });
    expect(parseRememberArguments("第一行\n第二行")).toEqual({
      scope: "workspace",
      content: "第一行\n第二行",
    });
    expect(parseRememberArguments("workspace")).toBeNull();
  });

  it("merges client and runtime commands case-insensitively with client precedence", () => {
    const merged = mergeSlashCommands(
      [{ name: "help", description: "desktop", source: "client" }],
      [
        { name: "HELP", description: "runtime", source: "builtin" },
        { name: "compact", description: "runtime", source: "builtin" },
      ],
    );
    expect(merged).toEqual([
      { name: "help", description: "desktop", source: "client" },
      { name: "compact", description: "runtime", source: "builtin" },
    ]);
  });

  it("does not restore the retired market command from runtime suggestions", () => {
    expect(isClientSlashCommand("marketplace")).toBe(false);
    expect(mergeSlashCommands(availableClientSlashCommands(true), [
      { name: "/MARKETPLACE", source: "builtin" },
      { name: "local-plugin:review", source: "plugin:local-plugin" },
    ]).map(command => command.name)).not.toContain("marketplace");
    expect(mergeSlashCommands([], [{ name: "local-plugin:review", source: "plugin:local-plugin" }]))
      .toHaveLength(1);
  });

  it("gates session-only client commands and formats source labels", () => {
    expect(availableClientSlashCommands(false).some((c) => c.name === "plan")).toBe(false);
    expect(availableClientSlashCommands(true).some((c) => c.name === "plan")).toBe(true);
    expect(isClientSlashCommand("HELP")).toBe(true);
    expect(isClientSlashCommand("remember")).toBe(true);
    expect(availableClientSlashCommands(false).some((c) => c.name === "remember")).toBe(true);
    for (const name of ["flush", "dream"]) {
      expect(isClientSlashCommand(name)).toBe(true);
      expect(availableClientSlashCommands(false).some(c => c.name === name)).toBe(false);
      expect(availableClientSlashCommands(true).some(c => c.name === name)).toBe(true);
    }
    expect(slashCommandSourceLabel("plugin:acme")).toBe("插件 · acme");
  });
});
