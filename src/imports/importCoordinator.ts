import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join,extname } from 'node:path';
import { performance } from 'node:perf_hooks';
import { StudioError } from '../errors';
import type { StudioConfig } from '../config';
import type { StudioDatabase } from '../storage/storageTypes';
import type { OriginalStore } from '../originals/originalTypes';
import type { WorkerRunner } from '../workers/workerTypes';
import type { ArchiveClient,ArchiveSession } from './archiveClient';
import type { ArchivePolicy } from './archivePolicy';
import { isArchivePrefix } from './archivePolicy';
import { inspectImageEnvelope } from './imageEnvelope';
import type { ImageValidator } from './imageValidator';
import { emptyImportCounts,JOB_BUDGET_MS,TERMINAL_IMPORT_STATES } from './importTypes';
import type { DeclarationResolver,ImportAttempt,ImportChange,ImportCounts,ImportJournal,ImportSummary } from './importTypes';
import { requireUuid } from '../submissions/validation';
export interface ImportCoordinator {
  wake():void;cancel(jobId:string):Promise<void>;retry(jobId:string,key:string):Promise<ImportSummary>;
  recover(options?:{deferWake:boolean}):Promise<void>;close():Promise<void>;availability():{available:boolean;reasonCode:string|null};
}
export interface ImportCoordinatorDeps {config:StudioConfig;db:StudioDatabase;journal:ImportJournal;runner:WorkerRunner;archives:ArchiveClient;originals:OriginalStore;images:ImageValidator;policy:ArchivePolicy;declarations:DeclarationResolver;now:()=>number}
const fatalArchives=new Set(['invalid_zip_structure','unsafe_archive_path','archive_path_collision','archive_special_entry','archive_encrypted','nested_archive','archive_expansion_limit','archive_entry_limit','archive_multipart','archive_compression_unsupported','archive_name_limit','ambiguous_archive_name','archive_source_changed']);
const transient=new Set(['worker_isolation_unavailable','worker_interrupted','worker_exit','archive_storage_unavailable','image_storage_unavailable','media_in_use']);
const terminal=(job:ImportSummary):boolean=>TERMINAL_IMPORT_STATES.some(state=>state===job.state);
export function createImportCoordinator(deps:ImportCoordinatorDeps):ImportCoordinator {
  const {config,db,journal,runner,archives,originals,images,policy,declarations,now}=deps;const c=db.connection;
  let deferredWake=false;let closed=false;let ready=false;let blocked=false;let requested=false;let running:Promise<void>|undefined;let closing:Promise<void>|undefined;
  let current:{jobId:string;controller:AbortController;done:Promise<void>}|undefined;
  const cancellations=new Map<string,Promise<void>>();
  const requireJob=(id:string):ImportSummary=>{const job=journal.get(id);if(!job)throw new StudioError(404,'import_not_found');return job;};
  const available=():boolean=>ready&&!deferredWake&&!closed&&!blocked;
  function counts(jobId:string):ImportCounts{
    const entries=journal.entries(jobId);const count=emptyImportCounts();count.entries=entries.length;
    for(const entry of entries){if(entry.outcome==='rejected')count.rejected++;else if(entry.outcome==='ignored')count.ignored++;else if(entry.outcome==='not_processed')count.notProcessed++;if(entry.outcome==='staged'&&entry.kind==='image'){count.importedImages++;if(!c.prepare('SELECT 1 FROM entry_reviews WHERE entry_id=?').get(entry.id))count.pendingReviews++;}if(entry.outcome==='staged'&&entry.kind==='manifest')count.retainedManifests++;}
    return count;
  }
  async function stopWorkers(jobId:string,reader?:ArchiveSession):Promise<boolean>{
    if(reader)await reader.close().catch(()=>undefined);
    const result=await runner.recover(journal.listWorkers(jobId));if(result.blockedRunIds.length){blocked=true;return false;}return true;
  }
  async function execute(attempt:ImportAttempt,controller:AbortController):Promise<void>{
    const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(Math.max(1,attempt.remainingMs))]);let reader:ArchiveSession|undefined;
    const began=performance.now();const base=JOB_BUDGET_MS-attempt.remainingMs;
    const elapsed=():number=>Math.min(JOB_BUDGET_MS,Math.max(requireJob(attempt.jobId).elapsedMs,base+Math.max(0,now()-attempt.startedAt,Math.ceil(performance.now()-began))));
    const checkpoint=(change:ImportChange={}):ImportSummary=>{signal.throwIfAborted();const job=requireJob(attempt.jobId);if(job.activeAttemptId!==attempt.id)throw new StudioError(409,'import_attempt_conflict');return journal.transition(job.id,attempt.id,[job.state],{...change,elapsedMs:elapsed()});};
    try {
      await originals.recover();checkpoint();const job=requireJob(attempt.jobId);const source=join(config.dataDirectory,'intake',requireUuid(job.uploadId,'invalid_upload_id')+'.bin');
      const upload=c.prepare('SELECT declared_bytes,actual_sha256 FROM studio_uploads WHERE id=?').get(job.uploadId)!;
      const file=await open(source,constants.O_RDONLY|constants.O_NOFOLLOW);let actual:string;
      try{const stat=await file.stat();if(!stat.isFile()||stat.mode&0o077||stat.size!==Number(upload.declared_bytes))throw new StudioError(422,'archive_source_changed');const hash=createHash('sha256');for await(const chunk of file.createReadStream({autoClose:false,signal,highWaterMark:65_536}))hash.update(chunk as Buffer);actual=hash.digest('hex');}finally{await file.close();}
      if(actual!==upload.actual_sha256)throw new StudioError(422,'archive_source_changed');checkpoint({state:'inventory'});
      const inventory=await archives.inventory(attempt,source,signal);checkpoint({inventoryComplete:inventory.inventoryComplete});
      if(!inventory.inventoryComplete)throw new StudioError(422,inventory.fatalReason??'worker_interrupted');
      const decision=policy.inventory(inventory.headers,job.settings);if(decision.fatalReason)throw new StudioError(422,decision.fatalReason);
      try{await originals.reserve(job.id,decision.candidateReservationBytes);}catch(error){if(error instanceof StudioError&&['original_quota_exceeded','original_storage_unavailable'].includes(error.code)){checkpoint({state:'waiting_capacity',activeAttemptId:null,reasonCode:error.code});return;}throw error;}
      checkpoint({state:'streaming'});reader=await archives.open(attempt,source,signal);
      for(const item of decision.entries){
        checkpoint();let entry=journal.checkpointEntry(job.id,attempt.id,item.header.ordinal,{header:item.header,displayPath:item.displayPath,pathKey:item.key,kind:item.kind});
        if(entry.kind==='directory'){journal.checkpointEntry(job.id,attempt.id,entry.ordinal,{outcome:'ignored',payload:'validated',reasonCode:'directory'});continue;}
        const previous=await originals.getCandidate(entry.id);
        if(entry.outcome==='rejected'&&!previous)continue;
        if(!previous){
          let prefix:Uint8Array;
          try{prefix=await reader.peek(entry.ordinal);}catch(error){if(error instanceof StudioError&&error.status===422&&error.code.startsWith('entry_')){journal.checkpointEntry(job.id,attempt.id,entry.ordinal,{outcome:'rejected',reasonCode:error.code,payload:'rejected'});continue;}throw error;}
          if(isArchivePrefix(prefix))throw new StudioError(422,'nested_archive');
          if(item.reasonCode){journal.checkpointEntry(job.id,attempt.id,entry.ordinal,{outcome:'rejected',payload:'not_validated',reasonCode:item.reasonCode});continue;}
          const sidecar=item.displayPath.split('/').some(part=>part==='__MACOSX'||part.startsWith('._'))||['.DS_Store','Thumbs.db','desktop.ini'].includes(item.displayPath.split('/').at(-1)!);
          if(sidecar||entry.kind==='other'){journal.checkpointEntry(job.id,attempt.id,entry.ordinal,{outcome:'ignored',payload:'not_validated',reasonCode:sidecar?'os_sidecar':'unsupported_file'});continue;}
          if(entry.kind==='image'){const envelope=inspectImageEnvelope(prefix,extname(item.displayPath));if(!envelope.ok){journal.checkpointEntry(job.id,attempt.id,entry.ordinal,{outcome:'rejected',payload:'not_validated',reasonCode:envelope.reasonCode});continue;}}
        }
        let candidate=previous;
        try{candidate??=await originals.stage(job.id,attempt.id,entry,reader.read(entry.ordinal),signal);}catch(error){if(error instanceof StudioError&&error.status===422&&error.code.startsWith('entry_')){journal.checkpointEntry(job.id,attempt.id,entry.ordinal,{outcome:'rejected',payload:'rejected',reasonCode:error.code});continue;}throw error;}
        checkpoint({state:'validating'});
        if(candidate.state==='staged'){
          if(entry.kind==='image'){
            const validation=await images.validate(attempt,entry,candidate,signal);checkpoint();
            if(!validation.ok){await originals.discardCandidate(candidate.id);journal.checkpointEntry(job.id,attempt.id,entry.ordinal,{outcome:'rejected',payload:'validated',validation:'rejected',reasonCode:validation.reasonCode});checkpoint({state:'streaming'});continue;}
            await originals.validateCandidate(candidate.id,validation.metadata,'image');
          }else await originals.validateCandidate(candidate.id,null,'manifest');
        }
        checkpoint();entry=journal.checkpointEntry(job.id,attempt.id,entry.ordinal,{candidateId:candidate.id,outcome:'staged',payload:'validated',validation:'valid',reasonCode:null});checkpoint({state:'streaming'});
      }
      const declaration=await declarations.resolve(job.id);checkpoint();if(!await stopWorkers(job.id,reader))throw new StudioError(503,'worker_stop_unconfirmed');reader=undefined;
      const report=counts(job.id);report.unresolvedDeclarations=declaration.unresolvedEntries;
      const issues=report.rejected>0||report.importedImages===0||declaration.unresolvedEntries>0||declaration.issueCodes.length>0||journal.entries(job.id).some(entry=>entry.reasonCode==='unsupported_file');
      checkpoint({state:'publishing',counts:report});await originals.publish(job.id,attempt.id,{state:issues?'completed_with_issues':'completed',counts:report,declarations:declaration,completedAt:now()});journal.releaseArchiveLease(job.id);
    }catch(error){
      const stopped=await stopWorkers(attempt.jobId,reader);reader=undefined;
      const job=requireJob(attempt.jobId);if(job.activeAttemptId!==attempt.id||terminal(job))return;
      const code=!stopped?'worker_stop_unconfirmed':closed?'service_interrupted':signal.aborted?'import_time_limit':error instanceof StudioError?error.code:'import_io_failed';
      for(const entry of journal.entries(job.id))if(entry.outcome==='staged'||entry.outcome==='not_processed')journal.checkpointEntry(job.id,attempt.id,entry.ordinal,{outcome:'not_processed',reasonCode:fatalArchives.has(code)?'archive_rejected':code});
      if(fatalArchives.has(code)){
        journal.transition(job.id,attempt.id,[job.state],{state:'rejected',activeAttemptId:null,reasonCode:code,counts:counts(job.id),cleanupPending:true,elapsedMs:elapsed()});
        await originals.cleanup(job.id);journal.releaseArchiveLease(job.id);
      }else{
        const automatic=stopped&&!closed&&transient.has(code)&&job.retryCount<2&&elapsed()<JOB_BUDGET_MS;
        journal.transition(job.id,attempt.id,[job.state],{state:automatic?'queued':'interrupted',activeAttemptId:null,reasonCode:code,retryCount:job.retryCount+(automatic?1:0),elapsedMs:elapsed(),counts:counts(job.id)});
        if(automatic)await new Promise(resolve=>setTimeout(resolve,100*(job.retryCount+1)));
      }
    }finally{if(reader)await stopWorkers(attempt.jobId,reader);}
  }
  function wake():void{deferredWake=false;
    requested=true;if(running||!available())return;
    running=(async()=>{
      do{
        requested=false;const attempted=new Set<string>();const caps=await runner.capabilities();if(!caps.available)return;
        while(available()){
          const next=c.prepare("SELECT id FROM import_jobs WHERE state IN ('queued','waiting_capacity') ORDER BY (state='waiting_capacity'),created_at,id LIMIT 1").get();if(!next||attempted.has(String(next.id)))break;
          const attempt=journal.claimNext(caps.importerId);if(!attempt)break;attempted.add(attempt.jobId);
          const controller=new AbortController();const done=execute(attempt,controller);current={jobId:attempt.jobId,controller,done};
          try{await done;}finally{current=undefined;}
          // Automatic retries remain eligible within this wake, while capacity waits pause until another wake.
          if(requireJob(attempt.jobId).state==='queued')attempted.delete(attempt.jobId);
        }
      }while(requested&&available());
    })().catch(()=>{blocked=true;}).finally(()=>{running=undefined;if(requested&&available())wake();});
  }
  function cancel(jobId:string):Promise<void>{
      const existing=cancellations.get(jobId);if(existing)return existing;const job=requireJob(jobId);
      if(terminal(job)&&!(['cancelled','withdrawn'].includes(job.state)&&job.cleanupPending))return Promise.resolve();
      if(!['cancelled','withdrawn'].includes(job.state))journal.transition(job.id,job.activeAttemptId,[job.state],{state:'cancel_requested',activeAttemptId:null,cleanupPending:true,reasonCode:'operator_cancelled'});
      const active=current?.jobId===jobId?current:undefined;active?.controller.abort(new Error('import_cancelled'));
      const task=(async()=>{
        await active?.done;if(!await stopWorkers(jobId))throw new StudioError(503,'worker_stop_unconfirmed');
        const latest=requireJob(jobId);if(latest.state==='withdrawn')return;
        if(latest.state!=='cancelled')journal.transition(jobId,latest.activeAttemptId,[latest.state],{state:'cancelled',activeAttemptId:null,cleanupPending:true});
        await originals.cleanup(jobId);journal.releaseArchiveLease(jobId);
      })();cancellations.set(jobId,task);void task.finally(()=>cancellations.delete(jobId)).catch(()=>undefined);return task;
  }
  const timer=setInterval(()=>{if(!deferredWake)wake();},60_000);timer.unref();
  return{
    wake,availability:()=>({available:ready&&!closed&&!blocked,reasonCode:closed?'service_closing':blocked?'worker_stop_unconfirmed':ready?null:'import_recovery_pending'}),
    cancel,
    async retry(jobId,key){
      requireUuid(key,'invalid_idempotency_key');const digest=createHash('sha256').update('retry\0'+jobId).digest('hex');
      const job=db.transaction(()=>{
        const replay=c.prepare('SELECT * FROM import_requests WHERE key=?').get(key);if(replay){if(replay.operation!=='retry'||replay.digest!==digest)throw new StudioError(409,'import_request_conflict');return requireJob(jobId);}
        const value=requireJob(jobId);if(['completed','completed_with_issues'].includes(value.state)){c.prepare("INSERT INTO import_requests(key,operation,digest,job_id) VALUES(?,'retry',?,?)").run(key,digest,jobId);return value;}
        if(!['interrupted','waiting_capacity'].includes(value.state))throw new StudioError(409,'import_not_retryable');if(value.elapsedMs>=JOB_BUDGET_MS)throw new StudioError(409,'import_budget_exhausted');
        if(Number(c.prepare("SELECT COUNT(*) AS n FROM import_jobs WHERE id!=? AND state IN ('queued','waiting_capacity')").get(jobId)?.n)>=4)throw new StudioError(409,'import_queue_full');
        c.prepare("UPDATE import_jobs SET state='queued',active_attempt_id=NULL,updated_at=?,reason_code=NULL WHERE id=?").run(now(),jobId);c.prepare("INSERT INTO import_requests(key,operation,digest,job_id) VALUES(?,'retry',?,?)").run(key,digest,jobId);return requireJob(jobId);
      });wake();return Promise.resolve(job);
    },
    async recover(options){
      if(current)throw new StudioError(409,'import_busy');ready=false;
      for(const job of journal.listRecoverable())if(job.activeAttemptId){
        // Keep durable execution checkpoints when no worker could still be
        // running. Stopping any surviving worker journals its conservative
        // elapsed charge atomically before recovery can release its lease.
        journal.transition(job.id,job.activeAttemptId,[job.state],{state:job.state==='cancel_requested'?'cancel_requested':'interrupted',activeAttemptId:null,elapsedMs:job.elapsedMs,reasonCode:'process_interrupted'});
      }
      const result=await runner.recover(journal.listWorkers());blocked=result.blockedRunIds.length>0;if(blocked)return;
      await originals.recover();
      for(const row of c.prepare("SELECT id FROM import_jobs WHERE state='cancel_requested'").all())await cancel(String(row.id));
      for(const row of c.prepare("SELECT j.id FROM import_jobs j JOIN archive_leases l ON l.job_id=j.id WHERE j.state IN ('completed','completed_with_issues','rejected','cancelled','withdrawn') AND j.cleanup_pending=0").all())journal.releaseArchiveLease(String(row.id));
      ready=true;deferredWake=options?.deferWake??false;if(!deferredWake)wake();
    },
    close(){closing??=(async()=>{closed=true;clearInterval(timer);current?.controller.abort(new Error('service_closing'));await running;await Promise.allSettled([...cancellations.values()]);})();return closing;},
  };
}
