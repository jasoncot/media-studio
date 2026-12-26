import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { registerCleanup, testSecret } from '../../__tests__/fixtures';
import { coordinatorFixture } from '../../imports/__tests__/coordinatorFixtures';
import { createUploadGuard } from '../../intake/uploadGuard';
import { createImportService } from '../../imports/importService';
import { createImportLifecycle } from '../../imports/importLifecycle';
import { createImportReports } from '../../review/importReports';
import { createReviewService } from '../../review/reviewService';
import { createReferenceRegistry } from '../../declarations/referenceRegistry';
import { createStudioApplication } from '../app';
import { createImportRoutes } from '../importRoutes';
import { createMediaReferenceRoutes } from '../mediaReferenceRoutes';
import { createUploadJournal } from '../../intake/uploadJournal';
async function fixture() {
  const f = await coordinatorFixture(); const intake = await f.open(); const guard = createUploadGuard();
  const reports = createImportReports(f.db); const references = createReferenceRegistry(f.db, f.now);
  const reviews = createReviewService({ db: f.db, references, now: f.now });
  const imports = createImportService({ ...f.deps, coordinator: f.coordinator, uploadGuard: guard });
  const lifecycle = createImportLifecycle({ ...f.deps, analysis: { withdrawSubmission: () => Promise.resolve() }, coordinator: f.coordinator, intake, reports, uploadGuard: guard }); registerCleanup(() => lifecycle.close());
  const app = createStudioApplication({ config: f.config, registry: f.registry, intake, publicRoutes: [], operatorRoutes: [createImportRoutes({ imports, lifecycle, reports, reviews, policy: f.policy }), createMediaReferenceRoutes(references)] });
  registerCleanup(() => app.close()); const address = await app.listen();
  const call = (path: string, method = 'GET', body?: unknown, key: string = randomUUID(), auth = true): Promise<Response> => fetch(new URL('/api/v1/' + path, address), { method, headers: { ...(auth ? { Authorization: 'Bearer ' + testSecret } : {}), 'Content-Type': 'application/json', 'Idempotency-Key': key }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { ...f, intake, reports, imports, lifecycle, call };
}
describe('authenticated import API', () => {
  it('retries an old time-limited batch once and reuses the first validated image', async () => {
    const f = await fixture();
    const validate = f.images.validate.bind(f.images);
    const decoded: number[] = [];
    f.images.validate = (attempt, entry, candidate, signal) => {
      decoded.push(entry.ordinal);
      if (decoded.length === 2) return Promise.reject(new Error('interrupted'));
      return validate(attempt, entry, candidate, signal);
    };
    f.coordinator.wake();
    await f.wait(['interrupted']);
    f.journal.transition(f.job.id, null, ['interrupted'], { elapsedMs:3_600_000, reasonCode:'import_time_limit' });
    const key = randomUUID();
    const retry = () => f.call('imports/' + f.job.id + '/retry', 'POST', {}, key);
    expect((await retry()).status).toBe(200);
    const finished = await f.wait(['completed_with_issues']);
    expect(finished.counts.importedImages).toBe(1);
    expect(finished.elapsedMs).toBeGreaterThanOrEqual(3_600_000);
    expect((await retry()).status).toBe(200);
    expect(decoded).toEqual([1, 2, 2]);
    expect(f.db.connection.prepare('SELECT COUNT(*) n FROM import_attempts WHERE job_id=?').get(f.job.id)?.n).toBe(2);
  });
  it('unavailable launcher rejects new jobs without acquiring a lease', async () => {
    const f = await fixture(); const submission = f.registry.createSubmission(f.input, randomUUID()).submission;
    const uploads = createUploadJournal(f.db, f.now); const upload = uploads.reserve(submission.id, f.config.intakeQuotaBytes).record;
    uploads.transition(upload.id, ['allocating'], { state: 'bytes_verified', committedBytes: upload.declaredBytes, actualSha256: 'a'.repeat(64) });
    f.runner.capabilities = () => Promise.resolve({ available: false, reasonCode: 'worker_isolation_unavailable', importerId: 'unavailable' });
    expect((await f.call(`submissions/${submission.id}/import`, 'POST', { settings: f.job.settings })).status).toBe(503);
    expect(f.journal.getForSubmission(submission.id)).toBeNull();
    expect(f.db.connection.prepare('SELECT * FROM archive_leases WHERE upload_id=?').all(upload.id)).toHaveLength(0);
  });
  it('source DELETE waits for import cancellation and references are explicit', async () => {
    const f = await fixture();
    expect((await f.call(`submissions/${f.submission.id}/upload`, 'DELETE')).status).toBe(409);
    const response = await f.call(`imports/${f.job.id}/cancel`, 'POST', {}); expect(response.status).toBe(202);
    expect(await response.json()).toHaveProperty('import'); await f.wait(['cancelled']);
    expect((await f.call(`submissions/${f.submission.id}/upload`, 'DELETE')).status).toBe(204);
    expect((await f.call('media/references', 'POST', { kind: 'profile', ref: 'explicit' })).status).toBe(201);
    expect(await (await f.call('media/references?kind=profile')).json()).toMatchObject({ items: [{ ref: 'explicit' }] });
    expect((await f.call(`imports/${f.job.id}/retry`, 'POST', {})).status).toBe(409);
  });
  it('allImportRoutesRequireAuthentication', async () => {
    const f = await fixture();
    for (const [path, method] of [
      [`submissions/${f.submission.id}/import`, 'POST'], [`submissions/${f.submission.id}/import`, 'GET'],
      [`imports/${f.job.id}`, 'GET'], [`imports/${f.job.id}/entries`, 'GET'], [`imports/${f.job.id}/retry`, 'POST'],
      [`imports/${f.job.id}/cancel`, 'POST'], [`imports/${f.job.id}/acknowledgements`, 'POST'],
      ['media/references', 'POST'], ['media/references?kind=profile', 'GET'], [`import-entries/${randomUUID()}/review`, 'PUT'],
      [`submissions/${f.submission.id}/media-withdrawals`, 'POST'], ['import-capacity', 'GET'],
    ]) expect((await f.call(path, method, method === 'GET' ? undefined : { invalid: true }, randomUUID(), false)).status).toBe(401);
  });
  it('rejectedRequestsHaveNoSideEffects', async () => {
    const f = await fixture(); const counts = (): unknown => ['archive_leases', 'media_references', 'entry_reviews', 'media_reservations', 'import_requests'].map(table => f.db.connection.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n);
    const before = counts();
    for (const [path, method, body] of [
      [`submissions/${f.submission.id}/import`, 'POST', { settings: {}, extra: true }],
      [`imports/${f.job.id}/cancel`, 'POST', { unexpected: true }],
      ['media/references', 'POST', { kind: 'profile', ref: 'p', verified: true }],
      [`imports/${f.job.id}/acknowledgements`, 'POST', { expectedReportRevision: 0, extra: true }],
      [`submissions/${f.submission.id}/media-withdrawals`, 'POST', { extra: true }],
    ] as const) expect((await f.call(path, method, body)).status).toBe(400);
    expect((await f.call('media/references?kind=profile&limit=101')).status).toBe(400);
    expect((await f.call(`imports/${f.job.id}/entries?after=-1`)).status).toBe(400);
    expect((await f.call('media/references', 'POST', { kind: 'profile', ref: 'p' }, 'bad-key')).status).toBe(400);
    expect(counts()).toEqual(before);
    expect((await f.call(`imports/${f.job.id}/originals`)).status).toBe(404);
  });
  it('retiredSourceStartReplaysItsJob', async () => {
    const f = await fixture(); f.coordinator.wake(); await f.wait(['completed_with_issues']);
    await f.intake.retire(f.submission.id);
    const replay = await f.call(`submissions/${f.submission.id}/import`, 'POST', { settings: f.job.settings });
    expect(replay.status).toBe(200); expect(await replay.json()).toMatchObject({ import: { id: f.job.id }, replayed: true });
    expect((await f.call(`submissions/${f.submission.id}/import`)).status).toBe(200);
    expect((await f.call('import-capacity')).status).toBe(200);
  });
  it('review revisions and withdrawal responses remain explicit', async () => {
    const f = await fixture(); f.coordinator.wake(); await f.wait(['completed_with_issues']); const entry = f.journal.entries(f.job.id)[0];
    const body = { expectedRevision: 0, disposition: 'accepted', profileRefs: [], permissionRef: null, assetRole: 'source', sceneRef: null };
    const edits = await Promise.all([f.call(`import-entries/${entry.id}/review`, 'PUT', body), f.call(`import-entries/${entry.id}/review`, 'PUT', body)]);
    expect(edits.map(r => r.status).sort()).toEqual([200, 409]);
    expect((await f.call(`imports/${f.job.id}/acknowledgements`, 'POST', { expectedReportRevision: 0 })).status).toBe(409);
    const withdrawal = await f.call(`submissions/${f.submission.id}/media-withdrawals`, 'POST', {}); expect(withdrawal.status).toBe(202);
    expect(await withdrawal.json()).toMatchObject({ submissionId: f.submission.id, importId: f.job.id });
    await f.lifecycle.sweep(); expect((await f.call(`submissions/${f.submission.id}/import`, 'POST', { settings: f.job.settings })).status).toBe(410);
  });
});
