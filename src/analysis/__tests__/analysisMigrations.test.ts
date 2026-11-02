import { describe, expect, it } from 'vitest';
import { DatabaseSync } from '../../storage/sqliteRuntime';
import { applyStudioMigrations, studioMigrations } from '../../storage/migrations';
import { storeFixture } from '../../originals/__tests__/fixtures';

describe('analysis schema migration', () => {
  it('migrationPreservesImportOwnership', async () => {
    const f = await storeFixture(); const j = f.job();
    const worker = f.imports.prepareWorker(j.attempt.id, 'decode', j.entry.id);
    const original = f.db.connection.prepare('SELECT * FROM import_worker_runs WHERE id=?').get(worker.id);
    const memory = new DatabaseSync(':memory:');
    try {
      applyStudioMigrations(memory, studioMigrations.filter(step => step.version <= 7));
      memory.prepare("INSERT INTO import_worker_runs VALUES('probe',NULL,NULL,'studio','probe',NULL,'existing-unit',NULL,'stopped')").run();
      applyStudioMigrations(memory);
      expect(memory.prepare('SELECT unit_name,state FROM import_worker_runs').get()).toEqual({ unit_name: 'existing-unit', state: 'stopped' });
      expect(memory.prepare("SELECT name FROM sqlite_master WHERE name='analysis_worker_runs'").get()).toEqual({ name: 'analysis_worker_runs' });
      expect(memory.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally { memory.close(); }
    applyStudioMigrations(f.db.connection);
    expect(f.db.connection.prepare('SELECT * FROM import_worker_runs WHERE id=?').get(worker.id)).toEqual(original);
  });
  it('failedAnalysisMigrationLeavesThePreviousSchemaUsable', () => {
    const db = new DatabaseSync(':memory:');
    try {
      const old = studioMigrations.filter(step => step.version <= 7);
      applyStudioMigrations(db, old);
      expect(() => applyStudioMigrations(db, [...old, { version: 8, sql: 'CREATE TABLE analysis_partial(id TEXT); INVALID SQL;' }])).toThrow();
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name='analysis_partial'").get()).toBeUndefined();
      applyStudioMigrations(db);
      expect(db.prepare('SELECT version FROM studio_migrations WHERE version=8').get()?.version).toBe(8);
    } finally { db.close(); }
  });
});
