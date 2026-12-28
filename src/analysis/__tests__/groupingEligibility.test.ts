import { describe, expect, it } from 'vitest';
import { reviewFixture } from './reviewFixtures';
import { createGroupingEligibility } from '../grouping/groupingEligibility';
import { randomUUID } from 'node:crypto';

describe('studio grouping eligibility', () => {
  it('keeps a reviewed face basis authoritative after newer detector proposals arrive', async () => {
    const f = await reviewFixture();
    const grouping = createGroupingEligibility({ db: f.db, now: f.now });
    grouping.grant(f.entryId, 'release', 'all_visible_faces');
    f.reviews.saveCrops(f.entryId, { expectedRevision: 0, preparedId: f.preparedId, basisRunId: f.basisRunId,
      changes: [{ regionId: null, proposalId: f.proposals[0].id, box: f.proposals[0].box, disposition: 'accepted', profileRef: 'model-a' }] }, randomUUID());
    const newer = randomUUID();
    const c = f.db.connection;
    c.prepare(`INSERT INTO analysis_machine_runs SELECT ?,entry_id,prepared_id,fingerprint,
      json_set(data_json,'$.id',?,'$.faceRegions',json('[]')),created_at+1 FROM analysis_machine_runs WHERE id=?`).run(newer,newer,f.basisRunId);
    c.prepare('INSERT INTO machine_run_uses SELECT ?,purpose,generation,grant_id FROM machine_run_uses WHERE run_id=?').run(newer,f.basisRunId);
    expect(grouping.require(f.entryId, f.proposals[0].id).runId).toBe(f.basisRunId);
  });
  it('requires separate evidence and a known current face region', async () => {
    const f = await reviewFixture();
    const grouping = createGroupingEligibility({ db: f.db, now: f.now });
    const regionId = f.proposals[0].id;
    expect(() => grouping.require(f.entryId, regionId)).toThrow('grouping_not_authorized');
    grouping.grant(f.entryId, 'participant-release-1', 'selected_faces');
    expect(() => grouping.require(f.entryId, regionId)).toThrow('grouping_not_authorized');
    grouping.mark(f.entryId, f.basisRunId, regionId, 'eligible', 'participant-release-1');
    expect(grouping.require(f.entryId, regionId)).toMatchObject({ entryId: f.entryId, regionId, runId: f.basisRunId });
    expect(() => grouping.require(f.entryId, '00000000-0000-4000-8000-000000000999')).toThrow('grouping_not_authorized');
  });

  it('allows a separately evidenced all-visible grant and ends it on withdrawal', async () => {
    const f = await reviewFixture();
    const grouping = createGroupingEligibility({ db: f.db, now: f.now });
    grouping.grant(f.entryId, 'all-visible-release-1', 'all_visible_faces');
    expect(grouping.require(f.entryId, f.proposals[0].id)).toMatchObject({ evidenceRef: 'all-visible-release-1' });
    grouping.revoke(f.entryId);
    expect(() => grouping.require(f.entryId, f.proposals[0].id)).toThrow('grouping_not_authorized');
  });
  it('replays the same grant request without making a second permission generation', async () => {
    const f = await reviewFixture();
    const grouping = createGroupingEligibility({ db: f.db, now: f.now });
    const key = randomUUID();
    const first = grouping.grant(f.entryId, 'release-1', 'all_visible_faces', key);
    expect(grouping.grant(f.entryId, 'release-1', 'all_visible_faces', key)).toEqual({ ...first, replayed: true });
    expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM grouping_grants').get()?.n).toBe(1);
    grouping.revoke(f.entryId);
    expect(() => grouping.grant(f.entryId, 'release-1', 'all_visible_faces', key)).toThrow('grouping_not_authorized');
  });
  it('honors face-specific exclusion, new generations, and submission withdrawal', async () => {
    const f = await reviewFixture();
    const grouping = createGroupingEligibility({ db: f.db, now: f.now });
    const regionId = f.proposals[0].id;
    grouping.grant(f.entryId, 'all-visible-release', 'all_visible_faces');
    grouping.mark(f.entryId, f.basisRunId, regionId, 'ineligible', 'person-opted-out');
    expect(() => grouping.require(f.entryId, regionId)).toThrow('grouping_not_authorized');
    grouping.revoke(f.entryId);
    grouping.grant(f.entryId, 'new-release', 'selected_faces');
    expect(() => grouping.require(f.entryId, regionId)).toThrow('grouping_not_authorized');
    grouping.mark(f.entryId, f.basisRunId, regionId, 'eligible', 'new-release');
    expect(grouping.require(f.entryId, regionId)).toMatchObject({ evidenceRef: 'new-release', generation: 2 });
    f.db.connection.prepare("INSERT INTO media_withdrawals VALUES(?,?,'pending',?,?)").run(f.original.job.submissionId, f.original.job.id, f.now(), f.now());
    expect(() => grouping.require(f.entryId, regionId)).toThrow('grouping_not_authorized');
  });
  it('does not report a stale face decision as saved after permission ends', async () => {
    const f = await reviewFixture();
    const grouping = createGroupingEligibility({ db: f.db, now: f.now });
    grouping.grant(f.entryId, 'selected-release', 'selected_faces');
    const key = randomUUID(), regionId = f.proposals[0].id;
    grouping.mark(f.entryId, f.basisRunId, regionId, 'eligible', 'selected-release', key);
    grouping.revoke(f.entryId);
    expect(() => grouping.mark(f.entryId, f.basisRunId, regionId, 'eligible', 'selected-release', key)).toThrow('grouping_not_authorized');
  });
  it('rejects regions after the crop-purpose grant expires', async () => {
    const f = await reviewFixture();
    const grouping = createGroupingEligibility({ db: f.db, now: f.now });
    grouping.grant(f.entryId, 'all-visible-release', 'all_visible_faces');
    expect(grouping.require(f.entryId, f.proposals[0].id)).toMatchObject({ entryId: f.entryId });
    const cropGrant = f.authorizations.requirePermit(f.entryId, 'crop_review');
    f.db.connection.prepare('UPDATE pilot_grants SET expires_at=? WHERE id=?').run(f.now() - 1, cropGrant.grantId);
    expect(() => grouping.require(f.entryId, f.proposals[0].id)).toThrow('grouping_not_authorized');
  });
  it('grants a whole submission only with explicit all-visible evidence and replays safely', async () => {
    const f = await reviewFixture(['crop_review'], 2);
    const grouping = createGroupingEligibility({ db: f.db, now: f.now });
    const key = randomUUID();
    const first = grouping.grantSubmission(f.original.job.submissionId, 'all-participants-release', key);
    expect(first).toMatchObject({ granted: 2, replayed: false });
    expect(grouping.grantSubmission(f.original.job.submissionId, 'all-participants-release', key)).toEqual({ ...first, replayed: true });
    expect(f.db.connection.prepare("SELECT COUNT(*) AS n FROM grouping_grants WHERE state='active'").get()?.n).toBe(2);
    grouping.revoke(f.entryId);
    expect(() => grouping.grantSubmission(f.original.job.submissionId, 'all-participants-release', key)).toThrow('grouping_not_authorized');
  });
});
