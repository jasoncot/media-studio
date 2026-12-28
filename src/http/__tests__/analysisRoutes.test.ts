import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createAnalysisRoutes } from '../analysisRoutes';
import type { AnalysisRequest, Purpose } from '../../../shared/analysisDtos';
import { StudioError } from '../../errors';
import { randomUUID } from 'node:crypto';

const servers: Server[] = [];
afterEach(async () => { for (const server of servers.splice(0)) await new Promise<void>(resolve => server.close(() => resolve())); });
const submissionId = '10000000-0000-4000-8000-000000000001';
const entryId = '20000000-0000-4000-8000-000000000002';

describe('analysis operator routes', () => {
  it('passes the explicit current-runtime choice only through restart-remaining',async()=>{
    const seen:boolean[]=[];
    const routes=createAnalysisRoutes({analysis:{continue(_id:string,_key:string,currentRuntime=false){seen.push(currentRuntime);return Promise.resolve({id:randomUUID()});}}} as never);
    const server=createServer((request,response)=>{void routes.handle(request,response,new AbortController().signal).catch(()=>response.writeHead(500).end());});
    servers.push(server);await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const address=server.address();if(!address||typeof address==='string')throw Error('missing server');
    const response=await fetch(`http://127.0.0.1:${address.port}/api/v1/analysis/jobs/${entryId}/restart-remaining`,{method:'POST',
      headers:{'Content-Type':'application/json','Idempotency-Key':randomUUID()},body:'{}'});
    expect(response.status).toBe(202);expect(seen).toEqual([true]);
  });
  it('routes explicit grouping permission and face eligibility separately from crop review', async () => {
    const seen: string[] = [];
    const grouping = {
      grant(id: string) { seen.push(`grant:${id}`); return { grantId: randomUUID(), generation: 1 }; },
      grantSubmission(id: string) { seen.push(`submission-grant:${id}`); return { granted: 2 }; },
      mark(id: string, runId: string, regionId: string) { seen.push(`face:${id}:${runId}:${regionId}`); return { decisionId: randomUUID() }; },
      revoke(id: string) { seen.push(`revoke:${id}`); return 1; }
    };
    const pairs = { next() { seen.push('pair-next'); return null; }, record(first: {entryId: string}, second: {entryId: string}, decision: string) { seen.push(`pair:${first.entryId}:${second.entryId}:${decision}`); return { id: randomUUID() }; } };
    const routes = createAnalysisRoutes({ grouping, pairs } as never);
    const server = createServer((request, response) => { void routes.handle(request, response, new AbortController().signal).then(handled => { if (!handled) response.writeHead(404).end(); }).catch(error => { const e = error instanceof StudioError ? error : new StudioError(500, 'internal_error'); response.writeHead(e.status).end(e.code); }); });
    servers.push(server); await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('missing test address');
    const base = `http://127.0.0.1:${address.port}/api/v1/analysis/entries/${entryId}`;
    const runId = randomUUID(), regionId = randomUUID();
    const post = (path: string, body: unknown) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() }, body: JSON.stringify(body) });
    expect((await post('/grouping-grant', { evidenceRef: 'release-1', scope: 'selected_faces' })).status).toBe(201);
    expect((await fetch(`http://127.0.0.1:${address.port}/api/v1/analysis/grouping/submission-grants`, {method:'POST', headers:{'Content-Type':'application/json','Idempotency-Key':randomUUID()},body:JSON.stringify({submissionId,evidenceRef:'all-visible-release',scope:'all_visible_faces'})})).status).toBe(201);
    expect((await post(`/grouping-faces/${regionId}/eligibility`, { runId, state: 'eligible', evidenceRef: 'release-1' })).status).toBe(201);
    expect((await post('/grouping-grant/revocations', {})).status).toBe(202);
    expect((await fetch(`http://127.0.0.1:${address.port}/api/v1/analysis/grouping/pairs/next`)).status).toBe(200);
    expect((await fetch(`http://127.0.0.1:${address.port}/api/v1/analysis/grouping/pairs`, { method:'POST', headers:{ 'Content-Type':'application/json','Idempotency-Key':randomUUID() }, body:JSON.stringify({ first:{entryId,regionId,reviewId:randomUUID(),cropId:randomUUID(),grantId:randomUUID()}, second:{entryId:submissionId,regionId:randomUUID(),reviewId:randomUUID(),cropId:randomUUID(),grantId:randomUUID()}, decision:'same' }) })).status).toBe(201);
    expect(seen).toEqual([`grant:${entryId}`, `submission-grant:${submissionId}`, `face:${entryId}:${runId}:${regionId}`, `revoke:${entryId}`, 'pair-next', `pair:${entryId}:${submissionId}:same`]);
  });
  it('validates bounded requests and routes analysis, reports, and reviews to their owners', async () => {
    const seen: string[] = [];
    const analysis = {
      capacity() { return Promise.resolve({ activeJobs: 0 }); },
      start(request: AnalysisRequest) { seen.push(`start:${request.submissionId}`); return Promise.resolve({ id: randomUUID(), replayed: false }); },
      get() { return null; }, retry() { return Promise.resolve({}); }, cancel() { return Promise.resolve({}); }, continue() { return Promise.resolve({}); }, requestRender() { return Promise.resolve({}); },
    };
    const reports = { entries() { return { items: [], nextAfter: null }; }, entry() { return { status: 'available' }; }, job() { return {id:'job'}; } };
    const routes = createAnalysisRoutes({ analysis: analysis as never, authorizations: { list(id:string) { seen.push('grant-list:'+id);return {items:[],nextAfter:null}; }, grant() {return {};}, requirePermit(id: string, purpose: Purpose) { seen.push(`permit:${id}:${purpose}`); return {}; } } as never, lifecycle: { withdraw: () => Promise.resolve({}),revoke:()=>Promise.resolve({}),deleteRun:()=>Promise.resolve({}) } as never, reviews: { saveCrops() { seen.push('crop'); return { revision: 1 }; }, saveExclusions() { return {}; }, retryRender: () => Promise.resolve({}) } as never, reports: reports as never, drafts: { create() { return {}; }, append() { return {}; } } as never });
    const server = createServer((request, response) => { void routes.handle(request, response, new AbortController().signal).then(handled => { if (!handled) response.writeHead(404).end(); }).catch(error => { const e = error instanceof StudioError ? error : new StudioError(500, 'internal_error'); response.writeHead(e.status, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: e.code })); }); });
    servers.push(server); await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve)); const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing test address');
    const base = `http://127.0.0.1:${address.port}`;
    expect((await fetch(`${base}/api/v1/analysis/capacity`)).status).toBe(200);
    expect((await fetch(`${base}/api/v1/analysis/entries?purpose=crop_review&limit=100`)).status).toBe(200);
    expect((await fetch(`${base}/api/v1/analysis/entries?purpose=crop_review&limit=101`)).status).toBe(400);
    const key = randomUUID();
    const started = await fetch(`${base}/api/v1/submissions/${submissionId}/analysis`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify({ entryIds: [entryId], purposes: ['crop_review'], mode: 'automatic' }) });
    expect(started.status).toBe(202); expect(seen).toContain(`start:${submissionId}`);
    const crop = await fetch(`${base}/api/v1/analysis/entries/${entryId}/crop-review`, { method: 'PUT', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() }, body: JSON.stringify({ expectedRevision: 0, preparedId: randomUUID(), basisRunId: null, changes: [] }) });
    expect(crop.status).toBe(200); expect(seen).toContain('crop');
    const jobId=randomUUID(),preparedId=randomUUID(),draftId=randomUUID(),grantId=randomUUID();
    for(const [path,method,body,status] of [
      [`/api/v1/analysis/entries/${entryId}?purpose=crop_review`,'GET',undefined,200],
      [`/api/v1/analysis/jobs/${jobId}`,'GET',undefined,200],
      ...['retry','cancel','continue'].map(action=>[`/api/v1/analysis/jobs/${jobId}/${action}`,'POST',{},202]),
      [`/api/v1/analysis/entries/${entryId}/mask-drafts`,'POST',{preparedId,basisRunId:null,baseReviewRevision:0},201],
      [`/api/v1/analysis/mask-drafts/${draftId}/chunks/0`,'PUT',{operations:[]},200],
      [`/api/v1/analysis/entries/${entryId}/exclusion-review`,'PUT',{expectedRevision:0,preparedId,basisRunId:null,draftId,decision:'draft',acknowledgeFullImage:false},200],
      [`/api/v1/analysis/entries/${entryId}/render`,'POST',{purpose:'crop_review',expectedRevision:1},202],
      [`/api/v1/analysis/grants?submissionId=${submissionId}`,'GET',undefined,200],
      ['/api/v1/analysis/grants','POST',{submissionId,entryIds:null,purposes:['crop_review'],evidenceRef:'pilot',materialKind:'synthetic',expiresAt:null},201],
      [`/api/v1/analysis/grants/${grantId}/revocations`,'POST',{expectedRevision:1,purposes:['crop_review'],entryIds:null},202],
      [`/api/v1/analysis/entries/${entryId}/runs/${randomUUID()}?purpose=crop_review`,'DELETE',{},202],
      [`/api/v1/submissions/${submissionId}/media-withdrawals`,'POST',{},202],
    ] as Array<[string,string,unknown,number]>) {
      const response=await fetch(`${base}${path}`,{method,headers:{'Content-Type':'application/json','Idempotency-Key':randomUUID()},...(body===undefined?{}:{body:JSON.stringify(body)})});expect(response.status,path).toBe(status);await response.arrayBuffer();
    }
    expect((await fetch(`${base}/api/v1/analysis/entries/${entryId}/media/${randomUUID()}?purpose=crop_review`)).status).toBe(404);
  });
});
