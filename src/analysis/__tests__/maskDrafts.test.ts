import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { derivedFixture } from '../../derived/__tests__/fixtures';
import { createMaskDrafts } from '../maskDrafts';
import type { MaskOperation, PreparedImage } from '../../../shared/analysisDtos';

const rectangle: MaskOperation = { kind: 'rectangle', mode: 'exclude', box: { x: 10, y: 20, width: 30, height: 40 } };
async function fixture() {
  const f = await derivedFixture(), preparedId = randomUUID();
  const prepared: PreparedImage = { id: preparedId, entryId: f.owner.entryId, sourceSha256: 'a'.repeat(64), encodedWidth: 1000, encodedHeight: 500, uprightWidth: 1000, uprightHeight: 500, orientation: 1, sourceToUpright: [1, 0, 0, 0, 1, 0, 0, 0, 1], analysisWidth: 1000, analysisHeight: 500, uprightToAnalysis: [1, 0, 0, 0, 1, 0, 0, 0, 1], preprocessingId: 'geometry-fixture', previewId: randomUUID(), thumbnailId: randomUUID() };
  f.db.connection.prepare('INSERT INTO prepared_images VALUES(?,?,?,?)').run(preparedId, f.owner.entryId, JSON.stringify(prepared), f.now());
  const permit = f.auth.requirePermit(f.owner.entryId, 'exclusion_review');
  f.db.connection.prepare('INSERT INTO prepared_uses VALUES(?,?,?,?,?,?)').run(preparedId, f.owner.entryId, permit.purpose, permit.generation, permit.grantId, f.now());
  const drafts = createMaskDrafts({ db: f.db, authorizations: f.auth, now: f.now });
  const input = { preparedId, basisRunId: null, baseReviewRevision: 0 };
  return { ...f, drafts, input, permit };
}
describe('bounded exclusion edit drafts', () => {
  it('draftChunkReplayCannotRewriteHistory', async () => {
    const f = await fixture(), key = randomUUID();
    const draft = f.drafts.create(f.owner.entryId, f.input, key);
    expect(draft.expiresAt).toBe(f.now() + 86_400_000);
    expect(f.drafts.create(f.owner.entryId, f.input, key).id).toBe(draft.id);
    const chunkKey = randomUUID(); const chunk = f.drafts.append(draft.id, 0, [rectangle], chunkKey);
    expect(f.drafts.append(draft.id, 0, [rectangle], chunkKey)).toEqual({ ...chunk, replayed: true });
    expect(() => f.drafts.append(draft.id, 0, [{ ...rectangle, mode: 'restore' }], randomUUID())).toThrow('mask_chunk_conflict');
    expect(f.drafts.readForSave(draft.id, f.owner.entryId, 0).operations).toEqual([rectangle]);
  });
  it('rejectsGapsAndEnforcesChunkOperationAndPointLimits', async () => {
    const f = await fixture(), draft = f.drafts.create(f.owner.entryId, f.input, randomUUID());
    expect(() => f.drafts.append(draft.id, 1, [rectangle], randomUUID())).toThrow('mask_chunk_gap');
    expect(() => f.drafts.append(draft.id, 0, Array.from({ length: 33 }, () => rectangle), randomUUID())).toThrow('mask_edit_limit');
    const points = Array.from({ length: 129 }, (_, i) => ({ x: i, y: 10 }));
    expect(() => f.drafts.append(draft.id, 0, [{ kind: 'polygon', mode: 'exclude', points }], randomUUID())).toThrow('mask_edit_limit');
    f.drafts.append(draft.id, 0, [{ kind: 'polygon', mode: 'exclude', points: points.slice(0, 128) }], randomUUID());
    expect(f.drafts.readForSave(draft.id, f.owner.entryId, 0).operations).toHaveLength(1);
  });
  it('limitsTheWholeDraftTo1024Operations', async () => {
    const f = await fixture(), draft = f.drafts.create(f.owner.entryId, f.input, randomUUID());
    for (let index = 0; index < 32; index++) f.drafts.append(draft.id, index, Array.from({ length: 32 }, () => rectangle), randomUUID());
    expect(f.drafts.readForSave(draft.id, f.owner.entryId, 0).operations).toHaveLength(1024);
    expect(() => f.drafts.append(draft.id, 32, [rectangle], randomUUID())).toThrow('mask_edit_limit');
    expect(() => f.drafts.append(draft.id, 256, [rectangle], randomUUID())).toThrow('mask_edit_limit');
  });
  it('expiredOrRegrantedDraftsCannotBeRevived', async () => {
    const f = await fixture(), draft = f.drafts.create(f.owner.entryId, f.input, randomUUID()), key = randomUUID();
    f.drafts.append(draft.id, 0, [rectangle], key); f.advance(86_400_000);
    expect(() => f.drafts.append(draft.id, 0, [rectangle], key)).toThrow('mask_draft_expired');
    f.drafts.expire(); expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM mask_draft_chunks').get()?.n).toBe(0);
    f.auth.revoke(f.permit.grantId, { expectedRevision: 1, purposes: ['exclusion_review'], entryIds: null }, randomUUID());
    f.auth.grant({ submissionId: f.j.job.submissionId, entryIds: [f.owner.entryId], purposes: ['exclusion_review'], evidenceRef: 'new-draft-purpose', materialKind: 'synthetic', expiresAt: null }, randomUUID());
    expect(() => f.drafts.readForSave(draft.id, f.owner.entryId, 0)).toThrow('purpose_not_authorized');
  });
  it('requiresTheSameSourceBasisAndCurrentReviewRevision', async () => {
    const f = await fixture(), draft = f.drafts.create(f.owner.entryId, f.input, randomUUID());
    expect(() => f.drafts.create(f.owner.entryId, { ...f.input, preparedId: randomUUID() }, randomUUID())).toThrow('prepared_image_not_found');
    expect(() => f.drafts.readForSave(draft.id, f.owner.entryId, 1)).toThrow('review_revision_conflict');
    expect(() => f.drafts.readForSave(draft.id, randomUUID(), 0)).toThrow();
    expect(() => f.drafts.append(draft.id, 0, [{ kind: 'brush', mode: 'restore', radius: Infinity, points: [{ x: 5, y: 5 }] }], randomUUID())).toThrow();
    expect(() => f.drafts.append(draft.id, 0, [{ kind: 'polygon', mode: 'exclude', points: [{ x: 0, y: 0 }, { x: 1, y: 2 }, { x: 1001, y: 0 }] }], randomUUID())).toThrow();
  });
  it('detectsMissingStoredChunksAndAConcurrentReview', async () => {
    const f = await fixture(), draft = f.drafts.create(f.owner.entryId, f.input, randomUUID());
    f.drafts.append(draft.id, 0, [rectangle], randomUUID()); f.drafts.append(draft.id, 1, [rectangle], randomUUID());
    f.db.connection.prepare('DELETE FROM mask_draft_chunks WHERE draft_id=? AND chunk_index=0').run(draft.id);
    expect(() => f.drafts.readForSave(draft.id, f.owner.entryId, 0)).toThrow('mask_chunk_gap');
    f.db.connection.prepare('INSERT INTO exclusion_reviews VALUES(?,?,1,?,NULL,?,?,?,?)').run(randomUUID(), f.owner.entryId, f.input.preparedId, f.permit.generation, f.permit.grantId, '{}', f.now());
    expect(() => f.drafts.readForSave(draft.id, f.owner.entryId, 0)).toThrow('review_revision_conflict');
  });
  it('regrantCannotReplayAFreshDraftCreationKey', async () => {
    const f = await fixture(), key = randomUUID();
    f.drafts.create(f.owner.entryId, f.input, key);
    f.auth.revoke(f.permit.grantId, { expectedRevision: 1, purposes: ['exclusion_review'], entryIds: null }, randomUUID());
    expect(() => f.drafts.create(f.owner.entryId, f.input, key)).toThrow('purpose_not_authorized');
    f.auth.grant({ submissionId: f.j.job.submissionId, entryIds: [f.owner.entryId], purposes: ['exclusion_review'], evidenceRef: 'renewed', materialKind: 'synthetic', expiresAt: null }, randomUUID());
    expect(() => f.drafts.create(f.owner.entryId, f.input, key)).toThrow('purpose_not_authorized');
  });
  it('anExactChunkRetryCannotReopenASavedDraft', async () => {
    const f = await fixture(), draft = f.drafts.create(f.owner.entryId, f.input, randomUUID());
    const first = f.drafts.append(draft.id, 0, [rectangle], randomUUID());
    f.db.connection.prepare("UPDATE mask_drafts SET state='saved' WHERE id=?").run(draft.id);
    expect(f.drafts.append(draft.id, 0, [rectangle], randomUUID())).toEqual({ ...first, replayed: true });
    expect(f.db.connection.prepare('SELECT state FROM mask_drafts WHERE id=?').get(draft.id)?.state).toBe('saved');
    expect(() => f.drafts.append(draft.id, 1, [rectangle], randomUUID())).toThrow('mask_draft_saved');
  });
});
