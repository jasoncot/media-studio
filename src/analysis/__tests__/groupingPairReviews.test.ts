import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { reviewFixture } from './reviewFixtures';
import { createGroupingEligibility } from '../grouping/groupingEligibility';
import { createGroupingPairReviews } from '../grouping/groupingPairReviews';
import type { FaceKey } from '../grouping/groupingPairReviews';

it('stores pair labels independently of profile names and keeps corrections', async () => {
  const f = await reviewFixture();
  const eligibility = createGroupingEligibility({ db: f.db, now: f.now });
  eligibility.grant(f.entryId, 'all-visible-release', 'all_visible_faces');
  const pairs = createGroupingPairReviews({ db: f.db, eligibility, now: f.now });
  const grantId = eligibility.require(f.entryId, f.proposals[0].id).grantId;
  let first: FaceKey = { entryId: f.entryId, regionId: f.proposals[0].id, reviewId: randomUUID(), cropId: randomUUID(), grantId };
  let second: FaceKey = { entryId: f.entryId, regionId: f.proposals[1].id, reviewId: randomUUID(), cropId: randomUUID(), grantId };
  expect(() => pairs.record(first, second, 'different', randomUUID())).toThrow('face_pair_not_confirmed');
  f.reviews.saveCrops(f.entryId, { expectedRevision: 0, preparedId: f.preparedId, basisRunId: f.basisRunId,
    changes: f.proposals.map(face => ({ regionId: null, proposalId: face.id, box: face.box, disposition: 'accepted' as const, profileRef: null })) }, randomUUID());
  const confirmed = f.report().review;
  if (!confirmed || !('crops' in confirmed)) throw new Error('missing confirmed crops');
  first = { ...first, reviewId: confirmed.id, cropId: confirmed.crops.find(crop => crop.proposalId === first.regionId)!.id };
  second = { ...second, reviewId: confirmed.id, cropId: confirmed.crops.find(crop => crop.proposalId === second.regionId)!.id };
  const key = randomUUID();
  const answer = pairs.record(first, second, 'different', key);
  expect(pairs.record(first, second, 'different', key)).toEqual({ ...answer, replayed: true });
  expect(pairs.latest(first, second)).toMatchObject({ decision: 'different' });
  pairs.record(second, first, 'unsure', randomUUID());
  expect(pairs.latest(first, second)).toMatchObject({ decision: 'unsure' });
  expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM grouping_pair_reviews').get()?.n).toBe(2);
  const crop = f.report().review;
  if (!crop || !('crops' in crop)) throw new Error('missing crop review');
  const dismissed = crop.crops.find(value => value.proposalId === second.regionId)!;
  f.reviews.saveCrops(f.entryId, { expectedRevision: 1, preparedId: f.preparedId, basisRunId: f.basisRunId,
    changes: [{ regionId: dismissed.id, proposalId: second.regionId, box: null, disposition: 'excluded', profileRef: null }] }, randomUUID());
  expect(() => pairs.record(first, second, 'same', randomUUID())).toThrow('face_pair_not_confirmed');
  expect(() => pairs.record(first, second, 'different', key)).toThrow('face_pair_not_confirmed');
  eligibility.revoke(f.entryId);
  expect(() => pairs.record(first, second, 'same', randomUUID())).toThrow('grouping_not_authorized');
  expect(() => pairs.record(first, second, 'different', key)).toThrow('grouping_not_authorized');
});

it('offers two eligible confirmed faces with protected previews for pair review', async () => {
  const f = await reviewFixture();
  const eligibility = createGroupingEligibility({ db: f.db, now: f.now });
  eligibility.grant(f.entryId, 'all-visible-release', 'all_visible_faces');
  f.reviews.saveCrops(f.entryId, { expectedRevision: 0, preparedId: f.preparedId, basisRunId: f.basisRunId,
    changes: f.proposals.map(face => ({ regionId: null, proposalId: face.id, box: face.box, disposition: 'accepted' as const, profileRef: null })) }, randomUUID());
  const pairs = createGroupingPairReviews({ db: f.db, eligibility, now: f.now });
  await expect.poll(() => f.report().render.state).toBe('ready');
  const ready = pairs.next(f.reports);
  expect(ready).toMatchObject({ first: { entryId: f.entryId }, second: { entryId: f.entryId } });
  expect(ready?.first.preview.kind).toBe('crop_preview');
  expect(ready?.first.regionId).not.toBe(ready?.second.regionId);
  expect(pairs.preview(ready!.first, f.reports).id).toBe(ready!.first.preview.id);
  eligibility.revoke(f.entryId);
  expect(() => pairs.preview(ready!.first, f.reports)).toThrow('grouping_not_authorized');
});

