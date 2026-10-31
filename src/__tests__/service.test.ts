import { afterEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { symlink } from 'node:fs/promises';
import { startStudioService } from '../service';
import type { StudioService } from '../service';
import { openStudioDatabase } from '../storage/database';
import type { Photographer, StudioProject, Submission } from '../submissions/submissionTypes';
import { otherStudioId, studioId, temporaryDirectory, testSecret, workspaceFixture } from './fixtures';

const services: StudioService[] = [];
const processes: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const stop of processes.splice(0).reverse()) await stop();
  for (const service of services.splice(0).reverse()) await service.close();
});

async function launch(directory: string, overrides: NodeJS.ProcessEnv = {}) {
  const outputDirectory = await temporaryDirectory();
  const entry = join(outputDirectory, 'main.mjs');
  await symlink(resolve('node_modules'), join(outputDirectory, 'node_modules'), 'dir');
  await build({ entryPoints: [resolve('src/main.ts')], outfile: entry, bundle: true, platform: 'node', format: 'esm', target: 'node24', packages: 'external' });
  const child = spawn(process.execPath, [entry], {
    env: {
      ...process.env, STUDIO_MEDIA_STUDIO_ID: studioId, STUDIO_MEDIA_DATA_DIRECTORY: directory,
      STUDIO_MEDIA_ADMIN_SECRET: testSecret, STUDIO_MEDIA_BIND_HOST: '127.0.0.1', STUDIO_MEDIA_PORT: '0', ...overrides,
    }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = ''; let errors = ''; let ready = false;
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
    child.once('exit', () => { if (!ready) reject(new Error('child_exited_before_ready')); });
  });
  // Rejection may arrive before the caller starts awaiting a deliberately failed startup.
  void address.catch(() => {});
  const stop = async (signal: NodeJS.Signals = 'SIGTERM'): Promise<void> => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill(signal); await exited;
  };
  processes.push(() => stop('SIGKILL'));
  return { address, exited, stop, output: (): string => output + errors };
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
