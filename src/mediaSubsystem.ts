import type { StudioConfig } from './config';
import type { StudioDatabase } from './storage/storageTypes';
import type { StudioIntake, WithUploadGuard } from './intake/intakeTypes';
import type { OperatorRoutes } from './http/operatorRoutes';
import { openImportCore } from './imports/importCore';
import { createImportLifecycle } from './imports/importLifecycle';
import { createPilotAuthorizations } from './analysis/pilotAuthorizations';
import { createAnalysisJournal } from './analysis/analysisJournal';
import { createLinuxAnalysisRunner } from './analysis/linuxAnalysisRunner';
import { openDerivedStore } from './derived/derivedStore';
import { createDerivativeWorkers } from './analysis/derivativeWorkers';
import { createAnalysisWorkers } from './analysis/analysisWorkers';
import { createAnalysisCoordinator } from './analysis/analysisCoordinator';
import { createAnalysisService } from './analysis/analysisService';
import { createMaskDrafts } from './analysis/maskDrafts';
import { createRegionReview } from './analysis/regionReview';
import { createAnalysisReports } from './analysis/analysisReports';
import { createAnalysisLifecycle } from './analysis/analysisLifecycle';
import { createAnalysisRoutes } from './http/analysisRoutes';
import { createGroupingEligibility } from './analysis/grouping/groupingEligibility';
import { createGroupingPairReviews } from './analysis/grouping/groupingPairReviews';
import { createGroupingStore } from './analysis/grouping/groupingStore';
import { createGroupingProposals } from './analysis/grouping/groupingProposals';
import { createGroupingMemberships } from './analysis/grouping/groupingMemberships';
import { createGroupingRoutes } from './http/groupingRoutes';
import { createGroupingPolicies } from './analysis/grouping/groupingPolicies';
import { createGroupingAutomation } from './analysis/grouping/groupingAutomation';
import { createGroupingCorrections } from './analysis/grouping/groupingCorrections';
import { createGroupingProjection } from './analysis/grouping/groupingProjection';
import { createGroupingMatchJobs } from './analysis/grouping/groupingMatchJobs';
import {createRecognitionQueue} from './analysis/grouping/recognitionQueue';
import {createRecognitionExecution,releaseEvaluationResults} from './analysis/grouping/recognitionExecution';
import {authorizeRecognitionRequest,recognizeAppearance} from './analysis/grouping/groupingWorker';
import type {AnalysisAttempt} from './analysis/analysisTypes';
import { createDerivedRoutes } from './http/derivedRoutes';
import { createUiRoutes } from './http/uiRoutes';
import { createImportRoutes } from './http/importRoutes';
import { createMediaReferenceRoutes } from './http/mediaReferenceRoutes';
import { StudioError } from './errors';
import pins from '../runtime/models.lock.json';

