import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {performance} from 'node:perf_hooks';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {crc32} from 'node:zlib';
import sharp from 'sharp';

// Real isolated workers; an entirely private synthetic workspace per run.
// Supply the existing verified analysis runtime through the normal environment.
const count=Number(process.env.STUDIO_MEDIA_CONCURRENCY_CHECK_IMAGES??'8');
assert.ok(Number.isInteger(count)&&count>=8&&count<=32,'image count must be 8–32');
const pixels=Buffer.alloc(1920*1080*3);
for(let y=0;y<1080;y++)for(let x=0;x<1920;x++){
  const i=(y*1920+x)*3;pixels[i]=(x*3+y)%256;pixels[i+1]=(x+y*5)%256;pixels[i+2]=(x^y)%256;
}
const png=await sharp(pixels,{raw:{width:1920,height:1080,channels:3}}).png().toBuffer();
function archive(){
  const localParts=[],centralParts=[];let offset=0;
  for(let i=0;i<count;i++){
    const name=Buffer.from(`synthetic-${i}.png`),local=Buffer.alloc(30),central=Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50);local.writeUInt16LE(20,4);local.writeUInt32LE(crc32(png),14);
    local.writeUInt32LE(png.length,18);local.writeUInt32LE(png.length,22);local.writeUInt16LE(name.length,26);
    central.writeUInt32LE(0x02014b50);central.writeUInt16LE(20,4);central.writeUInt16LE(20,6);central.writeUInt32LE(crc32(png),16);
    central.writeUInt32LE(png.length,20);central.writeUInt32LE(png.length,24);central.writeUInt16LE(name.length,28);central.writeUInt32LE(offset,42);
    localParts.push(local,name,png);centralParts.push(central,name);offset+=local.length+name.length+png.length;
  }
  const central=Buffer.concat(centralParts),end=Buffer.alloc(22);end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(count,8);end.writeUInt16LE(count,10);end.writeUInt32LE(central.length,12);end.writeUInt32LE(offset,16);
  return Buffer.concat([...localParts,central,end]);
}
const zip=archive();
async function until(read,accept,label){
  const deadline=Date.now()+600000;
  for(;;){const value=await read();if(accept(value))return value;if(Date.now()>deadline)throw Error('timeout_'+label);await delay(100);}
}
async function benchmark(concurrency){
  const root=await mkdtemp(join(tmpdir(),'studio-concurrency-check-')),data=join(root,'data');
  const secret=randomBytes(32).toString('hex');let child,exited,observer,timer,sampleError,errors='',clean=false;
  function database(fn){const db=new DatabaseSync(join(data,'db/studio.sqlite'),{readOnly:true});try{return fn(db);}finally{db.close();}}
  try{
    child=spawn(process.execPath,[fileURLToPath(new URL('../dist/main.mjs',import.meta.url))],{env:{...process.env,
      STUDIO_MEDIA_STUDIO_ID:randomUUID(),STUDIO_MEDIA_DATA_DIRECTORY:data,STUDIO_MEDIA_ADMIN_SECRET:secret,
      STUDIO_MEDIA_BIND_HOST:'127.0.0.1',STUDIO_MEDIA_PORT:'0',STUDIO_MEDIA_ANALYSIS_CONCURRENCY:String(concurrency),
      STUDIO_MEDIA_WORKER_RUNTIME_DIRECTORY:fileURLToPath(new URL('../dist/workers',import.meta.url))},stdio:['ignore','pipe','pipe']});
    exited=new Promise(resolve=>child.once('exit',(code,signal)=>resolve({code,signal})));
    child.stderr.on('data',bytes=>{errors=(errors+bytes.toString()).slice(-8192);});
    const address=await new Promise((resolve,reject)=>{
      const timeout=setTimeout(()=>reject(Error('service_start_timeout:'+errors)),30000);let pending='';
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
    const capacity=await call('analysis/capacity');assert.equal(capacity.concurrency,concurrency);
    for(const stage of ['prepare','face','person','segment'])assert.equal(capacity.workers.stages[stage].available,true,stage+' unavailable');
    const {project}=await call('projects','POST',{name:'Synthetic CPU comparison'}),{photographer}=await call('photographers','POST',{name:'Synthetic fixture'});
    const {submission}=await call('submissions','POST',{name:'Synthetic CPU comparison',projectId:project.id,photographerId:photographer.id,declaredBytes:zip.length});
    const {upload}=await call(`submissions/${submission.id}/upload`,'PUT',{});
    for(let offset=0;offset<zip.length;offset+=1048576){
      const patch=await fetch(new URL(upload.uploadPath,address),{method:'PATCH',headers:{Authorization:'Bearer '+secret,'Tus-Resumable':'1.0.0','Upload-Offset':String(offset),'Content-Type':'application/offset+octet-stream'},body:zip.subarray(offset,Math.min(zip.length,offset+1048576))});assert.equal(patch.status,204);
    }
    await until(()=>call(`submissions/${submission.id}/upload`),v=>v.upload.state==='bytes_verified','upload');
    const imported=(await call(`submissions/${submission.id}/import`,'POST',{settings:{manifestPath:null,defaults:{profileRef:null,permissionRef:null},folders:[]}})).import;
    await until(()=>call('imports/'+imported.id),v=>{assert.ok(!['rejected','interrupted','cancelled'].includes(v.import.state),JSON.stringify(v.import));return v.import.state==='completed'&&!v.import.cleanupPending;},'import');
    const entries=(await call(`imports/${imported.id}/entries`)).items.filter(item=>item.kind==='image'&&item.published);assert.equal(entries.length,count);
    const grant=await call('analysis/grants','POST',{submissionId:submission.id,entryIds:null,purposes:['crop_review','exclusion_review'],evidenceRef:'synthetic-no-people-cpu-comparison',materialKind:'synthetic',expiresAt:null});
    observer=new DatabaseSync(join(data,'db/studio.sqlite'),{readOnly:true});
    let peakAttempts=0,peakWorkers=0,peakVision=0;
    const observe=()=>{
      try{
        const attempts=Number(observer.prepare('SELECT COUNT(*) n FROM analysis_active_attempts').get().n);
        const workers=Number(observer.prepare("SELECT COUNT(*) n FROM analysis_worker_runs WHERE state!='stopped'").get().n);
        const vision=Number(observer.prepare("SELECT COUNT(*) n FROM analysis_worker_runs WHERE kind='vision' AND state='running'").get().n);
        peakAttempts=Math.max(peakAttempts,attempts);peakWorkers=Math.max(peakWorkers,workers);peakVision=Math.max(peakVision,vision);
        assert.ok(attempts<=concurrency&&workers<=concurrency,'pool limit exceeded');
        assert.equal(observer.prepare(`SELECT COUNT(*) n FROM analysis_jobs j WHERE j.elapsed_ms+
          COALESCE((SELECT SUM(allocated_ms) FROM analysis_worker_runs w WHERE w.job_id=j.id AND w.state!='stopped'),0)>3600000`).get().n,0,'aggregate allocation overspent');
      }catch(error){sampleError??=error;}
    };
    timer=setInterval(observe,20);
    console.log(JSON.stringify({event:'concurrency_batch_started',concurrency,images:count}));
    const began=performance.now();
    const analysis=(await call(`submissions/${submission.id}/analysis`,'POST',{entryIds:null,purposes:['crop_review','exclusion_review'],mode:'automatic'})).job;
    const outcome=await until(()=>call('analysis/jobs/'+analysis.id),v=>{
      observe();if(sampleError)throw sampleError;
      assert.ok(!['interrupted','completed_with_issues','cancelled','waiting_capacity'].includes(v.job.state),JSON.stringify(v.job));
      return v.job.state==='completed'&&!v.job.cleanupPending;
    },'analysis');
    const elapsedMs=performance.now()-began;clearInterval(timer);timer=undefined;
    assert.equal(outcome.job.counts.entries,count);assert.equal(outcome.job.counts.prepared,count);assert.equal(outcome.job.counts.proposed,count);
    assert.equal(outcome.job.counts.failed,0);assert.equal(outcome.job.counts.incomplete,0);
    assert.equal(peakAttempts,concurrency);assert.equal(peakWorkers,concurrency);
    assert.ok(peakVision>=(concurrency===1?1:2),'no native inference overlap');
    for(const table of ['analysis_active_attempts','analysis_attempt_cleanup','derived_reservations','source_pins','derived_job_pins','derived_read_pins'])assert.equal(observer.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n,0,table+' left behind');
    assert.equal(observer.prepare("SELECT COUNT(*) n FROM derived_artifacts WHERE state!='published' OR committed!=1").get().n,0);
    assert.equal(observer.prepare("SELECT COUNT(*) n FROM analysis_worker_runs WHERE state!='stopped'").get().n,0);
    assert.equal(observer.prepare('SELECT COUNT(*) n FROM analysis_machine_runs').get().n,count);
    const uses=observer.prepare('SELECT generation,grant_id FROM machine_run_uses').all();assert.equal(uses.length,count*2);
    assert.ok(uses.every(row=>row.generation===1&&row.grant_id===grant.grantId),'permission use mismatch');
    for(const run of observer.prepare('SELECT cgroup_path FROM analysis_worker_runs WHERE cgroup_path IS NOT NULL').all()){
      try{const events=await readFile('/sys/fs/cgroup'+run.cgroup_path+'/cgroup.events','utf8');assert.match(events,/^populated 0$/m,'native cgroup remains populated');}
      catch(error){if(error.code!=='ENOENT')throw error;}
    }
    const result={concurrency,images:count,elapsedMs:Math.round(elapsedMs),imagesPerMinute:Math.round(count/elapsedMs*600000)/10,peakAttempts,peakWorkers,peakVision,chargedWorkerMs:outcome.job.elapsedMs,fingerprint:capacity.workers.fingerprint};
    console.log(JSON.stringify({event:'concurrency_batch_passed',...result}));return result;
  }finally{
    clearInterval(timer);observer?.close();
    if(child&&child.exitCode===null&&child.signalCode===null){child.kill('SIGTERM');await Promise.race([exited,delay(20000)]);}
    if(child&&child.exitCode===null&&child.signalCode===null)throw Error('service_stop_unconfirmed_workspace_retained:'+root);
    try{clean=database(db=>db.prepare("SELECT COUNT(*) n FROM analysis_worker_runs WHERE state!='stopped'").get().n===0&&db.prepare("SELECT COUNT(*) n FROM import_worker_runs WHERE state!='stopped'").get().n===0);}catch{}
    if(clean)await rm(root,{recursive:true,force:true});else console.error('Disposable workspace retained for stop/recovery inspection: '+root);
  }
}
const serial=await benchmark(1),parallel=await benchmark(4);
assert.equal(serial.fingerprint,parallel.fingerprint,'runtime changed between comparisons');
console.log(JSON.stringify({event:'analysis_concurrency_acceptance_passed',material:'synthetic-no-people',timer:'analysis admission through clean completion; startup and intake excluded',serial,parallel,speedup:Math.round(serial.elapsedMs/parallel.elapsedMs*100)/100,liveDeploymentChanged:false}));
