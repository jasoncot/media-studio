import type { BatchSummary } from '../../../shared/batchDtos';

export const BATCH_ID = '10000000-0000-4000-8000-0000000000b1';
export const OTHER_ID = '10000000-0000-4000-8000-0000000000b2';
export const PHOTOGRAPHER_ID = '10000000-0000-4000-8000-0000000000a1';
export const PROJECT_ID = '10000000-0000-4000-8000-0000000000a2';
const counts = { entries: 212, prepared: 0, proposed: 0, incomplete: 0, failed: 0, pendingReviews: 0 };
type Overrides = Omit<Partial<BatchSummary>, 'upload' | 'import' | 'analysis'> & { upload?: Partial<NonNullable<BatchSummary['upload']>> | null; import?: Partial<NonNullable<BatchSummary['import']>> | null; analysis?: Partial<NonNullable<BatchSummary['analysis']>> | null };
export function batch(overrides: Overrides = {}): BatchSummary {
  const { upload, import: job, analysis, ...rest } = overrides;
  return {
    submissionId: BATCH_ID, seq: 1, name: 'Rooftop set', createdAt: 1, declaredBytes: 1_000_000_000,
    photographer: { id: PHOTOGRAPHER_ID, name: 'Jane' }, project: { id: PROJECT_ID, name: 'Rooftop' },
    purposes: [], withdrawn: false, ...rest,
    upload: upload === undefined || upload === null ? null : { uploadPath: '/api/v1/uploads/u1', state: 'uploading', committedBytes: 0, failureCode: null, actualSha256: null, ...upload },
    import: job === undefined || job === null ? null : { id: 'imp', state: 'completed', reasonCode: null, importedImages: 212, rejected: 0, ignored: 0, reportRevision: 1, acknowledgementPending: false, ...job },
    analysis: analysis === undefined || analysis === null ? null : { jobId: 'job', state: 'processing', reasonCode: null, counts, parentContinuationId: null, ...analysis },
  };
}
export const verified = { state: 'bytes_verified' as const, committedBytes: 1_000_000_000 };
