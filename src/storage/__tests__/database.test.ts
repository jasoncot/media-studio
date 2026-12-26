import { describe, expect, it } from 'vitest';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { build } from 'esbuild';
import { openStudioDatabase } from '../database';
import { applyStudioMigrations, studioMigrations } from '../migrations';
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
  it('upgrades populated v11 imports and analysis without breaking references', async () => {
    const directory = await temporaryDirectory();
    await mkdir(join(directory, 'db'));
    const old = new DatabaseSync(join(directory, 'db/studio.sqlite'));
    try {
      applyStudioMigrations(old, studioMigrations.filter(step => step.version <= 11));
      old.prepare("INSERT INTO workspace_meta VALUES(1,?)").run(studioId);
      old.exec(`
        INSERT INTO photographers VALUES('ph','Photo',0);
        INSERT INTO projects VALUES('pr','Project',0);
        INSERT INTO submissions(id,project_id,photographer_id,name,declared_bytes,source_kind,created_at)
          VALUES('s','pr','ph','Batch',1,'studio_contribution',0);
        INSERT INTO studio_uploads(id,submission_id,state,declared_bytes,committed_bytes,created_at,expires_at)
          VALUES('u','s','bytes_verified',1,1,0,1);
        INSERT INTO import_jobs(id,upload_id,submission_id,settings_json,settings_hash,importer_id,state,created_at,updated_at,counts_json)
          VALUES('j','u','s','{}','hash','v1','completed',0,0,'{}');
        INSERT INTO import_attempts VALUES('i','j',1,'v1',0,3599000);
        INSERT INTO import_entries VALUES('e','j',10000,'original');
        INSERT INTO analysis_jobs(id,kind,submission_id,request_json,selection_json,settings_json,fingerprint,state,counts_json,created_at,updated_at)
          VALUES('a','analysis','s','{}','[]','{}','fp','completed','{}',0,0);
        INSERT INTO analysis_work_items VALUES('w','a','e',10000,'[]','complete','{}',NULL);
        INSERT INTO analysis_attempts VALUES('t','a','w','e',1,'fp','[]',1,1,0);
      `);
    } finally { old.close(); }
    const db = await openStudioDatabase({ dataDirectory: directory, studioId });
    try {
      const c = db.connection;
      expect(c.prepare('PRAGMA foreign_keys').get()?.foreign_keys).toBe(1);
      expect(c.prepare("SELECT elapsed_before_ms FROM import_attempts WHERE id='i'").get()?.elapsed_before_ms).toBe(1000);
      expect(c.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect(c.prepare(`SELECT data_json FROM analysis_attempts t JOIN analysis_work_items w ON w.id=t.work_item_id
        JOIN import_entries e ON e.id=w.entry_id WHERE t.id='t'`).get()?.data_json).toBe('original');
      c.exec("INSERT INTO import_entries VALUES('f','j',100000,'{}')");
      c.exec("INSERT INTO analysis_work_items VALUES('x','a','f',100000,'[]','queued','{}',NULL)");
      expect(() => c.exec('UPDATE import_entries SET ordinal=100001')).toThrow(/CHECK/);
      expect(() => c.exec('UPDATE analysis_work_items SET ordinal=100001')).toThrow(/CHECK/);
    } finally { await db.close(); }
  });
  it('rolls back a parent table rebuild with broken references and restores enforcement', () => {
    const db = new DatabaseSync(':memory:');
    try {
      const first = { version: 1, sql: `
        CREATE TABLE parent(id INTEGER PRIMARY KEY);
        CREATE TABLE child(parent_id INTEGER REFERENCES parent(id));
        INSERT INTO parent VALUES(1);
        INSERT INTO child VALUES(1);
      ` };
      applyStudioMigrations(db, [first]);
      const broken = { version: 2, rebuildsReferencedTables: true, sql: 'DELETE FROM parent' };
      expect(() => applyStudioMigrations(db, [first, broken])).toThrow('studio_migration_foreign_key_violation');
      expect(db.prepare('SELECT id FROM parent').get()?.id).toBe(1);
      expect(db.prepare('SELECT MAX(version) AS version FROM studio_migrations').get()?.version).toBe(1);
      expect(() => db.exec('DELETE FROM parent')).toThrow(/FOREIGN KEY/);
    } finally { db.close(); }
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
