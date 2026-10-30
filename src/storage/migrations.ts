import type { DatabaseSync } from 'node:sqlite';

export interface StudioMigration { version: number; sql: string }
export const studioMigrations: readonly StudioMigration[] = [{ version: 1, sql: `
CREATE TABLE workspace_meta(singleton INTEGER PRIMARY KEY CHECK(singleton=1), studio_id TEXT NOT NULL);
` }];

export function applyStudioMigrations(connection: DatabaseSync, steps: readonly StudioMigration[] = studioMigrations): void {
  connection.exec('CREATE TABLE IF NOT EXISTS studio_migrations(version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)');
  const row = connection.prepare('SELECT MAX(version) AS version FROM studio_migrations').get();
  const current = Number(row?.version ?? 0);
  if (current > Math.max(0, ...steps.map(step => step.version))) throw new Error('unsupported_studio_schema');
  for (const step of steps) {
    if (step.version <= current) continue;
    connection.exec('BEGIN IMMEDIATE');
    try {
      connection.exec(step.sql);
      connection.prepare('INSERT INTO studio_migrations VALUES(?,?)').run(step.version, Date.now());
      connection.exec('COMMIT');
    } catch (error) { connection.exec('ROLLBACK'); throw error; }
  }
}
