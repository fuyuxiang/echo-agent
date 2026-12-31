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
  const { createCanvas } = createRequire(resolve(current,"app.js"))("@napi-rs/canvas");
  const png = createCanvas(20,20).toBuffer("image/png").toString("base64");
  let group, oldMessage, answerId;
  let images = 0;
  const destinations = [];
  vi.stubGlobal("fetch", async (url, init) => {
    const body = JSON.parse(init.body);
    destinations.push(String(url));
    const parts = body.messages.at(-1).content;
    expect(parts.map(item=>item.type)).toEqual(["text","text","image_url"]);
    const {id,page} = JSON.parse(parts[1].text);
    expect(parts[2].image_url.url).toMatch(/^data:image\/png;base64,/);
    images++;
    const content = JSON.stringify({mode:"general",answer:"读到了 TEST_READ",observations:[{id,page,text:"TEST_READ"}]});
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
        projectEchoDocuments:enabled,documentPlanner:true,directDocumentVision:true,projectTaskChatFiles:false,chatModel:"test",chatBaseUrl:"https://fake.invalid/v1",
        chatKey:"synthetic"});
      app = load("./app.js").buildApp({db,cfg,serveWeb:false});
      const login = await app.inject({method:"POST",url:"/api/v1/auth/login",payload:{username:"tester",password,deviceId:"isolated-device"}});
      const headers = {authorization:"Bearer " + login.json().data.accessToken};
      const call = async (method, path, payload, expected = 200) => {
        const res = await app.inject({method,url:"/api/v1/projects"+path,payload,headers});
        expect(res.statusCode,res.body).toBe(expected);
        return res.json().data;
      };
      expect(db.pragma("quick_check",{simple:true})).toBe("ok");
      await run({call,db,backupTo,load,cfg:app.deps.cfg});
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
      expect(db.pragma("user_version",{simple:true})).toBeGreaterThanOrEqual(42);
      expect(db.prepare("SELECT count(*) FROM project_echo_inputs").pluck().get()).toBe(0);
      expect((await call("GET","/capabilities")).projectEchoAnalysis).toBeUndefined();
      await call("POST",group,quote(1),409);
      expect(await readOld(call)).toHaveLength(1);
    });
    await stage(current,upgraded,true,async ({call,db,load,cfg}) => {
      const caps = await call("GET","/capabilities");
      expect(caps).toMatchObject({projectEchoDocuments:true,projectEchoMainOnly:true,documentPlanVersion:1});
      expect(caps.projectTaskChatFiles).not.toBe(true);
      expect(await readOld(call)).toHaveLength(1);
      expect(images).toBe(0);
      const body = quote(caps.projectEchoRevision);
      await call("POST",group,body,409);
      expect(await readOld(call)).toHaveLength(1);
      const chat = load("./models/chat-config.js").resolveChatConfig(db,cfg);
      load("./models/document-capabilities.js").recordProbe(db,cfg,chat,"verified",1);
      const settings = await call("GET",group+"/settings");
      body.echoRequest = {...body.echoRequest,version:2,documentMode:"auto",policyRevision:settings.revision,
        capabilityRevision:settings.documentCapabilities.revision,
        allowedTransfers:[{index:0,recipient:"main",forms:["text","embeddedImage"]}]};
      const chosen = await call("POST",group,body);
      expect((await call("POST",group,body)).id).toBe(chosen.id);
      await vi.waitFor(async () => {
        const answer = (await readOld(call)).find(m=>m.replyTo===chosen.id);
        expect(answer?.text).toContain("TEST_READ");
        expect(answer.documentReceipts).toMatchObject([{messageId:oldMessage.id,fileId:oldMessage.files[0].id,
          images:[{form:"embeddedImage",sent:true,checked:true}]}]);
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
    expect(destinations).toEqual(["https://fake.invalid/v1/chat/completions"]);
  } finally { vi.unstubAllGlobals(); rmSync(root,{recursive:true,force:true}); }
},45000);


const prior = process.env.ECHO_TEST_PRE_MAIN_ONLY_SERVER_DIST;
it.skipIf(!prior || !current)("cancels stored pre-upgrade grants, preserving old messages and files without replay", async()=>{
  const root = mkdtempSync(join(tmpdir(),"echo-grants-"));
  const path = join(root,"old.db");
  const before = createRequire(resolve(prior,"app.js"));
  const after = createRequire(resolve(current,"app.js"));
  let db = before("./db/index.js").openDb({path});
  try {
    expect(db.pragma("user_version",{simple:true})).toBe(36);
    db.exec(`
      INSERT INTO users(id,username,display_name,password_hash,role,status,clearance,created_at)
        VALUES('u','user','user','test','member','active',0,1);
      INSERT INTO scopes VALUES ('s','org',NULL,'test');
      INSERT INTO projects(id,scope_id,name,owner_id,created_at,updated_at) VALUES ('p','s','test','u',1,1);
      INSERT INTO project_members VALUES ('p','u','admin',1);
    `);
    const ids = ["queued","failed","running","completed"];
    for (const id of ids) {
      db.prepare(`INSERT INTO project_chat_messages(id,project_id,author_id,author_name,author_kind,text,root_id,created_at)
        VALUES (?,'p','u','user','human','@Echo',?,1)`).run(id,id);
      db.prepare("INSERT INTO project_chat_files VALUES (?,?,0,'old.txt','text/plain',x'4142')").run(id,id);
      db.prepare("INSERT INTO project_echo_inputs VALUES (?,1,?,1)").run(id,JSON.stringify({
        version:2,inputs:[{messageId:id,fileId:id,revision:1}],allowedTransfers:[{index:0,recipient:"vision",forms:["pageImage"]}]}));
      db.prepare(`INSERT INTO project_chat_jobs(id,project_id,source_message_id,triggering_user_id,root_id,target_id,
        trigger_kind,status,created_at,updated_at) VALUES (?,'p',?,'u',?,'echo','mention',?,1,1)`).run(id,id,id,id);
    }
    db.close();
    db = after("./db/index.js").openDb({path});
    expect(db.prepare("SELECT status FROM project_chat_jobs ORDER BY rowid").pluck().all())
      .toEqual(["cancelled","cancelled","cancelled","completed"]);
    expect(db.prepare("SELECT count(*) FROM project_chat_messages").pluck().get()).toBe(ids.length);
    expect(db.prepare("SELECT count(*) FROM project_chat_files WHERE data=x'4142'").pluck().get()).toBe(ids.length);
    expect(db.prepare("SELECT count(*) FROM model_calls").pluck().get()).toBe(0);
    expect(db.pragma("foreign_key_check")).toEqual([]);
  } finally { if (db.open) db.close(); rmSync(root,{recursive:true,force:true}); }
});
