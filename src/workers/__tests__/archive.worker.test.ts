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
