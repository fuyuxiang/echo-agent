import { createRoot } from "react-dom/client";
import { ContextUsagePill } from "../../src/components/ContextUsagePill";
import { estimateSendCost } from "../../src/lib/token-estimate";
import "../../src/styles/index.css";

// Real component with an isolated, read-only IPC snapshot.
const query = new URLSearchParams(location.search);
document.documentElement.dataset.theme = query.get("theme") ?? "light";
const scenario = query.get("scenario");
const reference = scenario === "reference";
const context = {
  used: reference ? 30400 : 78800, total: reference ? 300000 : 200000, usagePct: reference ? 10 : 39,
  systemPromptTokens: reference ? 3000 : 1800, toolDefinitionsTokens: reference ? 12300 : 9800,
  messageTokens: reference ? 600 : 50800, autoCompactThresholdPercent: 85,
  usageCategories: [
    { label: "Skills", tokens: reference ? 1500 : 4000, detail: "70 skills" },
    { label: "MCP servers", tokens: reference ? 13000 : 80, detail: "3 servers" },
  ],
};
Object.assign(window, { __TAURI_INTERNALS__: { invoke: async (command: string) => {
  if (command === "agent_session_info") return scenario === "empty" ? {} : { context };
  if (command === "agent_session_usage") return { usage: { inputTokens: 1000, cachedReadTokens: 878 } };
  throw new Error(`Unexpected IPC command: ${command}`);
} } });

createRoot(document.getElementById("root")!).render(
  <main style={{ height: "100%", background: "var(--echo-bg-secondary)" }}>
    <div style={{ position: "absolute", bottom: 24, right: 24 }}>
      <ContextUsagePill sessionId="context-review" showPlaceholder
        estimate={query.has("estimate") ? estimateSendCost("检查上下文用量") : undefined} />
    </div>
  </main>,
);
