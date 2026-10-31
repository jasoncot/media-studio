import type * as FsPromises from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';
import { openOriginalStore } from '../originalStore';
import { registerCleanup } from '../../__tests__/fixtures';
import { storeFixture } from './fixtures';
const faults=vi.hoisted(()=>({unlink:false,partial:false,noSpace:false,syncPath:null as string|null,freeBytes:null as number|null,beforeSpace:null as (()=>void)|null}));
vi.mock('node:fs/promises',async importOriginal=>{
  const fs=await importOriginal<typeof FsPromises>();
  return {...fs,
    statfs:async(...args:Parameters<typeof fs.statfs>)=>{const value=await fs.statfs(...args);if(faults.beforeSpace){const hook=faults.beforeSpace;faults.beforeSpace=null;hook();}return faults.freeBytes===null?value:{...value,bavail:BigInt(faults.freeBytes),bsize:1n};},
    open:async(...args:Parameters<typeof fs.open>)=>{const file=await fs.open(...args);const sync=file.sync.bind(file);const write=file.write.bind(file);file.write=(async(buffer:Uint8Array,offset:number,length:number,position:number)=>{if(faults.noSpace)throw Object.assign(new Error('synthetic_no_space'),{code:'ENOSPC'});return write(buffer,offset,faults.partial?Math.min(length,1):length,position);}) as typeof file.write;file.sync=async()=>{if(faults.syncPath&&String(args[0]).includes(faults.syncPath))throw new Error('synthetic_sync_failure');await sync();};return file;},
    unlink:async(...args:Parameters<typeof fs.unlink>)=>{if(faults.unlink) throw new Error('synthetic_unlink_failure');return fs.unlink(...args);}};
});
describe('original publication recovery',()=>{
  it('includes an intake reservation committed while free space was being checked',async()=>{
    const f=await storeFixture();const j=f.job();
    const submission=f.registry.createSubmission({...f.input,declaredBytes:67_108_864},'30000000-0000-4000-8000-000000000001').submission;
    faults.freeBytes=1_073_741_824+100_663_296;
    faults.beforeSpace=()=>{f.journal.reserve(submission.id,f.config.intakeQuotaBytes);};
    try{await expect(f.store.reserve(j.job.id,67_108_864)).rejects.toMatchObject({code:'original_storage_unavailable'});expect(f.store.capacity().reservedBytes).toBe(0);}finally{faults.freeBytes=null;faults.beforeSpace=null;}
  });
  it('keeps fsync failures unpublished and recovers their owned files',async()=>{
    const f=await storeFixture();const j=f.job();await f.store.reserve(j.job.id,3);faults.syncPath='media/jobs';
    try{await expect(f.store.stage(j.job.id,j.attempt.id,j.entry,(async function*(){yield await Promise.resolve(j.bytes);})(),new AbortController().signal)).rejects.toMatchObject({code:'media_cleanup_failed'});}finally{faults.syncPath=null;}
    expect(f.db.connection.prepare('SELECT * FROM media_refs').all()).toEqual([]);expect(f.store.capacity().chargedBytes).toBe(3);
    await f.store.recover();expect(await f.store.getCandidate(j.entry.id)).toBeNull();
  });
  it('retains a deletion intent when the last unpublished shared pin is withdrawn',async()=>{
    const f=await storeFixture();const a=f.job();await f.stage(a);
    f.db.connection.exec("CREATE TRIGGER block_refs BEFORE INSERT ON media_refs BEGIN SELECT RAISE(ABORT,'publication crash'); END");
    await expect(f.publish(a)).rejects.toThrow('publication crash');f.db.connection.exec('DROP TRIGGER block_refs');f.imports.transition(a.job.id,a.attempt.id,['publishing'],{state:'interrupted'});
    const b=f.job();await f.stage(b);await f.publish(b);await f.store.withdraw(b.job.id);
    f.db.connection.exec("CREATE TRIGGER block_intent BEFORE INSERT ON media_deletions BEGIN SELECT RAISE(ABORT,'intent crash'); END");
    await expect(f.store.withdraw(a.job.id)).rejects.toMatchObject({code:'media_cleanup_failed'});f.db.connection.exec('DROP TRIGGER block_intent');
    await f.store.recover();expect(f.store.capacity().chargedBytes).toBe(0);expect(f.db.connection.prepare('SELECT * FROM media_blobs').all()).toEqual([]);
  });
  it('finishes short OS writes before validating the full candidate',async()=>{
    const f=await storeFixture();const j=f.job();faults.partial=true;
    try{const candidate=await f.stage(j);expect(candidate.bytes).toBe(3);expect(candidate.sha256).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');}finally{faults.partial=false;}
  });
  it('preserves the reservation after ENOSPC and removes the failed owned candidate',async()=>{
    const f=await storeFixture();const j=f.job();await f.store.reserve(j.job.id,3);faults.noSpace=true;
    try{await expect(f.store.stage(j.job.id,j.attempt.id,j.entry,(async function*(){yield await Promise.resolve(j.bytes);})(),new AbortController().signal)).rejects.toMatchObject({code:'ENOSPC'});}finally{faults.noSpace=false;}
    expect(await f.store.getCandidate(j.entry.id)).toBeNull();expect(f.store.capacity().chargedBytes).toBe(3);
  });
  it('failedCleanupKeepsItsCharge',async()=>{
    const f=await storeFixture();const j=f.job();await f.stage(j);await f.publish(j);
    faults.unlink=true;
    try {await expect(f.store.withdraw(j.job.id)).rejects.toMatchObject({code:'media_cleanup_failed'});expect(f.store.capacity().chargedBytes).toBe(3);expect(f.db.connection.prepare('SELECT * FROM media_refs').all()).toEqual([]);}finally{faults.unlink=false;}
    await f.store.recover();expect(f.store.capacity().chargedBytes).toBe(0);
  });
  it('recovers rename-before-reference and preserves another publication pin',async()=>{
    const f=await storeFixture();const a=f.job();await f.stage(a);
    f.db.connection.exec("CREATE TRIGGER fail_publication BEFORE INSERT ON media_refs BEGIN SELECT RAISE(ABORT,'publication crash'); END");
    await expect(f.publish(a)).rejects.toThrow('publication crash');expect(f.db.connection.prepare('SELECT * FROM media_refs').all()).toEqual([]);
    f.db.connection.exec('DROP TRIGGER fail_publication');await f.store.close();
    const store=await openOriginalStore({config:f.config,db:f.db,now:f.now});registerCleanup(()=>store.close());await store.recover();
    f.imports.transition(a.job.id,a.attempt.id,['publishing'],{state:'interrupted'});
    const b=f.job();await f.stage(b,store);await f.publish(b,store);await store.withdraw(a.job.id);
    expect(f.db.connection.prepare('SELECT job_id FROM media_refs').all()).toEqual([{job_id:b.job.id}]);expect(store.capacity().chargedBytes).toBe(3);
  });
});
