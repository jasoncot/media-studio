import {randomUUID} from 'node:crypto';
import {expect,it} from 'vitest';
import {binomialUpper} from '../grouping/groupingPolicies';
import {createGroupingRoutes} from '../../http/groupingRoutes';
import {createServer} from 'node:http';
import {createHash} from 'node:crypto';
import {groupingFixture as fixture,groupingModelDigest as modelDigest,groupingCandidate as candidate,groupingLimits as limits} from './groupingFixtures';
it('retains policies recorded in the legacy input format when their evidence is unchanged',async()=>{
  const f=await fixture(),policy=f.policies.record(candidate,f.cases,[f.saved[0].id],limits);
  const ids=[f.saved[0].id,...f.cases.map(sample=>sample.embeddingId)];
  const refs=new Map(f.store.references(modelDigest).map(face=>[face.id,face]));
  const inputs=ids.map(id=>{const {automatic,groupRevision,...old}=refs.get(id)!;void automatic;void groupRevision;return old;});
  f.db.connection.prepare('UPDATE grouping_policies SET inputs_json=?,inputs_digest=? WHERE id=?')
    .run(JSON.stringify(ids),createHash('sha256').update(JSON.stringify(inputs)).digest('hex'),policy.id);
  expect(f.policies.list()[0].current).toBe(true);
  f.policies.approve(policy.id,0,'Synthetic legacy evidence',randomUUID());
  expect(f.policies.active(modelDigest)).not.toBeNull();
});
it('uses exact one-sided binomial bounds rather than treating zero observed errors as certainty',()=>{
  expect(binomialUpper(0,10,.95)).toBeCloseTo(1-Math.pow(.05,.1));
  expect(binomialUpper(1,2,.95)).toBeCloseTo(Math.sqrt(.95));
  expect(binomialUpper(0,0,.95)).toBe(1);
});
it('can assign an identity after a face was confirmed without a model name',async()=>{
  const f=await fixture(),report=f.reports.entry(f.entries[2].id,'crop_review');
  if(report.status!=='available'||!report.prepared||!report.machine)throw Error('missing image');
  const face=report.machine.faceRegions[0];
  f.reviews.saveCrops(report.entryId,{expectedRevision:0,preparedId:report.prepared.id,basisRunId:report.machine.id,
    changes:[{regionId:null,proposalId:face.id,box:face.box,disposition:'accepted',profileRef:null}]},randomUUID());
  const target=f.store.save(f.store.basis(report.entryId,face.id),{modelDigest,workerFingerprint:'b'.repeat(64),
    embedding:[1,...Array<number>(127).fill(0)],quality:{faceWidth:100,faceHeight:100,sharpness:50,clipped:false,detectorScore:.99}});
  const policy=f.policies.record(candidate,f.cases,[f.saved[0].id],limits);
  f.policies.approve(policy.id,0,'Synthetic validation fixture',randomUUID());f.automation.run(modelDigest,100);
  expect(f.automation.current(modelDigest).find(item=>item.id===target.id)).toMatchObject({profileRef:'model-a',automatic:true,trusted:false});
  expect(f.store.references(modelDigest).find(item=>item.id===target.id)?.profileRef).toBeNull();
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
