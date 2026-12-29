import {randomUUID} from 'node:crypto';
import {expect,it} from 'vitest';
import {StudioError} from '../../errors';
import {coordinatorFixture,deferred} from './coordinatorFixtures';
import {runAnalysisStage} from '../analysisStage';
import {setImmediate} from 'node:timers/promises';
import {vi} from 'vitest';
import {createAnalysisLifecycle} from '../analysisLifecycle';
import {createMaskDrafts} from '../maskDrafts';
import {registerCleanup} from '../../__tests__/fixtures';

it('fills four slots and completes a short image without stopping its three siblings',async()=>{
  const gates=Array.from({length:5},()=>deferred()),entered:string[]=[];
  const f=await coordinatorFixture({count:5,concurrency:4,infer:async(a)=>{
    const i=entered.push(a.id)-1,run=f.journal.prepareWorker(a.id,'vision');
    await gates[i].promise;f.journal.updateWorker(run.id,{state:'stopped'});return undefined;
  }});
  try{
    const job=await f.analysis.start(f.request,randomUUID());
    await expect.poll(()=>entered.length).toBe(4);
    expect(await f.analysis.capacity()).toMatchObject({concurrency:4,activeImages:4});
    expect(f.journal.workers(job.id,true)).toHaveLength(4);
    gates[0].resolve();await expect.poll(()=>entered.length).toBe(5);
    expect(f.journal.workers(job.id,true)).toHaveLength(4);
    expect(f.db.connection.prepare('SELECT COUNT(*) n FROM analysis_machine_runs').get()?.n).toBe(1);
    expect(f.db.connection.prepare('SELECT COUNT(*) n FROM derived_reservations').get()?.n).toBe(4);
    gates.forEach(g=>g.resolve());await f.waitForJob(job.id);
    expect(f.derived.capacity().reservedBytes).toBe(0);
    expect(f.db.connection.prepare('SELECT COUNT(*) n FROM analysis_active_attempts').get()?.n).toBe(0);
  }finally{gates.forEach(g=>g.resolve());}
});

it('skips a duplicate entry so an unrelated job can use a free slot',async()=>{
  const gate=deferred(),entered:string[]=[];
  const f=await coordinatorFixture({count:2,concurrency:4,infer:async(a)=>{entered.push(a.entryId);await gate.promise;return undefined;}});
  try{
    const first=await f.analysis.start({...f.request,entryIds:[f.entries[0].id]},randomUUID());
    await expect.poll(()=>entered.length).toBe(1);
    const duplicate=await f.analysis.start({...f.request,entryIds:[f.entries[0].id]},randomUUID());
    const other=await f.analysis.start({...f.request,entryIds:[f.entries[1].id]},randomUUID());
    await expect.poll(()=>entered.length).toBe(2);expect(new Set(entered).size).toBe(2);
    expect(f.journal.get(duplicate.id)?.state).toBe('queued');
    gate.resolve();await f.waitForJob(first.id);await f.waitForJob(other.id);await f.waitForJob(duplicate.id);
  }finally{gate.resolve();}
});

it('retries one image without invalidating a sibling attempt',async()=>{
  const gate=deferred();let failed=false,sibling:string|undefined;
  const f=await coordinatorFixture({count:2,concurrency:4,infer:async(a)=>{
    if(a.entryId===f.entries[0].id&&!failed){failed=true;throw new StudioError(503,'analysis_worker_exit');}
    if(a.entryId===f.entries[1].id){sibling=a.id;await gate.promise;}return undefined;
  }});
  try{const job=await f.analysis.start(f.request,randomUUID());
    await expect.poll(()=>f.db.connection.prepare('SELECT COUNT(*) n FROM analysis_machine_runs').get()?.n).toBe(1);
    expect(f.journal.isActiveAttempt(sibling!)).toBe(true);
    gate.resolve();await f.waitForJob(job.id);
  }finally{gate.resolve();}
});

