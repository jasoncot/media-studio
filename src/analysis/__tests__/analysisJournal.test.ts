import { randomUUID } from 'node:crypto';
import { describe, expect, it,vi } from 'vitest';
import { analysisFixture } from './analysisFixtures';

describe('analysis job and worker ownership', () => {
  it('looks up one worker and lists active workers without discarding historical audit records',async()=>{
    const f=await analysisFixture();f.journal.start(f.request,'a'.repeat(64),randomUUID());
    const attempt=f.journal.claimNext()!;
    for(let i=0;i<64;i++){const worker=f.journal.prepareWorker(attempt.id,'vision');f.journal.updateWorker(worker.id,{state:'stopped'});}
    const active=f.journal.prepareWorker(attempt.id,'prepare');
    expect(f.journal.getWorker(active.id)).toEqual(active);
    expect(f.journal.getWorker(randomUUID())).toBeNull();
    expect(f.journal.workers(undefined,true)).toEqual([active]);
    expect(f.journal.workers(attempt.jobId,true)).toEqual([active]);
    expect(f.journal.workers(randomUUID(),true)).toEqual([]);
    expect(f.journal.workers(attempt.jobId)).toHaveLength(65);
  });
  it('checks attempt ownership and budgets without parsing the archive-sized job request',async()=>{
    const f=await analysisFixture();const job=f.journal.start(f.request,'a'.repeat(64),randomUUID()),attempt=f.journal.claimNext()!;
    const raw=String(f.db.connection.prepare('SELECT request_json FROM analysis_jobs WHERE id=?').get(job.id)!.request_json);
    const parse=vi.spyOn(JSON,'parse');
    try{expect(f.journal.attempt(attempt.id).remainingImageMs).toBe(120000);
      expect(parse.mock.calls.some(([input])=>input===raw)).toBe(false);
    }finally{parse.mockRestore();}
  });
  it('bounds input validation work independently of stopped worker history',async()=>{
    const f=await analysisFixture();f.journal.start(f.request,'a'.repeat(64),randomUUID());const attempt=f.journal.claimNext()!;
    for(let i=0;i<64;i++){const run=f.journal.prepareWorker(attempt.id,'prepare');f.journal.updateWorker(run.id,{state:'stopped'});}
    await f.store.withRetainedInput(attempt.entryId,{kind:'analysis',id:attempt.id},source=>{
      const run=f.journal.prepareWorker(attempt.id,'prepare'),queries=vi.spyOn(f.db.connection,'prepare');
      try{
        expect(f.journal.validateInput(run,{kind:'prepare',sourcePinId:source.pinId,payload:{},remainingMs:25000,fingerprint:'a'.repeat(64)})).toMatchObject({bytes:3,artifactKind:'source'});
        expect(queries.mock.calls.length).toBeLessThan(32);
      }finally{queries.mockRestore();f.journal.updateWorker(run.id,{state:'stopped'});}
      return Promise.resolve();
    });
  });
  it('foreignAttemptCannotPublish', async () => {
    const f = await analysisFixture(); const job = f.journal.start(f.request, 'a'.repeat(64), randomUUID());
    const attempt = f.journal.claimNext()!;
    expect(attempt).toMatchObject({ jobId: job.id, entryId: f.original.entry.id, remainingImageMs: 120_000, remainingJobMs: 3_600_000 });
    expect(() => f.journal.checkpoint(randomUUID(), { workState: 'complete' })).toThrow('analysis_attempt_conflict');
    const permit = attempt.permits[0];
    f.journal.invalidate(permit.entryId, permit.purpose, permit.generation);
    expect(() => f.journal.checkpoint(attempt.id, { workState: 'complete' })).toThrow('analysis_attempt_conflict');
    expect(f.journal.get(job.id)?.state).toBe('interrupted');
  });
  it('persistsAnIndependentWorkerRegistryBeforeLaunch', async () => {
    const f = await analysisFixture(); f.journal.start(f.request, 'a'.repeat(64), randomUUID());
    const attempt = f.journal.claimNext()!, worker = f.journal.prepareWorker(attempt.id, 'prepare');
    expect(worker).toMatchObject({ studioId: f.db.studioId, jobId: attempt.jobId, attemptId: attempt.id, entryId: attempt.entryId, state: 'prepared' });
    expect(f.db.connection.prepare('SELECT * FROM import_worker_runs').all()).toEqual([]);
    expect(() => f.journal.prepareWorker(null, 'vision')).toThrow('analysis_attempt_conflict');
    expect(() => f.journal.prepareWorker(attempt.id, 'vision')).toThrow('analysis_worker_active');
  });
  it('stoppedWorkerReplayCannotChargeAnOutage', async () => {
    const f = await analysisFixture(); const job = f.journal.start(f.request, 'a'.repeat(64), randomUUID());
    const attempt = f.journal.claimNext()!, worker = f.journal.prepareWorker(attempt.id, 'prepare');
    f.journal.updateWorker(worker.id, { state: 'running', cgroupPath: '/user.slice/' + worker.unitName }); f.advance(1000);
    f.journal.updateWorker(worker.id, { state: 'stopped' });
    expect(f.journal.get(job.id)?.elapsedMs).toBe(1000);
    f.advance(7_200_000); f.journal.updateWorker(worker.id, { state: 'stopped' });
    expect(f.journal.get(job.id)?.elapsedMs).toBe(1000);
    expect(f.journal.workers(job.id)[0].state).toBe('stopped');
  });
  it('admissionIsIdempotentAndBoundsTheWaitingQueue', async () => {
    const f = await analysisFixture(), key = randomUUID();
    const first = f.journal.start(f.request, 'a'.repeat(64), key);
    expect(f.journal.start(f.request, 'a'.repeat(64), key).id).toBe(first.id);
    f.journal.claimNext();
    for (let n = 0; n < 4; n++) f.journal.start(f.request, 'a'.repeat(64), randomUUID());
    expect(() => f.journal.start(f.request, 'a'.repeat(64), randomUUID())).toThrow('analysis_queue_full');
    expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM analysis_jobs').get()?.n).toBe(5);
  });
  it('theImageBudgetDoesNotResetBetweenStages', async () => {
    const f = await analysisFixture(); f.journal.start(f.request, 'a'.repeat(64), randomUUID());
    const attempt = f.journal.claimNext()!;
    for (const [kind, ms] of [['prepare', 25_000], ['vision', 60_000], ['raster', 20_000], ['render', 15_000]] as const) {
      const run = f.journal.prepareWorker(attempt.id, kind);
      f.journal.updateWorker(run.id, { state: 'running' }); f.advance(ms);
      f.journal.updateWorker(run.id, { state: 'stopped' });
    }
    expect(f.journal.attempt(attempt.id).remainingImageMs).toBe(0);
    expect(() => f.journal.prepareWorker(attempt.id, 'prepare')).toThrow('analysis_budget_exhausted');
  });
  it('aRetainedInputPinMustBelongToTheSameAttemptAndEntry', async () => {
    const f = await analysisFixture(); f.journal.start(f.request, 'a'.repeat(64), randomUUID());
    const attempt = f.journal.claimNext()!;
    await f.store.withRetainedInput(attempt.entryId, { kind: 'analysis', id: attempt.id }, source => {
      const run = f.journal.prepareWorker(attempt.id, 'prepare');
      try {
        const input = { kind: 'prepare' as const, sourcePinId: source.pinId, payload: {}, remainingMs: 25_000, fingerprint: 'a'.repeat(64) };
        expect(f.journal.validateInput(run, input)).toMatchObject({ bytes: 3, sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad', artifactKind: 'source' });
        expect(() => f.journal.validateInput(run, { ...input, sourcePinId: randomUUID() })).toThrow('invalid_worker_input');
      } finally { f.journal.updateWorker(run.id, { state: 'stopped' }); }
      return Promise.resolve();
    });
  });
});
