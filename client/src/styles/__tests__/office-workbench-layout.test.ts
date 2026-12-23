import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(resolve(process.cwd(), "src/styles/office-workbench.css"), "utf8");

describe("office workbench viewport scrolling contract", () => {
  it("activates the scrollbar gutter only through the layout-triggered modifier", () => {
    expect(css).toMatch(
      /\.office-workbench__viewport--stable-gutter\s*\{[^}]*scrollbar-gutter:\s*stable\s*\}/s,
    );
    expect(css).not.toMatch(/\.office-workbench__viewport\s*\{[^}]*scrollbar-gutter:\s*stable/s);
  });
});
