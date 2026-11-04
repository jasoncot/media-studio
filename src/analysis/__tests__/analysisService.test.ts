import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { coordinatorFixture, deferred } from './coordinatorFixtures';
import { StudioError } from '../../errors';

async function savedReview(f: Awaited<ReturnType<typeof coordinatorFixture>>) {
  const job = await f.analysis.start({ ...f.request, mode: 'manual' }, randomUUID()); await f.waitForJob(job.id);
  const entryId = f.original.entry.id, prepared = f.db.connection.prepare('SELECT id FROM prepared_images WHERE entry_id=? ORDER BY rowid DESC LIMIT 1').get(entryId)!;
  const permit = f.authorizations.requirePermit(entryId, 'crop_review'), id = randomUUID(), key = randomUUID();
  const crops = [{ id: randomUUID(), proposalId: null, box: { x: 0, y: 0, width: 1, height: 1 }, disposition: 'accepted', profileRef: null }];
  f.db.connection.prepare('INSERT INTO crop_reviews VALUES(?,?,1,?,NULL,?,?,?,?)').run(id, entryId, prepared.id, permit.generation, permit.grantId, JSON.stringify({ crops }), f.now());
  f.db.connection.prepare("INSERT INTO desired_renders VALUES(?,?,?,?,?,1,?,'pending',NULL)").run(entryId, 'crop_review', permit.generation, permit.grantId, id, key);
  return { id, key, entryId, crops };
}

