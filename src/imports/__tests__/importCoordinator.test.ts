import { writeFile } from 'node:fs/promises';
import { describe,expect,it,vi } from 'vitest';
import { createImportCoordinator } from '../importCoordinator';
import { metadata } from '../../originals/__tests__/fixtures';
import type { ImageValidation } from '../imageValidator';
import { coordinatorFixture } from './coordinatorFixtures';
describe('studio import pipeline',()=>{
  it('defers queued work and timer wakeups until combined recovery enables the scheduler',async()=>{
    const f=await coordinatorFixture();await f.coordinator.close();vi.useFakeTimers();const coordinator=createImportCoordinator(f.deps);
    try { await coordinator.recover({deferWake:true});await vi.advanceTimersByTimeAsync(60_000);expect(f.journal.get(f.job.id)?.state).toBe('queued');vi.useRealTimers();coordinator.wake();expect((await f.wait(['completed_with_issues'])).counts.importedImages).toBe(1); }
    finally { vi.useRealTimers();await coordinator.close(); }
  });
  it('mixedArchivePublishesOnlyValidImages',async()=>{
    const f=await coordinatorFixture();f.coordinator.wake();const report=await f.wait(['completed_with_issues']);
    expect(report.counts).toMatchObject({importedImages:1,rejected:1,ignored:1});expect(report.inventoryComplete).toBe(true);
    expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM media_refs').get()?.n).toBe(1);expect(f.db.connection.prepare('SELECT * FROM archive_leases').all()).toEqual([]);
  });
  it('late archive-wide rejection exposes no partial collection',async()=>{
    const f=await coordinatorFixture([{name:'first.jpg',bytes:Buffer.from('ffd8ff616263','hex')},{name:'hidden.png',bytes:Buffer.from('504b030400','hex')}]);
    f.coordinator.wake();const report=await f.wait(['rejected']);expect(report.reasonCode).toBe('nested_archive');expect(f.db.connection.prepare('SELECT * FROM media_refs').all()).toEqual([]);expect(f.originals.capacity().chargedBytes).toBe(0);
  });
  it('late validation after cancellation cannot publish',async()=>{
    const f=await coordinatorFixture();let release!:(value:ImageValidation)=>void;const pending=new Promise<ImageValidation>(resolve=>{release=resolve;});f.images.validate=()=>pending;
    try{f.coordinator.wake();await f.wait(['validating']);const cancellation=f.coordinator.cancel(f.job.id);release({ok:true,metadata});await cancellation;expect(f.journal.get(f.job.id)).toMatchObject({state:'cancelled',cleanupPending:false});expect(f.db.connection.prepare('SELECT * FROM media_refs').all()).toEqual([]);expect(f.originals.capacity().chargedBytes).toBe(0);}finally{release({ok:true,metadata});}
  });
  it('source rehash mismatch stops before archive parsing',async()=>{
    const f=await coordinatorFixture();await writeFile(f.path,'changed');f.archives.inventory=()=>Promise.reject(new Error('parser must not run'));
    f.coordinator.wake();expect((await f.wait(['rejected'])).reasonCode).toBe('archive_source_changed');
  });
});
