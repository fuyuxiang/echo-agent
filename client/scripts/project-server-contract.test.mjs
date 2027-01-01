// @vitest-environment jsdom
// Opt-in integration test. Use the built sibling's dist directory and a matching Node ABI.
// A transport adapter replaces Tauri. Fastify supplies all HTTP responses.
import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { randomUUID, webcrypto } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";

const bridge = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", async load => ({ ...await load(), invoke: bridge }));

const dist = process.env.ECHO_TEST_SERVER_DIST;
const projectContract = (name, check, config = {}) => it.skipIf(!dist)(name, async () => {
  const requireServer = createRequire(resolve(dist, "app.js"));
  const load = filename => requireServer("./" + filename + ".js");
  const { buildApp } = load("app");
  const { openDb } = load("db/index");
  const { ensureOrgScope } = load("server");
  const { testConfig } = load("config");
  const { createUser } = load("dao/users");
  const { useProjectsStore } = await import("../src/stores/projects-store");
  const { useOrgSessionStore } = await import("../src/stores/org-session-store");

  const folder = mkdtempSync(join(tmpdir(), "echo-client-server-"));
  const db = openDb({ path: ":memory:" });
  let app;
  vi.stubGlobal("crypto", webcrypto);
  try {
    ensureOrgScope(db);
    app = buildApp({ db, cfg: testConfig({ storageDir: folder, ...config }), serveWeb: false });
    if (config.directDocumentVision) {
      const chat = load("models/chat-config").resolveChatConfig(db,app.deps.cfg);
      load("models/document-capabilities").recordProbe(db,app.deps.cfg,chat,"verified",2);
    }
    const users = {};
    for (const username of ["owner", "author"]) {
      const password = randomUUID();
      const { id } = await createUser(db, { username, role: "member", password });
      const login = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username, password, deviceId: randomUUID() } });
      users[username] = { id, authorization: "Bearer " + login.json().data.accessToken };
    }
    const request = async (method, url, payload, who = "owner", headers = {}) => {
      const res = await app.inject({ method, url, headers: { ...headers, authorization: users[who].authorization }, payload });
      expect(res.statusCode, res.body).toBe(200);
      return res.json().data;
    };
    const root = "/api/v1/projects";
    const { id } = await request("POST", root, { name: "评审", goal: "汇总评审材料" });
    const base = root + "/" + id;
    await request("POST", base + "/members", { username: "author", role: "collaborator" });
    const read = () => request("GET", base);
    const project = { id: "local", name: "本机", createdAt: "2026-01-01", tasks: [], assets: [],
      members: [], experts: [], connectors: [], conversations: [], plans: [], skills: [], sharedProjects: { account: id } };
    useProjectsStore.setState({ projects: [project], persistError: null });
    useOrgSessionStore.setState({ boundaryRevision: 1, session: { loggedIn: true, accountId: "account",
      accountGeneration: 1, user: { id: users.owner.id, username: "owner" } } });

    bridge.mockImplementation(async (command, args) => {
      if (command === "projects_save") return;
      // Model connection proofs are local to Tauri. Exercise the new IPC
      // contract while keeping grant creation and consumption on Fastify.
      if (command === "agent_auth_status") {
        expect(args).toEqual({ execution: { grantId:expect.any(String), modelId:"test-model" } });
        return { ready:true, queueAuthority:"test-runtime", executionRecipient:"test-route-" + args.execution.grantId };
      }
      if (command === "org_project_read_chat_image") {
        expect(args).toMatchObject({ projectId: id, expectedGeneration: 1 });
        const res = await app.inject({ method: "GET", url: base + "/conversation/files/" + args.fileId,
          headers: { authorization: users.owner.authorization } });
        expect(res.statusCode).toBe(200);
        expect(res.headers["content-type"]).toBe("application/octet-stream");
        return Uint8Array.from(res.rawPayload).buffer;
      }
      expect(command).toBe("org_project_request");
      const { action, projectId, resourceId, body } = args;
      if (action === "capabilities") return request("GET", root + "/capabilities");
      expect(projectId).toBe(id);
      switch (action) {
        case "conversation": return request("GET", base + "/conversation" + (body?.before ? "?before=" + body.before : ""));
        case "sendConversationMessage": return request("POST", base + "/conversation", body);
        case "conversationSettings": return request("GET",base+"/conversation/settings");
        case "listChatFiles": return request("GET",base+"/chat-files?"+new URLSearchParams(body));
        case "promoteChatFile": return request("POST",base+"/chat-files/"+resourceId+"/promote",body);
        case "snapshot": return read();
        case "createDecision": return request("POST", base + "/decisions", body);
        case "updateDecision": return request("PATCH", base + "/decisions/" + resourceId, body);
        case "createAssignments": return request("POST", base + "/assignments", body);
        case "grantExecution": return request("POST", base + "/tasks/" + resourceId + "/grant", body);
        case "claimTask": return request("POST", base + "/tasks/" + resourceId + "/claim", body);
        default: throw new Error("Unexpected operation " + action);
      }
    });

    const authorize = async (legacy, question) => {
      const { documentRequest } = await import("../src/lib/project-document-request");
      const { teamProjectRequest } = await import("../src/lib/team-project-client");
      return documentRequest(legacy,await teamProjectRequest("conversationSettings",id),"auto",question);
    };
    await check({ load, app, id, base, users, request, read, project, authorize });
  } finally {
    vi.unstubAllGlobals();
    await app?.close();
    db.close();
    rmSync(folder, { recursive: true, force: true });
  }
}, 45000);

