import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { confirmNativeReviewWorkspace } from './lib/native-core-workspace-picker.mjs';
import { confirmNativeProjectSave } from './lib/native-project-save-picker.mjs';
import { captureReviewModelLogs } from './lib/native-review-model.mjs';
import { activateNativeReviewWindow, assertNativeReviewSessionUnlocked } from './lib/native-review-window.mjs';
import { login, nativeEnvironment, prepareNativeProjectAccount, readPlan, saveJson } from './validate-two-account-project.mjs';

const phases = [
  { name: 'project-ui-owner-setup', account: 0, workspace: 'owner-native-workspace', last: 'owner-discussion-and-expert-reply' },
  { name: 'project-ui-reviewer-conversation', account: 1, workspace: 'reviewer-native-workspace', last: 'reviewer-observed-proactive-expert' },
  { name: 'project-ui-owner-delivery', account: 0, last: 'owner-published-file-from-desktop' },
  { name: 'project-ui-reviewer-acceptance', account: 1, last: 'reviewer-recalled-both-human-sources' },
];
const artifact = 'project-result.md';
const guards = /^\/private\/tmp\/echo-native-review-project-[A-Za-z0-9_-]+$/;
const evidenceDirectory = /^\/private\/tmp\/echo-project-full-ui-evidence-[A-Za-z0-9_-]+$/;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const readJson = path => JSON.parse(readFileSync(path, 'utf8'));

function ordinary(path, isDirectory, mode) {
  const metadata = lstatSync(path);
  assert(realpathSync(path) === path && metadata.uid === process.getuid() && !metadata.isSymbolicLink()
    && (isDirectory ? metadata.isDirectory() : metadata.isFile()) && (metadata.mode & 0o777) === mode,
  'Use only paths owned by the isolated project review');
}

function readProfile(home, plan, index) {
  assert(guards.test(home));
  ordinary(home, true, 0o700);
  const path = join(home, 'organization-profile.json');
  ordinary(path, false, 0o600);
  const profile = readJson(path);
  assert(new URL(profile.serverUrl).origin === plan.origin && profile.username === plan.accounts[index].username
    && profile.userId && profile.deviceId, 'Unexpected authenticated organization profile');
  return profile;
}

function prepareWorkspace(home) {
  const cwd = join(home, 'workspaces/default');
  mkdirSync(cwd, { recursive: true, mode: 0o700 });
  for (const folder of [dirname(cwd), cwd]) {
    const stats = lstatSync(folder);
    assert(stats.isDirectory() && stats.uid === process.getuid() && realpathSync(folder) === folder);
    chmodSync(folder, 0o700);
  }
  return cwd;
}

function validateFile(path) {
  const info = lstatSync(path);
  assert(info.isFile() && info.size > 0 && info.size <= 1024 * 1024 && info.uid === process.getuid()
    && realpathSync(path) === path, 'Expected a bounded regular file owned by the fixture');
  return readFileSync(path);
}

