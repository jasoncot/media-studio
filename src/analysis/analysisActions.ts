import type { Purpose } from '../../shared/analysisDtos';
import type { StudioDatabase } from '../storage/storageTypes';
import { actionDigest, readAction, recordAction } from '../imports/actionJournal';

export { actionDigest, readAction };

// The caller owns the synchronous transaction, including its domain mutation.
export function recordAnalysisAction(db: StudioDatabase, key: string, operation: string, digest: string, result: unknown, owner: {
  jobId?: string; entryId?: string; purpose?: Purpose; generation?: number;
} = {}): void {
  recordAction(db, key, operation, digest, result);
  db.connection.prepare('INSERT INTO analysis_actions(key,job_id,entry_id,purpose,generation,operation) VALUES(?,?,?,?,?,?)')
    .run(key, owner.jobId ?? null, owner.entryId ?? null, owner.purpose ?? null, owner.generation ?? null, operation);
}
