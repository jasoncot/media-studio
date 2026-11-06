import type { MachineRun, PreparedImage, Purpose } from '../../shared/analysisDtos';
import type { StudioDatabase } from '../storage/storageTypes';
import { StudioError } from '../errors';
import { requireUuid } from '../submissions/validation';
import type { Permit, PilotAuthorizations } from './analysisTypes';
import { readAction } from './analysisActions';
import type { SQLOutputValue } from 'node:sqlite';

export function reviewTable(purpose: Purpose): 'crop_reviews' | 'exclusion_reviews' { if (purpose !== 'crop_review' && purpose !== 'exclusion_review') throw new StudioError(400, 'invalid_purpose'); return purpose === 'crop_review' ? 'crop_reviews' : 'exclusion_reviews'; }
export function reviewBasis(db: StudioDatabase, permit: Permit, preparedId: string, basisRunId: string | null): { prepared: PreparedImage; run: MachineRun | null } {
  requireUuid(preparedId, 'invalid_prepared_id'); if (basisRunId !== null) requireUuid(basisRunId, 'invalid_run_id');
  const prepared = db.connection.prepare('SELECT p.data_json FROM prepared_images p JOIN prepared_uses u ON u.prepared_id=p.id WHERE p.id=? AND p.entry_id=? AND u.entry_id=? AND u.purpose=? AND u.generation=? AND u.grant_id=?').get(preparedId, permit.entryId, permit.entryId, permit.purpose, permit.generation, permit.grantId);
  if (!prepared) throw new StudioError(404, 'prepared_image_not_found');
  let run: MachineRun | null = null;
  if (basisRunId !== null) {
    const row = db.connection.prepare('SELECT r.data_json FROM analysis_machine_runs r JOIN machine_run_uses u ON u.run_id=r.id WHERE r.id=? AND r.entry_id=? AND r.prepared_id=? AND u.purpose=? AND u.generation=? AND u.grant_id=?').get(basisRunId, permit.entryId, preparedId, permit.purpose, permit.generation, permit.grantId);
    if (!row) throw new StudioError(409, 'analysis_basis_conflict'); run = JSON.parse(String(row.data_json)) as MachineRun;
  }
  return { prepared: JSON.parse(String(prepared.data_json)) as PreparedImage, run };
}
export function currentReview(db: StudioDatabase, permit: Permit): Record<string, SQLOutputValue> | undefined {
  return db.connection.prepare(`SELECT * FROM ${reviewTable(permit.purpose)} WHERE entry_id=? AND generation=? AND grant_id=? ORDER BY revision DESC LIMIT 1`).get(permit.entryId, permit.generation, permit.grantId);
}
export function requireReviewRevision(value: unknown): number { if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new StudioError(400, 'invalid_revision'); return value; }
export function scopedReviewReplay<T>(db: StudioDatabase, authorizations: PilotAuthorizations, permit: Permit, key: string, operation: string, digest: string): T | undefined {
  authorizations.assertCurrent(permit);
  const owner = db.connection.prepare('SELECT entry_id,purpose,generation FROM analysis_actions WHERE key=?').get(key);
  if (owner && owner.entry_id !== null && (owner.entry_id !== permit.entryId || owner.purpose !== permit.purpose || owner.generation !== permit.generation)) throw new StudioError(403, 'purpose_not_authorized');
  return readAction<T>(db, key, operation, digest);
}
