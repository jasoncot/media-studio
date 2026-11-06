import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { registerCleanup } from '../../__tests__/fixtures';
import { createReferenceRegistry } from '../../declarations/referenceRegistry';
import { createImportReports } from '../../review/importReports';
import { createReviewService } from '../../review/reviewService';
import { createUploadGuard } from '../../intake/uploadGuard';
import { coordinatorFixture } from './coordinatorFixtures';
import { createImportLifecycle } from '../importLifecycle';
import type { ImageValidation } from '../imageValidator';
import { metadata } from '../../originals/__tests__/fixtures';

async function fixture() {
  const f = await coordinatorFixture(); const intake = await f.open();
  const reports = createImportReports(f.db);
  const lifecycle = createImportLifecycle({ ...f.deps, analysis: { withdrawSubmission: () => Promise.resolve() }, coordinator: f.coordinator, intake, originals: f.originals, reports, uploadGuard: createUploadGuard() });
  registerCleanup(() => lifecycle.close());
  const references = createReferenceRegistry(f.db, f.now);
  const reviews = createReviewService({ db: f.db, references, now: f.now });
  return { ...f, intake, reports, lifecycle, reviews };
}
describe('import retention and withdrawal', () => {
  it('withdrawal during decode cannot publish late output', async () => {
    const f = await fixture(); let release!: (value: ImageValidation) => void;
    f.images.validate = () => new Promise(resolve => { release = resolve; });
    f.coordinator.wake(); await f.wait(['validating']);
    try {
      await f.lifecycle.withdraw(f.submission.id, randomUUID());
      expect(f.journal.get(f.job.id)?.state).toBe('withdrawn');
      release({ ok: true, metadata }); await f.lifecycle.sweep();
      expect(f.db.connection.prepare('SELECT * FROM media_refs').all()).toHaveLength(0);
      expect(f.intake.getUpload(f.submission.id)?.state).toBe('cancelled');
    } finally { release({ ok: true, metadata }); }
  });
  it('retirementPreservesImportedOriginals', async () => {
    const f = await fixture(); f.coordinator.wake(); await f.wait(['completed_with_issues']);
    f.advance(172_800_000); await f.lifecycle.sweep(); expect(f.intake.getUpload(f.submission.id)?.state).toBe('bytes_verified');
    const revision = f.journal.get(f.job.id)!.reportRevision; const key = randomUUID();
    const ack = f.reviews.acknowledge(f.job.id, revision, key);
    f.advance(172_799_999); await f.lifecycle.sweep(); expect(f.intake.getUpload(f.submission.id)?.state).toBe('bytes_verified');
    expect(f.reviews.acknowledge(f.job.id, revision, key).retireAt).toBe(ack.retireAt);
    f.advance(1); await f.lifecycle.sweep(); expect(f.intake.getUpload(f.submission.id)?.state).toBe('retired');
    expect(f.db.connection.prepare('SELECT * FROM media_refs').all()).toHaveLength(1);
    expect(f.reports.summary(f.job.id)?.state).toBe('completed_with_issues');
  });
  it('withdrawal revokes and redacts metadata before allowing retries', async () => {
    const f = await fixture(); f.coordinator.wake(); await f.wait(['completed_with_issues']);
    const entry = f.journal.entries(f.job.id)[0]; const key = randomUUID();
    const body = { expectedRevision: 0, disposition: 'accepted' as const, profileRefs: [], permissionRef: null, assetRole: 'source' as const, sceneRef: null };
    f.reviews.review(entry.id, body, key);
    const withdrawalKey = randomUUID(); await f.lifecycle.withdraw(f.submission.id, withdrawalKey);
    expect(f.reports.entries(f.job.id, 0, 10).items.every(item => item.displayPath === null)).toBe(true);
    expect(() => f.reviews.review(entry.id, body, key)).toThrow('media_withdrawn');
    await f.lifecycle.sweep();
    expect(f.intake.getUpload(f.submission.id)?.state).toBe('cancelled');
    expect(f.db.connection.prepare('SELECT * FROM entry_reviews').all()).toHaveLength(0);
    expect(f.db.connection.prepare('SELECT result_json FROM import_requests WHERE key=?').get(key)?.result_json).toBeNull();
    expect(JSON.stringify(f.db.connection.prepare('SELECT data_json FROM import_entries').all())).not.toContain('good.jpg');
    expect(f.registry.getSubmission(f.submission.id)?.name).toBe('Withdrawn contribution');
    expect((await f.lifecycle.withdraw(f.submission.id, withdrawalKey)).replayed).toBe(true);
    await expect(f.intake.ensureUpload(f.submission.id)).rejects.toMatchObject({ status: 410 });
  });
  it('withdrawal before upload prevents subsequent allocation', async () => {
    const f = await fixture(); const s = f.registry.createSubmission(f.input, randomUUID()).submission;
    await f.lifecycle.withdraw(s.id, randomUUID()); await f.lifecycle.sweep();
    await expect(f.intake.ensureUpload(s.id)).rejects.toMatchObject({ status: 410 });
    expect(f.db.connection.prepare('SELECT 1 FROM studio_uploads WHERE submission_id=?').get(s.id)).toBeUndefined();
  });
  it('staleWorkersBlockLeaseRelease', async () => {
    const f = await fixture(); const attempt = f.journal.claimNext('test-v1')!;
    const run = f.journal.prepareWorker(attempt.id, 'archive', null);
    f.runner.recover = () => Promise.resolve({ stoppedRunIds: [], blockedRunIds: [run.id] });
    await f.lifecycle.withdraw(f.submission.id, randomUUID()); await f.lifecycle.sweep();
    expect(f.journal.get(f.job.id)).toMatchObject({ state: 'withdrawn', cleanupPending: true });
    expect(f.db.connection.prepare('SELECT * FROM archive_leases').all()).toHaveLength(1);
    expect(f.intake.getCapacity().reservedBytes).toBeGreaterThan(0);
    f.runner.recover = runs => { for (const r of runs) f.journal.updateWorker(r.id, { state: 'stopped' }); return Promise.resolve({ stoppedRunIds: runs.map(r => r.id), blockedRunIds: [] }); };
    await f.lifecycle.recover(); expect(f.journal.get(f.job.id)?.cleanupPending).toBe(false);
    expect(f.db.connection.prepare('SELECT * FROM archive_leases').all()).toHaveLength(0);
  });
  it('failed ZIP deletion remains pending and charged until retry', async () => {
    const f = await fixture(); const cancel = f.intake.cancel.bind(f.intake);
    f.intake.cancel = () => Promise.reject(new Error('synthetic unlink/fsync failure'));
    await f.lifecycle.withdraw(f.submission.id, randomUUID()); await f.lifecycle.sweep();
    expect((await f.lifecycle.withdraw(f.submission.id, randomUUID())).cleanupPending).toBe(true);
    expect(f.intake.getCapacity().reservedBytes).toBeGreaterThan(0);
    f.intake.cancel = cancel; await f.lifecycle.sweep();
    expect((await f.lifecycle.withdraw(f.submission.id, randomUUID())).cleanupPending).toBe(false);
    await expect(f.intake.append(f.job.uploadId, 0, Readable.from([]), new AbortController().signal)).rejects.toMatchObject({ status: 410 });
  });
});
