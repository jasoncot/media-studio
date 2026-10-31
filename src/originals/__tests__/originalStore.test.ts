import { writeFile, readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { storeFixture } from './fixtures';

describe('retained original storage',()=>{
  it('publicationIsInvisibleUntilFinalCommit',async()=>{
    const f=await storeFixture();const j=f.job();const candidate=await f.stage(j);
    expect(f.db.connection.prepare('SELECT * FROM media_refs').all()).toEqual([]);
    expect(f.store.capacity()).toMatchObject({reservedBytes:3,blobBytes:0,chargedBytes:3});
    await f.publish(j);
    expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM media_refs').get()?.n).toBe(1);
    expect(f.store.capacity()).toMatchObject({reservedBytes:0,blobBytes:3,chargedBytes:3});
    expect(f.imports.get(j.job.id)?.state).toBe('completed');
    expect(candidate.sha256).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
  it('dedupPreservesContributionProvenance',async()=>{
    const f=await storeFixture();const a=f.job();await f.stage(a);await f.publish(a);
    const b=f.job();await f.stage(b);await f.publish(b);
    expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM media_blobs').get()?.n).toBe(1);
    expect(f.db.connection.prepare('SELECT COUNT(DISTINCT job_id) AS n FROM media_refs').get()?.n).toBe(2);
    await f.store.withdraw(a.job.id);
    expect(f.db.connection.prepare('SELECT job_id FROM media_refs').all()).toEqual([{job_id:b.job.id}]);expect(f.store.capacity().chargedBytes).toBe(3);
  });
  it('counts actual bytes and CRC before validation eligibility',async()=>{
    const f=await storeFixture();const j=f.job();await f.store.reserve(j.job.id,3);
    await expect(f.store.stage(j.job.id,j.attempt.id,j.entry,(async function*(){yield await Promise.resolve(Buffer.from('abd'));})(),new AbortController().signal)).rejects.toMatchObject({code:'entry_crc_mismatch'});
    expect(await f.store.getCandidate(j.entry.id)).toBeNull();expect(f.store.capacity().reservedBytes).toBe(3);
    await expect(f.store.stage(j.job.id,j.attempt.id,j.entry,(async function*(){yield await Promise.resolve(Buffer.from('abcd'));})(),new AbortController().signal)).rejects.toMatchObject({code:'entry_size_mismatch'});
  });
  it('does not overwrite a corrupted same-sized shared blob',async()=>{
    const f=await storeFixture();const a=f.job();const candidate=await f.stage(a);await f.publish(a);
    const path=f.directory+'/media/objects/'+candidate.sha256.slice(0,2)+'/'+candidate.sha256+'.bin';await writeFile(path,'bad');
    const b=f.job();await f.stage(b);await expect(f.publish(b)).rejects.toMatchObject({code:'media_storage_corrupt'});
    expect((await readFile(path)).toString()).toBe('bad');expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM media_refs').get()?.n).toBe(1);
  });
  it('failed readers do not block recovery',async()=>{
    const f=await storeFixture();const reader=f.store.readCandidate(randomUUID(),new AbortController().signal)[Symbol.asyncIterator]();
    await expect(reader.next()).rejects.toMatchObject({code:'media_candidate_not_found'});await expect(f.store.recover()).resolves.toBeUndefined();
  });
  it('an active read pin blocks withdrawal cleanup until closed',async()=>{
    const f=await storeFixture();const j=f.job();const candidate=await f.stage(j);const reader=f.store.readCandidate(candidate.id,new AbortController().signal)[Symbol.asyncIterator]();
    expect((await reader.next()).done).toBe(false);await expect(f.store.withdraw(j.job.id)).rejects.toMatchObject({code:'media_in_use'});expect(f.store.capacity().reservedBytes).toBe(3);
    await reader.return?.();await f.store.cleanup(j.job.id);expect(f.store.capacity().chargedBytes).toBe(0);
  });
  it('reserves the complete quota before any candidate writes',async()=>{
    const f=await storeFixture(67_108_864);const a=f.job();await f.store.reserve(a.job.id,f.config.originalQuotaBytes);
    f.imports.transition(a.job.id,a.attempt.id,['hashing'],{state:'interrupted'});const b=f.job();
    await expect(f.store.reserve(b.job.id,3)).rejects.toMatchObject({code:'original_quota_exceeded'});
    expect(f.store.capacity().reservedBytes).toBe(f.config.originalQuotaBytes);
  });
});
