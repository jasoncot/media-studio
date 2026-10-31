import type { DatabaseSync } from 'node:sqlite';

export interface StudioMigration { version: number; sql: string }
export const studioMigrations: readonly StudioMigration[] = [{ version: 1, sql: `
CREATE TABLE workspace_meta(singleton INTEGER PRIMARY KEY CHECK(singleton=1), studio_id TEXT NOT NULL);
` }, { version: 2, sql: `
CREATE TABLE photographers(id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE projects(id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE submissions(
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  project_id TEXT NOT NULL REFERENCES projects(id),
  photographer_id TEXT NOT NULL REFERENCES photographers(id),
  name TEXT NOT NULL,
  declared_bytes INTEGER NOT NULL CHECK(declared_bytes BETWEEN 1 AND 1000000000),
  declared_sha256 TEXT,
  source_kind TEXT NOT NULL CHECK(source_kind='studio_contribution'),
  state TEXT NOT NULL CHECK(state='awaiting_upload'),
  created_at INTEGER NOT NULL
);
CREATE TABLE submission_idempotency(
  key TEXT PRIMARY KEY,
  digest TEXT NOT NULL,
  submission_id TEXT NOT NULL REFERENCES submissions(id)
);
` }, { version: 3, sql: `
ALTER TABLE submissions DROP COLUMN state;
CREATE TABLE studio_uploads(
  id TEXT PRIMARY KEY,
  submission_id TEXT NOT NULL UNIQUE REFERENCES submissions(id),
  state TEXT NOT NULL CHECK(state IN ('allocating','uploading','verifying','bytes_verified','rejected','failed','deleting','cancelled','expired')),
  declared_bytes INTEGER NOT NULL CHECK(declared_bytes BETWEEN 1 AND 1000000000),
  committed_bytes INTEGER NOT NULL CHECK(committed_bytes BETWEEN 0 AND declared_bytes),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  actual_sha256 TEXT,
  failure_code TEXT,
  delete_reason TEXT CHECK(delete_reason IN ('cancelled','expired'))
);
CREATE UNIQUE INDEX studio_single_active_upload ON studio_uploads((1)) WHERE state IN ('allocating','uploading','verifying');
` }];

export function applyStudioMigrations(connection: DatabaseSync, steps: readonly StudioMigration[] = studioMigrations): void {
  connection.exec('CREATE TABLE IF NOT EXISTS studio_migrations(version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)');
  const row = connection.prepare('SELECT MAX(version) AS version FROM studio_migrations').get();
  const current = Number(row?.version ?? 0);
  if (current > Math.max(0, ...steps.map(step => step.version))) throw new Error('unsupported_studio_schema');
  for (const step of steps) {
    if (step.version <= current) continue;
    connection.exec('SAVEPOINT studio_migration');
    try {
      connection.exec(step.sql);
      connection.prepare('INSERT INTO studio_migrations VALUES(?,?)').run(step.version, Date.now());
      connection.exec('RELEASE SAVEPOINT studio_migration');
    } catch (error) {
      connection.exec('ROLLBACK TO SAVEPOINT studio_migration');
      connection.exec('RELEASE SAVEPOINT studio_migration');
      throw error;
    }
  }
}
