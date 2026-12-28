import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { reviewFixture } from './reviewFixtures';
import { createGroupingEligibility } from '../grouping/groupingEligibility';
import { createGroupingStore } from '../grouping/groupingStore';
import { createGroupingProposals } from '../grouping/groupingProposals';

const modelDigest='a'.repeat(64);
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
  return {...f,store,eligibility,reference,query,proposals};
}

it('persists a reproducible match suggestion without changing membership or model assignments',async()=>{
  const f=await fixture();
  const suggestion=f.proposals.assess(f.query.id,candidate);
  expect(suggestion).toMatchObject({decision:{kind:'match',groupId:f.reference.groupId,profileRef:'model-a'},automationApplied:false});
  expect(f.proposals.assess(f.query.id,candidate).id).toBe(suggestion.id);
  expect(f.store.references(modelDigest).find(row=>row.id===f.query.id)?.groupId).toBe(f.query.groupId);
  expect(f.proposals.current(f.query.id)?.id).toBe(suggestion.id);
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
