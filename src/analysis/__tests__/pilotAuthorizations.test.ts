import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { storeFixture } from '../../originals/__tests__/fixtures';
import { recordAction } from '../../imports/actionJournal';
import { createPilotAuthorizations } from '../pilotAuthorizations';

async function fixture() {
  const f = await storeFixture();
  const j = f.job(); await f.stage(j); await f.publish(j);
  const auth = createPilotAuthorizations({ db: f.db, now: f.now });
  const input = { submissionId: j.job.submissionId, entryIds: [j.entry.id], purposes: ['crop_review' as const], evidenceRef: 'synthetic-fixture', materialKind: 'synthetic' as const, expiresAt: null };
  return { ...f, j, auth, input };
}

describe('studio pilot purpose grants', () => {
  it('rediscovers submission-scoped grants and their current revision after reload',async()=>{
    const f=await fixture(),receipt=f.auth.grant({...f.input,purposes:['crop_review','exclusion_review']},randomUUID());
    const restored=createPilotAuthorizations({db:f.db,now:f.now});
    expect(restored.list(f.input.submissionId).items).toMatchObject([{grantId:receipt.grantId,revision:1,submissionId:f.input.submissionId,status:'active',scope:[{purpose:'crop_review',entryCount:1},{purpose:'exclusion_review',entryCount:1}]}]);
    restored.revoke(receipt.grantId,{expectedRevision:1,purposes:['crop_review'],entryIds:null},randomUUID());
    expect(restored.list(f.input.submissionId).items).toMatchObject([{grantId:receipt.grantId,revision:2,scope:[{purpose:'exclusion_review',entryCount:1}]}]);
    expect(restored.list(randomUUID()).items).toEqual([]);expect(()=>restored.list(f.input.submissionId,-1,101)).toThrow('invalid_page');
  });

  it('singlePurposeDoesNotAuthorizeTheOther', async () => {
    const f = await fixture();
    expect(() => f.auth.requirePermit(f.j.entry.id, 'crop_review')).toThrow('purpose_not_authorized');
    f.auth.grant(f.input, randomUUID());
    expect(f.auth.requirePermit(f.j.entry.id, 'crop_review')).toMatchObject({ entryId: f.j.entry.id, purpose: 'crop_review', generation: 1 });
    expect(() => f.auth.requirePermit(f.j.entry.id, 'exclusion_review')).toThrow('purpose_not_authorized');
  });
  it('regrantCannotReviveAnOldGeneration', async () => {
    const f = await fixture(); const key = randomUUID();
    const grant = f.auth.grant(f.input, key);
    const old = f.auth.requirePermit(f.j.entry.id, 'crop_review');
    const revoke = f.auth.revoke(grant.grantId, { expectedRevision: 1, purposes: ['crop_review'], entryIds: null }, randomUUID());
    expect(revoke.cleanupPending).toBe(true);
    expect(f.auth.grant(f.input, key)).toEqual({ ...grant, replayed: true });
    expect(() => f.auth.requirePermit(f.j.entry.id, 'crop_review')).toThrow('purpose_not_authorized');
    f.auth.grant(f.input, randomUUID());
    expect(f.auth.requirePermit(f.j.entry.id, 'crop_review').generation).toBe(3);
    expect(() => f.auth.assertCurrent(old)).toThrow('purpose_not_authorized');
    expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM analysis_invalidations').get()?.n).toBe(1);
  });
  it('expiryDeniesBeforeSweep', async () => {
    const f = await fixture();
    f.auth.grant({ ...f.input, expiresAt: f.now() + 100 }, randomUUID());
    const permit = f.auth.requirePermit(f.j.entry.id, 'crop_review');
    f.advance(100);
    expect(() => f.auth.assertCurrent(permit)).toThrow('purpose_not_authorized');
    expect(f.auth.expire()).toHaveLength(1);
    expect(f.auth.expire()).toHaveLength(0);
    f.auth.grant(f.input, randomUUID());
    expect(f.auth.requirePermit(f.j.entry.id, 'crop_review').generation).toBe(3);
  });
  it('partialRevocationPreservesTheIndependentPurpose', async () => {
    const f = await fixture();
    const grant = f.auth.grant({ ...f.input, purposes: ['crop_review', 'exclusion_review'] }, randomUUID());
    const other = f.auth.requirePermit(f.j.entry.id, 'exclusion_review');
    const key = randomUUID(); const input = { expectedRevision: 1, purposes: ['crop_review' as const], entryIds: null };
    const receipt = f.auth.revoke(grant.grantId, input, key);
    expect(f.auth.revoke(grant.grantId, input, key)).toEqual({ ...receipt, replayed: true });
    expect(() => f.auth.requirePermit(f.j.entry.id, 'crop_review')).toThrow('purpose_not_authorized');
    expect(f.auth.requirePermit(f.j.entry.id, 'exclusion_review')).toEqual(other);
    expect(() => f.auth.revoke(grant.grantId, { ...input, purposes: ['exclusion_review'] }, randomUUID())).toThrow('grant_revision_conflict');
  });
  it('rejectsOverlapsAndWorkspaceActionKeyConflictsWithoutSideEffects', async () => {
    const f = await fixture(); f.auth.grant(f.input, randomUUID());
    expect(() => f.auth.grant(f.input, randomUUID())).toThrow('purpose_grant_overlap');
    const key = randomUUID();
    f.db.transaction(() => recordAction(f.db, key, 'review', 'existing', { revision: 1 }));
    expect(() => f.auth.grant({ ...f.input, purposes: ['exclusion_review'] }, key)).toThrow('import_request_conflict');
    expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM pilot_grants').get()?.n).toBe(1);
  });
  it('snapshotsOnlyCurrentlyPublishedCompletedImages', async () => {
    const f = await fixture();
    const grant = f.auth.grant({ ...f.input, entryIds: null }, randomUUID());
    const next = f.job(); await f.stage(next); await f.publish(next);
    expect(() => f.auth.requirePermit(next.entry.id, 'crop_review')).toThrow('purpose_not_authorized');
    expect(() => f.auth.grant({ ...f.input, entryIds: [next.entry.id] }, randomUUID())).toThrow('entry_not_eligible');
    expect(grant.revision).toBe(1);
    const unfinished = f.job(); await f.stage(unfinished);
    expect(() => f.auth.grant({ ...f.input, submissionId: unfinished.job.submissionId, entryIds: null }, randomUUID())).toThrow('submission_not_eligible');
  });
  it('aDeclarationAloneNeverGrantsAPurposeAndWithdrawalDeniesImmediately', async () => {
    const f = await fixture();
    f.db.connection.prepare('INSERT INTO entry_claims VALUES(?,?,?)').run(f.j.entry.id, f.j.job.id, JSON.stringify({ permissionRef: 'declared' }));
    expect(() => f.auth.requirePermit(f.j.entry.id, 'crop_review')).toThrow('purpose_not_authorized');
    f.auth.grant(f.input, randomUUID());
    f.db.connection.prepare("INSERT INTO media_withdrawals VALUES(?,?,'pending',?,?)").run(f.j.job.submissionId, f.j.job.id, f.now(), f.now());
    expect(() => f.auth.requirePermit(f.j.entry.id, 'crop_review')).toThrow('purpose_not_authorized');
  });
  it('rollsBackTheWholeGrantIfOneEntryIsInvalid', async () => {
    const f = await fixture();
    expect(() => f.auth.grant({ ...f.input, entryIds: [f.j.entry.id, randomUUID()] }, randomUUID())).toThrow('entry_not_eligible');
    expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM pilot_grants').get()?.n).toBe(0);
    expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM analysis_actions').get()?.n).toBe(0);
  });
  it('validatesSelectionsEvidencePurposesAndExpiry', async () => {
    const f = await fixture();
    for (const input of [ { ...f.input, purposes: [] }, { ...f.input, purposes: ['crop_review', 'crop_review'] }, { ...f.input, evidenceRef: '' }, { ...f.input, expiresAt: f.now() }, { ...f.input, entryIds: [] }, { ...f.input, entryIds: Array.from({ length: 101 }, () => randomUUID()) } ]) {
      expect(() => f.auth.grant(input as typeof f.input, randomUUID())).toThrow();
    }
    expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM pilot_grants').get()?.n).toBe(0);
  });
});
