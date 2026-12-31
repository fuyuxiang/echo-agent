import { cleanNativeReviewEnvironment } from "./lib/native-review-isolation.mjs";
// Full host tests with isolated state. macOS preparation adds only local test
// signatures; it never changes operating-system checks or release identities.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { prepareMacosTestSignatures } from './prepare-macos-test-signatures.mjs';
import { runNativeTestProcess, reportNativeTestFailure } from './lib/native-test-process.mjs';
const verifyAutomationRestart = process.argv[2] === '--with-automation-restart' && process.platform === 'darwin';
const skillReloadSmoke = 'harness::skills::runtime_tests::resident_skill_reload_smoke';
assert.equal(process.argv.length, verifyAutomationRestart ? 3 : 2,
  'This entry runs all host tests and optionally --with-automation-restart on macOS');
await import('./prepare-office-tests.mjs');
const home = realpathSync(mkdtempSync(join(tmpdir(), 'echo-host-tests-')));
const clean = cleanNativeReviewEnvironment(process.env);
// A proxy can retain its upstream socket after the client cancels. Local
// transport assertions must observe the test client directly, as the fixed
// memory-shutdown acceptance already does. Preserve other bypass preferences.
const loopbackBypass = [...new Set(['127.0.0.1', 'localhost', '::1',
  ...(clean.NO_PROXY ?? '').split(','), ...(clean.no_proxy ?? '').split(',')]
  .map(value => value.trim()).filter(Boolean))].join(',');
const env = { ...clean, NO_PROXY: loopbackBypass, no_proxy: loopbackBypass,
  ECHO_AGENT_HOME: home };
console.log(`Isolated host test data: ${home}`);

async function runSkillReloadSmoke(command, args, options) {
  const selection = [...args, '--ignored', '--exact', skillReloadSmoke];
  const listing = spawnSync(command, [...selection, '--list'], { ...options, encoding: 'utf8' });
  assert.equal(listing.status, 0, listing.error?.message || listing.stderr);
  const cases = listing.stdout.split(/\r?\n/).filter(line => line.endsWith(': test'));
  assert.deepEqual(cases, [`${skillReloadSmoke}: test`], 'The resident skill reload smoke must be discovered as an ignored test');
  return runNativeTestProcess(command, selection, options);
}

// Exercise the ONNX staging code on every supported host, including a clean
// output tree and both Cargo layouts, before compiling the full application.
const contract = join(home, `ort-library-copy-tests${process.platform === "win32" ? ".exe" : ""}`);
let status = await runNativeTestProcess("rustc", ["--edition=2021", "--test",
  "third-party/rust/ort-sys/copy_libraries.rs", "-o", contract], { env });
if (status === 0) status = await runNativeTestProcess(contract, [], { env });
if (status !== 0) process.exit(status);
let preparation;
try {
  preparation = prepareMacosTestSignatures(env);
} catch (error) {
  reportNativeTestFailure(1, ["", error.stack ?? String(error)], env, "Native test preparation failed");
  throw error;
}
if (process.platform === 'darwin') {
  // A second Cargo build can relink a harness and discard its signature. Run
  // exactly the complete --lib --tests artifact set Cargo just compiled, with
  // Cargo's manifest-directory cwd and the same unfiltered test arguments.
  console.log(`Compiled host test programs: ${preparation.signed.length}`);
  for (const executable of preparation.signed) {
    console.log(`Running compiled host tests: ${executable}`);
    const status = await runNativeTestProcess(executable, ['--test-threads=2'],
      { cwd: realpathSync('src-tauri'), env });
    if (status !== 0) {
      process.exitCode = status;
      break;
    }
  }
  if (!process.exitCode) {
    const library = preparation.signed.find(path => basename(path).startsWith('echoagent_lib-'));
    assert.ok(library, 'Expected the signed desktop library harness');
    process.exitCode = await runSkillReloadSmoke(library, [],
      { cwd: realpathSync('src-tauri'), env });
    if (verifyAutomationRestart && !process.exitCode) {
      process.exitCode = await runNativeTestProcess(process.execPath,
        ['scripts/validate-automation-runtime-restart.mjs', library, '--fixture-stream-eof'], { env });
    }
  }
} else {
  process.exitCode = await runNativeTestProcess('cargo', ['test', '--locked', '--manifest-path', 'src-tauri/Cargo.toml',
    '--lib', '--tests', '-j', '2', '--', '--test-threads=2'], { env });
  if (!process.exitCode) {
    process.exitCode = await runSkillReloadSmoke('cargo', ['test', '--locked', '--manifest-path', 'src-tauri/Cargo.toml',
      '--lib', '-j', '2', '--'], { env });
  }
}
