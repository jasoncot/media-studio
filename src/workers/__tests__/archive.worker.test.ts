import { crc32 } from 'node:zlib';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { registerCleanup } from '../../__tests__/fixtures';
import { intakeFixture } from '../../intake/__tests__/fixtures';
import { makeZip } from '../../__tests__/archiveFixtures';
import { createImportJournal } from '../../imports/importJournal';
import { createLinuxWorkerRunner } from '../linuxWorkerRunner';
import { createArchiveClient } from '../../imports/archiveClient';
async function fixture(bytes:Buffer) {
  const f=await intakeFixture(bytes.length);f.config.workerRuntimeDirectory=fileURLToPath(new URL('../../../dist/workers',import.meta.url));
  const row=f.journal.reserve(f.submission.id,f.config.intakeQuotaBytes).record;
  f.journal.transition(row.id,['allocating'],{state:'bytes_verified',committedBytes:bytes.length,actualSha256:createHash('sha256').update(bytes).digest('hex')});
  await mkdir(join(f.directory,'intake'));const path=join(f.directory,'intake',row.id+'.bin');await writeFile(path,bytes);
  const journal=createImportJournal(f.db,f.now);const runner=createLinuxWorkerRunner({config:f.config,journal,now:f.now});
  registerCleanup(async()=>{expect((await runner.recover(journal.listWorkers())).blockedRunIds).toEqual([]);});
  const cap=await runner.capabilities();expect(cap.available).toBe(true);
  journal.start(row.id,{manifestPath:null,defaults:{profileRef:null,permissionRef:null},folders:[]},randomUUID(),cap.importerId);
  const attempt=journal.claimNext(cap.importerId)!;
  return {...f,journal,path,attempt,client:createArchiveClient({runner,journal})};
}
describe('contained ZIP reader', () => {
  it.each([12,16,20,24])('accounts for a valid %s-byte streamed data descriptor',async length=>{
    const payload=Buffer.from('image');const original=makeZip([{name:'stream.jpg',bytes:payload}]);const end=original.length-22;const central=original.readUInt32LE(end+16);
    original.writeUInt16LE(0x808,6);original.fill(0,14,26);original.writeUInt16LE(0x808,central+8);
    const descriptor=Buffer.alloc(length);const signed=length===16||length===24;const offset=signed?4:0;if(signed)descriptor.writeUInt32LE(0x08074b50);descriptor.writeUInt32LE(crc32(payload),offset);
    if(length===12||length===16){descriptor.writeUInt32LE(payload.length,offset+4);descriptor.writeUInt32LE(payload.length,offset+8);}else{descriptor.writeBigUInt64LE(BigInt(payload.length),offset+4);descriptor.writeBigUInt64LE(BigInt(payload.length),offset+12);}
    const bytes=Buffer.concat([original.subarray(0,central),descriptor,original.subarray(central)]);bytes.writeUInt32LE(central+length,bytes.length-6);
    const f=await fixture(bytes);expect((await f.client.inventory(f.attempt,f.path,new AbortController().signal)).inventoryComplete).toBe(true);
  });
  it.each([false,true])('rejects a shifted directory offset or concealed whole directory with ZIP64=%s',async zip64=>{
    for(const hideAll of [false,true]){
      const bytes=makeZip([{name:'../hidden.jpg',bytes:Buffer.from('hidden')},{name:'visible.jpg',bytes:Buffer.from('visible')}],{zip64});
      const end=bytes.length-22;const skip=46+Buffer.byteLength('../hidden.jpg');
      if(zip64){const r=end-20-56;const size=bytes.readBigUInt64LE(r+40);const offset=bytes.readBigUInt64LE(r+48);bytes.writeBigUInt64LE(hideAll?0n:1n,r+24);bytes.writeBigUInt64LE(hideAll?0n:1n,r+32);bytes.writeBigUInt64LE(hideAll?0n:size-BigInt(skip),r+40);bytes.writeBigUInt64LE(offset+(hideAll?size:BigInt(skip)),r+48);}
      else{const size=bytes.readUInt32LE(end+12);const offset=bytes.readUInt32LE(end+16);bytes.writeUInt16LE(hideAll?0:1,end+8);bytes.writeUInt16LE(hideAll?0:1,end+10);bytes.writeUInt32LE(hideAll?0:size-skip,end+12);bytes.writeUInt32LE(offset+(hideAll?size:skip),end+16);}
      const f=await fixture(bytes);expect(await f.client.inventory(f.attempt,f.path,new AbortController().signal)).toMatchObject({inventoryComplete:false,fatalReason:'invalid_zip_structure'});
    }
  });
  it.each([false,true])('rejects concealed central-directory records with ZIP64=%s',async zip64=>{
    for(const forgeSize of [false,true]){
      const bytes=makeZip([{name:'visible.jpg',bytes:Buffer.from('x')},{name:'../hidden.jpg',bytes:Buffer.from('hidden')}],{zip64});
      const end=bytes.length-22;
      if(zip64){const record=end-20-56;bytes.writeBigUInt64LE(1n,record+24);bytes.writeBigUInt64LE(1n,record+32);if(forgeSize)bytes.writeBigUInt64LE(BigInt(46+Buffer.byteLength('visible.jpg')),record+40);}
      else{bytes.writeUInt16LE(1,end+8);bytes.writeUInt16LE(1,end+10);if(forgeSize)bytes.writeUInt32LE(46+Buffer.byteLength('visible.jpg'),end+12);}
      const f=await fixture(bytes);const result=await f.client.inventory(f.attempt,f.path,new AbortController().signal);
      expect(result).toMatchObject({inventoryComplete:false,fatalReason:'invalid_zip_structure'});
      expect(f.db.connection.prepare('SELECT * FROM media_refs').all()).toHaveLength(0);
    }
  });
  it.each([false,true])('streams stored/deflated and CP437 names with ZIP64=%s',async zip64 => {
    const f=await fixture(makeZip([{name:'x.jpg',bytes:Buffer.from('image'),method:8},{name:Buffer.from([0x82,46,112,110,103]),bytes:Buffer.from('second')}],{zip64}));
    const signal=new AbortController().signal;const inventory=await f.client.inventory(f.attempt,f.path,signal);
    expect(inventory).toMatchObject({inventoryComplete:true,fatalReason:null});expect(inventory.headers.map(h=>h.name)).toEqual(['x.jpg','é.png']);
    const reader=await f.client.open(f.attempt,f.path,signal);
    try { expect(Buffer.from(await reader.peek(1)).toString()).toBe('image');const chunks=[];for await(const chunk of reader.read(2)) chunks.push(chunk);expect(Buffer.concat(chunks).toString()).toBe('second'); } finally { await reader.close(); }
  });
  it('entry-local decompression failure permits the next entry',async () => {
    const f=await fixture(makeZip([{name:'bad.jpg',bytes:Buffer.from('too many bytes'),method:8,size:1},{name:'good.png',bytes:Buffer.from('recovered')}]));
    const signal=new AbortController().signal;expect((await f.client.inventory(f.attempt,f.path,signal)).inventoryComplete).toBe(true);
    const reader=await f.client.open(f.attempt,f.path,signal);
    try {
      await expect((async()=>{for await(const chunk of reader.read(1)) expect(chunk.byteLength).toBeLessThanOrEqual(1);})()).rejects.toMatchObject({code:'entry_decompression_failed'});
      const chunks=[];for await(const chunk of reader.read(2)) chunks.push(chunk);expect(Buffer.concat(chunks).toString()).toBe('recovered');
    } finally {await reader.close();}
  });
  it('validates Unicode-extra claims and preserves a bad raw-name digest',async () => {
    const raw=Buffer.from('legacy.png');const name=Buffer.from('é.png');const extra=Buffer.alloc(9+name.length);extra.writeUInt16LE(0x7075);extra.writeUInt16LE(5+name.length,2);extra[4]=1;extra.writeUInt32LE(crc32(raw),5);name.copy(extra,9);
    const f=await fixture(makeZip([{name:raw,bytes:Buffer.from('x'),extra}]));
    expect((await f.client.inventory(f.attempt,f.path,new AbortController().signal)).headers[0]?.name).toBe('é.png');
    extra[5]^=1;const bad=await fixture(makeZip([{name:raw,bytes:Buffer.from('x'),extra}]));
    expect((await bad.client.inventory(bad.attempt,bad.path,new AbortController().signal)).fatalReason).toBe('ambiguous_archive_name');
    expect(bad.journal.entries(bad.attempt.jobId)[0].rawNameSha256).toBe(createHash('sha256').update(raw).digest('hex'));
  });
  it('rejects a split central-directory disk even when the current disk is zero',async () => {
    const bytes=makeZip([{name:'x.jpg',bytes:Buffer.from('x')}]);bytes.writeUInt16LE(1,bytes.length-16);
    const f=await fixture(bytes);expect((await f.client.inventory(f.attempt,f.path,new AbortController().signal)).fatalReason).toBe('archive_multipart');
  });
  it('allows deflated empty directories but rejects hidden directory payloads',async()=> {
    const valid=await fixture(makeZip([{name:'folder/',bytes:Buffer.alloc(0),method:8}]));
    expect((await valid.client.inventory(valid.attempt,valid.path,new AbortController().signal)).inventoryComplete).toBe(true);
    const hidden=await fixture(makeZip([{name:'folder/',bytes:Buffer.from('hidden'),method:8,size:0,crc:0}]));
    expect((await hidden.client.inventory(hidden.attempt,hidden.path,new AbortController().signal)).inventoryComplete).toBe(false);
  });
  it('truncatedInventoryRemainsIncomplete',async () => {
    const bytes=makeZip([{name:'x.jpg',bytes:Buffer.from('x')}]); const f=await fixture(bytes.subarray(0,bytes.length-5));
    expect(await f.client.inventory(f.attempt,f.path,new AbortController().signal)).toMatchObject({inventoryComplete:false});
  });
  it.each([makeZip([{name:Buffer.from([255]),bytes:Buffer.from('x'),flags:0x800}]),makeZip([{name:'x',bytes:Buffer.from('x')}],{split:true})])('rejects ambiguous UTF-8 or split disks',async bytes => {
    const f=await fixture(bytes);expect((await f.client.inventory(f.attempt,f.path,new AbortController().signal)).fatalReason).not.toBeNull();
  });
});
