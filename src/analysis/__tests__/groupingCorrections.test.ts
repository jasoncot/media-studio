import {randomUUID} from 'node:crypto';
import {expect,it} from 'vitest';
import {reviewFixture} from './reviewFixtures';
import {createGroupingEligibility} from '../grouping/groupingEligibility';
import {createGroupingStore} from '../grouping/groupingStore';
import {createGroupingProposals} from '../grouping/groupingProposals';
import {createGroupingMemberships} from '../grouping/groupingMemberships';
import {createGroupingCorrections} from '../grouping/groupingCorrections';
import {createGroupingRoutes} from '../../http/groupingRoutes';
import {createServer} from 'node:http';
const modelDigest='a'.repeat(64);
const candidate={modelDigest,evaluationDigest:'c'.repeat(64),threshold:.95,minimumMargin:.1,enabled:true,
  minimumFacePixels:50,minimumSharpness:10,minimumDetectorScore:.9};
async function fixture() {
  const f=await reviewFixture(['crop_review'],3),eligibility=createGroupingEligibility({db:f.db,now:f.now});
  eligibility.grantSubmission(f.original.job.submissionId,'release',randomUUID());
  const store=createGroupingStore({db:f.db,eligibility,reports:f.reports,now:f.now}),saved:Array<{id:string;groupId:string}>=[];
  for(const [index,entry] of f.entries.entries()) {
    const report=f.reports.entry(entry.id,'crop_review');if(report.status!=='available'||!report.machine||!report.prepared)throw Error('missing run');
    const face=report.machine.faceRegions[0];
    f.reviews.saveCrops(entry.id,{expectedRevision:0,preparedId:report.prepared.id,basisRunId:report.machine.id,
      changes:[{regionId:null,proposalId:face.id,box:face.box,disposition:'accepted',profileRef:index===0?'model-a':index===2?'model-b':null}]},randomUUID());
    saved.push(store.save(store.basis(entry.id,face.id),{modelDigest,workerFingerprint:'b'.repeat(64),
      embedding:Array.from({length:128},(_,i)=>i===(index===1?1:0)?1:0),
      quality:{faceWidth:100,faceHeight:100,sharpness:50,clipped:false,detectorScore:.99}}));
  }
  const proposals=createGroupingProposals({db:f.db,store,now:f.now}),memberships=createGroupingMemberships({db:f.db,store,proposals,now:f.now});
  const corrections=createGroupingCorrections({db:f.db,store,now:f.now});
  const query=store.save(store.basis(f.entryId,f.proposals[1].id),{modelDigest,workerFingerprint:'b'.repeat(64),
    embedding:[0,1,...Array<number>(126).fill(0)],quality:{faceWidth:100,faceHeight:100,sharpness:50,clipped:false,detectorScore:.99}});
  return {...f,store,saved,corrections,proposals,memberships,query};
}
it('merges an anonymous group explicitly while preserving prior acceptance history and replay',async()=>{
  const f=await fixture(),suggestion=f.proposals.assess(f.query.id,candidate);
  f.memberships.review(f.query.id,0,suggestion.id,'accept',randomUUID());
  const key=randomUUID(),result=f.corrections.merge(f.saved[1].groupId,f.saved[0].groupId,1,0,key);
  expect(f.corrections.merge(f.saved[1].groupId,f.saved[0].groupId,1,0,key)).toEqual({...result,replayed:true});
  expect(f.store.references(modelDigest).find(face=>face.id===f.query.id)).toMatchObject({groupId:f.saved[0].groupId,profileRef:'model-a',membershipRevision:2});
  expect(f.db.connection.prepare('SELECT group_id FROM grouping_membership_reviews WHERE embedding_id=?').get(f.query.id)?.group_id).toBe(f.saved[1].groupId);
});
it('splits a confirmed likeness into an anonymous group and keeps other identities intact',async()=>{
  const f=await fixture(),suggestion=f.proposals.assess(f.query.id,candidate);
  f.memberships.review(f.query.id,0,suggestion.id,'accept',randomUUID());
  const key=randomUUID(),result=f.corrections.split(f.saved[1].groupId,1,[{embeddingId:f.query.id,expectedRevision:1}],key);
  expect(f.corrections.split(f.saved[1].groupId,1,[{embeddingId:f.query.id,expectedRevision:1}],key)).toEqual({...result,replayed:true});
  expect(f.store.references(modelDigest).find(face=>face.id===f.query.id)).toMatchObject({groupId:result.groupId,profileRef:null,trusted:true,membershipRevision:2});
  expect(f.store.references(modelDigest).find(face=>face.id===f.saved[0].id)?.profileRef).toBe('model-a');
  expect(()=>f.corrections.split(f.saved[0].groupId,0,[{embeddingId:f.saved[0].id,expectedRevision:0}],randomUUID())).toThrow('reviewed_identity_conflict');
});
it('preserves unselected human-confirmed members when the original anonymous anchor is split out',async()=>{
  const f=await fixture(),suggestion=f.proposals.assess(f.query.id,candidate);
  f.memberships.review(f.query.id,0,suggestion.id,'accept',randomUUID());
  const result=f.corrections.split(f.saved[1].groupId,1,[{embeddingId:f.saved[1].id,expectedRevision:0}],randomUUID());
  const faces=f.store.references(modelDigest);
  expect(faces.find(face=>face.id===f.saved[1].id)?.groupId).toBe(result.groupId);
  expect(faces.find(face=>face.id===f.query.id)).toMatchObject({groupId:f.saved[1].groupId,trusted:true,membershipRevision:2});
});
it('rejects conflicting known identities, stale group versions and stale membership versions',async()=>{
  const f=await fixture();
  expect(()=>f.corrections.merge(f.saved[0].groupId,f.saved[2].groupId,0,0,randomUUID())).toThrow('reviewed_identity_conflict');
  expect(()=>f.corrections.merge(f.saved[1].groupId,f.saved[0].groupId,1,0,randomUUID())).toThrow('group_revision_conflict');
  expect(()=>f.corrections.split(f.saved[1].groupId,0,[{embeddingId:f.saved[1].id,expectedRevision:1}],randomUUID())).toThrow('membership_revision_conflict');
});
it('treats both sides of an explicit human merge as confirmed references',async()=>{
  const f=await fixture();
  expect(f.store.references(modelDigest).find(face=>face.id===f.query.id)?.trusted).toBe(false);
  f.corrections.merge(f.saved[1].groupId,f.query.groupId,0,0,randomUUID());
  expect(f.store.references(modelDigest).filter(face=>[f.saved[1].id,f.query.id].includes(face.id)).every(face=>face.trusted)).toBe(true);
});
it('serves existing group choices and applies a versioned merge through the operator API',async()=>{
  const f=await fixture();
  const routes=createGroupingRoutes({db:f.db,store:f.store,proposals:f.proposals,memberships:f.memberships,reports:f.reports,corrections:f.corrections});
  const server=createServer((request,response)=>{void routes.handle(request,response,new AbortController().signal)
    .catch(()=>response.writeHead(500).end());});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const address=server.address();if(!address||typeof address==='string')throw Error('missing server');
  const base=`http://127.0.0.1:${address.port}/api/v1/analysis/grouping/groups`;
  try {
    const page=await(await fetch(base+'?limit=100')).json() as {items:Array<{id:string}>};
    expect(page.items.some(group=>group.id===f.saved[0].groupId)).toBe(true);
    const response=await fetch(`${base}/${f.saved[1].groupId}/merge`,{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':randomUUID()},
      body:JSON.stringify({targetGroupId:f.saved[0].groupId,expectedRevision:0,targetRevision:0})});
    expect(response.status).toBe(200);
    expect(f.store.references(modelDigest).find(face=>face.id===f.saved[1].id)?.profileRef).toBe('model-a');
  }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
});
