import { describe, expect, it } from 'vitest';
import { validateVisionResult } from '../visionResults';
import type { PreparedImage } from '../../../shared/analysisDtos';

const prepared = { uprightWidth: 100, uprightHeight: 50 } as PreparedImage;
const id = '10000000-0000-4000-8000-000000000001';
const region = { id, runId: id, ordinal: 0, box: { x: 1, y: 1, width: 8, height: 8 }, score: 0.8 };
const result = { faceRegions: [region], personRegions: [], maskWorkArtifactId: null, completeness: 'proposed', reasonCodes: [] };
describe('untrusted vision result validation', () => {
  it('validatesFiniteUprightRegionsAndProposalLimits', () => {
    expect(validateVisionResult(result, prepared)).toEqual(result);
    for (const change of [{ score: NaN }, { box: { x: 100, y: 0, width: 1, height: 1 } }, { ordinal: -1 }]) expect(() => validateVisionResult({ ...result, faceRegions: [{ ...region, ...change }] }, prepared)).toThrow('invalid_vision_result');
    expect(() => validateVisionResult({ ...result, faceRegions: Array.from({ length: 257 }, () => region) }, prepared)).toThrow('invalid_vision_result');
  });
  it('failedSegmentationDoesNotBecomeAnEmptySuccess', () => {
    expect(() => validateVisionResult({ ...result, reasonCodes: ['segmentation_failed'] }, prepared)).toThrow('invalid_vision_result');
    expect(() => validateVisionResult({ ...result, completeness: 'incomplete', reasonCodes: ['segmentation_failed'], maskWorkArtifactId: id }, prepared)).toThrow('invalid_vision_result');
    expect(validateVisionResult({ ...result, completeness: 'incomplete', reasonCodes: ['segmentation_failed'] }, prepared).maskWorkArtifactId).toBeNull();
  });
});
