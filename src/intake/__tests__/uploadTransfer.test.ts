import { describe, expect, it, vi } from 'vitest';
import { Readable, PassThrough } from 'node:stream';
import { join } from 'node:path';
import { readFile, truncate } from 'node:fs/promises';
import { appendUpload } from '../uploadTransfer';
import { openIntakeFiles } from '../intakeFiles';
import { intakeFixture } from './fixtures';

async function fixture(bytes = 3) {
  const f = await intakeFixture(bytes); const service = await f.open();
  const { upload } = await service.ensureUpload(f.submission.id); await service.close();
  const files = await openIntakeFiles(f.directory); const controller = new AbortController();
  const append = (offset: number, source: Readable) => appendUpload({ journal: f.journal, files, now: f.now, signal: controller.signal }, upload.id, offset, source);
  return { ...f, upload, files, controller, append, path: join(f.directory, 'intake', upload.id + '.bin') };
}
const bytes = (text: string): Readable => Readable.from([Buffer.from(text)]);

describe('durable append', () => {
  it('commits short chunks and atomically schedules final verification', async () => {
    const f = await fixture();
    expect(await f.append(0, bytes('a'))).toBe(1);
    expect(f.journal.get(f.upload.id)).toMatchObject({ state: 'uploading', committedBytes: 1 });
    await expect(f.append(0, bytes('a'))).rejects.toThrow('upload_offset_conflict');
    expect(await f.append(1, bytes('bc'))).toBe(3);
    expect(f.journal.get(f.upload.id)).toMatchObject({ state: 'verifying', committedBytes: 3 });
    expect(await readFile(f.path, 'utf8')).toBe('abc');
    expect(await f.append(3, bytes(''))).toBe(3);
    await expect(f.append(3, bytes('x'))).rejects.toThrow();
    expect(f.journal.get(f.upload.id)?.committedBytes).toBe(3);
  });
  it.each(['total', 'chunk'])('rolls back streamed %s overflow instead of truncating a successful response', async mode => {
    const f = await fixture(mode === 'total' ? 3 : 5_000_000);
    const source = mode === 'total' ? Readable.from([Buffer.from('ab'), Buffer.from('cd')]) : Readable.from([Buffer.alloc(4_194_304), Buffer.from('x')]);
    await expect(f.append(0, source)).rejects.toThrow('upload_chunk_too_large');
    expect(f.journal.get(f.upload.id)?.committedBytes).toBe(0);
    expect(await f.files.size(f.upload.id)).toBe(0);
  });
  it('rolls back an interrupted chunk and allows resuming from its prior offset', async () => {
    const f = await fixture(); await f.append(0, bytes('a'));
    const source = new PassThrough(); const pending = f.append(1, source);
    source.write(Buffer.from('b')); f.controller.abort();
    await expect(pending).rejects.toThrow('upload_aborted');
    expect(await readFile(f.path, 'utf8')).toBe('a');
    expect(f.journal.get(f.upload.id)?.committedBytes).toBe(1);
  });
  it.each(['ENOSPC', 'fsync'])('retains the acknowledged prefix after %s failure', async failure => {
    const f = await fixture(); await f.append(0, bytes('a'));
    const actual = f.files.appendAndSync.bind(f.files);
    vi.spyOn(f.files, 'appendAndSync').mockImplementationOnce(async (...args) => {
      await actual(...args); throw Object.assign(new Error(failure), { code: failure });
    });
    await expect(f.append(1, bytes('b'))).rejects.toThrow('intake_storage_unavailable');
    expect(await readFile(f.path, 'utf8')).toBe('a');
    expect(f.journal.get(f.upload.id)).toMatchObject({ committedBytes: 1, state: 'uploading' });
  });
  it('marks failed and retains capacity if rollback cannot be made durable', async () => {
    const f = await fixture();
    vi.spyOn(f.files, 'truncateAndSync').mockRejectedValueOnce(new Error('disk_failed'));
    await expect(f.append(0, Readable.from([Buffer.from('ab'), Buffer.from('cd')]))).rejects.toThrow();
    expect(f.journal.get(f.upload.id)?.state).toBe('failed');
    expect(f.journal.capacity(f.config.intakeQuotaBytes).reservedBytes).toBe(3);
  });
  it('never recreates missing acknowledged bytes through rollback', async () => {
    const f = await fixture(); await f.append(0, bytes('ab')); await truncate(f.path, 1);
    await expect(f.append(2, bytes('c'))).rejects.toThrow('intake_storage_unavailable');
    expect(await readFile(f.path, 'utf8')).toBe('a');
    expect(f.journal.get(f.upload.id)).toMatchObject({ state: 'failed', committedBytes: 2 });
  });
  it('rejects concurrent mutation and settles an idle append on close', async () => {
    const f = await intakeFixture(); const service = await f.open(); const { upload } = await service.ensureUpload(f.submission.id);
    const source = new PassThrough(); const pending = service.append(upload.id, 0, source, new AbortController().signal);
    const settled = pending.catch((error: unknown) => error);
    await expect(service.cancel(f.submission.id)).rejects.toThrow('upload_busy');
    await service.close(); expect(await settled).toBeInstanceOf(Error);
    expect(f.journal.get(upload.id)).toMatchObject({ state: 'uploading', committedBytes: 0 });
  });
  it('also aborts an idle replay at a verified resource during shutdown', async () => {
    const f = await intakeFixture(); const service = await f.open(); const { upload } = await service.ensureUpload(f.submission.id);
    await service.append(upload.id, 0, bytes('abc'), new AbortController().signal);
    await vi.waitFor(() => expect(service.getUpload(f.submission.id)?.state).toBe('bytes_verified'));
    const source = new PassThrough(); const pending = service.append(upload.id, 3, source, new AbortController().signal).catch((error: unknown) => error);
    try {
      const closed = await Promise.race([service.close().then(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), 100))]);
      expect(closed).toBe(true);
    } finally { source.destroy(); await pending; await service.close(); }
  });
});
