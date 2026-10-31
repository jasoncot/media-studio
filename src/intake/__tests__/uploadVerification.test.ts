import { describe, expect, it, vi } from 'vitest';
import { Readable } from 'node:stream';
import { createUploadVerifier } from '../uploadVerification';
import { openIntakeFiles } from '../intakeFiles';
import { intakeFixture } from './fixtures';
import { registerCleanup } from '../../__tests__/fixtures';

const digest = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';

describe('byte verification', () => {
  it.each([undefined, digest, '0'.repeat(64)])('verifies stored bytes against the optional declaration %s', async declared => {
    const f = await intakeFixture(3, declared); const service = await f.open(); const { upload } = await service.ensureUpload(f.submission.id);
    expect(await service.append(upload.id, 0, Readable.from([Buffer.from('abc')]), new AbortController().signal)).toBe(3);
    await vi.waitFor(() => expect(service.getUpload(f.submission.id)?.state).toBe(declared?.startsWith('0') ? 'rejected' : 'bytes_verified'));
    const status = service.getUpload(f.submission.id)!;
    expect(status.actualSha256).toBe(digest);
    expect(status.failureCode).toBe(declared?.startsWith('0') ? 'sha256_mismatch' : null);
    expect(service.getCapacity().reservedBytes).toBe(3);
    if (status.state === 'bytes_verified') {
      expect(await service.append(upload.id, 3, Readable.from([]), new AbortController().signal)).toBe(3);
      expect(service.getUpload(f.submission.id)).toEqual(status);
    }
  });
  it('recovers durable verification work independently of a finish callback', async () => {
    const f = await intakeFixture(); const first = await f.open(); const { upload } = await first.ensureUpload(f.submission.id); await first.close();
    const files = await openIntakeFiles(f.directory);
    await files.appendAndSync(upload.id, 0, Readable.from([Buffer.from('abc')]), 3, new AbortController().signal);
    f.journal.transition(upload.id, ['uploading'], { state: 'verifying', committedBytes: 3 });
    const restarted = await f.open();
    await vi.waitFor(() => expect(restarted.getUpload(f.submission.id)?.state).toBe('bytes_verified'));
    expect(restarted.getUpload(f.submission.id)).toMatchObject({ id: upload.id, actualSha256: digest });
  });
  it('coalesces wakes, holds the mutation guard, and leaves aborted work recoverable', async () => {
    const f = await intakeFixture(); const first = await f.open(); const { upload } = await first.ensureUpload(f.submission.id); await first.close();
    const files = await openIntakeFiles(f.directory); await files.appendAndSync(upload.id, 0, Readable.from([Buffer.from('abc')]), 3, new AbortController().signal);
    f.journal.transition(upload.id, ['uploading'], { state: 'verifying', committedBytes: 3 });
    let held = false; let began!: () => void; const started = new Promise<void>(resolve => { began = resolve; });
    vi.spyOn(files, 'sha256').mockImplementation((_id, signal) => new Promise((_resolve, reject) => {
      began(); signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }));
    const verifier = createUploadVerifier({ journal: f.journal, files, withUploadGuard: async (_id, work) => { held = true; try { return await work(); } finally { held = false; } } });
    registerCleanup(() => verifier.close()); verifier.wake(); verifier.wake(); await started;
    expect(held).toBe(true); await verifier.close(); expect(held).toBe(false);
    expect(f.journal.get(upload.id)?.state).toBe('verifying');
  });
});
