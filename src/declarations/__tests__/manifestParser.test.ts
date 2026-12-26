import { fileURLToPath } from 'node:url';
import { beforeAll,describe,expect,it } from 'vitest';
import { createArchivePolicy } from '../../imports/archivePolicy';
import type { ArchivePolicy } from '../../imports/archivePolicy';
import { loadCaseFold17 } from '../../imports/unicodeCaseFold';
import { parseImportSettings,parseManifest } from '../manifestParser';
let policy:ArchivePolicy;beforeAll(async()=>{policy=createArchivePolicy(await loadCaseFold17(fileURLToPath(new URL('../../../resources/unicode-17.0.0/CaseFolding.txt',import.meta.url))));});
describe('manifest bytes and schema',()=>{
  it('accepts strict UTF-8 BOM, CRLF, quoting and deliberate baseline blanks',()=>{
    const result=parseManifest(Buffer.from('\ufeffpath,profile_ref,permission_ref,asset_role,scene_ref\r\n"set/a,b.png",,,scene_baseline,room\r\n'),policy);
    expect(result.documentErrors).toEqual([]);expect(result.rows[0]).toMatchObject({line:2,key:'set/a,b.png',profileRef:null,permissionRef:null,assetRole:'scene_baseline',sceneRef:'room'});
  });
  it('bounds UTF-8 serialized record bytes independently of character count',()=>{
    const result=parseManifest(Buffer.from('path,profile_ref,permission_ref\nx.jpg,'+'é'.repeat(2100)+',\n'),policy);expect(result.documentErrors[0]?.code).toBe('manifest_record_limit');
    expect(parseManifest(Buffer.alloc(1_048_577),policy).documentErrors[0]?.code).toBe('manifest_byte_limit');
    const csv = 'path,profile_ref,permission_ref\n' + 'x.jpg,,\n'.repeat(100_000);
    expect(parseManifest(Buffer.from(csv),policy).rows).toHaveLength(100_000);
    expect(parseManifest(Buffer.from(csv + 'x.jpg,,\n'),policy).documentErrors[0]?.code).toBe('manifest_row_limit');
  });
  it('rejects malformed UTF-8, duplicate/unknown headers and inconsistent columns',()=>{
    for(const bytes of [Buffer.from([255]),Buffer.from('path,path,permission_ref\nx,x,\n'),Buffer.from('path,profile_ref,permission_ref,__proto__\nx,,,\n'),Buffer.from('path,profile_ref,permission_ref\nx,\n')])expect(parseManifest(bytes,policy).documentErrors.length).toBeGreaterThan(0);
  });
  it('normalizes immutable settings and rejects ambiguous folder prefixes',()=>{
    expect(parseImportSettings({},policy)).toEqual({manifestPath:'manifest.csv',defaults:{profileRef:null,permissionRef:null},folders:[]});
    expect(()=>parseImportSettings({folders:[{path:'Straße',profileRef:'p'},{path:'STRASSE',profileRef:'p'}]},policy)).toThrow('duplicate_folder_mapping');
  });
});
