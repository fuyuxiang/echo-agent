// Evaluated by the isolated native project journey. All feature actions use production DOM controls.
(() => {
  const text = element => element?.textContent?.trim() ?? "";
  const workspace = () => document.querySelector(".project-workspace");
  const conversation = () => workspace()?.querySelector(".project-conversation-shell");
  const composer = () => conversation()?.querySelector(".project-conversation__composer textarea");
  const details = () => conversation()?.querySelector('aside[aria-label="项目详情"]');
  const selectedAttachment = () => conversation()?.querySelector('[aria-label="即将发送的资料和提及"]');
  const rowById = id => [...(conversation()?.querySelectorAll("article[data-msg-id]") ?? [])]
    .find(row => row.dataset.msgId === id);
  const rows = kind => [...(conversation()?.querySelectorAll("article[data-msg-id]") ?? [])]
    .filter(row => row.dataset.author === kind);
  const messageText = row => text(row?.querySelector(".project-conversation__text"));
  const messageAuthor = row => text(row?.querySelector(".project-conversation__message-header strong"));
  const messageQuote = row => row?.querySelector("button.project-conversation__quoted");
  const referenceButtons = row => [...(row?.querySelectorAll('[aria-label="引用来源"] button') ?? [])];
  const labeledButton = (root, label) => [...(root?.querySelectorAll("button[aria-label]") ?? [])]
    .find(button => button.getAttribute("aria-label") === label);
  const active = (ctx, element) => ctx.visible(element) && !element.matches(":disabled") && element;
  const waitButton = async (ctx, root, label) => ctx.wait(() => active(ctx, labeledButton(root(), label)), `项目界面按钮“${label}”`);
  const tagged = (ctx, purpose) => `${purpose}-${ctx.scope.nonce}`;
  const configuredName = (ctx, state) => state.expertName ?? `验收专家${ctx.scope.nonce.slice(0, 8)}`;
  const taskName = (ctx, state) => state.taskTitle ?? `讨论交付任务 ${tagged(ctx, "TASK")}`;
  const expertMarker = ctx => tagged(ctx, "EXPERT");

  async function openConversation(ctx) {
    await ctx.wait(() => ctx.visible(workspace()), "已打开当前验收项目");
    if (!ctx.visible(conversation())) (await waitButton(ctx, workspace, "讨论")).click();
    if (details()?.getAttribute("role") === "dialog") (await waitButton(ctx, details, "关闭项目详情")).click();
    return ctx.wait(() => ctx.visible(composer()) && composer(), "项目讨论输入框");
  }

  async function promptField(ctx, dialogTitle, name) {
    return ctx.wait(() => {
      const control = [...(ctx.dialog(dialogTitle)?.querySelectorAll("label") ?? [])]
        .find(label => text(label.querySelector("span")).replace(/\s*\*$/, "") === name)
        ?.querySelector("input, textarea, select");
      return active(ctx, control);
    }, `“${dialogTitle}”中的“${name}”字段`);
  }

  async function choose(ctx, field, predicate, label) {
    const expected = [...field.options].find(option => !option.disabled && predicate(option));
    ctx.assert(expected, `当前可选项缺少“${label}”`);
    if (field.value === expected.value) return;
    field.scrollIntoView({ block: "nearest" });
    field.click();
    const item = await ctx.wait(() => {
      const list = document.getElementById(field.getAttribute("aria-controls") ?? "");
      return [...(list?.querySelectorAll('[role="option"]') ?? [])]
        .find(option => ctx.visible(option) && text(option) === expected.label);
    }, `选择“${label}”`);
    item.click();
    await ctx.wait(() => field.value === expected.value, `“${label}”已选中`);
  }

  async function createExpert(ctx, state = {}) {
    const name = configuredName(ctx, state);
    const indicator = () => labeledButton(document, `查看专家 ${name} 详情`);
    const navigation = await ctx.wait(() => {
      const direct = labeledButton(document.querySelector('nav[aria-label="主导航"]'), "专家·技能·连接器");
      if (active(ctx, direct)) return direct;
      const more = document.querySelector('.sidebar__more-wrap button[aria-haspopup="menu"]');
      if (active(ctx, more) && more.getAttribute("aria-expanded") === "false") more.click();
      return [...document.querySelectorAll('#sidebar-more-menu [role="menuitem"]')]
        .find(item => ctx.visible(item) && text(item.querySelector(".sidebar__more-item-label")) === "专家·技能·连接器");
    }, "打开专家·技能·连接器");
    navigation.click();
    const manage = () => document.querySelector(".capability-page--experts");
    if (state.useExistingExpert) {
      await ctx.wait(() => active(ctx, indicator()), `本机已配置专家“${name}”`);
      return { expertName: name, expertSetup: "existing connector entry" };
    }
    await ctx.wait(() => ctx.visible(manage()), "本机专家管理页面");
    if (state.resume && active(ctx, indicator())) return { expertName: name, expertSetup: "resumed connector entry" };
    ctx.assert(!indicator(), `验收专家“${name}”已存在，请使用独立验收数据或继续既有验收`);
    await ctx.click(manage, "创建专家");
    const title = "创建专家";
    const field = async (selector, label) => ctx.wait(() => active(ctx, ctx.dialog(title)?.querySelector(selector)), label);
    ctx.set(await field('input[aria-label="专家名称"]', "专家名称"), name);
    ctx.set(await field('input[aria-label="专家描述"]', "专家职责描述"), "复核验收范围和建议，不执行工具。");
    ctx.set(await field('textarea[aria-label="专家指令"]', "专家指令"), state.expertInstructions ??
      `你是验收专家。被提及或能补充关键验收遗漏时，用一句中文提出可操作的复核建议，并准确包含专家确认标记 ${expertMarker(ctx)}。优先发现交付文件缺少 SOURCE 来源标记等追溯风险，只提供专业建议。`);
    await ctx.click(() => ctx.dialog(title), "创建");
    await ctx.wait(() => !ctx.dialog(title) && active(ctx, indicator()), `通过专家管理界面保存“${name}”`);
    return { expertName: name, expertSetup: "production connector UI" };
  }

  async function publishExpert(ctx, state) {
    const name = configuredName(ctx, state);
    await openConversation(ctx);
    if (!ctx.visible(details())) (await waitButton(ctx, workspace, "项目详情")).click();
    await ctx.wait(() => ctx.visible(details()), "项目详情中的专家");
    const listed = () => {
      const experts = [...(details()?.querySelectorAll(".project-person-details section") ?? [])]
        .find(section => text(section.querySelector("h3")).startsWith("AI 专家"));
      return [...(experts?.querySelectorAll("button.project-person strong") ?? [])]
        .some(el => text(el) === name || text(el).startsWith(`${name} · v`));
    };
    if (state.usePublishedExpert || state.resume && listed()) {
      await ctx.wait(listed, `已添加到此项目的专家“${name}”`);
      return name;
    }
    ctx.assert(!listed(), `验收项目已有专家“${name}”`);
    await ctx.click(details, "添加专家");
    const configure = "添加项目专家";
    await choose(ctx, await promptField(ctx, configure, "专家"), option => option.label === name, name);
    ctx.set(await promptField(ctx, configure, "项目职责"), state.expertRole ?? "核对交付范围和可重复的项目验收步骤");
    if (state.expertMode) {
      await choose(ctx, await promptField(ctx, configure, "参与方式"), option => option.value === state.expertMode, "指定专家参与方式");
    }
    await ctx.click(() => ctx.dialog(configure), "预览共享内容");
    const preview = "发布项目专家";
    const instructions = (await promptField(ctx, preview, "共享指令")).value;
    ctx.assert(instructions.trim(), "项目专家发布预览缺少本机连接器中的专家指令");
    if (!state.useExistingExpert && !state.expertInstructions) {
      ctx.assert(instructions.includes(expertMarker(ctx)), "共享预览与此次验收创建的专家定义不一致");
    }
    await ctx.click(() => ctx.dialog(preview), "发布到本项目");
    await ctx.wait(() => !ctx.dialog(preview) && listed(), `将“${name}”添加到共享项目`);
    return name;
  }

  async function action(ctx, id, label) {
    const row = await ctx.wait(() => ctx.visible(rowById(id)) && rowById(id), `实际来源消息 ${id}`);
    row.scrollIntoView({ block: "center" });
    row.focus({ preventScroll: true });
    const trigger = await ctx.wait(() => active(ctx, row.querySelector('button[aria-haspopup="menu"]')), "来源消息的更多操作菜单");
    trigger.click();
    const menu = () => document.querySelector('[role="menu"][aria-label="项目消息操作"]');
    await ctx.click(menu, label);
  }

  async function quote(ctx, id) {
    await action(ctx, id, "引用回复");
    await waitButton(ctx, conversation, "取消引用回复");
  }

  async function openQuoted(ctx, rowId, expectedTargetId) {
    const quoted = await ctx.wait(() => active(ctx, messageQuote(rowById(rowId))), `消息 ${rowId} 中的原消息按钮`);
    quoted.scrollIntoView({ block: "center" });
    quoted.focus({ preventScroll: true });
    quoted.click();
    await ctx.wait(() => document.activeElement?.dataset.msgId === expectedTargetId, `定位并聚焦原消息 ${expectedTargetId}`);
  }

  const ownedMessage = marker => rows("human").find(row =>
    row.dataset.own === "true" && messageText(row).split(/\s+/).includes(marker));
  const publishedValue = row => ({ id: row.dataset.msgId, text: messageText(row) });

  async function sendMessage(ctx, { body, mention, marker }) {
    const area = await openConversation(ctx);
    ctx.assert(!area.value.trim(), "验收讨论输入框存在未提交草稿");
    area.focus();
    if (mention) {
      ctx.set(area, `@${mention}`);
      const option = await ctx.wait(() => [...document.querySelectorAll('[role="listbox"][aria-label="提及项目成员"] [role="option"]')]
        .find(item => ctx.visible(item) && text(item.querySelector("strong")) === mention), `从提及列表选择“${mention}”`);
      option.click();
      await ctx.wait(() => area.value === `@${mention} `, `“${mention}”已成为实际提及对象`);
    }
    ctx.set(area, area.value + body);
    (await waitButton(ctx, conversation, "发送项目消息")).click();
    const posted = await ctx.wait(() => ownedMessage(marker), `已发送并显示自己的讨论 ${marker}`, 90000);
    return publishedValue(posted);
  }

  async function waitForReply(ctx, { sourceId, marker, kind, name, retry = false }) {
    let checkedAt = 0;
    let retried = false;
    const row = await ctx.wait(async () => {
      const answer = rows(kind).find(candidate => text(messageQuote(candidate)).includes(marker)
        && (!name || messageAuthor(candidate) === name) && messageText(candidate));
      if (answer) return answer;
      if (!retry || retried || !ctx.team || Date.now() < checkedAt) return false;
      const controls = [...(workspace()?.querySelectorAll('.project-inline-error[role="status"] button') ?? [])]
        .filter(button => active(ctx, button) && text(button) === "重试回复");
      if (controls.length !== 1) return false;
      checkedAt = Date.now() + 3000;
      // The visible retry labels are generic. Check read-only identity before
      // clicking so a failed response from another source is never retried.
      const failures = (await ctx.team("conversation")).replyFailures ?? [];
      if (failures.length === 1 && failures[0].messageId === sourceId && active(ctx, controls[0])) {
        retried = true;
        controls[0].click();
      }
      return false;
    }, `${name ?? kind} 回复验收消息 ${marker}`, 240000);
    return { row, retried };
  }

  async function ownerDiscussion(ctx, state = {}) {
    ctx.assert(!state.expertMode || ["mention", "proactive"].includes(state.expertMode), "验收专家必须允许参与讨论");
    const name = await publishExpert(ctx, state);
    const marker = tagged(ctx, "DISCUSSION");
    const body = state.ownerBody ??
      "请从验收职责出发提出一项实际可复测的验收检查，附上你的专家确认标记。项目需要交付一份供另一位成员复核的验收文档。";
    const ownerFact = state.ownerFact ?? tagged(ctx, "OWNERFACT");
    const existing = state.resume && ownedMessage(marker);
    const sent = existing ? publishedValue(existing) : await sendMessage(ctx, {
      body: `${marker} ${body} 发起人留存校验代号：${ownerFact}。`, mention: name, marker
    });
    ctx.assert(sent.text.includes(ownerFact), "已显示的发起人发言缺少验收所需校验代号");
    const requireConfirmation = state.expectedExpertText ??
      (!state.usePublishedExpert && !state.useExistingExpert && !state.expertInstructions ? expertMarker(ctx) : "");
    const { row: reply, retried } = await waitForReply(ctx, { sourceId: sent.id, marker, kind: "expert", name, retry: true });
    ctx.assert(!requireConfirmation || messageText(reply).includes(requireConfirmation),
      `真实专家回复缺少约定确认标记：${messageText(reply).slice(0, 500)}`);
    return { ownerMessageId: sent.id, ownerText: sent.text, ownerFact, expertName: name,
      expertMessageId: reply.dataset.msgId, expertText: messageText(reply), expertReplyRetried: retried };
  }

  async function reviewerDiscussion(ctx, state) {
    await openConversation(ctx);
    const owner = await ctx.wait(() => {
      const row = rowById(state.ownerMessageId);
      return ctx.visible(row) && row.dataset.own !== "true" && row.dataset.author === "human"
        && (!state.ownerText || messageText(row) === state.ownerText) && row;
    }, "另一位真实成员看到发起人的原讨论", 90000);
    if (state.expertMessageId) await ctx.wait(() => {
      const row = rowById(state.expertMessageId);
      return ctx.visible(row) && row.dataset.author === "expert" && messageAuthor(row) === state.expertName;
    }, "另一位成员看到相同的真实专家回复", 90000);
    const marker = tagged(ctx, "REVIEWER");
    const reviewerFact = state.reviewerFact ?? tagged(ctx, "REVIEWERFACT");
    let existing = state.resume && ownedMessage(marker);
    if (!existing) {
      await quote(ctx, owner.dataset.msgId);
      const body = state.reviewerBody ?? "我同意采用该验收口径。请从这条讨论建立交付任务，将可重现的检查结果和实际验收标记写入交付文件。";
      const sent = await sendMessage(ctx, { body: `${marker} ${body} 复核人留存校验代号：${reviewerFact}。`, marker });
      existing = rowById(sent.id);
    }
    const sent = publishedValue(existing);
    ctx.assert(sent.text.includes(reviewerFact), "已显示的复核人发言缺少验收所需校验代号");
    await openQuoted(ctx, sent.id, owner.dataset.msgId);
    return { reviewerMessageId: sent.id, reviewerText: sent.text, reviewerFact };
  }

  async function proactiveDiscussion(ctx, state) {
    await openConversation(ctx);
    ctx.assert(state.expertName, "主动参与验收需要已发布的专家名称");
    const marker = tagged(ctx, "PROACTIVE");
    const existing = state.resume && ownedMessage(marker);
    const body = state.proactiveBody ??
      "验收计划遗漏了对 SOURCE 来源标记的检查，而交付文件必须能追溯到原始证据。需要补一条具体、可重复的核对建议。";
    const sent = existing ? publishedValue(existing) : await sendMessage(ctx, { body: `${marker} ${body}`, marker });
    ctx.assert(!messageQuote(rowById(sent.id)) && !/@/.test(sent.text), "主动参与验收需要一条未提及专家的独立讨论");
    const { row: reply } = await waitForReply(ctx, { sourceId: sent.id, marker, kind: "expert", name: state.expertName });
    ctx.assert(!state.expectedProactiveText || messageText(reply).includes(state.expectedProactiveText),
      `主动参与回复缺少约定内容：${messageText(reply).slice(0, 500)}`);
    await openQuoted(ctx, reply.dataset.msgId, sent.id);
    return { proactiveMessageId: sent.id, proactiveText: sent.text,
      proactiveExpertMessageId: reply.dataset.msgId, proactiveExpertText: messageText(reply) };
  }

  async function createTaskFromSource(ctx, state) {
    await openConversation(ctx);
    const source = state.sourceMessageId ?? state.reviewerMessageId ?? state.ownerMessageId;
    const title = taskName(ctx, state);
    ctx.assert(source, "验收任务需要已发送的来源消息 ID");
    const taskCard = () => rows("system").find(row => referenceButtons(row)
      .some(button => button.getAttribute("aria-label") === `任务 · ${title}`));
    const existing = state.resume && taskCard();
    if (existing) {
      await openQuoted(ctx, existing.dataset.msgId, source);
      return { taskTitle: title, sourceMessageId: source, taskCardMessageId: existing.dataset.msgId };
    }
    const sourceText = messageText(await ctx.wait(() => rowById(source), "读取实际来源讨论"));
    await action(ctx, source, "从消息创建任务");
    const prompt = "从讨论创建任务";
    const taskTitle = await promptField(ctx, prompt, "任务名称");
    const description = await promptField(ctx, prompt, "任务说明");
    ctx.assert(description.value === sourceText, "任务表单没有预填准确的来源讨论");
    ctx.set(taskTitle, title);
    if (state.taskDescription !== undefined) ctx.set(description, state.taskDescription);
    ctx.set(await promptField(ctx, prompt, "验收要求"), state.taskAcceptance ?? "交付任务文件，内容包含约定标记，让第二位项目成员复核。");
    if (state.assigneeId || state.assigneeName) {
      await choose(ctx, await promptField(ctx, prompt, "负责人"),
        option => state.assigneeId ? option.value === state.assigneeId : option.label === state.assigneeName, "指定的任务负责人");
    }
    await ctx.click(() => ctx.dialog(prompt), "创建任务");
    const surface = () => [...document.querySelectorAll("section[aria-label]")]
      .find(element => ctx.visible(element) && element.getAttribute("aria-label") === `任务：${title}`);
    await ctx.wait(() => !ctx.dialog(prompt) && surface(), `已打开从讨论创建的“${title}”任务`, 90000);
    await ctx.click(surface, "查看来源讨论");
    await ctx.wait(() => document.activeElement?.dataset.msgId === source, "任务详情定位到准确的来源讨论");
    const card = await ctx.wait(taskCard, "讨论显示已同步的任务卡片", 90000);
    return { taskTitle: title, sourceMessageId: source, taskCardMessageId: card.dataset.msgId };
  }

  async function attachPublishedFile(ctx, name) {
    (await waitButton(ctx, conversation, "添加项目资料")).click();
    const drawer = () => ctx.dialog("任务：项目记忆与文档");
    const search = await ctx.wait(() => active(ctx, drawer()?.querySelector('input[aria-label="搜索资料"]')), "项目文档选择器");
    ctx.set(search, name);
    const item = await ctx.wait(() => [...(drawer()?.querySelectorAll("article.project-material-row") ?? [])]
      .find(row => ctx.visible(row) && text(row.querySelector(".project-file-title")) === name
        && ctx.button(row, "添加到消息")), `可引用的已就绪项目文档“${name}”`, 180000);
    ctx.button(item, "添加到消息").click();
    await ctx.wait(() => !drawer() && text(selectedAttachment()).includes(name), "项目文档已添加到回查消息");
  }

  async function askEchoAndVerify(ctx, state) {
    const source = state.echoSourceMessageId ?? state.sourceMessageId ?? state.reviewerMessageId ?? state.ownerMessageId;
    const { fileName, fileNeedle } = state;
    ctx.assert(source && fileName && fileNeedle, "Echo 回查需要原讨论 ID、已发布文档名和文件中的独立校验标记");
    await openConversation(ctx);
    if (state.publicationMessageId && state.sourceMessageId) {
      await openQuoted(ctx, state.publicationMessageId, state.sourceMessageId);
    }
    const marker = tagged(ctx, state.echoMarkerPrefix ?? "ECHO");
    const existing = state.resume && ownedMessage(marker);
    if (!existing) {
      await attachPublishedFile(ctx, fileName);
      await quote(ctx, source);
    }
    const question = state.echoQuestion ??
      `请给出随附项目交付文档《${fileName}》中实际记录的唯一交付验收标记。逐字保留标记并引用该文件。`;
    const sent = existing ? publishedValue(existing) : await sendMessage(ctx, { body: `${marker} ${question}`, mention: "Echo", marker });
    const { row: answer } = await waitForReply(ctx, { sourceId: sent.id, marker, kind: "echo", retry: true });
    ctx.assert(messageText(answer).includes(state.expectedEchoText ?? fileNeedle),
      `Echo 未从真实项目文档回查出验收标记：${messageText(answer).slice(0, 500)}`);
    if (state.expectedTotal !== undefined) {
      ctx.assert(new RegExp(`\\b${state.expectedTotal}\\b`).test(messageText(answer)), "Echo 未给出交付文档中的实际合计");
    }
    const extracted = messageText(answer).startsWith("我找到以下项目记录，可点开出处核对。");
    ctx.assert(state.allowExtractiveEcho || !extracted, "Echo 降级成了摘录，未生成经校验的模型回答");
    const answerId = answer.dataset.msgId;
    await openQuoted(ctx, answerId, sent.id);
    await openQuoted(ctx, sent.id, source);

    const fileCitation = () => referenceButtons(rowById(answerId)).find(button =>
      active(ctx, button) && text(button).replace(/ · v\d+$/, "") === `文档 · ${fileName}`);
    const link = await ctx.wait(fileCitation, "Echo 回复包含该交付文档的可打开引用");
    link.scrollIntoView({ block: "center" });
    link.click();
    const title = `预览：${fileName}`;
    await ctx.wait(() => {
      const body = ctx.dialog(title)?.querySelector(".project-resource-preview__body");
      const error = body?.querySelector('[role="alert"]');
      ctx.assert(!ctx.visible(error), `真实文档预览失败：${text(error)}`);
      return ctx.visible(body) && text(body).includes(fileNeedle);
    }, "打开 Echo 引用并核对实际发布的文档正文", 90000);
    (await waitButton(ctx, () => ctx.dialog(title)?.closest(".project-side-panel"), "关闭文件预览")).click();
    return { echoQuestionId: sent.id, echoMessageId: answerId, echoText: messageText(answer),
      originalMessageId: source, openedDocument: fileName, verifiedFileNeedle: fileNeedle, extractiveFallback: extracted };
  }

  async function recallHumanMemory(ctx, state) {
    await openConversation(ctx);
    const facts = state.humanRecall ?? [
      { messageId: state.ownerMessageId, needle: state.ownerFact },
      { messageId: state.reviewerMessageId, needle: state.reviewerFact },
    ];
    ctx.assert(facts.length === 2 && facts.every(fact => fact.messageId && fact.needle)
      && new Set(facts.map(fact => fact.messageId)).size === 2, "回查需要两位成员分别提供的事实及其确切原消息 ID");
    const marker = tagged(ctx, "ECHO-HUMANS");
    const question = state.humanRecallQuestion ??
      "先前讨论中，发起人留存的校验代号与复核人留存的校验代号分别是什么？逐字给出两个代号，每项引用说出该代号的成员原消息。";
    ctx.assert(facts.every(fact => !question.includes(fact.needle)), "回查问题不得提供待核对的答案");
    const existing = state.resume && ownedMessage(marker);
    const sent = existing ? publishedValue(existing) : await sendMessage(ctx, { body: `${marker} ${question}`, mention: "Echo", marker });
    ctx.assert(facts.every(fact => !sent.text.includes(fact.needle)), "已发送的回查问题不得包含答案");
    const { row: answer } = await waitForReply(ctx, { sourceId: sent.id, marker, kind: "echo", retry: true });
    const answerText = messageText(answer);
    ctx.assert(facts.every(fact => answerText.includes(fact.needle)),
      `Echo 未独立回查出两位成员的记录：${answerText.slice(0, 500)}`);
    ctx.assert(state.allowExtractiveEcho || !answerText.startsWith("我找到以下项目记录，可点开出处核对。"),
      "两位成员的信息回查降级成了摘录");
    const expectedIds = new Set(facts.map(fact => fact.messageId));
    const opened = new Set();
    const citations = referenceButtons(answer).filter(button => active(ctx, button) && text(button).startsWith("消息 · "));
    for (const citation of citations) {
      citation.scrollIntoView({ block: "center" });
      citation.focus({ preventScroll: true });
      citation.click();
      const focused = await ctx.wait(() => {
        const node = document.activeElement;
        return node?.matches("article[data-msg-id]") && node;
      }, "打开 Echo 的消息来源链接");
      if (expectedIds.has(focused.dataset.msgId)) opened.add(focused.dataset.msgId);
      if (opened.size === expectedIds.size) break;
    }
    ctx.assert(opened.size === expectedIds.size, "Echo 的来源链接未定位到两位成员各自的原发言");
    return { echoHumanQuestionId: sent.id, echoHumanMessageId: answer.dataset.msgId, echoHumanText: answerText,
      openedHumanSourceIds: [...opened] };
  }

  window.__echoProjectConversationUi = {
    createExpert, ownerDiscussion, reviewerDiscussion, proactiveDiscussion, createTaskFromSource, askEchoAndVerify, recallHumanMemory,
  };
})();
