import { randomUUID } from 'node:crypto';
import type * as FsPromises from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { derivedFixture } from './fixtures';
import { openDerivedStore } from '../derivedStore';
import { registerCleanup } from '../../__tests__/fixtures';
const reservation = 67_108_864;
const faults = vi.hoisted(() => ({ unlink: false, partial: false, noSpace: false, sync: false, freeBytes: null as number | null, beforeSpace: null as (() => void) | null }));
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof FsPromises>();
  return { ...fs,
    statfs: async (...args: Parameters<typeof fs.statfs>) => {
      const stat = await fs.statfs(...args);
      if (faults.beforeSpace) { const hook = faults.beforeSpace; faults.beforeSpace = null; hook(); }
      return faults.freeBytes === null ? stat : { ...stat, bavail: BigInt(faults.freeBytes), bsize: 1n };
    },
    open: async (...args: Parameters<typeof fs.open>) => {
      const file = await fs.open(...args), sync = file.sync.bind(file), write = file.write.bind(file);
      if (String(args[0]).includes('/derived/')) {
        file.write = (async (buffer: Uint8Array, offset: number, length: number, position: number) => {
          if (faults.noSpace) throw Object.assign(new Error('synthetic_no_space'), { code: 'ENOSPC' });
          return write(buffer, offset, faults.partial ? Math.min(length, 1) : length, position);
        }) as typeof file.write;
        file.sync = async () => { if (faults.sync) throw new Error('synthetic_sync_failure'); await sync(); };
      }
      return file;
    },
    unlink: async (...args: Parameters<typeof fs.unlink>) => { if (faults.unlink && String(args[0]).includes('/derived/')) throw new Error('synthetic_unlink_failure'); return fs.unlink(...args); },
  };
});
afterEach(() => { faults.unlink = false; faults.partial = false; faults.noSpace = false; faults.sync = false; faults.freeBytes = null; faults.beforeSpace = null; });

