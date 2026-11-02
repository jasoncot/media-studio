import type { StudioDatabase } from './storageTypes';
export function outstandingOriginalBytes(db:StudioDatabase):bigint {
  if(!db.connection.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='media_reservations'").get())return 0n;
  const rows=db.connection.prepare(`SELECT r.bytes,
    COALESCE((SELECT SUM(m.bytes) FROM media_candidates m WHERE m.job_id=r.job_id AND m.state IN ('staged','validated','promoting')),0) AS candidates,
    COALESCE((SELECT SUM(b.bytes) FROM media_blobs b WHERE b.owner_job_id=r.job_id AND NOT EXISTS(SELECT 1 FROM media_candidates m WHERE m.entry_id=b.owner_entry_id AND m.state IN ('staged','validated','promoting'))),0) AS objects
    FROM media_reservations r`).all();
  return rows.reduce((total,r)=>total+BigInt(Math.max(0,Number(r.bytes)-Number(r.candidates)-Number(r.objects))),0n);
}
export function outstandingDerivedBytes(db:StudioDatabase):bigint {
  if(!db.connection.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='derived_reservations'").get())return 0n;
  const rows=db.connection.prepare(`SELECT r.bytes,COALESCE((SELECT SUM(a.written_bytes) FROM derived_artifacts a WHERE a.attempt_id=r.attempt_id AND a.committed=0),0) AS written FROM derived_reservations r`).all();
  return rows.reduce((sum,row)=>sum+BigInt(Math.max(0,Number(row.bytes)-Number(row.written))),0n);
}