projectContract("connects real desktop assignment, authorization and task projection to Fastify",
  async ({ load, app, id, base, users, request, read, project }) => {
    const { drain } = load("kb/ingest/worker");
    const { parseAssignment } = await import("../src/lib/project-assignment");
    const { commitAssignment, confirmedAssignmentTask } = await import("../src/lib/project-assignment-actions");
    const { projectTaskRows } = await import("../src/lib/project-tasks");
    const { taskInputs } = await import("../src/lib/project-task-inputs");
    const { authorizeExecution, processExecutionGrant } = await import("../src/lib/project-execution-grants");
    const { saveProjectDecision } = await import("../src/lib/project-decision");
    const { teamProjectMemory } = await import("../src/lib/project-memory");
    const { teamProjectRequest, projectCollaborationCapabilities } = await import("../src/lib/team-project-client");
    await request("POST", base + "/conversation", { clientRequestId: randomUUID(), text: "请准备材料，发布后由 Echo 汇总。", mentionIds: [users.author.id] });
    const state = await read();

    // No model is configured in this fixture. An assignment must not become
    // a project fact even though the new server advertises automatic memory.
    expect((await projectCollaborationCapabilities()).automaticProjectMemory).toBe(true);
    expect((await teamProjectRequest("snapshot", id)).automaticMemories).toEqual([]);
    expect((await request("GET", base, undefined, "author")).automaticMemories).toEqual([]);
    const page = await request("GET", base + "/conversation");
    const source = page.messages.find(m => m.text.includes("汇总"));
    const context = { sources: [source], people: state.members.map(m => ({ kind: "human", id: m.userId, name: m.displayName, username: m.username })),
      experts: [], documents: [] };
    const { items } = parseAssignment(JSON.stringify({ tasks: [
      { id: "first", title: "准备材料", owner: users.author.id, reviewer: users.owner.id, sourceMessageIds: [source.id] },
      { id: "brief", title: "汇总", owner: users.owner.id, executor: "echo", dependencies: ["first"], sourceMessageIds: [source.id] },
    ] }), context);
    const scope = { project, account: "account", sharedId: id, assertCurrent() {},
      workspace: { snapshot: state, refresh: read, mutate: (action, body, resourceId) => teamProjectRequest(action, id, body, resourceId) } };
    await commitAssignment(scope, context, items);
    const assigned = await read();
    expect(assigned.tasks).toHaveLength(2);
    expect(confirmedAssignmentTask(assigned, id, [source])).toBeTruthy();
    const first = assigned.tasks.find(t => t.title === "准备材料");
    const brief = assigned.tasks.find(t => t.title === "汇总");
    expect(brief.dependencyIds).toEqual([first.id]);
    await authorizeExecution(id, project.id, brief, "test-model");
    const grant = (await read()).tasks.find(t => t.id === brief.id).executionGrant;
    const sessionId = randomUUID();
    const start = vi.fn(async (snapshot, task, _model, capability) => {
      capability.autoGrant.assertCurrent();
      await capability.autoGrant.verifyRecipient();
      expect(capability.autoGrant.recipient).toMatchObject({ modelId:"test-model", authority:"test-runtime" });
      expect(capability.autoGrant.id).toBe(grant.id);
      const rows = projectTaskRows(project, snapshot, "account", {}, users.owner.id);
      expect(taskInputs(rows.find(r => r.remoteId === task.id), rows, project)).toMatchObject([{ title: "source.txt", version: 1 }]);
      await teamProjectRequest("claimTask", id, { expectedRevision: task.revision, sessionId, grantId: capability.autoGrant.id,
        deviceId: capability.autoGrant.deviceId }, task.id);
      return sessionId;
    });
    await processExecutionGrant(grant.id, start);
    expect(start).not.toHaveBeenCalled();

    const path = base + "/tasks/" + first.id + "/deliveries";
    const boundary = randomUUID();
    const payload = Object.entries({ clientRequestId: randomUUID(), expectedRevision: first.revision }).map(([k,v]) =>
      `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`).join("") +
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="source.txt"\r\nContent-Type: text/plain\r\n\r\n评审输入\r\n--${boundary}--\r\n`;
    const draft = await request("POST", path, Buffer.from(payload), "author", { "content-type": "multipart/form-data; boundary=" + boundary });
    const target = path + "/" + draft.delivery.id;
    const approved = await request("POST", target + "/reviews", { clientRequestId: randomUUID(), expectedRevision: draft.revision, decision: "accepted" });
    await processExecutionGrant(grant.id, start);
    expect(start).not.toHaveBeenCalled();
    await request("POST", target + "/publish", { clientRequestId: randomUUID(), expectedRevision: approved.revision });
    await drain(app.deps);
    await processExecutionGrant(grant.id, start);
    expect(start).toHaveBeenCalledOnce();
    expect((await read()).tasks.find(t => t.id === brief.id)).toMatchObject({ executionBusy: true, status: "in_progress" });
    // The server uses JS UTF-16 code units, including for a recovered outbox row.
    const run = { runId: randomUUID(), taskId: brief.id, sessionId };
    await request("POST", base + "/runs", { ...run, status: "running" });
    const over = "中".repeat(11999) + "📌";
    const rejected = await app.inject({ method: "POST", url: base + "/runs",
      headers: { authorization: users.owner.authorization }, payload: { ...run, status: "completed", summary: over } });
    expect(rejected.statusCode).toBe(400);
    expect((await read()).runs.find(row => row.id === run.runId)?.status).toBe("running");
    await request("POST", base + "/runs", { ...run, status: "completed", summary: over.slice(1) });
    const settled = await read();
    expect(settled.runs.find(row => row.id === run.runId)?.status).toBe("completed");
    expect(settled.tasks.find(row => row.id === brief.id)?.status).toBe("review");
    // Verify the desktop's revision-checked confirmation against the actual service.
    const initial = await request("POST", base + "/decisions", {
      content: "[范围:批量查询] [约束] 单次批量查询最多 500 条", clientRequestId: randomUUID(),
    }, "author");
    const proposal = (await read()).decisions.find(d => d.id === initial.id);
    expect(proposal.status).toBe("proposed");
    expect(teamProjectMemory(await read(), "account", "后端批量查询").decisions).toEqual([]);
    await request("PATCH", base + "/decisions/" + initial.id, { expectedRevision: proposal.revision, status: "active" });
    const current = await read();
    const previous = current.decisions.find(d => d.id === initial.id);
    const text = "客户确认单次批量查询从 500 条调到 1,000 条";
    await request("POST", base + "/conversation", { clientRequestId: randomUUID(), text }, "author");
    const message = (await request("GET", base + "/conversation")).messages.find(m => m.text === text);
    await saveProjectDecision({
      ...scope, workspace: { ...scope.workspace, snapshot: current }, requestId: randomUUID(), source: message,
      content: "[范围:批量查询] [约束] 单次批量查询最多 1,000 条", rationale: "客户确认", replaces: previous,
    });
    const next = await request("GET", base, undefined, "author");
    expect(next.decisions.find(d => d.id === initial.id).status).toBe("superseded");
    const active = next.decisions.find(d => d.status === "active");
    expect(active).toMatchObject({ supersedesId: previous.id, sourceMessageId: message.id });
    expect(teamProjectMemory(next, "author-account", "批量查询边界").decisions)
      .toEqual([{ id: active.id, revision: active.revision }]);
    expect(teamProjectMemory(next, "author-account", "登录页面").decisions).toEqual([]);
  });

projectContract("sends local chat drafts once, reads the original screenshot and keeps files out of project assets",
  async ({ id, base, request, read, project }) => {
    const { stageChatFiles, useChatFileDraft, chatFilesForSend, removeChatFiles, readChatImage } = await import("../src/lib/project-chat-files");
    const { useProjectConversation } = await import("../src/lib/project-conversation");
    const { projectCollaborationCapabilities } = await import("../src/lib/team-project-client");
    const features = await projectCollaborationCapabilities();
    expect(features.projectChatFiles).toBe(true);
    expect(features.projectEchoAnalysis).toBeUndefined();

    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=", "base64");
    const inputs = [new File([png], "截图.png", { type: "image/png" }), new File(["评审说明"], "说明.txt")];
    const scope = "account:" + id;
    const { result } = renderHook(() => ({
      drafts: useChatFileDraft(scope).files,
      chat: useProjectConversation({ projectId: project.id, sharedId: id, scope, enabled: true, poll: false }),
    }));
    const history = async () => (await request("GET", base + "/conversation", undefined, "author")).messages;
    await act(() => stageChatFiles(scope, inputs, 0));
    const pendingFileIds = result.current.drafts.map(file => file.id);
    const files = chatFilesForSend(scope, pendingFileIds);
    expect(files).toEqual([
      { name: "截图.png", mime: "image/png", base64: png.toString("base64") },
      { name: "说明.txt", mime: "text/plain", base64: Buffer.from("评审说明").toString("base64") },
    ]);
    expect(await history()).toEqual([]);

    const draft = { clientRequestId: randomUUID(), text: "", mentionIds: [], pendingFileIds };
    let sent, replay;
    await act(async () => {
      sent = await result.current.chat.send(draft);
      replay = await result.current.chat.send(draft);
      removeChatFiles(scope, pendingFileIds);
    });
    expect(result.current.drafts).toEqual([]);
    expect(sent.files).toEqual(files.map(({ name, mime }, index) => ({ id: expect.any(String), name, mime, size: inputs[index].size })));
    expect(sent.attachments).toEqual([]);
    expect(replay).toEqual(sent);
    expect(bridge.mock.calls.filter(([, args]) => args?.action === "sendConversationMessage")
      .every(([, args]) => !Object.hasOwn(args.body, "echoRequest"))).toBe(true);
    expect(result.current.chat.messages).toEqual([sent]);
    expect(await history()).toMatchObject([{ id: sent.id, files: sent.files }]);
    expect(await read()).toMatchObject({ assets: [], automaticMemories: [] });

    const createObjectURL = vi.fn(() => "blob:preview");
    vi.stubGlobal("URL", class extends URL { static createObjectURL = createObjectURL; });
    expect(await readChatImage(id, sent.files[0])).toBe("blob:preview");
    const [[preview]] = createObjectURL.mock.calls;
    expect(preview.type).toBe("image/png");
    expect(Buffer.from(await preview.arrayBuffer())).toEqual(png);
  });

// Use a valid raster with known pixels. The server removes metadata and re-encodes it before sending.
function samplePng() {
  const { createCanvas } = createRequire(resolve(dist,"app.js"))("@napi-rs/canvas");
  const canvas = createCanvas(32,32);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "blue";
  ctx.fillRect(0,0,32,32);
  return canvas.toBuffer("image/png").toString("base64");
}

function observe(content, text) {
  return content.slice(1).filter(part=>part.type==="text").map(part=>{
    const {id,page} = JSON.parse(part.text);
    return {id,page,text};
  });
}

projectContract("routes the selected group screenshot to the verified main model exactly once",
  async ({ id, base, request, read, project, authorize }) => {
    const { stageChatFiles, useChatFileDraft, removeChatFiles } = await import("../src/lib/project-chat-files");
    const { useProjectConversation } = await import("../src/lib/project-conversation");
    const { projectCollaborationCapabilities } = await import("../src/lib/team-project-client");
    const capabilities = await projectCollaborationCapabilities();
    expect(capabilities).toMatchObject({
      projectEchoAnalysis: true, projectEchoRevision: expect.any(Number), projectEchoMainOnly:true, documentPlanVersion:1, projectEchoDocuments:true,
    });
    const calls = [];
    vi.stubGlobal("fetch", async (url, init) => {
      const { messages } = JSON.parse(init.body);
      calls.push({ url, messages });
      const content = JSON.stringify({ mode: "general", answer: "建议用同一段代码测试 MODEL_FROM_PIXELS。",
        observations:observe(messages.at(-1).content,"候选 MODEL_FROM_PIXELS") });
      return Response.json({ choices: [{ message: { content } }] });
    });
    const scope = "account:" + id;
    const { result, unmount } = renderHook(() => ({
      drafts: useChatFileDraft(scope).files,
      chat: useProjectConversation({ projectId: project.id, sharedId: id, scope, enabled: true, poll: false }),
    }));
    const png = samplePng();
    await act(() => stageChatFiles(scope, [
      new File(["NOT_SELECTED"], "excluded.txt"), new File([Buffer.from(png, "base64")], "截图.png", { type: "image/png" }),
    ], 0));
    const pendingFileIds = result.current.drafts.map(file => file.id);
    const draft = {
      clientRequestId: randomUUID(), text: "@Echo 图里哪个适合编程？", mentionIds: ["echo"], pendingFileIds,
      echoRequest: await authorize({ version: 1, gatewayRevision: capabilities.projectEchoRevision, intent: "auto",
        inputs: [{ source: "upload", index: 1 }], coverage: "question", publicSearch: "off" },"图里哪个适合编程？"),
    };
    let sent;
    await act(async () => {
      sent = await result.current.chat.send(draft);
      expect(await result.current.chat.send(draft)).toEqual(sent);
      removeChatFiles(scope, pendingFileIds);
    });
    unmount();
    await vi.waitFor(async () => {
      const { messages } = await request("GET", base + "/conversation", undefined, "author");
      expect(messages.filter(m => m.author.kind === "echo")).toMatchObject([{
        replyTo: sent.id, text: expect.stringContaining("建议用同一段代码测试"),
        documentReceipts: [{fileId:sent.files[1].id,images:[{form:"embeddedImage",prepared:true,sent:true,checked:true}]}],
        references: [{ kind: "message", id: sent.id, title: expect.stringContaining("截图.png") }],
      }]);
    }, { timeout: 6000 });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://test.invalid/v1/chat/completions");
    const parts = calls[0].messages.at(-1).content;
    expect(parts.map(part=>part.type)).toEqual(["text","text","image_url"]);
    expect(JSON.parse(parts[1].text).title).toContain("截图.png");
    expect(parts[2].image_url.url).toBe("data:image/png;base64," + png);
    expect(parts[0].text).not.toContain(png);
    expect(JSON.stringify(calls)).not.toMatch(/NOT_SELECTED|excluded\.txt/);
    expect(await read()).toMatchObject({ assets: [], automaticMemories: [] });
  }, { projectEchoAnalysis: true, chatModel: "vision-test", chatBaseUrl: "https://test.invalid/v1",
    chatKey: "not-a-secret", documentPlanner:true, directDocumentVision:true });

projectContract("preserves slide order and excludes hidden slides and notes in an actual PPTX upload",
  async ({ id, base, request, read, project, authorize }) => {
    const PptxGenJS = createRequire(import.meta.url)("pptxgenjs");
    const deck = new PptxGenJS();
    const title = deck.addSlide();
    title.addText("项目工具候选清单", { x: 0, y: 0, w: 5, h: 1 });
    title.addNotes("PRIVATE_NOTE");
    const image = "data:image/png;base64," + samplePng();
    deck.addSlide().addImage({ data: image, x: 0, y: 0, w: 3, h: 3 });
    deck.addSlide().addTable([["指标", "值"], ["预计时间", "18 小时"]], { x: 0, y: 0, w: 5 });
    const hidden = deck.addSlide();
    hidden.hidden = true;
    hidden.addText("PRIVATE_HIDDEN", { x: 0, y: 0, w: 5, h: 1 });
    const binary = await deck.write({ outputType: "nodebuffer" });
    const images = [];
    let context;
    vi.stubGlobal("fetch", async (_url, init) => {
      const { messages } = JSON.parse(init.body);
      const input = messages.at(-1).content;
      context = JSON.parse(input[0].text);
      images.push(...input.filter(part=>part.type==="image_url").map(part=>part.image_url.url));
      const content = JSON.stringify({ mode: "general", answer: "第 3 页为 18 小时。",
        observations:observe(input,"SLIDE_IMAGE") });
      return Response.json({ choices: [{ message: { content } }] });
    });
    const { stageChatFiles, useChatFileDraft, removeChatFiles } = await import("../src/lib/project-chat-files");
    const { useProjectConversation } = await import("../src/lib/project-conversation");
    const { projectCollaborationCapabilities } = await import("../src/lib/team-project-client");
    const caps = await projectCollaborationCapabilities();
    const scope = "account:" + id;
    const { result, unmount } = renderHook(() => ({
      files: useChatFileDraft(scope).files,
      chat: useProjectConversation({ projectId: project.id, sharedId: id, scope, enabled: true, poll: false }),
    }));
    await act(() => stageChatFiles(scope, [new File([binary], "汇报.pptx")], 0));
    const pendingFileIds = result.current.files.map(file => file.id);
    let sent;
    await act(async () => {
      sent = await result.current.chat.send({
        clientRequestId: randomUUID(), text: "@Echo 逐页分析", mentionIds: ["echo"], pendingFileIds,
        echoRequest: await authorize({ version: 1, gatewayRevision: caps.projectEchoRevision, intent: "auto", publicSearch: "off",
          coverage: "full", inputs: [{ source: "upload", index: 0 }] },"逐页分析"),
      });
      removeChatFiles(scope, pendingFileIds);
    });
    unmount();
    const reply = await vi.waitFor(async () => {
      const { messages, pendingReplies, replyFailures } = await request("GET", base + "/conversation");
      expect(replyFailures).not.toContainEqual(expect.objectContaining({ messageId: sent.id }));
      const answer = messages.find(m => m.author.kind === "echo" && m.replyTo === sent.id);
      expect(answer, `Expected a reply to the uploaded PPTX (${pendingReplies} replies pending)`).toBeDefined();
      return answer;
    }, { timeout: 30000 });
    expect(reply.text).toContain("跳过隐藏页 1 页");
    expect(reply.documentReceipts).toMatchObject([{textPages:[1,3],textSent:true,
      images:[{page:2,form:"embeddedImage",checked:true}]}]);
    expect(images).toEqual([image]);
    expect(context.attachments).toMatchObject([
      { page: 1, text: expect.stringContaining("项目工具候选清单") },
      { page: 3, text: expect.stringContaining("18 小时") },
    ]);
    expect(JSON.stringify(context)).not.toContain("PRIVATE_");
    expect(await read()).toMatchObject({ assets: [], automaticMemories: [] });
  }, { projectEchoAnalysis: true, chatModel: "vision-test", chatBaseUrl: "https://test.invalid/v1",
    chatKey: "not-a-secret", documentPlanner:true, directDocumentVision:true });

projectContract("confines search keywords and expert review to their separate authorizations",
  async ({ id, base, request, project, read, authorize }) => {
    const { useProjectConversation } = await import("../src/lib/project-conversation");
    const { projectCollaborationCapabilities } = await import("../src/lib/team-project-client");
    const { stageChatFiles, useChatFileDraft, removeChatFiles } = await import("../src/lib/project-chat-files");
    const scope = "account:" + id;
    const path = base + "/conversation";
    const expert = randomUUID();
    const { projectEchoRevision: gatewayRevision } = await projectCollaborationCapabilities();
    await request("PUT", path + "/experts/" + expert, { name: "评估", mode: "mention" });
    const queries = [], reviews = [];
    vi.stubGlobal("fetch", async (url, init) => {
      const input = JSON.parse(init.body);
      if (String(url) === "https://public.invalid/search") {
        queries.push(input);
        return Response.json({ results: [{ title: "参考", url: "https://public.invalid/result", snippet: "PUBLIC_SNIPPET" }] });
      }
      const [system, user] = input.messages;
      const isReview = system.content.includes("只读专业顾问");
      if (isReview) reviews.push(JSON.parse(user.content));
      const content = isReview ? {text:"REVIEW_DONE", citationIds:[], memory:"do-not-retain"}
        : system.content.includes("当前项目的 Echo") ? {mode:"general", answer:"PUBLIC_ANALYSIS [1]"} : {actions:[]};
      return Response.json({ choices:[{message:{content:JSON.stringify(content)}}] });
    });
    const { result, unmount } = renderHook(() => ({
      files: useChatFileDraft(scope).files,
      chat: useProjectConversation({ projectId:project.id, sharedId:id, scope, enabled:true, poll:false }),
    }));
    await act(async () => result.current.chat.refresh());
    const search = result.current.chat.publicSearch;
    expect(search.host).toEqual("public.invalid");
    expect(result.current.chat.expertAnalysisReview).toBe(true);
    await act(() => stageChatFiles(scope,[new File(["PRIVATE_FILE_BODY"], "项目数据.txt", {type:"text/plain"})],0));
    const pendingFileIds = result.current.files.map(file => file.id);
    const original = {
      clientRequestId:randomUUID(), text:"@Echo PRIVATE_CLIENT 88019", mentionIds:["echo"], pendingFileIds,
      echoRequest:await authorize({version:1,gatewayRevision,intent:"auto",inputs:[{source:"upload",index:0}],coverage:"question",
        publicSearch:"policy",search:{revision:search.revision,keywords:"TypeScript release"}},"PRIVATE_CLIENT 88019"),
    };
    let posted;
    await act(async () => {
      posted = await result.current.chat.send(original);
      removeChatFiles(scope,pendingFileIds);
    });
    const pollAnswer = replyTo => vi.waitFor(async () => {
      const row = (await request("GET",path)).messages.find(m=>m.replyTo===replyTo);
      expect(row?.attachmentAnalysis).toBe(true);
      return row;
    },{timeout:8000});
    const reply = await pollAnswer(posted.id);
    expect(reply.text).toContain("https://public.invalid/result");
    const review = {clientRequestId:randomUUID(), text:"@评估 请核对", mentionIds:[expert],
      replyTo:reply.id, reviewInput:{revision:reply.revision,gatewayRevision}};
    let checked;
    await act(async () => { checked = await result.current.chat.send(review); });
    expect(await pollAnswer(checked.id)).toMatchObject({text:"REVIEW_DONE", author:{id:expert}});
    expect(queries).toEqual([{query:"TypeScript release"}]);
    expect(reviews).toHaveLength(1);
    expect(reviews[0].analysis).toContain("PUBLIC_ANALYSIS");
    expect(JSON.stringify(reviews)).not.toMatch(/PRIVATE_CLIENT|88019|PRIVATE_FILE_BODY|PUBLIC_SNIPPET/);
    expect(await read()).toMatchObject({assets:[],automaticMemories:[]});
    unmount();
  }, {projectEchoAnalysis:true, documentPlanner:true, chatModel:"test", chatBaseUrl:"https://test.invalid/v1", chatKey:"test-key",
    projectSearchUrl:"https://public.invalid/search"});

projectContract("renews a lost execution download only after lease expiry and rechecks withdrawal",
  async ({ id, app, base, request, users, read }) => {
    const { teamProjectRequest, projectCollaborationCapabilities } = await import("../src/lib/team-project-client");
    const { confirmTaskChatFiles, assertTaskChatFiles, taskChatFileRefs } = await import("../src/lib/project-task-inputs");
    const { sharedChatMessage } = await import("../src/lib/project-conversation");
    expect((await projectCollaborationCapabilities()).projectTaskChatFiles).toBe(true);
    const files = ["PRIVATE_OTHER","APPROVED_TASK_FILE","SECOND_TASK_FILE"].map(text =>
      ({name:"输入.txt",mime:"text/plain",base64:Buffer.from(text).toString("base64")}));
    const message = sharedChatMessage(await teamProjectRequest("sendConversationMessage",id,{
      clientRequestId:randomUUID(),text:"准备报告",files,mentionIds:[],
    }));
    const actor = users.owner.id;
    const selected = new Set(message.files.slice(1).map(file => file.id));
    const chatFileInputs = await confirmTaskChatFiles(id,actor,message,selected);
    expect(chatFileInputs).toEqual(message.files.slice(1).map(file => ({
      messageId:message.id, revision:message.revision, fileId:file.id,
    })));
    const body = {clientRequestId:randomUUID(),mode:"single",sources:[{id:message.id,revision:message.revision}],
      tasks:[{id:"report",title:"准备报告",executor:"echo",sourceMessageIds:[message.id],assigneeId:actor,chatFileInputs}]};
    expect((await read()).tasks).toHaveLength(0);
    const assignment = await teamProjectRequest("createAssignments",id,body);
    const again = await teamProjectRequest("createAssignments",id,body);
    expect(again.tasks).toEqual(assignment.tasks);
    const tasks = (await read()).tasks;
    expect(tasks).toHaveLength(1);
    const task = tasks[0];
    assertTaskChatFiles(chatFileInputs,task.chatFileInputs);
    const firstSession = randomUUID();
    const claim = (sessionId, expectedRevision) => teamProjectRequest("claimTask",id,{
      sessionId,expectedRevision,chatFileInputs:taskChatFileRefs(task),
    },task.id);
    await claim(firstSession, task.revision);
    const download = (fileId, sessionId = firstSession, expectedRevision = task.revision + 1) =>
      app.inject({method:"POST", url:base+"/tasks/"+task.id+"/chat-files/"+fileId,
        headers:{authorization:users.owner.authorization},payload:{sessionId,expectedRevision,
          messageId:message.id,revision:message.revision}});
    expect((await download(message.files[0].id)).statusCode).toBe(409);
    const file = await download(message.files[1].id);
    expect(file.rawPayload.toString()).toBe("APPROVED_TASK_FILE");
    expect((await download(message.files[1].id)).statusCode).toBe(409);

    // Simulate losing the second response after the one-use server receipt.
    expect((await download(message.files[2].id)).statusCode).toBe(200);
    expect((await download(message.files[2].id)).statusCode).toBe(409);
    expect((await read()).runs).toEqual([]);
    const first = (await read()).tasks[0];
    const sessionId = randomUUID();
    const clock = vi.spyOn(Date,"now").mockReturnValue(first.activeExecution.expiresAt + 1);
    try {
      const expired = (await read()).tasks[0];
      expect(expired.executionBusy).toBeFalsy();
      await claim(sessionId, expired.revision);
      const next = (await read()).tasks[0];
      expect(next.activeExecution.sessionId).toBe(sessionId);
      expect(next.revision).toBeGreaterThan(first.revision);
      expect((await download(message.files[2].id)).statusCode).toBe(409);
      expect((await download(message.files[1].id,sessionId,first.revision)).statusCode).toBe(409);
      for (const entry of message.files.slice(1)) {
        expect((await download(entry.id,sessionId,next.revision)).statusCode).toBe(200);
      }
    } finally {
      clock.mockRestore();
    }
    await request("DELETE",base+"/conversation/"+message.id+"?expectedRevision="+message.revision);
    await expect(confirmTaskChatFiles(id,actor,message,selected)).rejects.toThrow(/来源/);
    const result = await app.inject({method:"POST",url:base+"/runs",headers:{authorization:users.owner.authorization},
      payload:{taskId:task.id,sessionId,runId:randomUUID(),status:"running"}});
    expect(result.statusCode).toBeGreaterThanOrEqual(400);
    expect(await read()).toMatchObject({runs:[],assets:[]});
  });

projectContract("keeps a chat image separate until explicit promotion, even across replay and withdrawal",
  async ({id,base,request,read,load,app}) => {
    const {projectCollaborationCapabilities,teamProjectRequest} = await import("../src/lib/team-project-client");
    expect(await projectCollaborationCapabilities()).toMatchObject({
      projectChatFileList:true,projectChatFilePromotion:true,projectDocumentStates:true,projectEchoMainOnly:true,
    });
    const calls = vi.fn();
    vi.stubGlobal("fetch",calls);
    const original = await teamProjectRequest("sendConversationMessage",id,{clientRequestId:randomUUID(),text:"仅供讨论",
      files:[{name:"截图.png",mime:"image/png",base64:samplePng()}]});
    const list = () => teamProjectRequest("listChatFiles",id,{q:"截图",type:"image"});
    const {items,total} = await list();
    expect(total).toBe(1);
    expect(items[0]).toMatchObject({id:original.files[0].id,messageId:original.id,canPromote:true});
    expect(items[0]).not.toHaveProperty("base64");
    expect((await read()).assets).toEqual([]);
    const body = {clientRequestId:randomUUID(),messageId:original.id,revision:original.revision};
    const promote = () => teamProjectRequest("promoteChatFile",id,body,items[0].id);
    const saved = await promote();
    expect(await promote()).toMatchObject({docId:saved.docId,reused:true});
    await load("kb/ingest/worker").drain(app.deps);
    expect((await read()).assets).toMatchObject([{id:saved.docId,chatSource:{fileId:items[0].id},
      storageStatus:"saved",indexStatus:"unavailable",visualStatus:"unavailable"}]);
    expect((await list()).items[0]).toMatchObject({canPromote:false,promoted:{docId:saved.docId}});
    await request("DELETE",base+"/conversation/"+original.id+"?expectedRevision="+original.revision);
    expect((await list()).items).toEqual([]);
    const copy = (await read()).assets[0];
    expect(copy.id).toBe(saved.docId);
    expect(copy).not.toHaveProperty("chatSource");
    expect(calls).not.toHaveBeenCalled();
  });

projectContract("reselects exactly one original attachment when assigning a task from a direct Echo reply",
  async ({id,base,users,request,read,authorize}) => {
    const {projectCollaborationCapabilities,teamProjectRequest} = await import("../src/lib/team-project-client");
    const {confirmTaskChatFiles,taskChatFileRefs} = await import("../src/lib/project-task-inputs");
    const {sharedChatMessage} = await import("../src/lib/project-conversation");
    expect(await projectCollaborationCapabilities()).toMatchObject({projectTaskReplyFiles:true,projectTaskChatFiles:true});
    const requests = [];
    vi.stubGlobal("fetch",async (url,init)=>{
      requests.push({url,body:init.body});
      return Response.json({choices:[{message:{content:JSON.stringify({mode:"general",answer:"任务建议"})}}]});
    });
    const {projectEchoRevision:gatewayRevision} = await projectCollaborationCapabilities();
    const files = ["ANALYSIS_ONLY","TASK_ONLY"].map(text=>({name:"材料.txt",mime:"text/plain",base64:Buffer.from(text).toString("base64")}));
    const source = sharedChatMessage(await teamProjectRequest("sendConversationMessage",id,{
      clientRequestId:randomUUID(),text:"@Echo 分析附件",files,mentionIds:["echo"],
      echoRequest:await authorize({version:1,gatewayRevision,intent:"auto",inputs:[{source:"upload",index:0}],
        coverage:"question",publicSearch:"off"},"分析附件"),
    }));
    const reply = await vi.waitFor(async()=>{
      const row = (await request("GET",base+"/conversation")).messages.find(m=>m.replyTo===source.id);
      expect(row?.attachmentAnalysis).toBe(true);
      return row;
    },{timeout:6000});
    expect(JSON.stringify(requests)).toContain("ANALYSIS_ONLY");
    expect(JSON.stringify(requests)).not.toContain("TASK_ONLY");
    expect((await read()).tasks).toEqual([]);
    const actor = users.owner.id;
    const chatFileInputs = await confirmTaskChatFiles(id,actor,source,new Set([source.files[1].id]));
    const payload = {clientRequestId:randomUUID(),mode:"single",sources:[{id:reply.id,revision:reply.revision}],
      tasks:[{id:"report",title:"整理讨论",executor:"echo",sourceMessageIds:[reply.id],assigneeId:actor,chatFileInputs}]};
    const first = await teamProjectRequest("createAssignments",id,payload);
    expect((await teamProjectRequest("createAssignments",id,payload)).tasks).toEqual(first.tasks);
    const {tasks,runs} = await read();
    expect(tasks).toHaveLength(1);
    expect(taskChatFileRefs(tasks[0])).toEqual([{messageId:source.id,revision:source.revision,fileId:source.files[1].id}]);
    expect(runs).toEqual([]);
  }, {projectEchoAnalysis:true,documentPlanner:true,chatModel:"test",chatBaseUrl:"https://test.invalid/v1",chatKey:"test"});
