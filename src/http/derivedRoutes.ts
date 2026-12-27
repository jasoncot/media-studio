import type { IncomingMessage } from 'node:http';
import type { ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { DerivedStore } from '../derived/derivedTypes';
import type { AnalysisReports, PilotAuthorizations } from '../analysis/analysisTypes';
import type { Purpose } from '../../shared/analysisDtos';
import { StudioError } from '../errors';
import { requireUuid } from '../submissions/validation';
import type { OperatorRoutes } from './operatorRoutes';
import type { createGroupingPairReviews, FaceKey } from '../analysis/grouping/groupingPairReviews';

export interface PrivateStreams { abortEntry(entryId: string, purpose?: Purpose, generation?: number): Promise<void>; close(): Promise<void> }
interface ActiveStream { entryId: string; purpose: Purpose; generation: number; controller: AbortController; done: Promise<void>; finish(): void }
function containsReference(value: unknown, id: string, entryId: string, purpose: Purpose): boolean {
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(item => containsReference(item, id, entryId, purpose));
  const row = value as Record<string, unknown>;
  if (row.id === id && row.entryId === entryId && row.purpose === purpose) return true;
  return Object.values(row).some(item => containsReference(item, id, entryId, purpose));
}
function writeChunk(response: ServerResponse, chunk: Uint8Array, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  if (response.write(chunk)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const cleanup = (): void => { response.off('drain', drained); response.off('close', closed); signal.removeEventListener('abort', aborted); };
    const drained = (): void => { cleanup(); resolve(); };
    const closed = (): void => { cleanup(); reject(new StudioError(499, 'client_disconnected')); };
    const aborted = (): void => { cleanup(); reject(new StudioError(499, 'stream_aborted')); };
    response.once('drain', drained); response.once('close', closed); signal.addEventListener('abort', aborted, { once: true });
  });
}

export function createDerivedRoutes(deps: { derived: DerivedStore; authorizations: PilotAuthorizations; reports: AnalysisReports; pairs?: ReturnType<typeof createGroupingPairReviews> }): OperatorRoutes & { streams: PrivateStreams } {
  const { derived, authorizations, reports, pairs } = deps; const active = new Map<string, ActiveStream>();
  const streams: PrivateStreams = {
    async abortEntry(entryId, purpose, generation) { const matches = [...active.values()].filter(value => value.entryId === entryId && (!purpose || value.purpose === purpose) && (generation === undefined || value.generation === generation)); for (const stream of matches) stream.controller.abort(); await Promise.all(matches.map(stream => stream.done)); },
    async close() { const matches = [...active.values()]; for (const value of matches) value.controller.abort(); await Promise.all(matches.map(stream => stream.done)); },
  };
  return Object.assign({
    async handle(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
      const url = new URL(request.url ?? '/', 'http://studio.invalid');
      const match = /^\/api\/v1\/analysis\/entries\/([^/]+)\/media\/([^/]+)$/.exec(url.pathname);
      const faceMatch = /^\/api\/v1\/analysis\/grouping\/faces\/([^/]+)\/([^/]+)\/media$/.exec(url.pathname);
      if (!match && !faceMatch) return false;
      if (request.method !== 'GET') return false;
      const entryId = requireUuid((match ?? faceMatch)![1], 'invalid_entry_id');
      const p = faceMatch ? 'crop_review' : url.searchParams.get('purpose');
      if (p !== 'crop_review' && p !== 'exclusion_review') throw new StudioError(400, 'invalid_purpose');
      if (request.headers.range) throw new StudioError(416, 'range_not_satisfiable');
      const face: FaceKey | null = faceMatch ? {
        entryId, regionId: requireUuid(faceMatch[2], 'invalid_region_id'),
        reviewId: requireUuid(url.searchParams.get('reviewId') ?? '', 'invalid_review_id'),
        cropId: requireUuid(url.searchParams.get('cropId') ?? '', 'invalid_crop_id'),
        grantId: requireUuid(url.searchParams.get('grantId') ?? '', 'invalid_grant_id')
      } : null;
      const groupingPreview = face ? () => {
        if (!pairs) throw new StudioError(503, 'grouping_unavailable');
        return pairs.preview(face, reports);
      } : null;
      const refId = face ? groupingPreview!().id : requireUuid(match![2], 'invalid_derivative_id');
      const permit = authorizations.requirePermit(entryId, p);
      if (!face && !containsReference(reports.entry(entryId, p), refId, entryId, p)) throw new StudioError(404, 'derivative_not_found');
      const controller = new AbortController(), id = randomUUID(), abort = (): void => controller.abort();
      let finish!: () => void; const done = new Promise<void>(resolve => { finish = resolve; });
      request.once('aborted', abort); response.once('close', abort);
      active.set(id, { entryId, purpose: p, generation: permit.generation, controller, done, finish });
      try {
        await derived.withRead(refId, permit, async (reader, meta) => {
          authorizations.assertCurrent(permit); controller.signal.throwIfAborted();
          if (groupingPreview && groupingPreview().id !== refId) throw new StudioError(409, 'face_pair_stale');
          response.writeHead(200, { 'Content-Type': meta.mime, 'Content-Length': String(meta.bytes), 'Cache-Control': 'no-store, private', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox" });
          for await (const chunk of reader) {
            if (groupingPreview && groupingPreview().id !== refId) throw new StudioError(409, 'face_pair_stale');
            await writeChunk(response, chunk, controller.signal);
          }
          if (!response.destroyed) response.end();
        });
      } catch (error) { if (response.headersSent) response.destroy(); else throw error; }
      finally { request.off('aborted', abort); response.off('close', abort); active.delete(id); finish(); }
      return true;
    },
  }, { streams });
}
