import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, statfs, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { StudioError } from '../errors';
import { requireUuid } from '../submissions/validation';
import type { IntakeFiles } from './intakeTypes';

function missing(error: unknown): boolean { return error instanceof Error && 'code' in error && error.code === 'ENOENT'; }

async function syncDirectory(path: string): Promise<void> {
  const file = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await file.sync(); } finally { await file.close(); }
}

export async function openIntakeFiles(dataDirectory: string): Promise<IntakeFiles> {
  const directory = join(dataDirectory, 'intake');
  try { await mkdir(directory, { mode: 0o700 }); await syncDirectory(dataDirectory); }
  catch (error) { if (!(error instanceof Error) || !('code' in error) || error.code !== 'EEXIST') throw error; }
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) || await realpath(directory) !== resolve(directory)) throw new Error('unsafe_intake_path');
  const pathFor = (id: string): string => join(directory, requireUuid(id, 'invalid_upload_id') + '.bin');
  const size = async (id: string): Promise<number | null> => {
    try {
      const info = await lstat(pathFor(id));
      if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o077)) throw new Error('unsafe_intake_path');
      return info.size;
    } catch (error) { if (missing(error)) return null; throw error; }
  };
  const listIds = async (): Promise<string[]> => {
    const ids: string[] = [];
    for (const name of await readdir(directory)) {
      if (!/^[0-9a-f-]{36}\.bin$/.test(name)) throw new Error('unexpected_intake_entry');
      const id = name.slice(0, -4); pathFor(id); await size(id); ids.push(id);
    }
    return ids.sort();
  };
  const fileFor = async (id: string, writable: boolean): Promise<FileHandle> => {
    await size(id);
    const file = await open(pathFor(id), (writable ? constants.O_RDWR : constants.O_RDONLY) | constants.O_NOFOLLOW);
    if (!(await file.stat()).isFile()) { await file.close(); throw new Error('unsafe_intake_path'); }
    return file;
  };
  await listIds();
  return {
    size, listIds,
    async freeBytes(): Promise<bigint> { const info = await statfs(directory, { bigint: true }); return info.bavail * info.bsize; },
    async create(id): Promise<void> {
      const file = await open(pathFor(id), constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      try { await file.sync(); } finally { await file.close(); }
      await syncDirectory(directory);
    },
    async appendAndSync(id, offset, source, maxBytes, signal): Promise<number> {
      signal.throwIfAborted();
      const file = await fileFor(id, true);
      const onAbort = (): void => { source.destroy(new Error('upload_aborted')); };
      const onError = (): void => { /* The async iterator consumes this stream error. */ };
      source.on('error', onError); signal.addEventListener('abort', onAbort, { once: true });
      try {
        signal.throwIfAborted();
        if ((await file.stat()).size !== offset) throw new Error('upload_file_size_mismatch');
        signal.throwIfAborted();
        let written = 0;
        for await (const value of source as AsyncIterable<unknown>) {
          signal.throwIfAborted();
          if (!(value instanceof Uint8Array)) throw new Error('invalid_upload_chunk');
          if (value.byteLength > maxBytes - written) throw new StudioError(413, 'upload_chunk_too_large');
          let cursor = 0;
          while (cursor < value.byteLength) {
            signal.throwIfAborted();
            const result = await file.write(value, cursor, value.byteLength - cursor, offset + written + cursor);
            if (result.bytesWritten <= 0) throw new Error('upload_write_stalled');
            cursor += result.bytesWritten;
          }
          written += value.byteLength;
        }
        signal.throwIfAborted(); await file.sync(); signal.throwIfAborted();
        return offset + written;
      } finally {
        signal.removeEventListener('abort', onAbort); source.off('error', onError); await file.close();
      }
    },
    async truncateAndSync(id, offset): Promise<void> {
      const file = await fileFor(id, true);
      try { await file.truncate(offset); await file.sync(); } finally { await file.close(); }
    },
    async sha256(id, signal): Promise<string> {
      signal.throwIfAborted(); const file = await fileFor(id, false);
      try {
        const hash = createHash('sha256');
        for await (const value of file.createReadStream({ autoClose: false, signal })) hash.update(value as Buffer);
        signal.throwIfAborted(); return hash.digest('hex');
      } finally { await file.close(); }
    },
    async removeAndSync(id): Promise<void> {
      if (await size(id) !== null) await unlink(pathFor(id));
      await syncDirectory(directory);
    },
  };
}
