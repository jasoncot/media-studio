import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { readFile, symlink } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { once } from 'node:events';
import { startStudioService } from '../service';
import type { StudioService } from '../service';
import { openStudioDatabase } from '../storage/database';
import type { Photographer, StudioProject, Submission } from '../submissions/submissionTypes';
import type { UploadStatus } from '../intake/intakeTypes';
import { otherStudioId, studioId, temporaryDirectory, testSecret, workspaceFixture } from './fixtures';

const services: StudioService[] = [];
const processes: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const stop of processes.splice(0).reverse()) await stop();
  for (const service of services.splice(0).reverse()) await service.close();
});

type FaultPoint = 'tail' | 'flushed' | 'committed' | 'verifying';

async function launch(directory: string, overrides: NodeJS.ProcessEnv = {}, fault?: FaultPoint) {
  const outputDirectory = await temporaryDirectory();
  const entry = join(outputDirectory, 'main.mjs');
  await symlink(resolve('node_modules'), join(outputDirectory, 'node_modules'), 'dir');
  await build({ entryPoints: [resolve('src/main.ts')], outfile: entry, bundle: true, platform: 'node', format: 'esm', target: 'node24', packages: 'external', loader: { '.txt': 'text' }, plugins: fault ? [{
    name: 'test-crash-barrier',
    setup(builder) {
      const filter = fault === 'tail' ? /intakeFiles\.ts$/ : fault === 'verifying' ? /uploadVerification\.ts$/ : /uploadTransfer\.ts$/;
      builder.onLoad({ filter }, async args => {
        const source = await readFile(args.path, 'utf8');
        const marker = fault === 'tail' ? 'cursor += result.bytesWritten;' : fault === 'flushed' ? 'journal.transition(id, [\'uploading\'], { committedBytes: next,' : fault === 'committed' ? 'return next;' : 'const actualSha256 = await files.sha256';
        if (!source.includes(marker)) throw new Error('test_barrier_marker_missing');
        const checkpoint = 'uploadTestBarrier(' + (fault === 'verifying' ? '3' : 'offset') + '); ';
        const helper = `import {writeSync as testBarrierWrite} from 'node:fs';
          function uploadTestBarrier(offset: number): void { if (offset !== 3) return; testBarrierWrite(1, JSON.stringify({event:'studio_test_barrier'})+'\\n'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0); }\n`;
        return { contents: helper + source.replace(marker, checkpoint + marker), loader: 'ts' };
      });
    },
  }] : [] });
  const child = spawn(process.execPath, [entry], {
    env: {
      ...process.env, STUDIO_MEDIA_STUDIO_ID: studioId, STUDIO_MEDIA_DATA_DIRECTORY: directory,
      STUDIO_MEDIA_ADMIN_SECRET: testSecret, STUDIO_MEDIA_BIND_HOST: '127.0.0.1', STUDIO_MEDIA_PORT: '0', ...overrides,
    }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = ''; let errors = ''; let ready = false;
  let reached = false; let reach!: () => void; let failBarrier!: (error: Error) => void;
  const barrier = new Promise<void>((accept, reject) => { reach = accept; failBarrier = reject; });
  void barrier.catch(() => {});
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  const address = new Promise<URL>((resolve, reject) => {
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString();
      for (const line of output.split('\n').filter(Boolean)) {
        if (!line.startsWith('{')) continue;
        const value: unknown = JSON.parse(line);
        if (value && typeof value === 'object' && 'event' in value && value.event === 'studio_media_ready' && 'address' in value && typeof value.address === 'string') {
          ready = true; resolve(new URL(value.address));
        }
      }
    });
    child.stderr.on('data', (chunk: Buffer) => { errors += chunk.toString(); });
    child.once('error', reject);
    child.once('exit', () => { if (!ready) reject(new Error('child_exited_before_ready')); if (!reached) failBarrier(new Error('child_exited_before_barrier')); });
    child.stdout.on('data', (chunk: Buffer) => { if (chunk.toString().includes('studio_test_barrier')) { reached = true; reach(); } });
  });
  // Rejection may arrive before the caller starts awaiting a deliberately failed startup.
  void address.catch(() => {});
  const stop = async (signal: NodeJS.Signals = 'SIGTERM'): Promise<void> => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill(signal); await exited;
  };
  processes.push(() => stop('SIGKILL'));
  return { address, exited, stop, barrier, output: (): string => output + errors };
}

