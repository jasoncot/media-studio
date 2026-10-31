import { symlink, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { workspaceFixture } from '../../__tests__/fixtures';
import { openOriginalStore } from '../originalStore';
describe('private original paths',()=>{
  it('rejects a symlinked media root',async()=>{
    const f=await workspaceFixture();await symlink('/tmp',join(f.directory,'media'));
    await expect(openOriginalStore({config:f.config,db:f.db,now:Date.now})).rejects.toThrow('unsafe_media_path');
  });
  it('refuses unknown files instead of deleting them',async()=>{
    const f=await workspaceFixture();await mkdir(join(f.directory,'media'),{mode:0o700});await writeFile(join(f.directory,'media','unknown'),'keep');
    await expect(openOriginalStore({config:f.config,db:f.db,now:Date.now})).rejects.toThrow('unexpected_media_entry');
  });
});
