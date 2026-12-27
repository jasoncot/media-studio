import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { reviewFixture } from './reviewFixtures';
import { assertAnalysisRunDeletable } from '../regionReview';
import { deferred } from './coordinatorFixtures';
import type { CropReviewInput } from '../../../shared/analysisDtos';

describe('append-only region and exclusion decisions', () => {
  it('oldKeyReturnsOriginalRevision', async () => {
    const f = await reviewFixture(), key = randomUUID();
    const input: CropReviewInput = { expectedRevision: 0, preparedId: f.preparedId, basisRunId: f.basisRunId, changes: [{ regionId: null, proposalId: f.proposals[0].id, box: f.proposals[0].box, disposition: 'accepted', profileRef: 'model-a' }] };
    const first = f.reviews.saveCrops(f.entryId, input, key), crop = f.report().review;
    const box = input.changes[0].box!;
    expect(f.reviews.saveCrops(f.entryId, { ...input, changes: [{ ...input.changes[0], box: { height: box.height, width: box.width, y: box.y, x: box.x } }] }, key).revision).toBe(1);
    if (!crop || !('crops' in crop)) throw new Error('missing crop snapshot');
    const second = f.reviews.saveCrops(f.entryId, { ...input, expectedRevision: 1, changes: [{ ...input.changes[0], regionId: crop.crops[0].id, profileRef: 'model-b' }] }, randomUUID());
    expect(second.revision).toBe(2); expect(f.reviews.saveCrops(f.entryId, input, key)).toEqual({ ...first, replayed: true });
    expect(f.report().review?.revision).toBe(2);
    expect(() => f.reviews.saveCrops(f.entryId, input, randomUUID())).toThrow('review_revision_conflict');
    expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM crop_reviews').get()?.n).toBe(2);
  });
  it('stores a dismissed face on its proposal and renders only the remaining accepted crop', async () => {
    const f = await reviewFixture();
    const basis = { preparedId: f.preparedId, basisRunId: f.basisRunId };
    const changes = f.proposals.map(proposal => ({
      regionId: null, proposalId: proposal.id, box: proposal.box,
      disposition: 'accepted' as const, profileRef: 'model-a'
    }));
    f.reviews.saveCrops(f.entryId, {...basis, expectedRevision:0, changes}, randomUUID());
    const prior = f.report().review;
    if (!prior || !('crops' in prior)) throw new Error('missing crop snapshot');
    const dismissed = {
      regionId: prior.crops[0].id, proposalId: f.proposals[0].id, box: null,
      disposition: 'excluded' as const, profileRef: null
    };
    const receipt = f.reviews.saveCrops(f.entryId, {...basis, expectedRevision:prior.revision, changes:[dismissed]}, randomUUID());
    expect(f.report().review).toMatchObject({ crops: [
      { id: prior.crops[0].id, proposalId: dismissed.proposalId, box: null, disposition: 'excluded', profileRef: null },
      prior.crops[1]
    ] });
    await expect.poll(() => f.report().render.state).toBe('ready');
    expect(f.report().render).toMatchObject({
      revision: receipt.revision,
      outputs: [{ cropId: prior.crops[1].id }]
    });
  });
  it('staleRenderCannotReplaceNewReview', async () => {
    const f = await reviewFixture(), gate = deferred(), render = f.workers.render.bind(f.workers); let rendering = false;
    f.workers.render = async (...args) => { rendering = true; await gate.promise; return render(...args); };
    const input: CropReviewInput = { expectedRevision: 0, preparedId: f.preparedId, basisRunId: f.basisRunId, changes: [{ regionId: null, proposalId: f.proposals[0].id, box: f.proposals[0].box, disposition: 'accepted', profileRef: 'model-a' }] };
    f.reviews.saveCrops(f.entryId, input, randomUUID()); await expect.poll(() => rendering).toBe(true);
    const review = f.report().review; if (!review || !('crops' in review)) throw new Error('missing crop review');
    try { f.reviews.saveCrops(f.entryId, { ...input, expectedRevision: 1, changes: [{ ...input.changes[0], regionId: review.crops[0].id, profileRef: 'model-b' }] }, randomUUID()); }
    finally { gate.resolve(); }
    await expect.poll(() => f.report().render.state).toBe('ready');
    expect(f.report().render.revision).toBe(2); expect(f.report().render.outputs.every(output => output.media.reviewRevision === 2)).toBe(true);
    expect(f.db.connection.prepare('SELECT state FROM render_generations WHERE revision=1').get()?.state).toBe('failed');
  });
  it('newAnalysisCannotOverwriteManualCrop', async () => {
    const f = await reviewFixture();
    f.reviews.saveCrops(f.entryId, { expectedRevision: 0, preparedId: f.preparedId, basisRunId: f.basisRunId, changes: [{ regionId: null, proposalId: f.proposals[0].id, box: { x: 0.05, y: 0.05, width: 0.3, height: 0.6 }, disposition: 'accepted', profileRef: 'model-a' }] }, randomUUID());
    const before = f.db.connection.prepare('SELECT * FROM crop_reviews').all();
    const next = await f.analysis.start(f.request, randomUUID()); await f.waitForJob(next.id);
    const report = f.report(); expect(report.prepared?.id).toBe(f.preparedId); expect(report.machine?.id).toBe(f.basisRunId);
    expect(report.newest?.machine?.id).not.toBe(f.basisRunId);
    expect(f.db.connection.prepare('SELECT * FROM crop_reviews').all()).toEqual(before);
    expect(() => assertAnalysisRunDeletable({ db: f.db, authorizations: f.authorizations }, f.entryId, f.basisRunId, 'crop_review')).toThrow('analysis_review_dependency');
  });
  it('fullRenderQueueKeepsTheAcceptedReviewPersistedAndPending', async () => {
    const f = await reviewFixture(), gate = deferred(), infer = f.workers.infer.bind(f.workers); let working = false;
    f.workers.infer = async (...args) => { working = true; await gate.promise; return infer(...args); };
    await f.analysis.start(f.request, randomUUID()); await expect.poll(() => working).toBe(true);
    for (let i = 0; i < 4; i++) await f.analysis.start(f.request, randomUUID());
    try {
      const result = f.reviews.saveCrops(f.entryId, { expectedRevision: 0, preparedId: f.preparedId, basisRunId: f.basisRunId, changes: [{ regionId: null, proposalId: f.proposals[0].id, box: f.proposals[0].box, disposition: 'accepted', profileRef: null }] }, randomUUID());
      expect(result).toMatchObject({ revision: 1, renderState: 'pending' });
      await expect.poll(() => f.db.connection.prepare('SELECT state FROM desired_renders WHERE entry_id=?').get(f.entryId)?.state).toBe('pending');
      expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM crop_reviews').get()?.n).toBe(1);
    } finally { gate.resolve(); }
  });
  it('profileReferencesAndAcceptedCropLimitsAreStrict', async () => {
    const f = await reviewFixture(), input: CropReviewInput = { expectedRevision: 0, preparedId: f.preparedId, basisRunId: null, changes: [{ regionId: null, proposalId: null, box: { x: 0, y: 0, width: 1, height: 1 }, disposition: 'accepted', profileRef: 'unknown' }] };
    expect(() => f.reviews.saveCrops(f.entryId, input, randomUUID())).toThrow('profile_not_found');
    expect(() => f.reviews.saveCrops(f.entryId, { ...input, changes: [{ ...input.changes[0], profileRef: null, box: { x: 2, y: 0, width: 1, height: 1 } }] }, randomUUID())).toThrow('invalid_crop_geometry');
    const additions = Array.from({ length: 32 }, () => ({ ...input.changes[0], profileRef: null }));
    f.reviews.saveCrops(f.entryId, { ...input, changes: additions }, randomUUID());
    f.reviews.saveCrops(f.entryId, { ...input, expectedRevision: 1, changes: additions }, randomUUID());
    expect(() => f.reviews.saveCrops(f.entryId, { ...input, expectedRevision: 2, changes: [{ ...additions[0] }] }, randomUUID())).toThrow('crop_preview_limit');
  });
  it('aJobAdmissionKeyCannotBeReusedForAReviewMutation', async () => {
    const f = await reviewFixture(), key = String(f.db.connection.prepare("SELECT key FROM analysis_actions WHERE operation='analysis_start'").get()!.key);
    expect(() => f.reviews.saveCrops(f.entryId, { expectedRevision: 0, preparedId: f.preparedId, basisRunId: f.basisRunId, changes: [] }, key)).toThrow('import_request_conflict');
    expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM crop_reviews').get()?.n).toBe(0);
  });
  it('regrantCannotReplayAnEndedReviewOrResetItsStoredRevisionNumbers', async () => {
    const f = await reviewFixture(), key = randomUUID(), input: CropReviewInput = { expectedRevision: 0, preparedId: f.preparedId, basisRunId: f.basisRunId, changes: [] };
    f.reviews.saveCrops(f.entryId, input, key);
    const permit = f.authorizations.requirePermit(f.entryId, 'crop_review');
    f.authorizations.revoke(permit.grantId, { expectedRevision: 1, purposes: ['crop_review'], entryIds: null }, randomUUID());
    f.authorizations.grant({ submissionId: f.original.job.submissionId, entryIds: null, purposes: ['crop_review'], evidenceRef: 'new-generation', materialKind: 'synthetic', expiresAt: null }, randomUUID());
    expect(() => f.reviews.saveCrops(f.entryId, input, key)).toThrow('purpose_not_authorized');
    const next = await f.analysis.start(f.request, randomUUID()); await f.waitForJob(next.id);
    const current = f.report();
    expect(f.reviews.saveCrops(f.entryId, { expectedRevision: 0, preparedId: current.prepared!.id, basisRunId: current.machine!.id, changes: [] }, randomUUID()).revision).toBe(2);
  });
  it('reviewedExclusionRequiresFullImageAcknowledgementAndAnActualEffectiveMask', async () => {
    const f = await reviewFixture(['exclusion_review']), draft = f.drafts.create(f.entryId, { preparedId: f.preparedId, basisRunId: f.basisRunId, baseReviewRevision: 0 }, randomUUID());
    f.drafts.append(draft.id, 0, [{ kind: 'rectangle', mode: 'exclude', box: { x: 0, y: 0, width: 1, height: 1 } }], randomUUID());
    const input = { expectedRevision: 0, preparedId: f.preparedId, basisRunId: f.basisRunId, draftId: draft.id, decision: 'reviewed' as const, acknowledgeFullImage: false };
    expect(() => f.reviews.saveExclusions(f.entryId, input, randomUUID())).toThrow('full_image_acknowledgement_required');
    const raster = f.workers.raster.bind(f.workers), gate = deferred(); let rendering = false;
    f.workers.raster = async (...args) => { rendering = true; await gate.promise; return raster(...args); };
    try {
      const receipt = f.reviews.saveExclusions(f.entryId, { ...input, acknowledgeFullImage: true }, randomUUID()); expect(receipt.renderState).toBe('pending');
      await expect.poll(() => rendering).toBe(true); expect(f.report('exclusion_review').reviewedMaskReady).toBe(false);
    } finally { gate.resolve(); }
    await expect.poll(() => f.report('exclusion_review').reviewedMaskReady).toBe(true);
  });
});
