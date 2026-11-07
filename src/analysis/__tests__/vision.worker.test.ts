import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { storeFixture, metadata } from '../../originals/__tests__/fixtures';
import { registerCleanup } from '../../__tests__/fixtures';
import { createPilotAuthorizations } from '../pilotAuthorizations';
import { createAnalysisJournal } from '../analysisJournal';
import { createLinuxAnalysisRunner } from '../linuxAnalysisRunner';
import { createDerivativeWorkers } from '../derivativeWorkers';
import { createAnalysisWorkers } from '../analysisWorkers';
import { openDerivedStore } from '../../derived/derivedStore';
import type { Purpose } from '../../../shared/analysisDtos';
import type { AnalysisRunner, AnalysisWorkerExit } from '../analysisTypes';
import { compareBlazeFace } from '../evaluationFaces';
import { createMeasuredEvaluationRunner } from '../evaluationRunner';

async function fixture(bytes: Buffer, width: number, height: number, purposes: Purpose[], positive = false, evaluation = false) {
  const f = await storeFixture(), original = f.job(bytes);
  await f.store.reserve(original.job.id, bytes.length);
  const candidate = await f.store.stage(original.job.id, original.attempt.id, original.entry, (async function* () { yield await Promise.resolve(bytes); })(), new AbortController().signal);
  await f.store.validateCandidate(candidate.id, { ...metadata, format: 'png', width, height, orientation: 1 }, 'image'); await f.publish(original);
  f.config.workerRuntimeDirectory = fileURLToPath(new URL('../../../dist/workers', import.meta.url));
  f.config.analysisRuntimeDirectory = fileURLToPath(new URL('../../../.analysis-runtime', import.meta.url));
  const authorizations = createPilotAuthorizations({ db: f.db, now: f.now });
  authorizations.grant({ submissionId: original.job.submissionId, entryIds: null, purposes, evidenceRef: positive ? 'NASA-public-domain-technical-fixture' : 'synthetic-zero-rgb', materialKind: positive ? 'authorized_pilot' : 'synthetic', expiresAt: null }, randomUUID());
  const journal = createAnalysisJournal({ db: f.db, authorizations, now: f.now }), native = createLinuxAnalysisRunner({ config: f.config, journal, now: f.now });
  const exits: AnalysisWorkerExit[] = [];
  const tracked: AnalysisRunner = { ...native, async start(run, input) { const session = await native.start(run, input); return { ...session, async stop() { const result = await session.stop(); if (result.confirmedStopped) exits.push(await session.exited); return result; } }; } };
  const measured=createMeasuredEvaluationRunner(tracked,journal),runner=evaluation?measured.runner:tracked;
  const capabilities = await runner.capabilities(); expect(Object.values(capabilities.stages).every(stage => stage.available)).toBe(true);
  const derived = await openDerivedStore({ db: f.db, config: f.config, authorizations, now: f.now }); registerCleanup(() => derived.close());
  const derivatives = createDerivativeWorkers({ runner, journal, originals: f.store, derived, authorizations });
  const workers = createAnalysisWorkers({ derivatives, runner, journal, derived, authorizations });
  const admitted=journal.start({ submissionId: original.job.submissionId, entryIds: null, purposes, mode: 'automatic' }, capabilities.fingerprint, randomUUID());
  if(evaluation)f.db.connection.prepare("UPDATE analysis_jobs SET kind='evaluation' WHERE id=?").run(admitted.id);
  const attempt = journal.claimNext()!, owner = { jobId: attempt.jobId, attemptId: attempt.id, entryId: attempt.entryId };
  await derived.reserve(owner, 67_108_864);
  const prepared = await f.store.withRetainedInput(attempt.entryId, { kind: 'analysis', id: attempt.id }, source => workers.prepare(attempt, source, new AbortController().signal)).catch((error:unknown) => { throw new Error('fixture_preparation_failed:'+JSON.stringify(measured.stages),{cause:error}); });
  return { ...f, attempt, owner, prepared, workers, derived, journal, exits, runner, authorizations, resources:measured.stages };
}
describe('actual pinned CPU inference', () => {
  it('comparesPinnedBlazeFaceOnTheSameLicensedInputUnderContainment',async()=>{
    const bytes=await readFile(fileURLToPath(new URL('../../../resources/evaluation/astronaut.png',import.meta.url))),f=await fixture(bytes,512,512,['crop_review'],true,true);
    const baseline=await f.workers.infer(f.attempt,f.prepared.prepared,f.prepared.rgbArtifactId,new AbortController().signal);
    const comparator=await compareBlazeFace(f,f.attempt,f.prepared.prepared,f.prepared.rgbArtifactId,new AbortController().signal);
    expect(baseline.faceRegions.length).toBeGreaterThan(0);expect(comparator.faceRegions.length).toBeGreaterThan(0);expect(comparator).toMatchObject({completeness:'proposed',personRegions:[],maskWorkArtifactId:null,reasonCodes:[]});expect(f.journal.workers().every(run=>run.state==='stopped')).toBe(true);
    expect(f.resources).toHaveLength(3);for(const stage of f.resources){expect(stage.kernelMemoryPeakBytes).toBeGreaterThan(0);expect(stage.processTreeRssSamplePeakBytes).toBeGreaterThan(0);expect(stage.confirmedStopped).toBe(true);}
  });
  it('cropOnlyNeverLoadsPersonModels', async () => {
    const bytes = await sharp({ create: { width: 257, height: 129, channels: 3, background: '#000000' } }).png().toBuffer();
    const f = await fixture(bytes, 257, 129, ['crop_review']);
    const result = await f.workers.infer(f.attempt, f.prepared.prepared, f.prepared.rgbArtifactId, new AbortController().signal);
    expect(result).toMatchObject({ completeness: 'proposed', faceRegions: [], personRegions: [], maskWorkArtifactId: null, reasonCodes: [] });
    expect(f.db.connection.prepare("SELECT COUNT(*) AS n FROM derived_artifacts WHERE kind='mask_work'").get()?.n).toBe(0);
    expect(f.journal.workers().every(run => run.state === 'stopped')).toBe(true);
  });
  it('executesRealPersonAndSegmentationModelsOnNonSquareZeroRgb', async () => {
    const bytes = await sharp({ create: { width: 256, height: 128, channels: 3, background: '#000000' } }).png().toBuffer();
    const f = await fixture(bytes, 256, 128, ['exclusion_review']);
    const result = await f.workers.infer(f.attempt, f.prepared.prepared, f.prepared.rgbArtifactId, new AbortController().signal);
    expect(result, JSON.stringify(f.exits)).toMatchObject({ completeness: 'proposed', reasonCodes: [] }); expect(result.maskWorkArtifactId).toBeTypeOf('string');
    await f.derived.withInput(result.maskWorkArtifactId!, f.owner, 'exclusion_review', async mask => {
      expect(mask).toMatchObject({ encoding: 'mask8', width: 256, height: 128, bytes: 32768 });
      expect([...(await readFile(mask.path))].every(pixel => pixel === 0 || pixel === 255)).toBe(true);
    });
  });
  it('detectsAFaceInTheLicensedPositiveFixture', async () => {
    const bytes = await readFile(fileURLToPath(new URL('../../../resources/evaluation/astronaut.png', import.meta.url)));
    const f = await fixture(bytes, 512, 512, ['crop_review', 'exclusion_review'], true);
    const result = await f.workers.infer(f.attempt, f.prepared.prepared, f.prepared.rgbArtifactId, new AbortController().signal);
    expect(result, JSON.stringify(f.exits)).toMatchObject({ completeness: 'proposed', reasonCodes: [] });
    expect(result.faceRegions.length).toBeGreaterThan(0); expect(result.maskWorkArtifactId).not.toBeNull();
    for (const region of [...result.faceRegions, ...result.personRegions]) { expect(Number.isFinite(region.score)).toBe(true); expect(region.score).toBeGreaterThanOrEqual(0); expect(region.score).toBeLessThanOrEqual(1); }
  });
});
