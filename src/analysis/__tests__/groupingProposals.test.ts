import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { reviewFixture } from './reviewFixtures';
import { createGroupingEligibility } from '../grouping/groupingEligibility';
import { createGroupingStore } from '../grouping/groupingStore';
import { createGroupingProposals } from '../grouping/groupingProposals';
import { createGroupingMemberships } from '../grouping/groupingMemberships';
import { createGroupingRoutes } from '../../http/groupingRoutes';
import { createServer } from 'node:http';
import pins from '../../../runtime/models.lock.json';

const modelDigest=pins.sface.sha256;
const observation={modelDigest,workerFingerprint:'b'.repeat(64),embedding:[1,...Array<number>(127).fill(0)],
  quality:{faceWidth:100,faceHeight:100,sharpness:50,clipped:false,detectorScore:.99}};
const candidate={modelDigest,evaluationDigest:'c'.repeat(64),threshold:.95,minimumMargin:.1,enabled:true,
  minimumFacePixels:50,minimumSharpness:10,minimumDetectorScore:.9};
async function fixture() {
  const f=await reviewFixture();
  const eligibility=createGroupingEligibility({db:f.db,now:f.now});
  eligibility.grant(f.entryId,'release','all_visible_faces');
  f.reviews.saveCrops(f.entryId,{expectedRevision:0,preparedId:f.preparedId,basisRunId:f.basisRunId,
    changes:[{regionId:null,proposalId:f.proposals[0].id,box:f.proposals[0].box,disposition:'accepted',profileRef:'model-a'}]},randomUUID());
  const store=createGroupingStore({db:f.db,eligibility,reports:f.reports,now:f.now});
  const reference=store.save(store.basis(f.entryId,f.proposals[0].id),observation);
  const query=store.save(store.basis(f.entryId,f.proposals[1].id),observation);
  const proposals=createGroupingProposals({db:f.db,store,now:f.now});
  const memberships=createGroupingMemberships({db:f.db,store,proposals,now:f.now});
  return {...f,store,eligibility,reference,query,proposals,memberships};
}

it('persists a reproducible match suggestion without changing membership or model assignments',async()=>{
  const f=await fixture();
  const suggestion=f.proposals.assess(f.query.id,candidate);
  expect(suggestion).toMatchObject({decision:{kind:'match',groupId:f.reference.groupId,profileRef:'model-a'},automationApplied:false});
  expect(f.proposals.assess(f.query.id,candidate).id).toBe(suggestion.id);
  expect(f.store.references(modelDigest).find(row=>row.id===f.query.id)?.groupId).toBe(f.query.groupId);
  expect(f.proposals.current(f.query.id)?.id).toBe(suggestion.id);
});

it('accepts a likeness into its group and makes the human confirmation a trusted reference',async()=>{
  const f=await fixture(),suggestion=f.proposals.assess(f.query.id,candidate),key=randomUUID();
  const saved=f.memberships.review(f.query.id,0,suggestion.id,'accept',key);
  expect(f.memberships.review(f.query.id,0,suggestion.id,'accept',key)).toEqual({...saved,replayed:true});
  expect(f.store.references(modelDigest).find(row=>row.id===f.query.id))
    .toMatchObject({groupId:f.reference.groupId,profileRef:'model-a',trusted:true,anchorId:f.reference.id,membershipRevision:1});
  const review=f.report().review;
  expect(review && 'crops' in review ? review.crops.length : 0).toBe(1);
  expect(()=>f.memberships.review(f.query.id,0,suggestion.id,'accept',randomUUID())).toThrow('membership_revision_conflict');
  f.memberships.review(f.query.id,1,null,'detach',randomUUID());
  expect(f.store.references(modelDigest).find(row=>row.id===f.query.id))
    .toMatchObject({groupId:f.query.groupId,profileRef:null,trusted:false,membershipRevision:2});
});

it('keeps rejected groups out of subsequent suggestions',async()=>{
  const f=await fixture(),suggestion=f.proposals.assess(f.query.id,candidate);
  f.memberships.review(f.query.id,0,suggestion.id,'reject',randomUUID());
  expect(f.proposals.assess(f.query.id,candidate).decision).toEqual({kind:'new_group'});
});

