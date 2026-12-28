import {randomUUID} from 'node:crypto';
import {expect,it} from 'vitest';
import {coordinatorFixture} from './coordinatorFixtures';
import {createAnalysisJournal} from '../analysisJournal';

async function fixture(count=5) {
  const f=await coordinatorFixture({count,recover:false});
  const journal=createAnalysisJournal({db:f.db,authorizations:f.authorizations,now:f.now,concurrency:4});
  return {...f,journal};
}

it('claims four different images, holds a fifth, and frees only the completed image slot',async()=>{
  const f=await fixture(),job=f.journal.start(f.request,f.caps.fingerprint,randomUUID());
  const attempts=Array.from({length:4},()=>f.journal.claimNext(job.id)!);
  expect(attempts.every(Boolean)).toBe(true);
  expect(new Set(attempts.map(a=>a.entryId)).size).toBe(4);
  expect(f.journal.claimNext(job.id)).toBeNull();
  for(const a of attempts)expect(f.journal.isActiveAttempt(a.id)).toBe(true);
  f.journal.checkpoint(attempts[0].id,{workState:'complete'});
  expect(f.journal.isActiveAttempt(attempts[0].id)).toBe(false);
  const next=f.journal.claimNext(job.id)!;expect(next).not.toBeNull();
  expect(attempts.some(a=>a.entryId===next.entryId)).toBe(false);
  for(const a of attempts.slice(1))expect(f.journal.attempt(a.id).entryId).toBe(a.entryId);
});

it('never claims the same image twice across jobs and skips that busy entry',async()=>{
  const f=await fixture(2),[one,two]=f.entries;
  const first=f.journal.start({...f.request,entryIds:[one.id]},f.caps.fingerprint,randomUUID());
  const a=f.journal.claimNext(first.id)!;
  const second=f.journal.start(f.request,f.caps.fingerprint,randomUUID());
  const b=f.journal.claimNext(second.id)!;expect(b.entryId).toBe(two.id);
  expect(f.journal.claimNext(second.id)).toBeNull();
  f.journal.checkpoint(a.id,{workState:'complete'});
  expect(f.journal.claimNext(second.id)?.entryId).toBe(one.id);
});

it('allows independent native stages while keeping each attempt exclusive',async()=>{
  const f=await fixture(2),job=f.journal.start(f.request,f.caps.fingerprint,randomUUID());
  const a=f.journal.claimNext(job.id)!,b=f.journal.claimNext(job.id)!;
  const first=f.journal.prepareWorker(a.id,'prepare'),second=f.journal.prepareWorker(b.id,'vision');
  expect(f.journal.workers(job.id,true)).toHaveLength(2);
  expect(()=>f.journal.prepareWorker(a.id,'vision')).toThrow('analysis_worker_active');
  f.journal.updateWorker(first.id,{state:'stopped'});
  expect(f.journal.getWorker(second.id)?.state).toBe('prepared');
  expect(f.journal.attempt(b.id).entryId).toBe(b.entryId);
});

it('publishes and cleans one image while a sibling retains its worker, inputs and reservation',async()=>{
  const f=await fixture(2),job=f.journal.start(f.request,f.caps.fingerprint,randomUUID());
  const a=f.journal.claimNext(job.id)!,b=f.journal.claimNext(job.id)!;
  const owner=(attempt:typeof a)=>({jobId:attempt.jobId,attemptId:attempt.id,entryId:attempt.entryId});
  await f.derived.reserve(owner(a),67108864);await f.derived.reserve(owner(b),67108864);
  await f.originals.withRetainedInput(a.entryId,{kind:'analysis',id:a.id},async source=>{
    const prepared=await f.workers.prepare(a,source,new AbortController().signal);
    await f.originals.withRetainedInput(b.entryId,{kind:'analysis',id:b.id},async()=>{
      const run=f.journal.prepareWorker(b.id,'prepare');
      await f.derived.publish(owner(a),prepared.generation.uses);
      f.journal.checkpoint(a.id,{workState:'complete'});
      await f.derived.finishImage(owner(a));
      expect(f.journal.getWorker(run.id)?.state).toBe('prepared');
      expect(f.db.connection.prepare('SELECT 1 FROM derived_reservations WHERE attempt_id=?').get(b.id)).toBeTruthy();
      expect(f.db.connection.prepare('SELECT 1 FROM source_pins WHERE owner_id=?').get(b.id)).toBeTruthy();
      expect(f.journal.isActiveAttempt(b.id)).toBe(true);
      f.journal.updateWorker(run.id,{state:'stopped'});
    });
  });
});

it('reserves aggregate job time and releases unused allocation without increasing a running worker budget',async()=>{
  const f=await fixture(2),job=f.journal.start(f.request,f.caps.fingerprint,randomUUID());
  const a=f.journal.claimNext(job.id)!,b=f.journal.claimNext(job.id)!;
  f.db.connection.prepare('UPDATE analysis_jobs SET elapsed_ms=3590000 WHERE id=?').run(job.id);
  const first=f.journal.prepareWorker(a.id,'vision');expect(first.budgetMs).toBe(10000);
  expect(()=>f.journal.prepareWorker(b.id,'vision')).toThrow('analysis_budget_waiting');
  f.journal.updateWorker(first.id,{state:'running'});f.advance(1000);f.journal.updateWorker(first.id,{state:'stopped'});
  const second=f.journal.prepareWorker(b.id,'vision');expect(second.budgetMs).toBe(9000);
  expect(()=>f.journal.prepareWorker(a.id,'prepare')).toThrow('analysis_budget_waiting');
  const reserved=Number(f.db.connection.prepare("SELECT SUM(allocated_ms) n FROM analysis_worker_runs WHERE job_id=? AND state!='stopped'").get(job.id)?.n);
  expect(f.journal.get(job.id)!.elapsedMs+reserved).toBe(3600000);
  f.journal.updateWorker(second.id,{state:'running'});f.advance(500);f.journal.updateWorker(second.id,{state:'stopped'});
  expect(f.journal.get(job.id)?.elapsedMs).toBe(3591500);
  expect(f.journal.prepareWorker(a.id,'prepare').budgetMs).toBe(8500);
});
