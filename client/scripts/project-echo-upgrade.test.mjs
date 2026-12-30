// Run against two compiled checkouts. No existing SQLite file or remote gateway is used.
import { expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const legacy = process.env.ECHO_TEST_LEGACY_SERVER_DIST;
const current = process.env.ECHO_TEST_SERVER_DIST;

it.skipIf(!legacy || !current)("upgrades a v33 group, restores its backup and rolls back analysis without backfilling permission", async () => {
  const root = mkdtempSync(join(tmpdir(), "echo-upgrade-"));
  const original = join(root, "before.db");
  const upgraded = join(root, "copy.db");
  const backup = join(root, "restored.db");
  const password = randomUUID();
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
  let group, oldMessage, answerId;
  let images = 0;
  vi.stubGlobal("fetch", async (_url, init) => {
    const body = JSON.parse(init.body);
    const visible = Array.isArray(body.messages[0].content);
    if (visible) {
      expect(body.messages[0].content[1].image_url.url).toBe("data:image/png;base64,"+png);
      images++;
    }
    const content = visible ? "TEST_READ" : JSON.stringify({mode:"general", answer:"读到了 TEST_READ"});
    return Response.json({choices:[{message:{content}}]});
  });
  async function stage(dist, file, enabled, run) {
    const load = createRequire(resolve(dist,"app.js"));
    const { openDb, backupTo } = load("./db/index.js");
    const db = openDb({path:file});
    let app;
    try {
      if (file === original) {
        expect(db.pragma("user_version",{simple:true})).toBe(33);
        load("./server.js").ensureOrgScope(db);
        await load("./dao/users.js").createUser(db,{username:"tester",password,role:"member"});
      }
      const cfg = load("./config.js").testConfig({storageDir:root,projectEchoAnalysis:enabled,
        projectEchoDocuments:false,projectTaskChatFiles:false,chatModel:"test",chatBaseUrl:"https://fake.invalid/v1",
        chatKey:"synthetic",vlmUseChat:true});
      app = load("./app.js").buildApp({db,cfg,serveWeb:false});
      const login = await app.inject({method:"POST",url:"/api/v1/auth/login",payload:{username:"tester",password,deviceId:"isolated-device"}});
      const headers = {authorization:"Bearer " + login.json().data.accessToken};
      const call = async (method, path, payload, expected = 200) => {
        const res = await app.inject({method,url:"/api/v1/projects"+path,payload,headers});
        expect(res.statusCode,res.body).toBe(expected);
        return res.json().data;
      };
      expect(db.pragma("quick_check",{simple:true})).toBe("ok");
      await run({call,db,backupTo});
    } finally { await app?.close(); db.close(); }
  }
  const readOld = async call => {
    const history = (await call("GET",group)).messages;
    expect(history.find(m=>m.id===oldMessage.id)?.files).toEqual(oldMessage.files);
    return history;
  };
  try {
    await stage(legacy,original,false,async ({call,db,backupTo}) => {
      const project = await call("POST","",{name:"旧项目"});
      group = "/"+project.id+"/conversation";
      oldMessage = await call("POST",group,{clientRequestId:randomUUID(),text:"只分享",
        files:[{name:"样本.png",mime:"image/png",base64:png}]});
      await backupTo(db,upgraded);
      await backupTo(db,backup);
    });
    const quote = revision => ({clientRequestId:randomUUID(),text:"@Echo 核对",mentionIds:["echo"],replyTo:oldMessage.id,
      echoRequest:{version:1,gatewayRevision:revision,intent:"auto",coverage:"question",publicSearch:"off",
        inputs:[{source:"reply",messageId:oldMessage.id,revision:oldMessage.revision,fileId:oldMessage.files[0].id}]}});
    await stage(current,upgraded,false,async ({call,db}) => {
      expect(db.pragma("user_version",{simple:true})).toBeGreaterThanOrEqual(36);
      expect(db.prepare("SELECT count(*) FROM project_echo_inputs").pluck().get()).toBe(0);
      expect((await call("GET","/capabilities")).projectEchoAnalysis).toBeUndefined();
      await call("POST",group,quote(1),409);
      expect(await readOld(call)).toHaveLength(1);
    });
    await stage(current,upgraded,true,async ({call}) => {
      const caps = await call("GET","/capabilities");
      expect(caps.projectEchoDocuments).toBe(false);
      expect(caps.projectTaskChatFiles).not.toBe(true);
      expect(await readOld(call)).toHaveLength(1);
      expect(images).toBe(0);
      const body = quote(caps.projectEchoRevision);
      const chosen = await call("POST",group,body);
      expect((await call("POST",group,body)).id).toBe(chosen.id);
      await vi.waitFor(async () => {
        const answer = (await readOld(call)).find(m=>m.replyTo===chosen.id);
        expect(answer?.text).toContain("TEST_READ");
        answerId=answer.id;
      },{timeout:7000});
      expect(images).toBe(1);
    });
    await stage(current,upgraded,false,async ({call,db}) => {
      await call("POST",group,quote(1),409);
      expect((await readOld(call)).find(m=>m.id===answerId)?.attachmentAnalysis).toBe(true);
      expect(db.prepare("SELECT count(*) FROM project_echo_pages").pluck().get()).toBe(0);
      expect(db.pragma("foreign_key_check")).toEqual([]);
    });
    await stage(legacy,backup,false,async ({call,db}) => {
      expect(db.pragma("user_version",{simple:true})).toBe(33);
      expect(await readOld(call)).toHaveLength(1);
    });
    expect(images).toBe(1);
  } finally { vi.unstubAllGlobals(); rmSync(root,{recursive:true,force:true}); }
},45000);
