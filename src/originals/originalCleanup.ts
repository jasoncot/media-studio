import { StudioError } from '../errors';
import type { OriginalContext } from './originalContext';
import type { Candidate } from './originalTypes';
export async function discardOriginalCandidate(ctx:OriginalContext,candidate:Candidate):Promise<void> {
  const c=ctx.db.connection;
  if(c.prepare("SELECT 1 FROM import_worker_runs WHERE entry_id=? AND state!='stopped'").get(candidate.entryId))throw new StudioError(409,'media_in_use');
  if(c.prepare('SELECT 1 FROM media_read_pins WHERE candidate_id=?').get(candidate.id))throw new StudioError(409,'media_in_use');
  if(candidate.state==='object'||c.prepare('SELECT 1 FROM media_publications WHERE entry_id=?').get(candidate.entryId))throw new StudioError(409,'media_publication_pending');
  c.prepare("UPDATE media_candidates SET state='deleting' WHERE id=?").run(candidate.id);
  await ctx.files.removeCandidate(candidate.jobId,candidate.entryId);c.prepare('DELETE FROM media_candidates WHERE id=?').run(candidate.id);
}
export async function cleanBlob(ctx:OriginalContext,hash:string):Promise<void> {
  const c=ctx.db.connection;
  await ctx.withBlob(hash,async()=>{
    const blob=c.prepare('SELECT * FROM media_blobs WHERE sha256=?').get(hash);if(!blob)return;
    if(c.prepare('SELECT 1 FROM source_pins WHERE sha256=?').get(hash))throw new StudioError(409,'media_in_use');
    if(c.prepare('SELECT 1 FROM media_refs WHERE sha256=?').get(hash)||c.prepare('SELECT 1 FROM media_publications WHERE sha256=?').get(hash)||c.prepare('SELECT 1 FROM media_read_pins p JOIN media_candidates m ON m.id=p.candidate_id WHERE m.sha256=?').get(hash)){c.prepare('DELETE FROM media_deletions WHERE sha256=?').run(hash);return;}
    ctx.db.transaction(()=>{c.prepare("UPDATE media_blobs SET physical_state='deleting' WHERE sha256=?").run(hash);c.prepare('INSERT INTO media_deletions VALUES(?,?) ON CONFLICT DO NOTHING').run(hash,ctx.now());});
    await ctx.files.removeObject(hash);
    ctx.db.transaction(()=>{c.prepare('DELETE FROM media_deletions WHERE sha256=?').run(hash);c.prepare('DELETE FROM media_blobs WHERE sha256=?').run(hash);});
  });
}
export async function cleanupOriginalJob(ctx:OriginalContext,jobId:string):Promise<void> {
  const {db,journal,files}=ctx;const c=db.connection;ctx.assertWorkersStopped(jobId);
  if(c.prepare('SELECT 1 FROM media_refs WHERE job_id=?').get(jobId))throw new StudioError(409,'media_contribution_live');
  if(c.prepare('SELECT 1 FROM media_read_pins WHERE job_id=?').get(jobId))throw new StudioError(409,'media_in_use');
  if(c.prepare('SELECT 1 FROM source_pins WHERE import_job_id=?').get(jobId))throw new StudioError(409,'media_in_use');
  c.prepare('UPDATE import_jobs SET cleanup_pending=1 WHERE id=?').run(jobId);
  const hashes=new Set(c.prepare('SELECT sha256 FROM media_deletions').all().map(row=>String(row.sha256)));
  try {
    for(const candidate of journal.list(jobId)){
      if(candidate.sha256)hashes.add(candidate.sha256);
      // Mark source bytes unwritten before unlink; a concurrent upload admission stays conservative.
      if(candidate.state!=='object'){
        c.prepare("UPDATE media_candidates SET state='deleting' WHERE id=?").run(candidate.id);await files.removeCandidate(jobId,candidate.entryId);
      }
      db.transaction(()=>{if(candidate.sha256)c.prepare('INSERT INTO media_deletions SELECT sha256,? FROM media_blobs WHERE sha256=? ON CONFLICT DO NOTHING').run(ctx.now(),candidate.sha256);c.prepare('DELETE FROM media_publications WHERE entry_id=?').run(candidate.entryId);c.prepare('DELETE FROM media_candidates WHERE id=?').run(candidate.id);});
    }
    for(const row of c.prepare('SELECT sha256 FROM media_blobs WHERE owner_job_id=?').all(jobId))hashes.add(String(row.sha256));
    for(const hash of hashes){
      await ctx.withBlob(hash,()=>{
        const blob=c.prepare('SELECT * FROM media_blobs WHERE sha256=?').get(hash);if(!blob||blob.owner_job_id!==jobId)return;
        const pin=c.prepare('SELECT p.job_id,p.entry_id,r.bytes FROM media_publications p JOIN media_reservations r ON r.job_id=p.job_id WHERE p.sha256=? AND p.job_id!=? ORDER BY p.job_id LIMIT 1').get(hash,jobId);
        if(pin){
          const owner=c.prepare('SELECT bytes FROM media_reservations WHERE job_id=?').get(jobId);
          if(!owner||Number(owner.bytes)<Number(blob.bytes)||Number(pin.bytes)<Number(blob.bytes))throw new Error('media_accounting_corrupt');
          db.transaction(()=>{c.prepare('UPDATE media_blobs SET owner_job_id=?,owner_entry_id=? WHERE sha256=?').run(pin.job_id,pin.entry_id,hash);c.prepare('UPDATE media_reservations SET bytes=bytes-? WHERE job_id=?').run(blob.bytes,jobId);});
        }
      });
      await cleanBlob(ctx,hash);
    }
    await files.removeJob(jobId);
    db.transaction(()=>{
      if(c.prepare('SELECT 1 FROM media_blobs WHERE owner_job_id=?').get(jobId))throw new StudioError(409,'media_in_use');
      c.prepare('DELETE FROM media_reservations WHERE job_id=?').run(jobId);c.prepare('UPDATE import_jobs SET cleanup_pending=0 WHERE id=?').run(jobId);
    });
  }catch(error){if(error instanceof StudioError&&error.status===409)throw error;throw new StudioError(507,'media_cleanup_failed');}
}