it('invalidates and aborts every cancelled job attempt while another job remains active',async()=>{
  const gates=Array.from({length:4},()=>deferred()),signals=new Map<string,AbortSignal>();
  const f=await coordinatorFixture({count:4,concurrency:4,infer:async(a,signal)=>{
    signals.set(a.id,signal);await gates[f.entries.findIndex(e=>e.id===a.entryId)].promise;return undefined;
  }});
  try{const job=await f.analysis.start({...f.request,entryIds:f.entries.slice(0,3).map(e=>e.id)},randomUUID());
    const other=await f.analysis.start({...f.request,entryIds:[f.entries[3].id]},randomUUID());
    await expect.poll(()=>signals.size).toBe(4);await f.analysis.cancel(job.id,randomUUID());
    for(const [id,signal]of signals){const own=f.db.connection.prepare('SELECT job_id FROM analysis_attempts WHERE id=?').get(id)!.job_id===job.id;
      expect(signal.aborted).toBe(own);expect(f.journal.isActiveAttempt(id)).toBe(!own);}
    gates.forEach(g=>g.resolve());await f.waitForJob(job.id,'cancelled');await f.waitForJob(other.id);
  }finally{gates.forEach(g=>g.resolve());}
});

it('shutdown invalidates all leases before waiting for native work',async()=>{
  const gate=deferred();let entered=0;
  const f=await coordinatorFixture({count:4,concurrency:4,infer:async()=>{entered++;await gate.promise;return undefined;}});
  try{const job=await f.analysis.start(f.request,randomUUID());await expect.poll(()=>entered).toBe(4);
    const closing=f.coordinator.close();expect(f.db.connection.prepare('SELECT COUNT(*) n FROM analysis_active_attempts').get()?.n).toBe(0);
    gate.resolve();await closing;expect(f.journal.get(job.id)?.state).toBe('interrupted');expect(f.derived.capacity().reservedBytes).toBe(0);
  }finally{gate.resolve();}
});

it('permission end rejects every affected late result and preserves an unrelated job',async()=>{
  const gate=deferred(),entered:string[]=[];
  const f=await coordinatorFixture({count:4,concurrency:4,infer:async(a)=>{entered.push(a.id);await gate.promise;return undefined;}});
  try{
    const affected=await f.analysis.start({...f.request,entryIds:f.entries.slice(0,3).map(e=>e.id)},randomUUID());
    const other=await f.analysis.start({...f.request,entryIds:[f.entries[3].id]},randomUUID());
    await expect.poll(()=>entered.length).toBe(4);
    const permit=f.authorizations.requirePermit(f.entries[0].id,'crop_review');
    f.authorizations.revoke(permit.grantId,{expectedRevision:1,purposes:['crop_review'],entryIds:[permit.entryId]},randomUUID());
    f.journal.invalidate(permit.entryId,permit.purpose,permit.generation);
    for(const id of entered)expect(f.journal.isActiveAttempt(id)).toBe(f.db.connection.prepare('SELECT job_id FROM analysis_attempts WHERE id=?').get(id)?.job_id===other.id);
    gate.resolve();await f.waitForJob(other.id);await f.waitForJob(affected.id,'interrupted');
    await expect.poll(()=>f.derived.capacity().reservedBytes).toBe(0);
    expect(f.db.connection.prepare('SELECT entry_id FROM analysis_machine_runs').all()).toEqual([{entry_id:f.entries[3].id}]);
  }finally{gate.resolve();}
});

it('recovery invalidates all persisted attempts before any stop and preserves their reservations on blocked stop',async()=>{
  const f=await coordinatorFixture({count:4,concurrency:4,recover:false});
  const job=f.journal.start(f.request,f.caps.fingerprint,randomUUID());
  const attempts=Array.from({length:4},()=>f.journal.claimNext(job.id)!);
  for(const a of attempts){await f.derived.reserve({jobId:job.id,attemptId:a.id,entryId:a.entryId},67108864);f.journal.prepareWorker(a.id,'prepare');}
  const recover=f.runner.recover.bind(f.runner);
  f.runner.recover=async runs=>{expect(attempts.every(a=>!f.journal.isActiveAttempt(a.id))).toBe(true);return recover(runs);};
  f.setBlocked(true);await f.coordinator.recover({deferWake:true});
  expect(f.coordinator.availability().reasonCode).toBe('worker_stop_unconfirmed');
  expect(f.derived.capacity().reservedBytes).toBe(4*67108864);
  expect(f.journal.claimNext()).toBeNull();
  f.setBlocked(false);await f.coordinator.recover({deferWake:true});expect(f.derived.capacity().reservedBytes).toBe(0);
});

