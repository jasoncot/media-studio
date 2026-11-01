import { randomUUID } from 'node:crypto';
import { crc32 } from 'node:zlib';
import { intakeFixture } from '../../intake/__tests__/fixtures';
import { createImportJournal } from '../../imports/importJournal';
import { emptyImportCounts } from '../../imports/importTypes';
import type { ImportSettings,TechnicalMetadata } from '../../imports/importTypes';
import { openOriginalStore } from '../originalStore';
import type { Candidate, OriginalStore } from '../originalTypes';
import { registerCleanup } from '../../__tests__/fixtures';
export const metadata:TechnicalMetadata={format:'jpeg',width:1,height:1,orientation:null,channels:3,bitsPerSample:8,colourSpace:'srgb',hasAlpha:false,hasIccProfile:false};
export async function storeFixture(originalQuotaBytes=85_899_345_920) {
  const f=await intakeFixture();f.config.originalQuotaBytes=originalQuotaBytes;const imports=createImportJournal(f.db,f.now);const store=await openOriginalStore({config:f.config,db:f.db,now:f.now});registerCleanup(()=>store.close());
  function job(bytes:Buffer=Buffer.from('abc'),settings:ImportSettings={manifestPath:null,defaults:{profileRef:null,permissionRef:null},folders:[]}) {
    const submission=f.registry.createSubmission({...f.input,declaredBytes:bytes.length},randomUUID()).submission;
    const upload=f.journal.reserve(submission.id,f.config.intakeQuotaBytes).record;
    f.journal.transition(upload.id,['allocating'],{state:'bytes_verified',committedBytes:bytes.length,actualSha256:'a'.repeat(64)});
    const {job}=imports.start(upload.id,settings,randomUUID(),'test-v1');const attempt=imports.claimNext('test-v1')!;
    const entry=imports.checkpointEntry(job.id,attempt.id,1,{kind:'image',header:{ordinal:1,name:'x.jpg',rawName:'eC5qcGc=',flags:0,method:0,crc32:crc32(bytes),compressedBytes:bytes.length,uncompressedBytes:bytes.length,externalAttributes:0,versionMadeBy:20,localHeaderOffset:0,dataStart:35,dataEnd:35+bytes.length,directory:false,special:false}});
    return {job,attempt,entry,bytes};
  }
  async function stage(j:Awaited<ReturnType<typeof job>>,target:OriginalStore=store):Promise<Candidate> {
    await target.reserve(j.job.id,j.bytes.length);
    const candidate=await target.stage(j.job.id,j.attempt.id,j.entry,(async function*(){yield await Promise.resolve(j.bytes);})(),new AbortController().signal);
    await target.validateCandidate(candidate.id,metadata,'image');return candidate;
  }
  async function publish(j:Awaited<ReturnType<typeof job>>,target:OriginalStore=store):Promise<void> {
    imports.transition(j.job.id,j.attempt.id,['hashing','interrupted'],{state:'publishing'});
    await target.publish(j.job.id,j.attempt.id,{state:'completed',counts:{...emptyImportCounts(),entries:1,importedImages:1,originalBytes:j.bytes.length},declarations:{unresolvedEntries:0,issueCodes:[]},completedAt:f.now()});
  }
  return {...f,imports,store,job,stage,publish};
}
