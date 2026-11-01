import { createHash } from 'node:crypto';
import { StudioError } from '../errors';
import type { StudioConfig } from '../config';
import type { StudioDatabase } from '../storage/storageTypes';
import type { WithUploadGuard } from '../intake/intakeTypes';
import type { WorkerRunner,WorkerCapabilities } from '../workers/workerTypes';
import type { OriginalStore,OriginalCapacity } from '../originals/originalTypes';
import type { ImportCoordinator } from './importCoordinator';
import type { ImportJournal,ImportSettings,ImportSummary } from './importTypes';
import { requireUuid } from '../submissions/validation';
export interface ImportCapacity {workers:WorkerCapabilities;originals:OriginalCapacity;activeImports:number;queuedImports:number}
export interface StudioImportService {
  start(submissionId:string,settings:ImportSettings,key:string):Promise<{import:ImportSummary;replayed:boolean}>;
  get(id:string):ImportSummary|null;getForSubmission(id:string):ImportSummary|null;
  retry(id:string,key:string):Promise<ImportSummary>;cancel(id:string,key:string):Promise<ImportSummary>;
  capacity():Promise<ImportCapacity>;close():Promise<void>;
}
export function createImportService(deps:{config:StudioConfig;db:StudioDatabase;uploadGuard:WithUploadGuard;journal:ImportJournal;coordinator:ImportCoordinator;runner:WorkerRunner;originals:OriginalStore;now:()=>number}):StudioImportService {
  const {db,journal,coordinator,runner,uploadGuard,originals,now}=deps;const c=db.connection;
  const requireSubmission=(id:string):void=>{requireUuid(id,'invalid_submission_id');if(!c.prepare('SELECT 1 FROM submissions WHERE id=?').get(id))throw new StudioError(404,'submission_not_found');};
  const requireJob=(id:string):ImportSummary=>{requireUuid(id,'invalid_import_id');const job=journal.get(id);if(!job)throw new StudioError(404,'import_not_found');return job;};
  const requireAvailable=():void=>{const status=coordinator.availability();if(!status.available)throw new StudioError(503,status.reasonCode??'worker_isolation_unavailable');};
  return{
    async start(submissionId,settings,key){
      requireUuid(key,'invalid_idempotency_key');requireSubmission(submissionId);
      if(c.prepare('SELECT 1 FROM media_withdrawals WHERE submission_id=?').get(submissionId))throw new StudioError(410,'media_withdrawn');
      const upload=c.prepare('SELECT id FROM studio_uploads WHERE submission_id=?').get(submissionId);const existing=journal.getForSubmission(submissionId);const request=c.prepare('SELECT job_id,operation FROM import_requests WHERE key=?').get(key);
      if(request&&(!existing||request.job_id!==existing.id||request.operation!=='start'))throw new StudioError(409,'import_request_conflict');
      if(!upload)throw new StudioError(409,'archive_not_verified');
      if(existing){const result=await uploadGuard(String(upload.id),()=>Promise.resolve(journal.start(String(upload.id),settings,key,existing.importerId)));return{import:result.job,replayed:result.replayed};}
      requireAvailable();const caps=await runner.capabilities();if(!caps.available)throw new StudioError(503,caps.reasonCode??'worker_isolation_unavailable');requireAvailable();
      const result=await uploadGuard(String(upload.id),()=>{if(c.prepare('SELECT 1 FROM media_withdrawals WHERE submission_id=?').get(submissionId))throw new StudioError(410,'media_withdrawn');return Promise.resolve(journal.start(String(upload.id),settings,key,caps.importerId));});coordinator.wake();return{import:result.job,replayed:result.replayed};
    },
    get(id){requireUuid(id,'invalid_import_id');return journal.get(id);},getForSubmission(id){requireSubmission(id);return journal.getForSubmission(id);},
    retry(id,key){requireJob(id);return coordinator.retry(id,key);},
    async cancel(id,key){
      requireUuid(key,'invalid_idempotency_key');const job=requireJob(id);const digest=createHash('sha256').update('cancel\0'+id).digest('hex');
      db.transaction(()=>{
        const replay=c.prepare('SELECT * FROM import_requests WHERE key=?').get(key);if(replay){if(replay.operation!=='cancel'||replay.digest!==digest)throw new StudioError(409,'import_request_conflict');return;}
        if(!['completed','completed_with_issues','rejected','cancelled','withdrawn'].includes(job.state))c.prepare("UPDATE import_jobs SET state='cancel_requested',active_attempt_id=NULL,cleanup_pending=1,reason_code='operator_cancelled',updated_at=?,report_revision=report_revision+1 WHERE id=?").run(now(),id);
        c.prepare("INSERT INTO import_requests(key,operation,digest,job_id) VALUES(?,'cancel',?,?)").run(key,digest,id);
      });
      // Cancellation is durable before response; coordinator owns/retries its bounded asynchronous cleanup.
      const operation=coordinator.cancel(id);void operation.catch(()=>undefined);return Promise.resolve(requireJob(id));
    },
    async capacity(){const status=coordinator.availability();const workers=status.available?await runner.capabilities():{available:false,reasonCode:status.reasonCode,importerId:'unavailable'};return{workers,originals:originals.capacity(),activeImports:Number(c.prepare("SELECT COUNT(*) AS n FROM import_jobs WHERE state IN ('hashing','inventory','streaming','validating','publishing','cancel_requested')").get()?.n),queuedImports:Number(c.prepare("SELECT COUNT(*) AS n FROM import_jobs WHERE state IN ('queued','waiting_capacity')").get()?.n)};},
    close:()=>coordinator.close(),
  };
}
