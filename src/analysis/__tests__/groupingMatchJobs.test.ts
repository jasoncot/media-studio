import {randomUUID} from 'node:crypto';
import {expect,it} from 'vitest';
import {groupingFixture,groupingModelDigest as modelDigest,groupingCandidate,groupingLimits} from './groupingFixtures';
import {createGroupingMatchJobs} from '../grouping/groupingMatchJobs';
import {registerCleanup} from '../../__tests__/fixtures';
async function fixture() {
  const f=await groupingFixture(),policy=f.policies.record(groupingCandidate,f.cases,[f.saved[0].id],groupingLimits);
  f.policies.approve(policy.id,0,'Synthetic archive validation',randomUUID());
  const jobs=createGroupingMatchJobs({db:f.db,automation:f.automation,policies:f.policies,now:f.now,batchSize:1});
  registerCleanup(()=>Promise.resolve(jobs.close()));
  return {...f,jobs,policy};
}
it('finishes bounded batches on the server and replays a completed start without duplicating the run',async()=>{
  const f=await fixture(),key=randomUUID(),job=f.jobs.enqueue(modelDigest,key)!;
  f.jobs.start();
  await expect.poll(()=>f.jobs.latest(modelDigest)?.state).toBe('complete');
  const completed=f.jobs.latest(modelDigest)!;
  expect(completed.pass).toBe(2);
  expect(Object.values(completed.counts).reduce((sum,n)=>sum+n,0)).toBe(3);
  expect(f.jobs.enqueue(modelDigest,key)?.id).toBe(job.id);
  expect(f.db.connection.prepare('SELECT COUNT(*) n FROM grouping_match_jobs').get()?.n).toBe(1);
  expect(f.automation.current(modelDigest).find(face=>face.id===f.saved[3].id)?.profileRef).toBe('model-a');
  expect(f.automation.current(modelDigest).find(face=>face.id===f.saved[2].id)).toMatchObject({automatic:true,profileRef:null,trusted:false});
});
it('recovers a persisted running cursor and completes the same job after restart',async()=>{
  const f=await fixture(),job=f.jobs.enqueue(modelDigest)!,first=f.automation.run(modelDigest,1);
  f.db.connection.prepare("UPDATE grouping_match_jobs SET state='running',cursor=?,counts_json=? WHERE id=?")
    .run(first.nextAfter,JSON.stringify({matched:1,review:0,newGroups:0,unchanged:0}),job.id);
  f.jobs.close();
  const restarted=createGroupingMatchJobs({db:f.db,automation:f.automation,policies:f.policies,now:f.now,batchSize:1});
  registerCleanup(()=>Promise.resolve(restarted.close()));restarted.start();
  await expect.poll(()=>restarted.latest(modelDigest)?.state).toBe('complete');
  expect(restarted.latest(modelDigest)?.id).toBe(job.id);
  expect(f.automation.current(modelDigest).find(face=>face.id===f.saved[3].id)?.profileRef).toBe('model-a');
});
it('starts a new feedback pass after a manual correction and never overwrites that correction',async()=>{
  const f=await fixture();f.jobs.start();
  await expect.poll(()=>f.jobs.latest(modelDigest)?.state).toBe('complete');
  const old=f.jobs.latest(modelDigest)!;
  f.memberships.review(f.saved[3].id,0,null,'detach',randomUUID());
  const next=f.jobs.enqueue(modelDigest)!;expect(next.id).not.toBe(old.id);
  await expect.poll(()=>f.jobs.latest(modelDigest)?.state).toBe('complete');
  expect(f.automation.current(modelDigest).find(face=>face.id===f.saved[3].id)?.profileRef).toBeNull();
});
it('stops queued work and cancels only jobs belonging to the disabled policy',async()=>{
  const f=await fixture();f.jobs.start();
  const job=f.jobs.latest(modelDigest)!;f.jobs.cancel(job.id);
  await new Promise<void>(resolve=>setImmediate(resolve));
  expect(f.jobs.latest(modelDigest)?.state).toBe('cancelled');
  expect(f.db.connection.prepare('SELECT COUNT(*) n FROM grouping_auto_memberships').get()?.n).toBe(0);
  f.jobs.enqueue(modelDigest);f.jobs.cancelPolicy(randomUUID());
  expect(f.jobs.latest(modelDigest)?.state).toBe('queued');
  f.policies.disable(f.policy.id);f.jobs.cancelPolicy(f.policy.id);
  expect(f.jobs.latest(modelDigest)?.state).toBe('cancelled');expect(f.jobs.enqueue(modelDigest)).toBeNull();
});
