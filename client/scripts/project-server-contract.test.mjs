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
const projectContract = (name, check) => it.skipIf(!dist)(name, async () => {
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
    app = buildApp({ db, cfg: testConfig({ storageDir: folder }), serveWeb: false });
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
        case "snapshot": return read();
        case "createDecision": return request("POST", base + "/decisions", body);
        case "updateDecision": return request("PATCH", base + "/decisions/" + resourceId, body);
        case "createAssignments": return request("POST", base + "/assignments", body);
        case "grantExecution": return request("POST", base + "/tasks/" + resourceId + "/grant", body);
        case "claimTask": return request("POST", base + "/tasks/" + resourceId + "/claim", body);
        default: throw new Error("Unexpected operation " + action);
      }
    });

    await check({ load, app, id, base, users, request, read, project });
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
    const { stageChatFiles, useChatFiles, chatFilesForSend, removeChatFiles, readChatImage } = await import("../src/lib/project-chat-files");
    const { useProjectConversation } = await import("../src/lib/project-conversation");
    const { projectCollaborationCapabilities } = await import("../src/lib/team-project-client");
    expect((await projectCollaborationCapabilities()).projectChatFiles).toBe(true);

    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=", "base64");
    const inputs = [new File([png], "截图.png", { type: "image/png" }), new File(["评审说明"], "说明.txt")];
    const scope = "account:" + id;
    const { result } = renderHook(() => ({
      drafts: useChatFiles(scope),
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