function buildFixture() {
  const names = ['project-conversation-ui-flow.js', 'project-reviewer-ui-flow.js', 'native-two-account-project-ui.js'];
  return Buffer.from(names.map(name => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')).join('\n;\n'));
}

function signal(path, scope) {
  if (!existsSync(path)) return null;
  let value;
  try { value = readJson(path); } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  assert(value.nonce === scope.nonce, 'Unexpected native UI signal nonce');
  return value;
}

async function nativePhase(binary, scope, phase, fixture, output, attempt) {
  const progress = join(scope.cwd, 'project-ui-progress.json');
  const checkpoint = join(scope.cwd, 'project-ui-checkpoint.json');
  const workspacePicker = join(scope.cwd, 'project-workspace-picker-ready.json');
  const savePicker = join(scope.cwd, 'project-download-picker-ready.json');
  const reportPath = join(scope.home, 'native-review.json');
  for (const path of [progress, checkpoint, workspacePicker, savePicker, reportPath]) rmSync(path, { force: true });
  const fixturePath = join(scope.home, 'native-project-ui-fixture.private.js');
  rmSync(fixturePath, { force: true });
  writeFileSync(fixturePath, fixture, { mode: 0o600, flag: 'wx' });
  saveJson(join(scope.home, 'native-project-manifest.private.json'), scope);
  const prefix = `${String(attempt).padStart(2, '0')}-${phase.name}`;
  const started = Date.now();
  const child = spawn(binary, ['--data-home', scope.home], { cwd: scope.cwd,
    env: nativeEnvironment(scope.home, scope.serverUrl, phase.name), stdio: ['ignore', 'pipe', 'pipe'] });
  const logs = captureReviewModelLogs(child, join(output, `${prefix}.log`), { apiKey: null });
  let termination;
  child.on('error', () => { termination = { error: true }; });
  const closed = new Promise(resolve => child.once('close', (code, signal) => {
    termination ??= { code, signal }; resolve(termination);
  }));
  let lastStep, status, failure, workspaceSelected = false, saved = false, nextActivation = 0, workspaceStarted = 0;
  let bestCheckpoint;
  const stop = () => { if (!termination) child.kill('SIGTERM'); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    while (!termination && Date.now() - started < 21 * 60_000) {
      if (Date.now() >= nextActivation) {
        if (child.pid) activateNativeReviewWindow(child.pid);
        nextActivation = Date.now() + 12_000;
      }
      const state = signal(progress, scope);
      if (state?.step && state.step !== lastStep) {
        assert(state.phase === scope.phase);
        lastStep = state.step;
        console.log(`${phase.name} ${lastStep}`);
      }
      bestCheckpoint = signal(checkpoint, scope) ?? bestCheckpoint;
      const pick = !workspaceSelected && signal(workspacePicker, scope);
      if (pick) {
        assert(pick.cwd === scope.cwd && phase.workspace, 'Unexpected native picker request');
        workspaceStarted ||= Date.now();
        try {
          workspaceSelected = confirmNativeReviewWorkspace({ pid: child.pid, home: scope.home, cwd: scope.cwd, kind: 'project' });
        } catch (error) {
          if (!String(error).includes('Owned picker is not at the proposed workspace') || Date.now() - workspaceStarted > 24_000) throw error;
        }
      }
      const save = !saved && signal(savePicker, scope);
      if (save) {
        assert(phase === phases[3] && save.cwd === scope.cwd && save.filename === artifact, 'Unexpected native save request');
        saved = confirmNativeProjectSave({ pid: child.pid, home: scope.home, cwd: scope.cwd, filename: artifact });
      }
      await Promise.race([closed, delay(450)]);
    }
    assert(termination, `Native phase exceeded its deadline at ${lastStep ?? 'startup'}`);
    await logs.finished;
    if (existsSync(reportPath)) {
      status = readJson(reportPath);
      saveJson(join(output, `${prefix}.json`), status);
    }
    assert(termination.code === 0 && !termination.signal && !logs.incomplete && !logs.overflow, 'Native application did not exit normally');
    assert(status?.nonce === scope.nonce && status.phase === phase.name && status.home === scope.home
      && status.fixtureSha256 === scope.fixtureSha256 && status.pureBusinessUi === true
      && status.nativeContext?.pid === child.pid && status.nativeContext?.evaluations === 1
      && status.identity?.userId === scope.expectedUserId && status.identity.modelId === scope.modelId,
    'Native evidence does not match the current isolated UI fixture launch');
    assert(status.passed && !status.errors?.length && status.checkpoints[phase.last],
      status.errors?.[0] ?? `Native UI stopped at ${lastStep ?? 'startup'}`);
    if (phase.workspace && status.checkpoints[phase.workspace]?.viaNativePicker && !scope.expected.checkpoints[phase.workspace]) {
      assert(workspaceSelected, 'The test did not observe the native workspace selection');
    }
    if (phase === phases[3] && !scope.expected.checkpoints['reviewer-downloaded-and-accepted']) assert(saved, 'The test did not observe the native download save');
  } catch (error) { failure = String(error.message).slice(0, 5000); }
  finally {
    if (!termination) {
      child.kill('SIGTERM');
      await Promise.race([closed, delay(1800)]);
      if (!termination) child.kill('SIGKILL');
      await closed;
    }
    await logs.finished;
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    rmSync(fixturePath, { force: true });
  }
  return { status, bestCheckpoint, failure, lastStep, workspaceSelected, saved, prefix };
}

async function main(executable, privatePlan, existing) {
  assert(process.platform === 'darwin', 'Real native UI acceptance runs on macOS');
  const binary = realpathSync(resolve(executable));
  const binaryBytes = readFileSync(binary);
  assert(binaryBytes.includes('Isolated project UI review fixture digest or size differs from the manifest'),
    'Rebuild the separate native executable with --features tauri/custom-protocol,project-ui-review');
  const binarySha256 = sha(binaryBytes);
  const fixture = buildFixture(), fixtureSha256 = sha(fixture);
  const plan = readPlan(privatePlan);
  assert(new URL(plan.origin).protocol === 'https:' && !plan.knowledgeScopeIds?.length, 'Use HTTPS and a synthetic project-only knowledge scope');
  assertNativeReviewSessionUnlocked();
  const response = await fetch(`${plan.origin}/api/v1/health`, { redirect: 'error', signal: AbortSignal.timeout(20_000) });
  assert(response.ok, 'The organization service is unavailable');
  const health = await response.json();
  const organizationModel = health.models?.chat?.model;
  assert(health.ok && health.schemaVersion >= 23 && health.models?.chat?.configured && organizationModel, 'The real project model and migrations through 023 are required');
  const projectConversationModel = plan.projectModelId ?? organizationModel;
  const modelId = `organization/${organizationModel}`;
  const output = existing ? realpathSync(resolve(existing)) : mkdtempSync('/private/tmp/echo-project-full-ui-evidence-');
  assert(evidenceDirectory.test(output));
  ordinary(output, true, 0o700);
  const resultPath = join(output, 'result.json');
  console.log(`Private full UI evidence ${output}`);
  let result;
  if (existing) {
    ordinary(resultPath, false, 0o600);
    result = readJson(resultPath);
    assert(result.kind === 'two-account-native-project-ui' && result.origin === plan.origin && result.modelId === modelId
      && result.projectConversationModel === projectConversationModel && !result.passed, 'This is not an unfinished matching UI acceptance');
    for (const attempt of result.attempts) attempt.binarySha256 ??= result.binarySha256;
  } else {
    const nonce = randomBytes(16).toString('hex'), sourceMarker = `SOURCE-${randomBytes(16).toString('hex')}`;
    result = { kind: 'two-account-native-project-ui', version: 1, origin: plan.origin, schemaVersion: health.schemaVersion,
      modelId, projectConversationModel, nonce, homes: [], phases: {}, attempts: [], passed: false,
      state: { projectName: `双账号桌面验收-${nonce.slice(0, 10)}`, fileName: artifact, sourceMarker, fileNeedle: sourceMarker,
        contextMarker: `CONTEXT-${nonce}-INITIAL`, taskTitle: `合成源文件核验-${nonce.slice(0, 10)}`, expertMode: 'proactive',
        proactiveBody: '我准备只交合计并省掉原始 SOURCE 标记。请针对来源可追溯性会失效这一风险主动指出必须补的验收条件。',
        expertInstructions: `你是负责数据可追溯性和验收的专家。明确被提及时给出可操作建议并完整包含标记 EXPERT-${nonce}；即使没有被提及，任何准备省略原始 SOURCE 标记的讨论都应主动补充风险和核对办法。`,
        expectedExpertText: `EXPERT-${nonce}`, taskDescription: '仅从当前工作目录读取 source.csv。计算 amount 列所有数字的合计，原样提取 source_marker 行值。使用文件写入工具生成 project-result.md，写入 TOTAL=<实际合计>、原样 SOURCE 标记以及项目指令中的 CONTEXT 标记。禁止 shell、外部网络、子代理和其他文件。',
        taskAcceptance: '真实文件包含计算得到的 TOTAL、准确的原始来源标记和最新项目上下文标记。' },
      checkpoints: {}, startedAt: new Date().toISOString() };
    saveJson(resultPath, result);
  }
  while (result.homes.length < 2) {
    const profile = await prepareNativeProjectAccount(binary, plan, plan.accounts[result.homes.length]);
    result.homes.push(dirname(profile));
    saveJson(resultPath, result);
  }
  const profiles = result.homes.map((home, index) => readProfile(home, plan, index));
  assert(profiles[0].userId !== profiles[1].userId, 'The profiles must belong to genuinely different accounts');
  result.accountIds = profiles.map(profile => profile.userId);
  result.binarySha256 = binarySha256;
  const workspaces = result.homes.map(prepareWorkspace);
  const input = join(workspaces[0], 'source.csv');
  const source = `item,amount\nalpha,7\nbeta,11\nsource_marker,${result.state.sourceMarker}\n`;
  if (!existsSync(input)) writeFileSync(input, source, { mode: 0o600, flag: 'wx' });
  assert.equal(validateFile(input).toString('utf8'), source);
  for (const phase of phases) {
    if (result.phases[phase.name]?.passed) continue;
    const attempt = result.attempts.length + 1;
    const profile = profiles[phase.account];
    const scope = { schema: 1, home: result.homes[phase.account], cwd: workspaces[phase.account], nonce: result.nonce,
      phase: phase.name, expectedUserId: profile.userId, expectedUsername: profile.username, serverUrl: profile.serverUrl, modelId, fixtureSha256,
      expected: { state: { ...result.state, resume: Boolean(existing) }, checkpoints: result.checkpoints,
        reviewerUserId: profiles[1].userId, reviewerUsername: profiles[1].username, projectConversationModel } };
    const current = await nativePhase(binary, scope, phase, fixture, output, attempt);
    const latest = current.status ?? current.bestCheckpoint;
    if (latest?.state) result.state = latest.state;
    if (latest?.checkpoints) result.checkpoints = latest.checkpoints;
    const evidence = { phase: phase.name, binarySha256, fixtureSha256, nativeReport: `${current.prefix}.json`, passed: !current.failure,
      lastStep: current.lastStep, ...(current.failure ? { failure: current.failure } : {}) };
    result.attempts.push(evidence);
    result.phases[phase.name] = evidence;
    if (!current.failure && phase === phases[2]) {
      const file = validateFile(join(workspaces[0], artifact));
      assert(file.includes('TOTAL=18') && file.includes(result.state.sourceMarker) && file.includes(result.state.contextMarker));
      result.state.artifactSha256 = sha(file);
      result.state.artifactBytes = file.length;
    }
    saveJson(resultPath, result);
    assert(!current.failure, current.failure);
  }
  const delivered = validateFile(join(workspaces[0], artifact));
  const reviewed = validateFile(join(workspaces[1], artifact));
  assert(sha(delivered) === sha(reviewed) && sha(delivered) === result.state.artifactSha256, 'Independently compared native and downloaded bytes differ');
  assert(phases.every(phase => result.phases[phase.name]?.passed));
  result.passed = true;
  result.finishedAt = new Date().toISOString();
  saveJson(resultPath, result);
  if (process.env.ECHO_PROJECT_UI_KEEP_DEVICES === '1') {
    result.temporaryDeviceRetentionRequested = true;
    saveJson(resultPath, result);
    console.log(`Real two-account desktop UI acceptance passed for project ${result.state.remoteProjectId}`);
    return;
  }
  // Auth-only cleanup revokes exactly the two new device leases created for this run.
  const cleanup = await Promise.allSettled(profiles.map(async (profile, index) => {
    const session = await login(plan.origin, plan.accounts[index], profile.deviceId);
    await session.logout();
  }));
  result.temporaryDevicesRevoked = cleanup.filter(item => item.status === 'fulfilled').length;
  saveJson(resultPath, result);
  console.log(`Real two-account desktop UI acceptance passed for project ${result.state.remoteProjectId}`);
}

if (resolve(process.argv[1] ?? '/') === fileURLToPath(import.meta.url)) {
  try {
    assert([4, 5].includes(process.argv.length), 'Usage: node scripts/validate-two-account-project-ui.mjs <UI review executable> <private plan JSON> [unfinished evidence directory]');
    await main(...process.argv.slice(2));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
