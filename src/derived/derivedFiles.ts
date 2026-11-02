import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { lstat, mkdir, open, readdir, realpath, rename, statfs, unlink } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { StudioError } from '../errors';
import { requireUuid } from '../submissions/validation';
import { validateDisplayedBytes } from './derivedValidation';
import type { DerivedFiles } from './derivedTypes';
const missing = (error: unknown): boolean => error instanceof Error && 'code' in error && error.code === 'ENOENT';
async function sync(path: string): Promise<void> {
  const fd = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await fd.sync(); } finally { await fd.close(); }
}
async function directory(path: string, create = false): Promise<void> {
  if (create) try { await mkdir(path, { mode: 0o700 }); await sync(dirname(path)); } catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error; }
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.mode & 0o077 || await realpath(path) !== resolve(path)) throw new Error('unsafe_derived_path');
}
export async function openDerivedFiles(dataDirectory: string): Promise<DerivedFiles> {
  const root = join(dataDirectory, 'derived'), jobs = join(root, 'jobs'), objects = join(root, 'objects');
  await directory(root, true); await directory(jobs, true); await directory(objects, true);
  if ((await lstat(jobs)).dev !== (await lstat(objects)).dev) throw new Error('derived_cross_device');
  for (const name of await readdir(root)) if (name !== 'jobs' && name !== 'objects') throw new Error('unexpected_derived_entry');
  const path = (jobId: string, id: string, published: boolean): string => published ? join(objects, requireUuid(id, 'invalid_artifact_id') + '.bin') : join(jobs, requireUuid(jobId, 'invalid_analysis_id'), requireUuid(id, 'invalid_artifact_id') + '.part');
  async function checked(file: string): Promise<boolean> {
    if (!/^(?:jobs\/[a-f0-9-]{36}\/[a-f0-9-]{36}\.part|objects\/[a-f0-9-]{36}\.bin)$/.test(relative(root, file))) throw new Error('unsafe_derived_path');
    try {
      await directory(dirname(file)); const stat = await lstat(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.mode & 0o077 || stat.nlink !== 1) throw new Error('unsafe_derived_path');
      return true;
    } catch (error) { if (missing(error)) return false; throw error; }
  }
  async function* read(file: string, signal: AbortSignal): AsyncGenerator<Uint8Array> {
    signal.throwIfAborted(); if (!await checked(file)) throw new Error('derived_file_missing');
    const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try { for await (const chunk of fd.createReadStream({ autoClose: false, highWaterMark: 65_536, signal })) yield chunk as Buffer; }
    finally { await fd.close(); }
  }
  return {
    path, read, exists: checked,
    async write(jobId, id, source, expected, signal) {
      const file = path(jobId, id, false); await directory(dirname(file), true);
      const fd = await open(file, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      let count = 0; const hash = createHash('sha256');
      try {
        for await (const bytes of source) {
          signal.throwIfAborted();
          if (!(bytes instanceof Uint8Array) || bytes.byteLength > expected.bytes - count) throw new StudioError(422, 'derivative_size_mismatch');
          let offset = 0;
          while (offset < bytes.length) { signal.throwIfAborted(); const result = await fd.write(bytes, offset, bytes.length - offset, count + offset); if (result.bytesWritten <= 0) throw new Error('derived_write_stalled'); offset += result.bytesWritten; }
          hash.update(bytes); count += bytes.length;
        }
        if (count !== expected.bytes || hash.digest('hex') !== expected.sha256) throw new StudioError(422, 'derivative_integrity_failed');
        signal.throwIfAborted(); await fd.sync();
      } finally { await fd.close(); }
      await sync(dirname(file));
    },
    async verify(file, expected) {
      const chunks: Buffer[] = [], hash = createHash('sha256'); let bytes = 0;
      for await (const chunk of read(file, new AbortController().signal)) {
        bytes += chunk.length; if (bytes > expected.bytes) throw new StudioError(507, 'derived_storage_corrupt'); hash.update(chunk);
        if (expected.encoding === 'webp' || expected.encoding === 'png') chunks.push(Buffer.from(chunk));
      }
      if (bytes !== expected.bytes || hash.digest('hex') !== expected.sha256) throw new StudioError(507, 'derived_storage_corrupt');
      if (chunks.length) validateDisplayedBytes(Buffer.concat(chunks), expected);
    },
    async promote(jobId, id) {
      const from = path(jobId, id, false), to = path(jobId, id, true);
      if (await checked(to)) { if (await checked(from)) throw new Error('duplicate_derived_file'); await sync(objects); return; }
      if (!await checked(from)) throw new Error('derived_file_missing');
      await rename(from, to); await sync(objects); await sync(dirname(from));
    },
    async remove(jobId, id) {
      for (const published of [false, true]) {
        const file = path(jobId, id, published);
        if (await checked(file)) await unlink(file);
        try { await sync(dirname(file)); } catch (error) { if (!missing(error)) throw error; }
      }
    },
    async freeBytes() { const stat = await statfs(root, { bigint: true }); return stat.bavail * stat.bsize; },
    async scan() {
      const found: Array<{ jobId: string | null; id: string; published: boolean }> = [];
      for (const jobId of await readdir(jobs)) {
        requireUuid(jobId, 'unexpected_derived_entry'); await directory(join(jobs, jobId));
        for (const name of await readdir(join(jobs, jobId))) { if (!name.endsWith('.part')) throw new Error('unexpected_derived_entry'); const id = requireUuid(name.slice(0, -5), 'unexpected_derived_entry'); await checked(path(jobId, id, false)); found.push({ jobId, id, published: false }); }
      }
      for (const name of await readdir(objects)) { if (!name.endsWith('.bin')) throw new Error('unexpected_derived_entry'); const id = requireUuid(name.slice(0, -4), 'unexpected_derived_entry'); await checked(path('', id, true)); found.push({ jobId: null, id, published: true }); }
      return found;
    },
  };
}
