import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { reviewFixture } from './reviewFixtures';

describe('purpose-filtered analysis projections', () => {
  it('exposes bounded job outcomes and persisted failure reasons',async()=>{
    const f=await reviewFixture(),job=String(f.db.connection.prepare('SELECT id FROM analysis_jobs LIMIT 1').get()!.id);
    f.db.connection.prepare("UPDATE analysis_jobs SET reason_code='model_unavailable' WHERE id=?").run(job);
    f.db.connection.prepare("UPDATE analysis_work_items SET state='failed',reason_code='face_failed' WHERE job_id=?").run(job);
    expect(f.reports.job(job)).toMatchObject({reasonCode:'model_unavailable',outcomes:[{entryId:f.entryId,state:'failed',reasonCodes:['face_failed']}],nextOutcomeAfter:null});
    expect(()=>f.reports.job(job,0,101)).toThrow('invalid_page');
  });

  it('automaticFacesNeverInheritImageProfileDeclarations', async () => {
    const f = await reviewFixture();
    f.db.connection.prepare('INSERT INTO entry_claims VALUES(?,?,?)').run(f.entryId, f.original.job.id, JSON.stringify({ effectiveProfileRefs: ['model-a'], sources: [{ profileRefs: ['model-a'] }] }));
    expect(f.report().machine?.faceRegions).toHaveLength(2);
    expect(f.report().machine?.faceRegions.every(region => 'profileRef' in region && region.profileRef === null)).toBe(true);
    expect(f.report().review).toBeNull();
  });
  it('exclusionOnlyHasNoCropLabels', async () => {
    const f = await reviewFixture(['crop_review', 'exclusion_review']);
    f.reviews.saveCrops(f.entryId, { expectedRevision: 0, preparedId: f.preparedId, basisRunId: f.basisRunId, changes: [{ regionId: null, proposalId: f.proposals[0].id, box: f.proposals[0].box, disposition: 'accepted', profileRef: 'model-a' }] }, randomUUID());
    const report = f.report('exclusion_review'), serialized = JSON.stringify(report);
    expect(serialized).not.toContain('model-a'); expect(serialized).not.toContain('profileRef'); expect(serialized).not.toContain('"crops"');
    expect(report.purpose).toBe('exclusion_review'); expect(report.media.every(ref => ref.purpose === 'exclusion_review')).toBe(true);
  });
  it('revokedReportsReturnOnlyTheMinimalDeniedShape', async () => {
    const f = await reviewFixture(), permit = f.authorizations.requirePermit(f.entryId, 'crop_review');
    f.authorizations.revoke(permit.grantId, { expectedRevision: 1, purposes: ['crop_review'], entryIds: null }, randomUUID());
    expect(f.reports.entry(f.entryId, 'crop_review')).toEqual({ entryId: f.entryId, status: 'denied', reasonCode: 'purpose_not_authorized' });
    expect(() => f.reports.entries({ purpose: 'exclusion_review', profileRef: 'model-a' }, 0, 10)).toThrow('invalid_entry_filter');
  });
  it('publicGeometryAndRefsCannotExposeOriginalOrWorkerIdentifiers', async () => {
    const f = await reviewFixture(), report = f.report();
    expect(report.prepared).not.toHaveProperty('sourceSha256'); expect(report.prepared).not.toHaveProperty('previewId'); expect(report.prepared).not.toHaveProperty('thumbnailId');
    expect(JSON.stringify(report)).not.toContain(f.config.dataDirectory);
    expect(report.media.map(ref => ref.kind).sort()).toEqual(['preview', 'thumbnail']);
  });
  it('historySummariesStayBoundedWithoutDeletingOldReviewBases', async () => {
    const f = await reviewFixture(), permit = f.authorizations.requirePermit(f.entryId, 'crop_review');
    f.db.transaction(() => {
      for (let revision = 1; revision <= 101; revision++) f.db.connection.prepare('INSERT INTO crop_reviews VALUES(?,?,?,?,?,?,?,?,?)').run(randomUUID(), f.entryId, revision, f.preparedId, f.basisRunId, permit.generation, permit.grantId, '{"crops":[]}', f.now());
    });
    expect(f.report().history).toHaveLength(100); expect(f.report().history[0].revision).toBe(101);
    expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM crop_reviews').get()?.n).toBe(101);
  });
  it('collectionPagesFilterOnlyCurrentExplicitCropProfiles', async () => {
    const f = await reviewFixture(['crop_review'], 2), first = f.reports.entries({ purpose: 'crop_review' }, 0, 1);
    expect(first.items).toHaveLength(1); expect(first.nextAfter).toBeTypeOf('number');
    const second = f.reports.entries({ purpose: 'crop_review' }, first.nextAfter!, 1);
    expect(second.items).toHaveLength(1); expect(second.items[0].entryId).not.toBe(first.items[0].entryId); expect(second.nextAfter).toBeNull();
    expect(f.reports.entries({ profileRef: 'model-a' }, 0, 10).items).toEqual([]);
    f.reviews.saveCrops(f.entryId, { expectedRevision: 0, preparedId: f.preparedId, basisRunId: f.basisRunId, changes: [{ regionId: null, proposalId: f.proposals[0].id, box: f.proposals[0].box, disposition: 'accepted', profileRef: 'model-a' }] }, randomUUID());
    expect(f.reports.entries({ profileRef: 'model-a', reviewState: 'reviewed', projectId: f.input.projectId }, 0, 10).items.map(item => item.entryId)).toEqual([f.entryId]);
    const permit = f.authorizations.requirePermit(f.entryId, 'crop_review');
    f.db.connection.prepare('UPDATE pilot_grants SET expires_at=? WHERE id=?').run(f.now() - 1, permit.grantId);
    expect(f.reports.entries({ profileRef: 'model-a' }, 0, 10).items).toEqual([]);
  });
});