it('waits for budget release without spinning and can abort the wait without starting a worker',async()=>{
  const f=await coordinatorFixture({count:2,concurrency:4,recover:false});
  const job=f.journal.start(f.request,f.caps.fingerprint,randomUUID()),a=f.journal.claimNext(job.id)!,b=f.journal.claimNext(job.id)!;
  f.db.connection.prepare('UPDATE analysis_jobs SET elapsed_ms=3590000 WHERE id=?').run(job.id);
  const held=f.journal.prepareWorker(a.id,'vision'),prepare=vi.spyOn(f.journal,'prepareWorker'),start=vi.spyOn(f.runner,'start');
  const controller=new AbortController();
  const work=runAnalysisStage(f,b,{kind:'raster',inputPinId:null,fingerprint:b.fingerprint,remainingMs:20000,payload:{}},[],new Map(),controller.signal);
  const rejected=expect(work).rejects.toThrow('cancelled');
  for(let i=0;i<4;i++)await setImmediate();
  expect(prepare).toHaveBeenCalledTimes(1);expect(start).not.toHaveBeenCalled();
  controller.abort(new Error('cancelled'));await rejected;
  f.journal.updateWorker(held.id,{state:'stopped'});await setImmediate();expect(prepare).toHaveBeenCalledTimes(1);
});

it('resumes a waiting stage only after another worker releases its unused allocation',async()=>{
  const f=await coordinatorFixture({count:2,concurrency:4,recover:false});
  const job=f.journal.start(f.request,f.caps.fingerprint,randomUUID()),a=f.journal.claimNext(job.id)!,b=f.journal.claimNext(job.id)!;
  f.db.connection.prepare('UPDATE analysis_jobs SET elapsed_ms=3590000 WHERE id=?').run(job.id);
  const held=f.journal.prepareWorker(a.id,'vision'),start=vi.spyOn(f.runner,'start');
  start.mockRejectedValue(new Error('started after release'));
  const work=runAnalysisStage(f,b,{kind:'raster',inputPinId:null,fingerprint:b.fingerprint,remainingMs:20000,payload:{}},[],new Map(),new AbortController().signal);
  const rejected=expect(work).rejects.toThrow('started after release');
  await setImmediate();expect(start).not.toHaveBeenCalled();f.journal.updateWorker(held.id,{state:'stopped'});
  await rejected;expect(start).toHaveBeenCalledTimes(1);expect(start.mock.calls[0][0].budgetMs).toBe(10000);
});

it('drains existing images before interrupting at the aggregate job budget',async()=>{
  const gate=deferred(),last=deferred();let entered=0;
  const f=await coordinatorFixture({count:5,concurrency:4,infer:async(a)=>{
    const index=entered++;await (index===3?last.promise:gate.promise);
    if(index===0){f.db.connection.prepare('UPDATE analysis_jobs SET elapsed_ms=3599000 WHERE id=?').run(a.jobId);
      const run=f.journal.prepareWorker(a.id,'vision');f.journal.updateWorker(run.id,{state:'running'});f.advance(1000);f.journal.updateWorker(run.id,{state:'stopped'});}
    return undefined;
  }});
  try{const job=await f.analysis.start(f.request,randomUUID());await expect.poll(()=>entered).toBe(4);
    gate.resolve();await expect.poll(()=>f.db.connection.prepare('SELECT COUNT(*) n FROM analysis_machine_runs').get()?.n).toBe(3);
    expect(f.journal.get(job.id)?.state).toBe('processing');expect(entered).toBe(4);
    last.resolve();await f.waitForJob(job.id,'interrupted');expect(entered).toBe(4);expect(f.journal.get(job.id)?.elapsedMs).toBe(3600000);
  }finally{gate.resolve();last.resolve();}
});