it('draws cross-image comparisons when two confirmed images are available', async () => {
  const f = await reviewFixture(['crop_review'], 2);
  const eligibility = createGroupingEligibility({ db: f.db, now: f.now });
  eligibility.grantSubmission(f.original.job.submissionId, 'all-visible-release', randomUUID());
  for (const entry of f.entries) {
    const report = f.reports.entry(entry.id, 'crop_review');
    if (report.status !== 'available' || !report.prepared || !report.machine || !('faceRegions' in report.machine)) throw new Error('missing fixture run');
    f.reviews.saveCrops(entry.id, { expectedRevision: 0, preparedId: report.prepared.id, basisRunId: report.machine.id,
      changes: report.machine.faceRegions.map(face => ({ regionId: null, proposalId: face.id, box: face.box, disposition: 'accepted' as const, profileRef: null })) }, randomUUID());
  }
  await expect.poll(() => f.entries.every(entry => {
    const report = f.reports.entry(entry.id, 'crop_review');
    return report.status === 'available' && report.render.state === 'ready';
  })).toBe(true);
  const pairs = createGroupingPairReviews({ db: f.db, eligibility, now: f.now });
  const candidate = pairs.next(f.reports);
  expect(candidate).not.toBeNull();
  expect(candidate?.first.entryId).not.toBe(candidate?.second.entryId);
});

it('offers a corrected crop again without reusing the earlier pair label', async () => {
  const f = await reviewFixture();
  const eligibility = createGroupingEligibility({ db: f.db, now: f.now });
  eligibility.grant(f.entryId, 'all-visible-release', 'all_visible_faces');
  f.reviews.saveCrops(f.entryId, { expectedRevision: 0, preparedId: f.preparedId, basisRunId: f.basisRunId,
    changes: f.proposals.map(face => ({ regionId: null, proposalId: face.id, box: face.box, disposition: 'accepted' as const, profileRef: null })) }, randomUUID());
  const pairs = createGroupingPairReviews({ db: f.db, eligibility, now: f.now });
  await expect.poll(() => f.report().render.state).toBe('ready');
  const original = pairs.next(f.reports)!;
  const key = randomUUID(); pairs.record(original.first, original.second, 'different', key);
  const crop = f.report().review;
  if (!crop || !('crops' in crop)) throw new Error('missing review');
  const first = crop.crops.find(value => value.proposalId === original.first.regionId)!;
  f.reviews.saveCrops(f.entryId, { expectedRevision: 1, preparedId: f.preparedId, basisRunId: f.basisRunId,
    changes: [{ regionId:first.id, proposalId:first.proposalId, box:{x:0.1,y:0.1,width:0.3,height:0.7}, disposition:'accepted', profileRef:null }] }, randomUUID());
  expect(() => pairs.record(original.first, original.second, 'different', key)).toThrow('face_pair_not_confirmed');
  await expect.poll(() => f.report().render.state).toBe('ready');
  const corrected = pairs.next(f.reports);
  expect(corrected).not.toBeNull();
  expect(corrected?.first.reviewId).not.toBe(original.first.reviewId);
});

it('rejects a displayed pair after grouping permission is revoked and regranted', async () => {
  const f = await reviewFixture();
  const eligibility = createGroupingEligibility({ db: f.db, now: f.now });
  eligibility.grant(f.entryId, 'first-release', 'all_visible_faces');
  f.reviews.saveCrops(f.entryId, { expectedRevision: 0, preparedId: f.preparedId, basisRunId: f.basisRunId,
    changes: f.proposals.map(face => ({ regionId:null, proposalId:face.id, box:face.box, disposition:'accepted' as const, profileRef:null })) }, randomUUID());
  const pairs = createGroupingPairReviews({ db:f.db, eligibility, now:f.now });
  await expect.poll(() => f.report().render.state).toBe('ready');
  const displayed = pairs.next(f.reports)!;
  eligibility.revoke(f.entryId);
  eligibility.grant(f.entryId, 'second-release', 'all_visible_faces');
  expect(() => pairs.record(displayed.first, displayed.second, 'same', randomUUID())).toThrow('face_pair_stale');
  expect(() => pairs.preview(displayed.first, f.reports)).toThrow('face_pair_stale');
});

it('rotates through faces in a group photo when sampling pairs', async () => {
  const f = await reviewFixture(['crop_review'], 1, 3);
  const eligibility = createGroupingEligibility({ db:f.db, now:f.now });
  eligibility.grant(f.entryId, 'all-visible-release', 'all_visible_faces');
  f.reviews.saveCrops(f.entryId, { expectedRevision:0, preparedId:f.preparedId, basisRunId:f.basisRunId,
    changes:f.proposals.map(face => ({regionId:null,proposalId:face.id,box:face.box,disposition:'accepted' as const,profileRef:null})) }, randomUUID());
  await expect.poll(() => f.report().render.state).toBe('ready');
  const pairs = createGroupingPairReviews({ db:f.db, eligibility, now:f.now });
  const random = vi.spyOn(Math,'random').mockReturnValueOnce(0).mockReturnValueOnce(0).mockReturnValueOnce(0.99).mockReturnValueOnce(0.99);
  try {
    const first = pairs.next(f.reports)!;
    pairs.record(first.first, first.second, 'different', randomUUID());
    const second = pairs.next(f.reports)!;
    expect(new Set([first.first.regionId,first.second.regionId,second.first.regionId,second.second.regionId]).size).toBe(3);
  } finally { random.mockRestore(); }
});
