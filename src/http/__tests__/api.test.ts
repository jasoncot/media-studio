import { afterEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { once } from 'node:events';
import { readdir } from 'node:fs/promises';
import { createStudioApplication } from '../app';
import type { StudioApplication } from '../app';
import { createStudioRegistry } from '../../submissions/registry';
import type { Photographer, StudioProject, Submission } from '../../submissions/submissionTypes';
import type { NamedRecordPage } from '../../../shared/batchDtos';
import { otherStudioId, registerCleanup, testSecret, workspaceFixture } from '../../__tests__/fixtures';
import { openStudioIntake } from '../../intake/intakeService';
import { createUploadGuard } from '../../intake/uploadGuard';
import { openMediaSubsystem } from '../../mediaSubsystem';
import { createBatchSummaries } from '../../batches/batchSummaries';
import { createBatchRoutes } from '../batchRoutes';

const applications: StudioApplication[] = [];
afterEach(async () => { for (const app of applications.splice(0).reverse()) await app.close(); });

async function httpFixture() {
  const f = await workspaceFixture();
  const registry = createStudioRegistry(f.db, () => 1790000000000);
  const uploadGuard = createUploadGuard();
  const intake = await openStudioIntake({ config: f.config, db: f.db, now: Date.now, uploadGuard });
  registerCleanup(() => intake.close());
  const imports = await openMediaSubsystem({ config: f.config, db: f.db, now: Date.now, intake, uploadGuard });
  registerCleanup(() => imports.close());
  const app = createStudioApplication({ config: f.config, registry, intake, publicRoutes: imports.publicRoutes, operatorRoutes: [...imports.operatorRoutes, createBatchRoutes(createBatchSummaries(f.db))] });
  applications.push(app);
  const address = await app.listen();
  const project = registry.createProject('Project');
  const photographer = registry.createPhotographer('Photographer');
  const input = { projectId: project.id, photographerId: photographer.id, name: 'Photos', declaredBytes: 100 };
  const call = (path: string, init: RequestInit = {}, authorized = true): Promise<Response> => fetch(new URL(path, address), {
    ...init, headers: { ...(authorized ? { Authorization: `Bearer ${testSecret}` } : {}), ...init.headers },
  });
  const post = (path: string, value: unknown, key: string = randomUUID()): Promise<Response> => call(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify(value),
  });
  return { ...f, registry, app, address, input, call, post };
}

