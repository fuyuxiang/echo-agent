import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// Local and Actions jobs use these same package scripts, including their flags.
const required = [
  ["design", "test:ui:design"],
  ["select", "test:ui:select"],
  ["capability-catalog", "test:ui:capability-catalog"],
  ["task-recovery", "test:task-recovery"],
  ["themes", "test:ui:theme-states"],
  ["theme-lifecycle", "test:ui:theme-lifecycle"],
  ["contrast", "test:ui:contrast"],
  ["raster", "test:ui:contrast:complex"],
].map(([name, script]) => ({ name, script, required: true, ciJob:"ui-checks", platforms: ["linux", "darwin", "win32"] }));

// Preserve the other local journeys without silently enlarging each CI job.
const extended = [
  "test:ui:local-retrieval", "test:ui:app-icons",
  "test:ui:home", "scripts/validate-ui-surfaces.mjs",
  "scripts/validate-document-reading-ui.mjs", "scripts/validate-team-ui.mjs",
  "scripts/validate-group-ui.mjs", "test:ui:focus",
  "test:ui:expert-project", "test:ui:project-workspace",
  "scripts/validate-plugin-management-ui.mjs", "scripts/validate-sidebar-session-ui.mjs",
  "scripts/validate-question-ui.mjs", "scripts/validate-sidebar-toolbar-ui.mjs",
  "scripts/validate-permissions-ui.mjs", "scripts/validate-content-menus-ui.mjs",
  "test:ui:input-add-menu", "test:ui:model-presentation",
  "scripts/validate-toast-ui.mjs", "test:ui:typography",
  "test:ui:resource-collections", "test:ui:queue",
  "scripts/validate-composer-feedback-ui.mjs", "scripts/validate-attachment-preview-ui.mjs",
  "scripts/validate-meeting-workbench-ui.mjs", "scripts/validate-session-workbench-ui.mjs",
  "scripts/validate-session-workspace-ui.mjs", "test:ui:side-chat",
  "scripts/validate-session-redesign-ui.mjs", "scripts/validate-conversation-navigation-ui.mjs",
  "scripts/validate-conversation-continuation-ui.mjs", "scripts/validate-background-execution-ui.mjs",
  "scripts/validate-loading-tips-ui.mjs", "scripts/validate-execution-outcome-ui.mjs",
  "scripts/validate-unified-tool-modes-ui.mjs", "scripts/validate-share-export-ui.mjs",
  "test:ui:document-workspace", "test:ui:office-workbench",
].map(script => ({
  name: script.replace(/^test:ui:|^scripts\/validate-|(?:-ui)?\.mjs$/g, ""),
  script, required: false, platforms: ["linux", "darwin", "win32"],
  ...(script === "test:ui:app-icons"
    ? {ciJob:"app-icons", reason:"Required by the separate CI app-icons job on all three platforms and included in local extended runs"}
    : {reason: "Additional local coverage via pnpm test:ui:extended"}),
}));

// Keep the review-specific journeys selectable without running them in every
// matrix job. The reverse inventory test expands aliases and preserves flags.
const standalone = [
  "organization", "management-pages", "workspace-design", "product-experience",
  "template-cards", "scheduled-tasks", "brand-palette", "visual-polish", "settings",
  "execution-progress", "computer-task", "browser-connection", "prompt-prediction", "context-usage",
  "settings-actions",
].map(name => ({
  name, script:"test:ui:" + name, required:false, platforms:["linux","darwin","win32"],
  ...(name === "settings-actions"
    ? {ciJob:"app-icons", reason:"Required by the separate CI app-icons job on all three platforms and included in model-presentation"}
    : {reason:"Standalone product review outside the eight-suite CI matrix. Run pnpm test:ui:ci " + name}),
}));

const native = ["focus", "contrast", "execution-progress"].map(name => ({
  name: name + "-webkit", script: "test:ui:" + name + ":webkit", required: false,
  platforms: ["darwin"], reason: "Standalone native WKWebView review requires macOS and Swift",
}));

export const uiSuites = [...required, ...extended, ...standalone, ...native];

export function selectSuites(names, platform = process.platform) {
  const selected = names.length === 0 ? required
    : names.length === 1 && names[0] === "--extended" ? extended
    : names.map(name => uiSuites.find(suite => suite.name === name));
  assert(selected.length && selected.every(Boolean), "Unknown or empty UI test selection");
  for (const suite of selected) {
    assert(suite.platforms.includes(platform), `${suite.name} requires ${suite.platforms.join("/")} (found ${platform})`);
  }
  return selected;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const args = process.argv.slice(2);
  if (args[0] === "--list") {
    for (const suite of uiSuites) {
      console.log(`${suite.name} [${suite.platforms.join(", ")}] ${suite.required ? "Required locally and in CI" : suite.reason}`);
    }
  } else if (args[0] === "--matrix") {
    console.log(JSON.stringify(selectSuites([], "linux").map(suite => suite.name)));
  } else {
    const suites = selectSuites(args);
    const output = process.env.UI_REVIEW_OUTPUT || mkdtempSync(join(tmpdir(), "echo-ui-"));
    console.log(`Running ${suites.length} UI suites. Evidence: ${output}`);
    assert(process.env.npm_execpath, "Run this entry through pnpm test:ui:ci");
    for (const { name, script } of suites) {
      const evidence = join(output, name);
      mkdirSync(evidence, { recursive: true });
      const command = script.endsWith(".mjs") ? [script] : [process.env.npm_execpath, "run", script];
      const result = spawnSync(process.execPath, command, {
        stdio: "inherit", env: { ...process.env, UI_REVIEW_OUTPUT: evidence },
      });
      assert.equal(result.status, 0, result.error?.message || `UI suite failed: ${name}`);
    }
  }
}
