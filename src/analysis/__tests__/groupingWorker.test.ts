import { expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { reviewFixture } from './reviewFixtures';
import { createGroupingEligibility } from '../grouping/groupingEligibility';
import { createGroupingStore } from '../grouping/groupingStore';
import { recognitionPayload, authorizeRecognitionRequest, readRecognitionResult } from '../grouping/groupingWorker';
import pins from '../../../runtime/models.lock.json';

it('binds recognition requests to the current authorized crop, entry and geometry',async()=>{
  const f=await reviewFixture();
  const eligibility=createGroupingEligibility({db:f.db,now:f.now});
  eligibility.grant(f.entryId,'release','all_visible_faces');
  const store=createGroupingStore({db:f.db,eligibility,reports:f.reports,now:f.now});
  const payload=recognitionPayload(store.basis(f.entryId,f.proposals[0].id));
  expect(()=>authorizeRecognitionRequest(store,f.entryId,payload)).not.toThrow();
  expect(()=>authorizeRecognitionRequest(store,randomUUID(),payload)).toThrow();
  expect(()=>authorizeRecognitionRequest(store,f.entryId,{...payload,recognitionTarget:{x:0,y:0,width:1,height:1}})).toThrow('grouping_target_changed');
  eligibility.revoke(f.entryId);
  expect(()=>authorizeRecognitionRequest(store,f.entryId,payload)).toThrow('grouping_not_authorized');
});

it('admits only the pinned finite embedding result and preserves abstention reasons',()=>{
  const value={schema:1,status:'embedded',modelDigest:pins.sface.sha256,embedding:Array(128).fill(.1),
    quality:{faceWidth:100,faceHeight:100,sharpness:5,clipped:false,detectorScore:.9}};
  expect(readRecognitionResult(value,'a'.repeat(64))).toMatchObject({status:'embedded',observation:{modelDigest:pins.sface.sha256}});
  expect(()=>readRecognitionResult({...value,modelDigest:'b'.repeat(64)},'a'.repeat(64))).toThrow('invalid_recognition_result');
  expect(()=>readRecognitionResult({...value,embedding:[1,0]},'a'.repeat(64))).toThrow();
  expect(readRecognitionResult({schema:1,status:'review',reason:'ambiguous_face'},'a'.repeat(64)))
    .toEqual({status:'review',reason:'ambiguous_face'});
  expect(()=>readRecognitionResult({schema:1,status:'review',reason:'anything'},'a'.repeat(64))).toThrow();
});
