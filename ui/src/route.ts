// Hash routes for the studio app (US-100). A `batch` route with a null id is a new batch.
export type Route = { page: 'batches' } | { page: 'batch'; submissionId: string | null } | { page: 'review'; submissionId: string | null } | { page: 'status' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const uuidOrNull = (value: string | null | undefined): string | null => (value && UUID.test(value) ? value : null);

export function parseRoute(hash: string): Route {
  const raw = hash.replace(/^#/, ''), queryAt = raw.indexOf('?');
  const path = queryAt < 0 ? raw : raw.slice(0, queryAt), query = new URLSearchParams(queryAt < 0 ? '' : raw.slice(queryAt + 1));
  const parts = path.split('/').filter(Boolean);
  if (parts[0] === 'batches' && parts.length === 2) return { page: 'batch', submissionId: parts[1] === 'new' ? null : uuidOrNull(parts[1]) };
  if (parts[0] === 'review' && parts.length === 1) return { page: 'review', submissionId: uuidOrNull(query.get('submission')) };
  if (parts[0] === 'status' && parts.length === 1) return { page: 'status' };
  return { page: 'batches' };
}

export function routeHash(route: Route): string {
  switch (route.page) {
    case 'batches': return '#/batches';
    case 'batch': return `#/batches/${route.submissionId ?? 'new'}`;
    case 'review': return route.submissionId ? `#/review?submission=${route.submissionId}` : '#/review';
    case 'status': return '#/status';
  }
}
