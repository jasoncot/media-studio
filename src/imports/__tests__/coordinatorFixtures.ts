import { createHash,randomUUID } from 'node:crypto';
import { mkdir,writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { intakeFixture } from '../../intake/__tests__/fixtures';
import { makeZip } from '../../__tests__/archiveFixtures';
import { registerCleanup } from '../../__tests__/fixtures';
import { openOriginalStore } from '../../originals/originalStore';
import { metadata } from '../../originals/__tests__/fixtures';
import { createImportJournal } from '../importJournal';
import { createImportCoordinator } from '../importCoordinator';
import { createArchivePolicy } from '../archivePolicy';
import { loadCaseFold17 } from '../unicodeCaseFold';
import { fileURLToPath } from 'node:url';
import type { ArchiveClient } from '../archiveClient';
import type { ImageValidator } from '../imageValidator';
import type { WorkerRunner } from '../../workers/workerTypes';
import type { EntryHeader } from '../importTypes';
export async function coordinatorFixture(entries:Array<{name:string;bytes:Buffer}>= [{name:'good.jpg',bytes:Buffer.from('ffd8ff616263','hex')},{name:'bad.jpg',bytes:Buffer.from('ffd8ff646566','hex')},{name:'notes.txt',bytes:Buffer.from('notes')}]){
  const bytes=makeZip(entries);const f=await intakeFixture(bytes.length);const uploaded=f.journal.reserve(f.submission.id,f.config.intakeQuotaBytes).record;
  f.journal.transition(uploaded.id,['allocating'],{state:'bytes_verified',committedBytes:bytes.length,actualSha256:createHash('sha256').update(bytes).digest('hex')});
  await mkdir(join(f.directory,'intake'),{mode:0o700});const path=join(f.directory,'intake',uploaded.id+'.bin');await writeFile(path,bytes,{mode:0o600});
  const journal=createImportJournal(f.db,f.now);const originals=await openOriginalStore({config:f.config,db:f.db,now:f.now});registerCleanup(()=>originals.close());
  const headers:EntryHeader[]=[];let offset=0;
  for(const [index,entry]of entries.entries()){const start=offset+30+Buffer.byteLength(entry.name);headers.push({ordinal:index+1,name:entry.name,rawName:Buffer.from(entry.name).toString('base64'),flags:0x800,method:0,crc32:crc32(entry.bytes),compressedBytes:entry.bytes.length,uncompressedBytes:entry.bytes.length,externalAttributes:0,versionMadeBy:20,localHeaderOffset:offset,dataStart:start,dataEnd:start+entry.bytes.length,directory:entry.name.endsWith('/'),special:false});offset=start+entry.bytes.length;}
  const archives:ArchiveClient={
    inventory:(attempt)=>{for(const header of headers)journal.checkpointEntry(attempt.jobId,attempt.id,header.ordinal,{header});return Promise.resolve({headers,inventoryComplete:true,fatalReason:null});},
    open:()=>Promise.resolve({peek:ordinal=>Promise.resolve(entries[ordinal-1].bytes.subarray(0,512)),read:ordinal=>(async function*(){yield await Promise.resolve(entries[ordinal-1].bytes);})(),close:()=>Promise.resolve()}),
  };
  const images:ImageValidator={validate:(_attempt,entry)=>Promise.resolve(entry.header?.name==='bad.jpg'?{ok:false,reasonCode:'image_decode_failed'}:{ok:true,metadata})};
  const runner:WorkerRunner={capabilities:()=>Promise.resolve({available:true,reasonCode:null,importerId:'test-v1'}),start:()=>Promise.reject(new Error('unexpected_runner_start')),stop:run=>{journal.updateWorker(run.id,{state:'stopped'});return Promise.resolve({code:0,signal:null,reasonCode:null,confirmedStopped:true});},recover:runs=>{for(const run of runs)journal.updateWorker(run.id,{state:'stopped'});return Promise.resolve({stoppedRunIds:runs.map(run=>run.id),blockedRunIds:[]});}};
  const policy=createArchivePolicy(await loadCaseFold17(fileURLToPath(new URL('../../../resources/unicode-17.0.0/CaseFolding.txt',import.meta.url))));
  const deps={config:f.config,db:f.db,journal,runner,archives,originals,images,policy,declarations:{resolve:()=>Promise.resolve({unresolvedEntries:0,issueCodes:[]})},now:f.now};
  const coordinator=createImportCoordinator(deps);registerCleanup(()=>coordinator.close());await coordinator.recover();
  const job=journal.start(uploaded.id,{manifestPath:null,defaults:{profileRef:null,permissionRef:null},folders:[]},randomUUID(),'test-v1').job;
  async function wait(states:readonly string[]){for(let n=0;n<600;n++){const result=journal.get(job.id)!;if(states.includes(result.state)&&(!['completed','completed_with_issues','cancelled','rejected','withdrawn'].includes(result.state)||!result.cleanupPending))return result;await new Promise(resolve=>setTimeout(resolve,5));}throw new Error('job did not reach '+states.join(','));}
  return {...f,job,journal,originals,archives,images,runner,policy,coordinator,deps,path,wait};
}
