import { afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStudioDatabase } from '../storage/database';
import type { StudioDatabase } from '../storage/storageTypes';
import type { StudioConfig } from '../config';

export const studioId = '10000000-0000-4000-8000-000000000001';
export const otherStudioId = '20000000-0000-4000-8000-000000000002';
export const testSecret = 'operator-only-studio-test-secret-at-least-32-bytes';
const cleanups: Array<() => Promise<void>> = [];
export function registerCleanup(cleanup: () => Promise<void>): void { cleanups.push(cleanup); }
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

export async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'studio-media-test-'));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

export async function workspaceFixture(): Promise<{
  config: StudioConfig; db: StudioDatabase; directory: string;
  reopen: () => Promise<StudioDatabase>;
}> {
  const directory = await temporaryDirectory();
  const config: StudioConfig = { studioId, dataDirectory: directory, adminSecret: testSecret, host: '127.0.0.1', containerMode: false, port: 0, intakeQuotaBytes: 10_737_418_240, originalQuotaBytes: 85_899_345_920, workerRuntimeDirectory: join(directory, 'workers'), derivedQuotaBytes: 21_474_836_480, analysisRuntimeDirectory: join(directory, 'analysis-runtime'), analysisConcurrency:1, reviewUiDirectory: join(directory, 'review-ui'), allowedHosts: [] };
  let current = await openStudioDatabase(config);
  cleanups.push(() => current.close());
  return {
    config, db: current, directory,
    async reopen(): Promise<StudioDatabase> {
      await current.close();
      current = await openStudioDatabase(config);
      return current;
    },
  };
}
