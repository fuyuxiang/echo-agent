import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const app = readFileSync(resolve(process.cwd(), "src/styles/app.css"), "utf8");
const hub = readFileSync(resolve(process.cwd(), "src/styles/project-hub.css"), "utf8");
const workspace = readFileSync(resolve(process.cwd(), "src/styles/project-workspace.css"), "utf8");

function rule(css: string, selector: string): string {
  const start = css.indexOf(`${selector} {`);
  expect(start, `missing CSS rule: ${selector}`).toBeGreaterThanOrEqual(0);
  return css.slice(start, css.indexOf("}", start) + 1);
}

describe("current project workspace theme", () => {
  it("uses neutral hover and selected states for material filters and project panels", () => {
    for (const [css, selector, state] of [
      [workspace, ".project-state-filters button", '[aria-pressed="true"]'],
      [hub, ".project-hub .project-detail-members .project-details-trigger", "[aria-expanded=true]"],
      [hub, ".session-header__project-group", "[aria-expanded=true]"],
    ]) {
      expect(rule(css, selector + ":hover")).toContain("background:var(--echo-search-hover)");
      const selected = rule(css, selector + state);
      expect(selected).toContain("background:var(--echo-search-selected)");
      expect(selected).toContain("color:var(--echo-search-text)");
    }
  });

  it("keeps the group panel and resize handle neutral", () => {
    expect(rule(hub, ".project-group-panel.project-side-panel")).toContain("background:var(--echo-search-surface)");
    expect(rule(hub, ".project-group-resize")).toContain("color:var(--echo-search-secondary)");
    expect(rule(hub, ".project-group-resize:is(:hover,:focus-visible,[data-resizing]) > svg"))
      .toContain("background:var(--echo-search-selected)");
  });

  it("preserves status colors for unread messages and task reviews", () => {
    expect(rule(hub, ".project-group-unread")).toContain("color:var(--project-brand)");
    const review = rule(workspace, '.project-status[data-state="review"]');
    expect(review).toContain("color:var(--echo-status-warning)");
    expect(review).toContain("background:var(--echo-status-warning-soft)");
  });

  it("uses the primary control palette for project dialogs and the shared composer", () => {
    for (const selector of [".pd-btn--primary", ".echo-composer__send"]) {
      const block = rule(app, selector);
      expect(block).toContain("background: var(--echo-button-primary-bg);");
      expect(block).toContain("color: var(--echo-button-primary-fg);");
    }
    const disabledStart = app.indexOf(".echo-composer__send:disabled,");
    expect(disabledStart).toBeGreaterThanOrEqual(0);
    const disabled = app.slice(disabledStart, app.indexOf("}", disabledStart) + 1);
    expect(disabled).toContain("background: var(--echo-control-disabled-bg);");
    expect(disabled).toContain("color: var(--echo-control-disabled-fg);");
  });
});
