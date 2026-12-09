import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const app = readFileSync(resolve(process.cwd(), "src/styles/app.css"), "utf8");
const workspace = readFileSync(resolve(process.cwd(), "src/styles/project-workspace.css"), "utf8");

function rule(css: string, selector: string): string {
  const start = css.indexOf(`${selector} {`);
  expect(start, `missing CSS rule: ${selector}`).toBeGreaterThanOrEqual(0);
  return css.slice(start, css.indexOf("}", start) + 1);
}

describe("current project workspace theme", () => {
  it("uses the selected tab emphasis and task status surfaces", () => {
    expect(rule(workspace, ".project-workspace .pd-tab-btn--on")).toContain("var(--echo-text-strong)");
    expect(workspace).toMatch(/\.project-status\[data-state="(?:running|review)"\]/);
    expect(workspace).toContain("var(--echo-status-warning");
  });

  it("uses the primary control palette for project dialogs and the shared composer", () => {
    for (const selector of [".pd-btn--primary", ".echo-composer__send"]) {
      const block = rule(app, selector);
      expect(block).toContain("background: var(--echo-button-primary-bg);");
      expect(block).toContain("color: var(--echo-button-primary-fg);");
    }
    const disabledStart = app.indexOf(".echo-composer__send:disabled,");
    expect(disabledStart).toBeGreaterThanOrEqual(0);
    expect(app.slice(disabledStart, app.indexOf("}", disabledStart) + 1)).toContain("background: var(--echo-bg-tertiary);");
  });
});
