import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {chmodSync,existsSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,readdirSync,unlinkSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {cleanNativeReviewEnvironment} from './lib/native-review-isolation.mjs';
import {PRIVATE_REVIEW_MODEL_ID,seedReviewModel,captureReviewModelLogs,redactReviewModelSecrets} from './lib/native-review-model.mjs';
import {nativeReviewOutput} from './lib/native-review-output.mjs';
import { activateNativeReviewWindow, assertNativeReviewSessionUnlocked, captureOwnedWindow } from './lib/native-review-window.mjs';
import {nativeMemoryAutoFolder} from './lib/native-memoryauto-actions.mjs';
import {readonlyCompatibilitySourceRevocations} from './lib/native-core-review-isolation.mjs';
const sha=b=>createHash('sha256').update(b).digest('hex');
export const MEMORYAUTO_CHECKS={
 'first-launch':['memoryauto-isolation','memoryauto-persistent-native-workspace','memoryauto-natural-extraction','memoryauto-second-source','memoryauto-update-and-idle-dedupe','memoryauto-live-disable-resume','memoryauto-durable-inflight-checkpoint'],
 restart:['memoryauto-isolation','memoryauto-restart-recovery','memoryauto-background-dream','memoryauto-real-recall-after-recovery'],
};
export const persistentParent=fileURLToPath(new URL('../src-tauri/target/native-memory-review/',import.meta.url));
export function persistentMemoryWorkspace(nonce){assert(/^[a-f0-9]{32}$/.test(nonce));return join(persistentParent,nonce,'workspace');}
export function memoryAutoEnvironment(base,phase){assert(Object.hasOwn(MEMORYAUTO_CHECKS,phase));return{...cleanNativeReviewEnvironment(base),RUST_LOG:'warn,echo_agent_memory=info',ECHO_DESKTOP_REVIEW:'1',ECHO_DESKTOP_REVIEW_MEMORYAUTO:'1',ECHO_DESKTOP_REVIEW_PHASE:phase};}
export function verifyMemoryAutoReport(r,s,pid,started){assert.equal(r.kind,'native-memoryauto');assert.equal(r.version,1);assert.equal(r.fakeIPC,false);assert.equal(r.passed,true,JSON.stringify(r.errors));assert.deepEqual(r.errors,[]);for(const k of ['home','nonce','phase'])assert.equal(r[k],s[k]);assert.equal(r.nativeContext.pid,pid);assert.equal(r.nativeContext.home,s.home);assert.equal(r.nativeContext.evaluations,1);assert(Date.parse(r.finishedAt)>=started);assert.deepEqual(r.checks.map(c=>c.id),MEMORYAUTO_CHECKS[s.phase]);assert(r.checks.every(c=>c.result==='passed'));const e=r.expected;for(const k of ['home','cwd','nonce','modelId'])assert.equal(e[k],s[k]);assert.equal(e.cwd,persistentMemoryWorkspace(s.nonce));assert(e.sourceSessionId!==e.secondSessionId&&e.sourceSessionId.slice(0,8)===e.secondSessionId.slice(0,8),'Independent real sources must exercise the shared UUIDv7 prefix');if(s.phase==='restart')assert.deepEqual(e,s.expected);for(const c of r.checks){const turn=c.evidence?.answer;if(turn){assert.equal(turn.completion.stopReason,'end_turn');assert(turn.completion.sessionId&&turn.completion.promptId);assert.deepEqual(turn.tools,[]);if(c.id==='memoryauto-real-recall-after-recovery')assert(![e.sourceSessionId,e.secondSessionId].includes(turn.completion.sessionId),'Recall must come from a fresh task');}}return e;}
function bytes(path,root){assert(path.startsWith(`${root}/`));const st=lstatSync(path);assert(st.isFile()&&!st.isSymbolicLink()&&realpathSync(path)===path&&st.size<8*1024*1024);return readFileSync(path);}
function files(root){if(!existsSync(root))return[];const out=[];for(const entry of readdirSync(root,{withFileTypes:true})){const p=join(root,entry.name);assert(!entry.isSymbolicLink());if(entry.isDirectory())out.push(...files(p));else if(entry.isFile())out.push(p);}return out;}
function physical(home,e,phase){const all=files(join(home,'memory')),ledgers=all.filter(p=>p.endsWith('/records.json')).map(path=>({path,data:JSON.parse(bytes(path,home))}));const records=ledgers.flatMap(l=>l.data.records??[]),active=records.filter(r=>r.status==='active');for(const marker of [e.reportB,e.archiveB,e.review]){const row=active.filter(r=>r.content.includes(marker));assert.equal(row.length,1);assert.equal(row[0].origin,'automatic');assert(!row[0].pinned&&row[0].sources.length>0&&row[0].evidence.includes(marker));}assert(!active.some(r=>r.content.includes(e.reportA)&&!r.content.includes(e.reportB)||r.content.includes(e.archiveA)&&!r.content.includes(e.archiveB)));const pending=all.filter(p=>p.includes('/pending/')&&p.endsWith('.json')&&!p.includes('/quarantine/')).map(path=>({path,sha256:sha(bytes(path,home)),data:JSON.parse(bytes(path,home))}));const relevant=pending.filter(p=>JSON.stringify(p.data).includes(e.queued));const logs=all.filter(p=>p.includes('/sessions/')&&p.endsWith('.md')).map(path=>({path,sha256:sha(bytes(path,home)),text:bytes(path,home).toString()}));assert(logs.length>=2,'Normal shutdown did not persist independent source session summaries');for(const id of [e.sourceSessionId,e.secondSessionId])assert(logs.some(l=>l.path.endsWith(`--sid-${id}.md`)),'A real source has no independent full-ID memory log');if(phase==='first-launch'){assert(relevant.length>0,'In-flight extraction was not durably checkpointed');assert(!active.some(r=>r.content.includes(e.queued)),'Queued fact completed before the intended exit');}else{assert.equal(relevant.length,0,'Recovered checkpoint remained pending');assert(active.some(r=>r.content.includes(e.queued)&&r.sources.includes(e.sourceSessionId)));}const docs=all.filter(p=>p.endsWith('/MEMORY.md')&&p!==join(home,'memory/MEMORY.md')).map(path=>({path,sha256:sha(bytes(path,home)),text:bytes(path,home).toString()}));if(phase==='restart'){assert(docs.some(d=>d.text.includes(e.review)),'No actual consolidated workspace document');assert(all.some(p=>p.endsWith('/.dream-lock')),'No successful dream consolidation timestamp');}return{records,ledgers:ledgers.map(l=>({path:l.path,sha256:sha(bytes(l.path,home))})),pending,sessionLogs:logs,consolidatedDocuments:docs};}
export async function runNativeMemoryAutoReview(executable){
 assert.equal(process.platform,'darwin');assertNativeReviewSessionUnlocked();executable=realpathSync(resolve(executable));const binary=readFileSync(executable),fixture=readFileSync(new URL('./fixtures/native-memoryauto-review.js',import.meta.url));assert(binary.includes(fixture),'Rebuild with the current fixed automatic-memory fixture');
 const output=nativeReviewOutput('native-memoryauto','NATIVE_MEMORYAUTO_REVIEW_OUTPUT'),home=realpathSync(mkdtempSync('/private/tmp/echo-native-review-memoryauto-'));chmodSync(home,0o700);const nonce=randomBytes(16).toString('hex'),cwd=persistentMemoryWorkspace(nonce),bootstrap=join(home,'workspaces/default');
 for(const p of [cwd,bootstrap])mkdirSync(p,{recursive:true,mode:0o700});
 writeFileSync(join(home,'config.toml'),`[marketplace]\nofficial_marketplace_auto_installed = true\ndisabled_sources = [${readonlyCompatibilitySourceRevocations().map(JSON.stringify).join(', ')}]\n[claude_compat]\nimported = true\n[memory]\nenabled = true\n[memory.initial_injection]\nenabled = true\n[memory.session]\nsave_on_end = true\n[memory.watcher]\nenabled = true\n[memory.dream]\nenabled = true\nmin_hours = 0\nmin_sessions = 100\ncheck_interval_secs = 5\n[compaction.memory_flush]\nenabled = true\nidle_timeout_secs = 5\n`,{mode:0o600});seedReviewModel(home);
 const result={version:1,kind:'real-native-memoryauto-driver',home,cwd,output,passed:false,nativeVerified:false,binarySha256:sha(binary),fixtureSha256:sha(fixture),modelId:PRIVATE_REVIEW_MODEL_ID,phases:[],errors:[],backgroundTimersAcceleratedViaSupportedConfiguration:true,externalAccountsUsed:false};let active,logs,expected,interrupted=false;
 const interrupt=()=>{interrupted=true;active?.kill('SIGTERM');};process.once('SIGINT',interrupt);process.once('SIGTERM',interrupt);
 try{for(const phase of ['first-launch','restart']){assert(!interrupted);if(phase==='restart'){const configPath=join(home,'config.toml'),config=readFileSync(configPath,'utf8');assert(config.includes('min_sessions = 100'));writeFileSync(configPath,config.replace('min_sessions = 100','min_sessions = 1'),{mode:0o600});result.dreamGateChangedAfterNormalExit={minSessionsBefore:100,minSessionsAfter:1};}const scope={schema:1,home,cwd,nonce,phase,modelId:PRIVATE_REVIEW_MODEL_ID,expected:expected??null};writeFileSync(join(home,'native-memoryauto-manifest.private.json'),JSON.stringify(scope),{mode:0o600});const path=join(home,'native-review.json');if(existsSync(path))unlinkSync(path);const started=Date.now();active=spawn(executable,['--data-home',home],{cwd,env:memoryAutoEnvironment(process.env,phase),stdio:['ignore','pipe','pipe']});const child=active;let ended=false,code,signal,error;child.once('error',e=>{error=e;ended=true;});const closed=new Promise(r=>child.once('close',(c,s)=>{ended=true;code=c;signal=s;r();}));logs=captureReviewModelLogs(child,join(output,`${phase}-app.log`));writeFileSync(join(output,`${phase}-launch.json`),JSON.stringify({pid:child.pid,...scope}),{mode:0o600});let picked=false,nextActivate=0;const screenshots=[];
 const ready = join(bootstrap, `memoryauto-picker-ready-${phase}.json`);
 while (!ended && Date.now() - started < 960000) {
   if (Date.now() > nextActivate) {
     activateNativeReviewWindow(child.pid);
     nextActivate = Date.now() + 15000;
   }
   if (!picked && existsSync(ready)) {
     assert.deepEqual(JSON.parse(bytes(ready, home)), { nonce, cwd, phase });
     picked = nativeMemoryAutoFolder({ pid: child.pid, home, cwd, nonce, action: 'workspace' });
   }
   const progress = join(bootstrap, 'memoryauto-progress.json');
   if (existsSync(progress) && !screenshots.length) {
     const { checks } = JSON.parse(bytes(progress, home));
     const screenshotCheck = phase === 'restart' ? 'memoryauto-background-dream' : 'memoryauto-natural-extraction';
     if (checks.some(check => check.id === screenshotCheck && check.result === 'passed')) {
       const shot = captureOwnedWindow(child.pid, join(output, `${phase}-native-memory.png`));
       if (shot) screenshots.push(shot);
     }
   }
   await Promise.race([closed, delay(100)]);
 }
 assert(ended,'Automatic memory desktop journey exceeded deadline');await closed;await logs.finished;if(error)throw error;assert(!logs.overflow&&!logs.incomplete);const report=JSON.parse(readFileSync(path));writeFileSync(join(output,`${phase}.json`),redactReviewModelSecrets(JSON.stringify(report,null,2)),{mode:0o600});result.phases.push({phase,pid:child.pid,exitCode:code,signal,seconds:(Date.now()-started)/1000,screenshots});assert.equal(code,0);assert.equal(signal,null);expected=verifyMemoryAutoReport(report,scope,child.pid,started);
 assert(picked, `Native workspace picker did not complete during ${phase}`);
 assert(JSON.parse(bytes(join(home, 'echoagent-picked-workspaces.json'), home)).includes(cwd));
 result.phases.at(-1).physicalProof=physical(home,expected,phase);active=undefined;}
 result.osPickerVerified = true;
 result.expected=expected;result.passed=result.nativeVerified=true;
 }catch(error){result.errors.push(String(error.stack??error).slice(0,6000));}finally{if(active&&active.exitCode===null&&active.signalCode===null){active.kill('SIGTERM');await delay(1000);if(active.exitCode===null&&active.signalCode===null)active.kill('SIGKILL');}await logs?.finished;process.removeListener('SIGINT',interrupt);process.removeListener('SIGTERM',interrupt);result.finishedAt=new Date().toISOString();writeFileSync(join(output,'result.json'),redactReviewModelSecrets(JSON.stringify(result,null,2)),{mode:0o600});}
 console.log(JSON.stringify({passed:result.passed,nativeVerified:result.nativeVerified,home,cwd,output,errors:result.errors}));return result;
}
if (import.meta.main){assert.equal(process.argv.length,3);if(!(await runNativeMemoryAutoReview(process.argv[2])).passed)process.exitCode=1;}
