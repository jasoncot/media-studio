import { describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import type * as FsPromises from 'node:fs/promises';
import { openStudioIntake } from '../intakeService';
import { openIntakeFiles } from '../intakeFiles';
import { intakeFixture } from './fixtures';

vi.mock('node:fs/promises', async () => {
  const actual = await vi.importActual<typeof FsPromises>('node:fs/promises');
  return { ...actual, statfs: vi.fn(actual.statfs), open: vi.fn(actual.open) };
});

describe('intake allocation and recovery', () => {
  it.each(['before_open', 'while_open'])('keeps cancellation and expiry out of live allocation %s', async stage => {
    const f = await intakeFixture(); const service = await f.open();
    const fs = await import('node:fs/promises'); const actual = await vi.importActual<typeof FsPromises>('node:fs/promises');
    let release!: () => void; let arrived!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const reached = new Promise<void>(resolve => { arrived = resolve; });
    vi.mocked(fs.open).mockImplementationOnce(async (path, flags, mode) => {
      expect(String(path)).toBe(join(f.directory, 'intake', f.journal.getForSubmission(f.submission.id)!.id + '.bin'));
      const handle = stage === 'while_open' ? await actual.open(path, flags, mode) : undefined;
      arrived(); await gate; return handle ?? actual.open(path, flags, mode);
    });
    const allocation = service.ensureUpload(f.submission.id); const settled = allocation.catch((error: unknown) => error);
    try {
      await reached;
      expect(service.getUpload(f.submission.id)?.state).toBe('allocating');
      await expect(service.cancel(f.submission.id)).rejects.toThrow('upload_busy');
      expect(service.getCapacity().reservedBytes).toBe(3);
      f.advance(604_800_000); await service.expire();
      expect(service.getUpload(f.submission.id)?.state).toBe('allocating');
    } finally { release(); await settled; }
    const result = await allocation;
    expect(result.upload.state).toBe('uploading');
    await service.cancel(f.submission.id); await service.close();
    const restarted = await f.open();
    expect(restarted.getUpload(f.submission.id)?.state).toBe('cancelled');
    expect(restarted.getCapacity().reservedBytes).toBe(0);
    expect(await (await openIntakeFiles(f.directory)).listIds()).toEqual([]);
  });
  it('allocates once and returns a relative path without using a display label', async () => {
    const f = await intakeFixture(); const service = await f.open();
    const first = await service.ensureUpload(f.submission.id);
    expect(first.upload).toMatchObject({ state: 'uploading', committedBytes: 0, uploadPath: '/api/v1/uploads/' + first.upload.id });
    expect(await service.ensureUpload(f.submission.id)).toEqual({ upload: first.upload, replayed: true });
    expect(service.getCapacity().reservedBytes).toBe(3);
    await service.close(); const restarted = await f.open();
    expect(await restarted.ensureUpload(f.submission.id)).toEqual({ upload: first.upload, replayed: true });
    await restarted.cancel(f.submission.id); await restarted.cancel(f.submission.id);
    expect(restarted.getCapacity().reservedBytes).toBe(0);
    expect(() => restarted.getResumableUpload(first.upload.id)).toThrow('upload_gone');
    expect((await restarted.ensureUpload(f.submission.id)).upload.state).toBe('cancelled');
    expect(await readFile(join(f.directory, 'intake', first.upload.id + '.bin')).catch(() => null)).toBeNull();
  });
  it.each(['missing', 'empty', 'nonempty'])('recovers an interrupted %s allocation', async kind => {
    const f = await intakeFixture(); const files = await openIntakeFiles(f.directory);
    const { record } = f.journal.reserve(f.submission.id, f.config.intakeQuotaBytes);
    if (kind !== 'missing') await files.create(record.id);
    if (kind === 'nonempty') await writeFile(join(f.directory, 'intake', record.id + '.bin'), 'x');
    const service = await f.open();
    expect(service.getUpload(f.submission.id)?.state).toBe(kind === 'nonempty' ? 'failed' : 'uploading');
    expect(service.getCapacity().reservedBytes).toBe(3);
  });
  it.each(['tail', 'short', 'missing'])('recovers an uploading file with %s bytes without lowering its durable offset', async kind => {
    const f = await intakeFixture(5); const files = await openIntakeFiles(f.directory);
    const { record } = f.journal.reserve(f.submission.id, f.config.intakeQuotaBytes);
    f.journal.transition(record.id, ['allocating'], { state: 'uploading', committedBytes: 3 });
    if (kind !== 'missing') { await files.create(record.id); await writeFile(join(f.directory, 'intake', record.id + '.bin'), kind === 'tail' ? 'abcde' : 'a'); }
    const service = await f.open();
    expect(service.getUpload(f.submission.id)).toMatchObject({ committedBytes: 3, state: kind === 'tail' ? 'uploading' : 'failed' });
    if (kind === 'tail') expect(await files.size(record.id)).toBe(3);
    else expect(() => service.getResumableUpload(record.id)).toThrow('upload_not_writable');
  });
  it('recovers a deletion intent and expires a paused upload after seven days', async () => {
    const f = await intakeFixture(); const service = await f.open(); const { upload } = await service.ensureUpload(f.submission.id);
    await service.close(); f.journal.transition(upload.id, ['uploading'], { state: 'deleting', deleteReason: 'cancelled' });
    const restarted = await f.open();
    expect(restarted.getUpload(f.submission.id)?.state).toBe('cancelled');
    const another = f.registry.createSubmission(f.input, randomUUID()).submission;
    const next = await restarted.ensureUpload(another.id); f.advance(604_800_000);
    expect(() => restarted.getResumableUpload(next.upload.id)).toThrow('upload_gone');
    await restarted.expire(); expect(restarted.getUpload(another.id)?.state).toBe('expired');
    expect(restarted.getCapacity().reservedBytes).toBe(0);
  });
  it('does not release a reservation if cleanup cannot remove the file', async () => {
    const f = await intakeFixture(); const service = await f.open(); const { upload } = await service.ensureUpload(f.submission.id);
    const path = join(f.directory, 'intake', upload.id + '.bin'); await rm(path); await mkdir(path);
    await expect(service.cancel(f.submission.id)).rejects.toThrow('intake_storage_unavailable');
    expect(service.getUpload(f.submission.id)?.state).toBe('deleting');
    expect(service.getCapacity().reservedBytes).toBe(3);
    await rm(path, { recursive: true }); await service.cancel(f.submission.id);
    expect(service.getCapacity().reservedBytes).toBe(0);
  });
  it('expires the previous paused resource before admitting another submission', async () => {
    const f = await intakeFixture(); const service = await f.open(); const first = await service.ensureUpload(f.submission.id);
    f.advance(604_800_000);
    const next = f.registry.createSubmission(f.input, randomUUID()).submission;
    const second = await service.ensureUpload(next.id);
    expect(service.getUpload(f.submission.id)?.state).toBe('expired');
    expect(second.upload.state).toBe('uploading');
    expect(service.getCapacity()).toMatchObject({ reservedBytes: 3, activeUploadId: second.upload.id });
    expect(() => service.getResumableUpload(first.upload.id)).toThrow('upload_gone');
  });
  it('rejects unknown valid files and a configured quota below retained reservations', async () => {
    const f = await intakeFixture(); const files = await openIntakeFiles(f.directory);
    await files.create(randomUUID()); await expect(f.open()).rejects.toThrow('unknown_intake_file');
    const second = await intakeFixture(1_000_000_000); const service = await second.open();
    const { upload } = await service.ensureUpload(second.submission.id); await service.close();
    second.journal.transition(upload.id, ['uploading'], { state: 'failed' });
    const next = second.registry.createSubmission(second.input, randomUUID()).submission;
    second.journal.reserve(next.id, second.config.intakeQuotaBytes);
    await expect(openStudioIntake({ config: { ...second.config, intakeQuotaBytes: 1_000_000_000 }, db: second.db, now: second.now })).rejects.toThrow('intake_quota_below_reserved');
  });
  it('checks actual disk headroom before reserving bytes', async () => {
    const f = await intakeFixture(); const service = await f.open();
    const fs = await import('node:fs/promises');
    const actual = await vi.importActual<typeof FsPromises>('node:fs/promises');
    const original = await fs.statfs(f.directory, { bigint: true });
    vi.mocked(fs.statfs).mockResolvedValueOnce({ ...original, bavail: 0n });
    try {
      await expect(service.ensureUpload(f.submission.id)).rejects.toThrow('intake_storage_unavailable');
      expect(service.getCapacity().reservedBytes).toBe(0);
    } finally { vi.mocked(fs.statfs).mockImplementation(actual.statfs); }
  });
  it('rechecks eligibility if a queued expiry candidate fails while another deletion awaits IO', async () => {
    const f = await intakeFixture(); const service = await f.open(); const first = await service.ensureUpload(f.submission.id);
    f.journal.transition(first.upload.id, ['uploading'], { state: 'deleting', deleteReason: 'cancelled' });
    f.advance(1); const next = f.registry.createSubmission(f.input, randomUUID()).submission;
    const second = f.journal.reserve(next.id, f.config.intakeQuotaBytes).record;
    const files = await openIntakeFiles(f.directory); await files.create(second.id);
    f.journal.transition(second.id, ['allocating'], { state: 'uploading' });
    f.advance(604_800_000); const sweep = service.expire();
    f.journal.transition(second.id, ['uploading'], { state: 'failed', failureCode: 'storage_rollback_failed' });
    await expect(sweep).resolves.toBeUndefined();
    expect(service.getUpload(next.id)?.state).toBe('failed'); expect(service.getCapacity().reservedBytes).toBe(3);
  });
});
