import { describe, expect, it } from 'vitest';
import { isArchivePrefix } from '../archivePolicy';
describe('entry classification before decoding', () => {
  it('detects archives under misleading image names', () => {
    for (const bytes of [Buffer.from('504b0304','hex'),Buffer.from('526172211a0700','hex'),Buffer.from('377abcaf271c','hex'),Buffer.from('1f8b','hex'),Buffer.from('425a68','hex'),Buffer.from('fd377a585a00','hex'),Buffer.from('28b52ffd','hex')]) expect(isArchivePrefix(bytes)).toBe(true);
    const tar=Buffer.alloc(512);tar.write('ustar',257);expect(isArchivePrefix(tar)).toBe(true);
    expect(isArchivePrefix(Buffer.from('ordinary text'))).toBe(false);
  });
});
