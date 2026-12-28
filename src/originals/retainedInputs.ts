import { randomUUID } from 'node:crypto';
import { StudioError } from '../errors';
import { requireUuid } from '../submissions/validation';
import type { TechnicalMetadata } from '../imports/importTypes';
import type { OriginalContext } from './originalContext';

export interface RetainedInput { pinId: string; entryId: string; sha256: string; path: string; bytes: number; metadata: TechnicalMetadata }
export interface SourceOwner { kind: 'analysis' | 'media_read'; id: string }

export async function withRetainedInput<T>(ctx: OriginalContext, entryId: string, owner: SourceOwner, work: (source: RetainedInput) => Promise<T>): Promise<T> {
  requireUuid(entryId, 'invalid_entry_id'); requireUuid(owner.id, 'invalid_source_owner');
  if (owner.kind !== 'analysis' && owner.kind !== 'media_read') throw new StudioError(400, 'invalid_source_owner');
  const c = ctx.db.connection, pin = randomUUID(); let hash: string | null = null;
  function current() {
    const row = c.prepare(`SELECT r.*,b.physical_state FROM media_refs r JOIN media_blobs b ON b.sha256=r.sha256 JOIN import_jobs j ON j.id=r.job_id
      WHERE r.entry_id=? AND r.kind='image' AND j.state IN ('completed','completed_with_issues')
      AND NOT EXISTS(SELECT 1 FROM media_withdrawals w WHERE w.submission_id=j.submission_id)`).get(entryId);
    if (!row) throw new StudioError(410, 'media_withdrawn');
    if (row.physical_state !== 'live' || !row.metadata_json) throw new StudioError(507, 'media_storage_corrupt');
    if (owner.kind === 'analysis' && !c.prepare(`SELECT 1 FROM analysis_attempts a JOIN analysis_jobs j ON j.id=a.job_id
      JOIN analysis_active_attempts l ON l.attempt_id=a.id AND l.job_id=a.job_id AND l.entry_id=a.entry_id AND l.work_item_id=a.work_item_id
      WHERE a.id=? AND a.entry_id=? AND a.fingerprint=j.fingerprint AND j.state IN ('processing','publishing')`).get(owner.id, entryId)) throw new StudioError(409, 'analysis_attempt_conflict');
    return row;
  }
  const initial = current();
  try {
    const source = await ctx.withBlob(String(initial.sha256), async () => {
      const row = current(); hash = String(row.sha256);
      c.prepare('INSERT INTO source_pins VALUES(?,?,?,?,?,?,?)').run(pin, entryId, hash, row.job_id, owner.kind, owner.id, ctx.now());
      ctx.activeSourcePins.add(pin);
      const path = ctx.files.objectPath(hash), actual = await ctx.files.hash(path);
      if (actual.sha256 !== hash || actual.bytes !== Number((c.prepare('SELECT bytes FROM media_blobs WHERE sha256=?').get(hash))?.bytes)) throw new StudioError(507, 'media_storage_corrupt');
      current();
      return { pinId: pin, entryId, sha256: hash, path, bytes: actual.bytes, metadata: JSON.parse(String(row.metadata_json)) as TechnicalMetadata };
    });
    return await work(source);
  } finally {
    ctx.activeSourcePins.delete(pin);
    if (hash !== null) await ctx.withBlob(hash, () => {
      if (owner.kind === 'analysis' && c.prepare("SELECT 1 FROM analysis_worker_runs WHERE attempt_id=? AND state!='stopped'").get(owner.id)) throw new StudioError(409, 'media_in_use');
      c.prepare('DELETE FROM source_pins WHERE id=?').run(pin);
    });
  }
}

export async function reconcileAnalysisPins(ctx: OriginalContext, jobId: string, attemptId?: string): Promise<void> {
  requireUuid(jobId, 'invalid_analysis_id');
  const c = ctx.db.connection;
  const stopped = (): void => {
    const running=attemptId?c.prepare("SELECT 1 FROM analysis_worker_runs WHERE job_id=? AND attempt_id=? AND state!='stopped'").get(jobId,attemptId):c.prepare("SELECT 1 FROM analysis_worker_runs WHERE job_id=? AND state!='stopped'").get(jobId);
    if(running)throw new StudioError(409,'media_in_use');
  };
  stopped();
  const pins = c.prepare("SELECT p.id,p.sha256 FROM source_pins p JOIN analysis_attempts a ON a.id=p.owner_id WHERE p.kind='analysis' AND a.job_id=? AND (? IS NULL OR a.id=?) AND (? IS NOT NULL OR NOT EXISTS(SELECT 1 FROM analysis_active_attempts l WHERE l.attempt_id=a.id))").all(jobId,attemptId??null,attemptId??null,attemptId??null);
  for (const pin of pins) await ctx.withBlob(String(pin.sha256), () => {
    stopped();
    if (!ctx.activeSourcePins.has(String(pin.id))) c.prepare("DELETE FROM source_pins WHERE id=? AND kind='analysis' AND owner_id IN(SELECT a.id FROM analysis_attempts a WHERE a.job_id=? AND (? IS NOT NULL OR NOT EXISTS(SELECT 1 FROM analysis_active_attempts l WHERE l.attempt_id=a.id)))").run(pin.id, jobId,attemptId??null);
  });
}
