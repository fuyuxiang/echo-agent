import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { confirmNativeReviewWorkspace } from './lib/native-core-workspace-picker.mjs';
import { cleanNativeReviewEnvironment } from './lib/native-review-isolation.mjs';
import { captureReviewModelLogs } from './lib/native-review-model.mjs';
import { activateNativeReviewWindow, assertNativeReviewSessionUnlocked } from './lib/native-review-window.mjs';
import { readonlyCompatibilitySourceRevocations } from './lib/native-core-review-isolation.mjs';
import { readPreparedProjectReviewProfile } from './validate-native-project-review.mjs';

const sha256 = value => createHash('sha256').update(value).digest('hex');
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const timeout = 240_000;
const echoDraftPassed = message => !/^我找到以下项目记录|^目前找不到足够的项目依据/.test(message.text.trim());

export function readPlan(path) {
  path = resolve(path);
  const stat = lstatSync(path);
  const parent = lstatSync(dirname(path));
  assert(path === realpathSync(path) && stat.isFile() && stat.uid === process.getuid()
    && (stat.mode & 0o077) === 0 && stat.size < 16_384 && parent.isDirectory()
    && parent.uid === process.getuid() && (parent.mode & 0o077) === 0, 'Use an owner-only plan inside an owner-only directory');
  let plan;
  try { plan = JSON.parse(readFileSync(path, 'utf8')); }
  catch { throw new Error('The private plan must contain valid JSON'); }
  let url;
  try { url = new URL(plan.origin); }
  catch { throw new Error('The private plan must supply an organization origin'); }
  const loopback = plan.allowLoopbackHttp === true && url.protocol === 'http:'
    && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  assert((url.protocol === 'https:' || loopback) && url.pathname === '/' && !url.username
    && !url.password && !url.search && !url.hash, 'Use HTTPS or explicitly opted-in loopback HTTP');
  assert(plan.accounts?.length === 2 && plan.accounts.every(account => typeof account.username === 'string'
    && account.username.length >= 2 && typeof account.password === 'string' && account.password.length > 0)
    && plan.accounts[0].username !== plan.accounts[1].username, 'Two distinct organization accounts are required');
  return { ...plan, origin: url.origin, allowLoopbackHttp: loopback };
}

