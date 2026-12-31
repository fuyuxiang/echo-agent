import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { buildInputs, checkOfficeInventory, officeFiles, runtimePath, verifyOfficeResources, writeOfficeManifest } from "./lib/office-resources.mjs";
import {
  listTests, requireActive, requiredDesktopTools, requiredRuntime, samplerClient, samplerRecovery,
} from "./lib/required-rust-tests.mjs";
import { runNativeTestProcess } from "./lib/native-test-process.mjs";
import { checkResults, desktopRevisions, requiredCases, serverRevisions } from "./test-project-compat.mjs";
import { selectSuites, uiSuites } from "./run-ui-suites.mjs";

function temporary(t) {
  const root = mkdtempSync(join(tmpdir(), "echo-ci-tests-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("Office inventory detects missing and replaced files, stale inputs, and wrong runtime architecture", t => {
  const root = temporary(t);
  const directory = join(root, "中文 资源");
  const write = (file, data) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, data);
    if (file === join(directory,runtimePath)) chmodSync(file, 0o755);
  };
  for (const file of buildInputs) write(join(root, file), file);
  for (const file of officeFiles) write(join(directory, file), file);
  assert.throws(() => verifyOfficeResources(directory, root), /manifest.json/);
  writeOfficeManifest(directory, root);
  const manifest = verifyOfficeResources(directory, root);
  if (process.platform !== "win32") {
    chmodSync(join(directory,runtimePath),0o644);
    assert.throws(() => verifyOfficeResources(directory, root), /executable/);
    chmodSync(join(directory,runtimePath),0o755);
  }
  for (const stray of ["reader.mjs.echo-review-123",process.platform==="win32"?"node/bin/node":"node/node.exe"]) {
    write(join(directory,stray), "untracked payload");
    assert.throws(() => verifyOfficeResources(directory,root), /Unexpected Office/);
    if (stray.startsWith("node/")) {
      checkOfficeInventory(directory,join(root,"retired"));
      assert.ok(!existsSync(join(directory,stray)));
    } else {
      assert.throws(() => checkOfficeInventory(directory,join(root,"retired")), /Unexpected Office/);
      unlinkSync(join(directory,stray));
    }
  }
  assert.equal(manifest.arch, process.arch);
  assert.equal(manifest.platform, process.platform);
  assert.equal(manifest.node, process.versions.node);
  for (const file of ["reader.mjs", "worker.mjs", runtimePath, "fonts/LICENSE", "node/LICENSE", "licenses/docx-LICENSE"]) {
    const path = join(directory, file);
    write(path, "old or replaced");
    assert.throws(() => verifyOfficeResources(directory, root), /Stale Office resources/);
    unlinkSync(path);
    assert.throws(() => verifyOfficeResources(directory, root), /Missing or invalid/);
    write(path, file);
  }
  for (const file of ["pnpm-lock.yaml", "scripts/document-reader.mjs", "scripts/office-worker.mjs"]) {
    write(join(root, file), "changed source");
    assert.throws(() => verifyOfficeResources(directory, root), /Stale Office resources/);
    write(join(root, file), file);
  }
  write(join(directory, "manifest.json"), JSON.stringify({ ...manifest, arch: "wrong" }));
  assert.throws(() => verifyOfficeResources(directory, root), /runtime or inventory mismatch/);
  writeOfficeManifest(directory, root);
  assert.deepEqual(verifyOfficeResources(directory, root), manifest);
});

test("Rust discovery rejects retired names, ignored cases and a successful zero-test run", async t => {
  const root = temporary(t);
  const harness = join(root, "list.mjs");
  writeFileSync(harness, `const names = JSON.parse(process.env.NAMES);
    if (process.argv.includes("--list")) {
      for (const name of names) {
        if (!process.argv.includes("--ignored") || process.env.IGNORED === name) console.log(name + ": test");
      }
    }`);
  const required = [...samplerRecovery, ...samplerClient, ...requiredDesktopTools, ...requiredRuntime];
  const discover = ignored => listTests(process.execPath, [harness], {
    env: { ...process.env, NAMES: JSON.stringify(required), IGNORED: ignored },
  });
  const active = discover("");
  requireActive(active, required);
  assert.throws(() => requireActive(active, ["ambiguous_parallel_tools_retry_once_with_parallel_disabled"]), /Missing or ignored/);
  assert.throws(() => requireActive(discover(samplerRecovery[1]), required), /Missing or ignored/);
  const syntheticTests = ["fixture::first", "fixture::second"];
  const simulate = output => runNativeTestProcess(process.execPath, ["-e", `console.log(${JSON.stringify(output)})`],
    { requiredTests: syntheticTests, env: { ...process.env, GITHUB_ACTIONS: "false", NATIVE_TEST_OUTPUT: "" } });
  await assert.rejects(simulate("running 0 tests\ntest result: ok."), /did not pass/);
  await assert.rejects(simulate("test fixture::first ... ok"), /fixture::second/);
  assert.equal(await simulate(syntheticTests.map(name => `test ${name} ... ok`).join("\r\n")), 0);
});

