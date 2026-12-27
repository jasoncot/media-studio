import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createDerivedRoutes } from '../derivedRoutes';
import { StudioError } from '../../errors';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Purpose } from '../../../shared/analysisDtos';

const servers: Server[] = [];
afterEach(async () => { for (const server of servers.splice(0)) await new Promise<void>(resolve => server.close(() => resolve())); });
const entryId = '10000000-0000-4000-8000-000000000001';
const refId = '20000000-0000-4000-8000-000000000002';

describe('purpose-scoped private derivative media', () => {
  it('serves a face crop only while its grouping permission and crop review are current', async () => {
    let allowed = true, reads = 0;
    const permit = { entryId, purpose: 'crop_review' as Purpose, generation: 1, grantId: 'grant' };
    const pairs = { preview(face: {entryId:string;regionId:string;reviewId:string;cropId:string;grantId:string}) {
      expect(face).toMatchObject({entryId,regionId:refId,reviewId:refId,cropId:refId,grantId:refId});
      if (!allowed) throw new StudioError(403, 'grouping_not_authorized');
      return {id:refId,kind:'crop_preview'};
    } };
    const router = createDerivedRoutes({ pairs: pairs as never,
      authorizations:{requirePermit:()=>permit,assertCurrent() {}} as never,
      reports:{entry:()=>({})} as never,
      derived:{async withRead(id:string,_permit:unknown,work:(reader:AsyncIterable<Uint8Array>,meta:{mime:'image/webp';bytes:number})=>Promise<void>) {
        reads++; expect(id).toBe(refId);
        async function* chunks() { yield await Promise.resolve(new TextEncoder().encode('crop')); }
        await work(chunks(),{mime:'image/webp',bytes:4});
      }} as never });
    const server = createServer((request,response) => { void router.handle(request,response,new AbortController().signal).catch(error => { const value = error instanceof StudioError ? error : new StudioError(500,'internal_error'); response.writeHead(value.status).end(value.code); }); });
    servers.push(server); await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    const address=server.address(); if (!address || typeof address==='string') throw new Error('missing address');
    const url=`http://127.0.0.1:${address.port}/api/v1/analysis/grouping/faces/${entryId}/${refId}/media?reviewId=${refId}&cropId=${refId}&grantId=${refId}`;
    const ok=await fetch(url); expect(ok.status).toBe(200); expect(await ok.text()).toBe('crop');
    allowed=false;
    const denied=await fetch(url); expect(denied.status).toBe(403); expect(reads).toBe(1);
  });
  it('aborts a backpressured old-generation preview and releases its read owner without aborting a regrant stream', async () => {
    let generation=1, pins=0, writes=0;
    const router=createDerivedRoutes({ authorizations:{requirePermit:()=>({entryId,purpose:'crop_review',generation,grantId:`grant-${generation}`}),assertCurrent() {}} as never, reports:{entry:()=>({media:[{id:refId,entryId,purpose:'crop_review'}]})} as never, derived:{async withRead(_id: string,_permit:unknown,work:(reader:AsyncIterable<Uint8Array>,meta:{mime:string;bytes:number})=>Promise<void>) { pins++; try { async function* reader() { yield await Promise.resolve(Buffer.from('image')); } await work(reader(),{mime:'image/webp',bytes:5}); } finally { pins--; } }} as never });
    function connection() {
      const request=Object.assign(new EventEmitter(),{url:`/api/v1/analysis/entries/${entryId}/media/${refId}?purpose=crop_review`,method:'GET',headers:{}}) as unknown as IncomingMessage;
      const emitter = new EventEmitter();
      const response=Object.assign(emitter,{headersSent:false,destroyed:false,writeHead() { this.headersSent=true; },write() { writes++;return false; },destroy() { this.destroyed=true;emitter.emit('close'); },end() {emitter.emit('close');}}) as unknown as ServerResponse;
      return {request,response};
    }
    const old=connection(), oldDone=router.handle(old.request,old.response,new AbortController().signal); await expect.poll(()=>writes).toBe(1);
    generation=3;const fresh=connection(), freshDone=router.handle(fresh.request,fresh.response,new AbortController().signal);await expect.poll(()=>writes).toBe(2);
    try { await router.streams.abortEntry(entryId,'crop_review',1);await oldDone;expect(pins).toBe(1);expect(old.response.destroyed).toBe(true);expect(fresh.response.destroyed).toBe(false); }
    finally { await router.streams.close();await freshDone; }
    expect(pins).toBe(0);
  });
  it('streams only report-listed references, denies cross-purpose guesses, and rejects ranges', async () => {
    let reads = 0;
    const permit = { entryId, purpose: 'crop_review' as Purpose, generation: 1, grantId: 'grant' };
    const auth = { requirePermit(id: string, purpose: Purpose) { if (id !== entryId || purpose !== 'crop_review') throw new StudioError(403, 'purpose_not_authorized'); return permit; }, assertCurrent() {} };
    const reports = { entry() { return { media: [{ id: refId, entryId, purpose: 'crop_review' }] }; } };
    const derived = { async withRead(id: string, _permit: unknown, work: (reader: AsyncIterable<Uint8Array>, meta: { mime: 'image/webp'; bytes: number; width: number; height: number }) => Promise<void>) { reads++; expect(id).toBe(refId); async function* chunks() { yield await Promise.resolve(new TextEncoder().encode('image-bytes')); } await work(chunks(), { mime: 'image/webp', bytes: 11, width: 10, height: 8 }); } };
    const router = createDerivedRoutes({ derived: derived as never, authorizations: auth as never, reports: reports as never });
    const server = createServer((request, response) => { void router.handle(request, response, new AbortController().signal).catch(error => { const value = error instanceof StudioError ? error : new StudioError(500, 'internal_error'); response.writeHead(value.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify({ error: value.code })); }); });
    servers.push(server); await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve)); const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing test address');
    const base = `http://127.0.0.1:${address.port}/api/v1/analysis/entries/${entryId}/media/${refId}`;
    const ok = await fetch(`${base}?purpose=crop_review`); expect(ok.status).toBe(200); expect(ok.headers.get('cache-control')).toContain('no-store'); expect(await ok.text()).toBe('image-bytes');
    const guessed = await fetch(`${base}?purpose=exclusion_review`); expect(guessed.status).toBe(403);
    const range = await fetch(`${base}?purpose=crop_review`, { headers: { Range: 'bytes=0-2' } }); expect(range.status).toBe(416);
    expect(reads).toBe(1);
  });
});
