import { fireEvent } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { getFocusReturnTarget, installFocusVisibility } from "../focus-visibility";

let uninstall: (() => void) | undefined;
afterEach(() => { uninstall?.(); uninstall = undefined; document.documentElement.removeAttribute("data-input-modality"); });
const mode = () => document.documentElement.dataset.inputModality;
const pointerDown = (pointerType = "mouse") => {
  const event = new Event("pointerdown", { bubbles: true });
  Object.defineProperty(event, "pointerType", { value: pointerType });
  document.body.dispatchEvent(event);
};

describe("focus visibility input intent", () => {
  it("keeps programmatic focus and synthetic modal dismissal in the current input mode", () => {
    uninstall = installFocusVisibility();
    expect(mode()).toBe("keyboard");
    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    fireEvent.mouseDown(document.body);
    expect(mode()).toBe("keyboard");
    pointerDown();
    expect(mode()).toBe("pointer");
    const button = document.createElement("button");
    document.body.append(button);
    button.focus();
    button.click();
    expect(mode()).toBe("pointer");
    button.remove();
  });

  it("switches before component keyboard handlers, even when they stop propagation", () => {
    uninstall = installFocusVisibility();
    pointerDown();
    const handler = (event: KeyboardEvent) => { expect(mode()).toBe("keyboard"); event.stopPropagation(); };
    document.body.addEventListener("keydown", handler);
    fireEvent.keyDown(document.body, { key: "ArrowDown" });
    document.body.removeEventListener("keydown", handler);
    expect(mode()).toBe("keyboard");
    pointerDown();
    fireEvent.keyDown(document.body, { key: "Tab", shiftKey: true });
    expect(mode()).toBe("keyboard");
  });

  it("ignores modifier-only keys and IME composition", () => {
    uninstall = installFocusVisibility();
    pointerDown();
    for (const key of ["Shift", "Control", "Alt", "Meta", "CapsLock", "Unidentified"]) fireEvent.keyDown(document.body, { key });
    fireEvent.keyDown(document.body, { key: "Enter", isComposing: true });
    fireEvent.keyDown(document.body, { key: "Process", keyCode: 229 });
    expect(mode()).toBe("pointer");
    fireEvent.keyDown(document.body, { key: "k", metaKey: true });
    expect(mode()).toBe("keyboard");
  });

  it("recognizes touch/pen input and removes its listeners on disposal", () => {
    uninstall = installFocusVisibility();
    for (const pointerType of ["touch", "pen", "mouse"]) {
      fireEvent.keyDown(document.body, { key: "Tab" });
      pointerDown(pointerType);
      expect(mode()).toBe("pointer");
    }
    uninstall(); uninstall = undefined;
    expect(mode()).toBeUndefined();
    pointerDown();
    fireEvent.keyDown(document.body, { key: "Tab" });
    expect(mode()).toBeUndefined();
  });

  it("finds an unfocused Safari pointer invoker without reviving disabled or removed controls", () => {
    uninstall = installFocusVisibility();
    const button = document.createElement("button");
    document.body.append(button);
    const event = new Event("pointerdown", { bubbles: true });
    Object.defineProperty(event, "pointerType", { value: "mouse" });
    button.dispatchEvent(event);
    expect(document.activeElement).toBe(document.body);
    expect(getFocusReturnTarget()).toBe(button);
    button.disabled = true;
    expect(getFocusReturnTarget()).toBeNull();
    button.disabled = false;
    button.remove();
    expect(getFocusReturnTarget()).toBeNull();
  });
});
