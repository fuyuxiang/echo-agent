// @vitest-environment jsdom
// Exercise the last V1, mixed-recipient V2 and main-only builds. The v33
// migration fixture belongs to project-echo-upgrade. No live providers.
import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { desktopRevisions } from "./test-project-compat.mjs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const previous = process.env.ECHO_TEST_PRE_DOCUMENT_SERVER_DIST;
const mixed = process.env.ECHO_TEST_PRE_MAIN_ONLY_SERVER_DIST;
const current = process.env.ECHO_TEST_SERVER_DIST;
const require = createRequire(import.meta.url);
const isMemoryRequest = request => request.messages?.some(message =>
  message.role === "system" && typeof message.content === "string" && message.content.includes("团队项目的记忆整理员"));
if (!previous || !mixed || !current || !process.env.ECHO_TEST_LEGACY_SERVER_DIST) {
  console.warn("Project compatibility unverified in this run. Use pnpm test:project-compat with the server checkout.");
}

function desktop(root, revision) {
  const dir = join(root, "src/lib");
  mkdirSync(dir, {recursive:true});
  const modules = ["team-project-client", "project-chat-files", "project-conversation"];
  const copy = path => writeFileSync(join(root, path),
    revision === "current" ? readFileSync(path) : execFileSync("git", ["--no-replace-objects", "show", desktopRevisions[revision] + ":" + path]));
  if (revision !== "4197ec4e8") {
    modules.push("project-document-request");
    const vendor = "scripts/vendor/echo-document-core/";
    mkdirSync(join(root, vendor), {recursive:true});
    for (const name of ["plan","locations","scope"]) copy(vendor + name + ".ts");
  }
  for (const name of modules) copy("src/lib/" + name + ".ts");
  const bridge = join(dir, "bridge.ts");
  writeFileSync(bridge, `
    export let invoke;
    export function connect(handler) { invoke = handler; }
    export const useOrgSessionStore = {
      getState: () => ({boundaryRevision:1,session:{loggedIn:true,accountGeneration:1}}),
      subscribe: () => {}
    };
    export const listen = () => {}, flushProjectPersistence = () => {};
  `);
  writeFileSync(join(dir, "agent-client.ts"), "export const filesystemAttachmentStats = () => {};");
  writeFileSync(join(dir, "project-sharing.ts"), "export const updateSharedProjectReadState = () => {};");
  const outfile = join(dir,"desktop.cjs");
  const entry = join(dir,"index.ts");
  writeFileSync(entry, [...modules,"bridge"].map(name => 'export * from "./' + name + '";').join("\n"));
  const react = require.resolve("react"), zustand = require.resolve("zustand");
  // The extensionless CLI is a JS shim on Windows. The JS API resolves the
  // platform binary and keeps absolute paths (including spaces) intact.
  const options = {
    entryPoints:[entry], bundle:true, platform:"node", format:"cjs", logLevel:"error", outfile,
    alias:{react,zustand,...Object.fromEntries(
      ["@tauri-apps/api/core", "@tauri-apps/api/event", "@/stores/org-session-store", "@/stores/projects-store"]
        .map(name => [name,bridge]))},
    external:[react,zustand],
  };
  // Run in Node's own realm. jsdom has a different Uint8Array constructor
  // from Node's TextEncoder, which fails esbuild's startup self-check.
  execFileSync(process.execPath, ["-e", "require('esbuild').buildSync(JSON.parse(process.argv[1]))", JSON.stringify(options)], {
    cwd: resolve(import.meta.dirname, ".."), windowsHide: true,
  });
  return require(outfile);
}

