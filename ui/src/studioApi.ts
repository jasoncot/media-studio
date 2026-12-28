import type { AnalysisEntryOutcome, AnalysisJob, Capability, GrantReceipt, ImageWorkerCapacity, Purpose } from '../../shared/analysisDtos';
import type { BatchPage, BatchSummary, BatchUploadState, NamedRecord, NamedRecordPage } from '../../shared/batchDtos';
import { createRequest, ReviewApiError } from './request';

// Client for the setup wizard (US-100). Every mutation takes its Idempotency-Key from the caller,
// so a retried click reuses the key and the server replays instead of creating a duplicate.
export interface ImportEntryItem { id: string; ordinal: number; displayPath: string | null; kind: string; outcome: string; reasonCode: string | null }
export type AnalysisStage = 'prepare' | 'face' | 'person' | 'segment' | 'render';
export const ANALYSIS_STAGES: readonly AnalysisStage[] = ['prepare', 'face', 'person', 'segment', 'render'];
export interface StudioStatus {
  /** /healthz returned 200. */
  healthy: boolean;
  /** Each part is null when its request failed. */
  intake: { limitBytes: number; availableBytes: number } | null;
  imports: Capability | null;
  analysis: Record<AnalysisStage, Capability> | null;
  imageWorkers?:{active:number;limit:number};
}
export interface StudioApi {
  photographers(after?: number, signal?: AbortSignal): Promise<NamedRecordPage>;
  projects(after?: number, signal?: AbortSignal): Promise<NamedRecordPage>;
  createPhotographer(name: string, key: string): Promise<NamedRecord>;
  createProject(name: string, key: string): Promise<NamedRecord>;
  createSubmission(input: { projectId: string; photographerId: string; name: string; declaredBytes: number }, key: string): Promise<{ submission: { id: string } }>;
  allocateUpload(submissionId: string, key: string): Promise<{ upload: { uploadPath: string; committedBytes: number; state: BatchUploadState } }>;
  cancelUpload(submissionId: string): Promise<void>;
  batches(after?: number, signal?: AbortSignal): Promise<BatchPage>;
  batch(submissionId: string, signal?: AbortSignal): Promise<BatchSummary>;
  startImport(submissionId: string, manifest: boolean, key: string): Promise<unknown>;
  importEntries(importId: string, after?: number, signal?: AbortSignal): Promise<{ items: ImportEntryItem[]; nextAfter: number | null }>;
  acknowledgeImport(importId: string, expectedReportRevision: number, key: string): Promise<unknown>;
  retryImport(importId: string, key: string): Promise<unknown>;
  grant(submissionId: string, purposes: Purpose[], evidenceRef: string, key: string): Promise<GrantReceipt>;
  startAnalysis(submissionId: string, purposes: Purpose[], key: string): Promise<AnalysisJob>;
  job(jobId: string, signal?: AbortSignal): Promise<AnalysisJob>;
  /** One page (up to 100) of a run's per-image outcomes, and the run it continued. */
  outcomes(jobId: string, after: number, signal?: AbortSignal): Promise<{ parentContinuationId: string | null; outcomes: AnalysisEntryOutcome[]; nextAfter: number | null }>;
  continueJob(jobId: string, key: string, currentRuntime?:boolean): Promise<AnalysisJob>;
  retryJob(jobId: string, key: string): Promise<AnalysisJob>;
  cancelJob(jobId: string, key: string): Promise<AnalysisJob>;
  status(signal?: AbortSignal): Promise<StudioStatus>;
}

const id = (value: string): string => encodeURIComponent(value);
const authFailure = (error: unknown): boolean => error instanceof ReviewApiError && (error.status === 401 || error.status === 403);