test("CI UI matrix and local package scripts run the same eight required suites", () => {
  const matrix = JSON.parse(execFileSync(process.execPath, ["scripts/run-ui-suites.mjs", "--matrix"]));
  const expected = ["design", "select", "capability-catalog", "task-recovery", "themes", "theme-lifecycle", "contrast", "raster"];
  const pkg = JSON.parse(readFileSync("package.json"));
  assert.deepEqual(matrix, expected);
  assert.match(pkg.scripts["test:ui"], /^pnpm test:ui:ci && pnpm test:ui:extended$/);
  for (const platform of ["darwin", "win32", "linux"]) {
    assert.deepEqual(selectSuites([], platform).map(suite => suite.name), matrix);
  }
  assert.equal(new Set(uiSuites.map(suite => suite.name)).size, uiSuites.length);
  for (const suite of uiSuites) {
    assert(suite.required || suite.reason);
    assert(suite.script.endsWith(".mjs") ? existsSync(suite.script) : pkg.scripts[suite.script]);
  }
  assert.equal(selectSuites(["--extended"]).length, 38);
  const expand = (script, chain = []) => {
    assert.ok(!chain.includes(script), "UI script cycle: " + script);
    const command = pkg.scripts[script] ?? "node " + script;
    return command.split(/\s+&&\s+/).flatMap(step => {
      const alias = /^pnpm (?:run )?([^ ]+)$/.exec(step);
      return alias ? expand(alias[1], [...chain,script]) : [step];
    });
  };
  const registered = new Set(uiSuites.flatMap(suite => expand(suite.script)));
  for (const key of Object.keys(pkg.scripts)) {
    if (!key.startsWith("test:ui:") || ["test:ui:list","test:ui:ci","test:ui:extended"].includes(key)) continue;
    for (const step of expand(key)) assert.ok(registered.has(step), `Missing UI coverage: ${key} -> ${step}`);
  }
  const workflow = readFileSync(".github/workflows/ci.yml","utf8");
  const separate = [...workflow.matchAll(/^\s+run: pnpm (test:ui:[\w:-]+)\s*$/gm)].map(match=>match[1]);
  assert.deepEqual(separate.sort(),uiSuites.filter(s=>s.ciJob==="app-icons").map(s=>s.script).sort());
  assert.deepEqual(uiSuites.filter(s=>s.ciJob==="ui-checks").map(s=>s.name),expected);
  assert.throws(() => selectSuites(["focus-webkit"], "linux"), /requires darwin/);
  assert.throws(() => selectSuites(["retired-suite"]), /Unknown/);
  assert.throws(() => selectSuites([], "unsupported"), /requires/);
});

test("project integration reports actual counts and rejects partially skipped or missing suites", () => {
  assert.equal(new Set(Object.values(serverRevisions)).size, 4);
  for (const revision of [...Object.values(serverRevisions), ...Object.values(desktopRevisions)]) {
    assert.match(revision, /^[a-f0-9]{40}$/);
  }
  const testResults = Object.entries(requiredCases).map(([file, names]) => ({
    name: join(process.cwd(), file), assertionResults: names.map(fullName => ({ fullName,status: "passed" })),
  }));
  const complete = { testResults, numTotalTests: 19, numPassedTests: 19, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0, numPassedTestSuites: 3 };
  const lines = [];
  const check = overrides => checkResults({ ...complete, ...overrides }, line => lines.push(line));
  check({});
  assert.match(lines[0], /19 executed, 19 passed, 0 failed, 0 skipped/);
  assert.throws(() => check({ numPassedTests: 18, numPendingTests: 1 }), /Incomplete/);
  assert.match(lines[1], /18 executed, 18 passed, 0 failed, 1 skipped/);
  assert.throws(() => check({ numPassedTestSuites: 2 }), /Every/);
  assert.throws(() => check({ testResults: testResults.slice(1) }), /Missing required coverage/);
  for (const [index] of testResults.entries()) {
    const repeated = structuredClone(testResults);
    repeated[index].assertionResults[0] = repeated[index].assertionResults[1];
    assert.throws(() => check({ testResults:repeated }), /Missing or duplicate case/);
  }
  assert.throws(() => check({ numTotalTests: 0, numPassedTests: 0 }), /Incomplete/);
});
