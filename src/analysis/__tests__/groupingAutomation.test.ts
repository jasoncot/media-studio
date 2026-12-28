import {randomUUID} from 'node:crypto';
import {expect,it} from 'vitest';
import {reviewFixture} from './reviewFixtures';
import {createGroupingEligibility} from '../grouping/groupingEligibility';
import {createGroupingStore} from '../grouping/groupingStore';
import {createGroupingPolicies,binomialUpper} from '../grouping/groupingPolicies';
import {createGroupingProposals} from '../grouping/groupingProposals';
import {createGroupingAutomation} from '../grouping/groupingAutomation';
import {createGroupingMemberships} from '../grouping/groupingMemberships';
import {createGroupingRoutes} from '../../http/groupingRoutes';
import {createServer} from 'node:http';
import pins from '../../../runtime/models.lock.json';
const modelDigest=pins.sface.sha256;
const candidate={modelDigest,threshold:.95,minimumMargin:.1,minimumFacePixels:50,minimumSharpness:10,minimumDetectorScore:.9};
const limits={confidence:.5,minimumMatches:1,minimumKnown:1,minimumNovel:1,maximumFalseAssociation:.99,maximumMissedMatch:.99,
  maximumManualReview:.99,requiredStrata:['ordinary'],minimumPerStratum:2};
