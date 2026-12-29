import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { reviewFixture } from './reviewFixtures';

describe('purpose-filtered analysis projections', () => {
  it('sparseQueue searches authorized names literally before paging and excludes expired grants', async () => {
    const f = await reviewFixture(), c = f.db.connection;
    const permit = f.authorizations.requirePermit(f.entryId, 'crop_review');
    c.prepare("UPDATE import_entries SET rowid=200,data_json=json_set(data_json,'$.displayPath','Photo%_Final.jpg') WHERE id=?").run(f.entryId);
    for (let i=1; i<=101; i++) {
      const id=randomUUID();
      c.prepare('INSERT INTO import_entries(rowid,id,job_id,ordinal,data_json) VALUES(?,?,?,?,?)').run(i,id,f.original.job.id,i+1,'{}');
      c.prepare('INSERT INTO media_refs SELECT ?,?,job_id,sha256,kind,metadata_json,created_at FROM media_refs WHERE entry_id=?').run(randomUUID(),id,f.entryId);
      c.prepare('INSERT INTO pilot_purposes SELECT ?,purpose,grant_id,generation,state FROM pilot_purposes WHERE entry_id=?').run(id,f.entryId);
    }
    const page=f.reports.entries({queue:'ready',search:'%_final'},0,1);
    expect(page.progress).toEqual({prepared:1,total:102});
    expect(page.items.map(item=>item.entryId)).toEqual([f.entryId]);
    expect(f.reports.entries({queue:'awaiting'},0,100).nextAfter).toBe(100);
    expect(f.reports.entries({queue:'all',search:'%_'},0,10).items).toHaveLength(1);
    c.prepare('UPDATE pilot_grants SET expires_at=? WHERE id=?').run(f.now()-1,permit.grantId);
    expect(f.reports.entries({queue:'all'},0,10).progress).toEqual({prepared:0,total:0});
  });
  it('surfaces incomplete and failed work and distinguishes reviewed exclusions', async () => {
    const f=await reviewFixture(['crop_review','exclusion_review']), c=f.db.connection;
    const attention=()=>f.reports.entries({queue:'attention'},0,10).items;
    expect(attention()).toHaveLength(0);
    c.exec("UPDATE analysis_work_items SET state='failed'");
    expect(attention()).toHaveLength(1);
    c.exec("UPDATE analysis_work_items SET state='complete'; UPDATE analysis_machine_runs SET data_json=json_set(data_json,'$.completeness','incomplete')");
    expect(attention()).toHaveLength(1);
    const permit=f.authorizations.requirePermit(f.entryId,'exclusion_review');
    c.prepare('INSERT INTO exclusion_reviews VALUES(?,?,?,?,?,?,?,?,?)').run(randomUUID(),f.entryId,1,f.preparedId,f.basisRunId,permit.generation,permit.grantId,JSON.stringify({decision:'reviewed',operations:[]}),f.now());
    expect(f.reports.entries({queue:'reviewed',purpose:'exclusion_review'},0,10).items).toHaveLength(1);
    expect(f.reports.entries({queue:'ready',purpose:'exclusion_review'},0,10).items).toHaveLength(0);
  });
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
  it('auto-confirms complete zero-face analyses without creating a crop review', async () => {
    const f = await reviewFixture(), c = f.db.connection;
    c.prepare("UPDATE analysis_machine_runs SET data_json=json_set(data_json,'$.faceRegions',json('[]')) WHERE id=?").run(f.basisRunId);
    expect(f.report()).toMatchObject({ autoConfirmed: true, review: null, machine: { faceRegions: [] } });
    expect(f.reports.entries({ queue: 'ready' }, 0, 10)).toMatchObject({ items: [], matching: 0 });
    expect(f.reports.entries({ queue: 'reviewed' }, 0, 10)).toMatchObject({ items: [{ entryId: f.entryId, autoConfirmed: true, reviewState: 'reviewed' }], matching: 1 });
    expect(f.reports.entries({ purpose: 'crop_review', reviewState: 'reviewed' }, 0, 10).items).toMatchObject([{ autoConfirmed: true }]);
    expect(c.prepare('SELECT COUNT(*) AS n FROM crop_reviews').get()?.n).toBe(0);
    c.prepare("UPDATE analysis_machine_runs SET data_json=json_set(data_json,'$.completeness','incomplete','$.reasonCodes',json('[\"face_failed\"]')) WHERE id=?").run(f.basisRunId);
    expect(f.report().autoConfirmed).toBe(false);
    expect(f.reports.entries({ queue: 'ready' }, 0, 10).items).toHaveLength(1);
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

it('finds a newer incomplete checkpoint independently of the saved crop basis',async()=>{
  const f=await reviewFixture();
  f.reviews.saveCrops(f.entryId,{expectedRevision:0,preparedId:f.preparedId,basisRunId:f.basisRunId,changes:[{regionId:null,proposalId:f.proposals[0].id,box:f.proposals[0].box,disposition:'accepted',profileRef:null}]},randomUUID());
  f.db.connection.prepare("UPDATE analysis_work_items SET checkpoint_json=? WHERE entry_id=?").run(JSON.stringify({preparedId:randomUUID(),completeness:'incomplete'}),f.entryId);
  expect(f.reports.entries({queue:'attention'},0,10).items).toHaveLength(1);
  expect(f.report().prepared?.id).toBe(f.preparedId);
});


it('counts confirmed and unassigned photos from current accepted crops before pagination', async () => {
  const f = await reviewFixture(['crop_review'], 2);
  const initial = f.reports.entries({queue:'confirmed'}, 0, 1);
  expect(initial).toMatchObject({items:[],matching:0});
  const basis = {preparedId:f.preparedId, basisRunId:f.basisRunId};
  const proposal = f.proposals[0];
  const crop = {regionId:null,proposalId:proposal.id,box:proposal.box,disposition:'accepted' as const,profileRef:null};
  const first = f.reviews.saveCrops(f.entryId,{...basis,expectedRevision:0,changes:[crop]},randomUUID());
  expect(f.reports.entries({queue:'unassigned'},0,1)).toMatchObject({items:[{entryId:f.entryId}],matching:1});
  expect(f.reports.entries({queue:'confirmed'},0,1)).toMatchObject({items:[{entryId:f.entryId}],matching:1});
  const review = f.report().review;
  if (!review || !('crops' in review)) throw new Error('missing crop review');
  f.reviews.saveCrops(f.entryId,{...basis,expectedRevision:first.revision,changes:[
    {...crop,regionId:review.crops[0].id,profileRef:'model-a'}
  ]},randomUUID());
  expect(f.reports.entries({queue:'unassigned'},0,1)).toMatchObject({items:[],matching:0});
  expect(f.reports.entries({queue:'confirmed'},0,1)).toMatchObject({items:[{entryId:f.entryId}],matching:1});
  expect(()=>f.reports.entries({queue:'unassigned',purpose:'exclusion_review'},0,1)).toThrow('invalid_entry_filter');
});

it('pages by cursor even when SQLite visits collection rows in reverse order', async () => {
  const f = await reviewFixture(['crop_review'], 4), c = f.db.connection;
  const ids = c.prepare('SELECT id FROM import_entries ORDER BY rowid').all().map(row => String(row.id));
  c.exec('PRAGMA reverse_unordered_selects=ON');
  const first = f.reports.entries({queue:'ready'},0,2);
  expect(first.items.map(row=>row.entryId)).toEqual(ids.slice(0,2));
  expect(first.matching).toBe(4);
  const second = f.reports.entries({queue:'ready'},first.nextAfter!,2);
  expect(second.items.map(row=>row.entryId)).toEqual(ids.slice(2));
  expect(second.nextAfter).toBeNull();
  expect(second.matching).toBe(4);
});

it('uses the newest terminal outcome within the current purpose and grant for attention', async () => {
  const f = await reviewFixture(), c = f.db.connection;
  const parent = c.prepare('SELECT * FROM analysis_jobs WHERE kind=? LIMIT 1').get('analysis')!;
  c.exec("UPDATE analysis_work_items SET state='failed'");
  const add = (purposes: unknown[], stamp: number, state: string) => {
    const id = randomUUID();
    c.prepare(`INSERT INTO analysis_jobs(id,kind,submission_id,request_json,selection_json,settings_json,fingerprint,state,counts_json,created_at,updated_at)
      VALUES(?,'analysis',?,?,?,?,?,'completed','{}',?,?)`).run(id,parent.submission_id,'{}','[]','{}',parent.fingerprint,stamp,stamp);
    c.prepare('INSERT INTO analysis_work_items VALUES(?,?,?,?,?,?,?,NULL)').run(randomUUID(),id,f.entryId,1,JSON.stringify(purposes),state,'{}');
  };
  const crop = f.authorizations.requirePermit(f.entryId,'crop_review');
  add([crop],Number(parent.created_at),'complete');
  c.exec('PRAGMA reverse_unordered_selects=ON');
  expect(f.reports.entries({queue:'attention'},0,10).matching).toBe(0);
  add([crop],Number(parent.created_at)+1,'skipped');
  expect(f.reports.entries({queue:'attention'},0,10).matching).toBe(1);
  add([{...crop,grantId:randomUUID()}],Number(parent.created_at)+2,'complete');
  add([{...crop,purpose:'exclusion_review'}],Number(parent.created_at)+3,'complete');
  expect(f.reports.entries({queue:'attention'},0,10).matching).toBe(1);
});

it('keeps derivatives without a prepared basis out of the ready collection', async () => {
  const f = await reviewFixture(), c = f.db.connection;
  c.prepare("DELETE FROM prepared_uses WHERE entry_id=? AND purpose='crop_review'").run(f.entryId);
  c.prepare("UPDATE derived_refs SET prepared_id=NULL WHERE entry_id=? AND purpose='crop_review'").run(f.entryId);
  expect(f.reports.entries({queue:'awaiting'},0,10)).toMatchObject({
    items:[{entryId:f.entryId,hasPreview:false}],progress:{total:1,prepared:0},matching:1
  });
  expect(f.reports.entries({queue:'ready'},0,10)).toMatchObject({items:[],matching:0});
});
