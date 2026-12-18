import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue, SQLOutputValue } from 'node:sqlite';
import type { AvailableEntryAnalysis, AnalysisJob, Purpose } from '../../shared/analysisDtos';
import type { EntryReportPage } from '../../src/review/reviewTypes';
import type { ImportSummary } from '../../src/imports/importTypes';
import { makeZip } from '../../src/__tests__/archiveFixtures';

export interface Contribution { submissionId: string; importId: string; photographerId: string; entries: EntryReportPage['items'] }
export interface BrowserFixture {
  root: string; secret: string; studioId: string; address(): URL;
  call<T>(path: string,method?: string,body?: unknown,key?: string): Promise<T>;
  importImages(entries: Array<{name:string;bytes:Buffer}>,photographerName?:string):Promise<Contribution>;
  analyze(contribution:Contribution,entryIds:string[],purposes:Purpose[],mode?:'automatic'|'manual'):Promise<AnalysisJob>;
  report(entryId:string,purpose:Purpose):Promise<AvailableEntryAnalysis>;
  waitRender(entryId:string,purpose:Purpose,revision?:number):Promise<AvailableEntryAnalysis>;
  inspect(sql:string,...parameters:SQLInputValue[]):Array<Record<string,SQLOutputValue>>;
  restart():Promise<void>;dispose():Promise<void>;
}
export async function createBrowserFixture():Promise<BrowserFixture> {
  const root=await mkdtemp(join(tmpdir(),'studio-browser-')),data=join(root,'data'),secret=randomBytes(32).toString('hex'),studioId=randomUUID(),contributions:Contribution[]=[];
  const env={...process.env,STUDIO_MEDIA_STUDIO_ID:studioId,STUDIO_MEDIA_DATA_DIRECTORY:data,STUDIO_MEDIA_ADMIN_SECRET:secret,STUDIO_MEDIA_BIND_HOST:'127.0.0.1',STUDIO_MEDIA_PORT:'0',STUDIO_MEDIA_WORKER_RUNTIME_DIRECTORY:fileURLToPath(new URL('../../dist/workers',import.meta.url)),STUDIO_MEDIA_ANALYSIS_RUNTIME_DIRECTORY:process.env.STUDIO_BROWSER_ANALYSIS_RUNTIME_DIRECTORY??fileURLToPath(new URL('../../.analysis-runtime',import.meta.url))};
  let child:ChildProcess|undefined,exited:Promise<void>|undefined,url:URL|undefined,projectId:string|undefined;
  async function launch():Promise<void>{
    child=spawn(process.execPath,[fileURLToPath(new URL('../../dist/main.mjs',import.meta.url))],{env,stdio:['ignore','pipe','pipe']});const current=child;exited=new Promise(accept=>current.once('close',()=>accept()));let pending='';
    url=await new Promise<URL>((accept,reject)=>{const timer=setTimeout(()=>reject(new Error('browser_fixture_start_timeout')),30_000);current.once('error',reject);current.once('exit',()=>{clearTimeout(timer);reject(new Error('browser_fixture_exited_before_ready'));});current.stderr?.resume();current.stdout?.on('data',(bytes:Buffer)=>{pending+=bytes.toString();for(;;){const index=pending.indexOf('\n');if(index<0)break;const line=pending.slice(0,index);pending=pending.slice(index+1);if(line.startsWith('{')){const record=JSON.parse(line) as {event?:string;address?:string};if(record.event==='studio_media_ready'&&record.address){clearTimeout(timer);accept(new URL(record.address));}}}});});
  }
  async function stop():Promise<void>{if(!child)return;const current=child,timer=setTimeout(()=>current.kill('SIGKILL'),10_000);try{if(current.exitCode===null&&current.signalCode===null)current.kill('SIGTERM');await exited;}finally{clearTimeout(timer);child=undefined;url=undefined;}}
  function address():URL{if(!url)throw new Error('fixture_not_running');return url;}
  async function call<T>(path:string,method='GET',body?:unknown,key:string=randomUUID()):Promise<T>{const response=await fetch(new URL('/api/v1/'+path,address()),{method,headers:{Authorization:`Bearer ${secret}`,'Content-Type':'application/json','Idempotency-Key':key},...(body===undefined?{}:{body:JSON.stringify(body)})});const value=await response.json() as unknown;if(!response.ok){const code=value&&typeof value==='object'&&'error'in value&&typeof value.error==='string'&&/^[a-z_]{1,80}$/.test(value.error)?value.error:'unknown';throw new Error(`fixture_api_${response.status}_${code}_${path}`);}return value as T;}
  async function waitImport(id:string,states:string[]):Promise<ImportSummary>{for(let index=0;index<1500;index++){const {import:job}=await call<{import:ImportSummary}>('imports/'+id);if(states.includes(job.state)&&!job.cleanupPending)return job;await delay(30);}throw new Error('fixture_import_timeout');}
  async function report(entryId:string,purpose:Purpose):Promise<AvailableEntryAnalysis>{const value=await call<AvailableEntryAnalysis|{status:'denied'}>(`analysis/entries/${entryId}?purpose=${purpose}`);if(value.status!=='available')throw new Error('fixture_report_denied');return value;}
  const inspect=(sql:string,...parameters:SQLInputValue[]):Array<Record<string,SQLOutputValue>>=>{const db=new DatabaseSync(join(data,'db/studio.sqlite'),{readOnly:true});try{return db.prepare(sql).all(...parameters);}finally{db.close();}};
  try { await launch(); } catch(error) { await stop(); throw error; }
  return {
    root,secret,studioId,address,call,report,inspect,
    async importImages(entries,photographerName='Fixture photographer'){
      if(!projectId)projectId=(await call<{project:{id:string}}>('projects','POST',{name:'Authorized browser fixtures'})).project.id;
      const {photographer}=await call<{photographer:{id:string}}>('photographers','POST',{name:photographerName}),bytes=makeZip(entries);
      const {submission}=await call<{submission:{id:string}}>('submissions','POST',{name:'Authorized browser fixture',projectId,photographerId:photographer.id,declaredBytes:bytes.length});
      const {upload}=await call<{upload:{uploadPath:string}}>(`submissions/${submission.id}/upload`,'PUT',{});
      const response=await fetch(new URL(upload.uploadPath,address()),{method:'PATCH',headers:{Authorization:`Bearer ${secret}`,'Tus-Resumable':'1.0.0','Upload-Offset':'0','Content-Type':'application/offset+octet-stream'},body:bytes as unknown as BodyInit});if(response.status!==204)throw new Error('fixture_upload_failed');
      let verified=false;for(let index=0;index<500;index++){if((await call<{upload:{state:string}}>(`submissions/${submission.id}/upload`)).upload.state==='bytes_verified'){verified=true;break;}await delay(20);}if(!verified)throw new Error('fixture_verification_timeout');
      const value=await call<{import:ImportSummary}>(`submissions/${submission.id}/import`,'POST',{settings:{manifestPath:null,defaults:{profileRef:null,permissionRef:null},folders:[]}});await waitImport(value.import.id,['completed','completed_with_issues']);
      const page=await call<EntryReportPage>(`imports/${value.import.id}/entries`),contribution={submissionId:submission.id,importId:value.import.id,photographerId:photographer.id,entries:page.items.filter(entry=>entry.kind==='image'&&entry.published)};contributions.push(contribution);return contribution;
    },
    async analyze(contribution,entryIds,purposes,mode='automatic'){
      const {job}=await call<{job:AnalysisJob}>(`submissions/${contribution.submissionId}/analysis`,'POST',{entryIds,purposes,mode});
      for(let index=0;index<2000;index++){const current=(await call<{job:AnalysisJob}>('analysis/jobs/'+job.id)).job;if(['completed','completed_with_issues'].includes(current.state))return current;if(['interrupted','cancelled'].includes(current.state))throw new Error('fixture_analysis_interrupted');await delay(30);}throw new Error('fixture_analysis_timeout');
    },
    async waitRender(entryId,purpose,revision){for(let index=0;index<1000;index++){const value=await report(entryId,purpose);if(value.render.state==='ready'&&(revision===undefined||value.review?.revision===revision))return value;if(value.render.state==='failed')throw new Error('fixture_render_failed');await delay(30);}throw new Error('fixture_render_timeout');},
    async restart(){await stop();await launch();},
    async dispose(){let clean=false;try{if(!url)await launch();for(const contribution of contributions){await call(`submissions/${contribution.submissionId}/media-withdrawals`,'POST',{});await waitImport(contribution.importId,['withdrawn']);}for(const table of ['derived_artifacts','derived_reservations','source_pins','derived_job_pins','media_blobs'])if(inspect(`SELECT COUNT(*) AS n FROM ${table}`)[0].n!==0)throw new Error('fixture_cleanup_pending');clean=true;}finally{await stop();if(clean)await rm(root,{recursive:true,force:true});}},
  };
}
