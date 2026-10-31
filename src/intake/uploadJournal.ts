import { randomUUID } from 'node:crypto';
import type { SQLOutputValue } from 'node:sqlite';
import { StudioError } from '../errors';
import type { StudioDatabase } from '../storage/storageTypes';
import { UPLOAD_LIFETIME_MS } from './intakeTypes';
import type { IntakeCapacity, UploadChange, UploadJournal, UploadRecord } from './intakeTypes';

function record(row: Record<string, SQLOutputValue>): UploadRecord {
  return {
    id: String(row.id), submissionId: String(row.submission_id), state: row.state as UploadRecord['state'],
    declaredBytes: Number(row.declared_bytes), committedBytes: Number(row.committed_bytes),
    createdAt: Number(row.created_at), expiresAt: Number(row.expires_at),
    actualSha256: row.actual_sha256 === null ? null : String(row.actual_sha256),
    failureCode: row.failure_code === null ? null : String(row.failure_code),
    deleteReason: row.delete_reason as UploadRecord['deleteReason'],
    declaredSha256: row.declared_sha256 === null ? null : String(row.declared_sha256),
  };
}

export function createUploadJournal(db: StudioDatabase, now: () => number): UploadJournal {
  const c = db.connection;
  const select = 'SELECT u.*,s.declared_sha256 FROM studio_uploads u JOIN submissions s ON s.id=u.submission_id';
  const find = (column: 'id' | 'submission_id', id: string): UploadRecord | null => {
    const row = c.prepare(`${select} WHERE u.${column}=?`).get(id);
    return row ? record(row) : null;
  };
  const capacity = (limitBytes: number): IntakeCapacity => {
    const reservedBytes = Number(c.prepare("SELECT COALESCE(SUM(declared_bytes),0) AS bytes FROM studio_uploads WHERE state NOT IN ('cancelled','expired','retired')").get()?.bytes);
    if (!Number.isSafeInteger(limitBytes) || !Number.isSafeInteger(reservedBytes) || reservedBytes > limitBytes) throw new Error('intake_quota_below_reserved');
    const active = c.prepare("SELECT id FROM studio_uploads WHERE state IN ('allocating','uploading','verifying')").get();
    return { limitBytes, reservedBytes, availableBytes: limitBytes - reservedBytes, activeUploadId: active ? String(active.id) : null };
  };
  return {
    get: id => find('id', id),
    getForSubmission: id => find('submission_id', id),
    list: () => c.prepare(`${select} ORDER BY u.created_at,u.id`).all().map(record),
    capacity,
    reserve(submissionId, quotaBytes): { record: UploadRecord; replayed: boolean } {
      return db.transaction(() => {
        const previous = find('submission_id', submissionId);
        if (previous) return { record: previous, replayed: true };
        const submission = c.prepare('SELECT declared_bytes FROM submissions WHERE id=?').get(submissionId);
        if (!submission) throw new StudioError(404, 'submission_not_found');
        const budget = capacity(quotaBytes);
        if (budget.activeUploadId) throw new StudioError(409, 'studio_upload_active');
        const bytes = Number(submission.declared_bytes);
        if (bytes > budget.availableBytes) throw new StudioError(507, 'intake_quota_exceeded');
        const id = randomUUID(); const created = now();
        c.prepare(`INSERT INTO studio_uploads(id,submission_id,state,declared_bytes,committed_bytes,created_at,expires_at)
          VALUES(?,?,'allocating',?,0,?,?)`).run(id, submissionId, bytes, created, created + UPLOAD_LIFETIME_MS);
        return { record: find('id', id)!, replayed: false };
      });
    },
    transition(id, expected, change): UploadRecord {
      return db.transaction(() => {
        const current = find('id', id);
        if (!current) throw new StudioError(404, 'upload_not_found');
        if (!expected.includes(current.state)) throw new StudioError(409, 'upload_state_conflict');
        const columns = { state: 'state', committedBytes: 'committed_bytes', actualSha256: 'actual_sha256', failureCode: 'failure_code', deleteReason: 'delete_reason' } as const;
        const keys = Object.keys(change) as Array<keyof UploadChange>;
        if (keys.length) c.prepare(`UPDATE studio_uploads SET ${keys.map(key => `${columns[key]}=?`).join(',')} WHERE id=?`)
          .run(...keys.map(key => change[key] ?? null), id);
        return find('id', id)!;
      });
    },
  };
}
