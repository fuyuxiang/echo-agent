import { useState } from "react";
import { createRoot } from "react-dom/client";
import "../../src/styles/index.css";
import { CapabilitySection } from "../../src/components/CapabilitySection";
import { ExpertsPanel } from "../../src/components/experts-panel";
import { ThemeProvider } from "../../src/components/ThemeProvider";
import type { AgentEntry, McpServerEntry, SkillInfo } from "../../src/lib/types";
import { usePendingExpertStore } from "../../src/stores/pending-expert-store";

const theme = new URLSearchParams(location.search).get("theme") ?? "light";
localStorage.setItem("echoagent.theme", theme);
document.documentElement.dataset.theme = theme;

const catalog = await fetch("/__capability-catalog-data").then(response => response.json()) as {
  experts: AgentEntry[];
  skills: (SkillInfo & { raw: string })[];
};
const personal: AgentEntry = { name: "业务分析师", path: "/review/analyst.md", scope: "user",
  raw: "梳理业务数据。", skills: ["review-plugin:personal-writing"] };
const personalSkill: SkillInfo = { name: "personal-writing", qualifiedName: "user:personal-writing",
  displayName: "本机文档撰写", scope: "user", path: "/review/personal-writing", enabled: true, managed: true };
const pluginSkill: SkillInfo = { name: "personal-writing", qualifiedName: "review-plugin:personal-writing",
  displayName: "插件文档撰写", scope: "plugin", path: "/review/plugin/skills/writing/SKILL.md", enabled: true };
const enabled = new Map<string, boolean>();
const connector = (name: string, options: Partial<McpServerEntry>): McpServerEntry => ({
  name, enabled: true, live: true, authRequired: false, setupRequired: false,
  status: "ready", source: "user", setupValues: {}, args: [], env: {}, editable: true, tools: [], ...options,
});
const connectors = [
  connector("project-files", { displayName: "项目文件", transport: "stdio", target: "project-files",
    tools: [{ name: "read-file", displayName: "读取文件", description: "读取当前任务允许访问的项目文件。", enabled: true }] }),
  connector("workspace-document-service", { displayName: "工作区文档与资料服务", transport: "streamable_http", target: "https://example.invalid/mcp", authRequired: true }),
  connector("knowledge-search", { displayName: "知识检索", transport: "stdio", status: "unavailable" }),
];
let nextCallback = 0;

Object.assign(window, {
  reviewExpertUses: 0,
  reviewExpertPrompt: "",
  __TAURI_INTERNALS__: {
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
    transformCallback: () => ++nextCallback,
    unregisterCallback: () => {},
    invoke: async (command: string, args: { name: string; enabled: boolean } = { name: "", enabled: false }) => {
      if (command === "agents_list") return [personal, ...catalog.experts];
      if (command === "mcp_list") return connectors;
      if (command === "skills_list") return [
        ...[...catalog.skills, personalSkill, pluginSkill].map(skill => ({
          ...skill, enabled: enabled.get(skill.qualifiedName ?? skill.name) ?? true,
        })),
      ];
      if (command === "skills_toggle") enabled.set(args.name, args.enabled);
      if (command === "skills_preview") {
        if (args.name === personalSkill.qualifiedName) return "---\nname: personal-writing\n---\n\n## 写作步骤\n\n- 先确认文档的读者和交付目标。";
        if (args.name === pluginSkill.qualifiedName) return "## 插件写作步骤\n\n- 使用插件的文档模板。";
        return catalog.skills.find(skill => skill.qualifiedName === args.name)?.raw ?? "";
      }
      if (command === "plugin:event|listen") return nextCallback;
      return [];
    },
  },
  __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
});

function CatalogReview() {
  const [section, setSection] = useState("专家·技能·连接器");
  const tab = section === "技能" ? "skills" : section === "连接器" ? "connectors" : "experts";
  return <CapabilitySection active={section} onNavigate={setSection}>
    <ExpertsPanel initialTab={tab} hideNavigation onGoHome={() => {
      const app = window as typeof window & { reviewExpertUses: number; reviewExpertPrompt: string };
      app.reviewExpertUses += 1;
      app.reviewExpertPrompt = usePendingExpertStore.getState().expert?.quickPrompt ?? "";
    }} />
  </CapabilitySection>;
}

createRoot(document.getElementById("root")!).render(<ThemeProvider><CatalogReview /></ThemeProvider>);