async function register(address: URL) {
  const post = async (path: string, value: unknown, key: string = randomUUID()): Promise<Response> => fetch(new URL(path, address), {
    method: 'POST', headers: { Authorization: `Bearer ${testSecret}`, 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify(value),
  });
  const { photographer } = await (await post('/api/v1/photographers', { name: 'private-photographer-name' })).json() as { photographer: Photographer };
  const { project } = await (await post('/api/v1/projects', { name: 'private-project-name' })).json() as { project: StudioProject };
  const input = { projectId: project.id, photographerId: photographer.id, name: 'private-submission-name', declaredBytes: 100 };
  const key = randomUUID();
  const { submission } = await (await post('/api/v1/submissions', input, key)).json() as { submission: Submission };
  return { submission, input, key, post };
}

describe('studio service lifecycle', () => {
  it('preserves the configured image pool through service startup validation',async()=>{
    const directory=await temporaryDirectory(),service=await launch(directory,{STUDIO_MEDIA_ANALYSIS_CONCURRENCY:'4'}),address=await service.address;
    const response=await fetch(new URL('/api/v1/analysis/capacity',address),{headers:{Authorization:`Bearer ${testSecret}`}});
    expect(response.status).toBe(200);expect(await response.json()).toMatchObject({concurrency:4,activeImages:0});
    await service.stop();
  });
  it.each(['tail', 'flushed', 'committed', 'verifying'] as const)('recovers acknowledged offsets after a process is killed at %s', async fault => {
    const directory = await temporaryDirectory(); const first = await launch(directory, {}, fault); const address = await first.address;
    const record = await register(address);
    const uploadPath = `/api/v1/submissions/${record.submission.id}/upload`;
    const response = await fetch(new URL(uploadPath, address), { method: 'PUT', headers: { Authorization: `Bearer ${testSecret}`, 'Content-Type': 'application/json' }, body: '{}' });
    const { upload } = await response.json() as { upload: UploadStatus };
    const payload = Buffer.concat([Buffer.from('abc'), Buffer.alloc(97, 'z')]);
    const patch = (base: URL, offset: number, body: Uint8Array): Promise<Response> => fetch(new URL(upload.uploadPath, base), { method: 'PATCH', headers: { Authorization: `Bearer ${testSecret}`, 'Tus-Resumable': '1.0.0', 'Content-Type': 'application/offset+octet-stream', 'Upload-Offset': String(offset) }, body: body as BodyInit });
    expect((await patch(address, 0, payload.subarray(0, 3))).status).toBe(204);
    const interrupted = patch(address, 3, payload.subarray(3, fault === 'verifying' ? 100 : 6)).catch(() => null);
    await first.barrier; await first.stop('SIGKILL'); await interrupted;
    const second = await launch(directory); const recovered = await second.address;
    const head = await fetch(new URL(upload.uploadPath, recovered), { method: 'HEAD', headers: { Authorization: `Bearer ${testSecret}`, 'Tus-Resumable': '1.0.0' } });
    const committedBytes = fault === 'committed' ? 6 : fault === 'verifying' ? 100 : 3;
    expect(head.headers.get('upload-offset')).toBe(String(committedBytes));
    if (committedBytes < 100) expect((await patch(recovered, committedBytes, payload.subarray(committedBytes))).status).toBe(204);
    const status = async (): Promise<UploadStatus> => (await (await fetch(new URL(uploadPath, recovered), { headers: { Authorization: `Bearer ${testSecret}` } })).json() as { upload: UploadStatus }).upload;
    await vi.waitFor(async () => expect((await status()).state).toBe('bytes_verified'));
    expect(await status()).toMatchObject({ id: upload.id, committedBytes: 100, actualSha256: createHash('sha256').update(payload).digest('hex') });
    await second.stop(); expect((await second.exited).code).toBe(0);
  });
  it('aborts an idle upload during graceful process shutdown and resumes at its durable offset', async () => {
    const directory = await temporaryDirectory(); const first = await launch(directory); const address = await first.address;
    const record = await register(address);
    const allocated = await fetch(new URL(`/api/v1/submissions/${record.submission.id}/upload`, address), { method: 'PUT', headers: { Authorization: `Bearer ${testSecret}`, 'Content-Type': 'application/json' }, body: '{}' });
    const { upload } = await allocated.json() as { upload: UploadStatus };
    const request = httpRequest(new URL(upload.uploadPath, address), { method: 'PATCH', headers: { Authorization: `Bearer ${testSecret}`, 'Tus-Resumable': '1.0.0', 'Upload-Offset': '0', 'Content-Type': 'application/offset+octet-stream', 'Content-Length': '100', Expect: '100-continue' } });
    request.on('error', () => {}); request.flushHeaders(); await once(request, 'continue'); request.write('abc');
    const started = performance.now(); await first.stop(); expect(performance.now() - started).toBeLessThan(5500);
    expect((await first.exited).code).toBe(0); request.destroy();
    const second = await launch(directory); const recovered = await second.address;
    const head = await fetch(new URL(upload.uploadPath, recovered), { method: 'HEAD', headers: { Authorization: `Bearer ${testSecret}`, 'Tus-Resumable': '1.0.0' } });
    expect(head.headers.get('upload-offset')).toBe('0'); await second.stop();
  });
  it('validates direct configuration and releases storage after a failed bind', async () => {
    const f = await workspaceFixture(); await f.db.close();
    await expect(startStudioService({ ...f.config, host: '0.0.0.0' })).rejects.toThrow('loopback_bind_required');
    const first = await startStudioService(f.config); services.push(first);
    const secondDirectory = await temporaryDirectory();
    const secondConfig = { ...f.config, dataDirectory: secondDirectory, port: Number(first.address.port) };
    await expect(startStudioService(secondConfig)).rejects.toMatchObject({ code: 'EADDRINUSE' });
    const db = await openStudioDatabase(secondConfig); await db.close();
    await first.close(); await first.close();
    const reopened = await f.reopen(); expect(reopened.studioId).toBe(studioId);
  });
  it('advertises a loopback URL for an explicitly container-bound listener', async () => {
    const directory = await temporaryDirectory();
    const launched = await launch(directory, { STUDIO_MEDIA_BIND_HOST: '0.0.0.0', STUDIO_MEDIA_CONTAINER_MODE: '1' });
    const address = await launched.address;
    expect(address.hostname).toBe('127.0.0.1');
    const health = await fetch(new URL('/healthz', address));
    expect(health.ok).toBe(true);
    await launched.stop(); expect((await launched.exited).code).toBe(0);
  });
  it('preserves registration and retry identity through graceful process restart', async () => {
    const directory = await temporaryDirectory();
    const first = await launch(directory);
    const record = await register(await first.address);
    await first.stop(); expect((await first.exited).code).toBe(0);
    const second = await launch(directory); const address = await second.address;
    const response = await fetch(new URL(`/api/v1/submissions/${record.submission.id}`, address), { headers: { Authorization: `Bearer ${testSecret}` } });
    expect(await response.json()).toEqual({ submission: record.submission });
    const replay = await fetch(new URL('/api/v1/submissions', address), {
      method: 'POST', headers: { Authorization: `Bearer ${testSecret}`, 'Content-Type': 'application/json', 'Idempotency-Key': record.key }, body: JSON.stringify(record.input),
    });
    expect(await replay.json()).toEqual({ submission: record.submission, replayed: true });
    expect(record.submission.state).toBe('awaiting_upload');
    await second.stop(); expect((await second.exited).code).toBe(0);
    for (const text of [first.output(), second.output()]) {
      expect(text).not.toContain(testSecret); expect(text).not.toContain('private-submission-name');
    }
  });
  it('recovers after a killed owner and rejects another studio without rebinding the workspace', async () => {
    const directory = await temporaryDirectory();
    const first = await launch(directory); const record = await register(await first.address);
    const competing = await launch(directory);
    await expect(competing.address).rejects.toThrow('child_exited_before_ready');
    expect((await competing.exited).code).toBe(1);
    await first.stop('SIGKILL');
    const wrongStudio = await launch(directory, { STUDIO_MEDIA_STUDIO_ID: otherStudioId });
    await expect(wrongStudio.address).rejects.toThrow('child_exited_before_ready');
    expect((await wrongStudio.exited).code).toBe(1);
    expect(wrongStudio.output()).not.toContain(testSecret);
    const recovered = await launch(directory); const address = await recovered.address;
    const response = await fetch(new URL(`/api/v1/submissions/${record.submission.id}`, address), { headers: { Authorization: `Bearer ${testSecret}` } });
    expect(await response.json()).toEqual({ submission: record.submission });
    await recovered.stop();
  });
});
