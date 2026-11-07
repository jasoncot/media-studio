import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readFile, realpath } from 'node:fs/promises';
import { dirname, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { StudioConfig } from '../config';
import { parseStudioConfig } from '../config';
import { StudioError } from '../errors';
import { openStudioDatabase } from '../storage/database';
import { openOriginalStore } from '../originals/originalStore';
import { openDerivedStore } from '../derived/derivedStore';
import { createPilotAuthorizations } from './pilotAuthorizations';
import { createAnalysisJournal } from './analysisJournal';
import { createLinuxAnalysisRunner } from './linuxAnalysisRunner';
import { createDerivativeWorkers } from './derivativeWorkers';
import { createAnalysisWorkers } from './analysisWorkers';
import { compareBlazeFace } from './evaluationFaces';
import { createMeasuredEvaluationRunner } from './evaluationRunner';
import { authorizeEvaluationSample, evaluateDetections, evaluateMask, readEvaluationManifest } from './evaluation';
import { readAnalysisRuntime } from './runtimeInventory';
import type { EvaluationManifest, ScoredDetection } from './evaluationTypes';
import type { MachineRun, PreparedImage, RegionProposal } from '../../shared/analysisDtos';
import { defaultCrop } from '../../shared/geometry';
import type { CropReviewSnapshot } from './renderExecution';

const digest=(value:Uint8Array|string):string=>createHash('sha256').update(value).digest('hex');
async function privateInput(path:string,limit:number):Promise<Buffer>{const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);try{const stat=await file.stat();if(!stat.isFile()||stat.nlink!==1||stat.size>limit)throw new StudioError(400,'invalid_evaluation_file');const bytes=await file.readFile();if(bytes.length!==stat.size)throw new StudioError(400,'evaluation_file_changed');return bytes;}finally{await file.close();}}
function scored(regions:RegionProposal[],role:string):ScoredDetection[]{return regions.map((region,index)=>({id:`${role}:${index}`,box:region.box,score:region.score}));}

