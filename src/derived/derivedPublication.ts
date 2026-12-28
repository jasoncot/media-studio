import { randomUUID } from 'node:crypto';
import type { ArtifactOwner, ArtifactUse, Permit } from '../analysis/analysisTypes';
import type { DerivedContext } from './derivedTypes';
import { StudioError } from '../errors';

export async function publishDerived(ctx: DerivedContext, owner: ArtifactOwner, uses: ArtifactUse[], commit?: () => undefined): Promise<void> {
  const c = ctx.db.connection;
  if (!uses.length || uses.length > 128) throw new StudioError(422, 'invalid_derivative_uses');
  function validate(): void {
    ctx.owner(owner, true); ctx.stopped(owner.jobId, owner.attemptId);
    const permits = JSON.parse(String(c.prepare('SELECT permits_json FROM analysis_attempts WHERE id=?').get(owner.attemptId)!.permits_json)) as Permit[];
    for (const use of uses) {
      const artifact = ctx.artifact(use.artifactId);
      if (artifact.owner.attemptId !== owner.attemptId || artifact.owner.jobId !== owner.jobId || artifact.owner.entryId !== owner.entryId || use.permit.entryId !== owner.entryId || !['staged', 'promoting', 'published'].includes(artifact.state)) throw new StudioError(409, 'derivative_owner_conflict');
      if (artifact.kind === 'rgb' || artifact.kind === 'mask_work') throw new StudioError(400, 'private_derivative');
      if (artifact.kind === 'crop_preview' && use.permit.purpose !== 'crop_review' || (artifact.kind === 'auto_mask' || artifact.kind === 'effective_mask') && use.permit.purpose !== 'exclusion_review') throw new StudioError(403, 'purpose_not_authorized');
      ctx.authorizations.assertCurrent(use.permit);
      if (!permits.some(p => p.entryId === use.permit.entryId && p.purpose === use.permit.purpose && p.generation === use.permit.generation && p.grantId === use.permit.grantId)) throw new StudioError(409, 'analysis_attempt_conflict');
    }
  }
  ctx.db.transaction(() => {
    validate();
    const old = c.prepare('SELECT uses_json FROM derived_publications WHERE attempt_id=?').get(owner.attemptId);
    if (old && old.uses_json !== JSON.stringify(uses)) throw new StudioError(409, 'derivative_publication_conflict');
    c.prepare('INSERT OR IGNORE INTO derived_publications VALUES(?,?,?)').run(owner.attemptId, JSON.stringify(uses), ctx.now());
    for (const id of new Set(uses.map(use => use.artifactId))) c.prepare("UPDATE derived_artifacts SET state='promoting' WHERE id=? AND committed=0").run(id);
  });
  for (const id of new Set(uses.map(use => use.artifactId))) {
    const artifact = ctx.artifact(id);
    if (!artifact.committed) await ctx.files.promote(owner.jobId, id);
    await ctx.files.verify(ctx.files.path(owner.jobId, id, true), artifact);
  }
  ctx.db.transaction(() => {
    validate();
    const fresh = [...new Set(uses.map(use => use.artifactId))].map(id => ctx.artifact(id)).filter(a => !a.committed);
    const bytes = fresh.reduce((sum, artifact) => sum + artifact.bytes, 0);
    const reservation = c.prepare('SELECT bytes FROM derived_reservations WHERE attempt_id=?').get(owner.attemptId);
    if (!reservation || Number(reservation.bytes) < bytes) throw new StudioError(507, 'derived_reservation_exceeded');
    for (const use of uses) {
      const existing = c.prepare('SELECT id FROM derived_refs WHERE artifact_id=? AND purpose=? AND generation=? AND review_id IS ?').get(use.artifactId, use.permit.purpose, use.permit.generation, use.reviewId);
      if (!existing) c.prepare('INSERT INTO derived_refs VALUES(?,?,?,?,?,?,?,?,?)').run(randomUUID(), use.artifactId, owner.entryId, use.permit.purpose, use.permit.generation, use.permit.grantId, use.preparedId, use.reviewId, use.reviewRevision);
    }
    for (const artifact of fresh) c.prepare("UPDATE derived_artifacts SET state='published',committed=1 WHERE id=?").run(artifact.id);
    c.prepare('UPDATE derived_reservations SET bytes=bytes-? WHERE attempt_id=?').run(bytes, owner.attemptId);
    // SQL-only callback joins prepared/run/review metadata to this final publication transaction.
    // Its narrow return type rejects async callbacks; the runtime check also rejects untyped ones.
    if (commit?.() !== undefined) throw new StudioError(500, 'invalid_publication_commit');
    c.prepare('DELETE FROM derived_publications WHERE attempt_id=?').run(owner.attemptId);
  });
}
