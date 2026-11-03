import type { PreparedImage, RegionProposal } from '../../shared/analysisDtos';
import { validateRect } from '../../shared/geometry';
import { StudioError } from '../errors';
import type { VisionResult } from './analysisTypes';
const reasons = ['face_failed', 'face_limit', 'person_failed', 'person_limit', 'native_person_limit', 'segmentation_failed'];
function object(value: unknown): Record<string, unknown> { if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(); return value as Record<string, unknown>; }
function uuid(value: unknown): value is string { return typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value); }
export function validateVisionResult(value: unknown, prepared: PreparedImage): VisionResult {
  try {
    const row = object(value), seen = new Set<string>(); let runId: string | null = null;
    if (Object.keys(row).some(key => !['faceRegions', 'personRegions', 'maskWorkArtifactId', 'completeness', 'reasonCodes'].includes(key))) throw new Error();
    const regions = (input: unknown): RegionProposal[] => {
      if (!Array.isArray(input) || input.length > 256) throw new Error();
      return (input as unknown[]).map((item, ordinal) => {
        const region = object(item);
        if (Object.keys(region).some(key => !['id', 'runId', 'ordinal', 'box', 'score'].includes(key)) || !uuid(region.id) || !uuid(region.runId) || seen.has(region.id) || region.ordinal !== ordinal || typeof region.score !== 'number' || !Number.isFinite(region.score) || region.score < 0 || region.score > 1 || runId !== null && runId !== region.runId) throw new Error();
        seen.add(region.id); runId = region.runId;
        return { id: region.id, runId: region.runId, ordinal, box: validateRect(region.box, { width: prepared.uprightWidth, height: prepared.uprightHeight }), score: region.score };
      });
    };
    const faceRegions = regions(row.faceRegions), personRegions = regions(row.personRegions);
    if (row.maskWorkArtifactId !== null && !uuid(row.maskWorkArtifactId) || !Array.isArray(row.reasonCodes) || row.reasonCodes.length > 16 || row.reasonCodes.some(code => typeof code !== 'string' || !reasons.includes(code)) || new Set(row.reasonCodes).size !== row.reasonCodes.length) throw new Error();
    const reasonCodes = row.reasonCodes as string[];
    const completeness = reasonCodes.length ? 'incomplete' : 'proposed';
    if (row.completeness !== completeness || reasonCodes.length && row.maskWorkArtifactId !== null || faceRegions.length === 256 && !reasonCodes.includes('face_limit') || personRegions.length === 256 && !reasonCodes.includes('person_limit')) throw new Error();
    return { faceRegions, personRegions, maskWorkArtifactId: row.maskWorkArtifactId, completeness, reasonCodes };
  } catch { throw new StudioError(422, 'invalid_vision_result'); }
}
