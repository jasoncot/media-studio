import type { BatchSummaries } from '../batches/batchSummaries';
import { StudioError } from '../errors';
import { requireUuid } from '../submissions/validation';
import type { OperatorRoutes } from './operatorRoutes';
import { sendOperatorJson } from './operatorRoutes';

export const DEFAULT_BATCH_PAGE = 50;

export function createBatchRoutes(summaries: BatchSummaries): OperatorRoutes {
  return {
    handle(request, response) {
      if (request.method !== 'GET') return Promise.resolve(false);
      const url = new URL(request.url ?? '/', 'http://studio.invalid');
      if (url.pathname === '/api/v1/batches') {
        const after = Number(url.searchParams.get('after') ?? 0), limit = Number(url.searchParams.get('limit') ?? DEFAULT_BATCH_PAGE);
        sendOperatorJson(response, 200, summaries.list(after, limit));
        return Promise.resolve(true);
      }
      const one = /^\/api\/v1\/batches\/([^/]+)$/.exec(url.pathname);
      if (!one) return Promise.resolve(false);
      requireUuid(one[1], 'invalid_submission_id');
      const batch = summaries.get(one[1]);
      if (!batch) throw new StudioError(404, 'submission_not_found');
      sendOperatorJson(response, 200, { batch });
      return Promise.resolve(true);
    },
  };
}
