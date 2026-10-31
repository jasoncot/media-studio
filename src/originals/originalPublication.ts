import { randomUUID } from 'node:crypto';
import { StudioError } from '../errors';
import type { ImportEntry } from '../imports/importTypes';
import { RETENTION_MS } from '../imports/importTypes';
import type { OriginalContext } from './originalContext';
import type { Candidate,PublicationResult } from './originalTypes';

export async function promoteCandidate(ctx:OriginalContext,candidate:Candidate):Promise<void> {
  const {db,files}=ctx;const c=db.connection;
  await ctx.withBlob(candidate.sha256,async()=>{
    let blob=c.prepare('SELECT * FROM media_blobs WHERE sha256=?').get(candidate.sha256);
    const object=files.objectPath(candidate.sha256);
    if(blob?.physical_state==='deleting'||blob?.physical_state==='corrupt')throw new StudioError(507,'media_storage_corrupt');
    const objectExists=await files.exists(object);
    if(objectExists&&!blob)throw new StudioError(507,'media_storage_corrupt');
    if(objectExists){
      const hash=await files.hash(object);
      if(hash.sha256!==candidate.sha256||hash.bytes!==candidate.bytes){if(blob)c.prepare("UPDATE media_blobs SET physical_state='corrupt' WHERE sha256=?").run(candidate.sha256);throw new StudioError(507,'media_storage_corrupt');}
    }else if(blob && blob.owner_job_id!==candidate.jobId)throw new StudioError(409,'media_publication_pending');
    if(candidate.state!=='object' && !(candidate.state==='promoting' && objectExists && !await files.exists(candidate.path))){
      const hash=await files.hash(candidate.path);if(hash.sha256!==candidate.sha256||hash.bytes!==candidate.bytes)throw new StudioError(507,'media_storage_corrupt');
    }
    db.transaction(()=>{
      if(!blob){c.prepare("INSERT INTO media_blobs VALUES(?,?,?,?, 'unpublished',?,?)").run(candidate.sha256,candidate.bytes,candidate.kind,candidate.metadata?JSON.stringify(candidate.metadata):null,candidate.jobId,candidate.entryId);blob=c.prepare('SELECT * FROM media_blobs WHERE sha256=?').get(candidate.sha256);}
      c.prepare("INSERT INTO media_publications VALUES(?,?,?,'prepared') ON CONFLICT(entry_id) DO NOTHING").run(candidate.jobId,candidate.entryId,candidate.sha256);
      if(candidate.state!=='object')c.prepare("UPDATE media_candidates SET state='promoting' WHERE id=?").run(candidate.id);
    });
    if(candidate.state!=='object'){
      if(objectExists)await files.removeCandidate(candidate.jobId,candidate.entryId);
      else await files.promote(candidate.jobId,candidate.entryId,candidate.sha256);
    }else if(!objectExists)throw new StudioError(507,'media_storage_corrupt');
    db.transaction(()=>{c.prepare("UPDATE media_candidates SET state='object' WHERE id=?").run(candidate.id);c.prepare("UPDATE media_publications SET state='promoted' WHERE entry_id=?").run(candidate.entryId);});
  });
}
export async function publishOriginals(ctx:OriginalContext,jobId:string,attemptId:string,result:PublicationResult):Promise<void> {
  const {db,journal}=ctx;const c=db.connection;ctx.requireAttempt(jobId,attemptId);ctx.assertWorkersStopped(jobId);
  if(ctx.requireJob(jobId).state!=='publishing')throw new StudioError(409,'import_state_conflict');
  const candidates=journal.list(jobId);
  if(candidates.some(candidate=>!['validated','object'].includes(candidate.state)))throw new StudioError(409,'media_candidate_not_validated');
  c.prepare('UPDATE import_jobs SET cleanup_pending=1 WHERE id=?').run(jobId);
  for(const candidate of candidates){ctx.requireAttempt(jobId,attemptId);await promoteCandidate(ctx,candidate);}
  db.transaction(()=>{
    ctx.requireAttempt(jobId,attemptId);ctx.assertWorkersStopped(jobId);
    let importedImages=0;let retainedManifests=0;let originalBytes=0;
    for(const candidate of journal.list(jobId)){
      if(candidate.state!=='object')throw new StudioError(409,'media_publication_pending');
      const blob=c.prepare('SELECT * FROM media_blobs WHERE sha256=?').get(candidate.sha256)!;
      if(blob.owner_job_id!==null){
        const owner=c.prepare('SELECT bytes FROM media_reservations WHERE job_id=?').get(blob.owner_job_id);
        if(!owner||Number(owner.bytes)<Number(blob.bytes))throw new Error('media_accounting_corrupt');
        c.prepare('UPDATE media_reservations SET bytes=bytes-? WHERE job_id=?').run(blob.bytes,blob.owner_job_id);
      }
      c.prepare("UPDATE media_blobs SET physical_state='live',owner_job_id=NULL,owner_entry_id=NULL WHERE sha256=?").run(candidate.sha256);
      c.prepare('INSERT INTO media_refs VALUES(?,?,?,?,?,?,?)').run(randomUUID(),candidate.entryId,jobId,candidate.sha256,candidate.kind,candidate.metadata?JSON.stringify(candidate.metadata):null,ctx.now());
      const row=c.prepare('SELECT data_json FROM import_entries WHERE id=?').get(candidate.entryId)!;const entry=JSON.parse(String(row.data_json)) as ImportEntry;
      entry.outcome='imported';entry.candidateId=null;c.prepare('UPDATE import_entries SET data_json=? WHERE id=?').run(JSON.stringify(entry),candidate.entryId);
      if(candidate.kind==='image')importedImages++;else retainedManifests++;originalBytes+=candidate.bytes;
    }
    c.prepare('DELETE FROM media_publications WHERE job_id=?').run(jobId);c.prepare('DELETE FROM media_candidates WHERE job_id=?').run(jobId);c.prepare('DELETE FROM media_reservations WHERE job_id=?').run(jobId);
    const counts={...result.counts,importedImages,retainedManifests,originalBytes,unresolvedDeclarations:result.declarations.unresolvedEntries};
    c.prepare('UPDATE import_jobs SET state=?,counts_json=?,cleanup_pending=0,active_attempt_id=NULL,updated_at=?,report_revision=report_revision+1,retire_at=? WHERE id=?').run(result.state,JSON.stringify(counts),result.completedAt,result.state==='completed'?result.completedAt+RETENTION_MS:null,jobId);
  });
}
