import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { createUploadJournal } from '../uploadJournal';
import type { UploadState } from '../intakeTypes';
import { createStudioRegistry } from '../../submissions/registry';
import { studioMigrations, applyStudioMigrations } from '../../storage/migrations';
import { DatabaseSync } from '../../storage/sqliteRuntime';
import { openStudioDatabase } from '../../storage/database';
import { studioId, temporaryDirectory, workspaceFixture } from '../../__tests__/fixtures';

async function fixture(bytes = 1_000_000_000) {
  const f = await workspaceFixture();
  const registry = createStudioRegistry(f.db, () => 1_790_000_000_000);
  const input = { projectId: registry.createProject('Set').id, photographerId: registry.createPhotographer('Credit').id, name: 'Batch', declaredBytes: bytes };
  const key = randomUUID(); const { submission } = registry.createSubmission(input, key);
  const journal = createUploadJournal(f.db, () => 1_790_000_000_000);
  return { ...f, registry, journal, input, key, submission };
}

describe('upload reservations', () => {
  it('reservesOneFullDeclaredLength', async () => {
    const f = await fixture();
    const first = f.journal.reserve(f.submission.id, 10_737_418_240);
    expect(first.record).toMatchObject({ submissionId: f.submission.id, state: 'allocating', committedBytes: 0, declaredBytes: 1_000_000_000, expiresAt: 1_790_604_800_000 });
    expect(f.journal.capacity(10_737_418_240)).toEqual({ limitBytes: 10_737_418_240, reservedBytes: 1_000_000_000, availableBytes: 9_737_418_240, activeUploadId: first.record.id });
    expect(f.journal.reserve(f.submission.id, 10_737_418_240)).toEqual({ record: first.record, replayed: true });
    expect(f.journal.list()).toHaveLength(1);
    expect(() => f.journal.reserve(randomUUID(), 10_737_418_240)).toThrow('submission_not_found');
  });
  it('replaysBeforeCheckingAnotherActiveUpload', async () => {
    const f = await fixture();
    const first = f.journal.reserve(f.submission.id, 10_737_418_240).record;
    f.journal.transition(first.id, ['allocating'], { state: 'failed', failureCode: 'storage_failure' });
    const second = f.registry.createSubmission(f.input, randomUUID()).submission;
    f.journal.reserve(second.id, 10_737_418_240);
    expect(f.journal.reserve(f.submission.id, 10_737_418_240).record.id).toBe(first.id);
    const third = f.registry.createSubmission(f.input, randomUUID()).submission;
    expect(() => f.journal.reserve(third.id, 10_737_418_240)).toThrow('studio_upload_active');
    expect(f.journal.list()).toHaveLength(2);
  });
  it('changes registration reads and replay to the current upload state', async () => {
    const f = await fixture();
    expect(f.registry.getSubmission(f.submission.id)?.state).toBe('awaiting_upload');
    const upload = f.journal.reserve(f.submission.id, 10_737_418_240).record;
    f.journal.transition(upload.id, ['allocating'], { state: 'uploading' });
    expect(f.registry.getSubmission(f.submission.id)?.state).toBe('uploading');
    expect(f.registry.createSubmission(f.input, f.key).submission.state).toBe('uploading');
    expect(f.registry.listSubmissions(0, 100).items[0].state).toBe('uploading');
  });
  it('retains failed, deleting, rejected, and verified reservations until durable cleanup', async () => {
    const f = await fixture();
    for (const state of ['failed', 'rejected', 'bytes_verified', 'deleting'] as const) {
      const submission = f.registry.createSubmission(f.input, randomUUID()).submission;
      const upload = f.journal.reserve(submission.id, 10_737_418_240).record;
      f.journal.transition(upload.id, ['allocating'], { state });
    }
    expect(f.journal.capacity(10_737_418_240).reservedBytes).toBe(4_000_000_000);
    const deleting = f.journal.list().find(row => row.state === 'deleting')!;
    f.journal.transition(deleting.id, ['deleting'], { state: 'cancelled', deleteReason: 'cancelled' });
    expect(f.journal.capacity(10_737_418_240).reservedBytes).toBe(3_000_000_000);
    expect(() => f.journal.capacity(2_000_000_000)).toThrow('intake_quota_below_reserved');
  });
  it('admits an exact quota boundary and rolls back an over-budget reservation', async () => {
    const f = await fixture();
    const first = f.journal.reserve(f.submission.id, 1_000_000_000).record;
    f.journal.transition(first.id, ['allocating'], { state: 'failed' });
    expect(f.journal.capacity(1_000_000_000).availableBytes).toBe(0);
    const next = f.registry.createSubmission(f.input, randomUUID()).submission;
    expect(() => f.journal.reserve(next.id, 1_000_000_000)).toThrow('intake_quota_exceeded');
    expect(f.journal.getForSubmission(next.id)).toBeNull();
  });
  it('enforces offset and expected-state constraints atomically', async () => {
    const f = await fixture(3); const upload = f.journal.reserve(f.submission.id, 1_000_000_000).record;
    expect(() => f.journal.transition(upload.id, ['uploading'], { committedBytes: 1 })).toThrow('upload_state_conflict');
    expect(() => f.journal.transition(upload.id, ['allocating'], { committedBytes: 4 })).toThrow();
    expect(f.journal.get(upload.id)).toEqual(upload);
    for (const state of ['allocating', 'uploading', 'verifying'] satisfies UploadState[]) {
      f.journal.transition(upload.id, [f.journal.get(upload.id)!.state], { state });
      const next = f.registry.createSubmission(f.input, randomUUID()).submission;
      expect(() => f.journal.reserve(next.id, 1_000_000_000)).toThrow('studio_upload_active');
    }
  });
  it('preservesExistingSubmissionAndReplayThroughMigration', async () => {
    const directory = await temporaryDirectory(); await mkdir(join(directory, 'db'));
    const connection = new DatabaseSync(join(directory, 'db/studio.sqlite'));
    applyStudioMigrations(connection, studioMigrations.slice(0, 2));
    connection.prepare('INSERT INTO workspace_meta VALUES(1,?)').run(studioId);
    connection.exec("INSERT INTO photographers VALUES('p','Credit',1); INSERT INTO projects VALUES('j','Set',1)");
    connection.exec("INSERT INTO submissions VALUES(9,'s','j','p','Batch',3,NULL,'studio_contribution','awaiting_upload',1)");
    connection.exec("INSERT INTO submission_idempotency VALUES('key','digest','s')"); connection.close();
    const db = await openStudioDatabase({ dataDirectory: directory, studioId });
    try {
      expect(db.connection.prepare('SELECT * FROM submission_idempotency').get()).toEqual({ key: 'key', digest: 'digest', submission_id: 's' });
      expect(createStudioRegistry(db, Date.now).getSubmission('s')).toMatchObject({ id: 's', seq: 9, state: 'awaiting_upload', photographerId: 'p' });
      expect(db.connection.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally { await db.close(); }
  });
});
