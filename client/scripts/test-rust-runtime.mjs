// Include tests owned by the embedded Runtime, ChatState, Core, Tools and Sampler crates.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { lstatSync, mkdtempSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanNativeReviewEnvironment, withNativeReviewLoopbackBypass } from './lib/native-review-isolation.mjs';
import { ownedTestExecutables } from './prepare-macos-test-signatures.mjs';
import { reportNativeTestFailure, runNativeTestProcess, requireActiveNativeTests as requireActive } from './lib/native-test-process.mjs';
import {
  listTests, requiredDesktopTools, requiredRuntime, samplerClient, samplerRecovery, testNames,
} from './lib/required-rust-tests.mjs';

const recoveryOnly = process.argv[2] === '--sampler-recovery-release';
assert.equal(process.argv.length, recoveryOnly ? 3 : 2, 'Expected no arguments or --sampler-recovery-release');
const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const workspace = realpathSync(join(root, 'agent/crates/echo-agent-runtime'));
const target = join(root, recoveryOnly ? 'agent/target' : 'src-tauri/target');
const toolHome = homedir();
const home = realpathSync(mkdtempSync(join(tmpdir(), 'echo-runtime-tests-')));
const env = withNativeReviewLoopbackBypass({ ...cleanNativeReviewEnvironment(process.env),
  HOME: home, USERPROFILE: home, ECHO_AGENT_HOME: home,
  XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'data'), XDG_CACHE_HOME: join(home, 'cache'),
  CARGO_HOME: process.env.CARGO_HOME || join(toolHome, '.cargo'),
  RUSTUP_HOME: process.env.RUSTUP_HOME || join(toolHome, '.rustup'), CARGO_TARGET_DIR: target });
