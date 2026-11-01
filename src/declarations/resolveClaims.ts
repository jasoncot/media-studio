import { createImportJournal } from '../imports/importJournal';
import type { DeclarationResolver } from '../imports/importTypes';
import type { StudioDatabase } from '../storage/storageTypes';
import type { ArchivePolicy } from '../imports/archivePolicy';
import type { OriginalStore } from '../originals/originalTypes';
import { parseManifest } from './manifestParser';
import type { ClaimResolutionInput,EntryClaims,ManifestResult,MediaReference,ReferenceKind,ReferenceRegistry,SourceClaim } from './declarationTypes';
export function resolveEntryClaims(input:ClaimResolutionInput):EntryClaims{
  const sources:SourceClaim[]=[];const conflicts=input.errors.map(error=>error.code);
  const defaults:SourceClaim={source:'default',profileRefs:input.settings.defaults.profileRef?[input.settings.defaults.profileRef]:[],permissionRef:input.settings.defaults.permissionRef,assetRole:'source',sceneRef:null,applied:false};sources.push(defaults);
  const folder=input.settings.folders.filter(folder=>input.pathKey.startsWith(input.policy.path(folder.path,true).key+'/')).sort((a,b)=>b.path.split('/').length-a.path.split('/').length)[0];
  let chosen=defaults;let folderClaim:SourceClaim|undefined;
  if(folder){folderClaim={source:'folder',path:folder.path,profileRefs:folder.profileRef?[folder.profileRef]:[],permissionRef:folder.permissionRef,assetRole:'source',sceneRef:null,applied:false};sources.push(folderClaim);chosen=folderClaim;}
  if(input.rows.length>1)conflicts.push('duplicate_manifest_target');
  for(const row of input.rows){const claim:SourceClaim={source:'manifest',line:row.line,path:row.path,profileRefs:row.profileRef?[row.profileRef]:[],permissionRef:row.permissionRef,assetRole:row.assetRole,sceneRef:row.sceneRef,applied:false};sources.push(claim);chosen=claim;if(folderClaim&&(JSON.stringify(folderClaim.profileRefs)!==JSON.stringify(claim.profileRefs)||folderClaim.permissionRef!==claim.permissionRef))conflicts.push('manifest_folder_conflict');if(row.sha256&&row.sha256!==input.sha256)conflicts.push('manifest_sha256_mismatch');}
  const available=new Set(input.references.map(ref=>ref.kind+'\0'+ref.ref));const active=input.rows.length?sources.filter(source=>source.source==='manifest'||source.source==='folder'):[chosen];
  for(const claim of active){for(const ref of claim.profileRefs)if(!available.has('profile\0'+ref))conflicts.push('profile_reference_missing');if(claim.permissionRef&&!available.has('permission\0'+claim.permissionRef))conflicts.push('permission_reference_missing');if(claim.sceneRef&&!available.has('scene\0'+claim.sceneRef))conflicts.push('scene_reference_missing');}
  const unique=[...new Set(conflicts)];if(!unique.length)chosen.applied=true;
  return{effectiveProfileRefs:unique.length?[]:chosen.profileRefs,permissionRef:unique.length?null:chosen.permissionRef,assetRole:chosen.assetRole,sceneRef:unique.length?null:chosen.sceneRef,sources,conflicts:unique,requiresReview:true};
}
export function createDeclarationResolver(deps:{db:StudioDatabase;references:ReferenceRegistry;policy:ArchivePolicy;originals:OriginalStore}):DeclarationResolver{
  const {db,references,policy,originals}=deps;const c=db.connection;const jobs=createImportJournal(db,Date.now);
  return{async resolve(jobId){
    const job=jobs.get(jobId);if(!job)throw new Error('import_not_found');const entries=jobs.entries(jobId);const manifest=entries.find(entry=>entry.kind==='manifest');
    const saved=c.prepare('SELECT result_json FROM declaration_documents WHERE job_id=?').get(jobId);let document:ManifestResult;
    if(saved)document=JSON.parse(String(saved.result_json)) as ManifestResult;
    else{
      document={rows:[],documentErrors:[],rowErrors:[]};let sha256:string|null=null;
      if(manifest){
        const candidate=await originals.getCandidate(manifest.id);
        if(!candidate)document.documentErrors.push({code:'manifest_unavailable',line:null});
        else{const pieces:Buffer[]=[];let length=0;for await(const bytes of originals.readCandidate(candidate.id,new AbortController().signal)){length+=bytes.byteLength;if(length>1_048_576)throw new Error('manifest_byte_limit');pieces.push(Buffer.from(bytes));}sha256=candidate.sha256;document=parseManifest(Buffer.concat(pieces),policy);}
      }
      const inventory=new Map(entries.map(entry=>[entry.pathKey,entry]));
      for(const row of document.rows){const target=inventory.get(row.key);if(!target)document.rowErrors.push({code:'manifest_target_missing',line:row.line,key:row.key});else if(target.kind!=='image'||target.outcome==='rejected')document.rowErrors.push({code:'manifest_target_unavailable',line:row.line,key:row.key});}
      c.prepare('INSERT INTO declaration_documents VALUES(?,?,?,?)').run(jobId,manifest?.id??null,sha256,JSON.stringify(document));
    }
    const byPath=new Map<string,ManifestResult['rows']>();for(const row of document.rows){const list=byPath.get(row.key)??[];list.push(row);byPath.set(row.key,list);}
    const byError=new Map<string,ManifestResult['rowErrors']>();const global=document.documentErrors.concat(document.rowErrors.filter(error=>!error.key));for(const error of document.rowErrors)if(error.key){const list=byError.get(error.key)??[];list.push(error);byError.set(error.key,list);}
    const refCache=new Map<string,MediaReference|null>();
    const reference=(kind:ReferenceKind,ref:string|null):MediaReference|null=>{if(!ref)return null;const key=kind+'\0'+ref;if(!refCache.has(key))refCache.set(key,references.get(kind,ref));return refCache.get(key)??null;};
    const issues=new Set(document.documentErrors.concat(document.rowErrors).map(error=>error.code));let unresolvedEntries=manifest&&issues.size?1:0;
    for(const entry of entries){
      if(entry.kind!=='image'||!['staged','imported'].includes(entry.outcome))continue;
      const stored=c.prepare('SELECT claims_json FROM entry_claims WHERE entry_id=?').get(entry.id);let claims:EntryClaims;
      if(stored)claims=JSON.parse(String(stored.claims_json)) as EntryClaims;
      else{
        const rows=byPath.get(entry.pathKey!)??[];const resolved:MediaReference[]=[];
        const add=(kind:ReferenceKind,ref:string|null):void=>{const value=reference(kind,ref);if(value)resolved.push(value);};
        add('profile',job.settings.defaults.profileRef);add('permission',job.settings.defaults.permissionRef);
        for(const folder of job.settings.folders){add('profile',folder.profileRef);add('permission',folder.permissionRef);}
        for(const row of rows){add('profile',row.profileRef);add('permission',row.permissionRef);add('scene',row.sceneRef);}
        const candidate=await originals.getCandidate(entry.id);const original=c.prepare('SELECT sha256 FROM media_refs WHERE entry_id=?').get(entry.id);
        claims=resolveEntryClaims({policy,pathKey:entry.pathKey!,sha256:candidate?.sha256??(original?String(original.sha256):null),settings:job.settings,rows,errors:global.concat(byError.get(entry.pathKey!)??[]),references:resolved});
        c.prepare('INSERT INTO entry_claims VALUES(?,?,?)').run(entry.id,jobId,JSON.stringify(claims));
      }
      if(!c.prepare('SELECT 1 FROM entry_reviews WHERE entry_id=?').get(entry.id)){if(claims.conflicts.length)unresolvedEntries++;for(const issue of claims.conflicts)issues.add(issue);}
    }
    return{unresolvedEntries,issueCodes:[...issues]};
  }};
}
