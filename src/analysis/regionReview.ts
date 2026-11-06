import { randomUUID } from 'node:crypto';
import type { CropChange, CropReviewInput, ExclusionReviewInput, Purpose, ReviewReceipt } from '../../shared/analysisDtos';
import { validateRect } from '../../shared/geometry';
import type { StudioDatabase } from '../storage/storageTypes';
import type { ReferenceRegistry } from '../declarations/declarationTypes';
import { optionalReference } from '../declarations/referenceValidation';
import { requireUuid } from '../submissions/validation';
import { StudioError } from '../errors';
import { actionDigest, recordAnalysisAction } from './analysisActions';
import { currentReview, requireReviewRevision, reviewBasis, reviewTable, scopedReviewReplay } from './reviewScope';
import type { AnalysisService, MaskDrafts, Permit, PilotAuthorizations, RegionReview } from './analysisTypes';
import type { CropReviewSnapshot, ExclusionReviewSnapshot, SavedCrop } from './renderExecution';

function strict(value: unknown, keys: string[]): Record<string, unknown> { if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== keys.length || Object.keys(value).some(key => !keys.includes(key))) throw new StudioError(400, 'invalid_review_input'); return value as Record<string, unknown>; }
function cropInput(input: CropReviewInput): CropReviewInput {
  strict(input, ['expectedRevision', 'preparedId', 'basisRunId', 'changes']); requireReviewRevision(input.expectedRevision);
  if (!Array.isArray(input.changes) || input.changes.length > 32) throw new StudioError(422, 'crop_change_limit');
  const changes: CropChange[] = (input.changes as unknown[]).map(value => {
    const row = strict(value, ['regionId', 'proposalId', 'box', 'disposition', 'profileRef']);
    if (row.regionId !== null) requireUuid(row.regionId, 'invalid_region_id'); if (row.proposalId !== null) requireUuid(row.proposalId, 'invalid_proposal_id');
    if (row.disposition !== 'accepted' && row.disposition !== 'excluded' || row.disposition === 'accepted' && row.box === null || row.profileRef !== null && typeof row.profileRef !== 'string') throw new StudioError(400, 'invalid_crop_change');
    const profileRef = optionalReference(row.profileRef);
    if (row.disposition === 'excluded' && profileRef !== null) throw new StudioError(400, 'excluded_crop_profile');
    let box: CropChange['box'] = null;
    if (row.box !== null) {
      const rect = strict(row.box, ['x', 'y', 'width', 'height']);
      box = { x: rect.x as number, y: rect.y as number, width: rect.width as number, height: rect.height as number };
    }
    return { regionId: row.regionId as string | null, proposalId: row.proposalId as string | null, box, disposition: row.disposition, profileRef };
  });
  return { expectedRevision: input.expectedRevision, preparedId: input.preparedId, basisRunId: input.basisRunId, changes };
}
export function createRegionReview({ db, authorizations, drafts, references, analysis, now }: { db: StudioDatabase; authorizations: PilotAuthorizations; drafts: MaskDrafts; references: ReferenceRegistry; analysis: AnalysisService; now: () => number }): RegionReview {
  const c = db.connection;
  function intent(permit: Permit, reviewId: string, revision: number): string {
    const requestKey = randomUUID();
    c.prepare("INSERT INTO desired_renders VALUES(?,?,?,?,?,?,?,'pending',NULL) ON CONFLICT(entry_id,purpose) DO UPDATE SET generation=excluded.generation,grant_id=excluded.grant_id,review_id=excluded.review_id,revision=excluded.revision,request_key=excluded.request_key,state='pending',job_id=NULL").run(permit.entryId, permit.purpose, permit.generation, permit.grantId, reviewId, revision, requestKey);
    return requestKey;
  }
  function render(permit: Permit, receipt: ReviewReceipt, requestKey: string | null): void {
    if (requestKey) void analysis.requestRender(permit.entryId, permit.purpose, receipt.reviewId, receipt.revision, requestKey).catch(() => undefined);
  }
  return {
    saveCrops(entryId, value, key) {
      requireUuid(entryId, 'invalid_entry_id'); requireUuid(key, 'invalid_idempotency_key'); const input = cropInput(value);
      const digest = actionDigest('crop_review', { entryId, input }); let requestKey: string | null = null;
      const permit = authorizations.requirePermit(entryId, 'crop_review');
      const receipt = db.transaction(() => {
        const replay = scopedReviewReplay<ReviewReceipt>(db, authorizations, permit, key, 'crop_review', digest); if (replay) return { ...replay, replayed: true };
        const { prepared, run } = reviewBasis(db, permit, input.preparedId, input.basisRunId), prior = currentReview(db, permit);
        if (Number(prior?.revision ?? 0) !== input.expectedRevision) throw new StudioError(409, 'review_revision_conflict');
        const sameBasis = prior?.prepared_id === input.preparedId && prior.basis_run_id === input.basisRunId;
        const crops = sameBasis ? (JSON.parse(String(prior.data_json)) as CropReviewSnapshot).crops.map(crop => ({ ...crop })) : [];
        const changed = new Set<string>();
        for (const change of input.changes) {
          if (change.profileRef && !references.get('profile', change.profileRef)) throw new StudioError(404, 'profile_not_found');
          let box: CropChange['box'] = null;
          try { if (change.box !== null) box = validateRect(change.box, { width: prepared.uprightWidth, height: prepared.uprightHeight }); }
          catch { throw new StudioError(422, 'invalid_crop_geometry'); }
          if (change.proposalId && !run?.faceRegions.some(proposal => proposal.id === change.proposalId)) throw new StudioError(409, 'analysis_proposal_conflict');
          const existing = change.regionId === null ? undefined : crops.find(crop => crop.id === change.regionId);
          if (change.regionId && (!existing || changed.has(change.regionId) || existing.proposalId !== change.proposalId)) throw new StudioError(409, 'crop_region_conflict');
          if (!existing && change.proposalId && crops.some(crop => crop.proposalId === change.proposalId)) throw new StudioError(409, 'proposal_already_reviewed');
          const next: SavedCrop = { id: existing?.id ?? randomUUID(), proposalId: change.proposalId, box, disposition: change.disposition, profileRef: change.profileRef };
          changed.add(next.id); if (existing) crops[crops.indexOf(existing)] = next; else crops.push(next);
        }
        if (crops.filter(crop => crop.disposition === 'accepted').length > 64) throw new StudioError(422, 'crop_preview_limit');
        const revision = Number(c.prepare('SELECT COALESCE(MAX(revision),0)+1 AS n FROM crop_reviews WHERE entry_id=?').get(entryId)?.n), id = randomUUID();
        c.prepare('INSERT INTO crop_reviews VALUES(?,?,?,?,?,?,?,?,?)').run(id, entryId, revision, prepared.id, input.basisRunId, permit.generation, permit.grantId, JSON.stringify({ crops } satisfies CropReviewSnapshot), now());
        requestKey = intent(permit, id, revision);
        const result: ReviewReceipt = { revision, reviewId: id, renderState: 'pending', replayed: false };
        recordAnalysisAction(db, key, 'crop_review', digest, result, { entryId, purpose: permit.purpose, generation: permit.generation }); return result;
      }); render(permit, receipt, requestKey); return receipt;
    },
    saveExclusions(entryId, input: ExclusionReviewInput, key) {
      requireUuid(entryId, 'invalid_entry_id'); requireUuid(key, 'invalid_idempotency_key'); strict(input, ['expectedRevision', 'preparedId', 'basisRunId', 'draftId', 'decision', 'acknowledgeFullImage']); requireReviewRevision(input.expectedRevision);
      if (!['draft', 'needs_review', 'reviewed'].includes(input.decision) || typeof input.acknowledgeFullImage !== 'boolean') throw new StudioError(400, 'invalid_exclusion_review');
      if (input.decision === 'reviewed' && !input.acknowledgeFullImage) throw new StudioError(400, 'full_image_acknowledgement_required');
      const normalized = { expectedRevision: input.expectedRevision, preparedId: input.preparedId, basisRunId: input.basisRunId, draftId: input.draftId, decision: input.decision, acknowledgeFullImage: input.acknowledgeFullImage };
      const digest = actionDigest('exclusion_review', { entryId, input: normalized }), permit = authorizations.requirePermit(entryId, 'exclusion_review'); let requestKey: string | null = null;
      const receipt = db.transaction(() => {
        const replay = scopedReviewReplay<ReviewReceipt>(db, authorizations, permit, key, 'exclusion_review', digest); if (replay) return { ...replay, replayed: true };
        reviewBasis(db, permit, input.preparedId, input.basisRunId);
        if (Number(currentReview(db, permit)?.revision ?? 0) !== input.expectedRevision) throw new StudioError(409, 'review_revision_conflict');
        const edits = drafts.readForSave(input.draftId, entryId, input.expectedRevision);
        if (edits.preparedId !== input.preparedId || edits.basisRunId !== input.basisRunId) throw new StudioError(409, 'mask_draft_conflict');
        const id = randomUUID(), revision = Number(c.prepare('SELECT COALESCE(MAX(revision),0)+1 AS n FROM exclusion_reviews WHERE entry_id=?').get(entryId)?.n);
        const snapshot: ExclusionReviewSnapshot = { operations: edits.operations, draftId: edits.draftId, digest: edits.digest, decision: input.decision, acknowledgeFullImage: input.acknowledgeFullImage };
        c.prepare('INSERT INTO exclusion_reviews VALUES(?,?,?,?,?,?,?,?,?)').run(id, entryId, revision, input.preparedId, input.basisRunId, permit.generation, permit.grantId, JSON.stringify(snapshot), now());
        c.prepare("UPDATE mask_drafts SET state='saved' WHERE id=?").run(input.draftId); requestKey = intent(permit, id, revision);
        const result: ReviewReceipt = { revision, reviewId: id, renderState: 'pending', replayed: false };
        recordAnalysisAction(db, key, 'exclusion_review', digest, result, { entryId, purpose: permit.purpose, generation: permit.generation }); return result;
      }); render(permit, receipt, requestKey); return receipt;
    },
    retryRender(entryId, purpose, expectedRevision, key) {
      requireUuid(entryId, 'invalid_entry_id'); requireReviewRevision(expectedRevision);
      const permit = authorizations.requirePermit(entryId, purpose), review = currentReview(db, permit);
      if (!review || review.revision !== expectedRevision) return Promise.reject(new StudioError(409, 'review_revision_conflict'));
      return analysis.requestRender(entryId, purpose, String(review.id), expectedRevision, key);
    },
  };
}
export function assertAnalysisRunDeletable({ db, authorizations }: { db: StudioDatabase; authorizations: PilotAuthorizations }, entryId: string, runId: string, purpose: Purpose): void {
  requireUuid(entryId, 'invalid_entry_id'); requireUuid(runId, 'invalid_run_id'); reviewTable(purpose);
  const permit = authorizations.requirePermit(entryId, purpose), c = db.connection;
  const run = c.prepare('SELECT r.prepared_id FROM analysis_machine_runs r JOIN machine_run_uses u ON u.run_id=r.id WHERE r.id=? AND r.entry_id=? AND u.purpose=? AND u.generation=? AND u.grant_id=?').get(runId, entryId, purpose, permit.generation, permit.grantId);
  if (!run) throw new StudioError(404, 'analysis_run_not_found');
  if (c.prepare('SELECT 1 FROM crop_reviews WHERE entry_id=? AND (basis_run_id=? OR prepared_id=?) UNION ALL SELECT 1 FROM exclusion_reviews WHERE entry_id=? AND (basis_run_id=? OR prepared_id=?) LIMIT 1').get(entryId, runId, run.prepared_id, entryId, runId, run.prepared_id)) throw new StudioError(409, 'analysis_review_dependency');
  if (c.prepare("SELECT 1 FROM analysis_worker_runs WHERE entry_id=? AND state!='stopped'").get(entryId)) throw new StudioError(409, 'analysis_worker_dependency');
  const latest = c.prepare('SELECT r.id FROM analysis_machine_runs r JOIN machine_run_uses u ON u.run_id=r.id WHERE r.entry_id=? AND u.purpose=? AND u.generation=? AND u.grant_id=? ORDER BY r.created_at DESC,r.rowid DESC LIMIT 1').get(entryId, purpose, permit.generation, permit.grantId);
  if (latest?.id === runId) throw new StudioError(409, 'analysis_run_current');
}
