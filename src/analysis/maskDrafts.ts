import { randomUUID } from 'node:crypto';
import type { SQLOutputValue } from 'node:sqlite';
import type { MaskChunkReceipt, MaskDraftDTO, MaskDraftInput, MaskOperation, PreparedImage } from '../../shared/analysisDtos';
import { StudioError } from '../errors';
import type { StudioDatabase } from '../storage/storageTypes';
import { requireUuid } from '../submissions/validation';
import { actionDigest, readAction, recordAnalysisAction } from './analysisActions';
import type { MaskDrafts, MaskEditSnapshot, Permit, PilotAuthorizations } from './analysisTypes';
import { maskPointCount, validateMaskOperations } from './maskEdits';
type Row = Record<string, SQLOutputValue>;

export function createMaskDrafts({ db, authorizations, now }: { db: StudioDatabase; authorizations: PilotAuthorizations; now: () => number }): MaskDrafts {
  const c = db.connection;
  function scope(id: string, entryId?: string): { row: Row; permit: Permit } {
    requireUuid(id, 'invalid_draft_id');
    if (entryId) authorizations.requirePermit(entryId, 'exclusion_review');
    const row = c.prepare('SELECT * FROM mask_drafts WHERE id=?').get(id);
    if (!row || entryId && row.entry_id !== entryId) throw new StudioError(404, 'mask_draft_not_found');
    const permit = authorizations.requirePermit(String(row.entry_id), 'exclusion_review');
    if (permit.generation !== row.generation || permit.grantId !== row.grant_id) throw new StudioError(403, 'purpose_not_authorized');
    if (Number(row.expires_at) <= now() || row.state === 'expired') throw new StudioError(410, 'mask_draft_expired');
    if (row.state === 'invalid') throw new StudioError(409, 'mask_draft_invalid');
    return { row, permit };
  }
  function replay<T>(permit: Permit, key: string, operation: string, digest: string): T | undefined {
    authorizations.assertCurrent(permit);
    const owner = c.prepare('SELECT entry_id,purpose,generation FROM analysis_actions WHERE key=?').get(key);
    if (owner?.entry_id !== null && owner?.entry_id !== undefined && (owner.entry_id !== permit.entryId || owner.purpose !== permit.purpose || owner.generation !== permit.generation)) throw new StudioError(403, 'purpose_not_authorized');
    return readAction<T>(db, key, operation, digest);
  }
  function prepared(entryId: string, preparedId: string, basisRunId: string | null, permit: Permit): PreparedImage {
    const row = c.prepare(`SELECT p.data_json FROM prepared_images p JOIN prepared_uses u ON u.prepared_id=p.id
      WHERE p.id=? AND p.entry_id=? AND u.entry_id=? AND u.purpose='exclusion_review' AND u.generation=? AND u.grant_id=?`).get(preparedId, entryId, entryId, permit.generation, permit.grantId);
    if (!row) throw new StudioError(404, 'prepared_image_not_found');
    if (basisRunId !== null && !c.prepare(`SELECT 1 FROM analysis_machine_runs r JOIN machine_run_uses u ON u.run_id=r.id
      WHERE r.id=? AND r.entry_id=? AND r.prepared_id=? AND u.purpose='exclusion_review' AND u.generation=? AND u.grant_id=?`).get(basisRunId, entryId, preparedId, permit.generation, permit.grantId)) throw new StudioError(409, 'analysis_basis_conflict');
    return JSON.parse(String(row.data_json)) as PreparedImage;
  }
  function revision(permit: Permit): number {
    return Number(c.prepare('SELECT COALESCE(MAX(revision),0) AS n FROM exclusion_reviews WHERE entry_id=? AND generation=? AND grant_id=?').get(permit.entryId, permit.generation, permit.grantId)?.n);
  }
  return {
    create(entryId, input, key) {
      requireUuid(entryId, 'invalid_entry_id'); requireUuid(input.preparedId, 'invalid_prepared_id'); requireUuid(key, 'invalid_idempotency_key');
      if (input.basisRunId !== null) requireUuid(input.basisRunId, 'invalid_run_id');
      if (!Number.isSafeInteger(input.baseReviewRevision) || input.baseReviewRevision < 0) throw new StudioError(400, 'invalid_revision');
      const normalized: MaskDraftInput = { preparedId: input.preparedId, basisRunId: input.basisRunId, baseReviewRevision: input.baseReviewRevision };
      const digest = actionDigest('mask_draft', { entryId, ...normalized });
      return db.transaction(() => {
        const permit = authorizations.requirePermit(entryId, 'exclusion_review');
        const previous = replay<MaskDraftDTO>(permit, key, 'mask_draft', digest);
        if (previous) { scope(previous.id, entryId); return { ...previous, replayed: true }; }
        prepared(entryId, input.preparedId, input.basisRunId, permit);
        if (revision(permit) !== input.baseReviewRevision) throw new StudioError(409, 'review_revision_conflict');
        const id = randomUUID(), createdAt = now(), expiresAt = createdAt + 86_400_000;
        c.prepare("INSERT INTO mask_drafts VALUES(?,?,?,?,?,?,?,?,?,'open')").run(id, entryId, input.preparedId, input.basisRunId, input.baseReviewRevision, permit.generation, permit.grantId, createdAt, expiresAt);
        const result = { ...normalized, id, entryId, expiresAt, replayed: false };
        recordAnalysisAction(db, key, 'mask_draft', digest, result, { entryId, purpose: permit.purpose, generation: permit.generation });
        return result;
      });
    },
    append(draftId, index, value, key) {
      requireUuid(key, 'invalid_idempotency_key');
      if (!Number.isInteger(index) || index < 0 || index > 255) throw new StudioError(422, 'mask_edit_limit');
      return db.transaction(() => {
        const { row, permit } = scope(draftId);
        const image = prepared(permit.entryId, String(row.prepared_id), row.basis_run_id === null ? null : String(row.basis_run_id), permit);
        const operations = validateMaskOperations(value, { width: image.uprightWidth, height: image.uprightHeight });
        const digest = actionDigest('mask_chunk', { draftId, index, operations });
        const previous = replay<MaskChunkReceipt>(permit, key, 'mask_chunk', digest);
        if (previous) return { ...previous, replayed: true };
        const existing = c.prepare('SELECT digest FROM mask_draft_chunks WHERE draft_id=? AND chunk_index=?').get(draftId, index);
        if (existing && existing.digest !== digest) throw new StudioError(409, 'mask_chunk_conflict');
        if (row.state !== 'open' && !existing) throw new StudioError(409, 'mask_draft_saved');
        const totals = c.prepare('SELECT COUNT(*) AS n,COALESCE(SUM(operation_count),0) AS ops,COALESCE(SUM(point_count),0) AS points FROM mask_draft_chunks WHERE draft_id=?').get(draftId)!;
        if (!existing) {
          if (index !== Number(totals.n)) throw new StudioError(409, 'mask_chunk_gap');
          const points = operations.reduce((sum, operation) => sum + maskPointCount(operation), 0);
          if (Number(totals.ops) + operations.length > 1024 || Number(totals.points) + points > 32768) throw new StudioError(422, 'mask_edit_limit');
          c.prepare('INSERT INTO mask_draft_chunks VALUES(?,?,?,?,?,?)').run(draftId, index, JSON.stringify(operations), digest, operations.length, points);
        }
        const result: MaskChunkReceipt = { draftId, index, digest, replayed: !!existing };
        recordAnalysisAction(db, key, 'mask_chunk', digest, result, { entryId: permit.entryId, purpose: permit.purpose, generation: permit.generation });
        return result;
      });
    },
    readForSave(draftId, entryId, expectedBaseRevision): MaskEditSnapshot {
      const { row, permit } = scope(draftId, entryId);
      if (row.state !== 'open') throw new StudioError(409, 'mask_draft_saved');
      if (row.base_revision !== expectedBaseRevision || revision(permit) !== expectedBaseRevision) throw new StudioError(409, 'review_revision_conflict');
      const basisRunId = row.basis_run_id === null ? null : String(row.basis_run_id);
      prepared(entryId, String(row.prepared_id), basisRunId, permit);
      const chunks = c.prepare('SELECT * FROM mask_draft_chunks WHERE draft_id=? ORDER BY chunk_index').all(draftId);
      const operations: MaskOperation[] = [];
      for (const [index, chunk] of chunks.entries()) {
        if (chunk.chunk_index !== index) throw new StudioError(409, 'mask_chunk_gap');
        operations.push(...JSON.parse(String(chunk.operations_json)) as MaskOperation[]);
      }
      return { draftId, entryId, preparedId: String(row.prepared_id), basisRunId, baseReviewRevision: expectedBaseRevision, operations, digest: actionDigest('mask_snapshot', { preparedId: row.prepared_id, basisRunId, operations }) };
    },
    expire() {
      db.transaction(() => {
        c.prepare("UPDATE mask_drafts SET state='expired' WHERE expires_at<=? AND state IN ('open','saved')").run(now());
        c.prepare("DELETE FROM mask_draft_chunks WHERE draft_id IN(SELECT id FROM mask_drafts WHERE state IN ('expired','invalid'))").run();
      });
    },
  };
}
