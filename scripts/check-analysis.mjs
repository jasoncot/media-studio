import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { crc32 } from 'node:zlib';
import sharp from 'sharp';

// Disposable synthetic collections only. The unchanged API bundle is observed
// by an external preload; no product pause points or worker substitutions.
const root = await mkdtemp(join(tmpdir(), 'studio-analysis-check-'));
const data = join(root, 'data'), studioId = randomUUID(), secret = randomBytes(32).toString('hex');
const began = performance.now(), children = new Set(), contributions = [], crashes = [];
const preload = join(root, 'checkpoint.mjs'), release = join(root, 'release');
let service, peakApiRssBytes = 0, observation, clean = false;
await writeFile(preload, `
import {DatabaseSync} from 'node:sqlite';
import fs from 'node:fs'; import promises from 'node:fs/promises';
import cp from 'node:child_process'; import {syncBuiltinESMExports} from 'node:module';
const point=process.env.STUDIO_ACCEPTANCE_POINT,release=process.env.STUDIO_ACCEPTANCE_RELEASE;
let done=false,pending=false;
function notice(){fs.writeSync(1,JSON.stringify({event:'analysis_checkpoint',point})+'\\n');}
function barrier(){if(done)return;done=true;notice();Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0);}
const prepare=DatabaseSync.prototype.prepare,exec=DatabaseSync.prototype.exec;
DatabaseSync.prototype.prepare=function(sql){const statement=prepare.call(this,sql),run=statement.run;
 statement.run=function(...args){const result=run.apply(this,args);
  if(point==='staged'&&sql.includes("derived_artifacts SET state='staged'"))barrier();
  if(point==='refs'&&sql.startsWith('INSERT INTO derived_refs'))pending=true;
  if(point==='review'&&sql.startsWith('INSERT INTO crop_reviews'))pending=true;
  return result;};return statement;};
DatabaseSync.prototype.exec=function(sql){const result=exec.call(this,sql);if(sql==='COMMIT'&&pending)barrier();return result;};
const rename=promises.rename;promises.rename=async function(from,to){const result=await rename.call(this,from,to);if(point==='promoted'&&String(to).includes('/derived/objects/'))barrier();return result;};
const spawn=cp.spawn;cp.spawn=function(...args){const child=spawn.apply(this,args);
 if((point==='queue'||point==='vision-failure')&&args[0]==='/usr/bin/systemd-run'&&child.stdin){const write=child.stdin.write;
  child.stdin.write=function(bytes,...rest){let frame;try{if(Buffer.isBuffer(bytes)&&bytes[0]===0)frame=JSON.parse(bytes.subarray(5).toString());}catch{}
   if(point==='vision-failure'&&frame?.type==='execute'&&frame.payload?.operation==='vision'){const result=write.call(this,bytes,...rest);child.kill('SIGKILL');return result;}
   if(point==='queue'&&!done&&frame?.domain==='analysis'&&frame.type==='execute'&&frame.payload?.operation==='prepare'){
    done=true;notice();const stream=this;const timer=setInterval(()=>{if(fs.existsSync(release)){clearInterval(timer);write.call(stream,bytes,...rest);}},10);return true;
   }return write.call(this,bytes,...rest);};}return child;};
syncBuiltinESMExports();
`, { mode: 0o600 });