it('invalidates dependent memberships when the original identity anchor disappears',async()=>{
  const f=await fixture(),suggestion=f.proposals.assess(f.query.id,candidate),key=randomUUID();
  f.memberships.review(f.query.id,0,suggestion.id,'accept',key);
  f.db.connection.prepare('DELETE FROM grouping_embeddings WHERE id=?').run(f.reference.id);
  expect(f.store.references(modelDigest).find(row=>row.id===f.query.id))
    .toMatchObject({groupId:f.query.groupId,profileRef:null,trusted:false,membershipRevision:1});
  expect(()=>f.memberships.review(f.query.id,0,null,'detach',randomUUID())).toThrow('membership_revision_conflict');
  expect(()=>f.memberships.review(f.query.id,0,suggestion.id,'accept',key)).toThrow('grouping_proposal_stale');
});
it('labels anonymous groups as independent references while preserving existing reviewed labels',async()=>{
  const f=await fixture(),key=randomUUID(),oldSuggestion=f.proposals.assess(f.query.id,candidate);
  const receipt=f.memberships.label(f.query.groupId,'model-b',0,key);
  expect(f.memberships.label(f.query.groupId,'model-b',0,key)).toEqual({...receipt,replayed:true});
  expect(f.store.references(modelDigest).find(row=>row.id===f.query.id))
    .toMatchObject({profileRef:'model-b',trusted:true,anchorId:f.query.id,groupRevision:1});
  expect(()=>f.memberships.label(f.reference.groupId,'model-b',0,randomUUID())).toThrow('reviewed_identity_conflict');
  expect(()=>f.memberships.label(f.query.groupId,'missing',1,randomUUID())).toThrow('profile_not_found');
  expect(f.proposals.current(f.query.id)).toBeNull();
  expect(()=>f.memberships.review(f.query.id,0,oldSuggestion.id,'accept',randomUUID())).toThrow('grouping_proposal_stale');
  const next=f.proposals.assess(f.query.id,candidate);
  expect(()=>f.memberships.review(f.query.id,0,next.id,'accept',randomUUID())).toThrow('reviewed_identity_conflict');
});
it('serves protected group review data without embeddings and accepts a versioned operator decision',async()=>{
  const f=await fixture(),suggestion=f.proposals.assess(f.query.id,candidate);
  const routes=createGroupingRoutes({db:f.db,store:f.store,proposals:f.proposals,memberships:f.memberships,reports:f.reports});
  const server=createServer((request,response)=>{
    void routes.handle(request,response,new AbortController().signal).catch(()=>response.writeHead(500).end());
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const address=server.address();if(!address||typeof address==='string')throw Error('missing server');
  const base=`http://127.0.0.1:${address.port}/api/v1/analysis/grouping`;
  try {
    const page=await (await fetch(`${base}/faces?limit=100`)).json() as {items:Array<{embeddingId:string;suggestion:{id:string}|null}>;automationEnabled:boolean};
    expect(page.items).toHaveLength(2);expect(page.automationEnabled).toBe(false);
    expect(JSON.stringify(page)).not.toContain('workerFingerprint');expect(JSON.stringify(page)).not.toContain('"embedding":');
    expect(page.items.find(face=>face.embeddingId===f.query.id)?.suggestion?.id).toBe(suggestion.id);
    const saved=await fetch(`${base}/faces/${f.query.id}/membership`,{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':randomUUID()},
      body:JSON.stringify({expectedRevision:0,proposalId:suggestion.id,decision:'accept'})});
    expect(saved.status).toBe(200);
    expect(f.store.references(modelDigest).find(face=>face.id===f.query.id)?.profileRef).toBe('model-a');
  } finally {server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
});

it('removes suggestions when their trusted reference is corrected or permission ends',async()=>{
  const f=await fixture();
  f.proposals.assess(f.query.id,candidate);
  f.eligibility.revoke(f.entryId);
  expect(()=>f.proposals.current(f.query.id)).toThrow('grouping_embedding_unavailable');
  expect(f.db.connection.prepare('SELECT COUNT(*) n FROM grouping_match_proposals').get()?.n).toBe(0);
});

it('evaluates crop quality independently and prevents provisional-reference chains',async()=>{
  const f=await fixture();
  expect(f.proposals.assess(f.query.id,{...candidate,minimumSharpness:60}).decision)
    .toEqual({kind:'review',reason:'crop_quality'});
  expect(f.proposals.assess(f.query.id,{...candidate,enabled:false}).decision)
    .toEqual({kind:'review',reason:'policy_disabled'});
  expect(()=>f.proposals.assess(f.query.id,{...candidate,minimumSharpness:NaN})).toThrow('invalid_grouping_quality_policy');
  expect(f.proposals.assess(f.reference.id,candidate).decision).toEqual({kind:'new_group'});
});
