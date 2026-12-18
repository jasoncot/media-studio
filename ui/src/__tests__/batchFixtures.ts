import { vi } from 'vitest';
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
    analysis: analysis === undefined || analysis === null ? null : withTotals({ jobId: 'job', state: 'processing', reasonCode: null, counts, parentContinuationId: null, ...analysis }),
  };
}
// Unless a test gives totals, the batch has had one run, so its totals are that run's counts.
type AnalysisPart = Omit<NonNullable<BatchSummary['analysis']>, 'totals'> & { totals?: NonNullable<BatchSummary['analysis']>['totals'] };
function withTotals(part: AnalysisPart): NonNullable<BatchSummary['analysis']> {
  const { entries, proposed, incomplete, failed } = part.counts;
  return { ...part, totals: part.totals ?? { entries, proposed, incomplete, failed } };
}
export const verified = { state: 'bytes_verified' as const, committedBytes: 1_000_000_000 };

// A fake studio server: the first matching handler answers; photographer and project lists have defaults.
export interface Call { method: string; path: string; key: string | undefined; body: unknown }
export type Handler = [method: string, path: string | RegExp, reply: (call: Call, index: number) => Response | Error | Promise<Response>];
export const json = (value: unknown, status = 200, headers: Record<string, string> = {}): Response => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json', ...headers } });
export function serve(handlers: Handler[]): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', vi.fn((path: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET', headers = (init.headers ?? {}) as Record<string, string>;
    const call: Call = { method, path, key: headers['Idempotency-Key'], body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body };
    calls.push(call);
    const lists: Record<string, unknown> = { '/api/v1/photographers': { items: [{ id: PHOTOGRAPHER_ID, name: 'Jane', createdAt: 1 }], nextAfter: null }, '/api/v1/projects': { items: [{ id: PROJECT_ID, name: 'Rooftop', createdAt: 1 }], nextAfter: null } };
    for (const [verb, pattern, reply] of handlers) {
      if (verb !== method || !(typeof pattern === 'string' ? path === pattern : pattern.test(path))) continue;
      const result = reply(call, calls.filter(other => other.method === verb && (typeof pattern === 'string' ? other.path === pattern : pattern.test(other.path))).length - 1);
      return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
    }
    const list = Object.entries(lists).find(([prefix]) => path.startsWith(prefix + '?'));
    return Promise.resolve(json(list ? list[1] : { items: [], nextAfter: null }));
  }));
  return calls;
}
export const posts = (calls: Call[], path: string): Call[] => calls.filter(call => call.method === 'POST' && call.path === path);
