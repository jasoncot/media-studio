import { lstat, mkdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import type { StudioConfig } from '../config';
import type { StudioDatabase } from './storageTypes';
import { DatabaseSync } from './sqliteRuntime';
import { acquireStudioOwnership } from './ownership';
import { applyStudioMigrations } from './migrations';

async function checkPath(path: string, directory: boolean): Promise<void> {
  try {
    const stat = await lstat(path);
    if (stat.isSymbolicLink()) throw new Error('symlinked_storage_rejected');
    if (directory ? !stat.isDirectory() : !stat.isFile()) throw new Error('invalid_storage_path');
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;
  }
}

export async function openStudioDatabase(config: Pick<StudioConfig, 'studioId' | 'dataDirectory'>): Promise<StudioDatabase> {
  const { dataDirectory, studioId } = config;
  if (!isAbsolute(dataDirectory)) throw new Error('absolute_data_directory_required');
  await checkPath(dataDirectory, true);
  await mkdir(dataDirectory, { recursive: true, mode: 0o700 });
  if (await realpath(dataDirectory) !== resolve(dataDirectory)) throw new Error('symlinked_storage_rejected');
  const directory = join(dataDirectory, 'db');
  await checkPath(directory, true);
  try {
    await lstat(join(directory, 'catalog.sqlite'));
    throw new Error('catalog_directory_rejected');
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  for (const file of ['studio.sqlite', 'studio.sqlite-wal', 'studio.sqlite-shm', 'studio.sqlite-journal', 'ownership.sqlite', 'ownership.sqlite-journal']) {
    await checkPath(join(directory, file), false);
  }
  const release = acquireStudioOwnership(directory);
  let connection: InstanceType<typeof DatabaseSync> | undefined;
  try {
    connection = new DatabaseSync(join(directory, 'studio.sqlite'));
    const existing = connection.prepare("SELECT name FROM sqlite_master WHERE name='workspace_meta'").get();
    if (existing) {
      const identity = connection.prepare('SELECT studio_id FROM workspace_meta WHERE singleton=1').get();
      if (identity?.studio_id !== studioId) throw new Error('studio_identity_mismatch');
    }
    connection.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
    // Publish schema and workspace identity together, including on the very first open.
    connection.exec('BEGIN IMMEDIATE');
    try {
      applyStudioMigrations(connection);
      connection.prepare('INSERT OR IGNORE INTO workspace_meta VALUES(1,?)').run(studioId);
      connection.exec('COMMIT');
    } catch (error) { connection.exec('ROLLBACK'); throw error; }
  } catch (error) {
    try { connection?.close(); } finally { release(); }
    throw error;
  }
  const db = connection;
  let closed = false;
  let writing = false;
  return {
    studioId, connection: db,
    transaction<T>(work: () => T): T {
      if (closed) throw new Error('studio_storage_closed');
      if (writing) throw new Error('nested_transaction');
      db.exec('BEGIN IMMEDIATE'); writing = true;
      try { const result = work(); db.exec('COMMIT'); return result; }
      catch (error) { db.exec('ROLLBACK'); throw error; }
      finally { writing = false; }
    },
    close(): Promise<void> {
      if (closed) return Promise.resolve();
      closed = true;
      try { try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } finally { db.close(); } }
      finally { release(); }
      return Promise.resolve();
    },
  };
}
