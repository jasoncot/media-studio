import type { StudioConfig } from '../config';
import { StudioError } from '../errors';
import { outstandingDerivedBytes, outstandingOriginalBytes } from '../storage/diskReservations';
import type { StudioDatabase } from '../storage/storageTypes';
import { requireUuid } from '../submissions/validation';
import { createUploadGuard } from './uploadGuard';
import { openIntakeFiles } from './intakeFiles';
import { FREE_HEADROOM_BYTES } from './intakeTypes';
import type { DeleteReason, StudioIntake, UploadRecord, UploadStatus, WithUploadGuard } from './intakeTypes';
import { createUploadJournal } from './uploadJournal';
import { appendUpload } from './uploadTransfer';
import { createUploadVerifier } from './uploadVerification';

function status(row: UploadRecord): UploadStatus {
  return { id: row.id, submissionId: row.submissionId, state: row.state, declaredBytes: row.declaredBytes, committedBytes: row.committedBytes,
    createdAt: row.createdAt, expiresAt: row.expiresAt, actualSha256: row.actualSha256, failureCode: row.failureCode, uploadPath: '/api/v1/uploads/' + row.id };
}

export async function openStudioIntake(deps: { config: StudioConfig; db: StudioDatabase; now: () => number; uploadGuard?: WithUploadGuard }): Promise<StudioIntake> {
  const { config, db, now } = deps;
  const journal = createUploadJournal(db, now); journal.capacity(config.intakeQuotaBytes);
  const files = await openIntakeFiles(config.dataDirectory);
  const guard = deps.uploadGuard ?? createUploadGuard(); const pending = new Set<Promise<unknown>>();
  let closed = false; let closing: Promise<void> | undefined;
  const shutdown = new AbortController();
  const withUploadGuard: WithUploadGuard = async (id, work) => {
    if (closed) throw new StudioError(503, 'service_closing');
    const operation = guard(id, work); pending.add(operation);
    try { return await operation; } finally { pending.delete(operation); if (!closed) verifier?.wake(); }
  };
  const requireSubmission = (id: string): void => {
    requireUuid(id, 'invalid_submission_id');
    if (!db.connection.prepare('SELECT 1 FROM submissions WHERE id=?').get(id)) throw new StudioError(404, 'submission_not_found');
  };
  const requireLive = (submissionId: string): void => {
    if (db.connection.prepare('SELECT 1 FROM media_withdrawals WHERE submission_id=?').get(submissionId)) throw new StudioError(410, 'media_withdrawn');
  };
  const deleteUpload = async (row: UploadRecord, reason: DeleteReason): Promise<void> => {
    if (row.state === 'cancelled' || row.state === 'expired' || row.state === 'retired') return;
    if (db.connection.prepare('SELECT 1 FROM archive_leases WHERE upload_id=?').get(row.id)) throw new StudioError(409, 'archive_in_use');
    const deleting = journal.transition(row.id, [row.state], { state: 'deleting', deleteReason: row.deleteReason ?? reason });
    try { await files.removeAndSync(row.id); }
    catch {
      journal.transition(row.id, ['deleting'], { failureCode: 'storage_cleanup_failed' });
      throw new StudioError(507, 'intake_storage_unavailable');
    }
    journal.transition(row.id, ['deleting'], { state: deleting.deleteReason!, failureCode: null });
  };
  const expired = (row: UploadRecord): boolean => (row.state === 'allocating' || row.state === 'uploading') && row.expiresAt <= now();
  const allocate = async (row: UploadRecord): Promise<void> => {
    const size = await files.size(row.id);
    if (size !== null && size !== 0) { journal.transition(row.id, ['allocating'], { state: 'failed', failureCode: 'unexpected_allocation_bytes' }); return; }
    // An interrupted allocation has acknowledged no bytes; recreate an empty
    // entry so both the file and its directory are durably published again.
    if (size === 0) await files.removeAndSync(row.id);
    await files.create(row.id);
    journal.transition(row.id, ['allocating'], { state: 'uploading' });
  };
  for (const id of await files.listIds()) {
    const row = journal.get(id);
    if (!row) throw new Error('unknown_intake_file');
    if (row.state === 'cancelled' || row.state === 'expired' || row.state === 'retired') throw new Error('deleted_upload_has_bytes');
  }
  for (const row of journal.list()) {
    if (row.state === 'deleting' || expired(row)) { await deleteUpload(row, row.deleteReason ?? 'expired'); continue; }
    if (row.state === 'allocating') { await allocate(row); continue; }
    if (row.state === 'cancelled' || row.state === 'expired' || row.state === 'retired' || row.state === 'failed' || row.state === 'rejected') continue;
    const size = await files.size(row.id);
    if (size === null || size < row.committedBytes || (row.state !== 'uploading' && size !== row.declaredBytes)) {
      journal.transition(row.id, [row.state], { state: 'failed', failureCode: 'stored_bytes_missing_or_changed' });
    } else if (size > row.committedBytes) await files.truncateAndSync(row.id, row.committedBytes);
  }
  const expire = async (): Promise<void> => {
    if (closed) return;
    for (const row of journal.list()) {
      if (row.state !== 'deleting' && !expired(row)) continue;
      try {
        await withUploadGuard(row.id, async () => {
          const current = journal.get(row.id);
          if (current && (current.state === 'deleting' || expired(current))) await deleteUpload(current, current.deleteReason ?? 'expired');
        });
      }
      catch (error) { if (!(error instanceof StudioError) || !['upload_busy', 'archive_in_use', 'intake_storage_unavailable'].includes(error.code)) throw error; }
    }
  };
  const verifier = createUploadVerifier({ journal, files, withUploadGuard }); verifier.wake();
  const timer = setInterval(() => { void expire().catch(() => { /* Persisted deletion intents retry on the next sweep. */ }).then(() => verifier?.wake()); }, 60_000); timer.unref();
  return {
    async ensureUpload(submissionId): Promise<{ upload: UploadStatus; replayed: boolean }> {
      requireSubmission(submissionId);
      requireLive(submissionId);
      return withUploadGuard('submission:' + submissionId, async () => {
        await expire();
        const previous = journal.getForSubmission(submissionId);
        if (previous) return { upload: status(previous), replayed: true };
        const capacity = journal.capacity(config.intakeQuotaBytes);
        if (capacity.activeUploadId) throw new StudioError(409, 'studio_upload_active');
        const bytes = Number(db.connection.prepare('SELECT declared_bytes FROM submissions WHERE id=?').get(submissionId)?.declared_bytes);
        if (bytes > capacity.availableBytes) throw new StudioError(507, 'intake_quota_exceeded');
        const free = await files.freeBytes();
        const unwritten = journal.list().filter(row => !['cancelled', 'expired', 'retired'].includes(row.state)).reduce((sum, row) => sum + BigInt(row.declaredBytes - row.committedBytes), 0n);
        if (free < BigInt(bytes) + unwritten + outstandingOriginalBytes(db) + outstandingDerivedBytes(db) + BigInt(FREE_HEADROOM_BYTES)) throw new StudioError(507, 'intake_storage_unavailable');
        if (closed) throw new StudioError(503, 'service_closing');
        requireLive(submissionId);
        const result = journal.reserve(submissionId, config.intakeQuotaBytes);
        // Reserve and acquire the UUID guard without yielding: cancellation and
        // expiry must not delete a file that allocation is still publishing.
        try { await withUploadGuard(result.record.id, () => allocate(result.record)); }
        catch { journal.transition(result.record.id, ['allocating'], { state: 'failed', failureCode: 'storage_allocation_failed' }); throw new StudioError(507, 'intake_storage_unavailable'); }
        return { upload: status(journal.get(result.record.id)!), replayed: false };
      });
    },
    getUpload(submissionId): UploadStatus | null { requireSubmission(submissionId); const row = journal.getForSubmission(submissionId); return row ? status(row) : null; },
    getResumableUpload(id): UploadStatus {
      requireUuid(id, 'invalid_upload_id'); const row = journal.get(id);
      if (!row) throw new StudioError(404, 'upload_not_found');
      requireLive(row.submissionId);
      if (row.state === 'cancelled' || row.state === 'expired' || row.state === 'retired' || expired(row)) throw new StudioError(410, 'upload_gone');
      if (!['uploading', 'verifying', 'bytes_verified'].includes(row.state)) throw new StudioError(409, 'upload_not_writable');
      return status(row);
    },
    getCapacity: () => journal.capacity(config.intakeQuotaBytes),
    async append(id, offset, source, signal): Promise<number> {
      return withUploadGuard(id, () => { const row = journal.get(id); if (row) requireLive(row.submissionId); return appendUpload({ journal, files, now, signal: AbortSignal.any([signal, shutdown.signal]) }, id, offset, source); });
    },
    async cancel(submissionId): Promise<void> {
      requireSubmission(submissionId); const row = journal.getForSubmission(submissionId);
      if (row) await withUploadGuard(row.id, () => deleteUpload(journal.get(row.id)!, 'cancelled'));
    },
    async retire(submissionId): Promise<void> {
      requireSubmission(submissionId); const row = journal.getForSubmission(submissionId);
      if (row) await withUploadGuard(row.id, async () => {
        const current = journal.get(row.id)!;
        if (current.state !== 'bytes_verified' && current.state !== 'retired' && !(current.state === 'deleting' && current.deleteReason === 'retired')) throw new StudioError(409, 'upload_not_retirable');
        await deleteUpload(current, 'retired');
      });
    },
    expire,
    close(): Promise<void> { closing ??= (async () => { closed = true; clearInterval(timer); shutdown.abort(); await verifier?.close(); await Promise.allSettled([...pending]); })(); return closing; },
  };
}
