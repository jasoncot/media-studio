import { MAX_ARCHIVE_ENTRIES } from '../../shared/archiveLimits';
import { createHash, randomUUID } from 'node:crypto';
import type { SQLOutputValue } from 'node:sqlite';
import { StudioError } from '../errors';
import type { StudioDatabase } from '../storage/storageTypes';
import { requireUuid } from '../submissions/validation';
import { emptyImportCounts, TERMINAL_IMPORT_STATES } from './importTypes';
import type { ImportAttempt, ImportEntry, ImportJournal, ImportSettings, ImportSummary, WorkerRun } from './importTypes';

type Row = Record<string, SQLOutputValue>;
const activeStates = "('hashing','inventory','streaming','validating','publishing','cancel_requested')";
const textOrNull = (value: SQLOutputValue): string | null => value === null ? null : String(value);
function summary(r: Row): ImportSummary {
  return {
    id: String(r.id), uploadId: String(r.upload_id), submissionId: String(r.submission_id), settings: r.state==='withdrawn'?{manifestPath:null,defaults:{profileRef:null,permissionRef:null},folders:[]}:JSON.parse(String(r.settings_json)) as ImportSettings,
    state: r.state as ImportSummary['state'], importerId: String(r.importer_id), activeAttemptId: textOrNull(r.active_attempt_id),
    createdAt: Number(r.created_at), updatedAt: Number(r.updated_at), inventoryComplete: Boolean(r.inventory_complete),
    reportRevision: Number(r.report_revision), counts: JSON.parse(String(r.counts_json)) as ImportSummary['counts'],
    elapsedMs: Number(r.elapsed_ms), retryCount: Number(r.retry_count), cleanupPending: Boolean(r.cleanup_pending),
    acknowledgedAt: r.acknowledged_at === null ? null : Number(r.acknowledged_at), retireAt: r.retire_at === null ? null : Number(r.retire_at), reasonCode: textOrNull(r.reason_code),
  };
}
function worker(r: Row): WorkerRun {
  return { id: String(r.id), jobId: textOrNull(r.job_id), attemptId: textOrNull(r.attempt_id), studioId: String(r.studio_id), kind: r.kind as WorkerRun['kind'], entryId: textOrNull(r.entry_id), unitName: String(r.unit_name), cgroupPath: textOrNull(r.cgroup_path), state: r.state as WorkerRun['state'] };
}
export function createImportJournal(db: StudioDatabase, now: () => number): ImportJournal {
  const c = db.connection;
  const lookup = c.prepare('SELECT data_json FROM import_entries WHERE job_id=? AND ordinal=?');
  const entryByOrdinal = (jobId: string, ordinal: number): ImportEntry | null => {
    const row = lookup.get(jobId, ordinal);
    return row ? JSON.parse(String(row.data_json)) as ImportEntry : null;
  };
  const find = (column: 'id' | 'submission_id', id: string): ImportSummary | null => {
    const row = c.prepare(`SELECT * FROM import_jobs WHERE ${column}=?`).get(id); return row ? summary(row) : null;
  };
  const requireJob = (id: string): ImportSummary => { const job = find('id', id); if (!job) throw new StudioError(404, 'import_not_found'); return job; };
  const requireAttempt = (jobId: string, attemptId: string | null): ImportSummary => {
    const job = requireJob(jobId); if (job.activeAttemptId !== attemptId) throw new StudioError(409, 'import_attempt_conflict'); return job;
  };
  return {
    get: id => find('id', id), getForSubmission: id => find('submission_id', id),
    entry: entryByOrdinal,
    entries: jobId => c.prepare('SELECT data_json FROM import_entries WHERE job_id=? ORDER BY ordinal').all(jobId).map(row => JSON.parse(String(row.data_json)) as ImportEntry),
    start(uploadId, settings, key, importerId) {
      requireUuid(uploadId, 'invalid_upload_id'); requireUuid(key, 'invalid_idempotency_key');
      // Fixed property order makes internal callers independent of object insertion order.
      const settingsJson = JSON.stringify({ manifestPath: settings.manifestPath, defaults: { profileRef: settings.defaults.profileRef, permissionRef: settings.defaults.permissionRef }, folders: settings.folders.map(f => ({ path: f.path, profileRef: f.profileRef, permissionRef: f.permissionRef })).sort((a,b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0) });
      const settingsHash = createHash('sha256').update(settingsJson).digest('hex');
      const digest = createHash('sha256').update('start\0' + uploadId + '\0' + settingsJson).digest('hex');
      return db.transaction(() => {
        const replay = c.prepare('SELECT * FROM import_requests WHERE key=?').get(key);
        if (replay) {
          if (replay.operation !== 'start' || replay.digest !== digest) throw new StudioError(409, 'import_request_conflict');
          return { job: requireJob(String(replay.job_id)), replayed: true };
        }
        const existing = c.prepare('SELECT * FROM import_jobs WHERE upload_id=?').get(uploadId);
        if (existing) {
          if (existing.settings_hash !== settingsHash) throw new StudioError(409, 'import_settings_conflict');
          c.prepare("INSERT INTO import_requests(key,operation,digest,job_id) VALUES(?,'start',?,?)").run(key,digest,existing.id);
          return { job: summary(existing), replayed: true };
        }
        const upload = c.prepare('SELECT * FROM studio_uploads WHERE id=?').get(uploadId);
        if (!upload) throw new StudioError(404, 'upload_not_found');
        if (upload.state !== 'bytes_verified' || !upload.actual_sha256) throw new StudioError(409, 'archive_not_verified');
        if (Number(c.prepare("SELECT COUNT(*) AS n FROM import_jobs WHERE state IN ('queued','waiting_capacity')").get()?.n) >= 4) throw new StudioError(409, 'import_queue_full');
        const id = randomUUID(); const timestamp = now();
        c.prepare("INSERT INTO import_jobs(id,upload_id,submission_id,settings_json,settings_hash,importer_id,state,created_at,updated_at,counts_json) VALUES(?,?,?,?,?,?,'queued',?,?,?)")
          .run(id,uploadId,upload.submission_id,settingsJson,settingsHash,importerId,timestamp,timestamp,JSON.stringify(emptyImportCounts()));
        c.prepare('INSERT INTO archive_leases VALUES(?,?)').run(uploadId,id);
        c.prepare("INSERT INTO import_requests(key,operation,digest,job_id) VALUES(?,'start',?,?)").run(key,digest,id);
        return { job: requireJob(id), replayed: false };
      });
    },
    claimNext(importerId): ImportAttempt | null {
      return db.transaction(() => {
        if (c.prepare(`SELECT 1 FROM import_jobs WHERE state IN ${activeStates}`).get()) return null;
        const row = c.prepare("SELECT * FROM import_jobs WHERE state IN ('queued','waiting_capacity') ORDER BY (state='waiting_capacity'),created_at,id LIMIT 1").get();
        if (!row) return null;
        const job = summary(row);
        if (job.importerId !== importerId) {
          c.prepare("UPDATE import_jobs SET state='interrupted',reason_code=?,updated_at=?,report_revision=report_revision+1 WHERE id=?").run('importer_version_mismatch',now(),job.id); return null;
        }
        const attempt: ImportAttempt = { id: randomUUID(), jobId: job.id, number: Number(c.prepare('SELECT COALESCE(MAX(number),0)+1 AS n FROM import_attempts WHERE job_id=?').get(job.id)?.n), importerId, startedAt: now(), elapsedBeforeMs: job.elapsedMs };
        c.prepare('INSERT INTO import_attempts VALUES(?,?,?,?,?,?)').run(attempt.id,job.id,attempt.number,importerId,attempt.startedAt,attempt.elapsedBeforeMs);
        c.prepare("UPDATE import_jobs SET active_attempt_id=?,state='hashing',updated_at=?,report_revision=report_revision+1 WHERE id=?").run(attempt.id,now(),job.id);
        return attempt;
      });
    },
    transition(jobId, attemptId, expected, change) {
      return db.transaction(() => {
        const job = requireAttempt(jobId, attemptId);
        if (!expected.includes(job.state)) throw new StudioError(409, 'import_state_conflict');
        const columns = { state: 'state', activeAttemptId: 'active_attempt_id', inventoryComplete: 'inventory_complete', counts: 'counts_json', elapsedMs: 'elapsed_ms', retryCount: 'retry_count', cleanupPending: 'cleanup_pending', acknowledgedAt: 'acknowledged_at', retireAt: 'retire_at', reasonCode: 'reason_code' } as const;
        const keys = Object.keys(change) as Array<keyof typeof change>;
        const values = keys.map(k => { const value = change[k]; return typeof value === 'object' && value !== null ? JSON.stringify(value) : typeof value === 'boolean' ? Number(value) : value ?? null; });
        if (keys.length) c.prepare(`UPDATE import_jobs SET ${keys.map(k => columns[k] + '=?').join(',')},updated_at=?,report_revision=report_revision+1 WHERE id=?`).run(...values,now(),jobId);
        return requireJob(jobId);
      });
    },
    checkpointEntry(jobId, attemptId, ordinal, change) {
      return db.transaction(() => {
        const job = requireAttempt(jobId, attemptId);
        if (TERMINAL_IMPORT_STATES.some(s => s === job.state) || job.state === 'cancel_requested') throw new StudioError(409, 'import_attempt_conflict');
        if (!Number.isInteger(ordinal) || ordinal < 1 || ordinal > MAX_ARCHIVE_ENTRIES) throw new StudioError(400, 'invalid_entry_ordinal');
        const entry: ImportEntry = entryByOrdinal(jobId, ordinal) ?? { id: randomUUID(), jobId, ordinal, header: null, displayPath: null, pathKey: null, candidateId: null, rawNameSha256: null, payload: 'pending', validation: 'pending', outcome: 'not_processed', reasonCode: null, kind: 'other' };
        Object.assign(entry, change);
        c.prepare('INSERT INTO import_entries(id,job_id,ordinal,data_json) VALUES(?,?,?,?) ON CONFLICT(job_id,ordinal) DO UPDATE SET data_json=excluded.data_json').run(entry.id,jobId,ordinal,JSON.stringify(entry));
        c.prepare('UPDATE import_jobs SET updated_at=?,report_revision=report_revision+1 WHERE id=?').run(now(),jobId); return entry;
      });
    },
    prepareWorker(attemptId, kind, entryId) {
      return db.transaction(() => {
        let jobId: string | null = null;
        if (kind !== 'probe') {
          const attempt = c.prepare('SELECT * FROM import_attempts WHERE id=?').get(attemptId);
          if (!attempt) throw new StudioError(409, 'import_attempt_conflict');
          jobId = String(attempt.job_id); const job = requireAttempt(jobId, attemptId);
          if (!['hashing','inventory','streaming','validating','publishing'].includes(job.state)) throw new StudioError(409, 'import_attempt_conflict');
          if (entryId && !c.prepare('SELECT 1 FROM import_entries WHERE id=? AND job_id=?').get(entryId,jobId)) throw new StudioError(409, 'import_entry_conflict');
        } else if (attemptId !== null || entryId !== null) throw new StudioError(409, 'invalid_probe_identity');
        const id = randomUUID(); const unitName = `studio-media-${db.studioId}-${id}.service`;
        c.prepare("INSERT INTO import_worker_runs(id,job_id,attempt_id,studio_id,kind,entry_id,unit_name,state) VALUES(?,?,?,?,?,?,?,'prepared')").run(id,jobId,attemptId,db.studioId,kind,entryId,unitName);
        return worker(c.prepare('SELECT * FROM import_worker_runs WHERE id=?').get(id)!);
      });
    },
    updateWorker(runId, change): void {
      db.transaction(() => {
        const row = c.prepare('SELECT * FROM import_worker_runs WHERE id=?').get(runId);
        if (!row) throw new StudioError(404, 'worker_not_found');
        if (row.state === 'stopped' && change.state && change.state !== 'stopped') throw new StudioError(409, 'worker_state_conflict');
        if(row.state!=='stopped'&&change.state==='stopped'&&row.attempt_id!==null){
          const attempt=c.prepare('SELECT * FROM import_attempts WHERE id=?').get(row.attempt_id)!;
          const elapsed=Number(attempt.elapsed_before_ms)+Math.max(0,now()-Number(attempt.started_at));
          c.prepare('UPDATE import_jobs SET elapsed_ms=MAX(elapsed_ms,?) WHERE id=?').run(elapsed,attempt.job_id);
        }
        c.prepare('UPDATE import_worker_runs SET cgroup_path=?,state=? WHERE id=?').run(change.cgroupPath === undefined ? row.cgroup_path : change.cgroupPath,change.state ?? row.state,runId);
      });
    },
    getWorker(runId) {
      const row = c.prepare('SELECT * FROM import_worker_runs WHERE id=?').get(runId);
      return row ? worker(row) : null;
    },
    listWorkers: jobId => (jobId ? c.prepare('SELECT * FROM import_worker_runs WHERE job_id=?').all(jobId) : c.prepare('SELECT * FROM import_worker_runs').all()).map(worker),
    releaseArchiveLease(jobId): void {
      db.transaction(() => {
        const job = requireJob(jobId);
        if (!TERMINAL_IMPORT_STATES.some(s => s === job.state) || job.cleanupPending || c.prepare("SELECT 1 FROM import_worker_runs WHERE job_id=? AND state!='stopped'").get(jobId)) throw new StudioError(409, 'archive_in_use');
        c.prepare('DELETE FROM archive_leases WHERE job_id=?').run(jobId);
      });
    },
    listRecoverable: () => c.prepare("SELECT * FROM import_jobs WHERE state NOT IN ('completed','completed_with_issues','rejected','cancelled','withdrawn') OR cleanup_pending=1 ORDER BY created_at,id").all().map(summary),
  };
}
