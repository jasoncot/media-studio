import {randomUUID} from 'node:crypto';
import {expect,it} from 'vitest';
import {reviewFixture} from './reviewFixtures';
import {createGroupingEligibility} from '../grouping/groupingEligibility';
import {createGroupingStore} from '../grouping/groupingStore';
import {createRecognitionQueue} from '../grouping/recognitionQueue';
import {registerCleanup} from '../../__tests__/fixtures';
import {groupingModelDigest} from './groupingFixtures';
import {createRecognitionExecution} from '../grouping/recognitionExecution';
import {deferred} from './coordinatorFixtures';

async function fixture(faces=2) {
  const f=await reviewFixture(['crop_review'],1,faces);
  f.caps.recognition={available:true,reasonCode:null};
  const eligibility=createGroupingEligibility({db:f.db,now:f.now});
  eligibility.grantSubmission(f.original.job.submissionId,'release',randomUUID());
  const store=createGroupingStore({db:f.db,eligibility,reports:f.reports,now:f.now});
  const queue=createRecognitionQueue({...f,store,reports:f.reports,pollMs:10});
  registerCleanup(()=>queue.close());return {...f,queue,eligibility};
}

it('stays off until requested and queues only eligible analyzed images',async()=>{
  const f=await fixture();f.queue.start();
  expect((await f.queue.status()).enabled).toBe(false);
  const key=randomUUID();await f.queue.request(key);await f.queue.request(key);
  await expect.poll(()=>f.db.connection.prepare("SELECT count(*) n FROM analysis_jobs WHERE kind='evaluation'").get()?.n).toBe(1);
  const job=f.db.connection.prepare("SELECT settings_json FROM analysis_jobs WHERE kind='evaluation'").get();
  expect(JSON.parse(String(job?.settings_json))).toMatchObject({recognitionBackfill:true});
  await f.queue.stop();expect((await f.queue.status()).enabled).toBe(false);
});

it('skips images with no face without creating recognition jobs',async()=>{
  const f=await fixture(0);f.queue.start();await f.queue.request(randomUUID());
  await expect.poll(async()=>(await f.queue.status()).state).toBe('idle');
  expect(f.db.connection.prepare("SELECT count(*) n FROM analysis_jobs WHERE kind='evaluation'").get()?.n).toBe(0);
});

it('does not admit work when optional recognition runtime is unavailable',async()=>{
  const f=await fixture();f.caps.recognition={available:false,reasonCode:'recognition_model_unavailable'};
  f.queue.start();await expect(f.queue.request(randomUUID())).rejects.toThrow('recognition_model_unavailable');
  expect((await f.queue.status()).enabled).toBe(false);
});

it('skips completed faces and revisits corrected crops on a later pass',async()=>{
  const f=await fixture();
  const store=createGroupingStore({db:f.db,eligibility:f.eligibility,reports:f.reports,now:f.now});
  for(const face of f.proposals)store.recordReview(store.basis(f.entryId,face.id),groupingModelDigest,'face_not_redetected');
  f.queue.start();await f.queue.request(randomUUID());
  await expect.poll(async()=>(await f.queue.status()).state).toBe('idle');
  expect(f.db.connection.prepare("SELECT count(*) n FROM analysis_jobs WHERE kind='evaluation'").get()?.n).toBe(0);
  f.reviews.saveCrops(f.entryId,{expectedRevision:0,preparedId:f.preparedId,basisRunId:f.basisRunId,
    changes:[{regionId:null,proposalId:f.proposals[0].id,box:f.proposals[0].box,disposition:'accepted',profileRef:null}]},randomUUID());
  f.queue.wake();
  await expect.poll(()=>f.db.connection.prepare("SELECT count(*) n FROM analysis_jobs WHERE kind='evaluation'").get()?.n).toBe(1);
});

it('finishes extraction on the server and stops a revoked face before acknowledging invalidation',async()=>{
  const f=await reviewFixture(['crop_review'],1,2,(attempt,signal)=>execute(attempt,signal));
  f.caps.recognition={available:true,reasonCode:null};
  const eligibility=createGroupingEligibility({db:f.db,now:f.now});
  eligibility.grantSubmission(f.original.job.submissionId,'release',randomUUID());
  const store=createGroupingStore({db:f.db,eligibility,reports:f.reports,now:f.now});
  const entered=deferred();let block=false,aborted=false;
  const execute=createRecognitionExecution({db:f.db,journal:f.journal,store,reports:f.reports,originals:f.originals,
    workers:{prepare:f.workers.prepare.bind(f.workers),recognize:async(_attempt,_basis,_rgb,signal)=>{
      if(block){entered.resolve();await new Promise<void>(resolve=>signal.addEventListener('abort',()=>{aborted=true;resolve();},{once:true}));signal.throwIfAborted();}
      return {status:'review',reason:'face_not_redetected'};
    }},onExtracted:()=>undefined});
  const queue=createRecognitionQueue({...f,store,pollMs:10});registerCleanup(()=>queue.close());queue.start();
  await queue.request(randomUUID());await expect.poll(async()=>(await queue.status()).state).toBe('idle');
  expect((await queue.status()).needsReview).toBe(2);
  const firstJobs=f.db.connection.prepare("SELECT count(*) n FROM analysis_jobs WHERE kind='evaluation'").get()?.n;
  await queue.request(randomUUID());await expect.poll(async()=>(await queue.status()).state).toBe('idle');
  expect(f.db.connection.prepare("SELECT count(*) n FROM analysis_jobs WHERE kind='evaluation'").get()?.n).toBe(firstJobs);
  block=true;
  f.reviews.saveCrops(f.entryId,{expectedRevision:0,preparedId:f.preparedId,basisRunId:f.basisRunId,
    changes:[{regionId:null,proposalId:f.proposals[0].id,box:f.proposals[0].box,disposition:'accepted',profileRef:null}]},randomUUID());
  queue.wake();await entered.promise;
  eligibility.revoke(f.entryId);await queue.invalidate(f.entryId);
  expect(aborted).toBe(true);
  expect((await queue.status()).needsReview).toBe(0);
  expect(f.journal.workers().every(worker=>worker.state==='stopped')).toBe(true);
});

it('rescans a cancelled shard instead of skipping its unfinished images',async()=>{
  const f=await fixture(),job=f.journal.start({...f.request,mode:'manual'},f.caps.fingerprint,randomUUID(),true);
  await f.coordinator.cancel(job.id);
  const seq=f.db.connection.prepare('SELECT rowid seq FROM import_entries WHERE id=?').get(f.entryId)?.seq;
  f.db.connection.prepare("UPDATE grouping_recognition_queue SET enabled=1,state='queued',job_id=?,pending_cursor=?,pending_checked=1,rerun=0 WHERE id=1").run(job.id,Number(seq));
  f.queue.start();
  await expect.poll(()=>f.db.connection.prepare("SELECT count(*) n FROM analysis_jobs WHERE kind='evaluation'").get()?.n).toBe(2);
});

it('excludes expired crop permissions from recognition progress counts',async()=>{
  const f=await fixture(),store=createGroupingStore({db:f.db,eligibility:f.eligibility,reports:f.reports,now:f.now});
  store.recordReview(store.basis(f.entryId,f.proposals[0].id),groupingModelDigest,'face_not_redetected');
  expect((await f.queue.status()).needsReview).toBe(1);
  const permit=f.authorizations.requirePermit(f.entryId,'crop_review');
  f.db.connection.prepare('UPDATE pilot_grants SET expires_at=? WHERE id=?').run(f.now()+1,permit.grantId);
  f.advance(2);
  expect((await f.queue.status()).needsReview).toBe(0);
});
