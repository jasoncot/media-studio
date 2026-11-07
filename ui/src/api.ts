import type { AnalysisJob, AnalysisRequest, CropReviewInput, EntryAnalysisReport, EntryFilter, EntryPage, ExclusionReviewInput, MaskDraftInput, MaskOperation, Purpose, ReviewReceipt } from '../../shared/analysisDtos';
import type { ReviewApi } from './types';

export class ReviewApiError extends Error { constructor(public readonly status: number, public readonly code: string) { super(code); } }
export function createReviewApi(getCredential: () => string | null): ReviewApi {
  async function request<T>(path: string, signal?: AbortSignal, method = 'GET', body?: unknown, key: string = crypto.randomUUID()): Promise<T> {
    const credential = getCredential(); if (!credential) throw new ReviewApiError(401, 'authentication_required');
    const response = await fetch(path, { method, signal, headers: { Authorization: `Bearer ${credential}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json', 'Idempotency-Key': key }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    if (!response.ok) { let code = 'request_failed'; try { const data = await response.json() as { error?: unknown }; if (typeof data.error === 'string') code = data.error; } catch { /* Keep the bounded generic code. */ } throw new ReviewApiError(response.status, code); }
    return response.json() as Promise<T>;
  }
  return {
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
