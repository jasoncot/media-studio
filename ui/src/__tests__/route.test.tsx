import { describe, expect, it } from 'vitest';
import { parseRoute, routeHash } from '../route';
import type { Route } from '../route';

const id = '10000000-0000-4000-8000-000000000001';
describe('hash routes', () => {
  it('parses every page', () => {
    for (const hash of ['', '#', '#/', '#/unknown', '#/batches']) expect(parseRoute(hash)).toEqual({ page: 'batches' });
    expect(parseRoute('#/batches/new')).toEqual({ page: 'batch', submissionId: null });
    expect(parseRoute(`#/batches/${id}`)).toEqual({ page: 'batch', submissionId: id });
    expect(parseRoute('#/batches/not-a-uuid')).toEqual({ page: 'batch', submissionId: null });
    expect(parseRoute('#/review')).toEqual({ page: 'review', submissionId: null });
    expect(parseRoute(`#/review?submission=${id}`)).toEqual({ page: 'review', submissionId: id });
    expect(parseRoute('#/review?submission=abc')).toEqual({ page: 'review', submissionId: null });
    expect(parseRoute('#/status')).toEqual({ page: 'status' });
  });
  it('round-trips hashes', () => {
    const routes: Route[] = [{ page: 'batches' }, { page: 'batch', submissionId: null }, { page: 'batch', submissionId: id }, { page: 'review', submissionId: null }, { page: 'review', submissionId: id }, { page: 'status' }];
    for (const route of routes) expect(parseRoute(routeHash(route))).toEqual(route);
  });
});