async function request(origin, path, { method = 'GET', token, body, raw = false, expected = 200 } = {}) {
  let response;
  try {
    response = await fetch(origin + path, {
      method, redirect: 'error', signal: AbortSignal.timeout(25_000),
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error(`${method} ${path} did not return a response`);
  }
  if (response.status !== expected) {
    await response.body?.cancel();
    throw new Error(`${method} ${path} returned HTTP ${response.status} (expected ${expected})`);
  }
  if (expected !== 200) { await response.body?.cancel(); return; }
  if (raw) return Buffer.from(await response.arrayBuffer());
  let result;
  try { result = await response.json(); }
  catch { throw new Error(`${method} ${path} did not return JSON`); }
  if (typeof result?.code === 'number') {
    if (result.code !== 0) throw new Error(`${method} ${path} returned application code ${result.code}`);
    return result.data;
  }
  return result;
}

export async function login(origin, credentials, deviceId = `project-acceptance-${randomUUID()}`) {
  const auth = await request(origin, '/api/v1/auth/login', {
    method: 'POST', body: { ...credentials, deviceId },
  });
  const { user, accessToken, refreshToken } = auth;
  assert(user?.id && user.username === credentials.username && accessToken && refreshToken, 'Authenticated identity differs from plan');
  let token = accessToken;
  let refresh = refreshToken;
  let renewed = Date.now();
  return {
    user,
    logout: () => request(origin, '/api/v1/auth/logout', { method: 'POST', token }),
    async send(path, options) {
      if (Date.now() - renewed >= 5 * 60_000) {
        const next = await request(origin, '/api/v1/auth/refresh', { method: 'POST', body: { refreshToken: refresh } });
        token = next.accessToken;
        refresh = next.refreshToken;
        renewed = Date.now();
      }
      return request(origin, path, { ...options, token });
    },
  };
}

async function until(label, read, remaining = timeout) {
  const deadline = Date.now() + remaining;
  while (Date.now() < deadline) {
    const result = await read();
    if (result) return result;
    await delay(900);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

export function saveJson(path, value) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, JSON.stringify(value, null, 2), { mode: 0o600, flag: 'wx' });
  renameSync(temporary, path);
}

export function nativeEnvironment(home, serverUrl, phase) {
  const legacy = join(home, 'empty-legacy');
  mkdirSync(legacy, { mode: 0o700, recursive: true });
  assert(lstatSync(legacy).isDirectory() && realpathSync(legacy) === legacy, 'Use a dedicated empty compatibility home');
  const clean = cleanNativeReviewEnvironment(process.env);
  const bypass = [clean.NO_PROXY, clean.no_proxy, '127.0.0.1', 'localhost', '::1', new URL(serverUrl).hostname].filter(Boolean).join(',');
  return { ...clean, GROK_HOME: legacy, NO_PROXY: bypass, no_proxy: bypass,
    SSL_CERT_FILE: clean.SSL_CERT_FILE || clean.NODE_EXTRA_CA_CERTS,
    RUST_LOG: 'warn,echoagent_lib::desktop_validation=info', ECHO_DESKTOP_REVIEW: '1',
    ECHO_DESKTOP_REVIEW_PROJECT: '1', ECHO_DESKTOP_REVIEW_PHASE: phase };
}

function seedReviewCompatibility(home) {
  const config = join(home, 'config.toml');
  if (!existsSync(config)) {
    writeFileSync(config, `[marketplace]\nofficial_marketplace_auto_installed = true\ndisabled_sources = [${readonlyCompatibilitySourceRevocations().map(JSON.stringify).join(', ')}]\n[claude_compat]\nimported = true\n`, { mode: 0o600, flag: 'wx' });
  }
  assert(lstatSync(config).isFile() && realpathSync(config) === config, 'Use a canonical private desktop config');
}

export async function prepareNativeProjectAccount(executable, plan, credentials = plan.accounts[0], home = mkdtempSync('/private/tmp/echo-native-review-project-')) {
  const testHome = lstatSync(home);
  assert(/^\/private\/tmp\/echo-native-review-project-[A-Za-z0-9_-]+$/.test(home)
    && testHome.isDirectory() && testHome.uid === process.getuid() && (testHome.mode & 0o777) === 0o700
    && realpathSync(home) === home, 'Native sign-in requires an owned private review home');
  console.log(`Preparing native sign-in in ${home}`);
  seedReviewCompatibility(home);
  const file = join(home, 'native-project-sign-in.private.json');
  const { username, password } = credentials;
  saveJson(file, { serverUrl: plan.origin, username, password, allowLoopbackHttp: plan.allowLoopbackHttp });
  const env = nativeEnvironment(home, plan.origin, 'collaboration-prepare');
  const child = spawn(executable, ['--data-home', home], { cwd: home, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const logs = captureReviewModelLogs(child, join(home, 'native-project-sign-in.log'), { apiKey: null });
  let ended = false;
  const closed = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => { ended = true; resolve({ code, signal }); });
  });
  const timer = new AbortController();
  try {
    const exit = await Promise.race([closed, delay(120_000, null, { signal: timer.signal })]);
    assert(exit?.code === 0 && !exit.signal, 'Native organization sign-in did not finish in the dedicated application');
    await logs.finished;
    const result = join(home, 'native-project-sign-in-result.private.json');
    assert(existsSync(result) && JSON.parse(readFileSync(result, 'utf8')).signedIn === true,
      'Native organization sign-in did not settle with the production account service');
    return join(home, 'organization-profile.json');
  } finally {
    timer.abort();
    if (!ended) child.kill('SIGKILL');
    rmSync(file, { force: true });
  }
}

function runNative(executable, scope, output) {
  const env = nativeEnvironment(scope.home, scope.serverUrl, scope.phase);
  const child = spawn(executable, ['--data-home', scope.home], { cwd: scope.cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const logs = captureReviewModelLogs(child, join(output, 'app.log'), { apiKey: null });
  let termination;
  child.once('error', () => { termination = { launchFailed: true }; });
  const closed = new Promise(resolve => child.once('close', (code, signal) => {
    termination ??= { code, signal };
    resolve(termination);
  }));
  const picker = join(scope.cwd, 'project-workspace-picker-ready.json');
  const progressPath = join(scope.cwd, 'project-progress.json');
  let picked = false;
  let pickerStarted = 0;
  let lastProgress;
  let activated = 0;
  const keepReady = () => {
    if (Date.now() - activated > 15_000) { activateNativeReviewWindow(child.pid); activated = Date.now(); }
    if (existsSync(progressPath)) {
      let step;
      try { step = JSON.parse(readFileSync(progressPath, 'utf8')).step; } catch { /* Native write may still be in progress. */ }
      if (step && step !== lastProgress) { console.log(`Desktop ${step}`); lastProgress = step; }
    }
    if (picked || !existsSync(picker)) return;
    try {
      const ready = JSON.parse(readFileSync(picker, 'utf8'));
      assert(ready.nonce === scope.nonce && ready.cwd === scope.cwd, 'Mismatched native workspace request');
      pickerStarted ||= Date.now();
      picked = confirmNativeReviewWorkspace({ pid: child.pid, home: scope.home, cwd: scope.cwd, kind: 'project' });
    } catch (error) {
      if (error instanceof SyntaxError || (String(error).includes('Owned picker is not at the proposed workspace')
        && Date.now() - pickerStarted < 20_000)) return;
      throw error;
    }
  };
  const readReport = async () => {
    await logs.finished;
    const reportFile = join(scope.home, 'native-review.json');
    assert(existsSync(reportFile), 'Desktop exited before persisting an acceptance report');
    return JSON.parse(readFileSync(reportFile, 'utf8'));
  };
  return {
    child,
    async readyProject() {
      return until('the isolated desktop to publish its new project', async () => {
        if (termination) {
          const report = await readReport();
          throw new Error(`Desktop stopped at ${report.activeStep ?? 'startup'}; see its private native report`);
        }
        keepReady();
        const path = join(scope.cwd, 'project-collaboration-ready.json');
        if (!existsSync(path)) return;
        let ready;
        try { ready = JSON.parse(readFileSync(path, 'utf8')); } catch { return; }
        assert(ready.nonce === scope.nonce && uuid.test(ready.projectId), 'Mismatched native project handoff');
        return ready.projectId;
      });
    },
    async finish() {
      await until('the desktop run and document publication', () => { if (termination) return true; keepReady(); }, 420_000);
      const report = await readReport();
      assert(termination.code === 0 && !termination.signal && !logs.incomplete && !logs.overflow && picked
        && report.passed === true && report.fakeIPC === false && report.phase === 'collaboration'
        && report.nonce === scope.nonce && report.nativeContext?.pid === child.pid
        && report.nativeContext?.phase === scope.phase && report.nativeContext?.home === scope.home
        && report.nativeContext?.evaluations === 1,
      `Desktop evidence did not pass at ${report.activeStep ?? 'startup'}; see its private native report`);
      return report;
    },
    async stop() {
      if (termination) return;
      child.kill('SIGTERM');
      await Promise.race([closed, delay(2_000)]);
      if (!termination) child.kill('SIGKILL');
      await closed;
    },
  };
}

async function main(executable, accountProfile, privatePlan, cleanup) {
  assert.equal(process.platform, 'darwin', 'The real desktop fixture requires macOS');
  const plan = readPlan(privatePlan);
  executable = realpathSync(resolve(executable));
  const binary = readFileSync(executable);
  const fixture = readFileSync(new URL('./fixtures/native-project-review.js', import.meta.url));
  assert(binary.includes(fixture), 'Rebuild the desktop executable with the current native project fixture');
  if (accountProfile === '--prepare-owner') {
    assert(binary.includes('Project sign-in requires its explicit isolated launch'), 'Rebuild the desktop executable with the current host sign-in fixture');
  }
  assertNativeReviewSessionUnlocked();

  const health = await request(plan.origin, '/api/v1/health');
  const organizationModel = health.models?.chat?.model;
  assert(health.ok && health.schemaVersion >= 21 && health.models?.chat?.configured && organizationModel,
    'The organization must have migrations 020 and 021 and a configured chat model');
  const accounts = await Promise.allSettled(plan.accounts.map(account => login(plan.origin, account)));
  for (const account of accounts) if (account.status === 'fulfilled') cleanup.push(account.value.logout);
  for (const account of accounts) if (account.status === 'rejected') throw account.reason;
  const [owner, reviewer] = accounts.map(account => account.value);
  assert(owner.user.id !== reviewer.user.id, 'Use distinct authenticated test identities');
  const capabilities = await owner.send('/api/v1/projects/capabilities');
  assert(capabilities.projectConversation && capabilities.taskIdentity && capabilities.projectUnread,
    'The organization must support project conversation, explicit task execution and unread counts');
  const profile = accountProfile === '--prepare-owner' ? await prepareNativeProjectAccount(executable, plan) : accountProfile;
  const { home, original } = readPreparedProjectReviewProfile(profile, plan);
  assert(new URL(original.serverUrl).origin === plan.origin && original.userId === owner.user.id && original.username === owner.user.username,
    'The isolated native account must be the first account from the same test organization');
  if (accountProfile === '--prepare-owner') {
    // Revoke the exact device that this runner created, after the app has stopped.
    cleanup.push(async () => {
      const isolatedDevice = await login(plan.origin, plan.accounts[0], original.deviceId);
      await isolatedDevice.logout();
    });
  }

  const output = realpathSync(mkdtempSync(join(tmpdir(), 'echo-shared-project-evidence-')));
  const nonce = randomBytes(16).toString('hex');
  const sourceMarker = `SOURCE-${randomBytes(16).toString('hex')}`;
  const topic = `验收批次 ${nonce}`;
  const modelId = `organization/${organizationModel}`;
  const cwd = join(home, 'workspaces/default');
  mkdirSync(cwd, { recursive: true, mode: 0o700 });
  for (const path of [dirname(cwd), cwd]) {
    assert(realpathSync(path) === path && lstatSync(path).uid === process.getuid(), 'Use a dedicated owned workspace');
    chmodSync(path, 0o700);
  }
  seedReviewCompatibility(home);
  writeFileSync(join(cwd, 'source.csv'), `item,amount\nalpha,7\nbeta,11\nsource_marker,${sourceMarker}\n`, { mode: 0o600, flag: 'wx' });
  const scope = { schema: 1, home, cwd, nonce, phase: 'collaboration', modelId, serverUrl: original.serverUrl,
    expectedUserId: owner.user.id, expectedUsername: owner.user.username, expected: null, allowLoopbackHttp: plan.allowLoopbackHttp };
  saveJson(join(home, 'native-project-manifest.private.json'), scope);
  const evidence = { version: 1, passed: false, origin: plan.origin, schemaVersion: health.schemaVersion,
    accounts: { ownerId: owner.user.id, reviewerId: reviewer.user.id }, modelId, binarySha256: sha256(binary) };
  console.log(`Private evidence directory ${output}`);
  const native = runNative(executable, scope, output);
  const interrupt = () => { void native.stop(); };
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  try {
    const projectId = await native.readyProject();
    evidence.projectId = projectId;
    const projectPath = `/api/v1/projects/${projectId}`;
    const conversation = `${projectPath}/conversation`;
    const settingsPath = `${conversation}/settings`;
    const project = await owner.send(projectPath);
    assert(project.ownerId === owner.user.id && project.members.length === 1 && project.tasks.length === 0,
      'Refusing a shared project containing data or members from a previous run');
    const candidates = await owner.send(`${projectPath}/member-candidates?q=${encodeURIComponent(reviewer.user.username)}`);
    assert(candidates.some(candidate => candidate.userId === reviewer.user.id), 'The second identity was not found in the organization');
    await owner.send(`${projectPath}/members`, { method: 'POST', body: { username: reviewer.user.username, role: 'collaborator' } });
    assert((await reviewer.send(projectPath)).role === 'collaborator', 'The other account could not open the invited project');

    const initial = await owner.send(settingsPath);
    const conversationModel = plan.projectModelId ?? initial.activeModelId;
    assert(conversationModel && initial.canManage && initial.modelOptions.some(model => model.id === conversationModel),
      'The requested project conversation model is not an approved server option');
    assert(!(await reviewer.send(settingsPath)).canManage, 'A collaborator can manage conversation settings');
    const scopeIds = plan.knowledgeScopeIds ?? [];
    assert(scopeIds.every(id => initial.scopeOptions.some(scope => scope.id === id)),
      'Only explicitly chosen scopes approved for the entire project may be used');
    const saved = await owner.send(settingsPath, { method: 'PATCH', body: { expectedRevision: initial.revision, modelId: conversationModel, scopeIds } });
    assert(saved.activeModelId === conversationModel && saved.modelId === conversationModel
      && saved.scopeIds.length === scopeIds.length && scopeIds.every(id => saved.scopeIds.includes(id)),
    'Shared project model or knowledge settings were not persisted');
    evidence.settings = { modelId: saved.modelId, organizationDefault: organizationModel,
      independentModel: saved.modelId !== organizationModel, scopeIds: saved.scopeIds };

    const usageStart = Date.now();
    const sendMessage = (account, text, options = {}) => account.send(conversation, {
      method: 'POST', body: { clientRequestId: randomUUID(), text, mentionIds: [], ...options },
    });
    const findMessage = async (account, predicate) => (await account.send(`${conversation}?limit=100`)).messages.find(predicate);
    const waitReply = (account, origin, author, check) => {
      let retried = false;
      return until(`the ${author.kind} reply to ${origin.id}`, async () => {
        const snapshot = await account.send(`${conversation}?limit=100`);
        const found = snapshot.messages.find(message => message.replyTo === origin.id && message.author.kind === author.kind
          && message.author.id === author.id && check(message));
        if (found || !snapshot.replyFailures.some(failure => failure.messageId === origin.id)) return found;
        if (retried) throw new Error(`${author.kind} reply failed in organization worker after explicit retry`);
        const retry = await reviewer.send(`${conversation}/${origin.id}/retry`, { method: 'POST' });
        assert(retry.queued, 'The explicit reply could not be retried by its original sender');
        retried = true;
      });
    };
    const reviewerListRow = async () => (await reviewer.send('/api/v1/projects')).find(item => item.id === projectId);
    const before = await reviewerListRow();
    assert(before?.unreadCount === 0, 'Newly joined project starts with unread messages before discussion');
    const ownerMarker = `HANDOFF-${randomBytes(6).toString('hex')}`;
    const reviewerMarker = `REVIEW-${randomBytes(6).toString('hex')}`;
    const lead = await sendMessage(owner, `${topic}。我负责交付，交接编号 ${ownerMarker}。请同事说明文件验收要求。`);
    const unread = await reviewerListRow();
    assert(unread?.unreadCount === 1 && unread.latestSequence === lead.sequence && unread.lastReadSequence < lead.sequence,
      'The project list did not notify the other account of the new unread message');
    const read = await reviewer.send(`${conversation}/read`, { method: 'POST', body: { throughSequence: lead.sequence } });
    assert(read.unreadCount === 0 && read.lastReadSequence === lead.sequence && (await reviewerListRow()).unreadCount === 0,
      'The unread indicator persisted after confirming the visible message');
    evidence.unread = { messageId: lead.id, before: before.unreadCount, arrived: unread.unreadCount, after: read.unreadCount };
    const meeting = await sendMessage(reviewer, `${topic}。我负责验收，验收批号 ${reviewerMarker}。请生成 project-result.md，核对数值总和和源记录。`, { replyTo: lead.id });
    assert((await findMessage(owner, message => message.id === meeting.id))?.author.id === reviewer.user.id
      && (await findMessage(reviewer, message => message.id === lead.id))?.author.id === owner.user.id,
    'The two accounts did not see each other in the same conversation');
    const expertId = randomUUID();
    const expertPath = `${conversation}/experts/${expertId}`;
    const expert = { name: '数据核验专家', role: '负责数字汇总、源数据保真和交付验收遗漏',
      instructions: '遇到合计错误、源记录缺失或验收遗漏时给出具体风险与建议。验收重视保留原始标记。' };
    await owner.send(expertPath, { method: 'PUT', body: { ...expert, mode: 'mention' } });
    const direct = await sendMessage(reviewer, `${topic}。@数据核验专家 请核对：交付的合计需要比对 source.csv，来源标记需逐字保留。请指出只交总和为什么不够。`,
      { replyTo: meeting.id, mentionIds: [expertId] });
    evidence.discussion = { lead: lead.id, reviewer: meeting.id, expertId, directRequest: direct.id };
    const directReply = await waitReply(owner, direct, { kind: 'expert', id: expertId }, message => /源|标记|追溯/.test(message.text));
    evidence.discussion.direct = directReply.id;
    await owner.send(expertPath, { method: 'PUT', body: { ...expert, mode: 'proactive' } });
    const proactive = await sendMessage(reviewer, `${topic}。交付审核草案仅记录汇总数字，准备删掉 source.csv 的原始标记。请补充数据核验和可追溯性方面的验收遗漏。`);
    const proactiveReply = await waitReply(owner, proactive, { kind: 'expert', id: expertId }, message => /源|标记|追溯/.test(message.text));
    assert(proactive.mentions.length === 0 && directReply.id !== proactiveReply.id, 'The proactive expert response followed an explicit mention');
    await owner.send(expertPath, { method: 'PUT', body: { ...expert, mode: 'paused' } });
    evidence.discussion.proactive = proactiveReply.id;

    const title = `数据核验交付 ${nonce.slice(0, 8)}`;
    const task = await reviewer.send(`${projectPath}/tasks`, { method: 'POST', body: { title,
      sourceMessageId: proactiveReply.id, clientRequestId: randomUUID(), assigneeId: owner.user.id,
      description: '仅读取当前工作目录的 source.csv 并使用文件写入工具生成 project-result.md。计算 amount 列中数值项的总和，保留 SOURCE 标记原值及项目指令中的 CONTEXT 标记。禁止 shell、外部互联网、子代理和其他文件。',
      acceptance: '实际文件中包含 TOTAL=<计算总和>、原始 SOURCE 标记和当前 CONTEXT 标记。',
    } });
    saveJson(join(cwd, 'project-collaboration-start.json'), { nonce, projectId, taskId: task.id, sourceMessageId: proactiveReply.id });
    const nativeReport = await native.finish();
    const nativeProof = nativeReport.checks.find(check => check.id === 'native-discussion-task-run')?.evidence;
    const expected = nativeReport.expected;
    assert(expected.remoteProjectId === projectId && expected.taskId === task.id && expected.sourceMessageId === proactiveReply.id
      && nativeProof?.completion?.stopReason === 'end_turn' && nativeProof.toolCallIds?.length > 0,
    'The desktop did not execute the work item from the real discussion');
    const artifactPath = join(cwd, 'project-result.md');
    assert(lstatSync(artifactPath).isFile() && realpathSync(artifactPath) === artifactPath,
      'The delivered output must be an ordinary file inside the selected workspace');
    const disk = readFileSync(artifactPath);
    assert(disk.includes('TOTAL=18') && disk.includes(sourceMarker) && disk.includes(`CONTEXT-${nonce}-INITIAL`),
      'The desktop-generated file does not prove it computed and read the synthetic input');
    const downloadPath = `/api/v1/docs/${expected.documentId}/raw`;
    const sharedFile = await reviewer.send(downloadPath, { raw: true });
    assert.equal(sha256(sharedFile), sha256(disk), 'The reviewer downloaded bytes different from actual model output');
    const reviewState = await reviewer.send(projectPath);
    const recorded = reviewState.tasks.find(item => item.id === task.id);
    assert(recorded?.status === 'review' && recorded.sourceMessageId === proactiveReply.id
      && reviewState.runs.some(run => run.id === expected.runId && run.taskId === task.id && run.actorId === owner.user.id
        && run.sessionId === nativeProof.sessionId && run.status === 'completed' && run.modelId === modelId), 'Published run/asset provenance is incomplete');
    const accept = { expectedRevision: recorded.revision, status: 'accepted', reviewNote: `${topic}验收通过，合计为 18，已下载并校验项目文档。` };
    await reviewer.send(`${projectPath}/tasks/${task.id}`, { method: 'PATCH', body: accept, expected: 403 });
    await owner.send(`${projectPath}/members/${reviewer.user.id}`, { method: 'PATCH', body: { role: 'admin', expectedRevision: reviewState.revision } });
    await reviewer.send(`${projectPath}/tasks/${task.id}`, { method: 'PATCH', body: accept });
    const accepted = (await owner.send(projectPath)).tasks.find(item => item.id === task.id);
    assert(accepted?.status === 'accepted' && accepted.reviewNote === accept.reviewNote, 'The other authorized identity did not deliver acceptance');
    const delivery = await findMessage(reviewer, message => message.replyTo === proactiveReply.id
      && message.references.some(reference => reference.kind === 'document' && reference.id === expected.documentId));
    const approval = await findMessage(owner, message => message.replyTo === proactiveReply.id
      && message.text.includes(accept.reviewNote) && message.references.some(reference => reference.kind === 'task' && reference.id === task.id));
    assert(delivery && approval, 'Delivery and acceptance were not linked to the source discussion');
    evidence.delivery = { taskId: task.id, runId: expected.runId, sessionId: nativeProof.sessionId, documentId: expected.documentId,
      attachmentPath: downloadPath, sha256: sha256(disk), publishedMessageId: delivery.id, acceptedMessageId: approval.id };

    const recall = await sendMessage(reviewer, `${topic}。@Echo 交付验收后回查：project-result.md 文件实际合计和原始 SOURCE 标记是什么？请引用该文档、已验收任务和专家的讨论出处。`, {
      replyTo: delivery.id, mentionIds: ['echo'], attachmentIds: [expected.documentId],
      references: [{ kind: 'message', id: proactiveReply.id }, { kind: 'task', id: task.id }],
    });
    const echo = await waitReply(owner, recall, { kind: 'echo', id: 'echo' }, message => echoDraftPassed(message) && message.text.includes('18')
      && message.text.includes(sourceMarker) && message.references.some(ref => ref.kind === 'document' && ref.id === expected.documentId)
      && message.references.some(ref => (ref.kind === 'task' && ref.id === task.id) || (ref.kind === 'message' && ref.id === proactiveReply.id)));
    assert(await findMessage(reviewer, message => message.id === echo.id), 'The second identity cannot open the cited Echo reply');
    const recallPeople = await sendMessage(reviewer, `${topic}。@Echo 回查项目最早的交接讨论。交付人和验收人分别报出的交接编号和验收批号是什么？请引用两位成员各自的原消息。`, { mentionIds: ['echo'] });
    const echoPeople = await waitReply(owner, recallPeople, { kind: 'echo', id: 'echo' }, message => echoDraftPassed(message)
      && message.text.includes(ownerMarker) && message.text.includes(reviewerMarker)
      && [lead.id, meeting.id].every(id => message.references.some(ref => ref.kind === 'message' && ref.id === id)));
    evidence.echo = { questionId: recall.id, answerId: echo.id, references: echo.references,
      discussionRecall: { answerId: echoPeople.id, references: echoPeople.references } };
    const usagePath = `/api/v1/usage?from=${usageStart}&source=project_conversation&userId=${encodeURIComponent(reviewer.user.id)}&model=${encodeURIComponent(conversationModel)}`;
    const usage = await until('metered conversation model calls', async () => {
      const { items } = await reviewer.send(usagePath);
      const successful = items.filter(item => item.model === conversationModel && item.source === 'project_conversation'
        && item.outcome === 'succeeded' && item.totalTokens > 0);
      return new Set(successful.map(item => item.taskId)).size >= 5 && successful.map(item => item.id);
    }, 30_000);
    evidence.modelUsage = usage;
    evidence.passed = true;
    console.log(`Two-account native acceptance passed for project ${projectId}`);
  } catch (error) {
    evidence.failure = error.message;
    throw error;
  } finally {
    await native.stop();
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
    saveJson(join(output, 'result.json'), evidence);
  }
}

if (resolve(process.argv[1] ?? '/') === fileURLToPath(import.meta.url)) {
  const cleanup = [];
  try {
    assert.equal(process.argv.length, 5, 'Usage: node scripts/validate-two-account-project.mjs <desktop executable> <fresh owner profile | --prepare-owner> <private plan JSON>');
    await main(...process.argv.slice(2), cleanup);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    const results = await Promise.allSettled(cleanup.map(close => close()));
    if (results.some(result => result.status === 'rejected')) console.error('An isolated acceptance device session could not be revoked');
  }
}
