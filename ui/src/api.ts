import type { AnalysisJob, AnalysisRequest, CropReviewInput, EntryAnalysisReport, EntryFilter, EntryPage, ExclusionReviewInput, GroupingPairCandidate, GroupingPairDecision, MaskDraftInput, MaskOperation, Purpose, ReviewReceipt } from '../../shared/analysisDtos';
import type { ReviewApi } from './types';
import type { BatchPage, NamedRecordPage } from '../../shared/batchDtos';
import { createRequest, ReviewApiError } from './request';

export { ReviewApiError };
export function createReviewApi(getCredential: () => string | null): ReviewApi {
  const request = createRequest(getCredential);
  return {
    batches: (signal, after = 0) => request<BatchPage>(`/api/v1/batches?after=${after}&limit=50`, signal),
    projects: (signal, after = 0) => request<NamedRecordPage>(`/api/v1/projects?after=${after}&limit=100`, signal),
    photographers: (signal, after = 0) => request<NamedRecordPage>(`/api/v1/photographers?after=${after}&limit=100`, signal),
    nextGroupingPair: signal => request<{pair:GroupingPairCandidate|null}>('/api/v1/analysis/grouping/pairs/next', signal),
    recordGroupingPair: (first,second,decision:GroupingPairDecision,key) => request<{id:string;replayed:boolean}>('/api/v1/analysis/grouping/pairs', undefined, 'POST', {first,second,decision},key),
    grantGroupingSubmission: (submissionId,evidenceRef,key) => request<{granted:number;replayed:boolean}>('/api/v1/analysis/grouping/submission-grants', undefined, 'POST', {submissionId,evidenceRef,scope:'all_visible_faces'},key),
    models: (signal, after = 0) => request(`/api/v1/media/references?kind=profile&after=${after}&limit=100`, signal),
    grants:(submissionId,signal,after=0)=>request(`/api/v1/analysis/grants?${new URLSearchParams({submissionId,after:String(after),limit:'100'})}`,signal),
    grant: (input, signal) => request('/api/v1/analysis/grants', signal, 'POST', input),
    revoke: (grantId, input, signal) => request(`/api/v1/analysis/grants/${encodeURIComponent(grantId)}/revocations`, signal, 'POST', input),
    entries: (filter: EntryFilter, signal?: AbortSignal, after = 0) => { const query = new URLSearchParams({ after: String(after), limit: '100', ...Object.fromEntries(Object.entries(filter).filter(([, value]) => value !== undefined).map(([key, value]) => [key, String(value)])) }); return request<EntryPage>(`/api/v1/analysis/entries?${query}`, signal); },
    async entry(entryId, purpose, signal) { return request<EntryAnalysisReport>(`/api/v1/analysis/entries/${encodeURIComponent(entryId)}?purpose=${purpose}`, signal); },
    async start(input: AnalysisRequest, signal) { const { submissionId, ...body } = input; const result = await request<{ job: AnalysisJob }>(`/api/v1/submissions/${encodeURIComponent(submissionId)}/analysis`, signal, 'POST', body); return result.job; },
    async job(jobId, signal, after=0) { const result = await request<{ job: AnalysisJob }>(`/api/v1/analysis/jobs/${encodeURIComponent(jobId)}?after=${after}&limit=100`, signal); return result.job; },
    saveCrops: (entryId: string, input: CropReviewInput, signal?: AbortSignal, key?: string) => request<ReviewReceipt>(`/api/v1/analysis/entries/${encodeURIComponent(entryId)}/crop-review`, signal, 'PUT', input, key),
    createDraft: (entryId: string, input: MaskDraftInput, signal?: AbortSignal) => request<{ id: string }>(`/api/v1/analysis/entries/${encodeURIComponent(entryId)}/mask-drafts`, signal, 'POST', input),
    appendDraft: (draftId: string, index: number, operations: MaskOperation[], key: string, signal?: AbortSignal) => request<unknown>(`/api/v1/analysis/mask-drafts/${encodeURIComponent(draftId)}/chunks/${index}`, signal, 'PUT', { operations }, key),
    saveExclusions: (entryId: string, input: ExclusionReviewInput, signal?: AbortSignal) => request<ReviewReceipt>(`/api/v1/analysis/entries/${encodeURIComponent(entryId)}/exclusion-review`, signal, 'PUT', input),
    retryRender: (entryId: string, purpose: Purpose, expectedRevision: number, signal?: AbortSignal) => request<unknown>(`/api/v1/analysis/entries/${encodeURIComponent(entryId)}/render`, signal, 'POST', { purpose, expectedRevision }),
    reference: (kind: 'profile' | 'permission', ref: string, evidenceRef: string, signal?: AbortSignal) => request<unknown>('/api/v1/media/references', signal, 'POST', { kind, ref, name: evidenceRef }),
  };
}
