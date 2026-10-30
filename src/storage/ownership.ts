import { join } from 'node:path';
import { DatabaseSync } from './sqliteRuntime';

export function acquireStudioOwnership(directory: string): () => void {
  const owner = new DatabaseSync(join(directory, 'ownership.sqlite'));
  try {
    owner.exec('PRAGMA busy_timeout=0; PRAGMA journal_mode=DELETE; CREATE TABLE IF NOT EXISTS ownership(id INTEGER PRIMARY KEY); BEGIN EXCLUSIVE;');
  } catch (error) {
    owner.close();
    if (error instanceof Error && /locked|busy/i.test(error.message)) throw new Error('data_directory_owned');
    throw error;
  }
  let closed = false;
  return () => {
    if (closed) return;
    closed = true;
    try { owner.exec('ROLLBACK'); } finally { owner.close(); }
  };
}
