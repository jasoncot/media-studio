import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { reviewFixture } from './reviewFixtures';
import { createGroupingEligibility } from '../grouping/groupingEligibility';
import { createGroupingStore } from '../grouping/groupingStore';

const observation = { modelDigest:'a'.repeat(64), workerFingerprint:'b'.repeat(64),
  embedding:Array.from({length:128}, (_,i) => i === 0 ? 1 : 0),
  quality:{faceWidth:100,faceHeight:100,sharpness:50,clipped:false,detectorScore:0.99} };
async function fixture(reviewed = true) {
  const f = await reviewFixture();
  const eligibility = createGroupingEligibility({db:f.db,now:f.now});
  eligibility.grant(f.entryId,'release','all_visible_faces');
  if (reviewed) f.reviews.saveCrops(f.entryId,{expectedRevision:0,preparedId:f.preparedId,basisRunId:f.basisRunId,
    changes:f.proposals.map(face=>({regionId:null,proposalId:face.id,box:face.box,disposition:'accepted' as const,profileRef:'model-a'}))},randomUUID());
  const store = createGroupingStore({db:f.db,eligibility,reports:f.reports,now:f.now});
  return {...f,eligibility,store};
}

it('stores repeat processing once and derives trusted groups from existing reviewed identities',async()=>{
  const f=await fixture();
  const basis=f.store.basis(f.entryId,f.proposals[0].id);
  const first=f.store.save(basis,observation);
  expect(f.store.save(basis,observation)).toEqual(first);
  const second=f.store.save(f.store.basis(f.entryId,f.proposals[1].id),observation);
  expect(second.groupId).toBe(first.groupId);
  expect(f.store.references(observation.modelDigest)).toHaveLength(2);
  expect(f.store.references(observation.modelDigest)[0]).toMatchObject({trusted:true,profileRef:'model-a'});
});

it('keeps unreviewed singleton groups provisional without assigning a model',async()=>{
  const f=await fixture(false);
  f.store.save(f.store.basis(f.entryId,f.proposals[0].id),observation);
  expect(f.store.references(observation.modelDigest)[0]).toMatchObject({trusted:false,profileRef:null});
  expect(f.report().review).toBeNull();
});
it('remembers abstentions across bounded reruns and invalidates them when permission ends',async()=>{
  const f=await fixture(false);
  const basis=f.store.basis(f.entryId,f.proposals[0].id);
  f.store.recordReview(basis,observation.modelDigest,'ambiguous_face');
  expect(f.store.completed(observation.modelDigest)).toContain(`${basis.entryId}:${basis.regionId}`);
  f.eligibility.revoke(f.entryId);
  expect(f.store.completed(observation.modelDigest)).toHaveLength(0);
});

it('invalidates stored embeddings on correction and rejects results from an old review',async()=>{
  const f=await fixture();
  const basis=f.store.basis(f.entryId,f.proposals[0].id);
  f.store.save(basis,observation);
  const review=f.report().review;
  if (!review || !('crops' in review)) throw Error('missing review');
  const crop=review.crops[0];
  f.reviews.saveCrops(f.entryId,{expectedRevision:review.revision,preparedId:f.preparedId,basisRunId:f.basisRunId,
    changes:[{regionId:crop.id,proposalId:crop.proposalId,box:crop.box,disposition:'accepted',profileRef:'model-b'}]},randomUUID());
  expect(f.store.references(observation.modelDigest)).toHaveLength(0);
  expect(()=>f.store.save(basis,observation)).toThrow('grouping_basis_changed');
  f.store.save(f.store.basis(f.entryId,f.proposals[0].id),observation);
  expect(f.store.references(observation.modelDigest)[0].profileRef).toBe('model-b');
});

it('removes embeddings on revocation and refuses a late worker result',async()=>{
  const f=await fixture();
  const basis=f.store.basis(f.entryId,f.proposals[0].id);
  f.store.save(basis,observation);
  f.eligibility.revoke(f.entryId);
  expect(f.db.connection.prepare('SELECT COUNT(*) n FROM grouping_embeddings').get()?.n).toBe(0);
  expect(()=>f.store.save(basis,observation)).toThrow('grouping_not_authorized');
  expect(f.store.references(observation.modelDigest)).toHaveLength(0);
});

it('never embeds an excluded face and validates the fixed-length finite worker result',async()=>{
  const f=await fixture();
  const basis=f.store.basis(f.entryId,f.proposals[0].id);
  expect(()=>f.store.save(basis,{...observation,embedding:[1,0]})).toThrow('invalid_grouping_observation');
  expect(()=>f.store.save(basis,{...observation,embedding:Array(128).fill(NaN)})).toThrow('invalid_grouping_observation');
  const review=f.report().review;
  if (!review || !('crops' in review)) throw Error('missing review');
  const crop=review.crops[0];
  f.reviews.saveCrops(f.entryId,{expectedRevision:review.revision,preparedId:f.preparedId,basisRunId:f.basisRunId,
    changes:[{regionId:crop.id,proposalId:crop.proposalId,box:null,disposition:'excluded',profileRef:null}]},randomUUID());
  expect(()=>f.store.basis(f.entryId,f.proposals[0].id)).toThrow('grouping_face_excluded');
});

it('requires fresh selected-face permission when its crop moves to another target',async()=>{
  const f=await fixture(false);f.eligibility.revoke(f.entryId);
  f.eligibility.grant(f.entryId,'per-person releases','selected_faces');
  const [a,b]=f.proposals;
  f.eligibility.mark(f.entryId,f.basisRunId,a.id,'eligible','person A release');
  f.reviews.saveCrops(f.entryId,{expectedRevision:0,preparedId:f.preparedId,basisRunId:f.basisRunId,
    changes:[{regionId:null,proposalId:a.id,box:b.box,disposition:'accepted',profileRef:null}]},randomUUID());
  expect(()=>f.store.basis(f.entryId,a.id)).toThrow('grouping_not_authorized');
  f.eligibility.mark(f.entryId,f.basisRunId,a.id,'eligible','corrected target release');
  expect(f.store.basis(f.entryId,a.id).box).toEqual(b.box);
});

it('preserves an unchanged appearance and its membership correction when a different crop is edited',async()=>{
  const f=await fixture(),[a,b]=f.proposals;
  const appearance=f.store.save(f.store.basis(f.entryId,a.id),observation);
  f.db.connection.prepare("INSERT INTO grouping_membership_reviews VALUES(?,?,1,'detach',NULL,NULL,NULL,?)")
    .run(randomUUID(),appearance.id,f.now());
  const review=f.report().review;if(!review||!('crops' in review))throw Error('missing review');
  const crop=review.crops.find(item=>item.proposalId===b.id)!;
  f.reviews.saveCrops(f.entryId,{expectedRevision:review.revision,preparedId:f.preparedId,basisRunId:f.basisRunId,
    changes:[{regionId:crop.id,proposalId:b.id,box:crop.box,disposition:'accepted',profileRef:'model-b'}]},randomUUID());
  const retained=f.store.references(observation.modelDigest).find(face=>face.id===appearance.id);
  expect(retained).toMatchObject({membershipRevision:1});
  expect(f.db.connection.prepare('SELECT count(*) n FROM grouping_membership_reviews WHERE embedding_id=?').get(appearance.id)?.n).toBe(1);
  expect(retained?.basis.reviewId).toBe(f.report().review?.id);
});
