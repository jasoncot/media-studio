import { describe, expect, it, vi } from 'vitest';
import { PIECE_BYTES, startUpload } from '../upload/tusUpload';
import type { UploadProgress } from '../upload/tusUpload';

interface Call { method: string; headers: Record<string, string>; start: number; size: number }
type Step = (call: Call, server: { offset: number }) => Response | Error | undefined;
// A fake tus server keeping its own committed offset. `step` can override any call by index.
function fakeServer(totalBytes: number, options: { start?: number; length?: number; step?: (index: number) => Step | undefined } = {}) {
  const server = { offset: options.start ?? 0 }; const calls: Call[] = [];
  const fetchImpl = vi.fn((_path: string, init: RequestInit) => {
    const headers = init.headers as Record<string, string>, body = init.body as Blob | undefined;
    const call: Call = { method: String(init.method), headers, start: Number(headers['Upload-Offset'] ?? -1), size: body?.size ?? 0 };
    calls.push(call);
    const override = options.step?.(calls.length - 1)?.(call, server);
    if (override instanceof Error) return Promise.reject(override);
    if (override) return Promise.resolve(override);
    if (call.method === 'HEAD') return Promise.resolve(new Response(null, { status: 200, headers: { 'Upload-Offset': String(server.offset), 'Upload-Length': String(options.length ?? totalBytes), 'Tus-Resumable': '1.0.0' } }));
    server.offset += call.size;
    return Promise.resolve(new Response(null, { status: 204, headers: { 'Upload-Offset': String(server.offset), 'Tus-Resumable': '1.0.0' } }));
  });
  return { server, calls, fetchImpl: fetchImpl as unknown as typeof fetch };
}
const blob = (size: number): Blob => new Blob([new Uint8Array(size)]);
const instant: (ms: number) => Promise<void> = () => Promise.resolve();
const patches = (calls: Call[]): Call[] => calls.filter(call => call.method === 'PATCH');