function zip(name, bytes) {
  const encoded = Buffer.from(name), local = Buffer.alloc(30), central = Buffer.alloc(46), end = Buffer.alloc(22);
  local.writeUInt32LE(0x04034b50); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x800, 6); local.writeUInt32LE(crc32(bytes), 14); local.writeUInt32LE(bytes.length, 18); local.writeUInt32LE(bytes.length, 22); local.writeUInt16LE(encoded.length, 26);
  central.writeUInt32LE(0x02014b50); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0x800, 8); central.writeUInt32LE(crc32(bytes), 16); central.writeUInt32LE(bytes.length, 20); central.writeUInt32LE(bytes.length, 24); central.writeUInt16LE(encoded.length, 28);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(central.length + encoded.length, 12); end.writeUInt32LE(local.length + encoded.length + bytes.length, 16);
  return Buffer.concat([local, encoded, bytes, central, encoded, end]);
}
function inspect(sql, ...args) { const db = new DatabaseSync(join(data, 'db/studio.sqlite'), {readOnly:true}); try {return db.prepare(sql).all(...args);} finally {db.close();} }
async function launch(point) {
  let captured = '', ready = false;
  const child = spawn(process.execPath, [...(point ? ['--import',preload] : []),fileURLToPath(new URL('../dist/main.mjs',import.meta.url))], {env:{...process.env,STUDIO_MEDIA_STUDIO_ID:studioId,STUDIO_MEDIA_DATA_DIRECTORY:data,STUDIO_MEDIA_ADMIN_SECRET:secret,STUDIO_MEDIA_BIND_HOST:'127.0.0.1',STUDIO_MEDIA_PORT:'0',STUDIO_MEDIA_WORKER_RUNTIME_DIRECTORY:fileURLToPath(new URL('../dist/workers',import.meta.url)),STUDIO_MEDIA_ANALYSIS_RUNTIME_DIRECTORY:process.env.STUDIO_MEDIA_ANALYSIS_RUNTIME_DIRECTORY??fileURLToPath(new URL('../.analysis-runtime',import.meta.url)),...(point ? {STUDIO_ACCEPTANCE_POINT:point,STUDIO_ACCEPTANCE_RELEASE:release} : {})},stdio:['ignore','pipe','pipe']});
  const item = {child,exited:new Promise(resolve=>child.once('close',resolve))}; children.add(item); child.stderr.resume();
  const address = await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('service_start_timeout')),30_000);child.once('error',reject);child.once('exit',()=>{clearTimeout(timer);if(!ready)reject(new Error('service_exited_before_ready'));});child.stdout.on('data',bytes=>{captured+=bytes.toString();for(const line of captured.split('\n')){if(!line.startsWith('{'))continue;let record;try{record=JSON.parse(line);}catch{continue;}if(!ready&&record.event==='studio_media_ready'){ready=true;clearTimeout(timer);resolve(new URL(record.address));}}});});
  return {...item,address,checkpoint:async()=>{for(let index=0;index<2000;index++){if(captured.includes('analysis_checkpoint'))return;if(child.exitCode!==null)throw new Error('checkpoint_child_exited');await delay(20);}throw new Error('checkpoint_not_reached_'+point);}};
}
async function stop(item, signal='SIGTERM') { const timer=setTimeout(()=>item.child.kill('SIGKILL'),15_000);try{if(item.child.exitCode===null&&item.child.signalCode===null)item.child.kill(signal);await item.exited;children.delete(item);}finally{clearTimeout(timer);} }
async function response(path, method='GET', body, key=randomUUID()) { return fetch(new URL('/api/v1/'+path,service.address),{method,headers:{Authorization:'Bearer '+secret,'Content-Type':'application/json','Idempotency-Key':key},...(body===undefined?{}:{body:JSON.stringify(body)})}); }
async function call(path,method='GET',body,key) { const result=await response(path,method,body,key),value=await result.json();assert.ok(result.ok,`${method} ${path}: ${result.status} ${value.error??'unexpected_error'}`);return value; }
async function until(read, accept, label, timeout=90_000) { const end=Date.now()+timeout;for(;;){const value=await read();if(accept(value))return value;if(Date.now()>=end)throw new Error('timeout_'+label);await delay(30);} }
const report=(id,purpose='crop_review')=>call(`analysis/entries/${id}?purpose=${purpose}`);
const job=id=>call('analysis/jobs/'+id).then(value=>value.job);
const settled=id=>until(()=>job(id),value=>['completed','completed_with_issues'].includes(value.state)&&!value.cleanupPending,'analysis_settle');
const rendered=(id,purpose='crop_review')=>until(()=>report(id,purpose),value=>value.render?.state==='ready','render');
async function start(item,mode='automatic',purposes=['crop_review','exclusion_review']) { return (await call(`submissions/${item.submissionId}/analysis`,'POST',{entryIds:[item.entryId],purposes,mode})).job; }
async function contribute(bytes,photographerId,projectId) {
  const archive=zip('synthetic.jpg',bytes),{submission}=await call('submissions','POST',{name:'Synthetic analysis acceptance',photographerId,projectId,declaredBytes:archive.length});
  const {upload}=await call(`submissions/${submission.id}/upload`,'PUT',{});
  const patch=await fetch(new URL(upload.uploadPath,service.address),{method:'PATCH',headers:{Authorization:'Bearer '+secret,'Tus-Resumable':'1.0.0','Upload-Offset':'0','Content-Type':'application/offset+octet-stream'},body:archive});assert.equal(patch.status,204);
  await until(()=>call(`submissions/${submission.id}/upload`),value=>value.upload.state==='bytes_verified','upload');
  const imported=(await call(`submissions/${submission.id}/import`,'POST',{settings:{manifestPath:null,defaults:{profileRef:null,permissionRef:null},folders:[]}})).import;
  await until(()=>call('imports/'+imported.id),value=>value.import.state==='completed'&&!value.import.cleanupPending,'import');
  const entry=(await call(`imports/${imported.id}/entries`)).items.find(value=>value.kind==='image'&&value.published);assert.ok(entry);
  const item={submissionId:submission.id,importId:imported.id,entryId:entry.id,sha:entry.sha256};contributions.push(item);
  await call('analysis/grants','POST',{submissionId:submission.id,entryIds:[entry.id],purposes:['crop_review','exclusion_review'],evidenceRef:'synthetic-process-acceptance',materialKind:'synthetic',expiresAt:null});return item;
}
function cropBody(value,expectedRevision,profileRef='synthetic-profile') {return {expectedRevision,preparedId:value.review?.preparedId??value.prepared.id,basisRunId:value.review?.basisRunId??value.machine?.id??null,changes:[{regionId:value.review?.crops[0]?.id??null,proposalId:null,box:{x:10,y:8,width:20,height:24},disposition:'accepted',profileRef}]};}
try {
  service=await launch();observation=setInterval(()=>{if(service?.child.pid)void readFile(`/proc/${service.child.pid}/status`,'utf8').then(text=>{const match=/^VmHWM:\s+(\d+) kB$/m.exec(text);if(match)peakApiRssBytes=Math.max(peakApiRssBytes,Number(match[1])*1024);},()=>{});},50);
  const capacity=await call('analysis/capacity');assert.ok(Object.values(capacity.workers.stages).every(value=>value.available),'actual contained runtime required');
  const project=(await call('projects','POST',{name:'Synthetic process acceptance'})).project;
  const photographers=await Promise.all(['A','B'].map(name=>call('photographers','POST',{name:'Synthetic photographer '+name}).then(value=>value.photographer)));
  await call('media/references','POST',{kind:'profile',ref:'synthetic-profile'});
  const bytes=await sharp({create:{width:64,height:48,channels:3,background:'#6c9a75'}}).jpeg().toBuffer();
  const first=await contribute(bytes,photographers[0].id,project.id),second=await contribute(bytes,photographers[1].id,project.id);
  assert.equal(first.sha,second.sha);assert.equal(inspect('SELECT COUNT(*) AS n FROM media_blobs')[0].n,1);
  await settled((await start(first)).id);let original=await report(first.entryId);const exclusion=await report(first.entryId,'exclusion_review');
  assert.notEqual(original.media[0].id,exclusion.media[0].id);
  const firstKey=randomUUID(),firstBody=cropBody(original,0);await call(`analysis/entries/${first.entryId}/crop-review`,'PUT',firstBody,firstKey);await rendered(first.entryId);
  const saved=(await report(first.entryId)).review;assert.deepEqual(saved.crops[0].box,firstBody.changes[0].box);assert.equal(saved.crops[0].profileRef,'synthetic-profile');
  const draft=await call(`analysis/entries/${first.entryId}/mask-drafts`,'POST',{preparedId:exclusion.prepared.id,basisRunId:exclusion.machine.id,baseReviewRevision:0});
  await call(`analysis/mask-drafts/${draft.id}/chunks/0`,'PUT',{operations:[{kind:'rectangle',mode:'exclude',box:{x:1,y:2,width:3,height:4}}]});
  await call(`analysis/entries/${first.entryId}/exclusion-review`,'PUT',{expectedRevision:0,preparedId:exclusion.prepared.id,basisRunId:exclusion.machine.id,draftId:draft.id,decision:'reviewed',acknowledgeFullImage:true});await rendered(first.entryId,'exclusion_review');
  const savedMask=(await report(first.entryId,'exclusion_review')).review;
  await settled((await start(first)).id);assert.deepEqual((await report(first.entryId)).review,saved);
  const imported=(await call('imports/'+first.importId)).import;await call(`imports/${first.importId}/acknowledgements`,'POST',{expectedReportRevision:imported.reportRevision});
  await stop(service);const offline=new DatabaseSync(join(data,'db/studio.sqlite'));offline.prepare('UPDATE import_jobs SET retire_at=? WHERE id=?').run(Date.now()-1,first.importId);offline.close();service=await launch();
  assert.equal((await call(`submissions/${first.submissionId}/upload`)).upload.state,'retired');await settled((await start(first,'manual')).id);
  assert.deepEqual((await report(first.entryId)).review,saved);assert.deepEqual((await report(first.entryId,'exclusion_review')).review,savedMask);
  assert.equal((await call(`analysis/entries/${first.entryId}/crop-review`,'PUT',firstBody,firstKey)).revision,1);
  for(const point of ['staged','promoted','refs','review']) {
    await stop(service);service=await launch(point);let interrupted,pending;
    if(point==='review') {pending=call(`analysis/entries/${first.entryId}/crop-review`,'PUT',cropBody(await report(first.entryId),1)).catch(()=>null);}
    else interrupted=await start(first,'manual');
    await service.checkpoint();
    const checkpointEntry=inspect('SELECT id FROM import_entries WHERE id=?',first.entryId)[0].id;
    if(point==='staged'||point==='promoted')assert.equal(inspect('SELECT COUNT(*) AS n FROM derived_refs WHERE artifact_id IN(SELECT id FROM derived_artifacts WHERE job_id=?)',interrupted.id)[0].n,0);
    if(point==='refs')assert.equal(inspect('SELECT COUNT(*) AS n FROM derived_refs WHERE artifact_id IN(SELECT id FROM derived_artifacts WHERE job_id=?)',interrupted.id)[0].n,4);
    await stop(service,'SIGKILL');await pending;service=await launch();
    assert.equal(inspect("SELECT COUNT(*) AS n FROM analysis_worker_runs WHERE state!='stopped'")[0].n,0);
    assert.equal(inspect('SELECT COUNT(*) AS n FROM derived_reservations')[0].n,0);
    assert.equal(inspect('SELECT id FROM import_entries WHERE id=?',first.entryId)[0].id,checkpointEntry);
    if(interrupted) {const recovered=await job(interrupted.id);assert.equal(recovered.state,'interrupted');await call(`analysis/jobs/${interrupted.id}/retry`,'POST',{});await settled(interrupted.id);assert.equal(inspect('SELECT retry_count AS n FROM analysis_entry_checkpoints WHERE entry_id=?',first.entryId)[0].n,0);assert.deepEqual((await report(first.entryId)).review,saved);}
    else {const current=await report(first.entryId);assert.equal(current.review.revision,2);assert.equal(current.review.basisRunId,saved.basisRunId);assert.equal(current.render.state,'pending');await call(`analysis/entries/${first.entryId}/render`,'POST',{purpose:'crop_review',expectedRevision:2});await rendered(first.entryId);}
    crashes.push({point,stableEntryId:true,savedBasisPreserved:true,recovered:true});
  }
  await stop(service);service=await launch('vision-failure');
  const failedJob=await start(second);await until(()=>job(failedJob.id),value=>['completed_with_issues','interrupted'].includes(value.state)&&!value.cleanupPending,'model_failure');
  const editable=await report(second.entryId);assert.ok(editable.prepared);assert.ok(editable.media.length);assert.equal(editable.machine,null);
  assert.equal((await report(second.entryId,'exclusion_review')).reviewedMaskReady,false);
  await call(`analysis/entries/${second.entryId}/crop-review`,'PUT',cropBody(editable,0));await rendered(second.entryId);
  await stop(service);service=await launch('queue');const active=await start(second,'manual');await service.checkpoint();const queued=[];for(let index=0;index<4;index++)queued.push(await start(second,'manual'));
  assert.equal((await response(`submissions/${second.submissionId}/analysis`,'POST',{entryIds:[second.entryId],purposes:['crop_review'],mode:'manual'})).status,409);
  const queuedSave=await call(`analysis/entries/${first.entryId}/crop-review`,'PUT',cropBody(await report(first.entryId),2));assert.equal(queuedSave.revision,3);await delay(50);assert.equal((await report(first.entryId)).render.state,'pending');
  await writeFile(release,'release',{mode:0o600});for(const admitted of [active,...queued])await settled(admitted.id);
  await call(`analysis/entries/${first.entryId}/render`,'POST',{purpose:'crop_review',expectedRevision:3});await rendered(first.entryId);
  const source=join(data,'media/objects',first.sha.slice(0,2),first.sha+'.bin');assert.equal(createHash('sha256').update(await readFile(source)).digest('hex'),first.sha);
  for(const item of contributions)await call(`submissions/${item.submissionId}/media-withdrawals`,'POST',{});
  await until(()=>call('analysis/capacity'),value=>value.derived.chargedBytes===0,'zero_derived_charges');
  for(const table of ['derived_artifacts','derived_reservations','derived_job_pins','derived_read_pins','source_pins','media_blobs'])assert.equal(inspect(`SELECT COUNT(*) AS n FROM ${table}`)[0].n,0,table);
  assert.equal((await call('import-capacity')).originals.chargedBytes,0);await until(()=>call('intake/capacity'),value=>value.reservedBytes===0,'zero_intake_reservations');
  await stop(service);for(const prefix of ['studio-analysis','studio-media'])assert.equal(execFileSync('/usr/bin/systemctl',['--user','list-units','--state=running','--no-legend',`${prefix}-${studioId}-*.service`],{encoding:'utf8'}).trim(),'');
  async function files(directory) {let count=0;for(const entry of await readdir(directory,{withFileTypes:true})){if(entry.isDirectory())count+=await files(join(directory,entry.name));else count++;}return count;}
  for(const directory of ['derived','intake','media/objects'])assert.equal(await files(join(data,directory)),0,directory);
  clean=true;console.log(JSON.stringify({result:'pass',crashes,sharedPhotographerContributions:2,fullQueueSavedRevision:3,originalHashUnchanged:true,retiredArchiveAnalysis:true,modelFailureManualReview:true,zeroCharges:true,noLiveUnits:true,peakApiRssBytes,elapsedMs:Math.round(performance.now()-began)}));
} finally {
  clearInterval(observation);for(const child of children)await stop(child,'SIGKILL');
  for(const prefix of ['studio-analysis','studio-media'])try{execFileSync('/usr/bin/systemctl',['--user','stop',`${prefix}-${studioId}-*.service`],{stdio:'ignore'});}catch{}
  if(clean)await rm(root,{recursive:true,force:true});
  else console.error('Analysis acceptance failed; dedicated fixture retained at '+root);
}
