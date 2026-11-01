import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';
import { describe,expect,it } from 'vitest';
import { storeFixture,metadata } from '../../originals/__tests__/fixtures';
import { createArchivePolicy } from '../../imports/archivePolicy';
import { loadCaseFold17 } from '../../imports/unicodeCaseFold';
import { createReferenceRegistry } from '../referenceRegistry';
import { createDeclarationResolver } from '../resolveClaims';
import { emptyImportCounts } from '../../imports/importTypes';
async function policy(){return createArchivePolicy(await loadCaseFold17(fileURLToPath(new URL('../../../resources/unicode-17.0.0/CaseFolding.txt',import.meta.url))));}
describe('durable declaration provenance',()=>{
  it('new reference registration cannot confirm an old claim or merge photographer contexts',async()=>{
    const f=await storeFixture();const references=createReferenceRegistry(f.db,f.now);const resolver=createDeclarationResolver({db:f.db,references,policy:await policy(),originals:f.store});
    const a=f.job(Buffer.from('abc'),{manifestPath:null,defaults:{profileRef:'missing',permissionRef:null},folders:[]});await f.stage(a);f.imports.checkpointEntry(a.job.id,a.attempt.id,1,{displayPath:'x.jpg',pathKey:'x.jpg',outcome:'staged',validation:'valid'});
    const resolution=await resolver.resolve(a.job.id);expect(resolution.unresolvedEntries).toBe(1);references.register('profile',{ref:'missing'},randomUUID());expect((await resolver.resolve(a.job.id)).unresolvedEntries).toBe(1);
    f.imports.transition(a.job.id,a.attempt.id,['hashing'],{state:'publishing'});await f.store.publish(a.job.id,a.attempt.id,{state:'completed_with_issues',counts:emptyImportCounts(),declarations:resolution,completedAt:f.now()});
    references.register('profile',{ref:'other'},randomUUID());f.input.photographerId=f.registry.createPhotographer('Second credit').id;
    const b=f.job(Buffer.from('abc'),{manifestPath:null,defaults:{profileRef:'other',permissionRef:null},folders:[]});await f.stage(b);f.imports.checkpointEntry(b.job.id,b.attempt.id,1,{displayPath:'x.jpg',pathKey:'x.jpg',outcome:'staged',validation:'valid'});expect((await resolver.resolve(b.job.id)).unresolvedEntries).toBe(0);await f.publish(b);
    expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM media_blobs').get()?.n).toBe(1);expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM entry_claims').get()?.n).toBe(2);
    expect(f.db.connection.prepare('SELECT COUNT(DISTINCT s.photographer_id) AS n FROM media_refs r JOIN import_jobs j ON j.id=r.job_id JOIN submissions s ON s.id=j.submission_id').get()?.n).toBe(2);
  });
  it('retains manifest bytes and leaves a baseline blank under performer defaults',async()=>{
    const f=await storeFixture();const references=createReferenceRegistry(f.db,f.now);references.register('profile',{ref:'performer'},randomUUID());references.register('permission',{ref:'declared'},randomUUID());
    const j=f.job(Buffer.from('abc'),{manifestPath:'manifest.csv',defaults:{profileRef:'performer',permissionRef:'declared'},folders:[]});
    const csv=Buffer.from('path,profile_ref,permission_ref,asset_role\nroom.jpg,,,scene_baseline\n');await f.store.reserve(j.job.id,3+csv.length);
    const image=await f.store.stage(j.job.id,j.attempt.id,j.entry,(async function*(){yield await Promise.resolve(j.bytes);})(),new AbortController().signal);await f.store.validateCandidate(image.id,metadata,'image');f.imports.checkpointEntry(j.job.id,j.attempt.id,1,{pathKey:'room.jpg',displayPath:'room.jpg',outcome:'staged',validation:'valid'});
    const entry=f.imports.checkpointEntry(j.job.id,j.attempt.id,2,{kind:'manifest',displayPath:'manifest.csv',pathKey:'manifest.csv',header:{...j.entry.header!,ordinal:2,name:'manifest.csv',uncompressedBytes:csv.length,compressedBytes:csv.length,crc32:crc32(csv)}});const candidate=await f.store.stage(j.job.id,j.attempt.id,entry,(async function*(){yield await Promise.resolve(csv);})(),new AbortController().signal);await f.store.validateCandidate(candidate.id,null,'manifest');f.imports.checkpointEntry(j.job.id,j.attempt.id,2,{outcome:'staged',validation:'valid'});
    const resolver=createDeclarationResolver({db:f.db,references,policy:await policy(),originals:f.store});expect((await resolver.resolve(j.job.id)).unresolvedEntries).toBe(0);
    const claim=JSON.parse(String(f.db.connection.prepare('SELECT claims_json FROM entry_claims WHERE entry_id=?').get(j.entry.id)?.claims_json)) as Record<string,unknown>;expect(claim).toMatchObject({effectiveProfileRefs:[],permissionRef:null,assetRole:'scene_baseline'});
    const chunks=[];for await(const bytes of f.store.readCandidate(candidate.id,new AbortController().signal))chunks.push(bytes);expect(Buffer.concat(chunks).toString()).toBe(csv.toString());
  });
});
