import type { ReferenceRegistry } from '../declarations/declarationTypes';
import { referenceKind } from '../declarations/referenceValidation';
import { stableReference } from '../declarations/referenceValidation';
import { StudioError } from '../errors';
import { readStudioJson } from './body';
import { parseDisplayName, requireUuid } from '../submissions/validation';
import { operatorPage, sendOperatorJson } from './operatorRoutes';
import type { OperatorRoutes } from './operatorRoutes';
export function createMediaReferenceRoutes(registry: ReferenceRegistry): OperatorRoutes {
  return { async handle(request, response, signal) {
    const url = new URL(request.url ?? '/', 'http://studio.invalid'); if (url.pathname !== '/api/v1/media/references') return false;
    if (request.method === 'GET') { const page = operatorPage(url); sendOperatorJson(response, 200, registry.list(referenceKind(url.searchParams.get('kind')), page.after, page.limit)); return true; }
    if (request.method !== 'POST') return false;
    const key = requireUuid(request.headers['idempotency-key']?.toString() ?? '', 'invalid_idempotency_key');
    const value = await readStudioJson(request, signal); signal.throwIfAborted();
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !['kind', 'ref', 'name'].includes(k))) throw new StudioError(400, 'invalid_reference');
    const body = value as Record<string, unknown>; const result = registry.register(referenceKind(body.kind), { ref: stableReference(body.ref), ...(body.name === undefined ? {} : { name: parseDisplayName(body.name) }) }, key);
    sendOperatorJson(response, result.replayed ? 200 : 201, result); return true;
  } };
}
