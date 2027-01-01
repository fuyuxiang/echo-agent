// Test only archived commits. Never install into, build, or switch branches in
// the operator's server checkout. The desktop side reads its own history too.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

export const serverRevisions = {
  ECHO_TEST_SERVER_DIST: "bba6268990d40f8d0adcba1fbba7aebcaba35f54",
  ECHO_TEST_PRE_MAIN_ONLY_SERVER_DIST: "e85799cf18a7ac45ad25cd974492bfca8b02783c",
  ECHO_TEST_PRE_DOCUMENT_SERVER_DIST: "95d3620403277443e5ffc68fbc5b0fc94f072403",
  ECHO_TEST_LEGACY_SERVER_DIST: "271747c0e099d4b03f69a2102c0c4803483fc83a",
};
export const desktopRevisions = {
  "4197ec4e8": "4197ec4e8c866c741c25218827be8207c917d389",
  b5be6b9ea: "b5be6b9ea09b932c676dd1b85c659fa63eca3bb4",
};
// Scenario identities, not just counts, guard against a duplicated matrix cell
// hiding a removed revision combination or a skipped upgrade path.
export const requiredCases = {
  "scripts/project-document-compat.test.mjs": [...Object.keys(desktopRevisions),"current"].flatMap(desktop =>
    [serverRevisions.ECHO_TEST_PRE_DOCUMENT_SERVER_DIST.slice(0,7),
      serverRevisions.ECHO_TEST_PRE_MAIN_ONLY_SERVER_DIST.slice(0,7),"current"].map(server =>
        `${desktop} desktop × ${server} server shares normally and sends only within the negotiated grant`)),
  "scripts/project-server-contract.test.mjs": [
    "connects real desktop assignment, authorization and task projection to Fastify",
    "sends local chat drafts once, reads the original screenshot and keeps files out of project assets",
    "routes the selected group screenshot to the verified main model exactly once",
    "preserves slide order and excludes hidden slides and notes in an actual PPTX upload",
    "confines search keywords and expert review to their separate authorizations",
    "renews a lost execution download only after lease expiry and rechecks withdrawal",
    "keeps a chat image separate until explicit promotion, even across replay and withdrawal",
    "reselects exactly one original attachment when assigning a task from a direct Echo reply",
  ],
  "scripts/project-echo-upgrade.test.mjs": [
    "upgrades a v33 group, restores its backup and rolls back analysis without backfilling permission",
    "cancels stored pre-upgrade grants, preserving old messages and files without replay",
  ],
};
const suites = Object.keys(requiredCases);
const root = resolve(import.meta.dirname, "..");
const repository = resolve(process.env.ECHO_TEST_SERVER_REPOSITORY || join(root, "../echo-agent-server"));

function summary(line) {
  console.log(line);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, line + "\n");
}

function verifyRevision(directory, revision) {
  const actual = execFileSync("git", ["--no-replace-objects", "-C", directory, "rev-parse", "--verify", revision + "^{commit}"],
    { encoding: "utf8" }).trim();
  assert.equal(actual, revision);
}

function prepare(temp) {
  for (const revision of Object.values(desktopRevisions)) verifyRevision(root, revision);
  for (const revision of Object.values(serverRevisions)) verifyRevision(repository, revision);
  const env = { ...process.env, GIT_NO_REPLACE_OBJECTS: "1", npm_config_audit: "false", npm_config_fund: "false" };
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  for (const [variable, revision] of Object.entries(serverRevisions)) {
    const cwd = join(temp, revision);
    mkdirSync(cwd);
    console.log(`Building ${variable} from echo-agent-server@${revision}`);
    execFileSync("git", ["--no-replace-objects", "-C", repository, "archive", "--output", join(cwd, "source.tar"),
      revision, "src", "tsconfig.json", "package.json", "package-lock.json"]);
    execFileSync("tar", ["-xf", "source.tar"], { cwd });
    const options = { cwd, env, stdio: "inherit", shell: process.platform === "win32" };
    execFileSync(npm, ["ci", "--no-audit", "--no-fund"], options);
    execFileSync(npm, ["run", "build"], options);
    env[variable] = join(cwd, "dist");
  }
  return env;
}

export function checkResults(report, publish = summary) {
  const { numTotalTests: total, numPassedTests: passed, numFailedTests: failed,
    numPendingTests: pending, numTodoTests: todo } = report;
  const skipped = pending + todo;
  publish(`Project compatibility — ${passed + failed} executed, ${passed} passed, ${failed} failed, ${skipped} skipped.`);
  assert.equal(report.numPassedTestSuites, suites.length, "Every project compatibility suite must pass");
  assert(total > 0 && total === passed && failed === 0 && skipped === 0, "Incomplete project compatibility coverage");
  const results = new Map(report.testResults.map(suite => [
    relative(root, suite.name).split(sep).join("/"), suite.assertionResults,
  ]));
  for (const [file, required] of Object.entries(requiredCases)) {
    const cases = results.get(file);
    assert(cases?.length >= required.length && cases.every(item => item.status === "passed"), `Missing required coverage in ${file}`);
    for (const name of required) {
      assert.equal(cases.filter(item => item.fullName === name).length, 1, `Missing or duplicate case in ${file}: ${name}`);
    }
  }
  assert.equal([...results.values()].reduce((count, cases)=>count+cases.length,0),total,"Inconsistent compatibility test count");
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const temp = mkdtempSync(join(tmpdir(), "echo-project-compat-"));
  try {
    let env;
    try {
      env = prepare(temp);
    } catch (error) {
      summary("Project compatibility unverified — 0 executed. Check both repository histories, server access and npm build prerequisites.");
      throw error;
    }
    const report = join(temp, "results.json");
    const result = spawnSync(process.execPath, [join(root, "node_modules/vitest/vitest.mjs"), "run", ...suites,
      "--reporter=default", "--reporter=json", "--outputFile.json=" + report, "--no-file-parallelism", "--maxWorkers=1"],
      { cwd: root, stdio: "inherit", env });
    if (result.error) throw result.error;
    let results;
    try {
      results = JSON.parse(readFileSync(report, "utf8"));
    } catch (error) {
      summary("Project compatibility unverified — Vitest did not produce a complete test report.");
      throw error;
    }
    checkResults(results);
    assert.equal(result.status, 0);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
