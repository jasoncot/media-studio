import { randomUUID } from 'node:crypto';
import type { Artifact, ArtifactOwner, ArtifactSpec, Permit, PilotAuthorizations } from '../analysis/analysisTypes';
import type { DerivedCapacity, Purpose } from '../../shared/analysisDtos';
import type { StudioConfig } from '../config';
import type { StudioDatabase } from '../storage/storageTypes';
import { outstandingDerivedBytes, outstandingOriginalBytes } from '../storage/diskReservations';
import { FREE_HEADROOM_BYTES } from '../intake/intakeTypes';
import { StudioError } from '../errors';
import { requireUuid } from '../submissions/validation';
import { openDerivedFiles } from './derivedFiles';
import { validateArtifactSpec } from './derivedValidation';
import { publishDerived } from './derivedPublication';
import { cleanupDerived } from './derivedCleanup';
import type { DerivedContext, DerivedStore } from './derivedTypes';

export async function openDerivedStore(deps: { config: StudioConfig; db: StudioDatabase; authorizations: PilotAuthorizations; now: () => number }): Promise<DerivedStore> {
  const { config, db, authorizations, now } = deps, c = db.connection, files = await openDerivedFiles(config.dataDirectory);
  let closed = false, tail: Promise<unknown> = Promise.resolve();
  const shutdown = new AbortController(), readers = new Set<AsyncGenerator<Uint8Array>>();
  function serial<T>(work: () => Promise<T>): Promise<T> {
    if (closed) return Promise.reject(new StudioError(503, 'service_closing'));
    const task = tail.catch(() => {}).then(work); tail = task; return task;
  }
  const owner = (value: ArtifactOwner, active: boolean): void => {
    requireUuid(value.jobId, 'invalid_analysis_id'); requireUuid(value.attemptId, 'invalid_attempt_id'); requireUuid(value.entryId, 'invalid_entry_id');
    const row = c.prepare(`SELECT j.state,l.attempt_id,a.id FROM analysis_attempts a JOIN analysis_jobs j ON j.id=a.job_id
      LEFT JOIN analysis_active_attempts l ON l.attempt_id=a.id AND l.job_id=a.job_id AND l.entry_id=a.entry_id AND l.work_item_id=a.work_item_id
      WHERE a.id=? AND a.job_id=? AND a.entry_id=? AND a.fingerprint=j.fingerprint`).get(value.attemptId, value.jobId, value.entryId);
    if (!row || active && (row.attempt_id !== value.attemptId || !['processing', 'publishing'].includes(String(row.state)))) throw new StudioError(409, 'analysis_attempt_conflict');
  };
  const stopped = (jobId: string, attemptId?: string): void => {
    const running = attemptId ? c.prepare("SELECT 1 FROM analysis_worker_runs WHERE job_id=? AND attempt_id=? AND state!='stopped'").get(jobId, attemptId)
      : c.prepare("SELECT 1 FROM analysis_worker_runs WHERE job_id=? AND state!='stopped'").get(jobId);
    if (running) throw new StudioError(409, 'media_in_use');
  };
  const artifact = (id: string): Artifact & { state: string; committed: boolean } => {
    requireUuid(id, 'invalid_artifact_id'); const row = c.prepare('SELECT * FROM derived_artifacts WHERE id=?').get(id);
    if (!row) throw new StudioError(404, 'derivative_not_found');
    const committed = row.committed === 1, state = String(row.state), jobId = String(row.job_id);
    return { ...JSON.parse(String(row.metadata_json)) as ArtifactSpec, id, owner: { jobId, attemptId: String(row.attempt_id), entryId: String(row.entry_id) }, kind: row.kind as Artifact['kind'], state, committed, path: files.path(jobId, id, committed || state === 'promoting') };
  };
  const permitForRef = (row: Record<string, unknown>): Permit => ({ entryId: String(row.entry_id), purpose: row.purpose as Purpose, generation: Number(row.generation), grantId: String(row.grant_id) });
  const ctx: DerivedContext = { config, db, authorizations, now, files, owner, stopped, artifact, permitForRef, activeInputPins: new Set() };
  function capacity(): DerivedCapacity {
    const reservedBytes = Number(c.prepare('SELECT COALESCE(SUM(bytes),0) AS n FROM derived_reservations').get()?.n);
    const committedBytes = Number(c.prepare("SELECT COALESCE(SUM(json_extract(metadata_json,'$.bytes')),0) AS n FROM derived_artifacts WHERE committed=1").get()?.n);
    const chargedBytes = reservedBytes + committedBytes;
    if (!Number.isSafeInteger(chargedBytes) || chargedBytes > config.derivedQuotaBytes) throw new StudioError(507, 'derived_quota_below_reserved');
    return { limitBytes: config.derivedQuotaBytes, reservedBytes, committedBytes, chargedBytes, freeBudgetBytes: config.derivedQuotaBytes - chargedBytes };
  }
  async function scan(): Promise<void> {
    for (const file of await files.scan()) {
      const row = c.prepare('SELECT job_id FROM derived_artifacts WHERE id=?').get(file.id);
      if (!row || file.jobId !== null && row.job_id !== file.jobId) throw new Error('unknown_derived_file');
    }
  }
  capacity(); await scan();
  return {
    capacity,
    reserve(value, bytes) { return serial(async () => {
      owner(value, true);
      if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > 67_108_864) throw new StudioError(422, 'invalid_derived_reservation');
      const old = c.prepare('SELECT bytes FROM derived_reservations WHERE attempt_id=?').get(value.attemptId);
      if (old) return;
      const free = await files.freeBytes();
      // Read competing claims after statfs, within the same synchronous admission turn.
      const intake = BigInt(Number(c.prepare("SELECT COALESCE(SUM(declared_bytes-committed_bytes),0) AS n FROM studio_uploads WHERE state NOT IN ('cancelled','expired','retired')").get()?.n));
      if (free < BigInt(bytes) + intake + outstandingOriginalBytes(db) + outstandingDerivedBytes(db) + BigInt(FREE_HEADROOM_BYTES)) throw new StudioError(507, 'derived_storage_unavailable');
      db.transaction(() => {
        owner(value, true); if (capacity().freeBudgetBytes < bytes) throw new StudioError(507, 'derived_quota_exceeded');
        c.prepare('INSERT INTO derived_reservations VALUES(?,?,?,?)').run(value.attemptId, value.jobId, value.entryId, bytes);
      });
    }); },
    stage(value, kind, source, expected) { return serial(async () => {
      owner(value, true); validateArtifactSpec(kind, expected); const id = randomUUID();
      db.transaction(() => {
        const reservation = c.prepare('SELECT bytes FROM derived_reservations WHERE attempt_id=?').get(value.attemptId);
        const pending = Number(c.prepare("SELECT COALESCE(SUM(json_extract(metadata_json,'$.bytes')),0) AS n FROM derived_artifacts WHERE attempt_id=? AND committed=0").get(value.attemptId)?.n);
        if (!reservation || pending + expected.bytes > Number(reservation.bytes)) throw new StudioError(507, 'derived_reservation_exceeded');
        if (kind === 'crop_preview' && Number(c.prepare("SELECT COUNT(*) AS n FROM derived_artifacts WHERE entry_id=? AND attempt_id=? AND kind='crop_preview'").get(value.entryId, value.attemptId)?.n) >= 64) throw new StudioError(422, 'crop_preview_limit');
        c.prepare("INSERT INTO derived_artifacts(id,job_id,attempt_id,entry_id,kind,state,metadata_json,created_at) VALUES(?,?,?,?,?,'writing',?,?)").run(id, value.jobId, value.attemptId, value.entryId, kind, JSON.stringify(expected), now());
      });
      try {
        await files.write(value.jobId, id, source, expected, shutdown.signal); owner(value, true);
        await files.verify(files.path(value.jobId, id, false), expected);
        c.prepare("UPDATE derived_artifacts SET state='staged',written_bytes=? WHERE id=?").run(expected.bytes, id);
        return artifact(id);
      } catch (error) {
        c.prepare("UPDATE derived_artifacts SET state='deleting' WHERE id=?").run(id);
        try { await files.remove(value.jobId, id); c.prepare('DELETE FROM derived_artifacts WHERE id=?').run(id); }
        catch { c.prepare('UPDATE analysis_jobs SET cleanup_pending=1 WHERE id=?').run(value.jobId); throw new StudioError(507, 'derived_cleanup_failed'); }
        throw error;
      }
    }); },
    publish: (value, uses, commit) => serial(() => publishDerived(ctx, value, uses, commit)),
    finishImage: value => serial(async () => { owner(value, false); await cleanupDerived(ctx, value.jobId, value.attemptId); }),
    cleanupOwner: jobId => serial(() => cleanupDerived(ctx, jobId)),
    async withInput(artifactId, value, purpose, work) {
      if (closed) throw new StudioError(503, 'service_closing'); owner(value, true);
      const permit = authorizations.requirePermit(value.entryId, purpose), input = artifact(artifactId);
      const permits = JSON.parse(String(c.prepare('SELECT permits_json FROM analysis_attempts WHERE id=?').get(value.attemptId)!.permits_json)) as Permit[];
      if (input.owner.entryId !== value.entryId || !['staged', 'published'].includes(input.state) || !permits.some(p => p.entryId === permit.entryId && p.purpose === permit.purpose && p.generation === permit.generation && p.grantId === permit.grantId)) throw new StudioError(409, 'derivative_owner_conflict');
      if (purpose !== 'exclusion_review' && ['mask_work', 'auto_mask', 'effective_mask'].includes(input.kind) || purpose !== 'crop_review' && input.kind === 'crop_preview') throw new StudioError(403, 'purpose_not_authorized');
      if (input.owner.attemptId !== value.attemptId && !c.prepare('SELECT 1 FROM derived_refs WHERE artifact_id=? AND entry_id=? AND purpose=? AND generation=? AND grant_id=?').get(input.id, permit.entryId, permit.purpose, permit.generation, permit.grantId)) throw new StudioError(404, 'derivative_not_found');
      const pin = randomUUID();
      c.prepare('INSERT INTO derived_job_pins VALUES(?,?,?,?,?,?)').run(pin, input.id, value.jobId, value.attemptId, value.entryId, now());
      ctx.activeInputPins.add(pin);
      try {
        await files.verify(input.path, input); owner(value, true); authorizations.assertCurrent(permit);
        const result = await work({ ...input, pinId: pin });
        if (c.prepare("SELECT 1 FROM analysis_worker_runs WHERE attempt_id=? AND state!='stopped'").get(value.attemptId)) throw new StudioError(409, 'media_in_use');
        return result;
      } finally {
        ctx.activeInputPins.delete(pin);
        // Preserve a callback's error and its durable pin if its worker did not stop.
        if (!c.prepare("SELECT 1 FROM analysis_worker_runs WHERE attempt_id=? AND state!='stopped'").get(value.attemptId)) c.prepare('DELETE FROM derived_job_pins WHERE id=?').run(pin);
      }
    },
    async withRead(refId, permit, work) {
      if (closed) throw new StudioError(503, 'service_closing'); authorizations.assertCurrent(permit); requireUuid(refId, 'invalid_derivative_id');
      const ref = c.prepare('SELECT * FROM derived_refs WHERE id=?').get(refId);
      if (!ref || ref.entry_id !== permit.entryId || ref.purpose !== permit.purpose || ref.generation !== permit.generation || ref.grant_id !== permit.grantId) throw new StudioError(404, 'derivative_not_found');
      const value = artifact(String(ref.artifact_id));
      if (!value.committed || value.state !== 'published' || value.kind === 'rgb' || value.kind === 'mask_work') throw new StudioError(404, 'derivative_not_found');
      const pin = randomUUID(); c.prepare('INSERT INTO derived_read_pins VALUES(?,?,?,?)').run(pin, value.id, refId, now());
      const source = files.read(value.path, shutdown.signal);
      async function* checked(): AsyncGenerator<Uint8Array> { for await (const chunk of source) { authorizations.assertCurrent(permit); yield chunk; } }
      const reader = checked(); readers.add(reader);
      try {
        await files.verify(value.path, value); authorizations.assertCurrent(permit);
        return await work(reader, { mime: value.encoding === 'png' ? 'image/png' : 'image/webp', bytes: value.bytes, width: value.width, height: value.height });
      } finally { await reader.return(undefined); await source.return(undefined); readers.delete(reader); c.prepare('DELETE FROM derived_read_pins WHERE id=?').run(pin); }
    },
    recover() { return serial(async () => {
      if (readers.size || c.prepare("SELECT 1 FROM analysis_worker_runs WHERE state!='stopped'").get() || c.prepare("SELECT 1 FROM import_worker_runs WHERE state!='stopped'").get()) throw new StudioError(409, 'media_in_use');
      c.prepare('DELETE FROM derived_read_pins').run(); c.prepare('DELETE FROM derived_job_pins').run(); await scan();
      for (const row of c.prepare('SELECT id FROM analysis_jobs').all()) await cleanupDerived(ctx, String(row.id));
      for (const row of c.prepare('SELECT id FROM derived_artifacts WHERE committed=1').all()) { const value = artifact(String(row.id)); await files.verify(value.path, value); }
    }); },
    async close() { if (closed) return; closed = true; shutdown.abort(); await Promise.allSettled([...readers].map(reader => reader.return(undefined))); await tail.catch(() => {}); },
  };
}
