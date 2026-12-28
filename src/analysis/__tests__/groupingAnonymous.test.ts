import {randomUUID} from 'node:crypto';
import {expect,it} from 'vitest';
import {groupingFixture,groupingModelDigest as model,groupingCandidate as candidate,groupingLimits as limits} from './groupingFixtures';
import {createGroupingCorrections} from '../grouping/groupingCorrections';

async function fixture() {
  const f=await groupingFixture();
  const report=f.reports.entry(f.entries[2].id,'crop_review');
  if(report.status!=='available'||!report.machine)throw Error('missing report');
  const appearances=report.machine.faceRegions.map(face=>f.store.save(f.store.basis(report.entryId,face.id),{
    modelDigest:model,workerFingerprint:'b'.repeat(64),embedding:[0,1,...Array<number>(126).fill(0)],
    quality:{faceWidth:100,faceHeight:100,sharpness:50,clipped:false,detectorScore:.99}}));
  const policy=f.policies.record(candidate,f.cases,[f.saved[0].id],limits);
  f.policies.approve(policy.id,0,'Synthetic validation fixture',randomUUID());
  return {...f,appearances,policy};
}

it('forms a provisional unnamed group from direct seed matches without promoting automatic references',async()=>{
  const f=await fixture();f.automation.run(model,100);f.automation.run(model,100);
  const faces=f.automation.current(model),seed=faces.find(face=>face.id===f.saved[2].id)!;
  expect(seed).toMatchObject({automatic:true,profileRef:null,trusted:false});
  for(const appearance of f.appearances)expect(faces.find(face=>face.id===appearance.id)).toMatchObject({groupId:seed.groupId,automatic:true,profileRef:null,trusted:false});
  expect(f.store.references(model).find(face=>face.id===f.appearances[0].id)?.trusted).toBe(false);
});

it('does not extend a provisional group by matching another automatically joined member',async()=>{
  const f=await fixture();
  // A--B and B--C pass .95; A--C fails. B must never become C's target.
  const radians=(degrees:number)=>degrees*Math.PI/180;
  const vector=(degrees:number)=>[Math.sin(radians(degrees)),Math.cos(radians(degrees)),...Array<number>(126).fill(0)];
  const update=(id:string,degrees:number)=>{
    const row=f.db.connection.prepare('SELECT observation_json FROM grouping_embeddings WHERE id=?').get(id)!;
    const observation=JSON.parse(String(row.observation_json)) as {embedding:number[]};observation.embedding=vector(degrees);
    f.db.connection.prepare('UPDATE grouping_embeddings SET observation_json=? WHERE id=?').run(JSON.stringify(observation),id);
  };
  update(f.appearances[0].id,15);update(f.appearances[1].id,30);
  f.automation.run(model,100);f.automation.run(model,100);
  const faces=f.automation.current(model),seed=faces.find(face=>face.id===f.saved[2].id)!;
  expect(faces.find(face=>face.id===f.appearances[1].id)?.groupId).not.toBe(seed.groupId);
});

it('keeps provisional matches correctable',async()=>{
  const f=await fixture();f.automation.run(model,100);f.automation.run(model,100);
  const query=f.appearances[0].id,proposal=f.proposals.current(query)!;
  expect(proposal?.decision.kind).toBe('match');
  f.memberships.review(query,0,proposal.id,'reject',randomUUID());
  f.automation.run(model,100);
  expect(f.automation.current(model).find(face=>face.id===query)?.automatic).toBe(false);
});

it('propagates a later model label through independently reviewed seed evidence',async()=>{
  const f=await fixture();
  for(const appearance of f.appearances){
    const row=f.db.connection.prepare('SELECT observation_json FROM grouping_embeddings WHERE id=?').get(appearance.id)!;
    const value=JSON.parse(String(row.observation_json)) as {embedding:number[]};value.embedding=[0,0,1,...Array<number>(125).fill(0)];
    f.db.connection.prepare('UPDATE grouping_embeddings SET observation_json=? WHERE id=?').run(JSON.stringify(value),appearance.id);
  }
  f.automation.run(model,100);f.automation.run(model,100);
  const seed=f.store.references(model).find(face=>face.id===f.appearances[0].id)!;
  f.memberships.label(seed.groupId,'model-b',seed.groupRevision,randomUUID());
  expect(f.store.references(model).find(face=>face.id===seed.id)).toMatchObject({profileRef:'model-b',trusted:true});
  f.automation.run(model,100);
  expect(f.automation.current(model).find(face=>face.id===f.appearances[1].id)).toMatchObject({profileRef:'model-b',automatic:true,trusted:false});
});

it('lets explicit pair confirmation promote a provisional seed into an independent reviewed reference',async()=>{
  const f=await fixture();f.automation.run(model,100);f.automation.run(model,100);
  const query=f.appearances[0].id,proposal=f.proposals.current(query)!;
  f.memberships.review(query,0,proposal.id,'accept',randomUUID());
  const faces=f.store.references(model),seed=faces.find(face=>face.id===f.saved[2].id)!;
  expect(seed.trusted).toBe(true);
  expect(faces.find(face=>face.id===query)).toMatchObject({trusted:true,anchorId:seed.id,groupId:seed.groupId});
});

it('can split an automatically joined face using the group displayed to the operator',async()=>{
  const f=await fixture();f.automation.run(model,100);f.automation.run(model,100);
  const corrections=createGroupingCorrections({db:f.db,store:f.store,now:f.now,faces:()=>f.automation.current(model)});
  const query=f.automation.current(model).find(face=>face.id===f.appearances[0].id)!;
  expect(corrections.groups().find(group=>group.id===query.groupId)?.faces).toBe(3);
  const result=corrections.split(query.groupId,query.groupRevision,[{embeddingId:query.id,expectedRevision:query.membershipRevision}],randomUUID());
  expect(f.store.references(model).find(face=>face.id===query.id)).toMatchObject({groupId:result.groupId,trusted:true});
  f.automation.run(model,100);f.automation.run(model,100);
  expect(f.automation.current(model).find(face=>face.id===f.saved[2].id)?.groupId).not.toBe(result.groupId);
  expect(f.automation.current(model).find(face=>face.id===f.appearances[1].id)?.groupId).not.toBe(result.groupId);
});

it('refuses to name an unseen seed from an automatically joined member',async()=>{
  const f=await fixture();f.automation.run(model,100);f.automation.run(model,100);
  const seed=f.store.references(model).find(face=>face.id===f.saved[2].id)!;
  expect(()=>f.memberships.label(seed.groupId,'model-b',seed.groupRevision,randomUUID(),f.appearances[0].id)).toThrow('grouping_label_requires_reference');
  expect(f.store.references(model).find(face=>face.id===seed.id)?.trusted).toBe(false);
});

it('withdraws provisional suggestions when unrelated evaluation evidence becomes stale',async()=>{
  const f=await fixture();f.automation.run(model,100);f.automation.run(model,100);
  const query=f.appearances[0].id;
  expect(f.proposals.current(query)?.decision.kind).toBe('match');
  f.db.connection.prepare('DELETE FROM grouping_embeddings WHERE id=?').run(f.saved[1].id);
  expect(f.policies.active(model)).toBeNull();
  expect(f.proposals.current(query)).toBeNull();
});
