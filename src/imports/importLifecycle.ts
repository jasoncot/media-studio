import { StudioError } from '../errors';
import type { StudioDatabase } from '../storage/storageTypes';
import type { StudioIntake, WithUploadGuard } from '../intake/intakeTypes';
import type { OriginalStore } from '../originals/originalTypes';
import type { ImportReports } from '../review/reviewTypes';
import { requireUuid } from '../submissions/validation';
import { actionDigest, readAction, recordAction } from './actionJournal';
import { createImportJournal } from './importJournal';
import type { ImportCoordinator } from './importCoordinator';
import type { ImportEntry } from './importTypes';
import type { AnalysisLifecycle } from '../analysis/analysisLifecycle';

export interface WithdrawalResult { submissionId: string; importId: string | null; cleanupPending: boolean; replayed: boolean }
export interface ImportLifecycle {
  withdraw(submissionId: string, key: string): Promise<WithdrawalResult>;
  sweep(): Promise<void>; recover(): Promise<void>; close(): Promise<void>;
}
export function createImportLifecycle(deps: { db: StudioDatabase; coordinator: ImportCoordinator; intake: StudioIntake; originals: OriginalStore; reports: ImportReports; uploadGuard: WithUploadGuard; now: () => number; analysis: Pick<AnalysisLifecycle, 'withdrawSubmission'> }): ImportLifecycle {
  const { db, coordinator, intake, originals, now } = deps; const c = db.connection;
  const journal = createImportJournal(db, now); const pending = new Map<string, Promise<void>>();
  let closed = false; let closing: Promise<void> | undefined;
  function cleanup(submissionId: string): Promise<void> {
    const previous = pending.get(submissionId); if (previous) return previous;
    const task = (async () => {
      const marker = c.prepare('SELECT * FROM media_withdrawals WHERE submission_id=?').get(submissionId);
      if (!marker || marker.state === 'complete') return;
      await deps.analysis.withdrawSubmission(submissionId);
      const jobId = marker.job_id === null ? null : String(marker.job_id);
      if (jobId) {
        await coordinator.cancel(jobId);
        await originals.cleanup(jobId);
        journal.releaseArchiveLease(jobId);
      }
      await intake.cancel(submissionId);
      db.transaction(() => {
        if (jobId) {
          c.prepare('DELETE FROM entry_reviews WHERE entry_id IN (SELECT id FROM import_entries WHERE job_id=?)').run(jobId);
          c.prepare('DELETE FROM entry_claims WHERE job_id=?').run(jobId);
          c.prepare('DELETE FROM declaration_documents WHERE job_id=?').run(jobId);
          c.prepare("UPDATE import_requests SET result_json=NULL WHERE job_id=? AND operation IN ('review','acknowledge')").run(jobId);
          for (const row of c.prepare('SELECT id,data_json FROM import_entries WHERE job_id=?').all(jobId)) {
            const entry = JSON.parse(String(row.data_json)) as ImportEntry;
            c.prepare('UPDATE import_entries SET data_json=? WHERE id=?').run(JSON.stringify({ ...entry, header: null, displayPath: null, pathKey: null, candidateId: null, rawNameSha256: null, reasonCode: 'media_withdrawn', outcome: 'not_processed' }), row.id);
          }
          c.prepare('UPDATE import_jobs SET settings_json=?,retire_at=NULL,cleanup_pending=0,updated_at=? WHERE id=?').run(JSON.stringify({ manifestPath: null, defaults: { profileRef: null, permissionRef: null }, folders: [] }), now(), jobId);
        }
        c.prepare("UPDATE submissions SET name='Withdrawn contribution',declared_sha256=NULL WHERE id=?").run(submissionId);
        c.prepare("UPDATE media_withdrawals SET state='complete',updated_at=? WHERE submission_id=?").run(now(), submissionId);
      });
    })().catch(() => {
      // Durable tombstone, charges and intents remain available for the next sweep.
      if (c.prepare('SELECT job_id FROM media_withdrawals WHERE submission_id=?').get(submissionId)?.job_id) c.prepare('UPDATE import_jobs SET cleanup_pending=1 WHERE submission_id=?').run(submissionId);
    });
    pending.set(submissionId, task); void task.finally(() => pending.delete(submissionId)).catch(() => undefined); return task;
  }
  async function sweep(): Promise<void> {
    if (closed) return;
    for (const row of c.prepare("SELECT submission_id FROM media_withdrawals WHERE state='pending'").all()) await cleanup(String(row.submission_id));
    for (const row of c.prepare("SELECT j.submission_id FROM import_jobs j JOIN studio_uploads u ON u.id=j.upload_id WHERE j.state IN ('completed','completed_with_issues') AND j.cleanup_pending=0 AND j.retire_at<=? AND (u.state='bytes_verified' OR (u.state='deleting' AND u.delete_reason='retired'))").all(now())) {
      try { await intake.retire(String(row.submission_id)); } catch { /* Intake persists failed deletion and keeps its charge. */ }
    }
  }
  const timer = setInterval(() => { void sweep().catch(() => undefined); }, 60_000); timer.unref();
  return {
    withdraw(submissionId, key) {
      return Promise.resolve().then(() => {
      if (closed) throw new StudioError(503, 'service_closing');
      requireUuid(submissionId, 'invalid_submission_id'); requireUuid(key, 'invalid_idempotency_key');
      const digest = actionDigest('withdraw', { submissionId });
      const result = db.transaction(() => {
        if (!c.prepare('SELECT 1 FROM submissions WHERE id=?').get(submissionId)) throw new StudioError(404, 'submission_not_found');
        const replay = readAction<WithdrawalResult>(db, key, 'withdraw', digest);
        const marker = c.prepare('SELECT * FROM media_withdrawals WHERE submission_id=?').get(submissionId);
        if (replay) return { ...replay, cleanupPending: marker?.state !== 'complete', replayed: true };
        const job = journal.getForSubmission(submissionId);
        if (!marker) {
          c.prepare("INSERT INTO media_withdrawals VALUES(?,?,'pending',?,?)").run(submissionId, job?.id ?? null, now(), now());
          if (job) {
            c.prepare('INSERT INTO media_deletions SELECT sha256,? FROM media_refs WHERE job_id=? ON CONFLICT DO NOTHING').run(now(), job.id);
            c.prepare('DELETE FROM media_refs WHERE job_id=?').run(job.id);
            c.prepare("UPDATE import_jobs SET state='withdrawn',active_attempt_id=NULL,cleanup_pending=1,retire_at=NULL,report_revision=report_revision+1,updated_at=? WHERE id=?").run(now(), job.id);
          }
        }
        const value: WithdrawalResult = { submissionId, importId: job?.id ?? null, cleanupPending: marker?.state !== 'complete', replayed: false };
        recordAction(db, key, 'withdraw', digest, value, job?.id ?? null); return value;
      });
      void cleanup(submissionId); return result;
      });
    },
    sweep, recover: sweep,
    close() { closing ??= (async () => { closed = true; clearInterval(timer); await Promise.allSettled([...pending.values()]); })(); return closing; },
  };
}
