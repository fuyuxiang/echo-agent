// Bound by the dedicated native project UI review executable and its private manifest.
window.__echoTwoAccountProjectUi = async scope => {
  if (window.__echoTwoAccountProjectUiStarted) return;
  window.__echoTwoAccountProjectUiStarted = true;
  const invoke = window.__TAURI_INTERNALS__.invoke;
  const projectUi = window.__echoProjectConversationUi;
  const reviewerUi = window.__echoProjectReviewerUi;
  const state = { ...scope.expected.state };
  const checks = { ...scope.expected.checkpoints };
  const report = { kind: 'native-project-ui', version: 1, pureBusinessUi: true, phase: scope.phase,
    fixtureSha256: scope.fixtureSha256, nonce: scope.nonce, home: scope.home, passed: false, errors: [] };
  const completion = [], usage = [], tools = [], stopListening = [];
  const pendingApprovals = new Set();
  const deadline = Date.now() + 20 * 60_000;
  let generation;
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const assert = (condition, why) => { if (!condition) throw new Error(why); };
  const visible = element => !!element && element.getClientRects().length > 0 && !element.closest('[hidden]');
  const text = element => element?.textContent?.trim() ?? '';
  const button = (root, label) => [...(root?.querySelectorAll('button,[role="menuitem"]') ?? [])]
    .find(element => visible(element) && !element.matches(':disabled,[aria-disabled="true"]') && text(element) === label);
  const dialog = label => [...document.querySelectorAll('[role="dialog"],[role="alertdialog"]')].find(element => visible(element) && (
    element.getAttribute('aria-label') === label || (element.getAttribute('aria-labelledby') ?? '').split(/\s+/)
      .map(id => text(document.getElementById(id))).join(' ').trim() === label));
  const allowedHost = new Set(['desktop_review_context', 'desktop_review_complete', 'org_session', 'agent_auth_status',
    'projects_load', 'agent_list_all_sessions', 'agent_list_pending_interactions', 'read_text_file', 'read_file_base64',
    'write_text_file', 'plugin:event|listen', 'plugin:event|unlisten']);
  const files = new Set(['project-ui-progress.json', 'project-ui-checkpoint.json', 'project-workspace-picker-ready.json', 'project-download-picker-ready.json']);
  const ipc = async (name, args = {}, timeoutMs = 25_000) => {
    let timer;
    try { return await Promise.race([invoke(name, args), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Native instrumentation timed out at ${name}`)), timeoutMs);
    })]); } finally { clearTimeout(timer); }
  };
  const call = async (name, args = {}, timeoutMs) => {
    assert(allowedHost.has(name), `This UI test cannot invoke ${name}`);
    if (name === 'write_text_file') assert(files.has(args.path) && args.workspaceRoot === scope.cwd, 'Unexpected test-only file write');
    if (name === 'read_file_base64' || name === 'read_text_file') {
      assert(['project-result.md', `${scope.cwd}/project-result.md`].includes(args.path), 'Unexpected test-only artifact read');
    }
    return ipc(name, args, timeoutMs);
  };
  const write = (path, value) => call('write_text_file', { path, workspaceRoot: scope.cwd, content: JSON.stringify(value) });
  const progress = async label => {
    report.activeStep = label;
    await write('project-ui-progress.json', { nonce: scope.nonce, phase: scope.phase, step: label, at: new Date().toISOString() });
  };
  const wait = async (read, label, timeoutMs = 35_000) => {
    await progress(label);
    const limit = Math.min(deadline, Date.now() + timeoutMs);
    while (Date.now() < limit) {
      const value = await read();
      if (value) return value;
      await delay(250);
    }
    const alerts = [...document.querySelectorAll('[role="alert"]')].filter(visible).map(element => text(element).slice(0, 350));
    const dialogs = [...document.querySelectorAll('[role="dialog"],[role="alertdialog"]')].filter(visible).map(element => ({
      name: element.getAttribute('aria-label') ?? text(element.querySelector('h2,h3')),
      buttons: [...element.querySelectorAll('button')].filter(visible).map(button => text(button).slice(0, 60)),
    }));
    throw new Error(`${label} timed out; ${JSON.stringify({ alerts, dialogs })}`);
  };
  const click = async (root, label) => (await wait(() => button(root(), label), `UI ${label}`)).click();
  const set = (field, value) => {
    assert(field, 'Missing production form field');
    const proto = field.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const choose = async (field, id, purpose) => {
    assert(field && !field.disabled, `Missing live selector ${purpose}`);
    if (field.value === id) return;
    const expected = [...field.options].find(option => option.value === id && !option.disabled);
    assert(expected, `Live selector lacks ${purpose}`);
    field.scrollIntoView({ block: 'nearest' });
    field.focus({ preventScroll: true });
    field.click();
    const menuItem = await wait(() => {
      const list = document.getElementById(field.getAttribute('aria-controls') ?? '');
      return [...(list?.querySelectorAll('[role="option"]') ?? [])].find(item => visible(item) && text(item) === expected.label);
    }, `UI selected ${purpose}`);
    menuItem.click();
    await wait(() => field.value === id, `Verified selected ${purpose}`);
  };
  const checkpoint = async (id, evidence) => {
    checks[id] = evidence;
    Object.assign(state, evidence);
    await write('project-ui-checkpoint.json', { nonce: scope.nonce, phase: scope.phase, state, checkpoints: checks });
  };
  const stage = async (id, action) => {
    if (checks[id]) return checks[id];
    await progress(id);
    const evidence = await action() ?? {};
    await checkpoint(id, evidence);
    await progress(`${id} completed`);
    return evidence;
  };
  const team = (action, extra = {}) => {
    assert(['list', 'snapshot', 'capabilities', 'conversation', 'conversationSettings'].includes(action), `Business IPC is unavailable in the UI fixture: ${action}`);
    assert(extra.body == null && extra.resourceId == null, 'Unexpected read-only project argument');
    return ipc('org_project_request', { action, projectId: state.remoteProjectId ?? null, body: null, resourceId: null,
      expectedGeneration: generation, ...extra }, 30_000);
  };
  const ctx = { assert, button, call, checkpoint, checks, choose, click, delay, dialog, openProgressTask, progress, scope, set, stage, team, visible, wait };
  const workspace = () => document.querySelector('.project-hub:not(.project-hub--embedded)');
  const localProject = async () => (await call('projects_load')).find(project => project.name === state.projectName);
  const snapshot = () => team('snapshot');
  const projectButton = (label, root = workspace()) => root?.querySelector(`button[aria-label="${CSS.escape(label)}"]`);
  const projectAction = async label => {
    (await wait(() => {
      const control = workspace()?.querySelector('.project-surface-heading button[aria-haspopup="menu"]');
      return visible(control) && control;
    }, 'Project actions')).click();
    (await wait(() => [...document.querySelectorAll('[role="menuitem"]')]
      .find(item => visible(item) && !item.disabled && text(item) === label), label)).click();
  };
  const openGroup = async () => {
    const details = workspace()?.querySelector('aside[aria-label="项目详情"]');
    if (visible(details)) projectButton('关闭项目详情', details)?.click();
    const control = await wait(() => projectButton('项目群'), 'Project group control');
    if (control.getAttribute('aria-expanded') !== 'true') control.click();
  };

  async function accountReady() {
    const account = await wait(async () => {
      const session = await call('org_session');
      if (session.user?.id) assert(session.user.id === scope.expectedUserId, 'Unexpected native test identity');
      return session.loggedIn && session.user?.id && session;
    }, 'Restored actual test identity', 100_000);
    assert(account.serverUrl === scope.serverUrl && account.user.username === scope.expectedUsername, 'Native account origin differs');
    generation = account.accountGeneration;
    const capabilities = await team('capabilities', { projectId: null });
    assert(capabilities.projectConversation && capabilities.projectConversationSettings && capabilities.taskIdentity && capabilities.projectUnread, 'Missing conversation, settings, task identity or unread capabilities');
    await wait(async () => {
      const auth = await call('agent_auth_status');
      return auth.ready && auth.runtimeReady && auth.synchronized && auth.runtimeModels.includes(scope.modelId);
    }, 'Actual organization model synchronized', 100_000);
    report.identity = { userId: account.user.id, modelId: scope.modelId, accountGeneration: generation };
  }

  async function authorizeWorkspace() {
    await wait(() => document.querySelector('.workspace-picker__trigger'), 'Application workspace selector');
    const label = `工作目录：${scope.cwd}。点击更换`;
    if (document.querySelector('.workspace-picker__trigger')?.getAttribute('aria-label') === label) {
      return { workspace: scope.cwd, alreadySelected: true };
    }
    await write('project-workspace-picker-ready.json', { nonce: scope.nonce, cwd: scope.cwd });
    document.querySelector('.workspace-picker__trigger').click();
    await wait(() => document.querySelector('.workspace-picker__trigger')?.getAttribute('aria-label') === label,
      'Production native workspace authorized', 90_000);
    return { workspace: scope.cwd, viaNativePicker: true };
  }

  async function openProjects() {
    document.querySelector('.window-sidebar-toggle[aria-expanded="false"]')?.click();
    const heading = await wait(() => {
      const control = document.getElementById('sidebar-projects-heading');
      return visible(control) && control;
    }, 'Sidebar project list');
    if (heading.getAttribute('aria-expanded') === 'false') heading.click();
  }

  async function openProject() {
    if (visible(workspace()) && [...workspace().querySelectorAll('h1')].some(title => text(title) === state.projectName)) return;
    const crumb = document.querySelector('.session-header__project-name');
    if (visible(crumb) && text(crumb).includes(state.projectName)) crumb.click();
    else {
      await openProjects();
      const projectDiscussion = await wait(() => {
        const row = [...document.querySelectorAll('#sidebar-project-list [data-catalog-project]')]
          .find(item => item.querySelector('.sidebar__node-name')?.textContent?.trim() === state.projectName);
        const discussion = row?.querySelector('.sidebar__node-open');
        return visible(discussion) && discussion;
      }, 'Owned project discussion');
      projectDiscussion.click();
    }
    await wait(() => visible(workspace()) && [...workspace().querySelectorAll('h1')].some(title => text(title) === state.projectName), 'Selected exact project workspace');
  }

  async function conversation() {
    await openProject();
    await openGroup();
    await wait(() => visible(workspace()?.querySelector('.project-conversation__composer textarea')), 'Real shared conversation rendered');
  }

  async function createProject() {
    let local = await localProject();
    if (!local) {
      await openProjects();
      (await wait(() => document.querySelector('#app-sidebar button[aria-label="新建项目"]'), 'sidebar create project')).click();
      const form = await wait(() => dialog('新建项目'), 'Native create project dialog');
      await write('project-workspace-picker-ready.json', { nonce: scope.nonce, cwd: scope.cwd });
      await click(() => form, '选择本机文件夹');
      const folderName = scope.cwd.split(/[\\/]/).filter(Boolean).at(-1);
      await wait(() => text(form.querySelector('.create-project-directory__name')) === folderName,
        'Project folder selected in the native picker', 90_000);
      await checkpoint('owner-native-workspace', { workspace: scope.cwd, viaNativePicker: true });
      set(form.querySelector('#create-project-name'), state.projectName);
      set(form.querySelector('#create-project-instructions'), `仅使用选定验收目录与本项目专属组织知识。禁止 shell、外部网络、其他文件、子代理、knowledge_feedback 和 knowledge_submit。不要追问。交付文件须包含项目上下文标记 ${state.contextMarker}。`);
      await click(() => form, '创建项目');
      local = await wait(localProject, 'Native project persisted');
    }
    assert(local.cwd === scope.cwd, 'Created project workspace differs from selected native folder');
    return { localProjectId: local.id };
  }

  async function showDetails() {
    const details = () => workspace()?.querySelector('aside[aria-label="项目详情"]');
    if (!visible(details())) {
      await openGroup();
      (await wait(() => projectButton('项目成员'), 'Project members control')).click();
    }
    await wait(() => visible(details()), 'Project details panel');
    return details;
  }

  async function participants() {
    await openProject();
    const invite = projectButton('邀请同事');
    if (visible(invite)) invite.click();
    else await click(await showDetails(), '邀请同事');
    return wait(() => dialog('项目参与者'), 'Participant dialog');
  }
  async function closeParticipants() {
    const close = dialog('项目参与者')?.querySelector('[aria-label="关闭参与者"]');
    if (visible(close)) close.click();
  }

  async function shareProject() {
    let local = await localProject();
    if (!Object.values(local.sharedProjects ?? {}).length) {
      const panel = await participants();
      await click(() => panel, '开启协作并选择共享内容');
      await click(() => dialog('开启项目协作'), '确认共享');
      local = await wait(async () => {
        const p = await localProject();
        return Object.values(p.sharedProjects ?? {}).length && p;
      }, 'Native shared project identity', 90_000);
    }
    await closeParticipants();
    const ids = Object.values(local.sharedProjects ?? {});
    assert(ids.length === 1, 'Expected one scoped shared project');
    const shared = await team('snapshot', { projectId: ids[0] });
    assert(shared.name === state.projectName && shared.ownerId === scope.expectedUserId, 'Unexpected shared project owner');
    return { remoteProjectId: shared.id, projectScopeId: shared.scopeId };
  }

  async function inviteReviewer() {
    const existing = (await snapshot()).members.find(member => member.userId === scope.expected.reviewerUserId);
    if (!existing) {
      const panel = await participants();
      const input = await wait(() => {
        const element = panel.querySelector('input[aria-label="搜索组织成员"]');
        return visible(element) && element;
      }, 'Search organization members');
      set(input, scope.expected.reviewerUsername);
      const candidate = await wait(() => [...panel.querySelectorAll('.project-member-candidates button')].find(item => visible(item)
        && text(item.querySelector('small')) === `@${scope.expected.reviewerUsername}`), 'Exactly selected second real account');
      candidate.click();
      await choose(panel.querySelector('select[aria-label="邀请成员权限"]'), 'admin', 'reviewer project admin');
      await click(() => panel, '邀请加入项目');
      await wait(() => [...panel.querySelectorAll('.project-participant-row small')].some(item => text(item) === `@${scope.expected.reviewerUsername}`), 'Second test account visible in participant list');
    }
    const added = (await snapshot()).members.find(member => member.userId === scope.expected.reviewerUserId);
    assert(added?.role === 'admin' && added.userId !== scope.expectedUserId, 'Second real account needs project admin acceptance role');
    await closeParticipants();
    return { invitedReviewerUserId: added.userId, invitedReviewerRole: added.role };
  }

  async function configureSharedModel() {
    await conversation();
    const details = await showDetails();
    await click(details, '共享对话设置');
    const wanted = scope.expected.projectConversationModel;
    const select = await wait(() => {
      const control = dialog('共享对话设置')?.querySelector('select[aria-label="共享对话模型"]');
      return visible(control) && !control.disabled && control;
    }, 'Shared discussion model choices');
    if (select.value !== wanted) {
      await choose(select, wanted, 'explicit organization conversation model');
      await click(() => dialog('共享对话设置'), '保存共享设置');
    } else await click(() => dialog('共享对话设置'), '取消');
    await wait(() => !dialog('共享对话设置'), 'Shared discussion settings saved');
    const saved = await team('conversationSettings');
    assert(saved.modelId === wanted && saved.activeModelId === wanted && saved.scopeIds.length === 0, 'Synthetic project must use its approved model and project-only documents');
    return { selectedConversationModel: saved.modelId, projectOnlyKnowledge: true };
  }

  async function openProgressTask(title) {
    await projectAction('项目进展');
    const row = await wait(() => [...(dialog('项目进展')?.querySelectorAll('.project-progress-row') ?? [])].find(item =>
      visible(item) && item.querySelector('.project-progress-info strong')?.textContent === title), 'Exact sourced task row');
    row.click();
  }

  async function taskDetails() {
    await openProject();
    const panel = () => [...(workspace()?.querySelectorAll('.project-task-inline,[role="dialog"]') ?? [])]
      .find(item => visible(item) && item.getAttribute('aria-label') === `任务：${state.taskTitle}`);
    if (!panel()) await openProgressTask(state.taskTitle);
    return wait(panel, 'Exact sourced task details');
  }

  async function registerEvents() {
    for (const [name, sink] of [['agent://complete', completion], ['agent://turn-usage', usage], ['agent://update', tools]]) {
      const handler = window.__TAURI_INTERNALS__.transformCallback(({ payload }) => {
        if (name !== 'agent://update' || ['tool_call', 'tool_call_update'].includes(payload?.sessionUpdate ?? payload?.type)) sink.push(payload);
      });
      const eventId = await call('plugin:event|listen', { event: name, target: { kind: 'Any' }, handler });
      stopListening.push(() => call('plugin:event|unlisten', { event: name, eventId }));
    }
  }

  async function approveSafePrompt(run) {
    const pending = await call('agent_list_pending_interactions', { sessionId: run.sessionId });
    assert(!pending.questions?.length && !pending.folderTrustRequests?.length && !pending.planApprovals?.length,
      'Unexpected real-runtime question, folder trust request or plan approval');
    for (const request of pending.permissions ?? []) {
      if (request.sessionId !== run.sessionId || pendingApprovals.has(request.requestId)) continue;
      let raw = request.rawInput;
      if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch { raw = null; } }
      const value = raw?.tool_input ?? raw;
      const variant = { ReadFile: 'read_file', Read: 'read_file', WriteFile: 'write_file', Write: 'write_file',
        EditFile: 'edit_file', Edit: 'edit_file', CreateFile: 'create_file' }[value?.variant];
      const tool = raw?.tool_name?.split(/:|__|\./).pop().toLowerCase() ?? variant;
      const requested = value?.file_path ?? value?.path ?? value?.target_file;
      const path = typeof requested === 'string' && !requested.includes('..')
        ? requested.startsWith('/') ? requested : `${scope.cwd}/${requested.replace(/^(?:\.\/)+/, '')}` : null;
      const input = ['read', 'read_file'].includes(tool) && path === `${scope.cwd}/source.csv`;
      const output = ['read', 'read_file', 'write', 'write_file', 'edit', 'edit_file', 'create_file'].includes(tool)
        && path === `${scope.cwd}/${state.fileName}`;
      const knowledge = raw?.tool_name === 'echoagent_organization_memory__knowledge_context'
        && typeof value?.task === 'string' && (!value.task_id || value.task_id === run.taskId)
        && (value.scope_ids === undefined || Array.isArray(value.scope_ids) && value.scope_ids.length === 1 && value.scope_ids[0] === state.projectScopeId);
      assert(input || output || knowledge, `Unexpected native task tool ${tool ?? 'unknown'}`);
      const control = button(document.getElementById(`permission-${request.requestId}`), '允许一次');
      if (!control) continue;
      control.click();
      pendingApprovals.add(request.requestId);
      (report.permissionEvidence ??= []).push({ sessionId: run.sessionId, tool, path, decision: 'production allow-once UI' });
    }
  }

  async function runTask() {
    const before = await snapshot();
    const task = before.tasks.find(task => task.id === state.taskId);
    assert(task?.sourceMessageId === state.sourceMessageId && task.assigneeId === scope.expectedUserId, 'Task is not the expected owner-assigned work item');
    const existing = before.runs.filter(run => run.taskId === state.taskId);
    assert(existing.length <= 1, 'Multiple runs require manual reconciliation');
    const reattaching = existing.length > 0 || Boolean(checks['owner-task-dispatch-intent']);
    if (!reattaching) {
      assert(task.status === 'pending', 'Only a pending work item may start');
      const panel = await taskDetails();
      (await wait(() => panel.querySelector('.model-selector__trigger[aria-label^="任务执行模型"]'), 'Native task model selector')).click();
      (await wait(() => [...document.querySelectorAll('.model-selector__item')]
        .find(item => visible(item) && item.dataset.modelId === scope.modelId), 'Organization task model option')).click();
      await registerEvents();
      const start = await wait(() => button(panel, '开始执行'), 'Ready to dispatch the native task');
      await checkpoint('owner-task-dispatch-intent', { dispatchTaskId: task.id, dispatchTaskRevision: task.revision });
      start.click();
    } else {
      assert(state.resume, 'An existing dispatch requires explicit resume');
      await registerEvents();
    }
    const run = existing[0] ?? await wait(async () => (await snapshot()).runs.find(run => run.taskId === state.taskId), 'Await the original dispatch receipt. A missing receipt requires manual reconciliation', 90_000);
    assert(run.actorId === scope.expectedUserId && run.modelId === scope.modelId, 'Task used an unexpected actor or model');
    const saved = checks['owner-task-run-registered'];
    assert(!saved || saved.runId === run.id && saved.sessionId === run.sessionId, 'The current run differs from the recorded dispatch');
    if (!saved) await checkpoint('owner-task-run-registered', { runId: run.id, sessionId: run.sessionId });
    if (reattaching && run.status === 'running') {
      const panel = await taskDetails();
      await click(() => panel, '打开并继续任务');
    }
    await wait(async () => {
      await approveSafePrompt(run);
      const shared = await snapshot();
      const status = shared.runs.find(item => item.id === run.id)?.status;
      if (status === 'failed' || status === 'cancelled') throw new Error('The original native run did not complete and needs review');
      const session = (await call('agent_list_all_sessions', { includeArchived: true })).find(item => item.sessionId === run.sessionId);
      if (['failed', 'stopped', 'paused'].includes(session?.status)) throw new Error('The original native session needs review before further execution');
      return session?.status === 'completed' && status === 'completed'
        && (completion.some(item => item.sessionId === run.sessionId && item.stopReason === 'end_turn') || state.resume && shared.tasks.find(item => item.id === task.id)?.status === 'review');
    }, 'Actual model completed file execution', 260_000);
    const receipt = completion.findLast(item => item.sessionId === run.sessionId && item.stopReason === 'end_turn');
    const realUsage = receipt && await wait(() => usage.find(item => item.sessionId === run.sessionId && item.promptId === receipt.promptId
      && Object.entries(item.usage ?? {}).some(([key, count]) => /tokens/i.test(key) && typeof count === 'number' && count > 0)), 'Real model usage receipt');
    const body = await call('read_text_file', { path: `${scope.cwd}/${state.fileName}`, cwd: scope.cwd });
    assert(body.includes('TOTAL=18') && body.includes(state.sourceMarker) && body.includes(state.contextMarker), 'Actual output lacks independent source and context markers');
    const toolCallIds = tools.filter(item => item.sessionId === run.sessionId).map(item => item.toolCallId ?? item.tool_call_id).filter(Boolean);
    if (receipt) assert(toolCallIds.length, 'Actual session emitted no tool calls');
    await wait(async () => {
      const shared = await snapshot();
      return shared.runs.find(item => item.id === run.id)?.status === 'completed' && shared.tasks.find(item => item.id === state.taskId)?.status === 'review';
    }, 'Completed public run and task awaiting approval', 90_000);
    return { runId: run.id, sessionId: run.sessionId, actualModelId: run.modelId, toolCallIds,
      ...(receipt ? { completionReason: receipt.stopReason, usage: realUsage.usage } : { completionEvidence: 'persisted completed session and shared run, source-marked artifact' }) };
  }

  async function publishArtifact() {
    const readReady = async () => (await snapshot()).assets.find(asset => asset.title === state.fileName && asset.status === 'ready');
    const existing = (await snapshot()).assets.find(asset => asset.title === state.fileName);
    if (existing?.status === 'failed') throw new Error('Existing publication failed document ingestion and needs review');
    if (!existing) {
      const panel = await taskDetails();
      const action = await wait(() => [...panel.querySelectorAll('.project-output-grid > div')]
        .find(item => text(item.querySelector('strong')) === state.fileName && button(item, '共享给全体成员评审')), 'Real generated artifact publish button');
      await click(() => action, '共享给全体成员评审');
      await click(() => dialog('共享待审核文件给全体项目成员？'), '共享评审稿');
    }
    const asset = await wait(readReady, 'Organization indexed the file published through the desktop UI', 200_000);
    await conversation();
    const published = await wait(async () => (await team('conversation')).messages.find(message => message.replyTo === state.sourceMessageId
      && message.references.some(reference => reference.kind === 'document' && reference.id === asset.id)), 'Linked discussion publication receipt');
    const visibleCard = await wait(() => {
      const item = document.querySelector(`[data-msg-id="${CSS.escape(published.id)}"]`);
      return visible(item) && text(item).includes(state.fileName) && item;
    }, 'Published file card displayed in the desktop timeline');
    assert(visibleCard.dataset.author === 'system', 'Publication must be served as an actual discussion event');
    return { documentId: asset.id, publicationMessageId: published.id, publicationViaDesktop: true };
  }

  try {
    report.nativeContext = await call('desktop_review_context');
    assert(report.nativeContext.phase === scope.phase && report.nativeContext.home === scope.home && report.nativeContext.evaluations === 1,
      'Native renderer phase or home differs');
    await accountReady();
    if (scope.phase === 'project-ui-owner-setup') {
      await stage('owner-created-local-project', createProject);
      await stage('owner-shared-project', shareProject);
      await stage('owner-invited-reviewer', inviteReviewer);
      await stage('owner-configured-shared-model', configureSharedModel);
      await stage('owner-created-project-expert', () => projectUi.createExpert(ctx, state));
      await conversation();
      await stage('owner-discussion-and-expert-reply', () => projectUi.ownerDiscussion(ctx, state));
    } else if (scope.phase === 'project-ui-reviewer-conversation') {
      await stage('reviewer-native-workspace', authorizeWorkspace);
      if (checks['reviewer-saw-and-cleared-unread']) await reviewerUi.openProject(ctx, state, { verifyUnread: false });
      else await stage('reviewer-saw-and-cleared-unread', () => reviewerUi.openProject(ctx, state));
      await stage('reviewer-quoted-discussion', () => projectUi.reviewerDiscussion(ctx, state));
      await stage('reviewer-observed-proactive-expert', () => projectUi.proactiveDiscussion(ctx, state));
    } else if (scope.phase === 'project-ui-owner-delivery') {
      await conversation();
      await stage('owner-created-task-from-discussion', async () => {
        const found = await projectUi.createTaskFromSource(ctx, { ...state, assigneeId: scope.expectedUserId });
        const shared = await snapshot();
        const task = shared.tasks.find(task => task.title === found.taskTitle && task.sourceMessageId === found.sourceMessageId);
        assert(task, 'Sourced GUI task is missing from the remote snapshot');
        return { ...found, taskId: task.id };
      });
      await stage('owner-executed-task-in-native-runtime', runTask);
      await stage('owner-published-file-from-desktop', publishArtifact);
    } else if (scope.phase === 'project-ui-reviewer-acceptance') {
      await reviewerUi.openProject(ctx, state, { verifyUnread: false });
      await stage('reviewer-downloaded-and-accepted', () => reviewerUi.reviewArtifactAndAccept(ctx, state));
      await stage('reviewer-asked-echo-and-followed-citations', () => projectUi.askEchoAndVerify(ctx, {
        ...state, echoMarkerPrefix: 'ECHO-DELIVERY', expectedTotal: 18,
        echoQuestion: '请回查刚验收的 project-result.md。只报告文档里的实际合计和原始 SOURCE 标记，逐字保留该标记，并引用这份项目文档。',
      }));
      await stage('reviewer-recalled-both-human-sources', () => projectUi.recallHumanMemory(ctx, state));
    } else throw new Error('Unexpected UI test phase');
    report.passed = true;
  } catch (error) {
    report.errors.push(`${String(error?.message ?? error)}\n${String(error?.stack ?? '')}`.slice(0, 4800));
  } finally {
    for (const stop of stopListening) { try { await stop(); } catch {} }
    report.state = state;
    report.checkpoints = checks;
    report.finishedAt = new Date().toISOString();
    await call('desktop_review_complete', { report }, 30_000);
  }
};
