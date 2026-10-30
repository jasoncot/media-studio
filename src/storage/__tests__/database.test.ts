import { describe, expect, it } from 'vitest';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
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
});
