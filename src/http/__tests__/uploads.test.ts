import { describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import type { ClientRequest, IncomingHttpHeaders } from 'node:http';
import { once } from 'node:events';
import { startStudioService } from '../../service';
import { registerCleanup, testSecret, workspaceFixture } from '../../__tests__/fixtures';
import type { UploadStatus } from '../../intake/intakeTypes';

const auth = { Authorization: 'Bearer ' + testSecret };
const tus = { 'Tus-Resumable': '1.0.0' };

async function fixture(size = 3) {
  const f = await workspaceFixture(); await f.db.close();
  const service = await startStudioService(f.config); registerCleanup(() => service.close());
  const call = (path: string, init: RequestInit = {}, authorized = true): Promise<Response> => fetch(new URL(path, service.address), { ...init, headers: { ...(authorized ? auth : {}), ...init.headers } });
  const json = (path: string, body: unknown, method = 'POST'): Promise<Response> => call(path, { method, headers: { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() }, body: JSON.stringify(body) });
  const photographer = await (await json('/api/v1/photographers', { name: 'Credit' })).json() as { photographer: { id: string } };
  const project = await (await json('/api/v1/projects', { name: 'Set' })).json() as { project: { id: string } };
  const input = { photographerId: photographer.photographer.id, projectId: project.project.id, name: 'Batch', declaredBytes: size };
  const created = await json('/api/v1/submissions', input);
  const { submission } = await created.json() as { submission: { id: string } };
  const path = `/api/v1/submissions/${submission.id}/upload`;
  const allocated = await json(path, {}, 'PUT');
  expect(allocated.status).toBe(201);
  const { upload } = await allocated.json() as { upload: UploadStatus };
  const status = async (): Promise<UploadStatus> => (await (await call(path)).json() as { upload: UploadStatus }).upload;
  const patch = (body: string | Uint8Array, offset = 0, headers = {}): Promise<Response> => call(upload.uploadPath, { method: 'PATCH', headers: { ...tus, 'Content-Type': 'application/offset+octet-stream', 'Upload-Offset': String(offset), ...headers }, body: body as BodyInit });
  const raw = (headers: Record<string, string | string[]> = {}, length?: string): { request: ClientRequest; result: Promise<{ status: number | null; headers: IncomingHttpHeaders }> } => {
    const request = httpRequest(new URL(upload.uploadPath, service.address), { method: 'PATCH', headers: { ...auth, ...tus, 'Content-Type': 'application/offset+octet-stream', 'Upload-Offset': '0', ...(length ? { 'Content-Length': length } : {}), ...headers } });
    const result = new Promise<{ status: number | null; headers: IncomingHttpHeaders }>(resolve => {
      request.once('response', response => { response.resume(); response.once('end', () => resolve({ status: response.statusCode ?? null, headers: response.headers })); });
      request.once('error', () => resolve({ status: null, headers: {} }));
    });
    return { request, result };
  };
  return { ...f, service, call, json, path, upload, status, patch, raw, input };
}

describe('authenticated resumable intake HTTP', () => {
  it('allocates idempotently, resumes chunks, verifies bytes, and releases retained capacity on cancellation', async () => {
    const f = await fixture();
    expect(await (await f.json(f.path, {}, 'PUT')).json()).toEqual({ upload: f.upload, replayed: true });
    const first = await f.patch('a'); expect(first.status).toBe(204); expect(first.headers.get('upload-offset')).toBe('1');
    const head = await f.call(f.upload.uploadPath, { method: 'HEAD', headers: tus });
    expect(head.status).toBe(200); expect(head.headers.get('upload-offset')).toBe('1'); expect(head.headers.get('upload-length')).toBe('3');
    expect((await f.patch('a')).status).toBe(409);
    const final = await f.patch('bc', 1); expect(final.status).toBe(204); expect(final.headers.get('upload-offset')).toBe('3');
    await vi.waitFor(async () => expect((await f.status()).state).toBe('bytes_verified'));
    expect((await f.status()).actualSha256).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(await (await f.call('/api/v1/intake/capacity')).json()).toMatchObject({ reservedBytes: 3 });
    expect((await f.patch('', 3)).status).toBe(204);
    expect((await f.call(f.upload.uploadPath)).status).toBe(404);
    expect((await f.call(f.path, { method: 'DELETE' })).status).toBe(204);
    expect((await f.call(f.path, { method: 'DELETE' })).status).toBe(204);
    expect((await f.call(f.upload.uploadPath, { method: 'HEAD', headers: tus })).status).toBe(410);
    expect(await (await f.call('/api/v1/intake/capacity')).json()).toMatchObject({ reservedBytes: 0 });
  });
  it('enforces the total declaration and one-active-upload boundary', async () => {
    const f = await fixture(1_000_000_000);
    expect(f.upload.declaredBytes).toBe(1_000_000_000);
    expect((await f.json('/api/v1/submissions', { ...f.input, declaredBytes: 1_000_000_001 })).status).toBe(400);
    const second = await (await f.json('/api/v1/submissions', f.input)).json() as { submission: { id: string } };
    const rejected = await f.json(`/api/v1/submissions/${second.submission.id}/upload`, {}, 'PUT');
    expect(rejected.status).toBe(409); expect(await rejected.json()).toEqual({ error: 'studio_upload_active' });
    const caps = await f.call('/api/v1/uploads', { method: 'OPTIONS' });
    expect(caps.status).toBe(204); expect(caps.headers.get('tus-max-size')).toBe('1000000000');
    expect(caps.headers.get('tus-extension') ?? '').toBe(''); expect(caps.headers.get('access-control-allow-origin')).toBeNull();
  });
  it('requires header authentication on every intake method before lookup or body parsing', async () => {
    const f = await fixture();
    for (const [path, method] of [[f.path, 'GET'], [f.path, 'PUT'], [f.path, 'DELETE'], [f.upload.uploadPath, 'HEAD'], [f.upload.uploadPath, 'PATCH'], ['/api/v1/uploads', 'OPTIONS'], ['/api/v1/intake/capacity', 'GET']]) {
      expect((await f.call(path, { method, headers: tus }, false)).status).toBe(401);
    }
    expect((await f.call(f.path + '?token=' + testSecret, { headers: { Cookie: 'token=' + testSecret } }, false)).status).toBe(401);
    expect((await f.status()).committedBytes).toBe(0);
  });
  it('rejects unknown metadata, foreign resource paths, and unadvertised upload methods', async () => {
    const f = await fixture();
    expect((await f.json(f.path, { filename: '../../escape.zip' }, 'PUT')).status).toBe(400);
    expect((await f.call(`/api/v1/submissions/${randomUUID()}/upload`)).status).toBe(404);
    expect((await f.call(`/api/v1/uploads/${randomUUID()}`, { method: 'HEAD', headers: tus })).status).toBe(404);
    for (const path of ['/api/v1/uploads/%2fetc', '/api/v1/uploads/%2e%2e%2fother', '/api/v1/uploads/not-a-uuid']) expect((await f.call(path, { method: 'HEAD', headers: tus })).status).toBeGreaterThanOrEqual(400);
    expect((await f.json('/api/v1/uploads', {})).status).toBe(405);
    expect((await f.call(f.upload.uploadPath, { method: 'DELETE', headers: tus })).status).toBe(405);
    expect((await f.status()).committedBytes).toBe(0);
  });
  it.each(['1abc', '-1', '1.5', '00', '9007199254740992'])('rejects noncanonical offset %s without bytes', async offset => {
    const f = await fixture(); expect((await f.patch('a', 0, { 'Upload-Offset': offset })).status).toBe(400);
    expect((await f.status()).committedBytes).toBe(0);
  });
  it('rejects ambiguous headers, unsupported encoding, and declared chunk overflow', async () => {
    const f = await fixture(5_000_000);
    const duplicate = f.raw({ 'Upload-Offset': ['0', '0'] }); duplicate.request.end('a'); expect((await duplicate.result).status).toBe(400);
    expect((await f.patch('a', 0, { 'Content-Encoding': 'gzip' })).status).toBe(415);
    expect((await f.patch('a', 0, { 'Tus-Resumable': '0.2' })).status).toBe(412);
    expect((await f.patch('a', 0, { 'Content-Type': 'text/plain' })).status).toBe(415);
    expect((await f.patch(new Uint8Array(4_194_305))).status).toBe(413);
    expect((await f.status()).committedBytes).toBe(0);
  });
  it('rolls back a chunked overflow and rejects concurrent cancellation/PATCH', async () => {
    const f = await fixture(5_000_000);
    const pending = f.raw({ Expect: '100-continue' }); pending.request.flushHeaders(); await once(pending.request, 'continue');
    pending.request.write(Buffer.alloc(4_194_304));
    await vi.waitFor(async () => expect((await f.call(f.path, { method: 'DELETE' })).status).toBe(409));
    expect((await f.patch('a')).status).toBe(409);
    pending.request.end('x'); expect((await pending.result).status).toBe(413);
    expect((await f.status()).committedBytes).toBe(0);
  });
  it('does not commit a disconnected body with a mismatched content length', async () => {
    const f = await fixture(); const pending = f.raw({ Expect: '100-continue' }, '3');
    pending.request.flushHeaders(); await once(pending.request, 'continue'); pending.request.write('a'); pending.request.destroy(); await pending.result;
    await vi.waitFor(async () => expect((await f.call(f.path, { method: 'DELETE' })).status).toBe(204));
    expect((await f.status()).committedBytes).toBe(0);
  });
  it('rejects a chunked body beyond the registered total without committing a prefix', async () => {
    const f = await fixture(); const pending = f.raw(); pending.request.write('ab'); pending.request.end('cd');
    expect((await pending.result).status).toBe(413);
    expect((await f.status()).committedBytes).toBe(0);
  });
  it('aborts an idle PATCH at its deadline without committing a partial chunk', async () => {
    const f = await fixture(); vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const pending = f.raw({ Expect: '100-continue' }, '3');
      pending.request.flushHeaders(); await once(pending.request, 'continue'); pending.request.write('a');
      await new Promise<void>(resolve => setImmediate(resolve)); await vi.advanceTimersByTimeAsync(30_001);
      const result = await pending.result; expect(result.status === null || result.status >= 400).toBe(true);
    } finally { vi.useRealTimers(); }
    expect((await f.status()).committedBytes).toBe(0);
  });
});