describe('operator registry API', () => {
  it('creates and retrieves records through authenticated HTTP', async () => {
    const f = await httpFixture();
    const photoResponse = await f.post('/api/v1/photographers', { name: '  Photographer B  ' });
    expect(photoResponse.status).toBe(201);
    const { photographer } = await photoResponse.json() as { photographer: Photographer };
    expect(photographer.name).toBe('Photographer B');
    const projectResponse = await f.post('/api/v1/projects', { name: 'Project B' });
    const { project } = await projectResponse.json() as { project: StudioProject };
    expect(projectResponse.status).toBe(201);
    const input = { ...f.input, projectId: project.id, photographerId: photographer.id, declaredBytes: 1_000_000_000 };
    const key = randomUUID(); const first = await f.post('/api/v1/submissions', input, key);
    expect(first.status).toBe(201);
    const { submission } = await first.json() as { submission: Submission };
    expect(submission).toMatchObject({ name: 'Photos', declaredBytes: 1_000_000_000, state: 'awaiting_upload' });
    const replay = await f.post('/api/v1/submissions', input, key);
    expect(await replay.json()).toEqual({ submission, replayed: true });
    expect((await f.post('/api/v1/submissions', { ...input, name: 'Changed' }, key)).status).toBe(409);
    expect(await (await f.call(`/api/v1/submissions/${submission.id}`)).json()).toEqual({ submission });
    expect(await (await f.call('/api/v1/submissions')).json()).toMatchObject({ items: [submission], nextAfter: null });
  });
  it('lists photographers and projects in creation order with a cursor', async () => {
    const f = await httpFixture();
    for (const kind of ['photographers', 'projects'] as const) {
      for (const name of ['Second', 'Third']) expect((await f.post(`/api/v1/${kind}`, { name })).status).toBe(201);
      const first = await (await f.call(`/api/v1/${kind}?limit=2`)).json() as NamedRecordPage;
      expect(first.items.map(item => item.name)).toEqual([kind === 'photographers' ? 'Photographer' : 'Project', 'Second']);
      expect(typeof first.nextAfter).toBe('number');
      const second = await (await f.call(`/api/v1/${kind}?limit=2&after=${first.nextAfter}`)).json() as NamedRecordPage;
      expect(second).toEqual({ items: [expect.objectContaining({ name: 'Third', id: expect.any(String), createdAt: expect.any(Number) })], nextAfter: null });
    }
  });
  it('requires the operator for lists', async () => {
    const f = await httpFixture();
    for (const kind of ['photographers', 'projects']) {
      expect((await f.call(`/api/v1/${kind}`, {}, false)).status).toBe(401);
      for (const limit of ['0', '101']) {
        const response = await f.call(`/api/v1/${kind}?limit=${limit}`);
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ error: 'invalid_page' });
      }
    }
  });
  it('requires the header credential and never accepts cookies or query credentials', async () => {
    const f = await httpFixture();
    for (const [path, headers] of [
      ['/api/v1/submissions', {}],
      ['/api/v1/submissions', { Authorization: 'Bearer wrong' }],
      ['/api/v1/submissions', { Cookie: `token=${testSecret}` }],
      [`/api/v1/submissions?token=${testSecret}`, {}],
    ] as Array<[string, Record<string, string>]>) {
      expect((await f.call(path, { headers }, false)).status).toBe(401);
    }
    expect((await f.call('/api/v1/submissions', { method: 'POST', body: '{' }, false)).status).toBe(401);
    expect(f.registry.listSubmissions(0, 100).items).toEqual([]);
    const duplicate = await new Promise<number>((resolve,reject) => { const request=httpRequest(new URL('/api/v1/submissions',f.address),{headers:{Authorization:[`Bearer ${testSecret}`,'Bearer wrong']}},response=>{response.resume();response.once('end',()=>resolve(response.statusCode!));});request.once('error',reject);request.end(); });
    expect(duplicate).toBe(401);
  });
  it('exposes only minimal public health responses', async () => {
    const f = await httpFixture();
    for (const path of ['/healthz', '/readyz']) {
      const response = await f.call(path, {}, false);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: 'ok' });
      expect(response.headers.get('access-control-allow-origin')).toBeNull();
    }
  });
  it('rejects unknown hosts and cross-origin mutations before dispatch', async () => {
    const f = await httpFixture();
    const before = Number(f.db.connection.prepare('SELECT COUNT(*) AS count FROM photographers').get()?.count);
    const unknownStatus = await new Promise<number>((resolve, reject) => {
      const request = httpRequest(new URL('/healthz', f.address), { headers: { Host: `attacker.invalid:${f.address.port}` } }, response => { response.resume(); response.once('end', () => resolve(response.statusCode!)); });
      request.once('error', reject); request.end();
    });
    expect(unknownStatus).toBe(403);
    const crossOrigin = await f.call('/api/v1/photographers', { method: 'POST', headers: { Origin: `http://attacker.invalid:${f.address.port}`, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() }, body: JSON.stringify({ name: 'No write' }) });
    expect(crossOrigin.status).toBe(403);
    expect(f.db.connection.prepare('SELECT COUNT(*) AS count FROM photographers').get()?.count).toBe(before);
  });
  it('requires bearer authentication before analysis route lookups', async () => {
    const f = await httpFixture(); let lookups = 0;
    const intake = await openStudioIntake({ config: f.config, db: f.db, now: Date.now, uploadGuard: createUploadGuard() }); registerCleanup(() => intake.close());
    const app = createStudioApplication({ config: f.config, registry: f.registry, intake, publicRoutes: [], operatorRoutes: [{ handle() { lookups++; return Promise.resolve(false); } }] });
    applications.push(app); const address = await app.listen();
    for (const path of ['/api/v1/analysis/capacity', `/api/v1/analysis/entries/${randomUUID()}?purpose=crop_review`, `/api/v1/analysis/entries/${randomUUID()}/media/${randomUUID()}?purpose=crop_review`]) expect((await fetch(new URL(path, address))).status).toBe(401);
    expect(lookups).toBe(0);
  });
  it('rejects malformed bodies, unknown fields, invalid keys, and missing references without writes', async () => {
    const f = await httpFixture();
    for (const [path, body, status] of [
      ['/api/v1/submissions', { ...f.input, studioId: otherStudioId }, 400],
      ['/api/v1/submissions', { ...f.input, declaredBytes: 1_000_000_001 }, 400],
      ['/api/v1/submissions', { ...f.input, photographerId: otherStudioId }, 404],
      ['/api/v1/photographers', { name: 'Valid', id: otherStudioId }, 400],
      ['/api/v1/projects', { name: 'Valid', studioId: otherStudioId }, 400],
    ] as Array<[string, unknown, number]>) expect((await f.post(path, body)).status).toBe(status);
    const invalidJson = await f.call('/api/v1/submissions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{' });
    expect(invalidJson.status).toBe(400);
    expect(await invalidJson.json()).toEqual({ error: 'invalid_json' });
    expect((await f.call('/api/v1/submissions', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' })).status).toBe(415);
    expect((await f.post('/api/v1/submissions', f.input, 'not-a-uuid')).status).toBe(400);
    for (const query of ['after=-1', 'after=bad', 'after=1.5', 'limit=0', 'limit=101', 'limit=bad']) {
      expect((await f.call(`/api/v1/submissions?${query}`)).status).toBe(400);
    }
    expect((await f.call(`/api/v1/submissions/${otherStudioId}`)).status).toBe(404);
    expect(f.registry.listSubmissions(0, 100).items).toEqual([]);
  });
  it('enforces body limits on declared lengths and chunked streams', async () => {
    const f = await httpFixture();
    const response = await f.call('/api/v1/submissions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: 'x'.repeat(16_385) });
    expect(response.status).toBe(413);
    const status = await new Promise<number>((resolve, reject) => {
      const request = httpRequest(new URL('/api/v1/submissions', f.address), {
        method: 'POST', headers: { Authorization: `Bearer ${testSecret}`, 'Content-Type': 'application/json' },
      }, incoming => { incoming.resume(); incoming.once('end', () => resolve(incoming.statusCode!)); });
      request.once('error', reject);
      request.write('x'.repeat(8192)); request.end('x'.repeat(8193));
    });
    expect(status).toBe(413);
    expect(f.registry.listSubmissions(0, 100).items).toEqual([]);
  });
  it('requires registered upload allocation, omits catalog ingestion, and keeps labels as metadata', async () => {
    const f = await httpFixture();
    expect((await f.post('/api/v1/uploads', {})).status).toBe(405);
    expect((await f.post('/api/v1/ingest/observations', {})).status).toBe(404);
    expect((await f.post('/api/v1/submissions', { ...f.input, name: '../../escape.zip' })).status).toBe(201);
    expect((await readdir(f.directory)).sort()).toEqual(['db', 'derived', 'intake', 'media']);
  });
  it('expires an incomplete body without creating a submission', async () => {
    const f = await httpFixture();
    const status = await new Promise<number>((resolve, reject) => {
      const request = httpRequest(new URL('/api/v1/submissions', f.address), {
        method: 'POST', headers: {
          Authorization: `Bearer ${testSecret}`, 'Content-Type': 'application/json',
          'Content-Length': '1000', 'Idempotency-Key': randomUUID(),
        },
      }, response => { response.resume(); response.once('end', () => resolve(response.statusCode!)); });
      request.once('error', reject); request.write('{');
    });
    expect(status).toBe(408);
    expect(f.registry.listSubmissions(0, 100).items).toEqual([]);
  });
  it('aborts partial requests during bounded shutdown without a late write', async () => {
    const f = await httpFixture();
    const request = httpRequest(new URL('/api/v1/submissions', f.address), {
      method: 'POST', headers: {
        Authorization: `Bearer ${testSecret}`, 'Content-Type': 'application/json',
        'Content-Length': '1000', Expect: '100-continue', 'Idempotency-Key': randomUUID(),
      },
    });
    const completed = new Promise<number | null>(resolve => {
      request.once('response', response => { response.resume(); response.once('end', () => resolve(response.statusCode ?? null)); });
      request.once('error', () => resolve(null));
    });
    request.flushHeaders(); await once(request, 'continue');
    request.write('{"name":');
    const started = performance.now();
    await f.app.close();
    expect(performance.now() - started).toBeLessThan(5500);
    expect(await completed).not.toBe(201);
    expect(f.registry.listSubmissions(0, 100).items).toEqual([]);
    await f.app.close(); request.destroy();
  });
});
