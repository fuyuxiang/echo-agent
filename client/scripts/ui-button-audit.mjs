import assert from "node:assert/strict";

// Compare real computed styles, including feature-specific actions that do not
// use Button. Avatar colours and rendered user/editor content have other roles.
const primarySelector = [
  ".echo-button--primary", ".echo-button--brand", ".btn--primary", ".form-button--primary",
  ".capability-button--primary", ".settings-btn--primary", ".atm-btn--primary",
  ".app-dialog__button--primary", ".atm-create-btn", ".atm-detail-btn--primary",
  ".meeting-primary", ".kb-panel__add-btn", ".org-memory__primary",
  ".feedback-dialog__btn--primary", ".browser-preview__go", ".um-btn--primary",
  ".plan-panel__approve-btn", ".plan-panel__add-btn", ".plan-panel__row-edit-save",
  ".pd-btn--primary",
  ".echo-composer__send", ".context-menu__rename-save",
  ".perm-inline__action--allow",
].join(",");

export async function inspectButtonBackgrounds(page, theme) {
  await page.mouse.move(0, 0);
  return page.evaluate(({primarySelector, theme}) => {
    const probe = document.createElement("span");
    const buttonPalette = (scope, variant) => {
      probe.style.backgroundColor = `var(--echo-button-${variant}-bg)`;
      probe.style.color = `var(--echo-button-${variant}-fg)`;
      scope.append(probe);
      const colors = { background:getComputedStyle(probe).backgroundColor, color:getComputedStyle(probe).color };
      probe.remove();
      return colors;
    };
    const expected = buttonPalette(document.body, "primary");
    const brand = buttonPalette(document.body, "brand");
    const management = buttonPalette(document.body, "management");
    probe.style.backgroundColor = "var(--echo-color-mask-color)";
    document.body.append(probe);
    const mask = getComputedStyle(probe).backgroundColor;
    probe.remove();
    const buttons = [...document.querySelectorAll('button,[role="button"]')].filter(e => {
      const rect = e.getBoundingClientRect(), style = getComputedStyle(e);
      return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden"
        && !e.closest(".markdown-body,.md-content,.create-colleague-avatar-item");
    }).map(e => {
      const style = getComputedStyle(e);
      // The compact group drawer uses an accessible empty button as its scrim.
      // Keep it in the evidence, but classify only the actual full-inset,
      // token-painted scrim as an overlay rather than an action-button face.
      const backdrop = e.matches("button.group-detail-backdrop")
        && e.getAttribute("aria-label") === "关闭专家团详情" && !e.textContent.trim() && !e.children.length
        && style.position === "absolute" && [style.top,style.right,style.bottom,style.left].every(value => value === "0px")
        && style.backgroundColor === mask;
      const primary = e.matches(primarySelector) && !e.matches(".echo-composer__send--empty,.pd-pill--stat");
      const managementAction = e.matches(".management-toolbar-primary");
      const scope = primary && e.closest(".panel-section--capabilities,.capability-page--directory,.capability-skill-dialog,.meeting-workbench,.project-workspace,.project-task-drawer,.project-settings-dialog,.create-project-dialog,.project-resource-preview,.model-connections,.model-connection-editor,.settings-modal:has(.data-settings),.work-backup");
      const variant = e.matches(".echo-button--brand") ? "brand" : "primary";
      const standardPalette = scope ? buttonPalette(scope, variant) : variant === "brand" ? brand : expected;
      const palette = managementAction ? management : standardPalette;
      const matchesPrimaryPalette = style.backgroundColor === palette.background && style.color === palette.color;
      return { name:(e.getAttribute("aria-label") || e.textContent || e.getAttribute("title") || "").trim().slice(0, 100),
        classes:e.className, background:style.backgroundColor, color:style.color, disabled:e.matches(":disabled,[aria-disabled=true]"),
        backdrop, primary, matchesPrimaryPalette, followsScopedPalette: Boolean((scope || managementAction) && matchesPrimaryPalette) };
    });
    // color-mix() may serialize as color(srgb ...) with 0..1 channels.
    // Let the browser convert CSS Color 4 values instead of parsing them as RGB.
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d", {willReadFrequently:true});
    const black = theme === "light" ? buttons.filter(button => {
      if (button.backdrop || button.followsScopedPalette) return false;
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = button.background;
      context.fillRect(0, 0, 1, 1);
      const [r,g,b,a] = context.getImageData(0, 0, 1, 1).data;
      return a >= 128 && Math.max(r,g,b) < 90 && Math.max(r,g,b) - Math.min(r,g,b) < 15;
    }) : [];
    const drift = buttons.filter(button => button.primary && !button.disabled && !button.matchesPrimaryPalette);
    return { expected, buttons, black, drift };
  }, {primarySelector, theme});
}

export function assertButtonBackgrounds(audit, label) {
  assert.deepEqual(audit.black, [], `${label}: unexpected black button backgrounds`);
  assert.deepEqual(audit.drift, [], `${label}: primary action palette differs from shared tokens`);
}
