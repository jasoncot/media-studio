import {randomUUID} from 'node:crypto';
import {expect,it} from 'vitest';
import {groupingFixture,groupingModelDigest,groupingCandidate,groupingLimits} from './groupingFixtures';
import {createGroupingProjection} from '../grouping/groupingProjection';
import {createAnalysisReports} from '../analysisReports';

async function fixture() {
  const f=await groupingFixture(),entryId=f.entries[2].id,report=f.reports.entry(entryId,'crop_review');
  if(report.status!=='available'||!report.machine)throw Error('missing image');
  for(const face of report.machine.faceRegions)f.store.save(f.store.basis(entryId,face.id),{modelDigest:groupingModelDigest,
    workerFingerprint:'b'.repeat(64),embedding:[1,...Array<number>(127).fill(0)],
    quality:{faceWidth:100,faceHeight:100,sharpness:50,clipped:false,detectorScore:.99}});
  const policy=f.policies.record(groupingCandidate,f.cases,[f.saved[0].id],groupingLimits);
  f.policies.approve(policy.id,0,'Synthetic archive validation',randomUUID());f.automation.run(groupingModelDigest,100);
  const projection=createGroupingProjection({db:f.db,automation:f.automation,now:f.now});
  const reports=createAnalysisReports({db:f.db,authorizations:f.authorizations,now:f.now,groupIdentities:projection});
  return {...f,reports,projection,policy,target:entryId};
}
it('shows current automatic identities and advances a fully matched image out of face confirmation',async()=>{
  const f=await fixture(),report=f.reports.entry(f.target,'crop_review');
  expect(report).toMatchObject({status:'available',autoConfirmed:true,review:null,
    groupIdentities:[{profileRef:'model-a',source:'automatic'},{profileRef:'model-a',source:'automatic'}]});
  expect(f.reports.entries({queue:'ready'},0,100).items.some(item=>item.entryId===f.target)).toBe(false);
  expect(f.reports.entries({queue:'reviewed'},0,100).items.some(item=>item.entryId===f.target)).toBe(true);
  expect(f.reports.entries({queue:'all',profileRef:'model-a'},0,100).items.some(item=>item.entryId===f.target)).toBe(true);
  expect(f.db.connection.prepare('SELECT COUNT(*) n FROM crop_reviews WHERE entry_id=?').get(f.target)?.n).toBe(0);
});
it('invalidates cached identities immediately after policy disable, revocation and grant expiry',async()=>{
  const f=await fixture();
  expect(f.projection().get(f.target)).toHaveLength(2);
  f.policies.disable(f.policy.id);
  expect(f.reports.entry(f.target,'crop_review')).toMatchObject({status:'available',autoConfirmed:false,groupIdentities:[]});
  expect(f.reports.entries({queue:'ready'},0,100).items.some(item=>item.entryId===f.target)).toBe(true);
  const permit=f.authorizations.requirePermit(f.entryId,'crop_review');
  f.db.connection.prepare('UPDATE pilot_grants SET expires_at=? WHERE id=?').run(f.now()+1,permit.grantId);
  f.projection();f.advance(2);
  expect(f.projection().size).toBe(0);
});
it('excludes group-assigned accepted crops from the unassigned queue without modifying their saved labels',async()=>{
  const f=await groupingFixture(),entryId=f.entries[2].id,report=f.reports.entry(entryId,'crop_review');
  if(report.status!=='available'||!report.machine||!report.prepared)throw Error('missing image');
  f.reviews.saveCrops(entryId,{expectedRevision:0,preparedId:report.prepared.id,basisRunId:report.machine.id,
    changes:report.machine.faceRegions.map(face=>({regionId:null,proposalId:face.id,box:face.box,disposition:'accepted' as const,profileRef:null}))},randomUUID());
  const faces=report.machine.faceRegions.map(face=>f.store.save(f.store.basis(entryId,face.id),{modelDigest:groupingModelDigest,
    workerFingerprint:'b'.repeat(64),embedding:[1,...Array<number>(127).fill(0)],
    quality:{faceWidth:100,faceHeight:100,sharpness:50,clipped:false,detectorScore:.99}}));
  const known=f.store.references(groupingModelDigest).find(face=>face.id===faces[0].id)!;
  f.memberships.label(known.groupId,'model-b',0,randomUUID());
  // One accepted crop is still unassigned, so the photo stays in this queue.
  const reports=createAnalysisReports({db:f.db,authorizations:f.authorizations,now:f.now,
    groupIdentities:createGroupingProjection({db:f.db,automation:f.automation,now:f.now})});
  expect(reports.entries({queue:'unassigned'},0,100).items.some(item=>item.entryId===entryId)).toBe(true);
  const second=f.store.references(groupingModelDigest).find(face=>face.id===faces[1].id)!;
  f.references.register('profile',{ref:'model-c',name:'Model C'},randomUUID());
  f.memberships.label(second.groupId,'model-c',0,randomUUID());
  expect(reports.entries({queue:'unassigned'},0,100).items.some(item=>item.entryId===entryId)).toBe(false);
  const saved=f.db.connection.prepare('SELECT data_json FROM crop_reviews WHERE entry_id=? ORDER BY revision DESC LIMIT 1').get(entryId);
  expect(JSON.parse(String(saved?.data_json)) as unknown).toMatchObject({crops:[{profileRef:null},{profileRef:null}]});
  const newer=randomUUID();
  f.db.connection.prepare(`INSERT INTO analysis_machine_runs SELECT ?,entry_id,prepared_id,fingerprint,
    json_set(data_json,'$.id',?,'$.faceRegions',json('[]')),created_at+1 FROM analysis_machine_runs WHERE id=?`).run(newer,newer,report.machine.id);
  f.db.connection.prepare('INSERT INTO machine_run_uses SELECT ?,purpose,generation,grant_id FROM machine_run_uses WHERE run_id=?').run(newer,report.machine.id);
  expect(reports.entries({queue:'unassigned'},0,100).items.some(item=>item.entryId===entryId)).toBe(false);
});
