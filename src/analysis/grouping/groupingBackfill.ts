import { randomUUID } from 'node:crypto';
import type { StudioConfig } from '../../config';
export { parseStudioConfig } from '../../config';
import { StudioError } from '../../errors';
import { openStudioDatabase } from '../../storage/database';
import { openOriginalStore } from '../../originals/originalStore';
import { openDerivedStore } from '../../derived/derivedStore';
import { createPilotAuthorizations } from '../pilotAuthorizations';
import { createAnalysisJournal } from '../analysisJournal';
import { createAnalysisReports } from '../analysisReports';
import { createLinuxAnalysisRunner } from '../linuxAnalysisRunner';
import { createMeasuredEvaluationRunner } from '../evaluationRunner';
import { createDerivativeWorkers } from '../derivativeWorkers';
import { createGroupingEligibility } from './groupingEligibility';
import { createGroupingStore } from './groupingStore';
import { authorizeRecognitionRequest, recognizeAppearance } from './groupingWorker';
import pins from '../../../runtime/models.lock.json';
import { readAnalysisRuntime } from '../runtimeInventory';
import type { StudioDatabase } from '../../storage/storageTypes';
import type { AnalysisJournal } from '../analysisTypes';
import { createGroupingProposals, type GroupingCandidate } from './groupingProposals';
import { createGroupingPolicies, type CandidateSettings, type EvaluationCase, type EvaluationLimits } from './groupingPolicies';

export async function recordStoredEvaluation(config:StudioConfig,input:{candidate:CandidateSettings;cases:EvaluationCase[];referenceIds:string[];limits:EvaluationLimits}) {
  const db=await openStudioDatabase(config),now=Date.now;
  try {
    const authorizations=createPilotAuthorizations({db,now}),eligibility=createGroupingEligibility({db,now});
    const reports=createAnalysisReports({db,authorizations,now}),store=createGroupingStore({db,eligibility,reports,now});
    return createGroupingPolicies({db,store,now}).record(input.candidate,input.cases,input.referenceIds,input.limits);
  }finally{await db.close();}
}

/** Produces review suggestions on a copy; never applies candidate policy automatically. */
export async function suggestStoredFaces(config:StudioConfig,candidate:GroupingCandidate) {
  const db=await openStudioDatabase(config),now=Date.now;
  try {
    const authorizations=createPilotAuthorizations({db,now}),eligibility=createGroupingEligibility({db,now});
    const reports=createAnalysisReports({db,authorizations,now}),store=createGroupingStore({db,eligibility,reports,now});
    const proposals=createGroupingProposals({db,store,now}),counts={match:0,review:0,new_group:0};
    for(const face of store.references(candidate.modelDigest)) {
      if(face.trusted && face.profileRef)continue;
      const suggestion=proposals.assess(face.id,candidate);counts[suggestion.decision.kind]++;
    }
    return {...counts,automationApplied:false};
  } finally {await db.close();}
}

export function admitRecognitionEvaluation(db:StudioDatabase,journal:AnalysisJournal,submissionId:string,entryId:string,fingerprint:string) {
  const c=db.connection;
  const job=journal.start({submissionId,entryIds:[entryId],purposes:['crop_review'],mode:'manual'},fingerprint,randomUUID());
  c.prepare("UPDATE analysis_jobs SET kind='evaluation' WHERE id=?").run(job.id);
  try {
    const attempt=journal.claimNext();
    if(!attempt || attempt.jobId!==job.id) throw new StudioError(409,'grouping_queue_conflict');
    return {job,attempt};
  } catch(error) {
    c.prepare("UPDATE analysis_work_items SET state='failed',reason_code='grouping_admission_failed' WHERE job_id=?").run(job.id);
    c.prepare("UPDATE analysis_jobs SET state='completed_with_issues',reason_code='grouping_admission_failed',active_attempt_id=NULL WHERE id=?").run(job.id);
    throw error;
  }
}

/** Offline evaluation on an explicitly selected archive copy. Never starts the
 * application coordinator or changes crop reviews. Ownership excludes a live server. */
