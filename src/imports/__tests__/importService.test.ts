import { writeFile,readFile } from 'node:fs/promises';
import { createUploadJournal } from '../../intake/uploadJournal';
import { metadata } from '../../originals/__tests__/fixtures';
import type { ImageValidation } from '../imageValidator';
import { randomUUID } from 'node:crypto';
import { describe,expect,it } from 'vitest';
import { coordinatorFixture } from './coordinatorFixtures';
import { createImportService } from '../importService';
import { createUploadGuard } from '../../intake/uploadGuard';
describe('operator import service',()=>{
  it('replays an existing source before worker availability checks',async()=>{
    const f=await coordinatorFixture();const service=createImportService({...f.deps,coordinator:f.coordinator,uploadGuard:createUploadGuard()});
    f.runner.capabilities=()=>Promise.resolve({available:false,reasonCode:'worker_isolation_unavailable',importerId:'unavailable'});
    const result=await service.start(f.submission.id,f.job.settings,randomUUID());expect(result.import.id).toBe(f.job.id);expect(result.replayed).toBe(true);
  });
  it('cancellation records its intent before returning and is replayable',async()=>{
    const f=await coordinatorFixture();const service=createImportService({...f.deps,coordinator:f.coordinator,uploadGuard:createUploadGuard()});const key=randomUUID();
    expect((await service.cancel(f.job.id,key)).state).not.toBe('queued');await f.wait(['cancelled']);
    expect((await service.cancel(f.job.id,key)).state).toBe('cancelled');expect(f.db.connection.prepare('SELECT * FROM archive_leases').all()).toEqual([]);
  });
  it('status stays responsive with one active and four queued imports',async()=>{
    const f=await coordinatorFixture();const service=createImportService({...f.deps,coordinator:f.coordinator,uploadGuard:createUploadGuard()});let release!:(value:ImageValidation)=>void;const pending=new Promise<ImageValidation>(resolve=>{release=resolve;});f.images.validate=()=>pending;
    try{
      f.coordinator.wake();await f.wait(['validating']);expect(service.get(f.job.id)?.state).toBe('validating');const uploads=createUploadJournal(f.db,f.now);const source=await readFile(f.path);
      for(let index=0;index<5;index++){
        const submission=f.registry.createSubmission(f.input,randomUUID()).submission;const upload=uploads.reserve(submission.id,f.config.intakeQuotaBytes).record;uploads.transition(upload.id,['allocating'],{state:'bytes_verified',committedBytes:source.length,actualSha256:f.db.connection.prepare('SELECT actual_sha256 FROM studio_uploads WHERE id=?').get(f.job.uploadId)!.actual_sha256 as string});await writeFile(f.directory+'/intake/'+upload.id+'.bin',source,{mode:0o600});
        if(index<4)expect((await service.start(submission.id,f.job.settings,randomUUID())).replayed).toBe(false);else await expect(service.start(submission.id,f.job.settings,randomUUID())).rejects.toMatchObject({code:'import_queue_full'});
      }
      expect(await service.capacity()).toMatchObject({activeImports:1,queuedImports:4});expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM archive_leases').get()?.n).toBe(5);
    }finally{release({ok:true,metadata});}
  });
  it('a terminal retry still reserves its key for that operation',async()=>{
    const f=await coordinatorFixture();f.coordinator.wake();await f.wait(['completed_with_issues']);const key=randomUUID();await f.coordinator.retry(f.job.id,key);
    expect(()=>f.journal.start(f.job.uploadId,f.job.settings,key,'test-v1')).toThrow('import_request_conflict');
  });
});
