import { randomUUID } from 'node:crypto';
import type { RegionProposal } from '../../shared/analysisDtos';
import { validateRect } from '../../shared/geometry';
import { StudioError } from '../errors';
import type { DerivedStore } from '../derived/derivedTypes';
import { runAnalysisStage } from './analysisStage';
import type { ExpectedOutput } from './analysisStage';
import { validateVisionResult } from './visionResults';
import type { AnalysisJournal, AnalysisRunner, AnalysisWorkers, DerivativeWorkers, PilotAuthorizations } from './analysisTypes';

function object(value: unknown): Record<string, unknown> { if (!value || typeof value !== 'object' || Array.isArray(value)) throw new StudioError(422, 'invalid_vision_result'); return value as Record<string, unknown>; }
export function createAnalysisWorkers(deps: { derivatives: DerivativeWorkers; runner: AnalysisRunner; journal: AnalysisJournal; derived: DerivedStore; authorizations: PilotAuthorizations }): AnalysisWorkers {
  return {
    ...deps.derivatives,
    async infer(attempt, prepared, rgbArtifactId, signal) {
      deps.journal.attempt(attempt.id); for (const permit of attempt.permits) deps.authorizations.assertCurrent(permit);
      if (prepared.entryId !== attempt.entryId) throw new StudioError(409, 'prepared_image_conflict');
      const exclusion = attempt.permits.some(p => p.purpose === 'exclusion_review'), runId = randomUUID(), outputId = randomUUID();
      return deps.derived.withInput(rgbArtifactId, { jobId: attempt.jobId, attemptId: attempt.id, entryId: attempt.entryId }, attempt.permits[0].purpose, async input => {
        if (input.kind !== 'rgb' || input.width !== prepared.analysisWidth || input.height !== prepared.analysisHeight) throw new StudioError(409, 'prepared_image_conflict');
        const expected = new Map<string, ExpectedOutput>(exclusion ? [['mask', { id: outputId, kind: 'mask_work', width: prepared.analysisWidth, height: prepared.analysisHeight, required: false }]] : []);
        const output = await runAnalysisStage(deps, attempt, { kind: 'vision', inputPinId: input.pinId, fingerprint: attempt.fingerprint, remainingMs: 60_000, payload: { width: prepared.analysisWidth, height: prepared.analysisHeight, maskOutputId: outputId } }, [], expected, signal);
        const result = object(output.result), allowed = exclusion ? ['yunet', 'person', 'segment'] : ['yunet'];
        if (JSON.stringify(result.loadedRoles) !== JSON.stringify(allowed) || !Array.isArray(result.reasonCodes) || result.maskReady !== (exclusion && result.reasonCodes.length === 0) || (output.artifacts.has('mask') !== result.maskReady)) throw new StudioError(422, 'invalid_vision_result');
        const faceRegions: RegionProposal[] = [], personRegions: RegionProposal[] = [];
        for (const frame of output.regions) {
          const payload = object(frame.payload);
          if (payload.role !== 'face' && payload.role !== 'person' || !exclusion && payload.role === 'person' || !Array.isArray(payload.regions)) throw new StudioError(422, 'invalid_vision_result');
          const target = payload.role === 'face' ? faceRegions : personRegions;
          for (const item of payload.regions as unknown[]) {
            const region = object(item), box = validateRect(region.box, { width: prepared.analysisWidth, height: prepared.analysisHeight });
            const sx = prepared.uprightWidth / prepared.analysisWidth, sy = prepared.uprightHeight / prepared.analysisHeight;
            const left = box.x * sx, top = box.y * sy, right = Math.min(prepared.uprightWidth, (box.x + box.width) * sx), bottom = Math.min(prepared.uprightHeight, (box.y + box.height) * sy);
            target.push({ id: randomUUID(), runId, ordinal: target.length, box: { x: left, y: top, width: right - left, height: bottom - top }, score: region.score as number });
          }
        }
        const value = validateVisionResult({ faceRegions, personRegions, maskWorkArtifactId: output.artifacts.get('mask')?.id ?? null, completeness: result.completeness, reasonCodes: result.reasonCodes }, prepared);
        deps.journal.attempt(attempt.id); return value;
      });
    },
  };
}
