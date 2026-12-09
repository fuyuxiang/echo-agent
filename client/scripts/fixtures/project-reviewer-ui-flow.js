// Runs in the second account's desktop renderer against the real shared project.
window.__echoProjectReviewerUi = (() => {
  const workspace = () => document.querySelector('.project-workspace');
  const snapshot = (ctx, state) => ctx.team('snapshot', { projectId: state.remoteProjectId });
  const timeline = (ctx, state) => ctx.team('conversation', { projectId: state.remoteProjectId });
  const projectRow = (ctx, state) => {
    const row = [...document.querySelectorAll('#sidebar-project-list [data-catalog-project]')]
      .find(item => item.querySelector('.sidebar__node-name')?.textContent?.trim() === state.projectName);
    return ctx.visible(row) ? row : undefined;
  };
  const messageRow = id => document.querySelector(`[data-msg-id="${CSS.escape(id)}"]`);
  const namedElement = (ctx, selector, label, root = document) => [...root.querySelectorAll(selector)]
    .find(el => ctx.visible(el) && el.textContent.trim() === label);

  async function openProjects(ctx) {
    document.querySelector('.window-sidebar-toggle[aria-expanded="false"]')?.click();
    const heading = await ctx.wait(() => {
      const control = document.getElementById('sidebar-projects-heading');
      return ctx.visible(control) && control;
    }, 'Second account project list');
    if (heading.getAttribute('aria-expanded') === 'false') heading.click();
  }

  async function openDiscussion(ctx, state) {
    const discussion = await ctx.wait(() => {
      const row = projectRow(ctx, state);
      const toggle = row?.querySelector('.sidebar__node-open');
      if (ctx.visible(toggle) && toggle.getAttribute('aria-expanded') === 'false') toggle.click();
      const control = row?.querySelector('.sidebar__project-discussion');
      return ctx.visible(control) && control;
    }, 'Second account can open the invited shared project');
    discussion.click();
    await ctx.wait(() => {
      const heading = workspace()?.querySelector('.project-surface-heading h1');
      return ctx.visible(heading) && heading.textContent === state.projectName;
    }, 'Second account entered the shared project discussion');
  }

  async function openProject(ctx, state, { verifyUnread = true } = {}) {
    await openProjects(ctx);
    const badge = verifyUnread ? await ctx.wait(() => {
      const unread = projectRow(ctx, state)?.querySelector('.project-unread-badge');
      return ctx.visible(unread) && unread.getAttribute('aria-label');
    }, 'Unread reminder on the invited project row') : null;
    await openDiscussion(ctx, state);
    const project = await snapshot(ctx, state);
    const member = project.members.find(row => row.userId === ctx.scope.expectedUserId);
    ctx.assert(project.id === state.remoteProjectId && project.ownerId !== ctx.scope.expectedUserId && member,
      'Review must take place in the invited project under a different account from the delivery owner');
    if (!verifyUnread) return { role: member.role, projectId: project.id };

    const newest = await ctx.wait(async () => {
      const page = await timeline(ctx, state);
      return page.latestSequence > 0 && page;
    }, 'Read-only latest project sequence');
    const receipt = await ctx.wait(async () => {
      const projects = await ctx.team('list', { projectId: null });
      const entry = projects.find(row => row.id === state.remoteProjectId);
      return entry?.unreadCount === 0 && entry.lastReadSequence >= newest.latestSequence && entry;
    }, 'Opening the focused discussion acknowledged its unread messages', 25000);
    await ctx.click(workspace, '项目');
    await ctx.wait(() => {
      const item = projectRow(ctx, state);
      return item && !item.querySelector('.project-unread-badge');
    }, 'The project row cleared its unread badge after the read receipt', 20000);
    await openDiscussion(ctx, state);
    return {
      projectId: project.id, reviewerUserId: member.userId, role: member.role,
      unreadBefore: badge, lastReadSequence: receipt.lastReadSequence, unreadAfter: receipt.unreadCount,
    };
  }

  async function tab(ctx, label) {
    (await ctx.wait(() => {
      const control = workspace()?.querySelector(`[role="tab"][aria-label="${CSS.escape(label)}"]`);
      return ctx.visible(control) && control;
    }, `Second account project tab ${label}`)).click();
  }

  async function downloadArtifact(ctx, state) {
    const filename = 'project-result.md';
    const downloadPath = `${ctx.scope.cwd}/${filename}`;
    const expectedSha = state.artifactSha256;
    const expectedBytes = state.artifactBytes;
    ctx.assert(/^[0-9a-f]{64}$/.test(expectedSha) && Number.isInteger(expectedBytes) && expectedBytes > 0
      && expectedBytes <= 1024 * 1024, 'Missing independently calculated owner artifact hash and byte length');
    await tab(ctx, '资料与成果');
    const fileRow = () => [...document.querySelectorAll('.project-material-row')].find(row => {
      const title = row.querySelector('.project-file-title');
      return ctx.visible(row) && title?.textContent.trim() === filename && row.textContent.includes('已就绪');
    });
    await ctx.click(fileRow, '预览');
    const title = `预览：${filename}`;
    const markers = ['TOTAL=18', state.sourceMarker].filter(Boolean);
    await ctx.wait(() => {
      const body = ctx.dialog(title)?.querySelector('.project-resource-preview__body');
      return ctx.visible(body) && markers.every(marker => body.textContent.includes(marker));
    }, 'Review preview contains the real computed result and source marker');
    (await ctx.wait(() => {
      const close = ctx.dialog(title)?.querySelector('[aria-label="关闭文件预览"]');
      return ctx.visible(close) && !close.disabled && close;
    }, 'Close the artifact preview before downloading')).click();

    const readDownload = () => ctx.call('read_file_base64', { path: downloadPath, maxBytes: 1024 * 1024 });
    let encoded = await readDownload().catch(() => undefined);
    if (encoded !== undefined) ctx.assert(state.resume, 'Reviewer download destination already contains a file');
    else {
      const download = await ctx.wait(() => ctx.button(fileRow(), '下载'), 'Second account Download button');
      await ctx.call('write_text_file', {
        path: 'project-download-picker-ready.json', workspaceRoot: ctx.scope.cwd,
        content: JSON.stringify({ nonce: ctx.scope.nonce, cwd: ctx.scope.cwd, filename }),
      });
      download.click();
      encoded = await ctx.wait(async () => readDownload().catch(() => null),
        'Production save dialog wrote downloaded bytes to the authorized reviewer workspace', 45000);
    }
    const bytes = Uint8Array.from(atob(encoded), character => character.charCodeAt(0));
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    const sha256 = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    ctx.assert(bytes.length === expectedBytes && sha256 === expectedSha, 'Downloaded bytes differ from the owner’s actual output');
    return { filename, bytes: bytes.length, sha256, sourceMarkerVerified: Boolean(state.sourceMarker) };
  }

  async function reviewArtifactAndAccept(ctx, state) {
    const project = await ctx.wait(async () => {
      const value = await snapshot(ctx, state);
      return value.assets.some(row => row.id === state.documentId && row.title === 'project-result.md' && row.status === 'ready') && value;
    }, 'Shared delivery is indexed and available to the second account', 180000);
    const member = project.members.find(row => row.userId === ctx.scope.expectedUserId);
    const task = project.tasks.find(row => row.id === state.taskId);
    ctx.assert(project.role === 'admin' && member?.role === 'admin' && project.ownerId !== member.userId,
      'The second account must be a project administrator to accept work');
    const intent = ctx.checks['reviewer-acceptance-intent'];
    ctx.assert((task?.status === 'review' || state.resume && task?.status === 'accepted'
      && intent?.acceptanceTaskId === task.id && intent.acceptanceActorId === member.userId && task.revision > intent.acceptanceRevision)
      && task.sourceMessageId === state.sourceMessageId, 'The shared task must await acceptance or match the recorded intent and completed revision');
    if (state.runId) ctx.assert(project.runs.some(row => row.id === state.runId && row.taskId === task.id
      && row.actorId === project.ownerId && row.status === 'completed'), 'Delivery execution does not belong to the agreed owner and task');
    const publication = await ctx.wait(async () => {
      const page = await timeline(ctx, state);
      return page.messages.find(row => row.author.kind === 'system' && row.replyTo === state.sourceMessageId
        && row.references.some(reference => reference.kind === 'document' && reference.id === state.documentId));
    }, 'The shared artifact is linked to the same source discussion');

    await ctx.click(workspace, '工作台');
    const artifact = await downloadArtifact(ctx, state);
    if (intent) ctx.assert(intent.acceptanceArtifactSha256 === artifact.sha256, 'The reviewed download differs from the saved acceptance intent');
    await tab(ctx, '任务');
    const taskRow = await ctx.wait(() => [...document.querySelectorAll('.project-task-row')].find(row =>
      ctx.visible(row) && row.querySelector('.project-task-row__name')?.firstChild?.textContent === task.title),
    'Second account opened the delivered task');
    taskRow.click();
    const details = () => {
      const panel = workspace()?.querySelector('.project-task-inline');
      return panel?.getAttribute('aria-label') === `任务：${task.title}` ? panel : undefined;
    };
    await ctx.wait(() => details()?.querySelector('.project-task-detail-meta')?.textContent.includes(task.status === 'review' ? '待验收' : '已验收'),
      'Delivered task displays pending acceptance');
    if (task.status === 'review') {
      ctx.assert(!intent || intent.acceptanceTaskId === task.id && intent.acceptanceRevision === task.revision,
        'Task changed after the previous acceptance intent; review its state before retrying');
      const status = await ctx.wait(() => {
        const control = details()?.querySelector('select[aria-label="任务状态"]');
        return ctx.visible(control) && !control.disabled && control;
      }, 'Second account task status control');
      status.focus();
      status.click();
      const accept = await ctx.wait(() => {
        const list = document.getElementById(status.getAttribute('aria-controls'));
        if (!list) return null;
        const option = namedElement(ctx, '[role="option"]', '已验收', list);
        return option?.getAttribute('aria-disabled') !== 'true' && option;
      }, 'Authorized 已验收 option in the production status menu');
      accept.click();
      const confirm = await ctx.wait(() => ctx.button(ctx.dialog('确认验收任务？'), '确认验收'), 'Ready to confirm reviewer acceptance');
      await ctx.checkpoint('reviewer-acceptance-intent', {
        acceptanceTaskId: task.id, acceptanceRevision: task.revision, acceptanceActorId: member.userId, acceptanceArtifactSha256: artifact.sha256,
      });
      confirm.click();
    }
    const persisted = await ctx.wait(async () => {
      const latest = await snapshot(ctx, state);
      const next = latest.tasks.find(row => row.id === state.taskId);
      const initialRevision = ctx.checks['reviewer-acceptance-intent'].acceptanceRevision;
      const receipt = latest.events.find(event => event.kind === 'task_updated' && event.resourceId === next?.id
        && event.actorName === member.displayName && event.createdAt >= next.updatedAt);
      return next?.status === 'accepted' && next.revision === initialRevision + 1
        && next.sourceMessageId === state.sourceMessageId && receipt && next;
    }, 'Organization persisted the second account’s explicit acceptance');
    await ctx.wait(() => details()?.querySelector('.project-task-detail-meta')?.textContent.includes('已验收'),
      'Accepted status displayed in the task detail');
    await ctx.click(details, '查看来源讨论');
    await ctx.wait(() => {
      const source = messageRow(state.sourceMessageId);
      return ctx.visible(source) && document.activeElement === source
        && source.querySelector('.project-conversation__text')?.textContent.trim();
    }, 'Task source link focused its exact original discussion message');
    const approval = await ctx.wait(async () => {
      const page = await timeline(ctx, state);
      return page.messages.find(row => row.author.kind === 'system' && row.replyTo === state.sourceMessageId
        && row.text.includes('工作项已验收') && row.references.some(reference => reference.kind === 'task' && reference.id === state.taskId));
    }, 'Acceptance card links the same task and source discussion');
    return {
      projectId: project.id, reviewerUserId: member.userId, reviewerRole: member.role, taskId: task.id,
      documentId: state.documentId, artifact, status: persisted.status, revision: persisted.revision,
      sourceMessageId: state.sourceMessageId, sourceFocused: true, publicationMessageId: publication.id,
      acceptanceMessageId: approval.id,
    };
  }

  return { openProject, reviewArtifactAndAccept };
})();