describe('derived storage failure and recovery', () => {
  it.each(['intake', 'original', 'derived'] as const)('sharedFilesystemAdmissionCountsAllReservations after concurrent %s admission', async competing => {
    const f = await derivedFixture();
    const next = f.registry.createSubmission({ ...f.input, declaredBytes: reservation }, randomUUID()).submission;
    faults.freeBytes = 1_073_741_824 + 100_663_296;
    faults.beforeSpace = () => {
      if (competing === 'intake') f.journal.reserve(next.id, f.config.intakeQuotaBytes);
      else if (competing === 'original') f.db.connection.prepare('INSERT INTO media_reservations VALUES(?,?,?)').run(f.j.job.id, reservation, reservation);
      else {
        const attempt = randomUUID();
        const work = String(f.db.connection.prepare('SELECT id FROM analysis_work_items').get()!.id);
        f.db.connection.prepare("INSERT INTO analysis_attempts VALUES(?,?,?,?,2,'storage-test','[]',120000,3600000,?)").run(attempt, f.owner.jobId, work, f.owner.entryId, f.now());
        f.db.connection.prepare('INSERT INTO derived_reservations VALUES(?,?,?,?)').run(attempt, f.owner.jobId, f.owner.entryId, reservation);
      }
    };
    await expect(f.derived.reserve(f.owner, reservation)).rejects.toThrow('derived_storage_unavailable');
    expect(f.db.connection.prepare('SELECT 1 FROM derived_reservations WHERE attempt_id=?').get(f.owner.attemptId)).toBeUndefined();
  });
  it('originalAdmissionIncludesOutstandingDerivedBytes', async () => {
    const f = await derivedFixture(); await f.derived.reserve(f.owner, reservation);
    const next = f.job(Buffer.alloc(reservation));
    faults.freeBytes = 1_073_741_824 + 100_663_296;
    await expect(f.store.reserve(next.job.id, reservation)).rejects.toThrow('original_storage_unavailable');
  });
  it('intakeAdmissionIncludesOutstandingDerivedBytes', async () => {
    const f = await derivedFixture(); await f.derived.reserve(f.owner, reservation);
    faults.freeBytes = 1_073_741_824 + 100_663_296;
    const submission = f.registry.createSubmission({ ...f.input, declaredBytes: reservation }, randomUUID()).submission;
    const intake = await f.open();
    await expect(intake.ensureUpload(submission.id)).rejects.toThrow('intake_storage_unavailable');
  });
  it('finishesShortWritesAndKeepsTheExactArtifactBytes', async () => {
    const f = await derivedFixture(); await f.derived.reserve(f.owner, reservation); faults.partial = true;
    const artifact = await f.derived.stage(f.owner, 'preview', f.stream(), f.spec); faults.partial = false;
    await f.derived.publish(f.owner, [f.use(artifact.id)]); await f.derived.finishImage(f.owner);
    expect(f.derived.capacity().committedBytes).toBe(f.bytes.length);
  });
  it.each(['noSpace', 'sync'] as const)('retainsChargesAndRecoversAfter %s', async fault => {
    const f = await derivedFixture(); await f.derived.reserve(f.owner, reservation); faults[fault] = true;
    await expect(f.derived.stage(f.owner, 'preview', f.stream(), f.spec)).rejects.toThrow();
    faults[fault] = false;
    expect(f.derived.capacity().chargedBytes).toBe(reservation);
    expect(f.db.connection.prepare('SELECT * FROM derived_refs').all()).toEqual([]);
    await f.derived.recover(); expect(f.derived.capacity().chargedBytes).toBe(0);
  });
  it('unlinkFailureKeepsPublishedBytesChargedUntilPhysicalCleanup', async () => {
    const f = await derivedFixture(); await f.derived.reserve(f.owner, reservation);
    const artifact = await f.derived.stage(f.owner, 'preview', f.stream(), f.spec);
    await f.derived.publish(f.owner, [f.use(artifact.id)]); await f.derived.finishImage(f.owner);
    const permit = f.auth.requirePermit(f.owner.entryId, 'crop_review');
    f.auth.revoke(permit.grantId, { expectedRevision: 1, purposes: ['crop_review'], entryIds: null }, randomUUID());
    faults.unlink = true;
    await expect(f.derived.cleanupOwner(f.owner.jobId)).rejects.toThrow('synthetic_unlink_failure');
    expect(f.derived.capacity().chargedBytes).toBe(f.bytes.length);
    faults.unlink = false; await f.derived.recover(); expect(f.derived.capacity().chargedBytes).toBe(0);
  });
  it('recoversPromotionBeforeReferencesWithoutPublishingStaleResults', async () => {
    const f = await derivedFixture(); await f.derived.reserve(f.owner, reservation);
    const artifact = await f.derived.stage(f.owner, 'preview', f.stream(), f.spec);
    f.db.connection.exec("CREATE TRIGGER stop_derived_refs BEFORE INSERT ON derived_refs BEGIN SELECT RAISE(ABORT,'derived_publication_crash'); END");
    await expect(f.derived.publish(f.owner, [f.use(artifact.id)])).rejects.toThrow('derived_publication_crash');
    expect(f.derived.capacity().chargedBytes).toBe(reservation);
    f.db.connection.exec('DROP TRIGGER stop_derived_refs'); await f.derived.close();
    const reopened = await openDerivedStore({ config: f.config, db: f.db, now: f.now, authorizations: f.auth }); registerCleanup(() => reopened.close());
    await reopened.recover();
    expect(f.db.connection.prepare('SELECT * FROM derived_refs').all()).toEqual([]);
    expect(f.db.connection.prepare('SELECT * FROM derived_publications').all()).toEqual([]);
    expect(reopened.capacity().chargedBytes).toBe(0);
  });
  it('recoveryCannotClearPinsOrChargesWhileAWorkerIsUnconfirmed', async () => {
    const f = await derivedFixture(); await f.derived.reserve(f.owner, reservation);
    const run = randomUUID();
    f.db.connection.prepare("INSERT INTO analysis_worker_runs(id,job_id,attempt_id,entry_id,studio_id,kind,unit_name,state) VALUES(?,?,?,?,?,'prepare',?,'prepared')").run(run, f.owner.jobId, f.owner.attemptId, f.owner.entryId, f.db.studioId, 'analysis-unit-' + run);
    await expect(f.derived.recover()).rejects.toThrow('media_in_use');
    expect(f.derived.capacity().chargedBytes).toBe(reservation);
    await expect(f.store.withRetainedInput(f.owner.entryId, { kind: 'analysis', id: f.owner.attemptId }, async () => {})).rejects.toThrow('media_in_use');
    await expect(f.store.recover()).rejects.toThrow('media_in_use');
    expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM source_pins').get()?.n).toBe(1);
    f.db.connection.prepare("UPDATE analysis_worker_runs SET state='stopped'").run();
    await f.store.recover(); await f.derived.recover();
    expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM source_pins').get()?.n).toBe(0);
    expect(f.derived.capacity().chargedBytes).toBe(0);
  });
  it('aNativeInputPinSurvivesItsCallbackUntilTheWorkerIsStopped', async () => {
    const f = await derivedFixture(); await f.derived.reserve(f.owner, reservation);
    const artifact = await f.derived.stage(f.owner, 'preview', f.stream(), f.spec);
    const run = randomUUID();
    await expect(f.derived.withInput(artifact.id, f.owner, 'crop_review', input => {
      expect(input.path).toBe(artifact.path);
      expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM derived_job_pins').get()?.n).toBe(1);
      f.db.connection.prepare("INSERT INTO analysis_worker_runs(id,job_id,attempt_id,entry_id,studio_id,kind,unit_name,state) VALUES(?,?,?,?,?,'render',?,'prepared')").run(run, f.owner.jobId, f.owner.attemptId, f.owner.entryId, f.db.studioId, 'input-unit-' + run);
      return Promise.resolve();
    })).rejects.toThrow('media_in_use');
    expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM derived_job_pins').get()?.n).toBe(1);
    await expect(f.derived.finishImage(f.owner)).rejects.toThrow('media_in_use');
    f.db.connection.prepare("UPDATE analysis_worker_runs SET state='stopped'").run();
    await f.derived.recover();
    expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM derived_job_pins').get()?.n).toBe(0);
    expect(f.derived.capacity().chargedBytes).toBe(0);
  });
});
