import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { derivedFixture } from './fixtures';
const reservation = 67_108_864;

describe('durable derived files', () => {
  it('preparationPublicationKeepsWorkReserved', async () => {
    const f = await derivedFixture(); await f.derived.reserve(f.owner, reservation);
    expect(f.derived.capacity().chargedBytes).toBe(reservation);
    const artifact = await f.derived.stage(f.owner, 'preview', f.stream(), f.spec);
    await f.derived.publish(f.owner, [f.use(artifact.id)]);
    expect(f.derived.capacity().chargedBytes).toBe(reservation);
    await f.derived.finishImage(f.owner);
    expect(f.derived.capacity().chargedBytes).toBe(f.bytes.length);
    const ref = String(f.db.connection.prepare('SELECT id FROM derived_refs').get()!.id);
    const chunks: Uint8Array[] = [];
    await f.derived.withRead(ref, f.auth.requirePermit(f.j.entry.id, 'crop_review'), async (reader, meta) => {
      expect(meta).toEqual({ mime: 'image/webp', bytes: f.bytes.length, width: 2, height: 1 });
      for await (const bytes of reader) chunks.push(bytes);
    });
    expect(Buffer.concat(chunks)).toEqual(f.bytes);
  });
  it('anotherPurposeKeepsNeutralBytes', async () => {
    const f = await derivedFixture(); await f.derived.reserve(f.owner, reservation);
    const artifact = await f.derived.stage(f.owner, 'preview', f.stream(), f.spec);
    const crop = f.auth.requirePermit(f.j.entry.id, 'crop_review');
    await f.derived.publish(f.owner, [f.use(artifact.id), f.use(artifact.id, 'exclusion_review')]);
    await f.derived.finishImage(f.owner);
    const oldRef = String(f.db.connection.prepare("SELECT id FROM derived_refs WHERE purpose='crop_review'").get()!.id);
    f.auth.revoke(crop.grantId, { expectedRevision: 1, purposes: ['crop_review'], entryIds: null }, randomUUID());
    await f.derived.cleanupOwner(f.owner.jobId);
    await expect(f.derived.withRead(oldRef, crop, async () => {})).rejects.toThrow('purpose_not_authorized');
    expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM derived_refs').get()?.n).toBe(1);
    expect(f.derived.capacity().chargedBytes).toBe(f.bytes.length);
  });
  it('rejectsHashSizeDimensionsAndPrivateMediaPublication', async () => {
    const f = await derivedFixture(); await f.derived.reserve(f.owner, reservation);
    for (const spec of [{ ...f.spec, sha256: 'a'.repeat(64) }, { ...f.spec, bytes: f.spec.bytes + 1 }, { ...f.spec, width: 3 }]) {
      await expect(f.derived.stage(f.owner, 'preview', f.stream(), spec)).rejects.toThrow();
    }
    const raw = Buffer.from([1, 2, 3]);
    const privateArtifact = await f.derived.stage(f.owner, 'rgb', f.stream(raw), { ...f.spec, bytes: 3, width: 1, encoding: 'rgb8', sha256: '039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81' });
    await expect(f.derived.publish(f.owner, [f.use(privateArtifact.id)])).rejects.toThrow('private_derivative');
    expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM derived_refs').get()?.n).toBe(0);
    await f.derived.finishImage(f.owner); expect(f.derived.capacity().chargedBytes).toBe(0);
  });
  it('regrantCannotReadAnOldPurposeReference', async () => {
    const f = await derivedFixture(); await f.derived.reserve(f.owner, reservation);
    const artifact = await f.derived.stage(f.owner, 'preview', f.stream(), f.spec);
    await f.derived.publish(f.owner, [f.use(artifact.id)]); await f.derived.finishImage(f.owner);
    const ref = String(f.db.connection.prepare('SELECT id FROM derived_refs').get()!.id);
    const old = f.auth.requirePermit(f.j.entry.id, 'crop_review');
    f.auth.revoke(old.grantId, { expectedRevision: 1, purposes: ['crop_review'], entryIds: null }, randomUUID());
    f.auth.grant({ submissionId: f.j.job.submissionId, entryIds: [f.j.entry.id], purposes: ['crop_review'], evidenceRef: 'new-purpose', materialKind: 'synthetic', expiresAt: null }, randomUUID());
    await expect(f.derived.withRead(ref, f.auth.requirePermit(f.j.entry.id, 'crop_review'), async () => {})).rejects.toThrow('derivative_not_found');
    await f.derived.cleanupOwner(f.owner.jobId); expect(f.derived.capacity().chargedBytes).toBe(0);
  });
  it('publicationRollsBackItsMetadataTogetherWithItsReferences', async () => {
    const f = await derivedFixture(); await f.derived.reserve(f.owner, reservation);
    const artifact = await f.derived.stage(f.owner, 'preview', f.stream(), f.spec);
    const uses = [f.use(artifact.id)];
    await expect(f.derived.publish(f.owner, uses, () => {
      f.db.connection.prepare("UPDATE analysis_work_items SET checkpoint_json='\"prepared\"' WHERE job_id=?").run(f.owner.jobId);
      throw new Error('metadata_commit_failed');
    })).rejects.toThrow('metadata_commit_failed');
    expect(f.db.connection.prepare('SELECT checkpoint_json FROM analysis_work_items WHERE job_id=?').get(f.owner.jobId)?.checkpoint_json).toBe('{}');
    expect(f.db.connection.prepare('SELECT * FROM derived_refs').all()).toEqual([]);
    expect(f.derived.capacity().chargedBytes).toBe(reservation);
    await f.derived.publish(f.owner, uses, () => {
      f.db.connection.prepare("UPDATE analysis_work_items SET checkpoint_json='\"prepared\"' WHERE job_id=?").run(f.owner.jobId);
      return undefined;
    });
    expect(f.db.connection.prepare('SELECT checkpoint_json FROM analysis_work_items WHERE job_id=?').get(f.owner.jobId)?.checkpoint_json).toBe('"prepared"');
    expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM derived_refs').get()?.n).toBe(1);
  });
  it('anExclusionWorkerCannotBorrowAPrivateCropPreview', async () => {
    const f = await derivedFixture(); await f.derived.reserve(f.owner, reservation);
    const artifact = await f.derived.stage(f.owner, 'crop_preview', f.stream(), f.spec);
    await expect(f.derived.withInput(artifact.id, f.owner, 'exclusion_review', async () => {})).rejects.toThrow('purpose_not_authorized');
  });
  it('oldGenerationCleanupPreservesANewGenerationPublication', async () => {
    const f = await derivedFixture(); await f.derived.reserve(f.owner, reservation);
    const first = await f.derived.stage(f.owner, 'preview', f.stream(), f.spec);
    await f.derived.publish(f.owner, [f.use(first.id), f.use(first.id, 'exclusion_review')]); await f.derived.finishImage(f.owner);
    const old = f.auth.requirePermit(f.owner.entryId, 'crop_review');
    f.auth.revoke(old.grantId, { expectedRevision: 1, purposes: ['crop_review'], entryIds: null }, randomUUID());
    f.auth.grant({ submissionId: f.j.job.submissionId, entryIds: [f.owner.entryId], purposes: ['crop_review'], evidenceRef: 'new-generation', materialKind: 'synthetic', expiresAt: null }, randomUUID());
    const attemptId = randomUUID(), next = { ...f.owner, attemptId };
    const workId = String(f.db.connection.prepare('SELECT id FROM analysis_work_items WHERE job_id=?').get(next.jobId)!.id);
    const permit = f.auth.requirePermit(next.entryId, 'crop_review');
    f.db.connection.prepare("INSERT INTO analysis_attempts VALUES(?,?,?,?,2,'storage-test',?,120000,3600000,?)").run(attemptId, next.jobId, workId, next.entryId, JSON.stringify([permit]), f.now());
    f.db.connection.prepare('DELETE FROM analysis_active_attempts WHERE job_id=?').run(next.jobId);
    f.db.connection.prepare('INSERT INTO analysis_active_attempts VALUES(?,?,?,?,?)').run(attemptId,next.jobId,workId,next.entryId,f.now());
    await f.derived.reserve(next, reservation);
    const second = await f.derived.stage(next, 'preview', f.stream(), f.spec);
    await f.derived.publish(next, [{ artifactId: second.id, permit, preparedId: null, reviewId: null, reviewRevision: null }]); await f.derived.finishImage(next);
    await f.derived.cleanupOwner(next.jobId);
    expect(f.db.connection.prepare('SELECT purpose,generation FROM derived_refs ORDER BY purpose').all()).toEqual([{ purpose: 'crop_review', generation: 3 }, { purpose: 'exclusion_review', generation: 1 }]);
    expect(f.derived.capacity().chargedBytes).toBe(f.bytes.length * 2);
  });
});
