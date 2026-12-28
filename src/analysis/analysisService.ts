import { randomUUID } from 'node:crypto';
import type { AnalysisJob } from '../../shared/analysisDtos';
import { StudioError } from '../errors';
import type { StudioDatabase } from '../storage/storageTypes';
import type { DerivedStore } from '../derived/derivedTypes';
import { requireUuid } from '../submissions/validation';
import { actionDigest, readAction, recordAnalysisAction } from './analysisActions';
import { emptyAnalysisCounts } from './analysisJournal';
import type { AnalysisCoordinator, AnalysisJournal, AnalysisRunner, AnalysisService, PilotAuthorizations } from './analysisTypes';

export function createAnalysisService({ db, journal, coordinator, authorizations, runner, derived, now, concurrency=1 }: { db: StudioDatabase; journal: AnalysisJournal; coordinator: AnalysisCoordinator; authorizations: PilotAuthorizations; runner: AnalysisRunner; derived: DerivedStore; now: () => number; concurrency?:number }): AnalysisService {
  const c = db.connection;
  const available = (): void => { const status = coordinator.availability(); if (!status.ready) throw new StudioError(503, status.reasonCode ?? 'analysis_unavailable'); };
  const requireJob = (id: string): AnalysisJob => { requireUuid(id, 'invalid_analysis_id'); const job = journal.get(id); if (!job) throw new StudioError(404, 'analysis_not_found'); return job; };
  return {
    async start(request, key) {
      requireUuid(key, 'invalid_idempotency_key');
      const admitted = c.prepare("SELECT j.fingerprint FROM analysis_actions a JOIN analysis_jobs j ON j.id=a.job_id WHERE a.key=? AND a.operation='analysis_start'").get(key);
      if (admitted) return journal.start(request, String(admitted.fingerprint), key);
      available(); const caps = await runner.capabilities(); available();
      const stages = request.mode === 'manual' ? ['prepare'] as const : request.purposes.includes('exclusion_review') ? ['prepare', 'face', 'person', 'segment'] as const : ['prepare', 'face'] as const;
      for (const stage of stages) if (!caps.stages[stage].available) throw new StudioError(503, caps.stages[stage].reasonCode ?? 'analysis_stage_unavailable');
      const result = journal.start(request, caps.fingerprint, key); coordinator.wake(); return result;
    },
    get(id) { requireUuid(id, 'invalid_analysis_id'); return journal.get(id); },
    retry(id, key) { available(); requireJob(id); return coordinator.retry(id, key); },
    continue(id, key, currentRuntime) { available(); requireJob(id); return coordinator.continue(id, key,currentRuntime); },
    cancel(id, key) {
      requireUuid(key, 'invalid_idempotency_key'); requireJob(id);
      const digest = actionDigest('analysis_cancel', { id });
      db.transaction(() => {
        if (readAction(db, key, 'analysis_cancel', digest)) return;
        c.prepare("UPDATE analysis_jobs SET state='cancel_requested',active_attempt_id=NULL,cleanup_pending=1,reason_code='operator_cancelled',updated_at=? WHERE id=? AND state NOT IN ('completed','completed_with_issues','cancelled','withdrawn')").run(now(), id);
        recordAnalysisAction(db, key, 'analysis_cancel', digest, { id }, { jobId: id });
      });
      void coordinator.cancel(id).catch(() => undefined); return Promise.resolve(requireJob(id));
    },
    async requestRender(entryId, purpose, reviewId, revision, key) {
      requireUuid(entryId, 'invalid_entry_id'); requireUuid(reviewId, 'invalid_review_id'); requireUuid(key, 'invalid_idempotency_key');
      if (!['crop_review', 'exclusion_review'].includes(purpose) || !Number.isSafeInteger(revision) || revision < 1) throw new StudioError(400, 'invalid_render_request');
      available(); const caps = await runner.capabilities(); available();
      if (!caps.stages.render.available) throw new StudioError(503, caps.stages.render.reasonCode ?? 'render_unavailable');
      const digest = actionDigest('analysis_render', { entryId, purpose, reviewId, revision });
      const result = db.transaction(() => {
        const permit = authorizations.requirePermit(entryId, purpose);
        const table = purpose === 'crop_review' ? 'crop_reviews' : 'exclusion_reviews';
        const review = c.prepare(`SELECT * FROM ${table} WHERE id=? AND entry_id=? AND revision=? AND generation=? AND grant_id=?`).get(reviewId, entryId, revision, permit.generation, permit.grantId);
        const desired = c.prepare('SELECT * FROM desired_renders WHERE entry_id=? AND purpose=?').get(entryId, purpose);
        if (!review || !desired || desired.review_id !== reviewId || Number(desired.revision) !== revision || Number(desired.generation) !== permit.generation || desired.grant_id !== permit.grantId) throw new StudioError(409, 'render_stale_review');
        const old = readAction<{ jobId: string; revision: number }>(db, key, 'analysis_render', digest); if (old) return { ...old, replayed: true };
        if (Number(c.prepare("SELECT COUNT(*) AS n FROM analysis_jobs WHERE state IN ('queued','waiting_capacity')").get()?.n) >= 4) throw new StudioError(409, 'analysis_queue_full');
        if (desired.job_id !== null && desired.state !== 'failed') throw new StudioError(409, 'render_already_admitted');
        const source = c.prepare('SELECT j.submission_id FROM media_refs r JOIN import_jobs j ON j.id=r.job_id WHERE r.entry_id=?').get(entryId);
        if (!source) throw new StudioError(410, 'media_withdrawn');
        const id = randomUUID(), generationId = randomUUID(), stamp = now(), request = { submissionId: String(source.submission_id), entryIds: [entryId], purposes: [purpose], mode: 'manual' };
        c.prepare("INSERT INTO analysis_jobs(id,kind,submission_id,request_json,selection_json,settings_json,fingerprint,state,counts_json,created_at,updated_at) VALUES(?,'render',?,?,?,?,?,'queued',?,?,?)").run(id, source.submission_id, JSON.stringify(request), JSON.stringify([entryId]), JSON.stringify({ reviewId, revision, purpose, generationId }), caps.fingerprint, JSON.stringify({ ...emptyAnalysisCounts(), entries: 1, pendingReviews: 0 }), stamp, stamp);
        c.prepare("INSERT INTO analysis_work_items(id,job_id,entry_id,ordinal,permits_json,state) VALUES(?,?,?,1,?,'queued')").run(randomUUID(), id, entryId, JSON.stringify([permit]));
        c.prepare('INSERT OR IGNORE INTO analysis_entry_checkpoints(entry_id,fingerprint) VALUES(?,?)').run(entryId, caps.fingerprint);
        c.prepare("INSERT INTO render_generations VALUES(?,?,?,?,?,?,?,?, 'pending',?)").run(generationId, entryId, purpose, permit.generation, permit.grantId, reviewId, revision, id, stamp);
        c.prepare("UPDATE desired_renders SET state='queued',job_id=? WHERE entry_id=? AND purpose=?").run(id, entryId, purpose);
        const receipt = { jobId: id, revision }; recordAnalysisAction(db, key, 'analysis_render', digest, receipt, { jobId: id, entryId, purpose, generation: permit.generation });
        return { ...receipt, replayed: false };
      }); coordinator.wake(); return result;
    },
    async capacity() {
      return { workers: await runner.capabilities(), derived: derived.capacity(), availability: coordinator.availability(), concurrency, activeImages:Number(c.prepare('SELECT COUNT(*) n FROM analysis_active_attempts').get()?.n), activeJobs: Number(c.prepare("SELECT COUNT(*) AS n FROM analysis_jobs WHERE state IN ('processing','publishing','cancel_requested')").get()?.n), queuedJobs: Number(c.prepare("SELECT COUNT(*) AS n FROM analysis_jobs WHERE state IN ('queued','waiting_capacity')").get()?.n) };
    },
  };
}
