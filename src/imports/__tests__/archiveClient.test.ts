import { describe, expect, it, vi } from 'vitest';
import { createArchiveClient } from '../archiveClient';
import { ARCHIVE_WORKER_MS, ENTRY_TIMEOUT_MS } from '../importTypes';
import { coordinatorFixture } from './coordinatorFixtures';
import type { WorkerControl, WorkerMessage } from '../../workers/workerTypes';
import { isArchivePrefix } from '../archivePolicy';
describe('entry classification before decoding', () => {
  it('detects archives under misleading image names', () => {
    for (const bytes of [Buffer.from('504b0304','hex'),Buffer.from('526172211a0700','hex'),Buffer.from('377abcaf271c','hex'),Buffer.from('1f8b','hex'),Buffer.from('425a68','hex'),Buffer.from('fd377a585a00','hex'),Buffer.from('28b52ffd','hex')]) expect(isArchivePrefix(bytes)).toBe(true);
    const tar=Buffer.alloc(512);tar.write('ustar',257);expect(isArchivePrefix(tar)).toBe(true);
    expect(isArchivePrefix(Buffer.from('ordinary text'))).toBe(false);
  });
});

describe('long-running ZIP reader', () => {
  async function setup(mode: 'stall' | 'changed' | 'normal') {
    const f = await coordinatorFixture();
    const attempt = f.journal.claimNext('test-v1')!;
    const { headers } = await f.archives.inventory(attempt, f.path, new AbortController().signal);
    const starts: number[] = [];
    const stopped = new Set<string>();
    f.runner.start = (run, input) => {
      starts.push(input.remainingMs);
      const message = (type: WorkerControl['type'], payload: unknown): WorkerControl =>
        ({ protocol:1, jobId:attempt.jobId, attemptId:attempt.id, runId:run.id, type, payload });
      const exit = { code:0, signal:null, reasonCode:null, confirmedStopped:true };
      async function* messages(): AsyncGenerator<WorkerMessage> {
        for (const header of headers) yield message('entry', mode === 'changed' && starts.length > 1 ? { ...header, crc32:1 } : header);
        yield message('inventory_end', { count:headers.length });
        if (mode === 'stall' && starts.length === 1) {
          yield message('entry_begin', { ordinal:1 });
          await new Promise<void>(() => {});
        }
        yield message('prefix', { ordinal:2, base64:'YWJj' });
      }
      return Promise.resolve({
        clientPid:1, messages:messages(), send:() => Promise.resolve(), exited:Promise.resolve(exit),
        stop:() => { stopped.add(run.id); return f.runner.stop(run); },
      });
    };
    const client = createArchiveClient(f);
    const reader = await client.open(attempt, f.path, new AbortController().signal);
    return { reader, starts, stopped };
  }
  it('stops a stalled stream, then verifies a fresh reader for the next entry', async () => {
    const { reader, starts, stopped } = await setup('stall');
    vi.useFakeTimers();
    try {
      const result = expect(reader.read(1)[Symbol.asyncIterator]().next()).rejects.toMatchObject({ code:'entry_time_limit' });
      await vi.advanceTimersByTimeAsync(ENTRY_TIMEOUT_MS);
      await result;
      expect(stopped.size).toBe(1);
      expect(await reader.peek(2)).toEqual(Buffer.from('abc'));
      expect(starts).toEqual([ARCHIVE_WORKER_MS, ARCHIVE_WORKER_MS]);
    } finally { vi.useRealTimers(); await reader.close(); }
  });
  it.each(['normal', 'changed'] as const)('renews before process expiry with %s inventory', async mode => {
    const { reader, starts, stopped } = await setup(mode);
    const clock = vi.spyOn(performance, 'now').mockReturnValue(performance.now() + ARCHIVE_WORKER_MS - 60_000);
    try {
      if (mode === 'changed') await expect(reader.peek(2)).rejects.toMatchObject({ code:'archive_inventory_changed' });
      else expect(await reader.peek(2)).toEqual(Buffer.from('abc'));
      expect(starts).toHaveLength(2);
    } finally { clock.mockRestore(); await reader.close(); }
    expect(stopped.size).toBe(2);
  });
});
