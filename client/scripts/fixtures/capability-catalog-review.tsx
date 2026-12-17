import { useState } from "react";
import { createRoot } from "react-dom/client";
import "../../src/styles/index.css";
import { CapabilitySection } from "../../src/components/CapabilitySection";
import { ExpertsPanel } from "../../src/components/experts-panel";
import { ThemeProvider } from "../../src/components/ThemeProvider";
import { Toast } from "../../src/components/Toast";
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
  displayName: "本机文档撰写", description: "整理文档结构和读者关心的内容。", scope: "user", path: "/review/personal-writing", enabled: true, managed: true };
const pluginSkill: SkillInfo = { name: "personal-writing", qualifiedName: "review-plugin:personal-writing",
  displayName: "插件文档撰写", description: "根据插件提供的模板撰写文档。", scope: "plugin", path: "/review/plugin/skills/writing/SKILL.md", enabled: true };
const projectSkill: SkillInfo = { name: "project-terms", qualifiedName: "local:project-terms",
  displayName: "项目术语检查", description: "按项目词表检查术语一致性，逐条标出不同文档中的别名、缩写和历史写法。按照用词规则解释需要修改的内容，并列出涉及的章节供项目成员核对。",
  scope: "local", path: "/review/project/.echo-agent/skills/terms/SKILL.md", enabled: true,
  capability: { declared: false, state: "instruction_only", ready: true, capabilities: [], checks: [] } };
const managedSkill: SkillInfo = { name: "shared-template", qualifiedName: "server:shared-template",
  displayName: "团队文档模板", description: "根据团队规范生成文档结构。", scope: "server", enabled: true, orgManaged: true, orgSkillId: "review-template",
  orgScopeKind: "team", path: "/review/organization/skills/shared-template/SKILL.md" };
const extraPersonalSkills = Array.from({ length: 12 }, (_, index): SkillInfo => {
  const name = `catalog-example-${index + 1}`;
  return { name, qualifiedName: `user:${name}`, displayName: `目录示例技能 ${index + 1}`,
    description: "整理常用工作步骤并生成简明的交付说明。", scope: "user", enabled: true };
});
const enabled = new Map<string, boolean>();
const installedExperts = new Set<string>();
const installedSkills = new Set<string>();
const reviewSkillUpload = { signedIn: true, submissions: [] as Record<string, unknown>[] };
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
let personalDeleted = false;

Object.assign(window, {
  reviewExpertUses: 0,
  reviewExpertPrompt: "",
  reviewSkillUpload,
  __TAURI_INTERNALS__: {
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
    transformCallback: () => ++nextCallback,
    unregisterCallback: () => {},
    invoke: async (command: string, args: {
      name: string; enabled: boolean; path?: string; includeBuiltinCatalog?: boolean;
      kind?: "skill" | "expert"; installed?: boolean;
    } = { name: "", enabled: false }) => {
      if (command === "agents_list") return [
        ...(personalDeleted ? [] : [personal]),
        ...catalog.experts.filter(expert => args.includeBuiltinCatalog || installedExperts.has(expert.name))
          .map(expert => ({ ...expert, desktopBuiltin: true, builtinStatus: installedExperts.has(expert.name) ? "installed" : "notInstalled" })),
      ];
      if (command === "desktop_builtin_set_installed") {
        const installed = args.kind === "expert" ? installedExperts : installedSkills;
        if (args.installed) {
          installed.add(args.name);
          if (args.kind === "expert") {
            for (const skill of catalog.experts.find(expert => expert.name === args.name)?.skills ?? []) {
              installedSkills.add(skill);
            }
          }
        } else {
          installed.delete(args.name);
        }
        return;
      }
      if (command === "agents_delete" && args.path === personal.path) {
        personalDeleted = true;
        return;
      }
      if (command === "agents_definition_settings") return {
        model: "inherit", skills: [], tools: [], disallowedTools: [], discoverSkills: true,
        inheritSkills: true, mcpServers: [], mcpInheritance: "all",
      };
      if (command === "mcp_list") return connectors;
      if (command === "org_session") return reviewSkillUpload.signedIn
        ? { loggedIn: true, accountGeneration: 7, bootstrap: { policy: { allowSkillSubmission: true } } }
        : { loggedIn: false };
      if (command === "org_list_scopes") return [
        { id: "personal", kind: "personal", name: "个人空间" },
        { id: "organization", kind: "org", name: "EchoPilot" },
        { id: "team", kind: "team", name: "产品研发组" },
      ];
      if (command === "org_submit_skill") {
        reviewSkillUpload.submissions.push(args);
        return { submissionId: "review-submission", state: "pending" };
      }
      if (command === "skills_list") return [
        ...catalog.skills.filter(skill => args.includeBuiltinCatalog || installedSkills.has(skill.name)).map(skill => ({
          ...skill, builtinStatus: installedSkills.has(skill.name) ? "installed" : "notInstalled",
          enabled: installedSkills.has(skill.name) && (enabled.get(skill.qualifiedName ?? skill.name) ?? true),
        })),
        ...[personalSkill, pluginSkill, projectSkill, managedSkill, ...extraPersonalSkills].map(skill => ({
          ...skill, enabled: enabled.get(skill.qualifiedName ?? skill.name) ?? true,
        })),
      ];
      if (command === "skills_toggle") enabled.set(args.name, args.enabled);
      if (command === "skills_preview") {
        if (args.name === personalSkill.qualifiedName) return "---\nname: personal-writing\n---\n\n## 写作步骤\n\n- 先确认文档的读者和交付目标。";
        if (args.name === pluginSkill.qualifiedName) return "## 插件写作步骤\n\n- 使用插件的文档模板。";
        return catalog.skills.find(skill => skill.qualifiedName === args.name || skill.name === args.name)?.raw ?? "";
      }
      if (command === "plugin:event|listen") return nextCallback;
      return [];
    },
  },
  __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
});

function CatalogReview() {
  const [section, setSection] = useState("专家·技能·连接器");
  const [toast, setToast] = useState<string | null>(null);
  const tab = section === "技能" ? "skills" : section === "连接器" ? "connectors" : "experts";
  return <CapabilitySection active={section} onNavigate={setSection}>
    <ExpertsPanel cwd="/review/project" initialTab={tab} hideNavigation onToast={setToast}
      onOpenMeetingMinutes={() => setToast("会议纪要已打开")} onGoHome={() => {
      const app = window as typeof window & { reviewExpertUses: number; reviewExpertPrompt: string };
      app.reviewExpertUses += 1;
      app.reviewExpertPrompt = usePendingExpertStore.getState().expert?.quickPrompt ?? "";
    }} />
    <Toast message={toast} onDismiss={() => setToast(null)} />
  </CapabilitySection>;
}

createRoot(document.getElementById("root")!).render(<ThemeProvider><CatalogReview /></ThemeProvider>);
