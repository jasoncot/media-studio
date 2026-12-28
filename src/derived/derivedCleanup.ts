import { StudioError } from '../errors';
import type { DerivedContext } from './derivedTypes';

export async function cleanupDerived(ctx: DerivedContext, jobId: string, attemptId?: string): Promise<void> {
  ctx.stopped(jobId, attemptId); const c = ctx.db.connection;
  const pins = c.prepare(`SELECT p.id FROM derived_job_pins p WHERE p.job_id=?
    AND (? IS NULL OR p.attempt_id=?)
    AND (? IS NOT NULL OR NOT EXISTS(SELECT 1 FROM analysis_active_attempts l WHERE l.attempt_id=p.attempt_id))`)
    .all(jobId, attemptId ?? null, attemptId ?? null,attemptId??null);
  for (const pin of pins) {
    if (!ctx.activeInputPins.has(String(pin.id))) c.prepare('DELETE FROM derived_job_pins WHERE id=?').run(pin.id);
  }
  const artifacts = (attemptId ? c.prepare('SELECT id FROM derived_artifacts WHERE job_id=? AND attempt_id=?').all(jobId, attemptId) : c.prepare('SELECT id FROM derived_artifacts WHERE job_id=?').all(jobId)).map(row => String(row.id));
  for (const id of artifacts) {
    const refs = c.prepare('SELECT * FROM derived_refs WHERE artifact_id=?').all(id);
    for (const ref of refs) {
      try { ctx.authorizations.assertCurrent(ctx.permitForRef(ref)); }
      catch (error) { if (!(error instanceof StudioError && error.status === 403)) throw error; c.prepare('DELETE FROM derived_refs WHERE id=?').run(ref.id); }
    }
    if (c.prepare('SELECT 1 FROM derived_refs WHERE artifact_id=?').get(id)) continue;
    if (c.prepare('SELECT 1 FROM derived_read_pins WHERE artifact_id=?').get(id)) throw new StudioError(409, 'media_in_use');
    if (c.prepare('SELECT 1 FROM derived_job_pins WHERE artifact_id=?').get(id)) throw new StudioError(409, 'media_in_use');
    c.prepare("UPDATE derived_artifacts SET state='deleting' WHERE id=?").run(id);
    await ctx.files.remove(jobId, id);
    c.prepare('DELETE FROM derived_artifacts WHERE id=?').run(id);
  }
  if (attemptId) {
    c.prepare('DELETE FROM derived_publications WHERE attempt_id=?').run(attemptId);
    c.prepare('DELETE FROM derived_reservations WHERE attempt_id=?').run(attemptId);
  } else {
    c.prepare('DELETE FROM derived_publications WHERE attempt_id IN(SELECT id FROM analysis_attempts WHERE job_id=?)').run(jobId);
    c.prepare('DELETE FROM derived_reservations WHERE job_id=?').run(jobId);
  }
}
