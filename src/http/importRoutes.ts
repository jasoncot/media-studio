import { StudioError } from '../errors';
import type { StudioImportService } from '../imports/importService';
import type { ImportLifecycle } from '../imports/importLifecycle';
import type { ImportReports, ReviewService } from '../review/reviewTypes';
import type { ArchivePolicy } from '../imports/archivePolicy';
import { parseImportSettings } from '../declarations/manifestParser';
import { parseReviewInput } from '../review/reviewService';
import { requireUuid } from '../submissions/validation';
import { operatorBody, operatorPage, sendOperatorJson } from './operatorRoutes';
import type { OperatorRoutes } from './operatorRoutes';
export function createImportRoutes(deps: { imports: StudioImportService; lifecycle: ImportLifecycle; reports: ImportReports; reviews: ReviewService; policy: ArchivePolicy }): OperatorRoutes {
  const { imports, lifecycle, reports, reviews, policy } = deps;
  return { async handle(request, response, signal) {
    const url = new URL(request.url ?? '/', 'http://studio.invalid'); const path = url.pathname; const method = request.method;
    const submission = /^\/api\/v1\/submissions\/([^/]+)\/(import|media-withdrawals)$/.exec(path);
    const job = /^\/api\/v1\/imports\/([^/]+)(?:\/(entries|retry|cancel|acknowledgements))?$/.exec(path);
    const entry = /^\/api\/v1\/import-entries\/([^/]+)\/review$/.exec(path);
    const key = request.headers['idempotency-key']?.toString() ?? '';
    if (path === '/api/v1/import-capacity' && method === 'GET') { sendOperatorJson(response, 200, await imports.capacity()); return true; }
    if (submission && method === 'GET' && submission[2] === 'import') { sendOperatorJson(response, 200, { import: imports.getForSubmission(submission[1]) }); return true; }
    if (submission && method === 'POST') {
      const body = await operatorBody(request, signal, submission[2] === 'import' ? ['settings'] : []);
      if (submission[2] === 'media-withdrawals') sendOperatorJson(response, 202, await lifecycle.withdraw(submission[1], key));
      else { const result = await imports.start(submission[1], parseImportSettings(body.settings, policy), key); sendOperatorJson(response, result.replayed ? 200 : 202, result); }
      return true;
    }
    if (job && method === 'GET' && (!job[2] || job[2] === 'entries')) {
      requireUuid(job[1], 'invalid_import_id'); const summary = reports.summary(job[1]); if (!summary) throw new StudioError(404, 'import_not_found');
      const page = operatorPage(url); sendOperatorJson(response, 200, job[2] ? reports.entries(job[1], page.after, page.limit) : { import: summary }); return true;
    }
    if (job && method === 'POST' && ['retry', 'cancel', 'acknowledgements'].includes(job[2])) {
      const body = await operatorBody(request, signal, job[2] === 'acknowledgements' ? ['expectedReportRevision'] : []);
      if (job[2] === 'acknowledgements') { if (typeof body.expectedReportRevision !== 'number') throw new StudioError(400, 'invalid_report_revision'); sendOperatorJson(response, 200, reviews.acknowledge(job[1], body.expectedReportRevision, key)); }
      else sendOperatorJson(response, job[2] === 'cancel' ? 202 : 200, { import: await (job[2] === 'retry' ? imports.retry(job[1], key) : imports.cancel(job[1], key)) });
      return true;
    }
    if (entry && method === 'PUT') {
      const body = await operatorBody(request, signal, ['expectedRevision', 'disposition', 'profileRefs', 'permissionRef', 'assetRole', 'sceneRef']);
      sendOperatorJson(response, 200, reviews.review(entry[1], parseReviewInput(body), key)); return true;
    }
    return false;
  } };
}
