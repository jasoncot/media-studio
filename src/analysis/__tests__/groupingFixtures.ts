import {randomUUID} from 'node:crypto';
import {reviewFixture} from './reviewFixtures';
import {createGroupingEligibility} from '../grouping/groupingEligibility';
import {createGroupingStore} from '../grouping/groupingStore';
import {createGroupingPolicies} from '../grouping/groupingPolicies';
import {createGroupingProposals} from '../grouping/groupingProposals';
import {createGroupingAutomation} from '../grouping/groupingAutomation';
import {createGroupingMemberships} from '../grouping/groupingMemberships';
import pins from '../../../runtime/models.lock.json';
export const groupingModelDigest=pins.sface.sha256;
export const groupingCandidate={modelDigest:groupingModelDigest,threshold:.95,minimumMargin:.1,minimumFacePixels:50,minimumSharpness:10,minimumDetectorScore:.9};
export const groupingLimits={confidence:.5,minimumMatches:1,minimumKnown:1,minimumNovel:1,maximumFalseAssociation:.99,maximumMissedMatch:.99,
  maximumManualReview:.99,requiredStrata:['ordinary'],minimumPerStratum:2};
export async function groupingFixture() {
  const f=await reviewFixture(['crop_review'],3),eligibility=createGroupingEligibility({db:f.db,now:f.now});
  eligibility.grantSubmission(f.original.job.submissionId,'release',randomUUID());
  f.reviews.saveCrops(f.entryId,{expectedRevision:0,preparedId:f.preparedId,basisRunId:f.basisRunId,
    changes:[{regionId:null,proposalId:f.proposals[0].id,box:f.proposals[0].box,disposition:'accepted',profileRef:'model-a'}]},randomUUID());
  const store=createGroupingStore({db:f.db,eligibility,reports:f.reports,now:f.now}),saved:Array<{id:string;groupId:string}>=[];
  for(const entry of f.entries) {
    const report=f.reports.entry(entry.id,'crop_review');
    if(report.status!=='available'||!report.machine)throw Error('missing machine');
    for(const face of report.machine.faceRegions) {
      if(saved.length>=4)continue;
      const novel=saved.length===2;
      saved.push(store.save(store.basis(entry.id,face.id),{modelDigest:groupingModelDigest,workerFingerprint:'b'.repeat(64),
        embedding:Array.from({length:128},(_,i)=>i===(novel?1:0)?1:0),
        quality:{faceWidth:100,faceHeight:100,sharpness:50,clipped:false,detectorScore:.99}}));
    }
  }
  const policies=createGroupingPolicies({db:f.db,store,now:f.now}),proposals=createGroupingProposals({db:f.db,store,now:f.now,currentPolicy:model=>policies.active(model)});
  const automation=createGroupingAutomation({db:f.db,store,policies,proposals,now:f.now});
  const cases=[{embeddingId:saved[1].id,expectedGroupId:saved[0].groupId,stratum:'ordinary'},
    {embeddingId:saved[2].id,expectedGroupId:null,stratum:'ordinary'}];
  const memberships=createGroupingMemberships({db:f.db,store,proposals,now:f.now});
  return {...f,eligibility,store,saved,policies,automation,cases,memberships,proposals};
}