export interface MediaSubsystem { publicRoutes: OperatorRoutes[]; operatorRoutes: OperatorRoutes[]; close(): Promise<void> }
export async function openMediaSubsystem(deps: { config: StudioConfig; db: StudioDatabase; intake: StudioIntake; uploadGuard: WithUploadGuard; now: () => number }): Promise<MediaSubsystem> {
  const { config, db, now } = deps, core = await openImportCore(deps);
  let derived: Awaited<ReturnType<typeof openDerivedStore>> | undefined;
  let coordinator: ReturnType<typeof createAnalysisCoordinator> | undefined;
  let lifecycle: ReturnType<typeof createAnalysisLifecycle> | undefined;
  let contribution: ReturnType<typeof createImportLifecycle> | undefined;
  let streams: ReturnType<typeof createDerivedRoutes>['streams'] | undefined;
  let closing: Promise<void> | undefined;
  let matchJobs:ReturnType<typeof createGroupingMatchJobs>|undefined;
  let recognitionQueue:ReturnType<typeof createRecognitionQueue>|undefined;
  let recognitionExecution:((attempt:AnalysisAttempt,signal:AbortSignal)=>Promise<void>)|undefined;
  let recognitionStore:ReturnType<typeof createGroupingStore>|undefined;
  const close = (): Promise<void> => {
    closing ??= (async () => {
      matchJobs?.close();
      await recognitionQueue?.close();
      try { await streams?.close(); }
      finally { try { await lifecycle?.close(); } finally { try { await contribution?.close(); } finally { try { await coordinator?.close(); } finally { try { await core.coordinator.close(); } finally { try { await derived?.close(); } finally { await core.close(); } } } } } }
    })(); return closing;
  };
  try {
    const authorizations = createPilotAuthorizations({ db, now }), journal = createAnalysisJournal({ db, authorizations, now, concurrency:config.analysisConcurrency });
    derived = await openDerivedStore({ config, db, authorizations, now });
    const runner = createLinuxAnalysisRunner({ config, journal, now,authorizeRecognition:(entry,payload)=>{
      if(!recognitionStore)throw new StudioError(503,'recognition_unavailable');
      authorizeRecognitionRequest(recognitionStore,entry,payload);
    } });
    const derivatives = createDerivativeWorkers({ runner, journal, originals: core.originals, derived, authorizations });
    const workers = createAnalysisWorkers({ derivatives, runner, journal, derived, authorizations });
    coordinator = createAnalysisCoordinator({ config, db, journal, authorizations, originals: core.originals, derived, workers, runner, now,
      recognition:(attempt,signal)=>{
        if(!recognitionExecution)throw new StudioError(503,'recognition_unavailable');return recognitionExecution(attempt,signal);
      },onAnalysisCompleted:()=>{if(!closing)recognitionQueue?.wake();} });
    const analysis = createAnalysisService({ db, journal, coordinator, authorizations, runner, derived, now, concurrency:config.analysisConcurrency });
    const basisReports = createAnalysisReports({ db, authorizations, now }), drafts = createMaskDrafts({ db, authorizations, now });
    const grouping = createGroupingEligibility({ db, now });
    const pairs = createGroupingPairReviews({ db, eligibility: grouping, now });
    const groupStore=createGroupingStore({db,eligibility:grouping,reports:basisReports,now});
    recognitionStore=groupStore;
    const groupPolicies=createGroupingPolicies({db,store:groupStore,now});
    const groupProposals=createGroupingProposals({db,store:groupStore,now,currentPolicy:model=>groupPolicies.active(model)});
    const memberships=createGroupingMemberships({db,store:groupStore,proposals:groupProposals,now});
    const automation=createGroupingAutomation({db,store:groupStore,policies:groupPolicies,proposals:groupProposals,now});
    const groupCorrections=createGroupingCorrections({db,store:groupStore,now,faces:model=>automation.current(model)});
    matchJobs=createGroupingMatchJobs({db,automation,policies:groupPolicies,now});
    const recognitionRunner=releaseEvaluationResults(runner,journal);
    const recognitionDerivatives=createDerivativeWorkers({runner:recognitionRunner,journal,originals:core.originals,derived,authorizations});
    const recognitionDerived=derived;
    recognitionExecution=createRecognitionExecution({db,journal,store:groupStore,reports:basisReports,originals:core.originals,
      workers:{prepare:recognitionDerivatives.prepare.bind(recognitionDerivatives),recognize:(attempt,basis,rgbArtifactId,signal)=>
        recognizeAppearance({store:groupStore,journal,runner:recognitionRunner,derived:recognitionDerived},attempt,basis,rgbArtifactId,signal)},
      onExtracted:()=>{if(!closing)matchJobs?.enqueue(pins.sface.sha256);}});
    recognitionQueue=createRecognitionQueue({db,journal,runner,coordinator,reports:basisReports,store:groupStore});
    const reports=createAnalysisReports({db,authorizations,now,groupIdentities:createGroupingProjection({db,automation,now})});
    const reviews = createRegionReview({ db, authorizations, drafts, references: core.references, analysis, now });
    const media = createDerivedRoutes({ derived, authorizations, reports, pairs }); streams = media.streams;
    lifecycle = createAnalysisLifecycle({ db, authorizations, coordinator, runner, derived, originals: core.originals, streams, drafts, now });
    contribution = createImportLifecycle({ ...deps, coordinator: core.coordinator, originals: core.originals, reports: core.reports, analysis: lifecycle });
    // Invalidate both pipelines before any stop or store recovery can await.
    for (const job of core.journal.listRecoverable()) if (job.activeAttemptId) core.journal.transition(job.id,job.activeAttemptId,[job.state],{state:job.state === 'cancel_requested' ? job.state : 'interrupted',activeAttemptId:null,elapsedMs:job.elapsedMs,reasonCode:'process_interrupted'});
    db.connection.prepare("UPDATE analysis_jobs SET state=CASE WHEN state='cancel_requested' THEN state ELSE 'interrupted' END,active_attempt_id=NULL,reason_code='process_interrupted',updated_at=? WHERE active_attempt_id IS NOT NULL OR id IN(SELECT job_id FROM analysis_active_attempts)").run(now());
    db.connection.prepare('DELETE FROM analysis_active_attempts').run();
    const importStop = await core.runner.recover(core.journal.listWorkers()), analysisStop = await runner.recover(journal.workers(undefined,true));
    const safe = importStop.blockedRunIds.length === 0 && analysisStop.blockedRunIds.length === 0;
    if (safe) {
      await derived.recover(); await lifecycle.recover();
      for (const row of db.connection.prepare("SELECT submission_id FROM media_withdrawals WHERE state='pending'").all()) await lifecycle.withdrawSubmission(String(row.submission_id));
      await core.coordinator.recover({ deferWake: true }); await coordinator.recover({ deferWake: true });
      await lifecycle.recover(); await contribution.recover(); core.coordinator.wake(); coordinator.wake();
      matchJobs.start();
      recognitionQueue.start();
    }
    const importLifecycle = contribution, analysisLifecycle = lifecycle;
    return {
      publicRoutes: [createUiRoutes({ directory: config.reviewUiDirectory })],
      operatorRoutes: [
        createGroupingRoutes({db,store:groupStore,proposals:groupProposals,memberships,reports,policies:groupPolicies,automation,corrections:groupCorrections,matchJobs,recognitionQueue}),
        createAnalysisRoutes({ analysis, authorizations, lifecycle: { withdraw: (id,key) => importLifecycle.withdraw(id,key), revoke: (id,input,key) => analysisLifecycle.revoke(id,input,key), deleteRun: (entry,run,purpose,key) => analysisLifecycle.deleteRun(entry,run,purpose,key) }, reviews, reports, drafts, grouping, pairs,recognitionQueue }),
        { handle(request,response,signal) { if (!safe && /\/media(?:\/|\?|$)/.test(request.url ?? '')) throw new StudioError(503,'worker_stop_unconfirmed'); return media.handle(request,response,signal); } },
        createImportRoutes({ imports: core.imports, lifecycle: contribution, reports: core.reports, reviews: core.reviews, policy: core.policy }), createMediaReferenceRoutes(core.references),
      ], close,
    };
  } catch (error) { await close(); throw error; }
}
