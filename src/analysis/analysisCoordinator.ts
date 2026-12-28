import { randomUUID } from 'node:crypto';
import type { AnalysisCounts, AnalysisJob } from '../../shared/analysisDtos';
import { StudioError } from '../errors';
import { requireUuid } from '../submissions/validation';
import { actionDigest, readAction, recordAnalysisAction } from './analysisActions';
import { emptyAnalysisCounts,analysisBudgetKey } from './analysisJournal';
import { executeAnalysisEntry, readEntryCheckpoint } from './analysisExecution';
import type { AnalysisExecutionDeps, EntryCheckpoint } from './analysisExecution';
import type { AnalysisAttempt, AnalysisCoordinator, Permit } from './analysisTypes';
import { executeRenderEntry } from './renderExecution';

const terminal = (state: string): boolean => ['completed', 'completed_with_issues', 'cancelled', 'withdrawn'].includes(state);
const transient = new Set(['analysis_worker_exit', 'analysis_isolation_unavailable', 'analysis_worker_interrupted', 'image_storage_unavailable']);
export function createAnalysisCoordinator(deps: AnalysisExecutionDeps): AnalysisCoordinator {
  const { db, journal, runner, derived, authorizations, now } = deps, c = db.connection;
  let deferredWake = false;
  let ready = false, closed = false, blocked = false, requested = false, running: Promise<void> | undefined, closing: Promise<void> | undefined;
  let current: { attempt: AnalysisAttempt; controller: AbortController; done: Promise<void> } | undefined;
  const cancellations = new Map<string, Promise<void>>();
  const requireJob = (id: string): AnalysisJob => { requireUuid(id, 'invalid_analysis_id'); const value = journal.get(id); if (!value) throw new StudioError(404, 'analysis_not_found'); return value; };
  const available = (): boolean => ready && !deferredWake && !closed && !blocked;
  function failedRender(jobId: string): void {
    c.prepare("UPDATE render_generations SET state='failed' WHERE job_id=? AND state='pending'").run(jobId);
    c.prepare("UPDATE desired_renders SET state='failed' WHERE job_id=? AND state='queued'").run(jobId);
  }
  function permits(jobId: string): void { for (const row of c.prepare('SELECT permits_json FROM analysis_work_items WHERE job_id=?').all(jobId)) for (const permit of JSON.parse(String(row.permits_json)) as Permit[]) authorizations.assertCurrent(permit); }
  function counts(jobId: string): AnalysisCounts {
    const result = emptyAnalysisCounts();
    for (const row of c.prepare('SELECT state,checkpoint_json FROM analysis_work_items WHERE job_id=?').all(jobId)) {
      const value = JSON.parse(String(row.checkpoint_json)) as EntryCheckpoint;
      result.entries++; if (value.preparedId) { result.prepared++; result.pendingReviews++; }
      if (value.completeness === 'proposed') result.proposed++;
      if (value.completeness === 'incomplete') result.incomplete++;
      if (row.state === 'failed') result.failed++;
    }
    if (journal.get(jobId)?.kind !== 'analysis') result.pendingReviews = 0;
    return result;
  }
  function settle(jobId: string): void {
    const job = requireJob(jobId), count = counts(jobId);
    c.prepare('UPDATE analysis_jobs SET counts_json=?,updated_at=? WHERE id=?').run(JSON.stringify(count), now(), jobId);
    if (['queued', 'processing', 'publishing'].includes(job.state) && !c.prepare("SELECT 1 FROM analysis_work_items WHERE job_id=? AND state NOT IN ('complete','failed','skipped')").get(jobId)) c.prepare('UPDATE analysis_jobs SET state=?,active_attempt_id=NULL,updated_at=? WHERE id=?').run(count.failed || count.incomplete ? 'completed_with_issues' : 'completed', now(), jobId);
  }
  async function stop(jobId?: string): Promise<boolean> { const result = await runner.recover(journal.workers(jobId,true)); if (result.blockedRunIds.length) blocked = true; return result.blockedRunIds.length === 0; }
  async function finishPendingCleanup(jobId: string): Promise<void> {
    if (!requireJob(jobId).cleanupPending) return;
    if (!await stop(jobId)) throw new StudioError(503, 'worker_stop_unconfirmed');
    await deps.originals.reconcileAnalysisPins(jobId);
    try { await derived.cleanupOwner(jobId); }
    catch { throw new StudioError(507, 'derived_cleanup_pending'); }
    c.prepare('UPDATE analysis_jobs SET cleanup_pending=0 WHERE id=?').run(jobId);
  }
  async function cleanup(attempt: AnalysisAttempt): Promise<boolean> {
    if (!await stop(attempt.jobId)) { c.prepare('UPDATE analysis_jobs SET cleanup_pending=1 WHERE id=?').run(attempt.jobId); return false; }
    try {
      await derived.finishImage({ jobId: attempt.jobId, attemptId: attempt.id, entryId: attempt.entryId });
      const pending = !!c.prepare('SELECT 1 FROM derived_reservations WHERE job_id=? UNION ALL SELECT 1 FROM derived_artifacts WHERE job_id=? AND committed=0 LIMIT 1').get(attempt.jobId, attempt.jobId);
      c.prepare('UPDATE analysis_jobs SET cleanup_pending=? WHERE id=?').run(Number(pending), attempt.jobId); return !pending;
    }
    catch { c.prepare('UPDATE analysis_jobs SET cleanup_pending=1 WHERE id=?').run(attempt.jobId); return false; }
  }
  async function execute(attempt: AnalysisAttempt, controller: AbortController): Promise<void> {
    let error: unknown, failed = false;
    try {
      if (!readEntryCheckpoint(deps, attempt).completed) await derived.reserve({ jobId: attempt.jobId, attemptId: attempt.id, entryId: attempt.entryId }, 67_108_864);
      if (journal.get(attempt.jobId)!.kind === 'render') await executeRenderEntry(deps, attempt, controller.signal);
      else if((JSON.parse(String(c.prepare('SELECT settings_json FROM analysis_jobs WHERE id=?').get(attempt.jobId)!.settings_json)) as {recognitionBackfill?:boolean}).recognitionBackfill) {
        if(!deps.recognition)throw new StudioError(503,'recognition_unavailable');
        await deps.recognition(attempt,controller.signal);
      }else await executeAnalysisEntry(deps, attempt, controller.signal);
    } catch (value) { failed = true; error = value; }
    const clean = await cleanup(attempt), job = requireJob(attempt.jobId);
    if (job.activeAttemptId !== attempt.id || terminal(job.state) || job.state === 'cancel_requested') { settle(job.id); return; }
    const code = !clean ? 'derived_cleanup_pending' : controller.signal.aborted ? 'service_interrupted' : error instanceof StudioError ? error.code : 'analysis_io_failed';
    if (!failed && clean) { journal.checkpoint(attempt.id, { workState: 'complete', reasonCode: null }); settle(job.id);if(job.kind==='analysis')deps.onAnalysisCompleted?.(attempt.entryId); return; }
    if (error instanceof StudioError && ['derived_quota_exceeded', 'derived_storage_unavailable'].includes(error.code)) { journal.checkpoint(attempt.id, { workState: 'queued', jobState: 'waiting_capacity', reasonCode: error.code }); settle(job.id); return; }
    if (!clean) { c.prepare("UPDATE analysis_jobs SET state='interrupted',active_attempt_id=NULL,reason_code=?,updated_at=? WHERE id=?").run(code, now(), job.id); failedRender(job.id); settle(job.id); return; }
    try { journal.attempt(attempt.id); }
    catch { c.prepare("UPDATE analysis_jobs SET state='interrupted',active_attempt_id=NULL,reason_code='purpose_ended',updated_at=? WHERE id=?").run(now(), job.id); failedRender(job.id); return; }
    const budgetKey=analysisBudgetKey(db,attempt.jobId,attempt.fingerprint);
    const checkpoint = c.prepare('SELECT retry_count,elapsed_ms FROM analysis_entry_checkpoints WHERE entry_id=? AND fingerprint=?').get(attempt.entryId, budgetKey)!;
    const retry = transient.has(code) && Number(checkpoint.retry_count) < 2 && Number(checkpoint.elapsed_ms) < 120_000 && job.elapsedMs < 3_600_000 && !closed;
    if (retry) c.prepare('UPDATE analysis_entry_checkpoints SET retry_count=retry_count+1 WHERE entry_id=? AND fingerprint=?').run(attempt.entryId, budgetKey);
    else failedRender(job.id);
    const interrupted = transient.has(code) || job.elapsedMs >= 3_600_000 || controller.signal.aborted;
    journal.checkpoint(attempt.id, { workState: retry || interrupted ? 'queued' : 'failed', ...(retry || interrupted ? { jobState: retry ? 'queued' : 'interrupted' } : {}), reasonCode: code });
    settle(job.id);
  }
  function wake(): void {
    deferredWake = false;
    requested = true; if (running || !available() || cancellations.size) return;
    running = (async () => {
      do {
        requested = false; const attemptedCapacity = new Set<string>(), caps = await runner.capabilities();
        while (available() && !cancellations.size) {
          const next = c.prepare("SELECT * FROM analysis_jobs WHERE state IN ('processing','publishing','queued','waiting_capacity') ORDER BY CASE WHEN state IN ('processing','publishing') THEN 0 WHEN state='queued' THEN 1 ELSE 2 END,CASE WHEN kind='evaluation' AND json_extract(settings_json,'$.recognitionBackfill')=1 THEN 0 ELSE 1 END,created_at,id LIMIT 1").get();
          if (!next || attemptedCapacity.has(String(next.id))) break;
          if (next.fingerprint !== caps.fingerprint) { c.prepare("UPDATE analysis_jobs SET state='interrupted',active_attempt_id=NULL,reason_code='analysis_version_mismatch' WHERE id=?").run(next.id); failedRender(String(next.id)); continue; }
          if (Number(next.elapsed_ms) >= 3_600_000) { c.prepare("UPDATE analysis_jobs SET state='interrupted',active_attempt_id=NULL,reason_code='analysis_budget_exhausted' WHERE id=?").run(next.id); continue; }
          let attempt: AnalysisAttempt | null;
          try { attempt = journal.claimNext(); }
          catch (error) {
            if (error instanceof StudioError && error.code === 'analysis_budget_exhausted') { const item = c.prepare("SELECT id FROM analysis_work_items WHERE job_id=? AND state NOT IN ('complete','failed','skipped') ORDER BY ordinal LIMIT 1").get(next.id); if (item) c.prepare("UPDATE analysis_work_items SET state='failed',reason_code='analysis_image_budget_exhausted' WHERE id=?").run(item.id); settle(String(next.id)); continue; }
            if (error instanceof StudioError && error.status === 403) { c.prepare("UPDATE analysis_jobs SET state='interrupted',active_attempt_id=NULL,reason_code='purpose_ended' WHERE id=?").run(next.id); continue; }
            throw error;
          }
          if (!attempt) { settle(String(next.id)); break; }
          const controller = new AbortController(), done = execute(attempt, controller); current = { attempt, controller, done };
          try { await done; } finally { current = undefined; }
          const justFinished=requireJob(attempt.jobId);
          if(justFinished.kind==='analysis'&&justFinished.state==='processing'&&!justFinished.activeAttemptId&&
            c.prepare("SELECT 1 FROM analysis_jobs WHERE state='queued' AND kind='evaluation' AND json_extract(settings_json,'$.recognitionBackfill')=1").get())
            c.prepare("UPDATE analysis_jobs SET state='queued' WHERE id=?").run(justFinished.id);
          if (requireJob(attempt.jobId).state === 'waiting_capacity') attemptedCapacity.add(attempt.jobId);
        }
      } while (requested && available());
    })().catch(() => { blocked = true; }).finally(() => { running = undefined; if (requested && available()) wake(); });
  }
  function cancel(jobId: string): Promise<void> {
    const previous = cancellations.get(jobId); if (previous) return previous;
    const job = requireJob(jobId); if (terminal(job.state) && !job.cleanupPending) return Promise.resolve();
    c.prepare("UPDATE analysis_jobs SET state='cancel_requested',active_attempt_id=NULL,cleanup_pending=1,reason_code='operator_cancelled',updated_at=? WHERE id=? AND state NOT IN ('cancelled','withdrawn')").run(now(), jobId);
    const active = current?.attempt.jobId === jobId ? current : undefined; active?.controller.abort(new Error('analysis_cancelled'));
    const work = (async () => {
      await active?.done; if (!await stop(jobId)) throw new StudioError(503, 'worker_stop_unconfirmed');
      await deps.originals.reconcileAnalysisPins(jobId);
      failedRender(jobId);
      c.prepare("UPDATE analysis_jobs SET state=CASE WHEN state='withdrawn' THEN state ELSE 'cancelled' END,active_attempt_id=NULL,cleanup_pending=1,updated_at=? WHERE id=?").run(now(), jobId);
      await derived.cleanupOwner(jobId);
      c.prepare('UPDATE analysis_jobs SET cleanup_pending=0,updated_at=? WHERE id=?').run(now(), jobId);
    })();
    cancellations.set(jobId, work); void work.finally(() => { cancellations.delete(jobId); if (available()) wake(); }).catch(() => undefined); return work;
  }
  const timer = setInterval(() => { if (!deferredWake) wake(); }, 60_000); timer.unref();
  return {
    wake, cancel, availability: () => ({ ready: ready && !closed && !blocked, reasonCode: closed ? 'service_closing' : blocked ? 'worker_stop_unconfirmed' : ready ? null : 'analysis_recovery_pending' }),
    async retry(id, key) {
      requireUuid(key, 'invalid_idempotency_key'); const job = requireJob(id), caps = await runner.capabilities(); permits(id);
      if (caps.fingerprint !== job.fingerprint) throw new StudioError(409, 'analysis_version_mismatch');
      await finishPendingCleanup(id);
      const digest = actionDigest('analysis_retry', { id });
      const result = db.transaction(() => {
        if (readAction(db, key, 'analysis_retry', digest)) return requireJob(id);
        const latest = requireJob(id); permits(id);
        if (!['interrupted', 'waiting_capacity'].includes(latest.state) || latest.elapsedMs >= 3_600_000) throw new StudioError(409, 'analysis_not_retryable');
        if (Number(c.prepare("SELECT COUNT(*) AS n FROM analysis_jobs WHERE id!=? AND state IN ('queued','waiting_capacity')").get(id)?.n) >= 4) throw new StudioError(409, 'analysis_queue_full');
        c.prepare("UPDATE analysis_work_items SET state='queued' WHERE job_id=? AND state NOT IN ('complete','skipped')").run(id);
        c.prepare("UPDATE analysis_jobs SET state='queued',active_attempt_id=NULL,reason_code=NULL,updated_at=? WHERE id=?").run(now(), id);
        if (job.kind === 'render') { c.prepare("UPDATE render_generations SET state='pending' WHERE job_id=?").run(id); c.prepare("UPDATE desired_renders SET state='queued' WHERE job_id=?").run(id); }
        recordAnalysisAction(db, key, 'analysis_retry', digest, { id }, { jobId: id }); return requireJob(id);
      }); wake(); return result;
    },
    async continue(id, key, currentRuntime=false) {
      requireUuid(key, 'invalid_idempotency_key'); const parent = requireJob(id), caps = await runner.capabilities();
      if (parent.kind !== 'analysis' || !currentRuntime && parent.fingerprint !== caps.fingerprint) throw new StudioError(409, 'analysis_version_mismatch');
      const changed=currentRuntime&&parent.fingerprint!==caps.fingerprint;
      if(changed) {
        const stages=parent.request.mode==='manual'?['prepare'] as const:parent.request.purposes.includes('exclusion_review')?
          ['prepare','face','person','segment'] as const:['prepare','face'] as const;
        for(const stage of stages)if(!caps.stages[stage].available)throw new StudioError(503,caps.stages[stage].reasonCode??'analysis_stage_unavailable');
      }
      await finishPendingCleanup(id);
      const operation=currentRuntime?'analysis_restart_remaining':'analysis_continue';
      const digest = actionDigest(operation, { id });
      const result = db.transaction(() => {
        const old = readAction<{ id: string }>(db, key, operation, digest); if (old) { permits(old.id); return requireJob(old.id); }
        // The parent stays interrupted after a continuation, so without this a second key (another tab) would fork a second child.
        if (c.prepare('SELECT 1 FROM analysis_jobs WHERE parent_continuation_id=?').get(id)) throw new StudioError(409, 'analysis_already_continued');
        if (requireJob(id).state !== 'interrupted') throw new StudioError(409, 'analysis_not_continuable');
        const work = c.prepare("SELECT * FROM analysis_work_items WHERE job_id=? AND state NOT IN ('complete','failed','skipped') ORDER BY ordinal").all(id);
        if (!work.length) throw new StudioError(409, 'analysis_nothing_to_continue');
        for (const item of work) for (const permit of JSON.parse(String(item.permits_json)) as Permit[]) authorizations.assertCurrent(permit);
        if (Number(c.prepare("SELECT COUNT(*) AS n FROM analysis_jobs WHERE state IN ('queued','waiting_capacity')").get()?.n) >= 4) throw new StudioError(409, 'analysis_queue_full');
        const childId = randomUUID(), stamp = now(), request = { ...parent.request, entryIds: work.length <= 100 ? work.map(item => String(item.entry_id)) : null };
        c.prepare("INSERT INTO analysis_jobs(id,kind,submission_id,request_json,selection_json,settings_json,fingerprint,parent_continuation_id,state,counts_json,created_at,updated_at) VALUES(?,'analysis',?,?,?,?,?,?,'queued',?,?,?)").run(childId, parent.request.submissionId, JSON.stringify(request), JSON.stringify(work.map(item => item.entry_id)), changed?JSON.stringify({policy:1}):c.prepare('SELECT settings_json FROM analysis_jobs WHERE id=?').get(id)!.settings_json, changed?caps.fingerprint:parent.fingerprint, id, JSON.stringify({ ...emptyAnalysisCounts(), entries: work.length, pendingReviews: work.length }), stamp, stamp);
        for (const [index, item] of work.entries()) c.prepare("INSERT INTO analysis_work_items(id,job_id,entry_id,ordinal,permits_json,state,checkpoint_json) VALUES(?,?,?,?,?,'queued',?)").run(randomUUID(), childId, item.entry_id, index + 1, item.permits_json, changed?'{}':item.checkpoint_json);
        recordAnalysisAction(db, key, operation, digest, { id: childId }, { jobId: childId }); return requireJob(childId);
      }); wake(); return result;
    },
    async recover(options) {
      if (current) throw new StudioError(409, 'analysis_busy'); ready = false;
      c.prepare("UPDATE analysis_jobs SET state=CASE WHEN state='cancel_requested' THEN state ELSE 'interrupted' END,active_attempt_id=NULL,reason_code='process_interrupted',updated_at=? WHERE active_attempt_id IS NOT NULL").run(now());
      if (!await stop()) return;
      await derived.recover();
      for (const row of c.prepare("SELECT id FROM analysis_jobs WHERE state='cancel_requested'").all()) await cancel(String(row.id));
      blocked = false; ready = true; deferredWake = options?.deferWake ?? false; if (!deferredWake) wake();
    },
    close() {
      closing ??= (async () => { closed = true; clearInterval(timer); if (current) { c.prepare("UPDATE analysis_jobs SET state='interrupted',active_attempt_id=NULL,reason_code='service_interrupted',updated_at=? WHERE id=? AND active_attempt_id=?").run(now(), current.attempt.jobId, current.attempt.id); current.controller.abort(new Error('service_closing')); } await running; await Promise.allSettled([...cancellations.values()]); await stop(); })(); return closing;
    },
  };
}
