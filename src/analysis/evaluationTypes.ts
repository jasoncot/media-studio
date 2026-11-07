import type { Purpose } from '../../shared/analysisDtos';
import type { Rect } from '../../shared/geometryTypes';

export interface ScoredDetection { id: string; box: Rect; score: number }
export interface DetectionMetrics { truePositives: number; falsePositives: number; falseNegatives: number; precision: number | null; recall: number | null; matches: Array<{predictionId: string; truthIndex: number; iou: number}> }
export interface MaskMetrics { truePositivePixels: number; falsePositivePixels: number; falseNegativePixels: number; trueNegativePixels: number; iou: number | null; recall: number | null; precision: number | null }
export interface EvaluationPermit { purpose: Purpose; generation: number; grantId: string }
export interface MaskAnnotation { file: string; sha256: string; width: number; height: number }
export interface EvaluationSample { entryId: string; submissionId: string; permits: EvaluationPermit[]; faces: Rect[] | null; people: Rect[] | null; mask: MaskAnnotation | null; strata: Partial<Record<'pose'|'size'|'occlusion'|'costume'|'group'|'quality',string>> }
export interface EvaluationManifest { schema: 1; datasetId: string; studioId: string; split: 'technical_smoke'|'pilot_validation'; samples: EvaluationSample[] }
