// @vitest-environment jsdom
// The previous document protocol is S 95d3620. Do not point this at the v33
// migration fixture. Only the Tauri bridge and model transport are replaced.
import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const previous = process.env.ECHO_TEST_PRE_DOCUMENT_SERVER_DIST;
const current = process.env.ECHO_TEST_SERVER_DIST;
const require = createRequire(import.meta.url);

function desktop(dir, modern) {
  const modules = ["team-project-client", "project-chat-files", "project-conversation"];
  for (const name of modules) {
    const path = "src/lib/" + name + ".ts";
    writeFileSync(join(dir, name + ".ts"), modern ? readFileSync(path) : execFileSync("git", ["show", "4197ec4e8:" + path]));
  }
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
  execFileSync(require.resolve("esbuild/bin/esbuild"), [
    entry, "--bundle", "--platform=node", "--format=cjs", "--log-level=error", "--outfile=" + outfile,
    "--alias:react=" + react, "--external:" + react, "--alias:zustand=" + zustand, "--external:" + zustand,
    ...["@tauri-apps/api/core", "@tauri-apps/api/event", "@/stores/org-session-store", "@/stores/projects-store"]
      .map(name => "--alias:" + name + "=" + bridge)
  ]);
  return require(outfile);
}

for (const modern of [false,true]) for (const upgraded of [false,true]) {
  const title = (modern ? "current" : "4197ec4e8") + " desktop × " + (upgraded ? "current" : "95d3620") + " server";
  it.skipIf(!previous || !current)(title + " shares without analysis and negotiates the supported document request", async () => {
    const load = createRequire(resolve(upgraded ? current : previous, "app.js"));
    const root = mkdtempSync(join(tmpdir(),"echo-document-compat-"));
    const db = load("./db/index.js").openDb({path:":memory:"});
    let app, hook;
    const requests = [];
    vi.stubGlobal("fetch", async (_url, init) => {
      requests.push(JSON.parse(init.body));
      const content = JSON.stringify({mode:"general",answer:"核对结果 VISIBLE_ORDER"});
      return Response.json({choices:[{message:{content}}]});
    });
    try {
      const client = desktop(root,modern);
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
      expect(caps.documentPlanVersion).toBe(modern && upgraded ? 1 : undefined);
      expect(Boolean(settings.documentCapabilities)).toBe(upgraded);
      const scope = "account:" + id;
      const files = ["UNSELECTED_MATERIAL","VISIBLE_ORDER"].map((text,i) => ({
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
      expect(requests).toHaveLength(0);
      expect(db.prepare("SELECT COUNT(*) AS n FROM project_echo_inputs").get().n).toBe(0);

      const legacy = {version:1,gatewayRevision:caps.projectEchoRevision,intent:"auto",coverage:"question",publicSearch:"off",
        inputs:[{source:"upload",index:1}]};
      let echoRequest = legacy;
      if (modern) {
        const { documentRequest } = await import("../src/lib/project-document-request");
        if (caps.documentPlanVersion === 1) echoRequest = documentRequest(legacy,settings,"text");
        else {
          // The old service cannot express the restriction. Confirm no post
          // occurred before making a separate, unrestricted V1 request.
          expect(() => documentRequest(legacy,settings,"text")).toThrow();
          expect(sent).toHaveLength(1);
        }
      }
      const prompt = await send({text:"@Echo 请概括文件",mentionIds:["echo"],echoRequest});
      expect(sent[1].echoRequest.version).toBe(modern && upgraded ? 2 : 1);
      expect(sent[1]).not.toHaveProperty("pendingFileIds");
      if (modern && upgraded) {
        expect(sent[1].echoRequest).toMatchObject({documentMode:"text",allowedTransfers:[{index:0,recipient:"main",forms:["text"]}]});
      }
      await vi.waitFor(async () => {
        const history = await client.teamProjectRequest("conversation",id);
        expect(history.messages.find(m=>m.author.kind === "echo" && m.replyTo === prompt.id)?.text).toContain("VISIBLE_ORDER");
      }, {timeout:7000});
      expect(JSON.stringify(requests)).toContain("VISIBLE_ORDER");
      expect(JSON.stringify(requests)).not.toContain("UNSELECTED_MATERIAL");
      expect(JSON.stringify(requests)).not.toContain(files[0].base64);
      expect(db.prepare("SELECT COUNT(*) AS n FROM project_echo_inputs").get().n).toBe(1);
      expect(sent).toHaveLength(2);
    } finally {
      hook?.unmount();
      await app?.close();
      db.close();
      rmSync(root,{recursive:true,force:true});
      vi.unstubAllGlobals();
    }
  },30000);
}
