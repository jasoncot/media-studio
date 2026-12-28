import {randomUUID} from 'node:crypto';
import {expect,it} from 'vitest';
import {reviewFixture} from './reviewFixtures';
import {createGroupingEligibility} from '../grouping/groupingEligibility';
import {createGroupingStore} from '../grouping/groupingStore';
import {createRecognitionExecution} from '../grouping/recognitionExecution';
import {admitRecognitionEvaluation} from '../grouping/groupingBackfill';
import pins from '../../../runtime/models.lock.json';
import {deferred} from './coordinatorFixtures';
import type {RecognitionResult} from '../grouping/groupingWorker';

it('extracts current eligible faces without replacing image analysis or saved reviews',async()=>{
  const f=await reviewFixture(),eligibility=createGroupingEligibility({db:f.db,now:f.now});
  eligibility.grantSubmission(f.original.job.submissionId,'release',randomUUID());
  const store=createGroupingStore({db:f.db,eligibility,reports:f.reports,now:f.now});
  f.reviews.saveCrops(f.entryId,{expectedRevision:0,preparedId:f.preparedId,basisRunId:f.basisRunId,
    changes:f.proposals.map(face=>({regionId:null,proposalId:face.id,box:face.box,disposition:'accepted',profileRef:null}))},randomUUID());
  const before=f.report(),{job,attempt}=admitRecognitionEvaluation(f.db,f.journal,f.original.job.submissionId,f.entryId,f.caps.fingerprint);
  await f.derived.reserve({jobId:job.id,attemptId:attempt.id,entryId:f.entryId},67108864);
  let extracted=0;
  const execute=createRecognitionExecution({db:f.db,journal:f.journal,store,reports:f.reports,originals:f.originals,
    workers:{prepare:f.workers.prepare.bind(f.workers),recognize:()=>Promise.resolve({status:'embedded',observation:{modelDigest:pins.sface.sha256,
      workerFingerprint:f.caps.fingerprint,embedding:[1,...Array<number>(127).fill(0)],
      quality:{faceWidth:100,faceHeight:100,sharpness:50,clipped:false,detectorScore:.99}}})},onExtracted:()=>{extracted++;}});
  await execute(attempt,new AbortController().signal);
  expect(store.references(pins.sface.sha256)).toHaveLength(2);
  expect(extracted).toBe(1);
  expect(f.report()).toMatchObject({review:before.review,machine:before.machine,prepared:before.prepared,history:before.history});
  expect(f.journal.attempt(attempt.id).remainingImageMs).toBe(120000);
  expect(f.db.connection.prepare('SELECT count(*) n FROM prepared_images WHERE entry_id=?').get(f.entryId)?.n).toBe(1);
  await execute(attempt,new AbortController().signal);
  expect(extracted).toBe(1);
  await f.coordinator.cancel(job.id);
});

it('keeps detector and recognition image budgets separate',async()=>{
  const f=await reviewFixture();
  f.db.connection.prepare('UPDATE analysis_entry_checkpoints SET elapsed_ms=120000 WHERE entry_id=? AND fingerprint=?').run(f.entryId,f.caps.fingerprint);
  const {job,attempt}=admitRecognitionEvaluation(f.db,f.journal,f.original.job.submissionId,f.entryId,f.caps.fingerprint);
  expect(attempt.remainingImageMs).toBe(120000);
  const run=f.journal.prepareWorker(attempt.id,'vision');
  f.journal.updateWorker(run.id,{state:'running'});f.advance(1500);f.journal.updateWorker(run.id,{state:'stopped'});
  expect(f.journal.attempt(attempt.id).remainingImageMs).toBe(118500);
  expect(f.db.connection.prepare('SELECT elapsed_ms FROM analysis_entry_checkpoints WHERE entry_id=? AND fingerprint=?').get(f.entryId,f.caps.fingerprint)?.elapsed_ms).toBe(120000);
  await f.coordinator.cancel(job.id);
});

it.each(['embedded','review'] as const)('rejects a late %s result after signal abort or lease loss',async status=>{
  for(const ended of ['abort','lease'] as const){
    const f=await reviewFixture(),eligibility=createGroupingEligibility({db:f.db,now:f.now});
    eligibility.grantSubmission(f.original.job.submissionId,'release',randomUUID());
    const store=createGroupingStore({db:f.db,eligibility,reports:f.reports,now:f.now});
    const {job,attempt}=admitRecognitionEvaluation(f.db,f.journal,f.original.job.submissionId,f.entryId,f.caps.fingerprint);
    await f.derived.reserve({jobId:job.id,attemptId:attempt.id,entryId:f.entryId},67108864);
    const entered=deferred(),gate=deferred(),controller=new AbortController();let extracted=0;
    const result:RecognitionResult=status==='review'?{status:'review',reason:'face_not_redetected'}:{status:'embedded',observation:{modelDigest:pins.sface.sha256,
      workerFingerprint:f.caps.fingerprint,embedding:[1,...Array<number>(127).fill(0)],quality:{faceWidth:100,faceHeight:100,sharpness:50,clipped:false,detectorScore:.99}}};
    const execute=createRecognitionExecution({db:f.db,journal:f.journal,store,reports:f.reports,originals:f.originals,
      workers:{prepare:f.workers.prepare.bind(f.workers),recognize:async()=>{entered.resolve();await gate.promise;return result;}},onExtracted:()=>{extracted++;}});
    const running=execute(attempt,controller.signal),rejected=expect(running).rejects.toThrow();
    try{
      await entered.promise;if(ended==='abort')controller.abort(new Error('cancelled'));else f.db.connection.prepare("UPDATE analysis_jobs SET state='interrupted' WHERE id=?").run(job.id);
      gate.resolve();await rejected;
      expect(f.db.connection.prepare('SELECT COUNT(*) n FROM grouping_embeddings').get()?.n).toBe(0);
      expect(f.db.connection.prepare('SELECT COUNT(*) n FROM grouping_abstentions').get()?.n).toBe(0);expect(extracted).toBe(0);
    }finally{gate.resolve();await running.catch(()=>undefined);await f.coordinator.cancel(job.id);}
  }
});
