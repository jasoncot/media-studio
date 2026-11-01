import { StudioError } from '../errors';
import type { StudioDatabase } from '../storage/storageTypes';
import { createImportJournal } from '../imports/importJournal';
import type { ImportEntry,TechnicalMetadata } from '../imports/importTypes';
import type { EntryClaims,ManifestResult } from '../declarations/declarationTypes';
import type { EntryReport,ImportReports,ReviewRecord } from './reviewTypes';
export function createImportReports(db:StudioDatabase):ImportReports{
  const c=db.connection;const jobs=createImportJournal(db,Date.now);
  const latest=(entryId:string):ReviewRecord|null=>{const row=c.prepare('SELECT review_json FROM entry_reviews WHERE entry_id=? ORDER BY revision DESC LIMIT 1').get(entryId);return row?JSON.parse(String(row.review_json)) as ReviewRecord:null;};
  return{
    summary(jobId){const job=jobs.get(jobId);if(!job)return null;if(job.state==='withdrawn')return{...job,counts:{...job.counts,pendingReviews:0,unresolvedDeclarations:0}};
      const count={...job.counts};const images=c.prepare("SELECT e.id FROM import_entries e WHERE e.job_id=? AND (EXISTS(SELECT 1 FROM media_refs r WHERE r.entry_id=e.id AND r.kind='image') OR EXISTS(SELECT 1 FROM media_candidates m WHERE m.entry_id=e.id AND m.kind='image' AND m.state IN ('validated','object')))").all(jobId);count.pendingReviews=images.filter(row=>!latest(String(row.id))).length;
      count.unresolvedDeclarations=0;for(const row of c.prepare('SELECT entry_id,claims_json FROM entry_claims WHERE job_id=?').all(jobId))if((JSON.parse(String(row.claims_json)) as EntryClaims).conflicts.length&&!latest(String(row.entry_id)))count.unresolvedDeclarations++;
      const document=c.prepare('SELECT entry_id,result_json FROM declaration_documents WHERE job_id=?').get(jobId);if(document?.entry_id){const result=JSON.parse(String(document.result_json)) as ManifestResult;if(result.documentErrors.length||result.rowErrors.length)count.unresolvedDeclarations++;}
      return{...job,counts:count};
    },
    entries(jobId,after,limit){const job=jobs.get(jobId);if(!job)throw new StudioError(404,'import_not_found');if(!Number.isSafeInteger(after)||after<0||!Number.isInteger(limit)||limit<1||limit>100)throw new StudioError(400,'invalid_page');
      const rows=c.prepare('SELECT data_json FROM import_entries WHERE job_id=? AND ordinal>? ORDER BY ordinal LIMIT ?').all(jobId,after,limit+1);const items:EntryReport[]=rows.slice(0,limit).map(row=>{
        const e=JSON.parse(String(row.data_json)) as ImportEntry;const withdrawn=job.state==='withdrawn';const reference=withdrawn?undefined:c.prepare('SELECT r.sha256,r.metadata_json,b.bytes FROM media_refs r JOIN media_blobs b ON b.sha256=r.sha256 WHERE r.entry_id=?').get(e.id);const candidate=withdrawn?undefined:c.prepare('SELECT sha256,metadata_json,bytes FROM media_candidates WHERE entry_id=?').get(e.id);const data=reference??candidate;
        const source=withdrawn?undefined:c.prepare('SELECT claims_json FROM entry_claims WHERE entry_id=?').get(e.id);const claims=source?JSON.parse(String(source.claims_json)) as EntryClaims:null;const reviewed=withdrawn?null:latest(e.id);
        const doc=withdrawn||e.kind!=='manifest'?undefined:c.prepare('SELECT result_json FROM declaration_documents WHERE entry_id=?').get(e.id);const document=doc?JSON.parse(String(doc.result_json)) as ManifestResult:null;
        return{id:e.id,jobId,ordinal:e.ordinal,displayPath:withdrawn?null:e.displayPath??e.header?.name??null,kind:e.kind,outcome:withdrawn?'withdrawn':e.outcome,reasonCode:withdrawn?'media_withdrawn':e.reasonCode,published:Boolean(reference),bytes:withdrawn?0:Number(data?.bytes??e.header?.uncompressedBytes??0),sha256:data?.sha256?String(data.sha256):null,metadata:data?.metadata_json?JSON.parse(String(data.metadata_json)) as TechnicalMetadata:null,claims,review:reviewed??{entryId:e.id,revision:0,status:claims?.conflicts.length?'conflict':'pending'},document:document?{documentErrors:document.documentErrors,rowErrors:document.rowErrors}:null,rawNameSha256:withdrawn?null:e.rawNameSha256};
      });return{items,nextAfter:rows.length>limit?items.at(-1)!.ordinal:null};
    },
  };
}
