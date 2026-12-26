import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { makeZip } from '../../__tests__/archiveFixtures';
import { temporaryDirectory } from '../../__tests__/fixtures';
import { zipEnvelope } from '../zipEnvelope';

it('accepts a ZIP over 10,000 entries and enforces the ZIP64 ceiling', async () => {
  const file = join(await temporaryDirectory(), 'batch.zip');
  const entries = Array.from({ length: 10_001 }, (_, i) => ({ name: i + '.jpg', bytes: Buffer.alloc(0) }));
  await writeFile(file, makeZip(entries));
  expect((await zipEnvelope(file)).entryCount).toBe(10_001);
  for (let i = entries.length; i < 100_001; i++) entries.push({ name: i + '.jpg', bytes: Buffer.alloc(0) });
  await writeFile(file, makeZip(entries, { zip64: true }));
  await expect(zipEnvelope(file)).rejects.toThrow('archive_entry_limit');
});
