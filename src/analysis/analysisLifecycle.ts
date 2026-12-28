import { randomUUID } from 'node:crypto';
import type { InvalidationReceipt, MachineRun, Purpose, RevocationInput } from '../../shared/analysisDtos';
import type { StudioDatabase } from '../storage/storageTypes';
import type { DerivedStore } from '../derived/derivedTypes';
import type { PrivateStreams } from '../http/derivedRoutes';
import type { AnalysisCoordinator, AnalysisRunner, MaskDrafts, Permit, PilotAuthorizations } from './analysisTypes';
import { createAnalysisJournal } from './analysisJournal';
import { StudioError } from '../errors';
import { requireUuid } from '../submissions/validation';
import { actionDigest, recordAnalysisAction } from './analysisActions';
import { scopedReviewReplay } from './reviewScope';
import { assertAnalysisRunDeletable } from './regionReview';
import type { OriginalStore } from '../originals/originalTypes';

export interface RunDeletionReceipt { runId: string; cleanupPending: boolean; replayed: boolean }

export interface AnalysisLifecycle {
  deleteRun(entryId: string, runId: string, purpose: Purpose, key: string): Promise<RunDeletionReceipt>;
  revoke(grantId: string, input: RevocationInput, key: string): Promise<InvalidationReceipt>;
  withdrawSubmission(submissionId: string): Promise<void>;
  sweep(): Promise<void>;
  recover(): Promise<void>;
  close(): Promise<void>;
}
export function createAnalysisLifecycle(deps: { db: StudioDatabase; authorizations: PilotAuthorizations; coordinator: AnalysisCoordinator; runner: AnalysisRunner; derived: DerivedStore; originals: OriginalStore; streams: PrivateStreams; drafts: MaskDrafts; now: () => number }): AnalysisLifecycle {
  const { db, authorizations, coordinator, runner, derived, streams, drafts, now } = deps, c = db.connection;
  const journal = createAnalysisJournal({ db, authorizations, now });
  let closed = false, tail: Promise<void> = Promise.resolve();
  async function process(): Promise<void> {
    authorizations.expire(); drafts.expire();
    for (const row of c.prepare("SELECT i.*,g.grant_id FROM analysis_invalidations i JOIN analysis_invalidation_groups g ON g.id=i.group_id WHERE i.state='pending' ORDER BY i.created_at,i.rowid").all()) {
      const entryId = String(row.entry_id), purpose = row.purpose as Purpose, generation = Number(row.generation), grantId = String(row.grant_id);
      try {
        journal.invalidate(entryId, purpose, generation);
        await streams.abortEntry(entryId, purpose, generation);
        const jobs = c.prepare('SELECT job_id,permits_json FROM analysis_work_items WHERE entry_id=?').all(entryId)
          .filter(item => (JSON.parse(String(item.permits_json)) as Permit[]).some(permit => permit.purpose === purpose && permit.generation === generation && permit.grantId === grantId)).map(item => String(item.job_id));
        for (const id of new Set(jobs)) await coordinator.cancel(id);
        const stopped = await runner.recover(journal.workers(undefined,true).filter(run => run.jobId !== null && jobs.includes(run.jobId)));
        if (stopped.blockedRunIds.length) throw new StudioError(503, 'worker_stop_unconfirmed');
        for (const id of new Set(jobs)) await deps.originals.reconcileAnalysisPins(id);
        db.transaction(() => {
          c.prepare('DELETE FROM derived_refs WHERE entry_id=? AND purpose=? AND generation=? AND grant_id=?').run(entryId,purpose,generation,grantId);
          c.prepare('DELETE FROM desired_renders WHERE entry_id=? AND purpose=? AND generation=? AND grant_id=?').run(entryId,purpose,generation,grantId);
          c.prepare("UPDATE render_generations SET state='failed' WHERE entry_id=? AND purpose=? AND generation=? AND grant_id=?").run(entryId,purpose,generation,grantId);
          const table = purpose === 'crop_review' ? 'crop_reviews' : 'exclusion_reviews';
          const redacted = purpose === 'crop_review' ? { crops: [] } : { operations: [], draftId: null, digest: '', decision: 'draft', acknowledgeFullImage: false };
          c.prepare(`UPDATE ${table} SET data_json=? WHERE entry_id=? AND generation=? AND grant_id=?`).run(JSON.stringify(redacted),entryId,generation,grantId);
          if (purpose === 'exclusion_review') {
            c.prepare('DELETE FROM mask_draft_chunks WHERE draft_id IN(SELECT id FROM mask_drafts WHERE entry_id=? AND generation=? AND grant_id=?)').run(entryId,generation,grantId);
            c.prepare("UPDATE mask_drafts SET state='invalid' WHERE entry_id=? AND generation=? AND grant_id=?").run(entryId,generation,grantId);
          }
          c.prepare('UPDATE import_requests SET result_json=NULL WHERE key IN(SELECT key FROM analysis_actions WHERE entry_id=? AND purpose=? AND generation=?)').run(entryId,purpose,generation);
          c.prepare('DELETE FROM prepared_uses WHERE entry_id=? AND purpose=? AND generation=? AND grant_id=?').run(entryId,purpose,generation,grantId);
          c.prepare('DELETE FROM machine_run_uses WHERE run_id IN(SELECT id FROM analysis_machine_runs WHERE entry_id=?) AND purpose=? AND generation=? AND grant_id=?').run(entryId,purpose,generation,grantId);
          for (const run of c.prepare('SELECT id,data_json FROM analysis_machine_runs WHERE entry_id=?').all(entryId)) {
            const value = JSON.parse(String(run.data_json)) as MachineRun;
            if (!c.prepare("SELECT 1 FROM machine_run_uses WHERE run_id=? AND purpose='exclusion_review'").get(run.id)) { value.personRegions = []; value.maskArtifactId = null; }
            if (!c.prepare('SELECT 1 FROM machine_run_uses WHERE run_id=?').get(run.id)) { value.faceRegions = []; value.reasonCodes = ['purpose_ended']; value.completeness = 'incomplete'; }
            c.prepare('UPDATE analysis_machine_runs SET data_json=? WHERE id=?').run(JSON.stringify(value),run.id);
          }
        });
        for (const id of new Set(jobs)) await derived.cleanupOwner(id);
        c.prepare("UPDATE analysis_invalidations SET state='complete' WHERE id=?").run(row.id);
      } catch { /* Keep the durable generation intent and file charges for retry. */ }
    }
    // A completed attempt can release deleted files even while its job is
    // processing siblings or waiting for the space those files occupy.
    for(const row of c.prepare(`SELECT i.attempt_id,i.job_id,a.entry_id FROM analysis_attempt_cleanup i
      JOIN analysis_attempts a ON a.id=i.attempt_id WHERE i.reason_code='run_deleted'
      AND NOT EXISTS(SELECT 1 FROM analysis_active_attempts l WHERE l.attempt_id=i.attempt_id)
      AND NOT EXISTS(SELECT 1 FROM analysis_worker_runs w WHERE w.attempt_id=i.attempt_id AND w.state!='stopped')`).all()){
      try{
        const jobId=String(row.job_id),attemptId=String(row.attempt_id);
        await deps.originals.reconcileAnalysisPins(jobId,attemptId);
        await derived.finishImage({jobId,attemptId,entryId:String(row.entry_id)});
        db.transaction(()=>{
          c.prepare("DELETE FROM analysis_attempt_cleanup WHERE attempt_id=? AND reason_code='run_deleted'").run(attemptId);
          c.prepare("UPDATE analysis_jobs SET cleanup_pending=EXISTS(SELECT 1 FROM analysis_attempt_cleanup WHERE job_id=?) WHERE id=? AND state!='cancel_requested'").run(jobId,jobId);
        });
        coordinator.wake();
      }catch{ /* Pins or failed file removal retain this attempt's charge and intent. */ }
    }
    for (const row of c.prepare("SELECT id FROM analysis_jobs WHERE cleanup_pending=1 AND state IN ('completed','completed_with_issues','cancelled','withdrawn') AND NOT EXISTS(SELECT 1 FROM analysis_active_attempts l WHERE l.job_id=analysis_jobs.id)").all()) {
      try { const stopped = await runner.recover(journal.workers(String(row.id),true)); if (stopped.blockedRunIds.length) continue; await deps.originals.reconcileAnalysisPins(String(row.id)); await derived.cleanupOwner(String(row.id)); c.prepare('DELETE FROM analysis_attempt_cleanup WHERE job_id=?').run(row.id); c.prepare('UPDATE analysis_jobs SET cleanup_pending=0 WHERE id=?').run(row.id); }
      catch { /* Unreferenced files remain charged until a later cleanup. */ }
    }
  }
  function sweep(): Promise<void> {
    if (closed) return Promise.resolve();
    const task = tail.catch(() => undefined).then(process); tail = task; return task;
  }
  const timer = setInterval(() => { void sweep().catch(() => undefined); },60_000); timer.unref();
  return {
    deleteRun(entryId,runId,purpose,key) {
      return Promise.resolve().then(() => {
      if (closed) throw new StudioError(503,'service_closing'); requireUuid(runId,'invalid_run_id');requireUuid(key,'invalid_idempotency_key');
      const permit=authorizations.requirePermit(entryId,purpose),digest=actionDigest('analysis_run_delete',{entryId,runId,purpose});
      const receipt=db.transaction(() => {
        const replay=scopedReviewReplay<RunDeletionReceipt>(db,authorizations,permit,key,'analysis_run_delete',digest);if(replay)return {...replay,replayed:true};
        assertAnalysisRunDeletable({db,authorizations},entryId,runId,purpose);
        const run=c.prepare('SELECT prepared_id FROM analysis_machine_runs WHERE id=?').get(runId)!;
        c.prepare('DELETE FROM machine_run_uses WHERE run_id=? AND purpose=? AND generation=? AND grant_id=?').run(runId,purpose,permit.generation,permit.grantId);
        const other=c.prepare('SELECT 1 FROM machine_run_uses u JOIN analysis_machine_runs r ON r.id=u.run_id WHERE r.prepared_id=? AND u.purpose=? AND u.generation=? AND u.grant_id=?').get(run.prepared_id,purpose,permit.generation,permit.grantId);
        if (!other) {
          c.prepare(`INSERT OR IGNORE INTO analysis_attempt_cleanup(attempt_id,job_id,created_at,reason_code)
            SELECT DISTINCT a.attempt_id,a.job_id,?,'run_deleted' FROM derived_artifacts a JOIN derived_refs r ON r.artifact_id=a.id
            WHERE r.prepared_id=? AND r.entry_id=? AND r.purpose=? AND r.generation=? AND r.grant_id=?`)
            .run(now(),run.prepared_id,entryId,purpose,permit.generation,permit.grantId);
          c.prepare('UPDATE analysis_jobs SET cleanup_pending=1 WHERE id IN(SELECT a.job_id FROM derived_artifacts a JOIN derived_refs r ON r.artifact_id=a.id WHERE r.prepared_id=? AND r.entry_id=? AND r.purpose=? AND r.generation=? AND r.grant_id=?)').run(run.prepared_id,entryId,purpose,permit.generation,permit.grantId);
          c.prepare('DELETE FROM derived_refs WHERE prepared_id=? AND entry_id=? AND purpose=? AND generation=? AND grant_id=?').run(run.prepared_id,entryId,purpose,permit.generation,permit.grantId);
          c.prepare('DELETE FROM prepared_uses WHERE prepared_id=? AND entry_id=? AND purpose=? AND generation=? AND grant_id=?').run(run.prepared_id,entryId,purpose,permit.generation,permit.grantId);
        }
        const result={runId,cleanupPending:!other,replayed:false};recordAnalysisAction(db,key,'analysis_run_delete',digest,result,{entryId,purpose,generation:permit.generation});return result;
      });
      void sweep().catch(() => undefined);return receipt;
      });
    },
    revoke(grantId,input,key) {
      if (closed) return Promise.reject(new StudioError(503,'service_closing'));
      const receipt = authorizations.revoke(grantId,input,key);
      void sweep().catch(() => undefined);
      return Promise.resolve({ ...receipt, cleanupPending: !!c.prepare("SELECT 1 FROM analysis_invalidations WHERE group_id=? AND state='pending'").get(receipt.id) });
    },
    async withdrawSubmission(submissionId) {
      const grants = c.prepare("SELECT DISTINCT g.id,g.revision FROM pilot_grants g JOIN pilot_purposes p ON p.grant_id=g.id WHERE g.submission_id=? AND p.state='active'").all(submissionId);
      for (const grant of grants) {
        const purposes = c.prepare("SELECT DISTINCT purpose FROM pilot_purposes WHERE grant_id=? AND state='active'").all(grant.id).map(row => row.purpose as Purpose);
        authorizations.revoke(String(grant.id),{expectedRevision:Number(grant.revision),purposes,entryIds:null},randomUUID());
      }
      await sweep();
      if (c.prepare("SELECT 1 FROM analysis_invalidations i JOIN analysis_invalidation_groups g ON g.id=i.group_id JOIN pilot_grants p ON p.id=g.grant_id WHERE p.submission_id=? AND i.state='pending'").get(submissionId)) throw new StudioError(503,'analysis_cleanup_pending');
    },
    sweep, recover: sweep,
    async close() { closed = true; clearInterval(timer); await tail.catch(() => undefined); },
  };
}
