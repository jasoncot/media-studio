import { StudioError } from '../errors';
import type { EntryHeader, ImportAttempt, ImportJournal } from './importTypes';
import { validateEntryHeader } from './archivePolicy';
import type { WorkerControl, WorkerMessage, WorkerRunner } from '../workers/workerTypes';

export interface InventoryResult { headers:EntryHeader[]; inventoryComplete:boolean; fatalReason:string|null }
export interface ArchiveSession { peek(ordinal:number):Promise<Uint8Array>; read(ordinal:number):AsyncIterable<Uint8Array>; close():Promise<void> }
export interface ArchiveClient { inventory(attempt:ImportAttempt,inputPath:string,signal:AbortSignal):Promise<InventoryResult>; open(attempt:ImportAttempt,inputPath:string,signal:AbortSignal):Promise<ArchiveSession> }
function payload(message:WorkerControl):Record<string,unknown> {
  if (!message.payload || typeof message.payload!=='object' || Array.isArray(message.payload)) throw new StudioError(422,'worker_protocol_error');return message.payload as Record<string,unknown>;
}
const reason=(value:unknown):string => typeof value==='string' && /^[a-z_]{1,64}$/.test(value) ? value : 'worker_protocol_error';
export function createArchiveClient(deps:{runner:WorkerRunner;journal:ImportJournal}):ArchiveClient {
  const {runner,journal}=deps;
  async function launch(attempt:ImportAttempt,path:string,signal:AbortSignal,kind:'inventory'|'archive') {
    signal.throwIfAborted();const run=journal.prepareWorker(attempt.id,kind,null);
    const session=await runner.start(run,{kind,inputPath:path,importerId:attempt.importerId,remainingMs:attempt.remainingMs});
    const iterator=session.messages[Symbol.asyncIterator]();
    const close=async ():Promise<void> => { const result=await session.stop();if(!result.confirmedStopped) { const error=new StudioError(503,'worker_stop_unconfirmed');error.cause=result.diagnostic;throw error; } };
    async function next():Promise<WorkerMessage> {
      if (signal.aborted) {await close();signal.throwIfAborted();}
      const result=await new Promise<IteratorResult<WorkerMessage>>((resolve,reject)=>{
        const abort=():void => {void close().then(()=>reject(signal.reason instanceof Error ? signal.reason : new Error('import_aborted')),reject);};
        signal.addEventListener('abort',abort,{once:true});
        void iterator.next().then(value=>{signal.removeEventListener('abort',abort);resolve(value);},error=>{signal.removeEventListener('abort',abort);reject(error instanceof Error ? error : new Error('worker_protocol_error'));});
      });
      if (result.done) throw new StudioError(422,'worker_interrupted');return result.value;
    }
    const send=(type:WorkerControl['type'],body?:unknown):Promise<void> => session.send({protocol:1,jobId:attempt.jobId,attemptId:attempt.id,runId:run.id,type,...(body===undefined?{}:{payload:body})});
    return {session,next,send,close};
  }
  type Connection=Awaited<ReturnType<typeof launch>>;
  async function inventory(connection:Connection,attempt:ImportAttempt,persist:boolean):Promise<InventoryResult> {
    const headers:EntryHeader[]=[];
    try {
      await connection.send('inventory');
      for (;;) {
        const message=await connection.next();
        if(message.type==='hello') continue;
        if(message.type==='entry') {
          const header=validateEntryHeader(message.payload);
          if(header.ordinal!==headers.length+1) throw new StudioError(422,'worker_protocol_error');
          headers.push(header);
          if(persist) journal.checkpointEntry(attempt.jobId,attempt.id,header.ordinal,{header,rawNameSha256:null});
        } else if(message.type==='entry_error') {
          const p=payload(message);
          if(persist && typeof p.ordinal==='number') journal.checkpointEntry(attempt.jobId,attempt.id,p.ordinal,{outcome:'rejected',reasonCode:reason(p.reasonCode),rawNameSha256:typeof p.rawNameSha256==='string'&&/^[a-f0-9]{64}$/.test(p.rawNameSha256)?p.rawNameSha256:null});
        } else if(message.type==='inventory_end') {
          if(payload(message).count!==headers.length) throw new StudioError(422,'worker_protocol_error');return {headers,inventoryComplete:true,fatalReason:null};
        } else if(message.type==='failure') return {headers,inventoryComplete:false,fatalReason:reason(payload(message).reasonCode)};
        else throw new StudioError(422,'worker_protocol_error');
      }
    } catch(error) {return {headers,inventoryComplete:false,fatalReason:error instanceof StudioError ? error.code : 'worker_interrupted'};}
  }
  return {
    async inventory(attempt,path,signal):Promise<InventoryResult> {
      const connection=await launch(attempt,path,signal,'inventory');
      try {return await inventory(connection,attempt,true);} finally {await connection.close();}
    },
    async open(attempt,path,signal):Promise<ArchiveSession> {
      const connection=await launch(attempt,path,signal,'archive');let busy=false;
      try {
        const verified=await inventory(connection,attempt,false);
        const expected=journal.entries(attempt.jobId).filter(e=>e.header).map(e=>e.header);
        if(!verified.inventoryComplete || JSON.stringify(expected)!==JSON.stringify(verified.headers)) throw new StudioError(422,'archive_inventory_changed');
      } catch(error) {await connection.close();throw error;}
      const requireEntry=(ordinal:number):void => {if(!Number.isInteger(ordinal)||!journal.entries(attempt.jobId).some(e=>e.ordinal===ordinal&&e.header)) throw new StudioError(404,'import_entry_not_found');if(busy) throw new StudioError(409,'archive_reader_busy');};
      return {
        close:connection.close,
        async peek(ordinal):Promise<Uint8Array> {
          requireEntry(ordinal);busy=true;
          try {
            await connection.send('peek',{ordinal});const message=await connection.next();
            if(message.type==='entry_error') throw new StudioError(422,reason(payload(message).reasonCode));
            if(message.type!=='prefix' || payload(message).ordinal!==ordinal) throw new StudioError(422,'worker_protocol_error');
            return Buffer.from(String(payload(message).base64),'base64');
          } finally {busy=false;}
        },
        async *read(ordinal):AsyncIterable<Uint8Array> {
          requireEntry(ordinal);busy=true;
          try {
            const entry=journal.entries(attempt.jobId).find(e=>e.ordinal===ordinal)!;
            await connection.send('read',{ordinal,maxBytes:entry.kind==='manifest'?1_048_576:67_108_864});
            let begun=false;
            for(;;) {
              const message=await connection.next();
              if(message.type==='entry_error') throw new StudioError(422,reason(payload(message).reasonCode));
              if(message.type==='entry_begin' && !begun && payload(message).ordinal===ordinal) begun=true;
              else if(message.type==='data' && begun) yield message.data;
              else if(message.type==='entry_end' && begun && payload(message).ordinal===ordinal) return;
              else throw new StudioError(422,'worker_protocol_error');
            }
          } finally {busy=false;}
        },
      };
    },
  };
}