async function fixture() {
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
      saved.push(store.save(store.basis(entry.id,face.id),{modelDigest,workerFingerprint:'b'.repeat(64),
        embedding:Array.from({length:128},(_,i)=>i===(novel?1:0)?1:0),
        quality:{faceWidth:100,faceHeight:100,sharpness:50,clipped:false,detectorScore:.99}}));
    }
  }
  const policies=createGroupingPolicies({db:f.db,store,now:f.now}),proposals=createGroupingProposals({db:f.db,store,now:f.now});
  const automation=createGroupingAutomation({db:f.db,store,policies,proposals,now:f.now});
  const cases=[{embeddingId:saved[1].id,expectedGroupId:saved[0].groupId,stratum:'ordinary'},
    {embeddingId:saved[2].id,expectedGroupId:null,stratum:'ordinary'}];
  const memberships=createGroupingMemberships({db:f.db,store,proposals,now:f.now});
  return {...f,eligibility,store,saved,policies,automation,cases,memberships,proposals};
}
it('uses exact one-sided binomial bounds rather than treating zero observed errors as certainty',()=>{
  expect(binomialUpper(0,10,.95)).toBeCloseTo(1-Math.pow(.05,.1));
  expect(binomialUpper(1,2,.95)).toBeCloseTo(Math.sqrt(.95));
  expect(binomialUpper(0,0,.95)).toBe(1);
});
it('requires a passing measured evaluation and explicit approval before automatic assignment',async()=>{
  const f=await fixture();
  expect(()=>f.automation.run(modelDigest,100)).toThrow('grouping_automation_disabled');
  const result=f.policies.record(candidate,f.cases,[f.saved[0].id],limits);
  expect(result.report.passed).toBe(true);expect(f.policies.active(modelDigest)).toBeNull();
  const key=randomUUID();
  const receipt=f.policies.approve(result.id,0,'Operator reviewed representative holdout validation',key);
  expect(f.policies.approve(result.id,0,'Operator reviewed representative holdout validation',key)).toEqual({...receipt,replayed:true});
  expect(f.automation.run(modelDigest,100).matched).toBe(2);
  const target=f.automation.current(modelDigest).find(face=>face.id===f.saved[3].id);
  expect(target).toMatchObject({groupId:f.saved[0].groupId,profileRef:'model-a',trusted:false});
  expect(f.automation.run(modelDigest,100).unchanged).toBe(2);
  f.policies.disable(result.id);
  expect(f.automation.current(modelDigest).find(face=>face.id===f.saved[3].id)?.profileRef).toBeNull();
});
it('refuses failed gates, reference leakage, missing strata and stale evaluation inputs',async()=>{
  const f=await fixture();
  const failed=f.policies.record(candidate,f.cases,[f.saved[0].id],{...limits,maximumFalseAssociation:.01});
  expect(()=>f.policies.approve(failed.id,0,'reviewed',randomUUID())).toThrow('evaluation_gate_failed');
  expect(()=>f.policies.record(candidate,f.cases,[f.saved[1].id],limits)).toThrow('evaluation_reference_overlap');
  const missing=f.policies.record(candidate,f.cases,[f.saved[0].id],{...limits,requiredStrata:['partial']});
  expect(missing.report.passed).toBe(false);
  const passing=f.policies.record(candidate,f.cases,[f.saved[0].id],limits);
  f.eligibility.revoke(f.entryId);
  expect(()=>f.policies.approve(passing.id,0,'reviewed',randomUUID())).toThrow('evaluation_input_stale');
});
it('advances bounded batches past already matched and uncertain faces and honors a manual detachment',async()=>{
  const f=await fixture(),policy=f.policies.record(candidate,f.cases,[f.saved[0].id],limits);
  f.policies.approve(policy.id,0,'Synthetic validation fixture',randomUUID());
  const first=f.automation.run(modelDigest,1);
  expect(first.matched).toBe(1);expect(first.nextAfter).not.toBeNull();
  const second=f.automation.run(modelDigest,1,first.nextAfter!);
  expect(second.newGroups).toBe(1);expect(second.nextAfter).not.toBeNull();
  expect(f.automation.run(modelDigest,1,second.nextAfter!).matched).toBe(1);
  f.memberships.review(f.saved[3].id,0,null,'detach',randomUUID());
  expect(f.automation.current(modelDigest).find(face=>face.id===f.saved[3].id)?.profileRef).toBeNull();
  f.automation.run(modelDigest,100);
  expect(f.automation.current(modelDigest).find(face=>face.id===f.saved[3].id)?.profileRef).toBeNull();
});
it('hides a cached automatic identity when a new reviewed competitor makes its evidence stale',async()=>{
  const f=await fixture(),policy=f.policies.record(candidate,f.cases,[f.saved[0].id],limits);
  f.policies.approve(policy.id,0,'Synthetic validation fixture',randomUUID());f.automation.run(modelDigest,100);
  expect(f.automation.current(modelDigest).find(face=>face.id===f.saved[3].id)?.profileRef).toBe('model-a');
  const report=f.reports.entry(f.entries[2].id,'crop_review');
  if(report.status!=='available'||!report.machine||!report.prepared)throw Error('missing third image');
  const face=report.machine.faceRegions[0];
  f.reviews.saveCrops(report.entryId,{expectedRevision:0,preparedId:report.prepared.id,basisRunId:report.machine.id,
    changes:[{regionId:null,proposalId:face.id,box:face.box,disposition:'accepted',profileRef:'model-b'}]},randomUUID());
  f.store.save(f.store.basis(report.entryId,face.id),{modelDigest,workerFingerprint:'b'.repeat(64),
    embedding:[1,...Array<number>(127).fill(0)],quality:{faceWidth:100,faceHeight:100,sharpness:50,clipped:false,detectorScore:.99}});
  expect(f.policies.active(modelDigest)).not.toBeNull();
  expect(f.automation.current(modelDigest).find(item=>item.id===f.saved[3].id)?.profileRef).toBeNull();
  expect(f.automation.run(modelDigest,100).review).toBe(2);
});
it('exposes measured approval and keeps a provisional automatic match correctable through the API',async()=>{
  const f=await fixture(),policy=f.policies.record(candidate,f.cases,[f.saved[0].id],limits);
  const routes=createGroupingRoutes({db:f.db,store:f.store,proposals:f.proposals,memberships:f.memberships,reports:f.reports,
    policies:f.policies,automation:f.automation});
  const server=createServer((request,response)=>{void routes.handle(request,response,new AbortController().signal)
    .catch(()=>response.writeHead(500).end());});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const address=server.address();if(!address||typeof address==='string')throw Error('missing server');
  const base=`http://127.0.0.1:${address.port}/api/v1/analysis/grouping`;
  const post=(path:string,body:unknown)=>fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':randomUUID()},body:JSON.stringify(body)});
  try {
    expect((await post(`/policies/${policy.id}/approve`,{expectedRevision:0,evidence:'Synthetic validation fixture'})).status).toBe(200);
    expect((await post('/automation/run',{limit:100,after:0})).status).toBe(200);
    const page=await (await fetch(base+'/faces?limit=100')).json() as {automationEnabled:boolean;items:Array<{embeddingId:string;automatic:boolean;suggestion:{id:string}|null}>};
    expect(page.automationEnabled).toBe(true);
    const query=page.items.find(face=>face.embeddingId===f.saved[3].id)!;
    expect(query.automatic).toBe(true);expect(query.suggestion).not.toBeNull();
    expect((await post(`/faces/${query.embeddingId}/membership`,{expectedRevision:0,proposalId:query.suggestion!.id,decision:'reject'})).status).toBe(200);
    expect(f.automation.current(modelDigest).find(face=>face.id===query.embeddingId)?.profileRef).toBeNull();
  }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
});
