import { createHash, randomUUID } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';
import sharp from 'sharp';
import { expect } from 'vitest';
import { metadata, storeFixture } from '../../originals/__tests__/fixtures';
import { registerCleanup } from '../../__tests__/fixtures';
import { emptyImportCounts } from '../../imports/importTypes';
import { createPilotAuthorizations } from '../pilotAuthorizations';
import { createAnalysisJournal } from '../analysisJournal';
import { openDerivedStore } from '../../derived/derivedStore';
import { createAnalysisCoordinator } from '../analysisCoordinator';
import { createAnalysisService } from '../analysisService';
import type { AnalysisAttempt, AnalysisRunner, AnalysisWorkers, ArtifactOwner, ArtifactSpec, VisionResult } from '../analysisTypes';
import type { AnalysisCapabilities, AnalysisRequest, PreparedImage } from '../../../shared/analysisDtos';

export function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void; const promise = new Promise<void>(accept => { resolve = accept; }); return { promise, resolve };
}
function maskPng(): Buffer {
  const chunk = (type: string, bytes: Buffer): Buffer => { const body = Buffer.concat([Buffer.from(type), bytes]), out = Buffer.alloc(bytes.length + 12); out.writeUInt32BE(bytes.length); body.copy(out, 4); out.writeUInt32BE(crc32(body), out.length - 4); return out; };
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 0, 0, 0, 0])), chunk('IDAT', deflateSync(Buffer.from([0, 0]))), chunk('IEND', Buffer.alloc(0))]);
}
export async function coordinatorFixture(options: { count?: number; concurrency?:number; recover?: boolean; infer?: (attempt: AnalysisAttempt,signal:AbortSignal) => Promise<VisionResult | undefined>;
  recognition?:(attempt:AnalysisAttempt,signal:AbortSignal)=>Promise<void> } = {}) {
  const f = await storeFixture(), original = f.job(), entries = [original.entry];
  await f.store.reserve(original.job.id, 3 * (options.count ?? 1));
  const header = original.entry.header; if (!header) throw new Error('missing fixture header');
  for (let index = 1; index < (options.count ?? 1); index++) {
    const entry = f.imports.checkpointEntry(original.job.id, original.attempt.id, index + 1, { kind: 'image', header: { ...header, ordinal: index + 1, name: `x${index}.jpg` } });
    entries.push(entry);
  }
  for (const entry of entries) {
    const candidate = await f.store.stage(original.job.id, original.attempt.id, entry, (async function* () { yield await Promise.resolve(original.bytes); })(), new AbortController().signal);
    await f.store.validateCandidate(candidate.id, metadata, 'image');
  }
  f.imports.transition(original.job.id, original.attempt.id, ['hashing'], { state: 'publishing' });
  await f.store.publish(original.job.id, original.attempt.id, { state: 'completed', counts: { ...emptyImportCounts(), entries: entries.length, importedImages: entries.length, originalBytes: entries.length * 3 }, declarations: { unresolvedEntries: 0, issueCodes: [] }, completedAt: f.now() });
  const authorizations = createPilotAuthorizations({ db: f.db, now: f.now });
  authorizations.grant({ submissionId: original.job.submissionId, entryIds: null, purposes: ['crop_review', 'exclusion_review'], evidenceRef: 'controlled-worker-boundary', materialKind: 'synthetic', expiresAt: null }, randomUUID());
  const config={...f.config,analysisConcurrency:options.concurrency??1};
  const journal = createAnalysisJournal({ db: f.db, authorizations, now: f.now,concurrency:config.analysisConcurrency });
  const derived = await openDerivedStore({ config: f.config, db: f.db, authorizations, now: f.now }); registerCleanup(() => derived.close());
  const capability = { available: true, reasonCode: null } as const;
  const caps: AnalysisCapabilities = { fingerprint: 'a'.repeat(64), stages: { prepare: capability, face: capability, person: capability, segment: capability, render: capability } };
  let blocked = false;
  const runner: AnalysisRunner = {
    capabilities: () => Promise.resolve(caps), start: () => Promise.reject(new Error('use controlled worker boundary')),
    stop(run) { if (!blocked) journal.updateWorker(run.id, { state: 'stopped' }); return Promise.resolve({ code: null, signal: null, reasonCode: blocked ? 'worker_stop_unconfirmed' : null, confirmedStopped: !blocked }); },
    async recover(runs) { const stoppedRunIds: string[] = [], blockedRunIds: string[] = []; for (const run of runs.filter(row => row.state !== 'stopped')) ((await this.stop(run)).confirmedStopped ? stoppedRunIds : blockedRunIds).push(run.id); return { stoppedRunIds, blockedRunIds }; },
  };
  const displayed = await sharp({ create: { width: 1, height: 1, channels: 3, background: '#ff0000' } }).webp({ lossless: true }).toBuffer();
  const calls: string[] = [];
  const owner = (a: AnalysisAttempt): ArtifactOwner => ({ jobId: a.jobId, attemptId: a.id, entryId: a.entryId });
  const stage = (a: AnalysisAttempt, kind: Parameters<typeof derived.stage>[1], bytes: Buffer, encoding: ArtifactSpec['encoding']) => derived.stage(owner(a), kind, (async function* () { yield await Promise.resolve(bytes); })(), { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), encoding, width: 1, height: 1, pixelsSha256: encoding === 'mask8' ? createHash('sha256').update(bytes).digest('hex') : encoding === 'png' ? createHash('sha256').update(Buffer.from([0])).digest('hex') : null });
  const workers: AnalysisWorkers = {
    async prepare(a, source) {
      calls.push('prepare'); const rgb = await stage(a, 'rgb', Buffer.from([255, 0, 0]), 'rgb8'), preview = await stage(a, 'preview', displayed, 'webp'), thumbnail = await stage(a, 'thumbnail', displayed, 'webp');
      const prepared: PreparedImage = { id: randomUUID(), entryId: a.entryId, sourceSha256: source.sha256, encodedWidth: 1, encodedHeight: 1, uprightWidth: 1, uprightHeight: 1, orientation: 1, sourceToUpright: [1, 0, 0, 0, 1, 0, 0, 0, 1], analysisWidth: 1, analysisHeight: 1, uprightToAnalysis: [1, 0, 0, 0, 1, 0, 0, 0, 1], preprocessingId: 'a'.repeat(64), previewId: preview.id, thumbnailId: thumbnail.id };
      return { prepared, rgbArtifactId: rgb.id, generation: { artifacts: [rgb, preview, thumbnail], uses: [preview, thumbnail].flatMap(artifact => a.permits.map(permit => ({ artifactId: artifact.id, permit, preparedId: prepared.id, reviewId: null, reviewRevision: null }))) } };
    },
    async infer(a,_prepared,_rgb,signal) {
      calls.push('face'); if (a.permits.some(p => p.purpose === 'exclusion_review')) calls.push('person', 'segment');
      const override = await options.infer?.(a,signal); if (override) return override;
      const mask = a.permits.some(p => p.purpose === 'exclusion_review') ? await stage(a, 'mask_work', Buffer.from([0]), 'mask8') : null;
      return { faceRegions: [], personRegions: [], maskWorkArtifactId: mask?.id ?? null, completeness: 'proposed', reasonCodes: [] };
    },
    async raster(a, prepared, baseMask, edits) {
      calls.push('raster'); const artifact = await stage(a, baseMask?.kind === 'mask_work' && edits.operations.length === 0 ? 'auto_mask' : 'effective_mask', maskPng(), 'png');
      return { artifacts: [artifact], uses: [{ artifactId: artifact.id, permit: a.permits.find(p => p.purpose === 'exclusion_review')!, preparedId: prepared.id, reviewId: null, reviewRevision: null }] };
    },
    async render(a, prepared, targets) {
      calls.push('render'); const artifacts = await Promise.all(targets.map(() => stage(a, 'crop_preview', displayed, 'webp')));
      return { artifacts: [...artifacts].reverse(), cropArtifacts: artifacts.map((artifact, i) => ({ artifactId: artifact.id, cropId: targets[i].cropId })), uses: artifacts.map((artifact, i) => ({ artifactId: artifact.id, permit: a.permits.find(p => p.purpose === 'crop_review')!, preparedId: prepared.id, reviewId: targets[i].reviewId, reviewRevision: targets[i].reviewRevision })) };
    },
  };
  const coordinator = createAnalysisCoordinator({ config, db: f.db, journal, authorizations, originals: f.store, derived, workers, runner, now: f.now,
    recognition:options.recognition }); registerCleanup(() => coordinator.close());
  const analysis = createAnalysisService({ db: f.db, journal, coordinator, authorizations, runner, derived, now: f.now, concurrency:config.analysisConcurrency });
  if (options.recover !== false) await coordinator.recover({ deferWake: true });
  const request: AnalysisRequest = { submissionId: original.job.submissionId, entryIds: null, purposes: ['crop_review'], mode: 'automatic' };
  const waitForJob = async (id: string, state = 'completed'): Promise<void> => { await expect.poll(() => journal.get(id)?.state).toBe(state); };
  return { ...f,config, originals: f.store, original, entries, authorizations, journal, derived, runner, caps, workers, calls, coordinator, analysis, request, waitForJob, setBlocked: (value: boolean): void => { blocked = value; } };
}
