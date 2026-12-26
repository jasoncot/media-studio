import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { intakeFixture } from '../../intake/__tests__/fixtures';
import { createImportJournal } from '../importJournal';
import type { ImportSettings } from '../importTypes';

const settings: ImportSettings = { manifestPath: 'manifest.csv', defaults: { profileRef: null, permissionRef: null }, folders: [] };
async function ready() {
  const f = await intakeFixture();
  const row = f.journal.reserve(f.submission.id, f.config.intakeQuotaBytes).record;
  f.journal.transition(row.id, ['allocating'], { state: 'bytes_verified', committedBytes: 3, actualSha256: 'a'.repeat(64) });
  return { ...f, upload: row, imports: createImportJournal(f.db, f.now) };
}

describe('import journal', () => {
  it('stores entries through 100,000 and rejects larger ordinals', async () => {
    const f = await ready();
    const { job } = f.imports.start(f.upload.id, settings, randomUUID(), 'test-v1');
    const attempt = f.imports.claimNext('test-v1')!;
    f.imports.checkpointEntry(job.id, attempt.id, 100_000, { kind: 'manifest' });
    expect(f.imports.entry(job.id, 100_000)).toMatchObject({ ordinal: 100_000, kind: 'manifest' });
    expect(() => f.imports.checkpointEntry(job.id, attempt.id, 100_001, {})).toThrow('invalid_entry_ordinal');
  });
  it('startAndLeaseCommitTogether', async () => {
    const f = await ready();
    f.db.connection.exec("CREATE TRIGGER fail_lease BEFORE INSERT ON archive_leases BEGIN SELECT RAISE(ABORT,'lease failure'); END");
    expect(() => f.imports.start(f.upload.id, settings, randomUUID(), 'test-v1')).toThrow('lease failure');
    expect(f.imports.getForSubmission(f.submission.id)).toBeNull();
    f.db.connection.exec('DROP TRIGGER fail_lease');
    const first = f.imports.start(f.upload.id, settings, randomUUID(), 'test-v1');
    expect(first.job.state).toBe('queued');
    expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM archive_leases').get()?.n).toBe(1);
    expect(createImportJournal(await f.reopen(), f.now).get(first.job.id)?.id).toBe(first.job.id);
  });
  it('replayBeforeAvailabilityAndQueueChecks', async () => {
    const f = await ready(); const key = randomUUID();
    const first = f.imports.start(f.upload.id, settings, key, 'test-v1');
    f.journal.transition(f.upload.id, ['bytes_verified'], { state: 'retired' });
    expect(f.imports.start(f.upload.id, settings, key, 'unavailable').job.id).toBe(first.job.id);
    expect(f.imports.start(f.upload.id, settings, randomUUID(), 'unavailable').job.id).toBe(first.job.id);
    expect(() => f.imports.start(f.upload.id, { ...settings, manifestPath: null }, key, 'test-v1')).toThrow('import_request_conflict');
    expect(() => f.imports.start(f.upload.id, { ...settings, manifestPath: null }, randomUUID(), 'test-v1')).toThrow('import_settings_conflict');
  });
  it('enforces one active attempt and four queued jobs', async () => {
    const f = await ready(); f.imports.start(f.upload.id, settings, randomUUID(), 'test-v1');
    const attempt = f.imports.claimNext('test-v1')!;
    expect(f.imports.claimNext('test-v1')).toBeNull();
    for (let index = 0; index < 5; index++) {
      const submission = f.registry.createSubmission(f.input, randomUUID()).submission;
      const upload = f.journal.reserve(submission.id, f.config.intakeQuotaBytes).record;
      f.journal.transition(upload.id, ['allocating'], { state: 'bytes_verified', committedBytes: 3, actualSha256: 'a'.repeat(64) });
      if (index < 4) f.imports.start(upload.id, settings, randomUUID(), 'test-v1');
      else expect(() => f.imports.start(upload.id, settings, randomUUID(), 'test-v1')).toThrow('import_queue_full');
    }
    expect(() => f.imports.transition(attempt.jobId, randomUUID(), ['hashing'], { state: 'completed' })).toThrow('import_attempt_conflict');
    const first = f.imports.checkpointEntry(attempt.jobId, attempt.id, 1, { outcome: 'not_processed' });
    expect(f.imports.checkpointEntry(attempt.jobId, attempt.id, 1, { reasonCode: 'retry' }).id).toBe(first.id);
    expect(() => f.imports.releaseArchiveLease(attempt.jobId)).toThrow('archive_in_use');
    f.imports.transition(attempt.jobId, attempt.id, ['hashing'], { state: 'cancelled' });
    f.imports.releaseArchiveLease(attempt.jobId);
    expect(f.db.connection.prepare('SELECT 1 FROM archive_leases WHERE job_id=?').get(attempt.jobId)).toBeUndefined();
  });
  it('does not release a lease while a prepared worker survives', async () => {
    const f = await ready(); const { job } = f.imports.start(f.upload.id, settings, randomUUID(), 'test-v1');
    const attempt = f.imports.claimNext('test-v1')!;
    const run = f.imports.prepareWorker(attempt.id, 'archive', null);
    f.imports.transition(job.id, attempt.id, ['hashing'], { state: 'cancelled' });
    expect(() => f.imports.releaseArchiveLease(job.id)).toThrow('archive_in_use');
    f.imports.updateWorker(run.id, { state: 'stopped' });
    f.imports.releaseArchiveLease(job.id);
  });
});

it('preserves every legacy upload state and offset through migration 4', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { applyStudioMigrations, studioMigrations } = await import('../../storage/migrations');
  for (const state of ['allocating', 'uploading', 'verifying', 'bytes_verified', 'rejected', 'failed', 'deleting', 'cancelled', 'expired']) {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec('PRAGMA foreign_keys=ON'); applyStudioMigrations(db, studioMigrations.filter(step => step.version <= 3));
      db.exec("INSERT INTO photographers VALUES('p','P',1); INSERT INTO projects VALUES('s','S',1); INSERT INTO submissions(id,project_id,photographer_id,name,declared_bytes,source_kind,created_at) VALUES('a','s','p','A',3,'studio_contribution',1)");
      db.prepare('INSERT INTO studio_uploads VALUES(?,?,?,?,?,?,?,?,?,?)').run('u','a',state,3,2,1,2,'hash','reason',state === 'deleting' ? 'cancelled' : null);
      const before = db.prepare('SELECT * FROM studio_uploads').get();
      applyStudioMigrations(db);
      expect(db.prepare('SELECT * FROM studio_uploads').get()).toEqual(before);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally { db.close(); }
  }
});