describe('analysis admission', () => {
  it('replaysTheOriginalAdmissionWithoutAdoptingANewRuntime', async () => {
    const f = await coordinatorFixture(), key = randomUUID(), first = await f.analysis.start(f.request, key); await f.waitForJob(first.id);
    f.caps.fingerprint = 'b'.repeat(64); f.caps.stages.face = { available: false, reasonCode: 'model_missing' };
    const replay = await f.analysis.start(f.request, key);
    expect(replay).toMatchObject({ id: first.id, fingerprint: 'a'.repeat(64), replayed: true });
    expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM analysis_jobs').get()?.n).toBe(1);
  });
  it('oneActiveFourQueued', async () => {
    const gate = deferred(), f = await coordinatorFixture({ infer: async () => { await gate.promise; return undefined; } });
    const active = await f.analysis.start(f.request, randomUUID()); await expect.poll(() => f.calls.includes('face')).toBe(true);
    for (let index = 0; index < 4; index++) await f.analysis.start(f.request, randomUUID());
    const reserved = f.derived.capacity().reservedBytes;
    await expect(f.analysis.start(f.request, randomUUID())).rejects.toThrow('analysis_queue_full');
    expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM analysis_jobs').get()?.n).toBe(5);
    expect(f.derived.capacity().reservedBytes).toBe(reserved); gate.resolve(); await f.waitForJob(active.id);
  });
  it('unavailableRequiredModelsCannotAdmitAnAutomaticJob', async () => {
    const f = await coordinatorFixture(); f.caps.stages.person = { available: false, reasonCode: 'model_missing' };
    await expect(f.analysis.start({ ...f.request, purposes: ['exclusion_review'] }, randomUUID())).rejects.toThrow('model_missing');
    expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM analysis_jobs').get()?.n).toBe(0);
    const manual = await f.analysis.start({ ...f.request, purposes: ['exclusion_review'], mode: 'manual' }, randomUUID()); await f.waitForJob(manual.id);
  });
  it('renderAdmissionDoesNotUseAnExhaustedAutomaticImageBudget', async () => {
    const f = await coordinatorFixture(), review = await savedReview(f);
    f.db.connection.prepare('UPDATE analysis_entry_checkpoints SET elapsed_ms=120000 WHERE entry_id=?').run(review.entryId);
    const receipt = await f.analysis.requestRender(review.entryId, 'crop_review', review.id, 1, review.key); await f.waitForJob(receipt.jobId);
    expect(f.calls.at(-1)).toBe('render');
    expect(f.db.connection.prepare('SELECT state FROM render_generations WHERE job_id=?').get(receipt.jobId)?.state).toBe('ready');
    expect(f.db.connection.prepare('SELECT crop_id FROM render_generation_outputs').all()).toEqual([{ crop_id: review.crops[0].id }]);
  });
  it('aFullRenderQueueKeepsTheSavedGeometryAndTheAdmissionKeyUnused', async () => {
    const gate = deferred(), f = await coordinatorFixture({ infer: async () => { await gate.promise; return undefined; } });
    const review = await savedReview(f), snapshot = f.db.connection.prepare('SELECT data_json FROM crop_reviews WHERE id=?').get(review.id);
    const active = await f.analysis.start(f.request, randomUUID()); await expect.poll(() => f.calls.includes('face')).toBe(true);
    for (let index = 0; index < 4; index++) await f.analysis.start(f.request, randomUUID());
    await expect(f.analysis.requestRender(review.entryId, 'crop_review', review.id, 1, review.key)).rejects.toThrow('analysis_queue_full');
    expect(f.db.connection.prepare('SELECT data_json FROM crop_reviews WHERE id=?').get(review.id)).toEqual(snapshot);
    expect(f.db.connection.prepare('SELECT * FROM analysis_actions WHERE key=?').get(review.key)).toBeUndefined();
    expect(f.db.connection.prepare('SELECT state FROM desired_renders WHERE entry_id=?').get(review.entryId)?.state).toBe('pending');
    gate.resolve(); await f.waitForJob(active.id); await expect.poll(() => f.db.connection.prepare("SELECT COUNT(*) AS n FROM analysis_jobs WHERE state IN ('processing','queued')").get()?.n).toBe(0);
    const receipt = await f.analysis.requestRender(review.entryId, 'crop_review', review.id, 1, review.key);
    expect((await f.analysis.requestRender(review.entryId, 'crop_review', review.id, 1, review.key)).replayed).toBe(true);
    await f.waitForJob(receipt.jobId);
  });
  it('staleRenderCannotPublishAgainstANewerSavedReview', async () => {
    const f = await coordinatorFixture(), review = await savedReview(f), gate = deferred(), originalRender = f.workers.render.bind(f.workers);
    let rendering = false;
    f.workers.render = async (...args) => { rendering = true; await gate.promise; return originalRender(...args); };
    const receipt = await f.analysis.requestRender(review.entryId, 'crop_review', review.id, 1, review.key); await expect.poll(() => rendering).toBe(true);
    const newerId = randomUUID();
    f.db.connection.prepare('INSERT INTO crop_reviews SELECT ?,entry_id,2,prepared_id,basis_run_id,generation,grant_id,data_json,created_at FROM crop_reviews WHERE id=?').run(newerId, review.id);
    f.db.connection.prepare("UPDATE desired_renders SET review_id=?,revision=2,request_key=?,state='pending',job_id=NULL WHERE entry_id=?").run(newerId, randomUUID(), review.entryId);
    gate.resolve(); await f.waitForJob(receipt.jobId, 'completed_with_issues');
    expect(f.db.connection.prepare('SELECT state,review_id FROM desired_renders WHERE entry_id=?').get(review.entryId)).toMatchObject({ state: 'pending', review_id: newerId });
    expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM render_generation_outputs').get()?.n).toBe(0);
    expect(f.db.connection.prepare("SELECT COUNT(*) AS n FROM derived_artifacts WHERE kind='crop_preview'").get()?.n).toBe(0);
  });
  it('failedRenderCanBeReadmittedWithoutChangingSavedGeometry', async () => {
    const f = await coordinatorFixture(), review = await savedReview(f), render = f.workers.render.bind(f.workers);
    f.workers.render = () => Promise.reject(new StudioError(422, 'derivative_output_limit'));
    const failed = await f.analysis.requestRender(review.entryId, 'crop_review', review.id, 1, review.key); await f.waitForJob(failed.jobId, 'completed_with_issues');
    expect(f.db.connection.prepare('SELECT state FROM desired_renders WHERE entry_id=?').get(review.entryId)?.state).toBe('failed');
    f.workers.render = render;
    const next = await f.analysis.requestRender(review.entryId, 'crop_review', review.id, 1, randomUUID()); await f.waitForJob(next.jobId);
    expect(next.jobId).not.toBe(failed.jobId);
    expect((await f.analysis.requestRender(review.entryId, 'crop_review', review.id, 1, review.key)).jobId).toBe(failed.jobId);
    expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM crop_reviews').get()?.n).toBe(1);
  });
  it('rendersTheEffectiveMaskAgainstItsExplicitOriginalMachineBasis', async () => {
    const f = await coordinatorFixture(), source = await f.analysis.start({ ...f.request, purposes: ['exclusion_review'] }, randomUUID()); await f.waitForJob(source.id);
    const machine = f.db.connection.prepare('SELECT id,prepared_id FROM analysis_machine_runs').get()!, entryId = f.original.entry.id, permit = f.authorizations.requirePermit(entryId, 'exclusion_review'), reviewId = randomUUID(), key = randomUUID();
    const snapshot = { operations: [{ kind: 'rectangle', mode: 'restore', box: { x: 0, y: 0, width: 1, height: 1 } }], draftId: randomUUID(), digest: 'a'.repeat(64), decision: 'reviewed', acknowledgeFullImage: true };
    f.db.connection.prepare('INSERT INTO exclusion_reviews VALUES(?,?,1,?,?,?,?,?,?)').run(reviewId, entryId, machine.prepared_id, machine.id, permit.generation, permit.grantId, JSON.stringify(snapshot), f.now());
    f.db.connection.prepare("INSERT INTO desired_renders VALUES(?,?,?,?,?,1,?,'pending',NULL)").run(entryId, 'exclusion_review', permit.generation, permit.grantId, reviewId, key);
    const result = await f.analysis.requestRender(entryId, 'exclusion_review', reviewId, 1, key); await f.waitForJob(result.jobId);
    expect(f.db.connection.prepare('SELECT a.kind,r.review_id FROM derived_refs r JOIN derived_artifacts a ON a.id=r.artifact_id WHERE r.review_id=?').get(reviewId)).toEqual({ kind: 'effective_mask', review_id: reviewId });
    expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM analysis_machine_runs').get()?.n).toBe(1);
  });
});