describe('resumable upload', () => {
  it('sends 4 MiB pieces with tus headers', async () => {
    const f = fakeServer(9_000_000), progress: UploadProgress[] = [];
    const end = await startUpload({ file: blob(9_000_000), uploadPath: '/api/v1/uploads/u', credential: 'secret', onProgress: value => progress.push(value), fetchImpl: f.fetchImpl, sleep: instant }).done;
    expect(end).toEqual({ kind: 'complete' });
    expect(patches(f.calls).map(call => call.size)).toEqual([PIECE_BYTES, PIECE_BYTES, 611_392]);
    expect(patches(f.calls).map(call => call.start)).toEqual([0, PIECE_BYTES, 2 * PIECE_BYTES]);
    for (const call of f.calls) expect(call.headers).toMatchObject({ 'Tus-Resumable': '1.0.0', Authorization: 'Bearer secret' });
    for (const call of patches(f.calls)) expect(call.headers['Content-Type']).toBe('application/offset+octet-stream');
    expect(progress.at(-1)).toEqual({ committedBytes: 9_000_000, totalBytes: 9_000_000 });
  });
  it('resumes from the server offset', async () => {
    const f = fakeServer(9_000_000, { start: PIECE_BYTES });
    await startUpload({ file: blob(9_000_000), uploadPath: '/u', credential: 's', onProgress: () => undefined, fetchImpl: f.fetchImpl, sleep: instant }).done;
    expect(patches(f.calls)[0].start).toBe(PIECE_BYTES);
  });
  it('re-reads the offset after a lost response', async () => {
    const f = fakeServer(9_000_000, { step: index => index === 2 ? (call, server) => { server.offset += call.size; return new TypeError('Failed to fetch'); } : undefined });
    const sleep = vi.fn(instant);
    expect(await startUpload({ file: blob(9_000_000), uploadPath: '/u', credential: 's', onProgress: () => undefined, fetchImpl: f.fetchImpl, sleep }).done).toEqual({ kind: 'complete' });
    expect(f.calls.map(call => call.method)).toEqual(['HEAD', 'PATCH', 'PATCH', 'HEAD', 'PATCH']);
    expect(f.calls[4].start).toBe(2 * PIECE_BYTES);
    expect(sleep).toHaveBeenCalledWith(1000);
  });
  it('stops on 401 without retrying', async () => {
    const f = fakeServer(9_000_000, { step: index => index === 1 ? () => new Response(JSON.stringify({ error: 'authentication_required' }), { status: 401 }) : undefined });
    expect(await startUpload({ file: blob(9_000_000), uploadPath: '/u', credential: 's', onProgress: () => undefined, fetchImpl: f.fetchImpl, sleep: instant }).done).toEqual({ kind: 'unauthorized' });
    expect(f.calls.map(call => call.method)).toEqual(['HEAD', 'PATCH']);
  });
  it('stops on 403 without retrying', async () => {
    const f = fakeServer(9_000_000, { step: index => index === 1 ? () => new Response(JSON.stringify({ error: 'invalid_origin' }), { status: 403 }) : undefined });
    expect(await startUpload({ file: blob(9_000_000), uploadPath: '/u', credential: 's', onProgress: () => undefined, fetchImpl: f.fetchImpl, sleep: instant }).done).toEqual({ kind: 'unauthorized' });
    expect(f.calls.map(call => call.method)).toEqual(['HEAD', 'PATCH']);
  });
  it('ends on 410', async () => {
    const f = fakeServer(9_000_000, { step: () => () => new Response(null, { status: 410 }) });
    expect(await startUpload({ file: blob(9_000_000), uploadPath: '/u', credential: 's', onProgress: () => undefined, fetchImpl: f.fetchImpl, sleep: instant }).done).toEqual({ kind: 'gone' });
  });
  it('pauses after the current piece', async () => {
    const holder: { handle?: ReturnType<typeof startUpload> } = {};
    const f = fakeServer(9_000_000, { step: index => index === 1 ? () => { holder.handle!.pause(); return undefined; } : undefined });
    const handle = holder.handle = startUpload({ file: blob(9_000_000), uploadPath: '/u', credential: 's', onProgress: () => undefined, fetchImpl: f.fetchImpl, sleep: instant });
    expect(await handle.done).toEqual({ kind: 'paused' });
    expect(patches(f.calls)).toHaveLength(1);
    expect(f.server.offset).toBe(PIECE_BYTES);
  });
  it('gives up after 8 consecutive failures', async () => {
    const f = fakeServer(9_000_000, { step: () => () => new Response('', { status: 500 }) });
    const sleep = vi.fn(instant);
    expect(await startUpload({ file: blob(9_000_000), uploadPath: '/u', credential: 's', onProgress: () => undefined, fetchImpl: f.fetchImpl, sleep }).done).toEqual({ kind: 'failed', code: 'request_failed' });
    expect(f.calls).toHaveLength(8);
    expect(sleep.mock.calls.map(call => call[0])).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  });
  it('refuses a file whose size differs from the upload', async () => {
    const f = fakeServer(9_000_000, { length: 8_000_000 });
    expect(await startUpload({ file: blob(9_000_000), uploadPath: '/u', credential: 's', onProgress: () => undefined, fetchImpl: f.fetchImpl, sleep: instant }).done).toEqual({ kind: 'failed', code: 'upload_length_mismatch' });
    expect(patches(f.calls)).toHaveLength(0);
  });
  it('fails without retrying on other client errors', async () => {
    const f = fakeServer(9_000_000, { step: index => index === 1 ? () => new Response(JSON.stringify({ error: 'upload_not_writable' }), { status: 422 }) : undefined });
    expect(await startUpload({ file: blob(9_000_000), uploadPath: '/u', credential: 's', onProgress: () => undefined, fetchImpl: f.fetchImpl, sleep: instant }).done).toEqual({ kind: 'failed', code: 'upload_not_writable' });
    expect(f.calls).toHaveLength(2);
  });
});