// Normal-mode auth/home contracts differ deliberately from native acceptance
// mode. Private HOME/data/config paths and stripped credentials isolate these
// unit tests without changing which production branch they exercise.
for (const name of ['ECHO_AGENT_REVIEW_ISOLATED', 'ECHO_DESKTOP_REVIEW', 'ECHO_DESKTOP_VALIDATION', 'RUST_MIN_STACK']) delete env[name];
if (process.platform === 'win32') {
  env.APPDATA = join(home, 'AppData/Roaming');
  env.LOCALAPPDATA = join(home, 'AppData/Local');
}
console.log(`Isolated Runtime library test data: ${home}`);
function buildHarness(packageName, directory, integrationTest) {
  const targetArgs = integrationTest ? ['--test', integrationTest] : ['--lib'];
  const build = spawnSync('cargo', ['test', '--locked', '--manifest-path', join(root, 'agent/Cargo.toml'),
    ...(recoveryOnly ? ['--release'] : []), '-p', packageName, ...targetArgs, '-j', '2', '--no-run', '--message-format=json'],
  { cwd: root, env, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'] });
  const messages = (build.stdout ?? '').split('\n').filter(Boolean).map(line => {
    try { return JSON.parse(line); } catch { return {}; }
  });
  for (const message of messages) {
    if (message.reason === 'compiler-message' && message.message?.rendered) process.stderr.write(message.message.rendered);
  }
  const failureTitle = `${packageName} test compilation failed`;
  if (build.status !== 0) {
    const errors = messages.filter(message => message.reason === 'compiler-message' && message.message?.level === 'error');
    const details = errors.map(({ message }) => message.rendered ?? message.message).join('\n');
    reportNativeTestFailure(build.status ?? 1, ['', details || build.error?.message || failureTitle], env, failureTitle);
  }
  assert.equal(build.status, 0, build.error?.message || failureTitle);
  const programs = ownedTestExecutables(messages, directory, realpathSync(target));
  assert.equal(programs.length, 1, `Expected exactly one ${packageName} test harness`);
  const program = programs[0];
  const binaryName = integrationTest ?? packageName.replaceAll('-', '_');
  assert.match(basename(program), new RegExp(`^${binaryName}-[a-f0-9]{16}(?:\\.exe)?$`));
  const stat = lstatSync(program);
  assert(stat.isFile() && !stat.isSymbolicLink());
  if (process.getuid) assert.equal(stat.uid, process.getuid());
  // Cargo on Windows can mix separators in artifact paths. Compare the
  // normalized paths while still rejecting a different target after resolution.
  assert.equal(relative(program, realpathSync(program)), '', 'Noncanonical Cargo test artifact');
  if (process.platform === 'darwin') {
    for (const args of [['--force', '--sign', '-', program], ['--verify', program]]) {
      const signed = spawnSync('/usr/bin/codesign', args, { env, encoding: 'utf8' });
      assert.equal(signed.status, 0, signed.stderr || `Local ${packageName} test signature failed`);
    }
  }
  return program;
}
async function runSamplerTests(requiredTests, target) {
  const directory = realpathSync(join(root, 'agent/crates/echo-agent-sampler'));
  const program = buildHarness('echo-agent-sampler', directory, target);
  const options = { cwd: directory, env: groupEnvironment(target ?? 'sampler-client') };
  const filters = ['--exact', ...requiredTests];
  requireActive(listTests(program, filters, options), requiredTests);
  return runNativeTestProcess(program, [...filters, '--test-threads=1', '--color=never', '--format=pretty'],
    { ...options, requiredTests });
}
if (recoveryOnly) {
  const status = await runSamplerTests(samplerRecovery, 'test_actor').catch(error => {
    console.error(error);
    reportNativeTestFailure(1, ['', String(error.stack ?? error)], env, 'Sampler recovery validation failed');
    return 1;
  });
  // GitHub Actions reads pipes. Wait for any pending diagnostics before exiting.
  await Promise.all([process.stdout, process.stderr].map(stream => new Promise(resolve => stream.write('', resolve))));
  process.exit(status);
}

const program = buildHarness('echo-agent-runtime', workspace);
const options = { cwd: workspace, env };
const discoveryOptions = { ...options, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 };
const listed = spawnSync(program, ['--list'], discoveryOptions);
assert.equal(listed.status, 0, listed.error?.message || listed.stderr);
const interruptedRequest = 'session::persistence::durable_update_tests::user_request_replay_survives_actor_abort_before_model_response: test';
assert(listed.stdout.includes(interruptedRequest), 'Refuse zero-test success or loss of the interrupted-request regression');
// libtest's ordinary --list also includes ignored tests. Presence alone does
// not prove that this critical regression will execute in the default suite.
const ignored = spawnSync(program, ['--ignored', '--list'], discoveryOptions);
assert.equal(ignored.status, 0, ignored.error?.message || ignored.stderr);
assert(!ignored.stdout.includes(interruptedRequest), 'The interrupted-request regression must execute, not remain ignored');
const allTests = new Set(testNames(listed.stdout));
const ignoredTests = new Set(testNames(ignored.stdout));
const actorFilter = 'session::acp_session::';
function groupEnvironment(label) {
  const groupHome = realpathSync(mkdtempSync(join(home, `${label}-`)));
  return { ...env, HOME: groupHome, USERPROFILE: groupHome, ECHO_AGENT_HOME: groupHome,
    XDG_CONFIG_HOME: join(groupHome, 'config'), XDG_DATA_HOME: join(groupHome, 'data'), XDG_CACHE_HOME: join(groupHome, 'cache'),
    ...(process.platform === 'win32' ? { APPDATA: join(groupHome, 'AppData/Roaming'), LOCALAPPDATA: join(groupHome, 'AppData/Local') } : {}) };
}
const groups = [
  // Some Runtime tests temporarily mutate process-wide config inputs. A
  // separate libtest worker could read those values before they are restored.
  { name: 'Runtime library/default test stack', args: ['--skip', actorFilter], threads: 1, env: groupEnvironment('library') },
  // spawn_session_on_thread in acp_session_impl/spawn.rs uses 8 MiB for
  // SessionActor and its sampler. Keep all other tests on their default stack.
  // This child-process setting also affects unspecified worker-thread stacks;
  // native host tests separately retain the ordinary worker environment.
  { name: 'SessionActor/production session stack', args: [actorFilter], threads: 2, env: { ...groupEnvironment('actor'), RUST_MIN_STACK: String(8 * 1024 * 1024) } },
];
for (const group of groups) {
  group.requiredTests = requiredRuntime.filter(name => name.startsWith(actorFilter) === (group.args[0] === actorFilter));
}
const covered = new Set();
for (const group of groups) {
  const discovery = spawnSync(program, [...group.args, '--list'], { ...discoveryOptions, env: group.env });
  assert.equal(discovery.status, 0, discovery.error?.message || discovery.stderr);
  const names = testNames(discovery.stdout);
  requireActive({ active: new Set(names.filter(name => !ignoredTests.has(name))) }, group.requiredTests);
  assert(names.some(name => !ignoredTests.has(name)), `${group.name} must execute real tests`);
  for (const name of names) {
    assert(allTests.has(name) && !covered.has(name), 'Runtime test groups must be disjoint subsets of the complete harness');
    covered.add(name);
  }
  console.log(`${group.name}: ${names.filter(name => !ignoredTests.has(name)).length} active, ${names.filter(name => ignoredTests.has(name)).length} ignored`);
}
assert.equal(covered.size, allTests.size, 'Every discovered Runtime test must belong to exactly one execution group');
let status = 0;
for (const group of groups) {
  console.log(`Running ${group.name}`);
  const result = await runNativeTestProcess(program,
    [...group.args, `--test-threads=${group.threads}`, '--color=never', '--format=pretty'],
    { ...options, env: group.env, requiredTests: group.requiredTests });
  if (result !== 0) status = result;
}
// Runtime library tests link ChatState without its cfg(test) request builder
// and compaction tests. Exercise those boundaries in their owning crate.
const chatWorkspace = realpathSync(join(root, 'agent/crates/echo-agent-chat-state'));
const chatProgram = buildHarness('echo-agent-chat-state', chatWorkspace);
const chatOptions = { cwd: chatWorkspace, env: groupEnvironment('chat-state') };
const chatTests = listTests(chatProgram, [], chatOptions);
for (const name of [
  'memory_refresh_discards_compaction_recall_but_preserves_live_and_human_text',
  'project_assignment_cannot_become_a_personal_preference_after_recompaction',
]) {
  assert([...chatTests.active].some(test => test.endsWith(`::${name}`)), `Missing active ChatState test: ${name}`);
}
console.log(`Running ChatState: ${chatTests.active.size} active, ${chatTests.ignored} ignored`);
const chatStatus = await runNativeTestProcess(chatProgram, ['--test-threads=2'], chatOptions);
if (chatStatus !== 0) status = chatStatus;
const coreWorkspace = realpathSync(join(root, 'agent/crates/echo-agent-core'));
const coreProgram = buildHarness('echo-agent-core', coreWorkspace);
const templateFilter = 'prompt::template::tests::';
const coreOptions = { cwd: coreWorkspace, env: groupEnvironment('prompt-templates') };
const templates = listTests(coreProgram, [templateFilter], coreOptions);
for (const name of ['test_encrypted_templates_not_stale', 'test_base_template_renders',
    'test_subagent_template_deterministic_across_renders']) {
  assert(templates.active.has(`${templateFilter}${name}`), `Missing active prompt template test: ${name}`);
}
const coreStatus = await runNativeTestProcess(coreProgram, [templateFilter, '--test-threads=2'], coreOptions);
if (coreStatus !== 0) status = coreStatus;
const skillPromptFilter = 'prompt::skills::tests::';
const skillPromptTests = listTests(coreProgram, [skillPromptFilter], coreOptions);
for (const name of [
  'disabled_bundled_skill_is_not_loaded_by_an_expert',
  'preloaded_skill_reconciliation_preserves_session_instructions_and_migrates_legacy',
]) {
  assert(skillPromptTests.active.has(`${skillPromptFilter}${name}`), `Missing active expert skill prompt regression: ${name}`);
}
const skillPromptStatus = await runNativeTestProcess(coreProgram, [skillPromptFilter, '--test-threads=1'], coreOptions);
if (skillPromptStatus !== 0) status = skillPromptStatus;
const toolsWorkspace = realpathSync(join(root, 'agent/crates/echo-agent-tools'));
const toolsProgram = buildHarness('echo-agent-tools', toolsWorkspace);
const reminderFilter = 'reminders::task_completion::tests::';
const toolsEnv = groupEnvironment('tool-reminders');
const toolsOptions = { cwd: toolsWorkspace, env: toolsEnv };
const reminderTests = listTests(toolsProgram, [reminderFilter], toolsOptions);
for (const name of ['format_bash_completion_pointer_form_is_small', 'format_between_turn_bash_completions_uses_pointer',
  'format_bash_completion_reconciles_existing_work_with_latest_state']) {
  assert(reminderTests.active.has(`${reminderFilter}${name}`), `Missing active tool reminder regression: ${name}`);
}
console.log(`Running tool reminder contracts: ${reminderTests.active.size} active, ${reminderTests.ignored} ignored`);
const toolsStatus = await runNativeTestProcess(toolsProgram, [reminderFilter, '--test-threads=2'], toolsOptions);
if (toolsStatus !== 0) status = toolsStatus;
const skillTrackerTest = 'types::skill_discovery_tracker::tests::update_startup_baseline_reconciles_enablement_for_a_discovered_copy';
const skillTracker = listTests(toolsProgram, ['--exact', skillTrackerTest], toolsOptions);
assert(skillTracker.active.has(skillTrackerTest), `Missing active Skill discovery regression: ${skillTrackerTest}`);
const skillTrackerStatus = await runNativeTestProcess(toolsProgram, ['--exact', skillTrackerTest], toolsOptions);
if (skillTrackerStatus !== 0) status = skillTrackerStatus;
const desktopToolFilters = ['desktop_office::tests::', 'desktop_outputs::tests::', 'implementations::read_file::document::tests::',
  'implementations::echo_agent_build::todo::tests::', 'implementations::echo_agent_build::read_file::tests::'];
const desktopTools = listTests(toolsProgram, desktopToolFilters, toolsOptions);
requireActive(desktopTools, requiredDesktopTools);
assert([...desktopTools.active].some(name => name.endsWith('::explicit_full_coverage_requires_every_attachment_and_survives_resume')),
  'Missing the full attachment coverage regression test');
console.log(`Running desktop file and plan tools: ${desktopTools.active.size} active, ${desktopTools.ignored} ignored`);
const desktopToolsStatus = await runNativeTestProcess(toolsProgram, [...desktopToolFilters, '--test-threads=1', '--color=never', '--format=pretty'], {
  ...toolsOptions, env: groupEnvironment('desktop-file-and-plan-tools'), requiredTests: requiredDesktopTools,
});
if (desktopToolsStatus !== 0) status = desktopToolsStatus;
for (const [packageName, directory, target, criticalTests] of [
  ['echo-agent-runtime', workspace, 'test_echo_agent_session_update', [
    'test_echo_agent_session_notification_storage_roundtrip', 'test_turn_completed_round_trips_through_storage',
  ]],
  ['echo-agent-sampler', realpathSync(join(root, 'agent/crates/echo-agent-sampler')), 'chat_stream_termination', [
    'guard_partial_text_never_retries_or_completes', 'messages_truncation_after_visible_output_fails_without_retry',
    'responses_truncation_after_a_tool_call_fails_without_dispatchable_output',
    'responses_completed_rejects_conflicting_parent_before_accepting_tools_or_text',
    'responses_unfinished_call_rejects_every_call_in_the_final_snapshot',
    'cancellation_stops_a_model_request_waiting_for_headers',
  ]],
  ['echo-agent-sampler', realpathSync(join(root, 'agent/crates/echo-agent-sampler')), 'model_dispatch_policy', [
    'current_policy_guards_the_wire_model_for_each_backend_and_attempt',
  ]],
]) {
  const program = buildHarness(packageName, directory, target);
  const options = { cwd: directory, env: groupEnvironment(target) };
  const tests = listTests(program, [], options);
  for (const name of criticalTests) assert(tests.active.has(name), `Missing active ${target} test: ${name}`);
  console.log(`Running ${target}: ${tests.active.size} active, ${tests.ignored} ignored`);
  const result = await runNativeTestProcess(program, ['--test-threads=1'], options);
  if (result !== 0) status = result;
}
const clientStatus = await runSamplerTests(samplerClient);
const recoveryStatus = await runSamplerTests(samplerRecovery, 'test_actor');
process.exitCode = recoveryStatus || clientStatus || status;