export async function runEvaluation(config:StudioConfig,manifest:EvaluationManifest,annotationDirectory:string):Promise<Record<string,unknown>> {
  const began=performance.now(),db=await openStudioDatabase(config),now=Date.now;
  let originals:Awaited<ReturnType<typeof openOriginalStore>>|undefined,derived:Awaited<ReturnType<typeof openDerivedStore>>|undefined;
  const authorizations=createPilotAuthorizations({db,now}),journal=createAnalysisJournal({db,authorizations,now}),native=createLinuxAnalysisRunner({config,journal,now}),measured=createMeasuredEvaluationRunner(native,journal),runner=measured.runner;
  const initialWorkers=new Set(db.connection.prepare('SELECT id FROM analysis_worker_runs').all().map(row=>String(row.id)));
  try {
    if(manifest.studioId!==db.studioId)throw new StudioError(403,'evaluation_studio_mismatch');
    // Offline evaluation owns the same SQLite writer lock. Recovery is performed by the service, never silently by this tool.
    const c=db.connection;
    if(c.prepare("SELECT 1 FROM import_jobs WHERE state NOT IN ('completed','completed_with_issues','rejected','cancelled','withdrawn') OR cleanup_pending=1").get()||c.prepare("SELECT 1 FROM analysis_jobs WHERE state NOT IN ('completed','completed_with_issues','cancelled','withdrawn') OR cleanup_pending=1").get()||c.prepare("SELECT 1 FROM import_worker_runs WHERE state!='stopped' UNION ALL SELECT 1 FROM analysis_worker_runs WHERE state!='stopped' LIMIT 1").get()||c.prepare("SELECT 1 FROM analysis_invalidations WHERE state='pending' UNION ALL SELECT 1 FROM media_withdrawals WHERE state='pending' LIMIT 1").get()||c.prepare('SELECT 1 FROM source_pins UNION ALL SELECT 1 FROM derived_job_pins UNION ALL SELECT 1 FROM derived_read_pins LIMIT 1').get())throw new StudioError(409,'evaluation_workspace_requires_recovery');
    for(const sample of manifest.samples){authorizeEvaluationSample(authorizations,sample);if(!c.prepare('SELECT 1 FROM media_refs r JOIN import_jobs j ON j.id=r.job_id WHERE r.entry_id=? AND j.submission_id=?').get(sample.entryId,sample.submissionId))throw new StudioError(403,'evaluation_scope_changed');}
    const caps=await runner.capabilities(),inventory=await readAnalysisRuntime(config.analysisRuntimeDirectory);
    if(!inventory.runtime.available||!inventory.availability.blazeface.available)throw new StudioError(503,'evaluation_runtime_unavailable');
    for(const sample of manifest.samples)for(const stage of sample.permits.some(permit=>permit.purpose==='exclusion_review')?['prepare','face','person','segment'] as const:['prepare','face'] as const)if(!caps.stages[stage].available)throw new StudioError(503,caps.stages[stage].reasonCode??'evaluation_stage_unavailable');
    originals=await openOriginalStore({config,db,now});derived=await openDerivedStore({config,db,authorizations,now});
    const derivatives=createDerivativeWorkers({runner,journal,originals,derived,authorizations}),workers=createAnalysisWorkers({derivatives,runner,journal,derived,authorizations});
    const samples:Array<Record<string,unknown>>=[],datasetSha256=digest(JSON.stringify(manifest)),setupMs=performance.now()-began;
    for(const sample of manifest.samples){
      if(performance.now()-began>=3_600_000)throw new StudioError(409,'evaluation_budget_exhausted');
      authorizeEvaluationSample(authorizations,sample);const imageBegan=performance.now(),firstStage=measured.stages.length;
      const job=journal.start({submissionId:sample.submissionId,entryIds:[sample.entryId],purposes:sample.permits.map(permit=>permit.purpose),mode:'automatic'},caps.fingerprint,randomUUID());
      c.prepare("UPDATE analysis_jobs SET kind='evaluation',settings_json=? WHERE id=?").run(JSON.stringify({policy:1,evaluation:{datasetSha256,split:manifest.split}}),job.id);
      const attempt=journal.claimNext();if(!attempt||attempt.jobId!==job.id)throw new StudioError(409,'evaluation_queue_conflict');
      const owner={jobId:job.id,attemptId:attempt.id,entryId:sample.entryId},queueWaitMs=now()-job.createdAt,signal=new AbortController().signal;
      let row:Record<string,unknown>={entryId:sample.entryId,status:'failed',strata:sample.strata,metrics:null},failed=false;
      try {
        await derived.reserve(owner,67_108_864);
        const prepared=await originals.withRetainedInput(sample.entryId,{kind:'analysis',id:attempt.id},source=>workers.prepare(attempt,source,signal));
        authorizeEvaluationSample(authorizations,sample);
        const baseline=await workers.infer(attempt,prepared.prepared,prepared.rgbArtifactId,signal);
        authorizeEvaluationSample(authorizations,sample);
        const comparator=await compareBlazeFace({journal,runner,derived,authorizations},attempt,prepared.prepared,prepared.rgbArtifactId,signal);
        const yunet=scored(baseline.faceRegions,'yunet'),blazeface=scored(comparator.faceRegions,'blazeface'),people=scored(baseline.personRegions,'person');
        if(baseline.maskWorkArtifactId){const base=await derived.withInput(baseline.maskWorkArtifactId,owner,'exclusion_review',input=>Promise.resolve(input));await derivatives.raster(attempt,prepared.prepared,base,{draftId:randomUUID(),entryId:sample.entryId,preparedId:prepared.prepared.id,basisRunId:null,baseReviewRevision:0,operations:[],digest:digest('[]')},signal);}
        const cropScope=sample.permits.find(permit=>permit.purpose==='crop_review');const renderTargets=cropScope?baseline.faceRegions.slice(0,64).map(region=>({purpose:'crop_review' as const,generation:cropScope.generation,reviewId:randomUUID(),reviewRevision:1,cropId:region.id,box:defaultCrop(region.box,{width:prepared.prepared.uprightWidth,height:prepared.prepared.uprightHeight})})):[];
        if(renderTargets.length)await derivatives.render(attempt,prepared.prepared,renderTargets,signal);
        let maskMetrics:ReturnType<typeof evaluateMask>|null=null;
        if(sample.mask){
          const root=await realpath(annotationDirectory),path=await realpath(resolve(root,sample.mask.file));if(relative(root,path).startsWith('..')||path===root)throw new StudioError(400,'invalid_evaluation_mask_path');
          const truth=await privateInput(path,1_638_400);if(digest(truth)!==sample.mask.sha256||truth.length!==sample.mask.width*sample.mask.height||sample.mask.width!==prepared.prepared.analysisWidth||sample.mask.height!==prepared.prepared.analysisHeight)throw new StudioError(400,'evaluation_mask_mismatch');
          if(baseline.maskWorkArtifactId)await derived.withInput(baseline.maskWorkArtifactId,owner,'exclusion_review',async input=>{maskMetrics=evaluateMask(await readFile(input.path),truth,input.width,input.height);});
        }
        const reasonCodes=[...baseline.reasonCodes,...comparator.reasonCodes];
        const cropPermit=sample.permits.find(permit=>permit.purpose==='crop_review');let cropReviewDecisions:Record<string,unknown>|null=null;
        const review=cropPermit?c.prepare('SELECT * FROM crop_reviews WHERE entry_id=? AND generation=? AND grant_id=? ORDER BY revision DESC LIMIT 1').get(sample.entryId,cropPermit.generation,cropPermit.grantId):undefined;
        if(review){const snapshot=JSON.parse(String(review.data_json)) as CropReviewSnapshot,basis=review.basis_run_id?c.prepare('SELECT data_json FROM analysis_machine_runs WHERE id=?').get(review.basis_run_id):undefined,basisPrepared=JSON.parse(String(c.prepare('SELECT data_json FROM prepared_images WHERE id=?').get(review.prepared_id)!.data_json)) as PreparedImage,proposals=basis?(JSON.parse(String(basis.data_json)) as MachineRun).faceRegions:[];
          const reviewed=snapshot.crops.filter(crop=>crop.proposalId!==null),accepted=reviewed.filter(crop=>crop.disposition==='accepted');let corrected=0;
          for(const crop of accepted){const proposal=proposals.find(proposal=>proposal.id===crop.proposalId);if(proposal&&crop.box){const expected=defaultCrop(proposal.box,{width:basisPrepared.uprightWidth,height:basisPrepared.uprightHeight});if((['x','y','width','height'] as const).some(key=>Math.abs(crop.box![key]-expected[key])>1e-6))corrected++;}}
          cropReviewDecisions={revision:Number(review.revision),basisRunId:review.basis_run_id,reviewedProposals:reviewed.length,acceptedProposals:accepted.length,correctedAcceptedProposals:corrected,manualAcceptedCrops:snapshot.crops.filter(crop=>crop.proposalId===null&&crop.disposition==='accepted').length,acceptanceAmongReviewed:reviewed.length?accepted.length/reviewed.length:null};}
        row={entryId:sample.entryId,status:reasonCodes.length?'incomplete':'completed',strata:sample.strata,reasonCodes,sourceSha256:prepared.prepared.sourceSha256,upright:{width:prepared.prepared.uprightWidth,height:prepared.prepared.uprightHeight},predictions:{yunet,blazeface,people},predictionSha256:digest(JSON.stringify({yunet,blazeface,people})),metrics:{yunet:sample.faces!==null&&!baseline.reasonCodes.includes('face_failed')?evaluateDetections(yunet,sample.faces,.5):null,blazeface:sample.faces!==null&&!comparator.reasonCodes.includes('face_failed')?evaluateDetections(blazeface,sample.faces,.5):null,people:sample.people!==null&&!baseline.reasonCodes.includes('person_failed')?evaluateDetections(people,sample.people,.5):null,mask:maskMetrics},annotations:{faces:sample.faces!==null,people:sample.people!==null,mask:sample.mask!==null},maskPredictionAvailable:baseline.maskWorkArtifactId!==null,stagedBytes:Number(c.prepare('SELECT COALESCE(SUM(written_bytes),0) AS n FROM derived_artifacts WHERE job_id=?').get(job.id)?.n),reservedBytes:67_108_864};
        row.predictions={yunetFaceProposals:yunet.length,blazefaceFaceProposals:blazeface.length,personProposals:people.length};row.cropReviewDecisions=cropReviewDecisions;
        row.renderedProposalCrops=renderTargets.length;row.unrenderedProposalCrops=cropScope?Math.max(0,baseline.faceRegions.length-renderTargets.length):null;
        const metrics=row.metrics as Record<string,unknown>;for(const key of ['yunet','blazeface','people'])if(metrics[key]){const {matches:_,...summary}=metrics[key] as ReturnType<typeof evaluateDetections>;void _;metrics[key]=summary;}
      } catch(error) {failed=true;row={...row,reasonCode:error instanceof StudioError?error.code:'evaluation_stage_failed'};}
      {
        const stopped=await runner.recover(journal.workers(job.id));if(stopped.blockedRunIds.length){c.prepare("UPDATE analysis_jobs SET state='interrupted',active_attempt_id=NULL,cleanup_pending=1,reason_code='worker_stop_unconfirmed' WHERE id=?").run(job.id);throw new StudioError(503,'worker_stop_unconfirmed');}
        try{await derived.finishImage(owner);}catch{c.prepare("UPDATE analysis_jobs SET state='interrupted',active_attempt_id=NULL,cleanup_pending=1,reason_code='derived_cleanup_pending' WHERE id=?").run(job.id);throw new StudioError(507,'derived_cleanup_pending');}
      }
      authorizeEvaluationSample(authorizations,sample);
      journal.checkpoint(attempt.id,{workState:failed?'failed':'complete',jobState:failed||row.status==='incomplete'?'completed_with_issues':'completed',counts:{entries:1,prepared:failed?0:1,proposed:row.status==='completed'?1:0,incomplete:row.status==='incomplete'?1:0,failed:failed?1:0,pendingReviews:0},cleanupPending:false});
      c.prepare('UPDATE analysis_jobs SET active_attempt_id=NULL WHERE id=?').run(job.id);
      samples.push({...row,elapsedMs:performance.now()-imageBegan,queueWaitMs,queueDepthAtAdmission:0,stages:measured.stages.slice(firstStage)});
    }
    for(const sample of manifest.samples)authorizeEvaluationSample(authorizations,sample);
    const missingStrata=Object.fromEntries(['pose','size','occlusion','costume','group','quality'].map(key=>[key,manifest.samples.filter(sample=>!(key in sample.strata)).length]));
    return {schema:1,datasetId:manifest.datasetId,datasetSha256,split:manifest.split,studioQualityStatus:'pending',technicalFixtureOnly:manifest.split==='technical_smoke',sampleCount:samples.length,missingStrata,runtimeFingerprint:caps.fingerprint,models:Object.fromEntries(Object.entries(inventory.models).map(([role,model])=>[role,model?{sha256:model.sha256,bytes:model.bytes}:null])),modelLimits:{yunet:{scoreThreshold:.6,nmsThreshold:.3,topK:5000,outputCap:256},blazeface:{scoreThreshold:.5,nmsThreshold:.3,outputCap:256,nativeCap:'not_independently_characterized'},person:{scoreThreshold:.25,nativeUnfilteredCap:25,outputCap:256},renderedCrops:64},limits:{memoryBytes:2_147_483_648,swapBytes:0,cpuEquivalent:1,tasks:32,stageReservationBytes:67_108_864},resourceMethod:{rss:'20ms process-tree samples; shared pages may be counted in multiple processes',kernelPeak:'cgroup memory.peak captured after result before worker release'},setupMs,elapsedMs:performance.now()-began,samples};
  } finally {try{await runner.recover(journal.workers().filter(run=>!initialWorkers.has(run.id)));}finally{try{await derived?.close();}finally{try{await originals?.close();}finally{await db.close();}}}}
}

export async function runEvaluationFromFiles(manifestPath:string,outputPath:string):Promise<{sampleCount:number;resultSha256:string}> {
  const raw=await privateInput(manifestPath,16_777_216),manifest=readEvaluationManifest(JSON.parse(raw.toString('utf8')) as unknown),config=parseStudioConfig(process.env);
  const report=await runEvaluation(config,manifest,dirname(resolve(manifestPath)));
  const body={...report,inputManifestSha256:digest(raw)},resultSha256=digest(JSON.stringify(body)),bytes=Buffer.from(JSON.stringify({...body,resultSha256},null,2)+'\n');if(bytes.length>67_108_864)throw new StudioError(413,'evaluation_report_limit');
  const output=await open(outputPath,'wx',0o600);try{await output.writeFile(bytes);await output.sync();}finally{await output.close();}
  return {sampleCount:manifest.samples.length,resultSha256};
}
