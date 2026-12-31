import { afterEach, beforeAll, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { createServer, normalizePath, preprocessCSS, resolveConfig, transformWithEsbuild } from "vite";
import { createUiReviewBaseline } from "./ui-review-baseline.mjs";

const cleanups = [];
// Vite starts the compiler service lazily. Make compiler startup a suite
// prerequisite so neither fixture mode pays that cost inside transformRequest.
beforeAll(async () => {
  const ready = await transformWithEsbuild("export const view = <span />", "baseline-startup.tsx", {tsconfigRaw:"{}"});
  expect(ready.code).toContain("span");
});
afterEach(() => { while (cleanups.length) cleanups.pop()(); });

function createRepository() {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "echo-baseline-test-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const write = (name, text) => {
    const file = join(root, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  const commit = (message) => {
    git("add", ".");
    git("-c", "user.name=UI Review", "-c", "user.email=ui-review@example.invalid", "commit", "-qm", message);
  };
  git("init", "-q");
  return { root, write, git, commit };
}

function createCheckoutAlias(root) {
  const aliasParent = mkdtempSync(join(tmpdir(), "echo-baseline-alias-"));
  cleanups.push(() => rmSync(aliasParent, { recursive: true, force: true }));
  const alias = join(aliasParent, "checkout");
  symlinkSync(root, alias, "junction");
  return alias;
}

it("compiles nested CSS imports from HEAD and preserves the HEAD fixture entry order", { timeout: 20_000 }, async () => {
  const { root, write, git, commit } = createRepository();
  write("src/styles/index.css", '@import "./nested.css"; .head-entry { color: red; }');
  write("src/styles/nested.css", '@import "../theme/tokens.css"; .head-nested { color: blue; }');
  write("src/theme/tokens.css", ':root { --baseline-only: green; }');
  write("scripts/fixtures/review.tsx", 'import "../../src/styles/index.css"; export const version = "head";');
  write("index.html", '<!doctype html><html data-source="head"></html>');
  commit("Baseline fixture");
  const originalRevision = git("rev-parse", "HEAD").toString().trim();
  write("src/styles/index.css", '.working-entry { color: black; }');
  write("src/styles/nested.css", '.working-nested { color: black; }');
  write("scripts/fixtures/review.tsx", 'import "../../src/styles/new.css"; export const version = "working";');
  write("src/styles/new.css", '.working-only { color: black; }');
  write("index.html", '<!doctype html><html data-source="working"></html>');
  rmSync(join(root,"src/theme/tokens.css"));

  const baseline = createUiReviewBaseline(root);
  cleanups.push(baseline.close);
  expect(baseline.plugin.load(join(root,"scripts/fixtures/review.tsx"))).toContain('version = "head"');
  expect(baseline.plugin.transformIndexHtml.handler("working",{path:"/"})).toContain('data-source="head"');
  expect(baseline.plugin.transformIndexHtml.handler("fixture",{path:"/__ui-review"})).toBe("fixture");
  const stylesheet = baseline.plugin.resolveId("../../src/styles/index.css",join(root,"scripts/fixtures/review.tsx"));
  const config = await resolveConfig({configFile:false,root,logLevel:"silent"},"serve");
  const { code } = await preprocessCSS(readFileSync(stylesheet,"utf8"),stylesheet,config);
  expect(code).toContain("--baseline-only: green");
  expect(code).toContain(".head-nested"); expect(code).toContain(".head-entry");
  expect(code).not.toContain("working");
  expect(baseline.plugin.resolveId("/src/styles/index.css?inline")).toBe(`${stylesheet}?inline`);
  for (const name of ["src/styles/new.css", "src/new.json"]) {
    expect(() => baseline.plugin.resolveId(`/${name}`)).toThrow(`Baseline asset is absent from ${originalRevision}: ${name}`);
  }
  expect(() => baseline.plugin.load(join(root,"src/new-feature.tsx"))).toThrow("Baseline source is absent");
  expect(baseline.plugin.resolveId("some-package/styles.css")).toBeNull();
  const sharedFixture = createUiReviewBaseline(root, { currentFixtures: true });
  cleanups.push(sharedFixture.close);
  expect(sharedFixture.plugin.load(join(root,"scripts/fixtures/review.tsx"))).toBeNull();
  expect(sharedFixture.plugin.load(join(root,"src/styles/index.css"))).toContain(".head-entry");
  expect(sharedFixture.plugin.load(join(root,"src/styles/index.css"))).not.toContain("working");
  baseline.close(); expect(existsSync(baseline.directory)).toBe(false);
  // A saved review must remain reproducible after the fixes are committed.
  commit("Updated fixture");
  const pinned = createUiReviewBaseline(root, { revision: originalRevision, currentFixtures: true });
  cleanups.push(pinned.close);
  expect(pinned.revision).toBe(originalRevision);
  expect(pinned.plugin.load(join(root,"src/styles/index.css"))).toContain(".head-entry");
  expect(pinned.plugin.load(join(root,"scripts/fixtures/review.tsx"))).toBeNull();
});

it("keeps Vite filesystem URLs inside the archived source tree", async () => {
  const { root, write, commit } = createRepository();
  write("src/deleted module/index.ts", 'export const value = "archived module";');
  write("scripts/fixtures/review.tsx", 'export const fixture = "head";');
  write("index.html", "<!doctype html>");
  commit("Baseline fixture");
  rmSync(join(root, "src/deleted module"), { recursive: true });

  const baseline = createUiReviewBaseline(root);
  cleanups.push(baseline.close);
  const worktreeFile = join(root, "src/deleted module/index.ts");
  const archivedFile = join(baseline.directory, "src/deleted module/index.ts");
  const fsUrl = path => `/@fs/${normalizePath(path).replace(/^\//, "")}`;
  const options = { isEntry: false };
  const resolvedWorktreeId = `${normalizePath(worktreeFile)}?import`;
  const worktreeRequests = [fsUrl(worktreeFile), pathToFileURL(worktreeFile).href];
  const archivedIds = [normalizePath(archivedFile), fsUrl(archivedFile), pathToFileURL(archivedFile).href];
  if (process.platform === "win32") {
    worktreeRequests.push(`/${normalizePath(worktreeFile)}`);
    archivedIds.push(`/${normalizePath(archivedFile)}`);
    // Vite may return a different drive-letter case after a native realpath.
    archivedIds.push(archivedIds[0].replace(/^([a-z]):/i, (_, drive) =>
      `${drive === drive.toUpperCase() ? drive.toLowerCase() : drive.toUpperCase()}:`));
  }
  for (const request of worktreeRequests) {
    expect(baseline.plugin.resolveId(`${request}?import`, undefined, options)).toBe(resolvedWorktreeId);
    expect(baseline.plugin.load(`${request}?import`)).toContain("archived module");
  }

  const meta = { source: "fixture" };
  const resolveArchived = id => baseline.plugin.resolveId.call({ resolve: async () => ({ id: `${id}?import`, meta }) },
    "./deleted module", pathToFileURL(join(root, "src/barrel.ts")).href, options);
  for (const id of archivedIds) {
    expect(await resolveArchived(id)).toEqual({ id: resolvedWorktreeId, meta });
  }
  expect(await resolveArchived(pathToFileURL(worktreeFile).href)).toBeNull();
  expect(await resolveArchived(`${normalizePath(baseline.directory)}-other/src/escape.ts`)).toBeNull();
});

it("loads the baseline when Vite resolves a native spelling of the checkout", () => {
  const { root, write, commit } = createRepository();
  write("src/module.ts", 'export const value = "archived";');
  write("scripts/fixtures/review.tsx", 'export const fixture = "head";');
  write("index.html", "<!doctype html>");
  commit("Baseline fixture");
  write("src/module.ts", 'export const value = "current";');

  const alias = createCheckoutAlias(root);
  const baseline = createUiReviewBaseline(alias);
  cleanups.push(baseline.close);
  const native = realpathSync.native(join(root, "src/module.ts"));
  expect(baseline.root).toBe(realpathSync.native(root));
  expect(baseline.plugin.resolveId(pathToFileURL(native).href, undefined, {}))
    .toBe(normalizePath(native));
  expect(baseline.plugin.load(native)).toContain('"archived"');
  expect(baseline.plugin.load(join(alias, "src/module.ts"))).toContain('"archived"');
});

it.each([false, true])("transforms deleted archived TypeScript modules with currentFixtures=%s", async (currentFixtures) => {
  const { root, write, commit } = createRepository();
  const fixture = 'export { DeletedView, deletedValue, styles, Worker } from "../../src/barrel";';
  write("scripts/fixtures/review.tsx", `${fixture} export const fixture = "committed fixture";`);
  write("src/barrel.ts", `
    export { DeletedView } from "./deleted/View";
    export { deletedValue } from "@/deleted";
    export { default as styles } from "@/styles/content.css?raw";
    export { default as Worker } from "@/worker.ts?worker";
  `);
  write("src/deleted/View.tsx", 'export const DeletedView = <span>archived view</span>;');
  write("src/deleted/index.ts", 'export const deletedValue = "archived alias";');
  write("src/styles/content.css", ".archived-raw { color: red; }");
  write("src/worker.ts", 'self.postMessage("worker body");');
  write("index.html", "<!doctype html>");
  commit("Baseline fixture");
  rmSync(join(root, "src/deleted"), { recursive: true });
  write("src/barrel.ts", 'export const current = "current barrel";');
  write("src/styles/content.css", ".current-raw { color: blue; }");
  write("src/worker.ts", 'self.postMessage("current worker body");');
  write("scripts/fixtures/review.tsx", `${fixture} export const fixture = "current fixture";`);

  const baseline = createUiReviewBaseline(createCheckoutAlias(root), { currentFixtures });
  cleanups.push(baseline.close);
  const server = await createServer({
    root: baseline.root,
    configFile: false,
    logLevel: "silent",
    plugins: [baseline.plugin],
    resolve: { alias: { "@": join(baseline.root, "src") } },
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, ws: false, preTransformRequests: false, fs: { allow: [baseline.root, baseline.directory] } },
  });
  try {
    const entry = await server.transformRequest("/scripts/fixtures/review.tsx");
    expect(entry.code).toContain(currentFixtures ? "current fixture" : "committed fixture");
    const barrelRequest = entry.code.match(/"([^"]*\/src\/barrel\.ts(?:\?[^"]*)?)"/)?.[1];
    expect(barrelRequest).toMatch(/\/src\/barrel\.ts(?:\?|$)/);
    const barrel = await server.transformRequest(barrelRequest);
    expect(barrel.code).not.toContain("current barrel");
    expect(barrel.code).toContain("/src/deleted/View.tsx");
    expect(barrel.code).toContain("/src/deleted/index.ts");
    const directBarrel = await server.transformRequest("/src/barrel.ts");
    expect(directBarrel.code).not.toContain("current barrel");
    expect(directBarrel.code).toContain("/src/deleted/View.tsx");
    expect((await server.transformRequest("/src/deleted/View.tsx")).code).toContain("archived view");
    expect((await server.transformRequest("/src/deleted/index.ts")).code).toContain("archived alias");
    const cssRequest = barrel.code.match(/"([^"]+\/content\.css\?[^"]*raw[^"]*)"/)?.[1];
    expect(cssRequest).toBeDefined();
    expect((await server.transformRequest(cssRequest)).code).toContain(".archived-raw");
    const workerRequest = barrel.code.match(/"([^"]+\/worker\.ts\?worker)"/)?.[1];
    expect(workerRequest).toBeDefined();
    const wrapper = await server.transformRequest(workerRequest);
    const workerEntry = wrapper.code.match(/"([^"]+\/worker\.ts\?worker_file&type=module)"/)?.[1];
    expect(workerEntry).toBeDefined();
    expect((await server.transformRequest(workerEntry)).code).toContain('postMessage("worker body")');
    expect(existsSync(join(root, "src/deleted"))).toBe(false);
  } finally {
    await server.close();
  }
});