export function createStudioApi(getCredential: () => string | null): StudioApi {
  const request = createRequest(getCredential);
  const named = (kind: 'photographers' | 'projects', after = 0, signal?: AbortSignal): Promise<NamedRecordPage> => request(`/api/v1/${kind}?after=${after}&limit=100`, signal);
  const jobAction = async (jobId: string, action: 'continue' | 'retry' | 'cancel' | 'restart-remaining', key: string): Promise<AnalysisJob> => (await request<{ job: AnalysisJob }>(`/api/v1/analysis/jobs/${id(jobId)}/${action}`, undefined, 'POST', {}, key)).job;
  // A part that fails is reported as null, except a lost credential, which the caller must see.
  const part = async <T>(load: Promise<T>): Promise<T | null> => { try { return await load; } catch (error) { if (authFailure(error)) throw error; return null; } };
  return {
    photographers: (after, signal) => named('photographers', after, signal),
    projects: (after, signal) => named('projects', after, signal),
    async createPhotographer(name, key) { return (await request<{ photographer: NamedRecord }>('/api/v1/photographers', undefined, 'POST', { name }, key)).photographer; },
    async createProject(name, key) { return (await request<{ project: NamedRecord }>('/api/v1/projects', undefined, 'POST', { name }, key)).project; },
    createSubmission: (input, key) => request('/api/v1/submissions', undefined, 'POST', input, key),
    allocateUpload: (submissionId, key) => request(`/api/v1/submissions/${id(submissionId)}/upload`, undefined, 'PUT', {}, key),
    cancelUpload: submissionId => request<void>(`/api/v1/submissions/${id(submissionId)}/upload`, undefined, 'DELETE'),
    batches: (after = 0, signal) => request(`/api/v1/batches?after=${after}&limit=50`, signal),
    async batch(submissionId, signal) { return (await request<{ batch: BatchSummary }>(`/api/v1/batches/${id(submissionId)}`, signal)).batch; },
    startImport: (submissionId, manifest, key) => request(`/api/v1/submissions/${id(submissionId)}/import`, undefined, 'POST', { settings: { manifestPath: manifest ? 'manifest.csv' : null, defaults: { profileRef: null, permissionRef: null }, folders: [] } }, key),
    async importEntries(importId, after = 0, signal) {
      const page = await request<{ items: ImportEntryItem[]; nextAfter: number | null }>(`/api/v1/imports/${id(importId)}/entries?after=${after}&limit=100`, signal);
      return { items: page.items.map(({ id: entryId, ordinal, displayPath, kind, outcome, reasonCode }) => ({ id: entryId, ordinal, displayPath, kind, outcome, reasonCode })), nextAfter: page.nextAfter };
    },
    acknowledgeImport: (importId, expectedReportRevision, key) => request(`/api/v1/imports/${id(importId)}/acknowledgements`, undefined, 'POST', { expectedReportRevision }, key),
    retryImport: (importId, key) => request(`/api/v1/imports/${id(importId)}/retry`, undefined, 'POST', {}, key),
    grant: (submissionId, purposes, evidenceRef, key) => request('/api/v1/analysis/grants', undefined, 'POST', { submissionId, entryIds: null, purposes, evidenceRef, materialKind: 'authorized_pilot', expiresAt: null }, key),
    async startAnalysis(submissionId, purposes, key) { return (await request<{ job: AnalysisJob }>(`/api/v1/submissions/${id(submissionId)}/analysis`, undefined, 'POST', { entryIds: null, purposes, mode: 'automatic' }, key)).job; },
    async job(jobId, signal) { return (await request<{ job: AnalysisJob }>(`/api/v1/analysis/jobs/${id(jobId)}?after=0&limit=1`, signal)).job; },
    async outcomes(jobId, after, signal) {
      const job = (await request<{ job: AnalysisJob }>(`/api/v1/analysis/jobs/${id(jobId)}?after=${after}&limit=100`, signal)).job;
      return { parentContinuationId: job.parentContinuationId, outcomes: job.outcomes ?? [], nextAfter: job.nextOutcomeAfter ?? null };
    },
    continueJob: (jobId, key, currentRuntime=false) => jobAction(jobId, currentRuntime?'restart-remaining':'continue', key),
    retryJob: (jobId, key) => jobAction(jobId, 'retry', key),
    cancelJob: (jobId, key) => jobAction(jobId, 'cancel', key),
    async status(signal) {
      const healthy = fetch('/healthz', { signal }).then(response => response.ok, () => false);
      const [ok, intake, imports, analysis] = await Promise.all([
        healthy,
        part(request<{ limitBytes: number; availableBytes: number }>('/api/v1/intake/capacity', signal)),
        part(request<{ workers: Capability }>('/api/v1/import-capacity', signal)),
        part(request<{ workers: { stages: Record<AnalysisStage, Capability> } }&Partial<ImageWorkerCapacity>>('/api/v1/analysis/capacity', signal)),
      ]);
      return {
        healthy: ok,
        intake: typeof intake?.availableBytes === 'number' ? { limitBytes: intake.limitBytes, availableBytes: intake.availableBytes } : null,
        imports: imports?.workers ? { available: imports.workers.available, reasonCode: imports.workers.reasonCode } : null,
        ...(typeof analysis?.concurrency==='number'&&typeof analysis.activeImages==='number'?{imageWorkers:{active:analysis.activeImages,limit:analysis.concurrency}}:{}),
        analysis: analysis?.workers?.stages ? Object.fromEntries(ANALYSIS_STAGES.map(stage => [stage, { available: analysis.workers.stages[stage]?.available ?? false, reasonCode: analysis.workers.stages[stage]?.reasonCode ?? 'analysis_stage_unknown' }])) as Record<AnalysisStage, Capability> : null,
      };
    },
  };
}
