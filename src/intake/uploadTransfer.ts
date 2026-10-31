import type { Readable } from 'node:stream';
import { StudioError } from '../errors';
import { FREE_HEADROOM_BYTES, PATCH_BYTES } from './intakeTypes';
import type { IntakeFiles, UploadJournal } from './intakeTypes';

export async function appendUpload(deps: { journal: UploadJournal; files: IntakeFiles; now: () => number; signal: AbortSignal }, id: string, offset: number, source: Readable): Promise<number> {
  const { journal, files, now, signal } = deps;
  const row = journal.get(id);
  if (!row) throw new StudioError(404, 'upload_not_found');
  if (['cancelled', 'expired', 'retired'].includes(row.state) || (row.state === 'uploading' && row.expiresAt <= now())) throw new StudioError(410, 'upload_gone');
  if (!Number.isSafeInteger(offset) || offset < 0 || offset !== row.committedBytes) throw new StudioError(409, 'upload_offset_conflict');
  if (['verifying', 'bytes_verified'].includes(row.state) && offset === row.declaredBytes) {
    const abort = (): void => { source.destroy(new StudioError(408, 'upload_aborted')); };
    signal.addEventListener('abort', abort, { once: true });
    try {
      signal.throwIfAborted();
      for await (const chunk of source as AsyncIterable<unknown>) {
        if (!(chunk instanceof Uint8Array) || chunk.byteLength) throw new StudioError(409, 'upload_not_writable');
      }
      signal.throwIfAborted(); return offset;
    } finally { signal.removeEventListener('abort', abort); }
  }
  if (row.state !== 'uploading') throw new StudioError(409, 'upload_not_writable');
  if (await files.size(id) !== offset) {
    journal.transition(id, ['uploading'], { state: 'failed', failureCode: 'stored_bytes_missing_or_changed' });
    throw new StudioError(507, 'intake_storage_unavailable');
  }
  const maxBytes = Math.min(PATCH_BYTES, row.declaredBytes - offset);
  if (await files.freeBytes() < BigInt(FREE_HEADROOM_BYTES + maxBytes)) throw new StudioError(507, 'intake_storage_unavailable');
  try {
    const next = await files.appendAndSync(id, offset, source, maxBytes, signal);
    signal.throwIfAborted();
    journal.transition(id, ['uploading'], { committedBytes: next, state: next === row.declaredBytes ? 'verifying' : 'uploading' });
    return next;
  } catch (error) {
    try {
      const size = await files.size(id);
      if (size === null || size < offset) throw new Error('acknowledged_bytes_missing');
      await files.truncateAndSync(id, offset);
    } catch { journal.transition(id, ['uploading'], { state: 'failed', failureCode: 'storage_rollback_failed' }); }
    if (error instanceof StudioError) throw error;
    if (signal.aborted) throw new StudioError(408, 'upload_aborted');
    throw new StudioError(507, 'intake_storage_unavailable');
  }
}
