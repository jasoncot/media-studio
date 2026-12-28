import {randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {expect,it} from 'vitest';
import {groupingFixture,groupingCandidate as candidate,groupingLimits as limits} from './groupingFixtures';
import {createGroupingRoutes} from '../../http/groupingRoutes';
import {StudioError} from '../../errors';

it('recomputes imported validation against stored faces, replays a lost response, and leaves matching off',async()=>{
  const f=await groupingFixture(),routes=createGroupingRoutes({db:f.db,store:f.store,proposals:f.proposals,memberships:f.memberships,
    reports:f.reports,policies:f.policies,automation:f.automation});
  const server=createServer((request,response)=>{void routes.handle(request,response,new AbortController().signal).then(handled=>{if(!handled)response.writeHead(404).end('{}');})
    .catch(error=>response.writeHead(error instanceof StudioError?error.status:500).end(JSON.stringify({error:error instanceof StudioError?error.code:'internal_error'})));});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const address=server.address();if(!address||typeof address==='string')throw Error('missing address');
  const key=randomUUID(),body={candidate,cases:f.cases,referenceIds:[f.saved[0].id],limits};
  const post=()=>fetch(`http://127.0.0.1:${address.port}/api/v1/analysis/grouping/policies`,{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':key},body:JSON.stringify(body)});
  try{
    const first=await post();expect(first.status).toBe(201);const result=await first.json() as {id:string;active:boolean;report:{passed:boolean}};
    expect(result.active).toBe(false);expect(result.report.passed).toBe(true);
    expect((await (await post()).json()) as unknown).toMatchObject({id:result.id,active:false});
    expect(f.policies.list()).toHaveLength(1);
    const large=await fetch(`http://127.0.0.1:${address.port}/api/v1/analysis/grouping/policies`,{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':randomUUID()},
      body:JSON.stringify({...body,cases:Array.from({length:200},()=>f.cases[0])})});
    expect(large.status).toBe(400); // parsed under the dataset bound, then rejects duplicate samples
    const overBudget=await fetch(`http://127.0.0.1:${address.port}/api/v1/analysis/grouping/policies`,{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':randomUUID()},
      body:JSON.stringify({...body,cases:Array.from({length:1000},()=>f.cases[0]),referenceIds:Array<string>(50).fill(f.saved[0].id)})});
    expect(overBudget.status).toBe(400);expect(await overBudget.json()).toEqual({error:'evaluation_work_limit'});
    const extra=await fetch(`http://127.0.0.1:${address.port}/api/v1/analysis/grouping/policies`,{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':randomUUID()},
      body:JSON.stringify({...body,limits:{...limits,unintendedData:'must not persist'}})});
    expect(extra.status).toBe(400);expect(f.policies.list()).toHaveLength(1);
    f.eligibility.revoke(f.entryId);
    expect((await post()).status).toBe(409);
  }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
});
