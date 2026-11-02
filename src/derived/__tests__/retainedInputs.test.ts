import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { storeFixture } from '../../originals/__tests__/fixtures';

describe('pinned retained original inputs', () => {
  it('retiredZipStillHasPinnedOriginalInput', async () => {
    const f = await storeFixture(); const j = f.job(); await f.stage(j); await f.publish(j);
    f.journal.transition(j.job.uploadId, ['bytes_verified'], { state: 'retired' });
    await f.store.withRetainedInput(j.entry.id, { kind: 'media_read', id: randomUUID() }, async input => {
      expect(await readFile(input.path, 'utf8')).toBe('abc');
      expect(input).toMatchObject({ entryId: j.entry.id, bytes: 3, metadata: { width: 1, height: 1 } });
      expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM source_pins').get()?.n).toBe(1);
    });
    expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM source_pins').get()?.n).toBe(0);
  });
  it('withdrawalWaitsForSourceReader', async () => {
    const f = await storeFixture(); const j = f.job(); await f.stage(j); await f.publish(j);
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>(r => { enter = r; }), held = new Promise<void>(r => { release = r; });
    const reading = f.store.withRetainedInput(j.entry.id, { kind: 'media_read', id: randomUUID() }, async input => {
      enter(); await held; expect(await readFile(input.path, 'utf8')).toBe('abc');
    });
    await entered;
    try {
      await expect(f.store.withdraw(j.job.id)).rejects.toThrow('media_in_use');
      expect(f.store.capacity().chargedBytes).toBe(3);
      await expect(f.store.withRetainedInput(j.entry.id, { kind: 'media_read', id: randomUUID() }, async () => {})).rejects.toThrow('media_withdrawn');
    } finally { release(); await reading; }
    await f.store.cleanup(j.job.id); expect(f.store.capacity().chargedBytes).toBe(0);
  });
  it('rejectsCorruptedSharedOriginalBytesAndReleasesThePin', async () => {
    const f = await storeFixture(); const j = f.job(); await f.stage(j); await f.publish(j);
    let path = '';
    await f.store.withRetainedInput(j.entry.id, { kind: 'media_read', id: randomUUID() }, input => { path = input.path; return Promise.resolve(); });
    await writeFile(path, 'bad');
    await expect(f.store.withRetainedInput(j.entry.id, { kind: 'media_read', id: randomUUID() }, async () => {})).rejects.toThrow('media_storage_corrupt');
    expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM source_pins').get()?.n).toBe(0);
  });
});
