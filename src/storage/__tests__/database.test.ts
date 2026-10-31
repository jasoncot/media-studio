import { describe, expect, it } from 'vitest';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { build } from 'esbuild';
import { openStudioDatabase } from '../database';
import { applyStudioMigrations } from '../migrations';
import { DatabaseSync } from '../sqliteRuntime';
import { otherStudioId, studioId, temporaryDirectory, workspaceFixture } from '../../__tests__/fixtures';

describe('isolated studio storage', () => {
  it('opens durable storage, binds studio identity, and closes idempotently', async () => {
    const { db } = await workspaceFixture();
    expect(db.studioId).toBe(studioId);
    expect(db.connection.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
    expect(db.connection.prepare('PRAGMA synchronous').get()).toEqual({ synchronous: 2 });
    expect(db.connection.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
    expect(db.connection.prepare('PRAGMA busy_timeout').get()).toEqual({ timeout: 5000 });
    await db.close(); await db.close();
  });
  it('rejects another owner and another studio without disturbing committed data', async () => {
    const f = await workspaceFixture();
    f.db.transaction(() => f.db.connection.exec("CREATE TABLE example(value TEXT); INSERT INTO example VALUES('retained')"));
    await expect(openStudioDatabase({ ...f.config, studioId: otherStudioId })).rejects.toThrow('data_directory_owned');
    await f.db.close();
    await expect(openStudioDatabase({ ...f.config, studioId: otherStudioId })).rejects.toThrow('studio_identity_mismatch');
    const reopened = await f.reopen();
    expect(reopened.connection.prepare('SELECT value FROM example').get()).toEqual({ value: 'retained' });
  });
  it('rolls back failed and nested transactions and remains usable', async () => {
    const { db } = await workspaceFixture();
    db.connection.exec('CREATE TABLE example(value TEXT)');
    expect(() => db.transaction(() => { db.connection.exec("INSERT INTO example VALUES('bad')"); throw new Error('rollback'); })).toThrow('rollback');
    expect(db.connection.prepare('SELECT COUNT(*) AS n FROM example').get()).toEqual({ n: 0 });
    expect(() => db.transaction(() => db.transaction(() => 1))).toThrow('nested_transaction');
    expect(db.transaction(() => 42)).toBe(42);
  });
  it('rolls back a failed migration including DDL', () => {
    const connection = new DatabaseSync(':memory:');
    try {
      expect(() => applyStudioMigrations(connection, [{ version: 1, sql: 'CREATE TABLE partial(id INTEGER); INVALID SQL;' }])).toThrow();
      expect(connection.prepare("SELECT name FROM sqlite_master WHERE name='partial'").get()).toBeUndefined();
    } finally { connection.close(); }
  });
  it('rejects a newer database and releases ownership after failure', async () => {
    const f = await workspaceFixture();
    f.db.connection.prepare('INSERT INTO studio_migrations VALUES(?,?)').run(9999, 1);
    await f.db.close();
    await expect(openStudioDatabase(f.config)).rejects.toThrow('unsupported_studio_schema');
    const connection = new DatabaseSync(join(f.directory, 'db/studio.sqlite'));
    connection.prepare('DELETE FROM studio_migrations WHERE version=?').run(9999); connection.close();
    await f.reopen();
  });
  it('refuses a catalog directory without touching catalog bytes', async () => {
    const directory = await temporaryDirectory();
    await mkdir(join(directory, 'db'));
    const path = join(directory, 'db/catalog.sqlite');
    await writeFile(path, 'private-catalog-marker');
    await expect(openStudioDatabase({ dataDirectory: directory, studioId })).rejects.toThrow('catalog_directory_rejected');
    expect(await readFile(path, 'utf8')).toBe('private-catalog-marker');
  });
  it.each(['root', 'db', 'studio.sqlite', 'ownership.sqlite'])('refuses symlinked %s storage', async target => {
    const directory = await temporaryDirectory();
    const destination = await temporaryDirectory();
    let root = directory;
    if (target === 'root') {
      root = join(directory, 'linked'); await symlink(destination, root);
    } else if (target === 'db') {
      await symlink(destination, join(directory, 'db'));
    } else {
      await mkdir(join(directory, 'db'));
      const file = join(destination, 'file'); await writeFile(file, 'do-not-touch');
      await symlink(file, join(directory, 'db', target));
    }
    await expect(openStudioDatabase({ dataDirectory: root, studioId })).rejects.toThrow('symlinked_storage_rejected');
  });
  it('rejects relative storage roots', async () => {
    await expect(openStudioDatabase({ dataDirectory: 'relative', studioId })).rejects.toThrow('absolute_data_directory_required');
  });
  it('recovers when the first owner is killed immediately before binding its studio identity', async () => {
    const directory = await temporaryDirectory();
    const output = join(await temporaryDirectory(), 'database.mjs');
    await build({ entryPoints: [resolve('src/storage/database.ts')], outfile: output, bundle: true, platform: 'node', format: 'esm', target: 'node24' });
    const script = `
      import {DatabaseSync} from 'node:sqlite';
      import {writeSync} from 'node:fs';
      import {openStudioDatabase} from ${JSON.stringify(pathToFileURL(output).href)};
      const prepare = DatabaseSync.prototype.prepare;
      DatabaseSync.prototype.prepare = function(sql) {
        if (/INSERT.*INTO workspace_meta/i.test(sql)) {
          writeSync(1, 'identity_binding_pending\\n');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
        }
        return prepare.call(this, sql);
      };
      await openStudioDatabase(${JSON.stringify({ dataDirectory: directory, studioId })});
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      await new Promise<void>((accept, reject) => {
        let captured = '';
        child.stdout.on('data', (chunk: Buffer) => { captured += chunk.toString(); if (captured.includes('identity_binding_pending')) accept(); });
        child.once('error', reject);
        child.once('exit', () => reject(new Error('child_exited_before_binding')));
      });
      const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited;
      const db = await openStudioDatabase({ dataDirectory: directory, studioId });
      try { expect(db.studioId).toBe(studioId); }
      finally { await db.close(); }
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited;
      }
    }
  });
  it('rolls back initial workspace creation if a later migration fails', async () => {
    const directory = await temporaryDirectory(); await mkdir(join(directory, 'db'));
    const file = join(directory, 'db/studio.sqlite');
    const before = new DatabaseSync(file);
    before.exec('CREATE TABLE projects(collision TEXT)'); before.close();
    await expect(openStudioDatabase({ dataDirectory: directory, studioId })).rejects.toThrow('already exists');
    const inspected = new DatabaseSync(file);
    try {
      expect(inspected.prepare("SELECT name FROM sqlite_master WHERE name='workspace_meta'").get()).toBeUndefined();
      inspected.exec('DROP TABLE projects');
    } finally { inspected.close(); }
    const db = await openStudioDatabase({ dataDirectory: directory, studioId });
    try { expect(db.studioId).toBe(studioId); }
    finally { await db.close(); }
  });
  it('does not rebind an established workspace whose identity row was damaged', async () => {
    const f = await workspaceFixture();
    f.db.connection.exec('DELETE FROM workspace_meta'); await f.db.close();
    await expect(openStudioDatabase(f.config)).rejects.toThrow('studio_identity_mismatch');
    await expect(openStudioDatabase({ ...f.config, studioId: otherStudioId })).rejects.toThrow('studio_identity_mismatch');
  });
});