it.each(['analysis_isolation_unavailable','analysis_worker_exit','analysis_io_failed'])('reports aggregate exhaustion when the final allocation ends with %s',async code=>{
  const failure=deferred(),drain=deferred();let draining=false,entered=0;
  const f=await coordinatorFixture({count:3,concurrency:2,infer:async(a)=>{
    const index=entered++;
    if(index===1){
      await failure.promise;f.db.connection.prepare('UPDATE analysis_jobs SET elapsed_ms=3599990 WHERE id=?').run(a.jobId);
      const run=f.journal.prepareWorker(a.id,'vision');expect(run.budgetMs).toBe(10);
      f.journal.updateWorker(run.id,{state:'running'});f.advance(10);f.journal.updateWorker(run.id,{state:'stopped'});
      throw new StudioError(503,code);
    }
    if(index===2){draining=true;await drain.promise;}return undefined;
  }});
  try{
    const job=await f.analysis.start(f.request,randomUUID());await expect.poll(()=>draining).toBe(true);
    failure.resolve();await expect.poll(()=>f.journal.get(job.id)?.elapsedMs).toBe(3600000);
    drain.resolve();await f.waitForJob(job.id,'interrupted');expect(f.journal.get(job.id)?.reasonCode).toBe('analysis_budget_exhausted');
    const child=await f.coordinator.continue(job.id,randomUUID());expect(child.counts.entries).toBe(1);await f.waitForJob(child.id);
    expect(f.db.connection.prepare('SELECT COUNT(*) n FROM analysis_machine_runs').get()?.n).toBe(3);
    expect(f.derived.capacity().reservedBytes).toBe(0);
  }finally{failure.resolve();drain.resolve();}
});

it('reports budget exhaustion if a later sibling spends the remainder after a deferred transient failure',async()=>{
  const failure=deferred(),drain=deferred();let draining=false,entered=0,failedEntryId:string|undefined;
  const f=await coordinatorFixture({count:3,concurrency:2,infer:async(a)=>{
    const index=entered++;
    if(index===1){failedEntryId=a.entryId;await failure.promise;
      f.db.connection.prepare('UPDATE analysis_jobs SET elapsed_ms=3599000 WHERE id=?').run(a.jobId);
      f.db.connection.prepare('UPDATE analysis_entry_checkpoints SET retry_count=2 WHERE entry_id=?').run(a.entryId);
      throw new StudioError(503,'analysis_isolation_unavailable');
    }
    if(index===2){draining=true;await drain.promise;
      const run=f.journal.prepareWorker(a.id,'vision');expect(run.budgetMs).toBe(1000);
      f.journal.updateWorker(run.id,{state:'running'});f.advance(1000);f.journal.updateWorker(run.id,{state:'stopped'});
    }return undefined;
  }});
  try{
    const job=await f.analysis.start(f.request,randomUUID());await expect.poll(()=>draining).toBe(true);failure.resolve();
    await expect.poll(()=>f.db.connection.prepare('SELECT state FROM analysis_work_items WHERE job_id=? AND entry_id=?').get(job.id,failedEntryId!)?.state).toBe('queued');
    expect(f.journal.get(job.id)?.state).toBe('processing');drain.resolve();await f.waitForJob(job.id,'interrupted');
    expect(f.journal.get(job.id)?.reasonCode).toBe('analysis_budget_exhausted');expect(f.coordinator.availability().ready).toBe(true);
  }finally{failure.resolve();drain.resolve();}
});

it('admits a queued recognition pass before another detection image at the next free slot',async()=>{
  const gates=Array.from({length:5},()=>deferred()),recognition=deferred();let inferred=0,recognized=false;
  const f=await coordinatorFixture({count:6,concurrency:4,infer:async()=>{const i=inferred++;await gates[i].promise;return undefined;},
    recognition:async(a)=>{recognized=true;await recognition.promise;f.journal.checkpoint(a.id,{checkpoint:{completed:true}});}});
  try{
    const job=await f.analysis.start({...f.request,entryIds:f.entries.slice(0,5).map(e=>e.id)},randomUUID());
    await expect.poll(()=>inferred).toBe(4);
    const queued=f.journal.start({...f.request,mode:'manual',entryIds:[f.entries[5].id]},f.caps.fingerprint,randomUUID(),true);
    f.coordinator.wake();gates[0].resolve();await expect.poll(()=>recognized).toBe(true);expect(inferred).toBe(4);
    recognition.resolve();gates.forEach(g=>g.resolve());await f.waitForJob(queued.id);await f.waitForJob(job.id);expect(inferred).toBe(5);
    const recognitionAttempt=f.db.connection.prepare('SELECT started_at FROM analysis_attempts WHERE job_id=?').get(queued.id)!;
    expect(recognitionAttempt).toBeTruthy();
  }finally{gates.forEach(g=>g.resolve());recognition.resolve();}
});

