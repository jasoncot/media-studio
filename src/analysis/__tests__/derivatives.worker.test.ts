import { randomUUID, createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { storeFixture, metadata } from '../../originals/__tests__/fixtures';
import { registerCleanup } from '../../__tests__/fixtures';
import { createPilotAuthorizations } from '../pilotAuthorizations';
import { createAnalysisJournal } from '../analysisJournal';
import { createLinuxAnalysisRunner } from '../linuxAnalysisRunner';
import { openDerivedStore } from '../../derived/derivedStore';
import { createDerivativeWorkers } from '../derivativeWorkers';
import { orientationTransform, mapPoint } from '../../../shared/geometry';

async function fixture(bytes: Buffer, orientation = 1, width = 8, height = 6) {
  const f = await storeFixture(), original = f.job(bytes);
  await f.store.reserve(original.job.id, bytes.length);
  const candidate = await f.store.stage(original.job.id, original.attempt.id, original.entry, (async function* () { yield await Promise.resolve(bytes); })(), new AbortController().signal);
  await f.store.validateCandidate(candidate.id, { ...metadata, format: 'png', width, height, orientation }, 'image');
  await f.publish(original);
  f.config.workerRuntimeDirectory = fileURLToPath(new URL('../../../dist/workers', import.meta.url));
  f.config.analysisRuntimeDirectory = fileURLToPath(new URL('../../../.analysis-runtime', import.meta.url));
  const authorizations = createPilotAuthorizations({ db: f.db, now: f.now });
  authorizations.grant({ submissionId: original.job.submissionId, entryIds: null, purposes: ['crop_review', 'exclusion_review'], evidenceRef: 'synthetic-quadrants', materialKind: 'synthetic', expiresAt: null }, randomUUID());
  const journal = createAnalysisJournal({ db: f.db, authorizations, now: f.now });
  const runner = createLinuxAnalysisRunner({ config: f.config, journal, now: f.now });
  const capabilities = await runner.capabilities(); expect(capabilities.stages.prepare).toEqual({ available: true, reasonCode: null });
  const derived = await openDerivedStore({ db: f.db, config: f.config, authorizations, now: f.now }); registerCleanup(() => derived.close());
  const workers = createDerivativeWorkers({ runner, journal, originals: f.store, derived, authorizations });
  const job = journal.start({ submissionId: original.job.submissionId, entryIds: null, purposes: ['crop_review', 'exclusion_review'], mode: 'manual' }, capabilities.fingerprint, randomUUID());
  const attempt = journal.claimNext()!; await derived.reserve({ jobId: job.id, attemptId: attempt.id, entryId: attempt.entryId }, 67_108_864);
  return { ...f, original, derived, workers, journal, attempt };
}
const signal = (): AbortSignal => new AbortController().signal;
describe('actual contained derivative operations', () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 8])('orientedCropHasTheRequestedPixels for EXIF %s', async orientation => {
    const pixels = Buffer.alloc(8 * 6 * 3);
    for (let y = 0; y < 6; y++) for (let x = 0; x < 8; x++) pixels.set(x < 4 ? y < 3 ? [255, 0, 0] : [0, 0, 255] : y < 3 ? [0, 255, 0] : [255, 255, 0], (y * 8 + x) * 3);
    const bytes = await sharp(pixels, { raw: { width: 8, height: 6, channels: 3 } }).withMetadata({ orientation }).png().toBuffer();
    const f = await fixture(bytes, orientation);
    const preparation = await f.store.withRetainedInput(f.attempt.entryId, { kind: 'analysis', id: f.attempt.id }, source => f.workers.prepare(f.attempt, source, signal()));
    const prepared = preparation.prepared, expected = orientationTransform(8, 6, orientation);
    expect(prepared.sourceToUpright).toEqual(expected.matrix); expect(prepared.uprightWidth).toBe(expected.width);
    const sourcePixel = { x: 1.5, y: 1.5 }, p = mapPoint(expected.matrix, sourcePixel), edge = mapPoint(expected.matrix, { x: 7.5, y: 5.5 });
    const crops = await f.workers.render(f.attempt, prepared, [p, edge].map(point => ({ purpose: 'crop_review', generation: f.attempt.permits[0].generation, reviewId: randomUUID(), reviewRevision: 1, cropId: randomUUID(), box: { x: Math.floor(point.x), y: Math.floor(point.y), width: 1, height: 1 } })), signal());
    const crop = crops.artifacts[0]; expect(crop.width).toBe(1); expect(crop.height).toBe(1); expect(crop.width).toBeLessThanOrEqual(512);
    const decoded = await sharp(await readFile(crop.path)).raw().toBuffer(); expect([...decoded]).toEqual([255, 0, 0]);
    expect([...(await sharp(await readFile(crops.artifacts[1].path)).raw().toBuffer())]).toEqual([255, 255, 0]);
    const ref = f.db.connection.prepare('SELECT sha256 FROM media_refs WHERE entry_id=?').get(f.attempt.entryId)!;
    expect(ref.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(f.journal.workers().every(run => run.state === 'stopped')).toBe(true);
  });
  it('derivativesStripPrivateMetadataAndCompositeTransparentPixels', async () => {
    const bytes = await sharp({ create: { width: 8, height: 6, channels: 4, background: '#00000000' } }).withMetadata({ orientation: 1, density: 300 }).png().toBuffer();
    const f = await fixture(bytes), preparation = await f.store.withRetainedInput(f.attempt.entryId, { kind: 'analysis', id: f.attempt.id }, source => f.workers.prepare(f.attempt, source, signal()));
    for (const artifact of preparation.generation.artifacts.filter(a => a.kind !== 'rgb')) {
      const info = await sharp(await readFile(artifact.path)).metadata();
      expect(info.exif).toBeUndefined(); expect(info.icc).toBeUndefined(); expect(info.xmp).toBeUndefined(); expect(info.hasAlpha).toBe(false);
    }
    const rgb = preparation.generation.artifacts.find(a => a.kind === 'rgb')!;
    expect([...(await readFile(rgb.path))].every(value => value === 255)).toBe(true);
    const mask = await f.workers.raster(f.attempt, preparation.prepared, null, { draftId: randomUUID(), entryId: f.attempt.entryId, preparedId: preparation.prepared.id, basisRunId: null, baseReviewRevision: 0, operations: [{ kind: 'rectangle', mode: 'exclude', box: { x: 0, y: 0, width: 4, height: 6 } }], digest: 'a'.repeat(64) }, signal());
    expect(mask.artifacts[0].pixelsSha256).toMatch(/^[a-f0-9]{64}$/);
    const decoded = await sharp(await readFile(mask.artifacts[0].path)).raw().toBuffer({ resolveWithObject: true });
    expect([...decoded.data.subarray(0, decoded.info.channels * 8)].filter(Boolean)).toHaveLength(decoded.info.channels * 4);
    await expect(f.workers.render(f.attempt, preparation.prepared, Array.from({ length: 65 }, () => ({ purpose: 'crop_review', generation: f.attempt.permits[0].generation, reviewId: randomUUID(), reviewRevision: 1, cropId: randomUUID(), box: { x: 0, y: 0, width: 1, height: 1 } })), signal())).rejects.toThrow('crop_preview_limit');
  });
  it('corruptedSourceCannotProducePreparedMedia', async () => {
    const f = await fixture(Buffer.from('corrupt static image'));
    await expect(f.store.withRetainedInput(f.attempt.entryId, { kind: 'analysis', id: f.attempt.id }, source => f.workers.prepare(f.attempt, source, signal()))).rejects.toThrow('image_decode_failed');
    expect(f.journal.workers().every(run => run.state === 'stopped')).toBe(true);
  });
  it('boundsLargeCropWhileKeepingTheFullSourceGeometry', async () => {
    const bytes = await sharp({ create: { width: 640, height: 320, channels: 3, background: '#ff0000' } }).png().toBuffer();
    const f = await fixture(bytes, 1, 640, 320);
    const preparation = await f.store.withRetainedInput(f.attempt.entryId, { kind: 'analysis', id: f.attempt.id }, source => f.workers.prepare(f.attempt, source, signal()));
    expect(preparation.prepared).toMatchObject({ uprightWidth: 640, uprightHeight: 320, analysisWidth: 640, analysisHeight: 320 });
    const cropId = randomUUID();
    const crops = await f.workers.render(f.attempt, preparation.prepared, [{ purpose: 'crop_review', generation: f.attempt.permits[0].generation, reviewId: randomUUID(), reviewRevision: 1, cropId, box: { x: 0, y: 0, width: 640, height: 320 } }], signal());
    expect(crops.cropArtifacts).toEqual([{ cropId, artifactId: crops.artifacts[0].id }]);
    expect(crops.artifacts[0]).toMatchObject({ width: 512, height: 256 });
    expect(crops.artifacts[0].bytes).toBeLessThanOrEqual(524_288);
    expect(preparation.prepared.uprightWidth).toBe(640);
  });
});
