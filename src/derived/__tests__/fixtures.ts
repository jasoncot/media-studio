import { createHash, randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { storeFixture } from '../../originals/__tests__/fixtures';
import { createPilotAuthorizations } from '../../analysis/pilotAuthorizations';
import { openDerivedStore } from '../derivedStore';
import { registerCleanup } from '../../__tests__/fixtures';
import type { ArtifactSpec } from '../../analysis/analysisTypes';

export async function derivedFixture() {
  const f = await storeFixture(); const j = f.job(); await f.stage(j); await f.publish(j);
  const auth = createPilotAuthorizations({ db: f.db, now: f.now });
  auth.grant({ submissionId: j.job.submissionId, entryIds: [j.entry.id], purposes: ['crop_review', 'exclusion_review'], evidenceRef: 'synthetic-storage-fixture', materialKind: 'synthetic', expiresAt: null }, randomUUID());
  const jobId = randomUUID(), attemptId = randomUUID(), workId = randomUUID();
  f.db.connection.prepare(`INSERT INTO analysis_jobs(id,kind,submission_id,request_json,selection_json,settings_json,fingerprint,state,active_attempt_id,counts_json,created_at,updated_at) VALUES(?,'analysis',?,'{}','[]','{}','storage-test','processing',?,'{}',?,?)`).run(jobId, j.job.submissionId, attemptId, f.now(), f.now());
  f.db.connection.prepare(`INSERT INTO analysis_work_items(id,job_id,entry_id,ordinal,permits_json,state) VALUES(?,?,?,1,'[]','processing')`).run(workId, jobId, j.entry.id);
  const permits = [auth.requirePermit(j.entry.id, 'crop_review'), auth.requirePermit(j.entry.id, 'exclusion_review')];
  f.db.connection.prepare(`INSERT INTO analysis_attempts VALUES(?,?,?,?,1,'storage-test',?,120000,3600000,?)`).run(attemptId, jobId, workId, j.entry.id, JSON.stringify(permits), f.now());
  const owner = { jobId, attemptId, entryId: j.entry.id };
  f.db.connection.prepare('INSERT INTO analysis_active_attempts VALUES(?,?,?,?,?)').run(attemptId,jobId,workId,j.entry.id,f.now());
  const derived = await openDerivedStore({ config: f.config, db: f.db, authorizations: auth, now: f.now });
  registerCleanup(() => derived.close());
  const bytes = await sharp({ create: { width: 2, height: 1, channels: 3, background: '#ff0000' } }).webp().toBuffer();
  const spec: ArtifactSpec = { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), encoding: 'webp', width: 2, height: 1, pixelsSha256: null };
  const stream = (value: Uint8Array = bytes): AsyncIterable<Uint8Array> => (async function* () { yield await Promise.resolve(value); })();
  const use = (artifactId: string, purpose: 'crop_review' | 'exclusion_review' = 'crop_review') => ({ artifactId, permit: auth.requirePermit(j.entry.id, purpose), preparedId: null, reviewId: null, reviewRevision: null });
  return { ...f, j, auth, owner, derived, bytes, spec, stream, use };
}
