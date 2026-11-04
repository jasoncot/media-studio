import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { StudioError } from '../../errors';
import { coordinatorFixture, deferred } from './coordinatorFixtures';

describe('durable analysis execution', () => {
  it('cropOnlyUsesPrepareAndFaceWhileManualModeOnlyPrepares', async () => {
    const f = await coordinatorFixture(), first = await f.analysis.start(f.request, randomUUID());
    await f.waitForJob(first.id); expect(f.calls).toEqual(['prepare', 'face']);
    f.calls.length = 0;
    const manual = await f.analysis.start({ ...f.request, mode: 'manual' }, randomUUID());
    await f.waitForJob(manual.id); expect(f.calls).toEqual(['prepare']);
    expect(f.derived.capacity().reservedBytes).toBe(0);
  });
  it('publishesTheNeutralBasisBeforeInferenceAndRetainsItOnFailure', async () => {
    const gate = deferred(), f = await coordinatorFixture({ infer: async () => { await gate.promise; throw new StudioError(422, 'invalid_vision_result'); } });
    const job = await f.analysis.start(f.request, randomUUID());
    await expect.poll(() => f.calls.includes('face')).toBe(true);
    expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM prepared_images').get()?.n).toBe(1);
    expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM derived_refs').get()?.n).toBe(2);
    gate.resolve(); await f.waitForJob(job.id, 'completed_with_issues');
    expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM prepared_images').get()?.n).toBe(1);
    expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM analysis_machine_runs').get()?.n).toBe(0);
    expect(f.derived.capacity().reservedBytes).toBe(0);
  });
  it('encodesTheAutomaticMaskBeforeTheMachineRunCommit', async () => {
    const f = await coordinatorFixture(), job = await f.analysis.start({ ...f.request, purposes: ['exclusion_review'] }, randomUUID());
    await f.waitForJob(job.id); expect(f.calls).toEqual(['prepare', 'face', 'person', 'segment', 'raster']);
    const run = JSON.parse(String(f.db.connection.prepare('SELECT data_json FROM analysis_machine_runs').get()?.data_json)) as { maskArtifactId: string };
    expect(f.db.connection.prepare('SELECT kind,state FROM derived_artifacts WHERE id=?').get(run.maskArtifactId)).toMatchObject({ kind: 'auto_mask', state: 'published' });
    expect(f.db.connection.prepare("SELECT COUNT(*) AS n FROM derived_artifacts WHERE kind IN ('rgb','mask_work')").get()?.n).toBe(0);
  });
  it('partialRevocationRejectsLateCombinedOutput', async () => {
    const gate = deferred(), f = await coordinatorFixture({ infer: async () => { await gate.promise; return { faceRegions: [], personRegions: [], maskWorkArtifactId: null, completeness: 'incomplete', reasonCodes: ['segmentation_failed'] }; } });
    const job = await f.analysis.start({ ...f.request, purposes: ['crop_review', 'exclusion_review'] }, randomUUID());
    await expect.poll(() => f.calls.includes('face')).toBe(true);
    const permit = f.authorizations.requirePermit(f.original.entry.id, 'crop_review');
    f.authorizations.revoke(permit.grantId, { expectedRevision: 1, purposes: ['crop_review'], entryIds: null }, randomUUID());
    f.journal.invalidate(permit.entryId, permit.purpose, permit.generation); gate.resolve();
    await f.waitForJob(job.id, 'interrupted');
    await expect.poll(() => f.derived.capacity().reservedBytes).toBe(0);
    expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM analysis_machine_runs').get()?.n).toBe(0);
    expect(f.authorizations.requirePermit(permit.entryId, 'exclusion_review').generation).toBe(1);
  });
  it('twoAutomaticRetriesRemainAnEntryFingerprintAllowance', async () => {
    const f = await coordinatorFixture({ infer: () => Promise.reject(new StudioError(503, 'analysis_worker_exit')) });
    const job = await f.analysis.start(f.request, randomUUID()); await f.waitForJob(job.id, 'interrupted');
    expect(f.calls.filter(call => call === 'face')).toHaveLength(3);
    expect(f.db.connection.prepare('SELECT retry_count FROM analysis_entry_checkpoints').get()?.retry_count).toBe(2);
    await f.analysis.retry(job.id, randomUUID()); await f.waitForJob(job.id, 'interrupted');
    expect(f.calls.filter(call => call === 'face')).toHaveLength(4);
    expect(f.db.connection.prepare('SELECT retry_count FROM analysis_entry_checkpoints').get()?.retry_count).toBe(2);
  });
  it('newlyQueuedWorkRunsBeforeRetryingCapacityWaits', async () => {
    const f = await coordinatorFixture(), reserve = f.derived.reserve.bind(f.derived);
    let first = true;
    f.derived.reserve = (owner, bytes) => { if (first) { first = false; return Promise.reject(new StudioError(507, 'derived_quota_exceeded')); } return reserve(owner, bytes); };
    const waiting = await f.analysis.start(f.request, randomUUID()); await f.waitForJob(waiting.id, 'waiting_capacity');
    const ready = await f.analysis.start(f.request, randomUUID()); await f.waitForJob(ready.id); await f.waitForJob(waiting.id);
    expect(f.derived.capacity().reservedBytes).toBe(0);
  });
  it('cancellationInvalidatesTheAttemptBeforeAwaitingItsWorker', async () => {
    const gate = deferred(), f = await coordinatorFixture({ infer: async () => { await gate.promise; return undefined; } });
    const job = await f.analysis.start(f.request, randomUUID()); await expect.poll(() => f.calls.includes('face')).toBe(true);
    const cancelled = await f.analysis.cancel(job.id, randomUUID()); expect(cancelled.state).toBe('cancel_requested'); expect(cancelled.activeAttemptId).toBeNull();
    gate.resolve(); await f.waitForJob(job.id, 'cancelled');
    expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM analysis_machine_runs').get()?.n).toBe(0);
    expect(f.derived.capacity().reservedBytes).toBe(0);
  });
  it('cancelCleanupOccupiesTheLaneUntilItFinishes', async () => {
    const worker = deferred(), cleanup = deferred(), f = await coordinatorFixture({ infer: async () => { await worker.promise; return undefined; } });
    const active = await f.analysis.start(f.request, randomUUID()); await expect.poll(() => f.calls.includes('face')).toBe(true);
    const originalCleanup = f.derived.cleanupOwner.bind(f.derived); let cleaning = false;
    f.derived.cleanupOwner = async id => { if (id === active.id) { cleaning = true; await cleanup.promise; } await originalCleanup(id); };
    await f.analysis.cancel(active.id, randomUUID()); const queued = await f.analysis.start(f.request, randomUUID()); worker.resolve();
    await expect.poll(() => cleaning).toBe(true);
    try { expect(f.journal.get(queued.id)?.state).toBe('queued'); }
    finally { cleanup.resolve(); }
    await f.waitForJob(active.id, 'cancelled'); await f.waitForJob(queued.id);
  });
  it('failedCancellationCleanupKeepsItsChargeWithoutKeepingTheJobActive', async () => {
    const worker = deferred(), f = await coordinatorFixture({ infer: async () => { await worker.promise; return undefined; } });
    const active = await f.analysis.start(f.request, randomUUID()); await expect.poll(() => f.calls.includes('face')).toBe(true);
    const finish = f.derived.finishImage.bind(f.derived), cleanup = f.derived.cleanupOwner.bind(f.derived);
    f.derived.finishImage = () => Promise.reject(new StudioError(507, 'derived_cleanup_failed'));
    f.derived.cleanupOwner = () => Promise.reject(new StudioError(507, 'derived_cleanup_failed'));
    await f.analysis.cancel(active.id, randomUUID()); worker.resolve();
    await f.waitForJob(active.id, 'cancelled'); expect(f.journal.get(active.id)?.cleanupPending).toBe(true);
    expect(f.derived.capacity().reservedBytes).toBeGreaterThan(0);
    expect((await f.analysis.capacity()).activeJobs).toBe(0);
    f.derived.finishImage = finish; f.derived.cleanupOwner = cleanup; await f.coordinator.cancel(active.id);
    expect(f.journal.get(active.id)?.cleanupPending).toBe(false); expect(f.derived.capacity().reservedBytes).toBe(0);
  });
});
