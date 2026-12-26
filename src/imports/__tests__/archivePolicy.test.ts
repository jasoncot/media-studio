import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { createArchivePolicy, validateEntryHeader } from '../archivePolicy';
import type { ArchivePolicy } from '../archivePolicy';
import { loadCaseFold17 } from '../unicodeCaseFold';
import type { EntryHeader, ImportSettings } from '../importTypes';

let policy: ArchivePolicy;
const settings: ImportSettings={ manifestPath:'manifest.csv',defaults:{profileRef:null,permissionRef:null},folders:[] };
function header(name: string,ordinal=1): EntryHeader { return { ordinal,name,rawName:Buffer.from(name).toString('base64'),flags:0x800,method:0,crc32:0,compressedBytes:0,uncompressedBytes:0,externalAttributes:0,versionMadeBy:20,localHeaderOffset:ordinal*100,dataStart:ordinal*100+30+Buffer.byteLength(name),dataEnd:ordinal*100+30+Buffer.byteLength(name),directory:name.endsWith('/'),special:false }; }
beforeAll(async () => { policy=createArchivePolicy(await loadCaseFold17(fileURLToPath(new URL('../../../resources/unicode-17.0.0/CaseFolding.txt',import.meta.url)))); });
describe('studio archive policy', () => {
  it.each(['../a','/absolute','C:/drive','\\\\host\\share','x\\y','a//b','a/./b','a/../b','x:y','a.','a ','a/\u0001.jpg','x/'.repeat(33)+'a','x'.repeat(256)])('rejects unsafe path %j', name => { expect(() => policy.path(name,false)).toThrow('unsafe_archive_path'); });
  it('bounds canonical lookup paths as well as source names',()=>{expect(()=>policy.path('İ'.repeat(100)+'.jpg',false)).toThrow('unsafe_archive_path');});
  it('canonicalCollisionsRejectTheArchive', () => {
    expect(policy.path('Straße/a.JPG',false).key).toBe('strasse/a.jpg');
    for (const pair of [['é/a.jpg','e\u0301/a.jpg'],['Straße/a.JPG','STRASSE/a.jpg'],['ΐ.jpg','Ι\u0308\u0301.JPG'],['set','set/a.jpg']]) expect(policy.inventory(pair.map((name,index) => header(name,index+1)),settings).fatalReason).toBe('archive_path_collision');
  });
  it('matches every Unicode 17 C/F mapping without Turkic overrides',async () => {
    const resource=fileURLToPath(new URL('../../../resources/unicode-17.0.0/CaseFolding.txt',import.meta.url));const folder=await loadCaseFold17(resource);
    const rows=[...(await readFile(resource,'utf8')).matchAll(/^([A-F0-9]+); [CF]; ([A-F0-9 ]+);/gm)];expect(rows).toHaveLength(1585);
    for(const row of rows) expect(folder.fold(String.fromCodePoint(Number('0x'+row[1])))).toBe(String.fromCodePoint(...row[2].trim().split(' ').map(value=>Number('0x'+value))));
    expect(folder.fold('Iİı')).toBe('ii\u0307ı');
  });
  it('entryCountIncludesDirectoriesAndUnsupportedFiles', () => {
    const entries=Array.from({length:100_000},(_,index)=>header('item'+index+'/',index+1));
    expect(validateEntryHeader(entries[99_999]).ordinal).toBe(100_000);
    expect(() => validateEntryHeader(header('extra.txt',100_001))).toThrow('worker_protocol_error');
    expect(policy.inventory(entries,settings).complete).toBe(true);
    expect(policy.inventory([...entries,header('extra.txt',100_001)],settings).fatalReason).toBe('archive_entry_limit');
  });
  it('rejects links, encryption, nested names and expansion before publication', () => {
    expect(policy.inventory([{...header('link'),externalAttributes:0xa1ff0000,versionMadeBy:0x314}],settings).fatalReason).toBe('archive_special_entry');
    expect(policy.inventory([{...header('x'),flags:1}],settings).fatalReason).toBe('archive_encrypted');
    expect(policy.inventory([header('hidden.ZIP')],settings).fatalReason).toBe('nested_archive');
    expect(policy.inventory([{...header('x.jpg'),uncompressedBytes:8_589_934_593}],settings).fatalReason).toBe('archive_expansion_limit');
  });
  it('accepts deflated empty directories',()=> {
    const entry=header('folder/');expect(policy.inventory([{...entry,method:8,compressedBytes:2,dataEnd:entry.dataEnd+2}],settings)).toMatchObject({complete:true,fatalReason:null});
  });
  it('accepts exact expansion limit and reports oversized images individually', () => {
    expect(policy.inventory([{...header('x.jpg'),uncompressedBytes:8_589_934_592}],settings)).toMatchObject({complete:true,fatalReason:null,candidateReservationBytes:0});
  });
});
