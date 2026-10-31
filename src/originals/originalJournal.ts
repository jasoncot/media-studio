import type { SQLOutputValue } from 'node:sqlite';
import type { StudioDatabase } from '../storage/storageTypes';
import type { Candidate,OriginalCapacity,OriginalFiles } from './originalTypes';
import { StudioError } from '../errors';
export function createOriginalJournal(db:StudioDatabase,files:OriginalFiles,limit:number):{
  candidate(id:string):Candidate|null;forEntry(id:string):Candidate|null;list(jobId?:string):Candidate[];capacity():OriginalCapacity;
} {
  const c=db.connection;
  const row=(r:Record<string,SQLOutputValue>):Candidate=>({id:String(r.id),jobId:String(r.job_id),entryId:String(r.entry_id),attemptId:String(r.attempt_id),kind:r.kind as Candidate['kind'],expectedBytes:Number(r.expected_bytes),bytes:Number(r.bytes),crc32:Number(r.crc32),sha256:r.sha256===null?'':String(r.sha256),metadata:r.metadata_json===null?null:JSON.parse(String(r.metadata_json)) as Candidate['metadata'],state:r.state as Candidate['state'],path:r.state==='object'?files.objectPath(String(r.sha256)):files.candidatePath(String(r.job_id),String(r.entry_id))});
  return {
    candidate(id){const r=c.prepare('SELECT * FROM media_candidates WHERE id=?').get(id);return r?row(r):null;},
    forEntry(id){const r=c.prepare('SELECT * FROM media_candidates WHERE entry_id=?').get(id);return r?row(r):null;},
    list:jobId=>(jobId?c.prepare('SELECT * FROM media_candidates WHERE job_id=?').all(jobId):c.prepare('SELECT * FROM media_candidates').all()).map(row),
    capacity(){const reservedBytes=Number(c.prepare('SELECT COALESCE(SUM(bytes),0) AS n FROM media_reservations').get()?.n);const blobBytes=Number(c.prepare('SELECT COALESCE(SUM(bytes),0) AS n FROM media_blobs WHERE owner_job_id IS NULL').get()?.n);const chargedBytes=reservedBytes+blobBytes;if(!Number.isSafeInteger(chargedBytes)||chargedBytes>limit)throw new StudioError(507,'original_quota_below_reserved');return{limitBytes:limit,reservedBytes,blobBytes,chargedBytes,freeBudgetBytes:limit-chargedBytes};},
  };
}