export async function backfillRecognition(config:StudioConfig,limit:number,signal:AbortSignal,
  progress:(value:{completed:number;embedded:number;review:number;failed:number})=>void) {
  if (!Number.isSafeInteger(limit) || limit<1 || limit>1000) throw new StudioError(400,'invalid_grouping_limit');
  const db=await openStudioDatabase(config),now=Date.now,c=db.connection;
  let originals:Awaited<ReturnType<typeof openOriginalStore>>|undefined;
  let derived:Awaited<ReturnType<typeof openDerivedStore>>|undefined;
  const authorizations=createPilotAuthorizations({db,now}),journal=createAnalysisJournal({db,authorizations,now});
  const reports=createAnalysisReports({db,authorizations,now}),eligibility=createGroupingEligibility({db,now});
  const store=createGroupingStore({db,eligibility,reports,now});
  const native=createLinuxAnalysisRunner({config,journal,now,authorizeRecognition:(entry,payload)=>authorizeRecognitionRequest(store,entry,payload)});
  const measured=createMeasuredEvaluationRunner(native,journal),runner=measured.runner;
  const counts={completed:0,embedded:0,review:0,failed:0};
  const initialWorkers=new Set(journal.workers().map(worker=>worker.id));
  try {
    if(c.prepare("SELECT 1 FROM analysis_jobs WHERE state IN ('queued','waiting_capacity','processing','publishing','cancel_requested') OR cleanup_pending=1").get() ||
      c.prepare("SELECT 1 FROM import_worker_runs WHERE state!='stopped' UNION ALL SELECT 1 FROM analysis_worker_runs WHERE state!='stopped' LIMIT 1").get() ||
      c.prepare("SELECT 1 FROM analysis_invalidations WHERE state='pending' UNION ALL SELECT 1 FROM media_withdrawals WHERE state='pending' LIMIT 1").get() ||
      c.prepare('SELECT 1 FROM source_pins UNION ALL SELECT 1 FROM derived_job_pins UNION ALL SELECT 1 FROM derived_read_pins LIMIT 1').get())
      throw new StudioError(409,'grouping_workspace_requires_recovery');
    const caps=await runner.capabilities(),inventory=await readAnalysisRuntime(config.analysisRuntimeDirectory);
    if(!inventory.availability.sface.available) throw new StudioError(503,'recognition_model_unavailable');
    if(!caps.stages.prepare.available || !caps.stages.face.available) throw new StudioError(503,'grouping_runtime_unavailable');
    originals=await openOriginalStore({config,db,now});
    derived=await openDerivedStore({config,db,authorizations,now});
    const workers=createDerivativeWorkers({runner,journal,originals,derived,authorizations});
    const rows=c.prepare(`SELECT DISTINCT g.entry_id,j.submission_id FROM grouping_grants g
      JOIN media_refs m ON m.entry_id=g.entry_id JOIN import_jobs j ON j.id=m.job_id
      WHERE g.state='active' AND m.kind='image' ORDER BY g.entry_id`).all();
    const completed=new Set(store.completed(pins.sface.sha256));
    const began=now();
    for(const row of rows) {
      signal.throwIfAborted();
      if(counts.completed>=limit || now()-began>=3_600_000) break;
      const entryId=String(row.entry_id),report=reports.entry(entryId,'crop_review');
      if(report.status!=='available' || !report.machine || !report.prepared) continue;
      const bases=report.machine.faceRegions.flatMap(face=>{
        if(completed.has(`${entryId}:${face.id}`))return [];
        try { return [store.basis(entryId,face.id)]; }
        catch(error) {if(error instanceof StudioError && ['grouping_not_authorized','grouping_face_excluded'].includes(error.code))return [];throw error;}
      });
      if(!bases.length) continue;
      const {job,attempt}=admitRecognitionEvaluation(db,journal,String(row.submission_id),entryId,caps.fingerprint);
      const owner={jobId:job.id,attemptId:attempt.id,entryId};
      let failed=false;
      async function finish():Promise<void> {
        const stopped=await runner.recover(journal.workers(job.id));
        if(stopped.blockedRunIds.length) throw new StudioError(503,'worker_stop_unconfirmed');
        await derived!.finishImage(owner);
        journal.checkpoint(attempt.id,{workState:failed?'failed':'complete',jobState:failed?'completed_with_issues':'completed',cleanupPending:false});
      }
      try {
        await derived.reserve(owner,67_108_864);
        const prepared=await originals.withRetainedInput(entryId,{kind:'analysis',id:attempt.id},source=>workers.prepare(attempt,source,signal));
        const expected=bases[0];
        if(prepared.prepared.uprightWidth!==expected.uprightWidth || prepared.prepared.uprightHeight!==expected.uprightHeight ||
          prepared.prepared.analysisWidth!==expected.analysisWidth || prepared.prepared.analysisHeight!==expected.analysisHeight)
          throw new StudioError(409,'grouping_basis_changed');
        for(const basis of bases) {
          if(counts.completed>=limit)break;
          signal.throwIfAborted();
          const result=await recognizeAppearance({store,journal,runner,derived},attempt,basis,prepared.rgbArtifactId,signal);
          if(result.status==='embedded') {store.save(basis,result.observation);counts.embedded++;}
          else {store.recordReview(basis,pins.sface.sha256,result.reason);counts.review++;}
          counts.completed++;progress({...counts});
        }
      } catch(error) {
        failed=true;counts.failed++;progress({...counts});
        if(signal.aborted || error instanceof StudioError && ['worker_stop_unconfirmed','recognition_model_unavailable'].includes(error.code))throw error;
      } finally {
        await finish();
      }
    }
    return {...counts,runtimeFingerprint:caps.fingerprint,automationEnabled:false as const};
  } finally {
    try {await runner.recover(journal.workers().filter(worker=>!initialWorkers.has(worker.id)));}
    finally {try {await derived?.close();} finally {try {await originals?.close();} finally {await db.close();}}}
  }
}