it('blocks further admissions and keeps cleanup intents when a worker cannot be stopped',async()=>{
  const gate=deferred();let entered=0;
  const f=await coordinatorFixture({count:5,concurrency:4,infer:async(a)=>{
    entered++;f.journal.prepareWorker(a.id,'vision');await gate.promise;throw new StudioError(503,'worker_stop_unconfirmed');
  }});
  try{
    const job=await f.analysis.start(f.request,randomUUID());await expect.poll(()=>entered).toBe(4);
    const reserved=f.derived.capacity().reservedBytes;f.setBlocked(true);gate.resolve();await expect.poll(()=>f.coordinator.availability().ready).toBe(false);
    await expect.poll(()=>f.db.connection.prepare('SELECT COUNT(*) n FROM analysis_attempt_cleanup').get()?.n).toBe(4);
    expect(entered).toBe(4);expect(f.derived.capacity().reservedBytes).toBe(reserved);
    expect(f.journal.get(job.id)?.cleanupPending).toBe(true);
  }finally{gate.resolve();f.setBlocked(false);}
});

it('cleans a deleted superseded run without disturbing an active sibling image',async()=>{
  const gate=deferred();
  const f=await coordinatorFixture({count:3,concurrency:4,infer:async(a)=>{if(a.entryId===f.entries[2].id)await gate.promise;return undefined;}});
  const drafts=createMaskDrafts(f),lifecycle=createAnalysisLifecycle({...f,drafts,streams:{abortEntry:()=>Promise.resolve(),close:()=>Promise.resolve()}});
  registerCleanup(()=>lifecycle.close());
  try{
    const job=await f.analysis.start(f.request,randomUUID());
    await expect.poll(()=>f.db.connection.prepare('SELECT COUNT(*) n FROM analysis_machine_runs').get()?.n).toBe(2);
    const old=f.db.connection.prepare('SELECT id,prepared_id FROM analysis_machine_runs WHERE entry_id=?').get(f.entries[0].id)!;
    const next=await f.analysis.start({...f.request,entryIds:[f.entries[0].id]},randomUUID());await f.waitForJob(next.id);
    await lifecycle.deleteRun(f.entries[0].id,String(old.id),'crop_review',randomUUID());await lifecycle.sweep();
    expect(f.journal.get(job.id)?.cleanupPending).toBe(false);
    expect(f.db.connection.prepare('SELECT COUNT(*) n FROM analysis_active_attempts WHERE job_id=?').get(job.id)?.n).toBe(1);
    gate.resolve();await f.waitForJob(job.id);
    await lifecycle.sweep();expect(f.journal.get(job.id)?.cleanupPending).toBe(false);
    expect(f.db.connection.prepare('SELECT COUNT(*) n FROM derived_artifacts WHERE attempt_id IN(SELECT id FROM analysis_attempts WHERE job_id=? AND entry_id=?)').get(job.id,f.entries[0].id)?.n).toBe(0);
    expect(f.db.connection.prepare('SELECT COUNT(*) n FROM derived_refs WHERE prepared_id=?').get(old.prepared_id)?.n).toBe(0);
  }finally{gate.resolve();}
});

