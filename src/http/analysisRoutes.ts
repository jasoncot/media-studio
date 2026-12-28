import type { IncomingMessage } from 'node:http';
import type { Purpose, AnalysisRequest, EntryFilter, CropReviewInput, ExclusionReviewInput } from '../../shared/analysisDtos';
import { StudioError } from '../errors';
import type { AnalysisService, AnalysisReports, RegionReview, MaskDrafts } from '../analysis/analysisTypes';
import type { PilotAuthorizations } from '../analysis/analysisTypes';
import type { ImportLifecycle } from '../imports/importLifecycle';
import type { AnalysisLifecycle } from '../analysis/analysisLifecycle';
import type { PilotGrantInput, RevocationInput } from '../../shared/analysisDtos';
import { requireUuid } from '../submissions/validation';
import { operatorBody, operatorPage, sendOperatorJson } from './operatorRoutes';
import type { OperatorRoutes } from './operatorRoutes';
import type { createGroupingEligibility } from '../analysis/grouping/groupingEligibility';
import type { createGroupingPairReviews, FaceKey, PairDecision } from '../analysis/grouping/groupingPairReviews';
import type {createRecognitionQueue} from '../analysis/grouping/recognitionQueue';

function purpose(value: string | null): Purpose {
  if (value === 'crop_review' || value === 'exclusion_review') return value;
  throw new StudioError(400, 'invalid_purpose');
}
function analysisRequest(value: unknown): AnalysisRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new StudioError(400, 'invalid_analysis_request');
  const row = value as Record<string, unknown>;
  if (Object.keys(row).length !== 4 || Object.keys(row).some(key => !['submissionId', 'entryIds', 'purposes', 'mode'].includes(key)) || typeof row.submissionId !== 'string' || !Array.isArray(row.purposes) || row.purposes.length < 1 || row.purposes.length > 2 || row.purposes.some(item => item !== 'crop_review' && item !== 'exclusion_review') || new Set(row.purposes).size !== row.purposes.length || (row.mode !== 'automatic' && row.mode !== 'manual') || (row.entryIds !== null && (!Array.isArray(row.entryIds) || row.entryIds.some(id => typeof id !== 'string')))) throw new StudioError(400, 'invalid_analysis_request');
  requireUuid(row.submissionId, 'invalid_submission_id');
  if (Array.isArray(row.entryIds)) for (const id of row.entryIds) requireUuid(id as string, 'invalid_entry_id');
  return row as unknown as AnalysisRequest;
}
function filterFrom(url: URL): EntryFilter {
  const filter: EntryFilter = {};
  const queue = url.searchParams.get("queue");
  if (queue !== null) filter.queue = queue as EntryFilter["queue"];
  const search = url.searchParams.get("search");
  if (search !== null) filter.search = search;
  for (const key of ['submissionId', 'projectId', 'photographerId', 'profileRef'] as const) {
    const value = url.searchParams.get(key); if (value !== null) filter[key] = value;
  }
  const state = url.searchParams.get('reviewState'); if (state !== null) { if (state !== 'pending' && state !== 'reviewed') throw new StudioError(400, 'invalid_review_state'); filter.reviewState = state; }
  const p = url.searchParams.get('purpose'); if (p !== null) filter.purpose = purpose(p);
  return filter;
}

