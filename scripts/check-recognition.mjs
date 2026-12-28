import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {DatabaseSync} from 'node:sqlite';
import {crc32} from 'node:zlib';
import sharp from 'sharp';

// Real contained workers, disposable synthetic media, no production volume.
const root=await mkdtemp(join(tmpdir(),'studio-recognition-check-')),data=join(root,'data');
const secret=randomBytes(32).toString('hex');let child,exited;
function zip(bytes){
  const name=Buffer.from('synthetic.png'),local=Buffer.alloc(30),central=Buffer.alloc(46),end=Buffer.alloc(22);
  local.writeUInt32LE(0x04034b50);local.writeUInt16LE(20,4);local.writeUInt32LE(crc32(bytes),14);
  local.writeUInt32LE(bytes.length,18);local.writeUInt32LE(bytes.length,22);local.writeUInt16LE(name.length,26);
  central.writeUInt32LE(0x02014b50);central.writeUInt16LE(20,4);central.writeUInt16LE(20,6);central.writeUInt32LE(crc32(bytes),16);
  central.writeUInt32LE(bytes.length,20);central.writeUInt32LE(bytes.length,24);central.writeUInt16LE(name.length,28);
  end.writeUInt32LE(0x06054b50);end.writeUInt16LE(1,8);end.writeUInt16LE(1,10);end.writeUInt32LE(central.length+name.length,12);end.writeUInt32LE(local.length+name.length+bytes.length,16);
  return Buffer.concat([local,name,bytes,central,name,end]);
}
async function until(read,accept,label){
  const deadline=Date.now()+180000;
  for(;;){const value=await read();if(accept(value))return value;if(Date.now()>deadline)throw Error('timeout_'+label);await delay(100);}
}
function database(fn){const db=new DatabaseSync(join(data,'db/studio.sqlite'));try{return fn(db);}finally{db.close();}}
try{
  child=spawn(process.execPath,[fileURLToPath(new URL('../dist/main.mjs',import.meta.url))],{env:{...process.env,
    STUDIO_MEDIA_STUDIO_ID:randomUUID(),STUDIO_MEDIA_DATA_DIRECTORY:data,STUDIO_MEDIA_ADMIN_SECRET:secret,
    STUDIO_MEDIA_BIND_HOST:'127.0.0.1',STUDIO_MEDIA_PORT:'0',
    STUDIO_MEDIA_WORKER_RUNTIME_DIRECTORY:fileURLToPath(new URL('../dist/workers',import.meta.url))},stdio:['ignore','pipe','pipe']});
  exited=new Promise(resolve=>child.once('exit',(code,signal)=>resolve({code,signal})));
  let pending='',errors='';child.stderr.on('data',bytes=>{errors=(errors+bytes.toString()).slice(-8192);});
  const address=await new Promise((resolve,reject)=>{
    const timeout=setTimeout(()=>reject(Error('service_start_timeout:'+errors)),30000);
    child.once('error',error=>{clearTimeout(timeout);reject(error);});
    child.once('exit',()=>{clearTimeout(timeout);reject(Error('service_exited:'+errors));});
    child.stdout.on('data',bytes=>{pending+=bytes.toString();for(;;){const split=pending.indexOf('\n');if(split<0)break;
      const line=pending.slice(0,split);pending=pending.slice(split+1);if(!line.startsWith('{'))continue;
      const record=JSON.parse(line);if(record.event==='studio_media_ready'){clearTimeout(timeout);resolve(new URL(record.address));}
    }});
  });
  async function call(path,method='GET',body){
    const response=await fetch(new URL('/api/v1/'+path,address),{method,headers:{Authorization:'Bearer '+secret,'Content-Type':'application/json','Idempotency-Key':randomUUID()},...(body===undefined?{}:{body:JSON.stringify(body)})});
    const value=await response.json();assert.ok(response.ok,`${path}:${response.status}:${value.error??''}`);return value;
  }
  const capacity=await call('analysis/capacity');assert.equal(capacity.workers.recognition?.available,true,'optional contained recognition runtime required');
  const {project}=await call('projects','POST',{name:'Synthetic recognition smoke'}),{photographer}=await call('photographers','POST',{name:'Synthetic fixture'});
  const archive=zip(await sharp({create:{width:128,height:128,channels:3,background:'#507050'}}).png().toBuffer());
  const {submission}=await call('submissions','POST',{name:'Synthetic recognition smoke',projectId:project.id,photographerId:photographer.id,declaredBytes:archive.length});
  const {upload}=await call(`submissions/${submission.id}/upload`,'PUT',{});
  const patch=await fetch(new URL(upload.uploadPath,address),{method:'PATCH',headers:{Authorization:'Bearer '+secret,'Tus-Resumable':'1.0.0','Upload-Offset':'0','Content-Type':'application/offset+octet-stream'},body:archive});assert.equal(patch.status,204);
  await until(()=>call(`submissions/${submission.id}/upload`),value=>value.upload.state==='bytes_verified','upload');
  const imported=(await call(`submissions/${submission.id}/import`,'POST',{settings:{manifestPath:null,defaults:{profileRef:null,permissionRef:null},folders:[]}})).import;
  await until(()=>call('imports/'+imported.id),value=>value.import.state==='completed'&&!value.import.cleanupPending,'import');
  const entry=(await call(`imports/${imported.id}/entries`)).items.find(item=>item.kind==='image'&&item.published);assert.ok(entry);
  await call('analysis/grants','POST',{submissionId:submission.id,entryIds:[entry.id],purposes:['crop_review'],evidenceRef:'synthetic-recognition-smoke',materialKind:'synthetic',expiresAt:null});
  const analysis=(await call(`submissions/${submission.id}/analysis`,'POST',{entryIds:[entry.id],purposes:['crop_review'],mode:'automatic'})).job;
  await until(()=>call('analysis/jobs/'+analysis.id),value=>value.job.state==='completed'&&!value.job.cleanupPending,'detection');
  // An intentionally false detector proposal exercises redetection abstention
  // without embedding a real person's appearance or replacing a worker.
  database(db=>{const row=db.prepare('SELECT id,data_json FROM analysis_machine_runs WHERE entry_id=?').get(entry.id);assert.ok(row);
    const machine=JSON.parse(row.data_json);machine.faceRegions=[{id:randomUUID(),runId:row.id,ordinal:0,box:{x:16,y:16,width:96,height:96},score:.99}];
    db.prepare('UPDATE analysis_machine_runs SET data_json=? WHERE id=?').run(JSON.stringify(machine),row.id);});
  await call('analysis/grouping/submission-grants','POST',{submissionId:submission.id,evidenceRef:'synthetic-no-people',scope:'all_visible_faces'});
  await call('analysis/grouping/recognition','POST',{});
  const status=await until(()=>call('analysis/grouping/recognition'),value=>value.state==='idle'||value.state==='paused','recognition');
  assert.equal(status.state,'idle',JSON.stringify(status));assert.equal(status.embedded,0);assert.equal(status.needsReview,1);
  const jobs=database(db=>db.prepare("SELECT id,state,cleanup_pending FROM analysis_jobs WHERE kind='evaluation'").all());
  assert.equal(jobs.length,1);assert.equal(jobs[0].state,'completed');assert.equal(jobs[0].cleanup_pending,0);
  assert.equal(database(db=>db.prepare("SELECT count(*) n FROM analysis_worker_runs WHERE state!='stopped'").get().n),0);
  assert.equal(database(db=>db.prepare('SELECT count(*) n FROM prepared_images WHERE entry_id=?').get(entry.id).n),1);
  await call('analysis/grouping/recognition','POST',{});
  await until(()=>call('analysis/grouping/recognition'),value=>value.state==='idle','repeat');
  assert.equal(database(db=>db.prepare("SELECT count(*) n FROM analysis_jobs WHERE kind='evaluation'").get().n),1);
  await call('analysis/grouping/recognition/stop','POST',{});
  await call(`analysis/entries/${entry.id}/grouping-grant/revocations`,'POST',{});
  assert.equal((await call('analysis/grouping/recognition')).needsReview,0);
  console.log(JSON.stringify({event:'recognition_acceptance_passed',material:'synthetic',embedded:0,redetectionAbstentions:1,repeat:'skipped',workers:'stopped',savedImageBasis:'preserved',studioAccuracy:'pending'}));
}finally{
  if(child&&child.exitCode===null&&child.signalCode===null)child.kill('SIGTERM');
  if(exited){const timeout=setTimeout(()=>child.kill('SIGKILL'),15000);try{await exited;}finally{clearTimeout(timeout);}}
  await rm(root,{recursive:true,force:true});
}
