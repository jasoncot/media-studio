// Read models for the studio setup wizard (US-100).
import type { AnalysisCounts, AnalysisState, Purpose } from './analysisDtos';
export interface NamedRecord { id: string; name: string; createdAt: number }
export interface NamedRecordPage { items: NamedRecord[]; nextAfter: number | null }

export type BatchUploadState = 'allocating' | 'uploading' | 'verifying' | 'bytes_verified' | 'rejected' | 'failed' | 'deleting' | 'cancelled' | 'expired' | 'retired';
export type BatchImportState = 'queued' | 'hashing' | 'inventory' | 'waiting_capacity' | 'streaming' | 'validating' | 'publishing' | 'interrupted' | 'cancel_requested' | 'completed' | 'completed_with_issues' | 'rejected' | 'cancelled' | 'withdrawn';
/** Whole-batch analysis progress: entries from the first run, finished images summed over the continuation chain. */
export interface AnalysisTotals { entries: number; proposed: number; incomplete: number; failed: number }
export interface ImportProgress {
  discovered: number; total: number | null; checked: number; validated: number; ignored: number; rejected: number;
}
export interface BatchSummary {
  submissionId: string; seq: number; name: string; createdAt: number; declaredBytes: number;
  photographer: { id: string; name: string }; project: { id: string; name: string };
  upload: { uploadPath: string; state: BatchUploadState; committedBytes: number; failureCode: string | null; actualSha256: string | null } | null;
  import: { id: string; state: BatchImportState; reasonCode: string | null; progress?: ImportProgress; importedImages: number; rejected: number; ignored: number; reportRevision: number; acknowledgementPending: boolean } | null;
  /** Active pilot purposes for this submission, sorted. */
  purposes: Purpose[];
  /** The newest analysis-kind job for this submission; counts are that run's own, totals cover it and every run it continued. */
  analysis: { jobId: string; state: AnalysisState; reasonCode: string | null; counts: AnalysisCounts; totals: AnalysisTotals; parentContinuationId: string | null } | null;
  withdrawn: boolean;
}
export interface BatchPage { items: BatchSummary[]; nextAfter: number | null }