for (const revision of [...Object.keys(desktopRevisions), "current"]) for (const [version,dist] of [
  ["95d3620",previous], ["e85799c",mixed], ["current",current]
]) {
  const modern = revision === "current", upgraded = version === "current";
  const title = revision + " desktop × " + version + " server";
  it.skipIf(!dist)(title + " shares normally and sends only within the negotiated grant", async () => {
    const load = createRequire(resolve(dist, "app.js"));
    const root = mkdtempSync(join(tmpdir(),"echo-document-compat-"));
    const db = load("./db/index.js").openDb({path:":memory:"});
    let app, hook;
    const requests = [];
    const analysisRequests = () => requests.filter(request => !isMemoryRequest(request));
    vi.stubGlobal("fetch", async (_url, init) => {
      const request = JSON.parse(init.body);
      requests.push(request);
      const content = JSON.stringify(isMemoryRequest(request)
        ? {actions:[]}
        : {mode:"general",answer:"核对结果 VISIBLE_ORDER"});
      return Response.json({choices:[{message:{content}}]});
    });
    try {
      const client = desktop(root,revision);
      const password = randomUUID();
      load("./server.js").ensureOrgScope(db);
      await load("./dao/users.js").createUser(db,{username:"tester",password,role:"member"});
      const cfg = load("./config.js").testConfig({storageDir:root, projectEchoAnalysis:true, projectEchoDocuments:true,
        documentPlanner:true, chatModel:"isolated", chatKey:"test", chatBaseUrl:"https://fake.invalid/v1"});
      app = load("./app.js").buildApp({db,cfg,serveWeb:false});
      const login = await app.inject({method:"POST",url:"/api/v1/auth/login",payload:{username:"tester",password,deviceId:randomUUID()}});
      const headers = {authorization:"Bearer " + login.json().data.accessToken};
      const call = async (method, suffix, payload) => {
        const response = await app.inject({method, url:"/api/v1/projects" + suffix, headers, payload});
        if (response.statusCode === 409) throw new Error(response.json().msg);
        expect(response.statusCode,response.body).toBe(200);
        return response.json().data;
      };
      const {id} = await call("POST","",{name:"附件评审",goal:"只分析选中的材料"});
      const path = "/" + id + "/conversation";
      const sent = [];
      client.connect(async (command, args) => {
        expect(command).toBe("org_project_request");
        expect(args.expectedGeneration).toBe(1);
        if (args.action === "capabilities") return call("GET","/capabilities");
        expect(args.projectId).toBe(id);
        if (args.action === "conversationSettings") return call("GET",path + "/settings");
        if (args.action === "conversation") return call("GET",path);
        expect(args.action).toBe("sendConversationMessage");
        sent.push(args.body);
        return call("POST",path,args.body);
      });
      const caps = await client.projectCollaborationCapabilities();
      const settings = await client.teamProjectRequest("conversationSettings",id);
      expect(caps.projectChatFiles).toBe(true);
      expect(caps.documentPlanVersion).toBe(revision !== "4197ec4e8" && version !== "95d3620" ? 1 : undefined);
      expect(Boolean(settings.documentCapabilities)).toBe(version !== "95d3620");
      expect(caps.projectEchoMainOnly).toBe(modern && upgraded ? true : undefined);
      expect(Boolean(settings.projectEchoMainOnly)).toBe(upgraded);
      const scope = "account:" + id;
      const contents = ["UNSELECTED_MATERIAL", "VISIBLE_ORDER"];
      const files = contents.map((text,i) => ({
        id:randomUUID(),name:"file" + i + ".txt",size:text.length,mime:"text/plain",base64:Buffer.from(text).toString("base64")
      }));
      client.updateChatFileDraft(scope,{files});
      hook = renderHook(() => client.useProjectConversation({projectId:"local",sharedId:id,scope,enabled:true,poll:false}));
      const pendingFileIds = files.map(f => f.id);
      const send = async body => {
        let result;
        await act(async () => { result = await hook.result.current.send({clientRequestId:randomUUID(),pendingFileIds,...body}); });
        return result;
      };
      const share = await send({text:"普通分享",mentionIds:[]});
      expect(share.files).toHaveLength(2);
      expect(sent[0]).not.toHaveProperty("echoRequest");
      const assertNoAttachmentData = calls => {
        const serialized = JSON.stringify(calls);
        for (const text of [...contents, ...files.map(file => file.base64)]) {
          expect(serialized).not.toContain(text);
        }
      };
      const legacy = {version:1,gatewayRevision:caps.projectEchoRevision,intent:"auto",coverage:"question",publicSearch:"off",
        inputs:[{source:"upload",index:1}]};
      const assertUnsent = () => {
        // The independent memory classifier can read public text, but neither
        // attachment may be sent to it or to an unapproved analysis request.
        expect(analysisRequests()).toHaveLength(0);
        assertNoAttachmentData(requests);
        expect(db.prepare("SELECT count(*) FROM project_echo_inputs").pluck().get()).toBe(0);
        expect(db.prepare("SELECT count(*) FROM project_chat_files").pluck().get()).toBe(2);
      };
      assertUnsent();
      if (modern && !upgraded) {
        // Even a V2 service with no main-only assurance must not get an attachment request.
        expect(() => client.documentRequest(legacy,settings,"text")).toThrow(/升级组织服务/);
        await expect(client.teamProjectUpload(id,"/not-read.txt")).rejects.toThrow(/升级组织服务/);
        expect(sent).toHaveLength(1);
        return assertUnsent();
      }
      const echoRequest = caps.documentPlanVersion ? client.documentRequest(legacy,settings,"text") : legacy;
      if (upgraded && !modern) {
        const stale = revision === "4197ec4e8" ? legacy : client.documentRequest(legacy,
          {...settings,inputServices:{...settings.inputServices,vision:"old.invalid"}},"auto","读图",true);
        await expect(send({text:"@Echo 旧授权",mentionIds:["echo"],echoRequest:stale})).rejects.toThrow(/升级客户端/);
        assertUnsent();
        if (revision === "4197ec4e8") return;
      }
      const prompt = await send({text:"@Echo 请概括文件",mentionIds:["echo"],echoRequest});
      expect(sent.at(-1).echoRequest.version).toBe(caps.documentPlanVersion ? 2 : 1);
      expect(sent.at(-1)).not.toHaveProperty("pendingFileIds");
      if (caps.documentPlanVersion) {
        expect(sent.at(-1).echoRequest).toMatchObject({documentMode:"text",allowedTransfers:[{index:0,recipient:"main",forms:["text"]}]});
      }
      await vi.waitFor(async () => {
        const history = await client.teamProjectRequest("conversation",id);
        expect(history.messages.find(m=>m.author.kind === "echo" && m.replyTo === prompt.id)).toMatchObject({
          text:expect.stringContaining("VISIBLE_ORDER"),
        });
      }, {timeout:15000});
      expect(JSON.stringify(analysisRequests())).toContain("VISIBLE_ORDER");
      assertNoAttachmentData(requests.filter(isMemoryRequest));
      expect(JSON.stringify(requests)).not.toContain("UNSELECTED_MATERIAL");
      expect(JSON.stringify(requests)).not.toContain(files[0].base64);
      expect(db.prepare("SELECT COUNT(*) AS n FROM project_echo_inputs").get().n).toBe(1);
      expect(sent).toHaveLength(upgraded && !modern ? 3 : 2);
    } finally {
      hook?.unmount();
      await app?.close();
      db.close();
      rmSync(root,{recursive:true,force:true});
      vi.unstubAllGlobals();
    }
  },60000);
}