export function createAnalysisRoutes(deps: { analysis: AnalysisService; authorizations: PilotAuthorizations; lifecycle: Pick<ImportLifecycle, 'withdraw'> & Pick<AnalysisLifecycle, 'revoke' | 'deleteRun'>; reviews: RegionReview; reports: AnalysisReports; drafts: MaskDrafts; grouping?: ReturnType<typeof createGroupingEligibility>; pairs?: ReturnType<typeof createGroupingPairReviews>;recognitionQueue?:Pick<ReturnType<typeof createRecognitionQueue>,'wake'|'invalidate'> }): OperatorRoutes {
  const { analysis, authorizations, lifecycle, reviews, reports, drafts, grouping, pairs,recognitionQueue } = deps;
  return { async handle(request: IncomingMessage, response, signal) {
    const url = new URL(request.url ?? '/', 'http://studio.invalid'), path = url.pathname, method = request.method ?? 'GET';
    const key = request.headers['idempotency-key']?.toString() ?? '';
    if (path === '/api/v1/analysis/grouping/submission-grants' && method === 'POST') {
      if (!grouping) throw new StudioError(503, 'grouping_unavailable');
      const body = await operatorBody(request, signal, ['submissionId','evidenceRef','scope']);
      if (body.scope !== 'all_visible_faces') throw new StudioError(400, 'invalid_grouping_scope');
      const result=grouping.grantSubmission(body.submissionId as string, body.evidenceRef as string, key);
      recognitionQueue?.wake();sendOperatorJson(response, 201,result); return true;
    }
    if (path === '/api/v1/analysis/grouping/pairs/next' && method === 'GET') {
      if (!pairs) throw new StudioError(503, 'grouping_unavailable');
      sendOperatorJson(response, 200, { pair: pairs.next(reports) }); return true;
    }
    if (path === '/api/v1/analysis/grouping/pairs' && method === 'POST') {
      if (!pairs) throw new StudioError(503, 'grouping_unavailable');
      const body = await operatorBody(request, signal, ['first','second','decision']);
      for (const face of [body.first, body.second]) {
        if (!face || typeof face !== 'object' || Array.isArray(face) || Object.keys(face).sort().join(',') !== 'cropId,entryId,grantId,regionId,reviewId' ||
          ['entryId','regionId','reviewId','cropId','grantId'].some(key => typeof (face as Record<string,unknown>)[key] !== 'string')) throw new StudioError(400, 'invalid_face_pair');
      }
      sendOperatorJson(response, 201, pairs.record(body.first as FaceKey, body.second as FaceKey, body.decision as PairDecision, key)); return true;
    }
    const groupingGrant = /^\/api\/v1\/analysis\/entries\/([^/]+)\/grouping-grant$/.exec(path);
    if (groupingGrant && method === 'POST') { if (!grouping) throw new StudioError(503, 'grouping_unavailable'); const body = await operatorBody(request, signal, ['evidenceRef','scope']); const result=grouping.grant(groupingGrant[1], body.evidenceRef as string, body.scope as 'selected_faces' | 'all_visible_faces', key);recognitionQueue?.wake();sendOperatorJson(response, 201,result); return true; }
    const groupingRevoke = /^\/api\/v1\/analysis\/entries\/([^/]+)\/grouping-grant\/revocations$/.exec(path);
    if (groupingRevoke && method === 'POST') { if (!grouping) throw new StudioError(503, 'grouping_unavailable'); await operatorBody(request, signal, []); const result=grouping.revoke(groupingRevoke[1], key);await recognitionQueue?.invalidate(groupingRevoke[1]);sendOperatorJson(response, 202,result); return true; }
    const groupingFace = /^\/api\/v1\/analysis\/entries\/([^/]+)\/grouping-faces\/([^/]+)\/eligibility$/.exec(path);
    if (groupingFace && method === 'POST') { if (!grouping) throw new StudioError(503, 'grouping_unavailable'); const body = await operatorBody(request, signal, ['runId','state','evidenceRef']); const result=grouping.mark(groupingFace[1], body.runId as string, groupingFace[2], body.state as 'eligible' | 'ineligible', body.evidenceRef as string, key);await recognitionQueue?.invalidate(groupingFace[1]);sendOperatorJson(response, 201,result); return true; }
    if(path==='/api/v1/analysis/grants'&&method==='GET'){const page=operatorPage(url);sendOperatorJson(response,200,authorizations.list(url.searchParams.get('submissionId')??'',page.after,page.limit));return true;}
    const remove = /^\/api\/v1\/analysis\/entries\/([^/]+)\/runs\/([^/]+)$/.exec(path);
    if (remove && method === 'DELETE') { await operatorBody(request,signal,[]);sendOperatorJson(response,202,await lifecycle.deleteRun(remove[1],remove[2],purpose(url.searchParams.get('purpose')),key));return true; }
    if (path === '/api/v1/analysis/grants' && method === 'POST') { const body = await operatorBody(request,signal,['submissionId','entryIds','purposes','evidenceRef','materialKind','expiresAt']); sendOperatorJson(response,201,authorizations.grant(body as unknown as PilotGrantInput,key)); return true; }
    const revoke = /^\/api\/v1\/analysis\/grants\/([^/]+)\/revocations$/.exec(path);
    if (revoke && method === 'POST') { const body = await operatorBody(request,signal,['expectedRevision','purposes','entryIds']); sendOperatorJson(response,202,await lifecycle.revoke(revoke[1],body as unknown as RevocationInput,key)); return true; }
    if (path === '/api/v1/analysis/capacity' && method === 'GET') { sendOperatorJson(response, 200, await analysis.capacity()); return true; }
    if (path === '/api/v1/analysis/entries' && method === 'GET') { const page = operatorPage(url); sendOperatorJson(response, 200, reports.entries(filterFrom(url), page.after, page.limit)); return true; }
    const entry = /^\/api\/v1\/analysis\/entries\/([^/]+)(?:\/(crop-review|exclusion-review|mask-drafts))?$/.exec(path);
    if (entry) {
      requireUuid(entry[1], 'invalid_entry_id');
      if (!entry[2] && method === 'GET') { sendOperatorJson(response, 200, reports.entry(entry[1], purpose(url.searchParams.get('purpose')))); return true; }
      if (entry[2] === 'crop-review' && method === 'PUT') { const body = await operatorBody(request, signal, ['expectedRevision', 'preparedId', 'basisRunId', 'changes']); const result=reviews.saveCrops(entry[1], body as unknown as CropReviewInput, key);await recognitionQueue?.invalidate(entry[1]);sendOperatorJson(response, 200,result); return true; }
      if (entry[2] === 'exclusion-review' && method === 'PUT') { const body = await operatorBody(request, signal, ['expectedRevision', 'preparedId', 'basisRunId', 'draftId', 'decision', 'acknowledgeFullImage']); sendOperatorJson(response, 200, reviews.saveExclusions(entry[1], body as unknown as ExclusionReviewInput, key)); return true; }
      if (entry[2] === 'mask-drafts' && method === 'POST') { const body = await operatorBody(request, signal, ['preparedId', 'basisRunId', 'baseReviewRevision']); sendOperatorJson(response, 201, drafts.create(entry[1], body as never, key)); return true; }
    }
    const draftChunk = /^\/api\/v1\/analysis\/mask-drafts\/([^/]+)\/chunks\/([0-9]+)$/.exec(path);
    if (draftChunk && method === 'PUT') { requireUuid(draftChunk[1], 'invalid_draft_id'); const body = await operatorBody(request, signal, ['operations']); sendOperatorJson(response, 200, drafts.append(draftChunk[1], Number(draftChunk[2]), body.operations, key)); return true; }
    const render = /^\/api\/v1\/analysis\/entries\/([^/]+)\/render$/.exec(path);
    if (render && method === 'POST') { const body = await operatorBody(request, signal, ['purpose', 'expectedRevision']); const p = purpose(String(body.purpose)); authorizations.requirePermit(render[1], p); sendOperatorJson(response, 202, await reviews.retryRender(render[1], p, Number(body.expectedRevision), key)); return true; }
    const job = /^\/api\/v1\/analysis\/jobs\/([^/]+)(?:\/(retry|cancel|continue|restart-remaining))?$/.exec(path);
    if (job) {
      requireUuid(job[1], 'invalid_job_id');
      if (!job[2] && method === 'GET') { const page=operatorPage(url); const value = reports.job(job[1],page.after,page.limit); if (!value) throw new StudioError(404, 'analysis_job_not_found'); sendOperatorJson(response, 200, { job: value }); return true; }
      if (job[2] && method === 'POST') { await operatorBody(request, signal, []); const result = job[2] === 'retry' ? await analysis.retry(job[1], key) : job[2] === 'cancel' ? await analysis.cancel(job[1], key) : job[2]==='restart-remaining'?await analysis.continue(job[1],key,true):await analysis.continue(job[1], key); sendOperatorJson(response, 202, { job: result }); return true; }
    }
    const start = /^\/api\/v1\/submissions\/([^/]+)\/analysis$/.exec(path);
    if (start && method === 'POST') { requireUuid(start[1], 'invalid_submission_id'); const body = await operatorBody(request, signal, ['entryIds', 'purposes', 'mode']); const result = await analysis.start(analysisRequest({ ...body, submissionId: start[1] }), key); sendOperatorJson(response, result.replayed ? 200 : 202, { job: result }); return true; }
    const withdraw = /^\/api\/v1\/submissions\/([^/]+)\/media-withdrawals$/.exec(path);
    if (withdraw && method === 'POST') { requireUuid(withdraw[1], 'invalid_submission_id'); await operatorBody(request, signal, []); sendOperatorJson(response, 202, await lifecycle.withdraw(withdraw[1], key)); return true; }
    return false;
  } };
}
