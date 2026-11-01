import { randomUUID } from 'node:crypto';
import { describe,expect,it } from 'vitest';
import { StudioError } from '../../errors';
import { coordinatorFixture } from '../../imports/__tests__/coordinatorFixtures';
import { storeFixture,metadata } from '../../originals/__tests__/fixtures';
import { emptyImportCounts } from '../../imports/importTypes';
import { createReferenceRegistry } from '../../declarations/referenceRegistry';
import { createReviewService } from '../reviewService';
const body={expectedRevision:0,disposition:'accepted' as const,profileRefs:['p'],permissionRef:'declared',assetRole:'scene_baseline' as const,sceneRef:'room'};
async function fixture(){const f=await storeFixture();const j=f.job();await f.stage(j);f.imports.transition(j.job.id,j.attempt.id,['hashing'],{state:'publishing',inventoryComplete:true});await f.store.publish(j.job.id,j.attempt.id,{state:'completed_with_issues',counts:emptyImportCounts(),declarations:{unresolvedEntries:0,issueCodes:[]},completedAt:f.now()});const refs=createReferenceRegistry(f.db,f.now);refs.register('profile',{ref:'p'},randomUUID());refs.register('permission',{ref:'declared'},randomUUID());refs.register('scene',{ref:'room'},randomUUID());return{...f,j,reviews:createReviewService({db:f.db,references:refs,now:f.now})};}
describe('revisioned metadata review',()=>{
  it('oldKeyReturnsItsOriginalReviewRevision',async()=>{
    const f=await fixture();const key=randomUUID();expect(f.reviews.review(f.j.entry.id,body,key).review.revision).toBe(1);
    f.reviews.review(f.j.entry.id,{...body,expectedRevision:1,disposition:'excluded'},randomUUID());expect(f.reviews.review(f.j.entry.id,body,key).review.revision).toBe(1);
    expect(()=>f.reviews.review(f.j.entry.id,body,randomUUID())).toThrow('review_revision_conflict');expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM entry_reviews').get()?.n).toBe(2);
  });
  it('acknowledgementCannotExtendRetirement',async()=>{
    const f=await fixture();const key=randomUUID();const revision=f.imports.get(f.j.job.id)!.reportRevision;const first=f.reviews.acknowledge(f.j.job.id,revision,key);f.advance(1000);
    expect(f.reviews.acknowledge(f.j.job.id,revision,key).retireAt).toBe(first.acknowledgedAt+172_800_000);
    const later=f.reviews.acknowledge(f.j.job.id,f.imports.get(f.j.job.id)!.reportRevision,randomUUID());expect(later.acknowledgedAt).toBe(first.acknowledgedAt);expect(later.retireAt).toBe(first.retireAt);
    expect(()=>f.reviews.acknowledge(f.j.job.id,0,randomUUID())).toThrow('report_revision_conflict');
  });
  it('accepted metadata survives a resumed import and keeps correct pending counts',async()=>{
    const f=await coordinatorFixture([{name:'first.jpg',bytes:Buffer.from('ffd8ff616263','hex')},{name:'second.jpg',bytes:Buffer.from('ffd8ff646566','hex')}]);f.images.validate=(_attempt,entry)=>entry.ordinal===2?Promise.reject(new StudioError(503,'worker_isolation_unavailable')):Promise.resolve({ok:true,metadata});f.coordinator.wake();await f.wait(['interrupted']);
    const refs=createReferenceRegistry(f.db,f.now);refs.register('profile',{ref:'p'},randomUUID());refs.register('permission',{ref:'declared'},randomUUID());refs.register('scene',{ref:'room'},randomUUID());const reviews=createReviewService({db:f.db,references:refs,now:f.now});const first=f.journal.entries(f.job.id)[0];reviews.review(first.id,body,randomUUID());
    f.images.validate=()=>Promise.resolve({ok:true,metadata});await f.coordinator.retry(f.job.id,randomUUID());await f.wait(['completed']);expect(f.journal.get(f.job.id)?.counts.pendingReviews).toBe(1);expect(f.db.connection.prepare('SELECT MAX(revision) AS n FROM entry_reviews WHERE entry_id=?').get(first.id)?.n).toBe(1);
  });
  it('withdrawal hides settings and report payloads immediately',async()=>{
    const f=await storeFixture();const j=f.job(Buffer.from('abc'),{manifestPath:null,defaults:{profileRef:'private-profile',permissionRef:null},folders:[]});await f.stage(j);await f.publish(j);const pending=f.store.withdraw(j.job.id);
    try{expect(f.imports.get(j.job.id)?.settings.defaults.profileRef).toBeNull();}finally{await pending;}
  });
  it('baseline review is a declaration and no purpose grant',async()=>{
    const f=await fixture();expect(f.reviews.review(f.j.entry.id,body,randomUUID()).review).toMatchObject({assetRole:'scene_baseline',profileRefs:['p']});expect(f.reviews.review(f.j.entry.id,{...body,expectedRevision:1},randomUUID()).review).not.toHaveProperty('approvedPurpose');
  });
});
