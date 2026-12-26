import { randomUUID } from 'node:crypto';
import { describe,expect,it } from 'vitest';
import { StudioError } from '../../errors';
import { coordinatorFixture } from './coordinatorFixtures';
import { metadata } from '../../originals/__tests__/fixtures';
describe('durable import attempts',()=>{
  it('confirmed worker stop persists execution without charging a later outage',async()=>{
    const f=await coordinatorFixture();const attempt=f.journal.claimNext('test-v1')!;
    const run=f.journal.prepareWorker(attempt.id,'archive',null);f.advance(1000);f.journal.transition(f.job.id,attempt.id,['hashing'],{elapsedMs:1000});f.journal.updateWorker(run.id,{state:'stopped'});
    f.advance(7_200_000);await f.coordinator.recover();
    expect(f.journal.get(f.job.id)).toMatchObject({state:'interrupted',elapsedMs:1000});
    await expect(f.coordinator.retry(f.job.id,randomUUID())).resolves.toHaveProperty('id',f.job.id);
    await f.wait(['completed_with_issues']);
  });
  it('worker stop checkpoints execution atomically and replay cannot charge downtime',async()=>{
    const f=await coordinatorFixture();const attempt=f.journal.claimNext('test-v1')!;const run=f.journal.prepareWorker(attempt.id,'archive',null);
    f.advance(1000);f.journal.updateWorker(run.id,{state:'stopped'});expect(f.journal.get(f.job.id)?.elapsedMs).toBe(1000);
    f.advance(7_200_000);f.journal.updateWorker(run.id,{state:'stopped'});expect(f.journal.get(f.job.id)?.elapsedMs).toBe(1000);
  });
  it('records long worker runs without blocking retry',async()=>{
    const f=await coordinatorFixture();const attempt=f.journal.claimNext('test-v1')!;
    f.journal.prepareWorker(attempt.id,'archive',null);f.advance(7_200_000);await f.coordinator.recover();
    expect(f.journal.get(f.job.id)?.elapsedMs).toBe(7_200_000);
    expect(f.journal.listWorkers(f.job.id).every(run=>run.state==='stopped')).toBe(true);
    await expect(f.coordinator.retry(f.job.id,randomUUID())).resolves.toHaveProperty('id',f.job.id);
    await f.wait(['completed_with_issues']);
  });
  it('recoveryReusesValidatedCheckpoints',async()=>{
    const f=await coordinatorFixture([{name:'first.jpg',bytes:Buffer.from('ffd8ff616263','hex')},{name:'second.jpg',bytes:Buffer.from('ffd8ff646566','hex')}]);let failed=false;
    f.images.validate=(_attempt,entry)=>{if(entry.ordinal===2){failed=true;return Promise.reject(new StudioError(503,'worker_isolation_unavailable'));}return Promise.resolve({ok:true,metadata});};
    f.coordinator.wake();expect((await f.wait(['interrupted'])).retryCount).toBe(2);expect(failed).toBe(true);const first=f.journal.entries(f.job.id)[0];expect((await f.originals.getCandidate(first.id))?.state).toBe('validated');
    f.images.validate=(_attempt,entry)=>entry.ordinal===1?Promise.reject(new Error('validated image must not be decoded again')):Promise.resolve({ok:true,metadata});
    await f.coordinator.retry(f.job.id,randomUUID());const result=await f.wait(['completed']);expect(result.counts.importedImages).toBe(2);expect(result.retryCount).toBe(2);expect(f.journal.entries(f.job.id)[0].id).toBe(first.id);
  });
  it('recovery resumes a durably requested cancellation',async()=>{
    const f=await coordinatorFixture();f.journal.transition(f.job.id,null,['queued'],{state:'cancel_requested',cleanupPending:true});
    await f.coordinator.recover();expect(f.journal.get(f.job.id)).toMatchObject({state:'cancelled',cleanupPending:false});expect(f.db.connection.prepare('SELECT * FROM archive_leases').all()).toEqual([]);
  });
  it('incomplete worker inventory is never reported as accounted',async()=>{
    const f=await coordinatorFixture();f.archives.inventory=()=>Promise.resolve({headers:[],inventoryComplete:false,fatalReason:'worker_interrupted'});f.coordinator.wake();
    const report=await f.wait(['interrupted']);expect(report.inventoryComplete).toBe(false);expect(report.retryCount).toBe(2);expect(f.db.connection.prepare('SELECT * FROM media_refs').all()).toEqual([]);
  });
  it('resumes a legacy time-limited import without resetting retry history',async()=>{
    const f=await coordinatorFixture();const attempt=f.journal.claimNext('test-v1')!;f.journal.transition(f.job.id,attempt.id,['hashing'],{state:'interrupted',activeAttemptId:null,elapsedMs:3_600_000,retryCount:2,reasonCode:'import_time_limit'});
    await expect(f.coordinator.retry(f.job.id,randomUUID())).resolves.toMatchObject({state:'queued',elapsedMs:3_600_000});
    expect(await f.wait(['completed_with_issues'])).toMatchObject({retryCount:2});
  });
  it('finishes after multiple hours and rejects only the timed-out image', async () => {
    const f = await coordinatorFixture();
    f.images.validate = (_attempt, entry) => {
      f.advance(3_700_000);
      return Promise.resolve(entry.ordinal === 1 ? { ok:false, reasonCode:'image_time_limit' } : { ok:true, metadata });
    };
    f.coordinator.wake();
    const job = await f.wait(['completed_with_issues']);
    expect(job.elapsedMs).toBeGreaterThanOrEqual(7_400_000);
    expect(job.counts).toMatchObject({ importedImages:1, rejected:1, ignored:1 });
    expect(f.journal.entries(job.id)[0]).toMatchObject({ outcome:'rejected', reasonCode:'image_time_limit' });
  });
  it('blocked stale worker recovery retains the source lease',async()=>{
    const f=await coordinatorFixture();const attempt=f.journal.claimNext('test-v1')!;const run=f.journal.prepareWorker(attempt.id,'archive',null);
    f.runner.recover=()=>Promise.resolve({stoppedRunIds:[],blockedRunIds:[run.id]});
    await f.coordinator.recover();expect(f.coordinator.availability().available).toBe(false);expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM archive_leases').get()?.n).toBe(1);
  });
});
