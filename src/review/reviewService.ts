import { StudioError } from '../errors';
import type { StudioDatabase } from '../storage/storageTypes';
import { createImportJournal } from '../imports/importJournal';
import { actionDigest,readAction,recordAction } from '../imports/actionJournal';
import { RETENTION_MS } from '../imports/importTypes';
import { requireUuid } from '../submissions/validation';
import { optionalReference,stableReference } from '../declarations/referenceValidation';
import type { ReferenceRegistry } from '../declarations/declarationTypes';
import { createImportReports } from './importReports';
import type { AcknowledgementResult,ReviewInput,ReviewRecord,ReviewResult,ReviewService } from './reviewTypes';
export function parseReviewInput(value:unknown):ReviewInput{
  if(!value||typeof value!=='object'||Array.isArray(value))throw new StudioError(400,'invalid_review');const r=value as Record<string,unknown>;const keys=['expectedRevision','disposition','profileRefs','permissionRef','assetRole','sceneRef'];
  if(Object.keys(r).length!==keys.length||Object.keys(r).some(k=>!keys.includes(k))||!Number.isSafeInteger(r.expectedRevision)||Number(r.expectedRevision)<0||!['accepted','excluded'].includes(String(r.disposition))||!['source','scene_baseline'].includes(String(r.assetRole))||!Array.isArray(r.profileRefs)||r.profileRefs.length>100)throw new StudioError(400,'invalid_review');
  const profileRefs=r.profileRefs.map(stableReference).sort();if(new Set(profileRefs).size!==profileRefs.length)throw new StudioError(400,'invalid_review');return{expectedRevision:Number(r.expectedRevision),disposition:r.disposition as ReviewInput['disposition'],profileRefs,permissionRef:optionalReference(r.permissionRef),assetRole:r.assetRole as ReviewInput['assetRole'],sceneRef:optionalReference(r.sceneRef)};
}
export function createReviewService(deps:{db:StudioDatabase;references:ReferenceRegistry;now:()=>number}):ReviewService{
  const{db,references,now}=deps;const c=db.connection;const jobs=createImportJournal(db,now);const reports=createImportReports(db);
  return{
    review(entryId,input,key){requireUuid(entryId,'invalid_entry_id');const body=parseReviewInput(input);const digest=actionDigest('review',{entryId,...body});
      return db.transaction(()=>{
        const entry=c.prepare('SELECT job_id FROM import_entries WHERE id=?').get(entryId);if(!entry)throw new StudioError(404,'import_entry_not_found');const job=jobs.get(String(entry.job_id))!;if(job.state==='withdrawn')throw new StudioError(410,'media_withdrawn');const replay=readAction<ReviewResult>(db,key,'review',digest);if(replay)return{...replay,replayed:true};
        if(['cancel_requested','cancelled','rejected'].includes(job.state)||!c.prepare("SELECT 1 FROM media_refs WHERE entry_id=? AND kind='image' UNION ALL SELECT 1 FROM media_candidates WHERE entry_id=? AND kind='image' AND state IN ('validated','object')").get(entryId,entryId))throw new StudioError(409,'review_not_available');
        const previous=Number(c.prepare('SELECT COALESCE(MAX(revision),0) AS n FROM entry_reviews WHERE entry_id=?').get(entryId)?.n);if(previous!==body.expectedRevision)throw new StudioError(409,'review_revision_conflict');
        for(const ref of body.profileRefs)if(!references.get('profile',ref))throw new StudioError(409,'reference_not_found');if(body.permissionRef&&!references.get('permission',body.permissionRef)||body.sceneRef&&!references.get('scene',body.sceneRef))throw new StudioError(409,'reference_not_found');
        const review:ReviewRecord={entryId,revision:previous+1,status:body.disposition,profileRefs:body.profileRefs,permissionRef:body.permissionRef,assetRole:body.assetRole,sceneRef:body.sceneRef,createdAt:now()};c.prepare('INSERT INTO entry_reviews VALUES(?,?,?,?)').run(entryId,review.revision,JSON.stringify(review),now());
        const count=reports.summary(job.id)!.counts;c.prepare('UPDATE import_jobs SET counts_json=?,report_revision=report_revision+1,updated_at=? WHERE id=?').run(JSON.stringify(count),now(),job.id);const result:ReviewResult={review,reportRevision:jobs.get(job.id)!.reportRevision,replayed:false};recordAction(db,key,'review',digest,result,job.id);c.prepare('INSERT INTO media_actions VALUES(?,?,?,?,?,?)').run(key,job.id,entryId,'review',review.revision,now());return result;
      });
    },
    acknowledge(jobId,expected,key){requireUuid(jobId,'invalid_import_id');if(!Number.isSafeInteger(expected)||expected<0)throw new StudioError(400,'invalid_report_revision');const digest=actionDigest('acknowledge',{jobId,expected});
      return db.transaction(()=>{const job=jobs.get(jobId);if(!job)throw new StudioError(404,'import_not_found');if(job.state==='withdrawn')throw new StudioError(410,'media_withdrawn');const replay=readAction<AcknowledgementResult>(db,key,'acknowledge',digest);if(replay)return{...replay,replayed:true};if(!['completed','completed_with_issues'].includes(job.state)||!job.inventoryComplete)throw new StudioError(409,'report_not_acknowledgeable');if(job.reportRevision!==expected)throw new StudioError(409,'report_revision_conflict');
        const acknowledgedAt=job.acknowledgedAt??now();const retireAt=job.retireAt??acknowledgedAt+RETENTION_MS;if(job.acknowledgedAt===null)c.prepare('UPDATE import_jobs SET acknowledged_at=?,retire_at=?,report_revision=report_revision+1,updated_at=? WHERE id=?').run(acknowledgedAt,retireAt,now(),jobId);
        const result:AcknowledgementResult={importId:jobId,acknowledgedAt,retireAt,reportRevision:jobs.get(jobId)!.reportRevision,replayed:false};recordAction(db,key,'acknowledge',digest,result,jobId);c.prepare('INSERT INTO media_actions VALUES(?,?,?,?,?,?)').run(key,jobId,null,'acknowledge',null,now());return result;});
    },
  };
}
