import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(resolve(process.cwd(), "src/styles/office-workbench.css"), "utf8");

describe("office workbench viewport scrolling contract", () => {
  it("reserves a stable scrollbar gutter only for the paged stage viewport", () => {
    expect(css).toMatch(
      /\.office-workbench__viewport:has\(>\s*\.office-workbench__stage\)\s*\{[^}]*scrollbar-gutter:\s*stable\s*\}/s,
    );
  });
});
