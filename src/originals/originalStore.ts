import { randomUUID } from 'node:crypto';
import { StudioError } from '../errors';
import type { StudioConfig } from '../config';
import type { StudioDatabase } from '../storage/storageTypes';
import { outstandingDerivedBytes,outstandingOriginalBytes } from '../storage/diskReservations';
import { FREE_HEADROOM_BYTES } from '../intake/intakeTypes';
import { createImportJournal } from '../imports/importJournal';
import { openOriginalFiles } from './originalFiles';
import { createOriginalJournal } from './originalJournal';
import { cleanupOriginalJob,discardOriginalCandidate,cleanBlob } from './originalCleanup';
import { promoteCandidate,publishOriginals } from './originalPublication';
import type { OriginalContext } from './originalContext';
import type { Candidate,OriginalStore } from './originalTypes';
import { reconcileAnalysisPins, withRetainedInput } from './retainedInputs';

export async function openOriginalStore(deps:{config:StudioConfig;db:StudioDatabase;now:()=>number}):Promise<OriginalStore> {
  const {config,db,now}=deps;const c=db.connection;const files=await openOriginalFiles(config.dataDirectory);const journal=createOriginalJournal(db,files,config.originalQuotaBytes);const imports=createImportJournal(db,now);
  journal.capacity();const tails=new Map<string,Promise<unknown>>();const pending=new Set<Promise<unknown>>();const readers=new Set<AsyncGenerator<Uint8Array>>();const shutdown=new AbortController();let closed=false;let closing:Promise<void>|undefined;
  const serial=<T>(key:string,work:()=>T|Promise<T>):Promise<T>=>{const previous=tails.get(key)??Promise.resolve();const task=previous.catch(()=>undefined).then(work);tails.set(key,task);void task.finally(()=>{if(tails.get(key)===task)tails.delete(key);}).catch(()=>undefined);return task;};
  const operation=<T>(key:string,work:()=>T|Promise<T>):Promise<T>=>{if(closed)return Promise.reject(new StudioError(503,'service_closing'));const task=serial('job:'+key,work);pending.add(task);void task.finally(()=>pending.delete(task)).catch(()=>undefined);return task;};
  const requireJob=(id:string)=>{const job=imports.get(id);if(!job)throw new StudioError(404,'import_not_found');return job;};
  const requireAttempt=(id:string,attemptId:string):void=>{const job=requireJob(id);if(job.activeAttemptId!==attemptId||!['hashing','inventory','streaming','validating','publishing'].includes(job.state))throw new StudioError(409,'import_attempt_conflict');};
  const assertWorkersStopped=(id:string):void=>{if(c.prepare("SELECT 1 FROM import_worker_runs WHERE job_id=? AND state!='stopped'").get(id))throw new StudioError(409,'media_in_use');};
  const ctx:OriginalContext={db,files,journal,now,requireJob,requireAttempt,assertWorkersStopped,activeSourcePins:new Set(),withBlob:(hash,work)=>serial('blob:'+hash,work)};
  const candidate=(id:string):Candidate=>{const value=journal.candidate(id);if(!value)throw new StudioError(404,'media_candidate_not_found');return value;};
  async function scan():Promise<void>{const known=await files.scan();for(const file of known.candidates)if(!c.prepare('SELECT 1 FROM media_candidates WHERE job_id=? AND entry_id=?').get(file.jobId,file.entryId))throw new Error('unknown_media_file');for(const hash of known.objects)if(!c.prepare('SELECT 1 FROM media_blobs WHERE sha256=?').get(hash))throw new Error('unknown_media_file');}
  await scan();
  return {
    reconcileAnalysisPins(jobId,attemptId){return operation(jobId,()=>reconcileAnalysisPins(ctx,jobId,attemptId));},
    withRetainedInput(entryId,owner,work){if(closed)return Promise.reject(new StudioError(503,'service_closing'));const task=withRetainedInput(ctx,entryId,owner,work);pending.add(task);void task.finally(()=>pending.delete(task)).catch(()=>undefined);return task;},
    capacity:()=>journal.capacity(),
    reserve(jobId,bytes){return operation(jobId,async()=>{
      const job=requireJob(jobId);if(!['queued','hashing','inventory','waiting_capacity','streaming','validating'].includes(job.state))throw new StudioError(409,'import_state_conflict');
      if(!Number.isSafeInteger(bytes)||bytes<0||bytes>8_589_934_592)throw new StudioError(422,'archive_expansion_limit');
      const previous=c.prepare('SELECT * FROM media_reservations WHERE job_id=?').get(jobId);if(previous){if(Number(previous.admitted_bytes)!==bytes)throw new StudioError(409,'media_reservation_conflict');return;}
      if(bytes>journal.capacity().freeBudgetBytes)throw new StudioError(507,'original_quota_exceeded');
      const free=await files.freeBytes();
      const intake=Number(c.prepare("SELECT COALESCE(SUM(declared_bytes-committed_bytes),0) AS n FROM studio_uploads WHERE state NOT IN ('cancelled','expired','retired')").get()?.n);
      if(free<BigInt(bytes)+outstandingOriginalBytes(db)+outstandingDerivedBytes(db)+BigInt(intake)+BigInt(FREE_HEADROOM_BYTES))throw new StudioError(507,'original_storage_unavailable');
      db.transaction(()=>{if(bytes>journal.capacity().freeBudgetBytes)throw new StudioError(507,'original_quota_exceeded');c.prepare('INSERT INTO media_reservations VALUES(?,?,?)').run(jobId,bytes,bytes);});
    });},
    stage(jobId,attemptId,entry,source,signal){return operation(jobId,async()=>{
      requireAttempt(jobId,attemptId);if(entry.jobId!==jobId||!entry.header||!['image','manifest'].includes(entry.kind))throw new StudioError(409,'invalid_candidate_entry');
      const expected=entry.header.uncompressedBytes;if(expected>(entry.kind==='manifest'?1_048_576:67_108_864))throw new StudioError(422,'entry_size_mismatch');
      const id=randomUUID();
      db.transaction(()=>{
        const reservation=c.prepare('SELECT bytes FROM media_reservations WHERE job_id=?').get(jobId);
        const candidates=Number(c.prepare("SELECT COALESCE(SUM(expected_bytes),0) AS n FROM media_candidates WHERE job_id=? AND state!='object'").get(jobId)?.n);
        const objects=Number(c.prepare('SELECT COALESCE(SUM(bytes),0) AS n FROM media_blobs WHERE owner_job_id=?').get(jobId)?.n);
        if(!reservation||candidates+objects+expected>Number(reservation.bytes))throw new StudioError(507,'original_reservation_exceeded');
        c.prepare("INSERT INTO media_candidates(id,entry_id,job_id,attempt_id,kind,expected_bytes,state) VALUES(?,?,?,?,?,?,'writing')").run(id,entry.id,jobId,attemptId,entry.kind,expected);
      });
      try {
        const actual=await files.write(jobId,entry.id,source,expected,AbortSignal.any([signal,shutdown.signal]));requireAttempt(jobId,attemptId);
        if(actual.bytes!==expected)throw new StudioError(422,'entry_size_mismatch');if(actual.crc32!==entry.header.crc32)throw new StudioError(422,'entry_crc_mismatch');
        c.prepare("UPDATE media_candidates SET state='staged',bytes=?,crc32=?,sha256=? WHERE id=?").run(actual.bytes,actual.crc32,actual.sha256,id);return candidate(id);
      }catch(error){
        try{c.prepare("UPDATE media_candidates SET state='deleting' WHERE id=?").run(id);await files.removeCandidate(jobId,entry.id);c.prepare('DELETE FROM media_candidates WHERE id=?').run(id);}catch{c.prepare('UPDATE import_jobs SET cleanup_pending=1 WHERE id=?').run(jobId);throw new StudioError(507,'media_cleanup_failed');}
        throw error;
      }
    });},
    validateCandidate(id,metadata,kind){
      const initial=candidate(id);const active=requireJob(initial.jobId).activeAttemptId;if(!active)return Promise.reject(new StudioError(409,'import_attempt_conflict'));
      return operation(initial.jobId,async()=>{
        requireAttempt(initial.jobId,active);const value=candidate(id);
        if(value.kind!==kind||value.state!=='staged')throw new StudioError(409,'media_candidate_state_conflict');
        if(kind==='image'&&(!metadata||!Number.isSafeInteger(metadata.width)||!Number.isSafeInteger(metadata.height)||metadata.width<1||metadata.height<1||metadata.width*metadata.height>64_000_000))throw new StudioError(422,'invalid_image_metadata');
        const verified=await files.hash(value.path);if(verified.sha256!==value.sha256||verified.bytes!==value.bytes)throw new StudioError(507,'media_storage_corrupt');requireAttempt(initial.jobId,active);
        c.prepare("UPDATE media_candidates SET state='validated',metadata_json=? WHERE id=?").run(metadata?JSON.stringify(metadata):null,id);
      });
    },
    async getCandidate(entryId){const value=journal.forEntry(entryId);if(!value||value.state==='writing'||value.state==='deleting')return null;const hash=await files.hash(value.path);if(hash.sha256!==value.sha256||hash.bytes!==value.bytes)throw new StudioError(507,'media_storage_corrupt');return value;},
    readCandidate(id,signal){
      async function* read():AsyncGenerator<Uint8Array>{
        const pin=randomUUID();let pinned=false;
        try {
          if(closed)throw new StudioError(503,'service_closing');const value=candidate(id);
          await serial('job:'+value.jobId,()=>ctx.withBlob(value.sha256,()=>{if(requireJob(value.jobId).state==='withdrawn')throw new StudioError(410,'media_withdrawn');c.prepare('INSERT INTO media_read_pins VALUES(?,?,?,?)').run(pin,id,value.jobId,now());pinned=true;}));
          for await(const bytes of files.read(value.path,AbortSignal.any([signal,shutdown.signal])))yield bytes;
        } finally {if(pinned)c.prepare('DELETE FROM media_read_pins WHERE id=?').run(pin);readers.delete(iterator);}
      }
      const iterator=read();readers.add(iterator);return iterator;
    },
    discardCandidate(id){const initial=candidate(id);return operation(initial.jobId,()=>discardOriginalCandidate(ctx,candidate(id)));},
    publish:(jobId,attemptId,result)=>operation(jobId,()=>publishOriginals(ctx,jobId,attemptId,result)),
    withdraw(jobId){
      if(closed)return Promise.reject(new StudioError(503,'service_closing'));requireJob(jobId);
      db.transaction(()=>{
        c.prepare('INSERT INTO media_deletions SELECT sha256,? FROM media_refs WHERE job_id=? ON CONFLICT DO NOTHING').run(now(),jobId);
        c.prepare('DELETE FROM media_refs WHERE job_id=?').run(jobId);
        c.prepare("UPDATE import_jobs SET state='withdrawn',active_attempt_id=NULL,cleanup_pending=1,report_revision=report_revision+1,updated_at=? WHERE id=?").run(now(),jobId);
      });return operation(jobId,()=>cleanupOriginalJob(ctx,jobId));
    },
    cleanup(jobId){return operation(jobId,async()=>{if(!['rejected','cancelled','withdrawn'].includes(requireJob(jobId).state))throw new StudioError(409,'import_state_conflict');await cleanupOriginalJob(ctx,jobId);});},
    async recover(){
      if(pending.size||readers.size)throw new StudioError(409,'media_in_use');
      if(c.prepare("SELECT 1 FROM import_worker_runs WHERE state!='stopped'").get())throw new StudioError(409,'media_in_use');
      if(c.prepare("SELECT 1 FROM analysis_worker_runs WHERE state!='stopped'").get())throw new StudioError(409,'media_in_use');
      c.prepare('DELETE FROM media_read_pins').run();c.prepare('DELETE FROM source_pins').run();await scan();
      for(const value of journal.list()){
        const job=requireJob(value.jobId);
        if(['rejected','cancelled','withdrawn'].includes(job.state))continue;
        if(value.state==='writing'||value.state==='deleting'){await discardOriginalCandidate(ctx,value);continue;}
        if(value.state==='promoting'||c.prepare('SELECT 1 FROM media_publications WHERE entry_id=?').get(value.entryId)){await promoteCandidate(ctx,value);continue;}
        const hash=await files.hash(value.path);if(hash.sha256!==value.sha256||hash.bytes!==value.bytes)throw new StudioError(507,'media_storage_corrupt');
      }
      for(const row of c.prepare('SELECT id FROM import_jobs WHERE cleanup_pending=1').all())if(['rejected','cancelled','withdrawn'].includes(requireJob(String(row.id)).state))await cleanupOriginalJob(ctx,String(row.id));
      for(const row of c.prepare('SELECT sha256 FROM media_deletions').all())await cleanBlob(ctx,String(row.sha256));
    },
    close(){closing??=(async()=>{closed=true;shutdown.abort();await Promise.allSettled([...readers].map(iterator=>iterator.return(undefined)));readers.clear();await Promise.allSettled([...pending]);})();return closing;},
  };
}