it.each(['complete','capacity'] as const)('expires only the affected job when permission ends during %s cleanup',async mode=>{
  const gate=deferred(),otherGate=deferred();let cleaning=false,otherEntered=false;
  const f=await coordinatorFixture({count:2,concurrency:4,infer:async(a)=>{if(a.entryId===f.entries[1].id){otherEntered=true;await otherGate.promise;}return undefined;}});
  const permit=f.authorizations.requirePermit(f.entries[0].id,'crop_review');
  f.authorizations.revoke(permit.grantId,{expectedRevision:1,purposes:['crop_review'],entryIds:[f.entries[1].id]},randomUUID());
  f.authorizations.grant({submissionId:f.request.submissionId,entryIds:[f.entries[1].id],purposes:['crop_review'],evidenceRef:'independent-current-grant',materialKind:'synthetic',expiresAt:null},randomUUID());
  const finish=f.derived.finishImage.bind(f.derived),reserve=f.derived.reserve.bind(f.derived);
  f.derived.finishImage=async owner=>{if(owner.entryId===f.entries[0].id){cleaning=true;await gate.promise;}await finish(owner);};
  if(mode==='capacity')f.derived.reserve=(owner,bytes)=>owner.entryId===f.entries[0].id?Promise.reject(new StudioError(507,'derived_quota_exceeded')):reserve(owner,bytes);
  try{
    const job=await f.analysis.start({...f.request,entryIds:[f.entries[0].id]},randomUUID());await expect.poll(()=>cleaning).toBe(true);
    const other=await f.analysis.start({...f.request,entryIds:[f.entries[1].id]},randomUUID());await expect.poll(()=>otherEntered).toBe(true);
    f.db.connection.prepare('UPDATE pilot_grants SET expires_at=? WHERE id=?').run(f.now()+1,permit.grantId);f.advance(2);gate.resolve();
    await f.waitForJob(job.id,'interrupted');expect(f.journal.get(job.id)?.reasonCode).toBe('purpose_ended');
    expect(f.coordinator.availability()).toEqual({ready:true,reasonCode:null});
    otherGate.resolve();await f.waitForJob(other.id);
  }finally{gate.resolve();otherGate.resolve();}
});

it('releases a deleted run to unblock a job waiting for derived space',async()=>{
  const gate=deferred();let fail=true;
  const f=await coordinatorFixture({count:2,concurrency:4,infer:async(a)=>{
    if(a.entryId===f.entries[1].id&&fail){await gate.promise;fail=false;throw new StudioError(507,'derived_quota_exceeded');}return undefined;
  }});
  const drafts=createMaskDrafts(f),lifecycle=createAnalysisLifecycle({...f,drafts,streams:{abortEntry:()=>Promise.resolve(),close:()=>Promise.resolve()}});
  registerCleanup(()=>lifecycle.close());
  try{
    const job=await f.analysis.start(f.request,randomUUID());
    await expect.poll(()=>f.db.connection.prepare('SELECT COUNT(*) n FROM analysis_machine_runs').get()?.n).toBe(1);
    const old=f.db.connection.prepare('SELECT id,prepared_id FROM analysis_machine_runs WHERE entry_id=?').get(f.entries[0].id)!;
    const next=await f.analysis.start({...f.request,entryIds:[f.entries[0].id]},randomUUID());await f.waitForJob(next.id);
    gate.resolve();await f.waitForJob(job.id,'waiting_capacity');
    const oldBytes=Number(f.db.connection.prepare("SELECT SUM(json_extract(a.metadata_json,'$.bytes')) n FROM derived_artifacts a JOIN analysis_attempts t ON t.id=a.attempt_id WHERE t.job_id=? AND t.entry_id=?").get(job.id,f.entries[0].id)?.n);
    f.config.derivedQuotaBytes=67108864+f.derived.capacity().chargedBytes-oldBytes;
    f.coordinator.wake();await expect.poll(()=>f.db.connection.prepare('SELECT COUNT(*) n FROM analysis_attempts WHERE job_id=? AND entry_id=?').get(job.id,f.entries[1].id)?.n).toBe(2);
    await f.waitForJob(job.id,'waiting_capacity');
    await lifecycle.deleteRun(f.entries[0].id,String(old.id),'crop_review',randomUUID());await lifecycle.sweep();
    expect(f.db.connection.prepare('SELECT COUNT(*) n FROM derived_artifacts WHERE attempt_id IN(SELECT id FROM analysis_attempts WHERE job_id=? AND entry_id=?)').get(job.id,f.entries[0].id)?.n).toBe(0);
    await f.waitForJob(job.id);expect(f.journal.get(job.id)?.cleanupPending).toBe(false);
  }finally{gate.resolve();}
});
