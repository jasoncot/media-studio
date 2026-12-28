import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createAnalysisCoordinator } from '../analysisCoordinator';
import { coordinatorFixture } from './coordinatorFixtures';
import { StudioError } from '../../errors';

describe('analysis recovery and continuation', () => {
  it('deferredRecoveryDoesNotStartQueuedWorkOnTheSweepTimer', async () => {
    const f=await coordinatorFixture({recover:false});await f.coordinator.close();vi.useFakeTimers();
    const coordinator=createAnalysisCoordinator({config:f.config,db:f.db,journal:f.journal,runner:f.runner,authorizations:f.authorizations,derived:f.derived,originals:f.store,workers:f.workers,now:f.now});
    try { const job=f.journal.start(f.request,f.caps.fingerprint,randomUUID());await coordinator.recover({deferWake:true});await vi.advanceTimersByTimeAsync(60_000);expect(f.journal.get(job.id)?.state).toBe('queued');expect(f.calls).toEqual([]);vi.useRealTimers();coordinator.wake();await f.waitForJob(job.id); }
    finally { vi.useRealTimers();await coordinator.close(); }
  });
  it('offlineTimeDoesNotConsumeStoppedExecution', async () => {
    const f = await coordinatorFixture({ recover: false }), job = f.journal.start(f.request, f.caps.fingerprint, randomUUID());
    const a = f.journal.claimNext()!, run = f.journal.prepareWorker(a.id, 'prepare');
    f.journal.updateWorker(run.id, { state: 'running' }); f.advance(1000); f.journal.updateWorker(run.id, { state: 'stopped' }); f.advance(7_200_000);
    await f.coordinator.recover({ deferWake: true });
    expect(f.journal.get(job.id)?.elapsedMs).toBe(1000); expect(f.journal.get(job.id)?.state).toBe('interrupted');
  });
  it('survivingWorkersChargeOnlyTheirBoundedRemainingExecution', async () => {
    const f = await coordinatorFixture({ recover: false }), job = f.journal.start(f.request, f.caps.fingerprint, randomUUID()), a = f.journal.claimNext()!, run = f.journal.prepareWorker(a.id, 'prepare');
    f.journal.updateWorker(run.id, { state: 'running' }); f.advance(7_200_000);
    await f.coordinator.recover({ deferWake: true }); expect(f.journal.get(job.id)?.elapsedMs).toBe(25_000);
  });
  it('unconfirmedStopKeepsPinsReservationsAndProcessingUnavailable', async () => {
    const f = await coordinatorFixture({ recover: false }); f.journal.start(f.request, f.caps.fingerprint, randomUUID());
    const a = f.journal.claimNext()!, run = f.journal.prepareWorker(a.id, 'prepare');
    await f.derived.reserve({ jobId: a.jobId, attemptId: a.id, entryId: a.entryId }, 67_108_864); f.journal.updateWorker(run.id, { state: 'running' }); f.setBlocked(true);
    await f.coordinator.recover({ deferWake: true }); expect(f.coordinator.availability()).toEqual({ ready: false, reasonCode: 'worker_stop_unconfirmed' });
    expect(f.derived.capacity().reservedBytes).toBe(67_108_864); f.setBlocked(false);
  });
  it('retryCannotHideChargesFromAnEarlierFailedCleanup', async () => {
    const f = await coordinatorFixture(), finish = f.derived.finishImage.bind(f.derived); let failed = false;
    f.derived.finishImage = owner => { if (!failed) { failed = true; return Promise.reject(new StudioError(507, 'derived_cleanup_failed')); } return finish(owner); };
    const job = await f.analysis.start(f.request, randomUUID()); await f.waitForJob(job.id, 'interrupted');
    expect(f.journal.get(job.id)?.cleanupPending).toBe(true); expect(f.derived.capacity().reservedBytes).toBeGreaterThan(0);
    const cleanup = f.derived.cleanupOwner.bind(f.derived); f.derived.cleanupOwner = () => Promise.reject(new StudioError(507, 'derived_cleanup_failed'));
    await expect(f.analysis.retry(job.id, randomUUID())).rejects.toThrow('derived_cleanup_pending');
    expect(f.journal.get(job.id)?.cleanupPending).toBe(true);
    f.derived.cleanupOwner = cleanup; await f.analysis.retry(job.id, randomUUID()); await f.waitForJob(job.id);
    expect(f.derived.capacity().reservedBytes).toBe(0);
    expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM analysis_machine_runs').get()?.n).toBe(1);
  });
  it('continuationKeepsReviewsAndRetryAllowance', async () => {
    let burned = false;
    const f = await coordinatorFixture({ count: 2, infer: a => {
      if (!burned) {
        burned = true; f.db.connection.prepare('UPDATE analysis_jobs SET elapsed_ms=3599000 WHERE id=?').run(a.jobId);
        const run = f.journal.prepareWorker(a.id, 'vision'); f.journal.updateWorker(run.id, { state: 'running' }); f.advance(1000); f.journal.updateWorker(run.id, { state: 'stopped' });
      }
      return Promise.resolve(undefined);
    } });
    const parent = await f.analysis.start(f.request, randomUUID()); await f.waitForJob(parent.id, 'interrupted');
    const first = String(f.db.connection.prepare('SELECT entry_id FROM analysis_machine_runs').get()!.entry_id), second = f.entries.find(entry => entry.id !== first)!.id;
    expect(f.journal.get(parent.id)?.elapsedMs).toBe(3_600_000);
    const prepared = f.db.connection.prepare('SELECT id FROM prepared_images WHERE entry_id=?').get(first)!;
    const machine = f.db.connection.prepare('SELECT id FROM analysis_machine_runs WHERE entry_id=?').get(first)!;
    const permit = f.authorizations.requirePermit(first, 'crop_review'), reviewId = randomUUID();
    f.db.connection.prepare('INSERT INTO crop_reviews VALUES(?,?,1,?,?,?,?,?,?)').run(reviewId, first, prepared.id, machine.id, permit.generation, permit.grantId, JSON.stringify({ crops: [] }), f.now());
    f.db.connection.prepare('UPDATE analysis_entry_checkpoints SET retry_count=2 WHERE entry_id=?').run(second);
    const before = f.db.connection.prepare('SELECT * FROM crop_reviews WHERE id=?').get(reviewId);
    const child = await f.coordinator.continue(parent.id, randomUUID());
    expect(child.parentContinuationId).toBe(parent.id); expect(child.counts.entries).toBe(1);
    expect(f.db.connection.prepare('SELECT entry_id FROM analysis_work_items WHERE job_id=?').all(child.id)).toEqual([{ entry_id: second }]);
    expect(f.db.connection.prepare('SELECT retry_count FROM analysis_entry_checkpoints WHERE entry_id=?').get(second)?.retry_count).toBe(2);
    await f.waitForJob(child.id);
    expect(f.db.connection.prepare('SELECT * FROM crop_reviews WHERE id=?').get(reviewId)).toEqual(before);
    expect(f.db.connection.prepare('SELECT id FROM analysis_machine_runs WHERE entry_id=?').get(first)).toEqual(machine);
    expect(f.db.connection.prepare('SELECT id FROM prepared_images WHERE entry_id=?').get(first)).toEqual(prepared);
  });
  it('explicitly restarts unfinished work with the current runtime without altering completed images or old checkpoints',async()=>{
    let burned=false;
    const f=await coordinatorFixture({count:2,infer:attempt=>{
      if(!burned) {
        burned=true;f.db.connection.prepare('UPDATE analysis_jobs SET elapsed_ms=3599000 WHERE id=?').run(attempt.jobId);
        const worker=f.journal.prepareWorker(attempt.id,'vision');f.journal.updateWorker(worker.id,{state:'running'});
        f.advance(1000);f.journal.updateWorker(worker.id,{state:'stopped'});
      }
      return Promise.resolve(undefined);
    }});
    const parent=await f.analysis.start(f.request,randomUUID());await f.waitForJob(parent.id,'interrupted');
    const completed=f.db.connection.prepare('SELECT entry_id,data_json FROM analysis_machine_runs').get()!;
    const pending=f.entries.find(entry=>entry.id!==completed.entry_id)!.id;
    const oldFingerprint=f.caps.fingerprint;
    f.db.connection.prepare('UPDATE analysis_work_items SET checkpoint_json=? WHERE job_id=? AND entry_id=?').run(JSON.stringify({oldRuntimeStage:true}),parent.id,pending);
    const oldCheckpoint=f.db.connection.prepare('SELECT checkpoint_json FROM analysis_work_items WHERE job_id=? AND entry_id=?').get(parent.id,pending);
    f.caps.fingerprint='d'.repeat(64);
    await expect(f.analysis.continue(parent.id,randomUUID())).rejects.toThrow('analysis_version_mismatch');
    const faceCapability=f.caps.stages.face;
    f.caps.stages.face={available:false,reasonCode:'runtime_unavailable'};
    await expect(f.analysis.continue(parent.id,randomUUID(),true)).rejects.toThrow('runtime_unavailable');
    expect(f.db.connection.prepare('SELECT COUNT(*) n FROM analysis_jobs WHERE parent_continuation_id=?').get(parent.id)?.n).toBe(0);
    f.caps.stages.face=faceCapability;
    const key=randomUUID(),child=await f.analysis.continue(parent.id,key,true);
    expect(child.fingerprint).toBe(f.caps.fingerprint);expect(child.counts.entries).toBe(1);
    expect(f.db.connection.prepare('SELECT entry_id,checkpoint_json FROM analysis_work_items WHERE job_id=?').all(child.id))
      .toEqual([{entry_id:pending,checkpoint_json:'{}'}]);
    expect(f.db.connection.prepare('SELECT checkpoint_json FROM analysis_work_items WHERE job_id=? AND entry_id=?').get(parent.id,pending)).toEqual(oldCheckpoint);
    expect(f.journal.get(parent.id)?.fingerprint).toBe(oldFingerprint);
    expect((await f.analysis.continue(parent.id,key,true)).id).toBe(child.id);
    await f.waitForJob(child.id);
    expect(f.db.connection.prepare('SELECT data_json FROM analysis_machine_runs WHERE entry_id=?').get(completed.entry_id)?.data_json).toBe(completed.data_json);
  });
  it('refuses a second continuation but replays the first', async () => {
    let burned = false;
    const f = await coordinatorFixture({ count: 2, infer: a => {
      if (!burned) {
        burned = true; f.db.connection.prepare('UPDATE analysis_jobs SET elapsed_ms=3599000 WHERE id=?').run(a.jobId);
        const run = f.journal.prepareWorker(a.id, 'vision'); f.journal.updateWorker(run.id, { state: 'running' }); f.advance(1000); f.journal.updateWorker(run.id, { state: 'stopped' });
      }
      return Promise.resolve(undefined);
    } });
    const parent = await f.analysis.start(f.request, randomUUID()); await f.waitForJob(parent.id, 'interrupted');
    const key = randomUUID();
    const child = await f.coordinator.continue(parent.id, key);
    await expect(f.coordinator.continue(parent.id, randomUUID())).rejects.toMatchObject({ status: 409, code: 'analysis_already_continued' });
    expect((await f.coordinator.continue(parent.id, key)).id).toBe(child.id);
    expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM analysis_jobs WHERE parent_continuation_id=?').get(parent.id)?.n).toBe(1);
    await f.waitForJob(child.id);
  });
});
