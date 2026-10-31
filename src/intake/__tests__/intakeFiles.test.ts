import { describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { mkdir, open, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { temporaryDirectory } from '../../__tests__/fixtures';
import { openIntakeFiles } from '../intakeFiles';

describe('private intake files', () => {
  it('retries partial filesystem writes without skipping bytes', async () => {
    const directory = await temporaryDirectory(); const files = await openIntakeFiles(directory); const id = randomUUID(); await files.create(id);
    const probe = await open(join(directory, 'probe'), 'w');
    const prototype = Object.getPrototypeOf(probe) as { write(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesWritten: number }> };
    // Preserve the prototype method, then invoke it with the actual handle via call.
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const original = prototype.write; await probe.close();
    const spy = vi.spyOn(prototype, 'write').mockImplementation(function(this: FileHandle, buffer, offset, length, position) {
      return original.call(this, buffer, offset, Math.min(length, 2), position);
    });
    try {
      expect(await files.appendAndSync(id, 0, Readable.from([Buffer.from('abcde')]), 5, new AbortController().signal)).toBe(5);
      expect(await readFile(join(directory, 'intake', id + '.bin'), 'utf8')).toBe('abcde');
    } finally { spy.mockRestore(); }
  });
  it('creates private files, streams writes, truncates tails, hashes, and removes durably', async () => {
    const directory = await temporaryDirectory(); const files = await openIntakeFiles(directory); const id = randomUUID();
    await files.create(id);
    expect((await stat(join(directory, 'intake'))).mode & 0o777).toBe(0o700);
    expect((await stat(join(directory, 'intake', id + '.bin'))).mode & 0o777).toBe(0o600);
    const signal = new AbortController().signal;
    expect(await files.appendAndSync(id, 0, Readable.from([Buffer.from('abcde')]), 5, signal)).toBe(5);
    await files.truncateAndSync(id, 3);
    expect(await readFile(join(directory, 'intake', id + '.bin'), 'utf8')).toBe('abc');
    expect(await files.sha256(id, signal)).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    await expect(files.create(id)).rejects.toThrow();
    expect(await files.listIds()).toEqual([id]);
    expect(await files.freeBytes()).toBeGreaterThan(0n);
    await files.removeAndSync(id); await files.removeAndSync(id);
    expect(await files.size(id)).toBeNull();
  });
  it('rejects unsafe IDs and non-regular or symlinked storage', async () => {
    const directory = await temporaryDirectory(); const files = await openIntakeFiles(directory);
    for (const id of ['../escape', '/', 'x', randomUUID() + '/x']) await expect(files.create(id)).rejects.toThrow('invalid_upload_id');
    const id = randomUUID(); await symlink('/tmp', join(directory, 'intake', id + '.bin'));
    await expect(files.size(id)).rejects.toThrow('unsafe_intake_path');
    await expect(openIntakeFiles(directory)).rejects.toThrow('unsafe_intake_path');
    const second = await temporaryDirectory(); await symlink(directory, join(second, 'intake'));
    await expect(openIntakeFiles(second)).rejects.toThrow('unsafe_intake_path');
    const third = await temporaryDirectory(); await mkdir(join(third, 'intake'), { mode: 0o700 });
    await mkdir(join(third, 'intake', randomUUID() + '.bin'));
    await expect(openIntakeFiles(third)).rejects.toThrow('unsafe_intake_path');
  });
  it('rejects unexpected entries instead of removing them', async () => {
    const directory = await temporaryDirectory(); await mkdir(join(directory, 'intake'), { mode: 0o700 });
    await writeFile(join(directory, 'intake', 'notes'), 'retained');
    await expect(openIntakeFiles(directory)).rejects.toThrow('unexpected_intake_entry');
    expect(await readFile(join(directory, 'intake', 'notes'), 'utf8')).toBe('retained');
  });
});
