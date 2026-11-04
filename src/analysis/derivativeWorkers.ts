import { createHash, randomUUID } from 'node:crypto';
import type { PreparedImage } from '../../shared/analysisDtos';
import { orientationTransform, rasterCrop, validateRect } from '../../shared/geometry';
import type { Bounds } from '../../shared/geometry';
import type { OriginalStore } from '../originals/originalTypes';
import type { DerivedStore } from '../derived/derivedTypes';
import { StudioError } from '../errors';
import { maskPointCount, validateMaskOperations } from './maskEdits';
import { runAnalysisStage } from './analysisStage';
import type { ExpectedOutput } from './analysisStage';
import type { AnalysisAttempt, AnalysisJournal, AnalysisRunner, Artifact, DerivativeWorkers, Permit, PilotAuthorizations, StagedGeneration } from './analysisTypes';

function dimensions(width: number, height: number, edge: number): Bounds { const scale = Math.min(1, edge / Math.max(width, height)); return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) }; }
export function createDerivativeWorkers(deps: { runner: AnalysisRunner; journal: AnalysisJournal; originals: OriginalStore; derived: DerivedStore; authorizations: PilotAuthorizations }): DerivativeWorkers {
  function current(attempt: AnalysisAttempt): void { deps.journal.attempt(attempt.id); for (const permit of attempt.permits) deps.authorizations.assertCurrent(permit); }
  function basis(attempt: AnalysisAttempt, prepared: PreparedImage): void {
    current(attempt);
    if (prepared.entryId !== attempt.entryId || prepared.uprightWidth < 1 || prepared.uprightHeight < 1) throw new StudioError(409, 'prepared_image_conflict');
    orientationTransform(prepared.encodedWidth, prepared.encodedHeight, prepared.orientation);
    const dimensionsExpected = dimensions(prepared.uprightWidth, prepared.uprightHeight, 1280);
    if (dimensionsExpected.width !== prepared.analysisWidth || dimensionsExpected.height !== prepared.analysisHeight) throw new StudioError(409, 'prepared_image_conflict');
  }
  function uses(attempt: AnalysisAttempt, artifacts: Artifact[], permits: Permit[], prepared: PreparedImage, reviewId: string | null = null, revision: number | null = null): StagedGeneration {
    current(attempt);
    return { artifacts, uses: artifacts.filter(a => a.kind !== 'rgb' && a.kind !== 'mask_work').flatMap(artifact => permits.map(permit => ({ artifactId: artifact.id, permit, preparedId: prepared.id, reviewId, reviewRevision: revision }))) };
  }
  return {
    async prepare(attempt, source, signal) {
      current(attempt); if (source.entryId !== attempt.entryId) throw new StudioError(409, 'invalid_worker_input');
      const orientation = source.metadata.orientation ?? 1, upright = orientationTransform(source.metadata.width, source.metadata.height, orientation);
      const analysis = dimensions(upright.width, upright.height, 1280), preview = dimensions(upright.width, upright.height, 1600), thumbnail = dimensions(upright.width, upright.height, 320);
      const expected = new Map<string, ExpectedOutput>([
        ['rgb', { id: randomUUID(), kind: 'rgb', ...analysis }], ['preview', { id: randomUUID(), kind: 'preview', ...preview }], ['thumbnail', { id: randomUUID(), kind: 'thumbnail', ...thumbnail }],
      ]);
      const output = await runAnalysisStage(deps, attempt, { kind: 'prepare', sourcePinId: source.pinId, fingerprint: attempt.fingerprint, remainingMs: 25_000, payload: { outputs: Object.fromEntries([...expected].map(([role, spec]) => [role, spec.id])) } }, [], expected, signal);
      const result = output.result as Record<string, unknown> | null;
      if (!result || result.encodedWidth !== source.metadata.width || result.encodedHeight !== source.metadata.height || result.orientation !== orientation || result.analysisWidth !== analysis.width || result.analysisHeight !== analysis.height || JSON.stringify(result.sourceToUpright) !== JSON.stringify(upright.matrix)) throw new StudioError(422, 'unexpected_analysis_output');
      const prepared: PreparedImage = { id: randomUUID(), entryId: attempt.entryId, sourceSha256: source.sha256, encodedWidth: source.metadata.width, encodedHeight: source.metadata.height, uprightWidth: upright.width, uprightHeight: upright.height, orientation, sourceToUpright: upright.matrix, analysisWidth: analysis.width, analysisHeight: analysis.height, uprightToAnalysis: [analysis.width / upright.width, 0, 0, 0, analysis.height / upright.height, 0, 0, 0, 1], preprocessingId: createHash('sha256').update('studio-rgb-white-srgb-u8-no-upscale-v1').digest('hex'), previewId: output.artifacts.get('preview')!.id, thumbnailId: output.artifacts.get('thumbnail')!.id };
      return { prepared, generation: uses(attempt, [...output.artifacts.values()], attempt.permits, prepared), rgbArtifactId: output.artifacts.get('rgb')!.id };
    },
    async render(attempt, prepared, targets, signal) {
      basis(attempt, prepared);
      if (targets.length > 64) throw new StudioError(422, 'crop_preview_limit');
      const permit = attempt.permits.find(p => p.purpose === 'crop_review'); if (!permit) throw new StudioError(403, 'purpose_not_authorized');
      const expected = new Map<string, ExpectedOutput>(), batches = targets.map(target => {
        if (target.purpose !== 'crop_review' || target.generation !== permit.generation || !Number.isSafeInteger(target.reviewRevision) || target.reviewRevision < 1 || ![target.reviewId, target.cropId].every(id => /^[a-f0-9-]{36}$/.test(id)) || expected.has(target.cropId)) throw new StudioError(422, 'invalid_render_target');
        const box = rasterCrop(validateRect(target.box, { width: prepared.uprightWidth, height: prepared.uprightHeight }), { width: prepared.uprightWidth, height: prepared.uprightHeight });
        expected.set(target.cropId, { id: randomUUID(), kind: 'crop_preview', ...dimensions(box.width, box.height, 512) }); return { id: target.cropId, box: target.box };
      });
      const outputs = Object.fromEntries([...expected].map(([role, value]) => [role, value.id]));
      return deps.originals.withRetainedInput(attempt.entryId, { kind: 'analysis', id: attempt.id }, async source => {
        if (source.sha256 !== prepared.sourceSha256) throw new StudioError(409, 'prepared_image_conflict');
        const output = await runAnalysisStage(deps, attempt, { kind: 'render', sourcePinId: source.pinId, fingerprint: attempt.fingerprint, remainingMs: 15_000, payload: { outputs, uprightWidth: prepared.uprightWidth, uprightHeight: prepared.uprightHeight, orientation: prepared.orientation } }, batches, expected, signal);
        current(attempt);
        return { artifacts: [...output.artifacts.values()], cropArtifacts: targets.map(target => ({ cropId: target.cropId, artifactId: output.artifacts.get(target.cropId)!.id })), uses: targets.flatMap(target => uses(attempt, [output.artifacts.get(target.cropId)!], [permit], prepared, target.reviewId, target.reviewRevision).uses) };
      });
    },
    async raster(attempt, prepared, baseMask, edits, signal) {
      basis(attempt, prepared);
      const permit = attempt.permits.find(p => p.purpose === 'exclusion_review'); if (!permit) throw new StudioError(403, 'purpose_not_authorized');
      if (edits.entryId !== attempt.entryId || edits.preparedId !== prepared.id) throw new StudioError(409, 'mask_draft_conflict');
      if (edits.operations.length > 1024 || edits.operations.reduce((n, op) => n + maskPointCount(op), 0) > 32_768) throw new StudioError(422, 'mask_edit_limit');
      for (const op of edits.operations) validateMaskOperations([op], { width: prepared.uprightWidth, height: prepared.uprightHeight });
      const maskKind = baseMask?.kind === 'mask_work' && edits.operations.length === 0 ? 'auto_mask' : 'effective_mask';
      if (baseMask && (!['mask_work', 'auto_mask', 'effective_mask'].includes(baseMask.kind) || baseMask.width !== prepared.analysisWidth || baseMask.height !== prepared.analysisHeight)) throw new StudioError(409, 'mask_basis_conflict');
      const expected = new Map<string, ExpectedOutput>([['mask', { id: randomUUID(), kind: maskKind, width: prepared.analysisWidth, height: prepared.analysisHeight }]]);
      const execute = async (pinId: string | null, inputEncoding: Artifact['encoding'] | null): Promise<StagedGeneration> => {
        const output = await runAnalysisStage(deps, attempt, { kind: 'raster', inputPinId: pinId, fingerprint: attempt.fingerprint, remainingMs: 20_000, payload: { outputs: { mask: expected.get('mask')!.id }, maskKind, width: prepared.analysisWidth, height: prepared.analysisHeight, uprightWidth: prepared.uprightWidth, uprightHeight: prepared.uprightHeight, inputEncoding } }, edits.operations, expected, signal);
        return uses(attempt, [...output.artifacts.values()], [permit], prepared);
      };
      return baseMask ? deps.derived.withInput(baseMask.id, { jobId: attempt.jobId, attemptId: attempt.id, entryId: attempt.entryId }, 'exclusion_review', input => execute(input.pinId, input.encoding)) : execute(null, null);
    },
  };
}
