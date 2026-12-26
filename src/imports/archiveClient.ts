import { StudioError } from '../errors';
import { ARCHIVE_WORKER_MS, ENTRY_TIMEOUT_MS } from './importTypes';
import type { EntryHeader, ImportAttempt, ImportEntry, ImportJournal } from './importTypes';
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
    const session=await runner.start(run,{kind,inputPath:path,importerId:attempt.importerId,remainingMs:ARCHIVE_WORKER_MS});
    const iterator=session.messages[Symbol.asyncIterator]();
    let stopping: Promise<void> | undefined;
    function close(): Promise<void> {
      stopping ??= session.stop().then(result => {
        if (!result.confirmedStopped) {
          const error = new StudioError(503,'worker_stop_unconfirmed');
          error.cause = result.diagnostic;
          throw error;
        }
      });
      return stopping;
    }
    async function interruptible<T>(abortSignal: AbortSignal, work: () => Promise<T>): Promise<T> {
      abortSignal.throwIfAborted();
      return new Promise<T>((resolve, reject) => {
        const abort = (): void => reject(abortSignal.reason instanceof Error ? abortSignal.reason : new Error('import_aborted'));
        abortSignal.addEventListener('abort', abort, { once:true });
        void work().then(value => {
          abortSignal.removeEventListener('abort', abort);
          resolve(value);
        }, error => {
          abortSignal.removeEventListener('abort', abort);
          reject(error instanceof Error ? error : new Error('worker_protocol_error'));
        });
      });
    }
    async function next(abortSignal = signal): Promise<WorkerMessage> {
      const result = await interruptible(abortSignal, () => iterator.next());
      if (result.done) throw new StudioError(422,'worker_interrupted');
      return result.value;
    }
    function send(type: WorkerControl['type'], body?: unknown, abortSignal = signal): Promise<void> {
      return interruptible(abortSignal, () => session.send({
        protocol:1, jobId:attempt.jobId, attemptId:attempt.id, runId:run.id, type,
        ...(body === undefined ? {} : { payload:body }),
      }));
    }
    return {next,send,close};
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
      // Replace the sandbox between entries before systemd's process lifetime expires.
      // Verify the inventory on every replacement before reading more payloads.
      let renewAt = 0;
      async function verifiedReader(): Promise<Connection> {
        renewAt = performance.now() + ARCHIVE_WORKER_MS - 5 * 60_000;
        const reader = await launch(attempt, path, signal, 'archive');
        try {
          const verified = await inventory(reader, attempt, false);
          const expected = journal.entries(attempt.jobId).filter(e => e.header).map(e => e.header);
          if (!verified.inventoryComplete || JSON.stringify(expected) !== JSON.stringify(verified.headers))
            throw new StudioError(422,'archive_inventory_changed');
          return reader;
        } catch (error) { await reader.close(); throw error; }
      }
      let connection = await verifiedReader();
      let busy = false;
      async function beginEntry() {
        if (busy) throw new StudioError(409, 'archive_reader_busy');
        busy = true;
        try {
          if (performance.now() >= renewAt) {
            await connection.close();
            connection = await verifiedReader();
          }
          const timeout = new AbortController();
          const timer = setTimeout(() => timeout.abort(new StudioError(422, 'entry_time_limit')), ENTRY_TIMEOUT_MS);
          const entrySignal = AbortSignal.any([signal, timeout.signal]);
          return {
            send: (type: 'peek' | 'read', body: unknown) => connection.send(type, body, entrySignal),
            next: () => connection.next(entrySignal),
            async finish(): Promise<void> {
              clearTimeout(timer);
              try {
                // A partially consumed frame stream must never be used for the next entry.
                if (timeout.signal.aborted) {
                  renewAt = 0;
                  await connection.close();
                  signal.throwIfAborted();
                  timeout.signal.throwIfAborted();
                }
              } finally { busy = false; }
            },
          };
        } catch (error) { busy = false; throw error; }
      }
      const requireEntry = (ordinal: number): ImportEntry => {
        const entry = Number.isInteger(ordinal) ? journal.entry(attempt.jobId, ordinal) : null;
        if (!entry?.header) throw new StudioError(404, 'import_entry_not_found');
        return entry;
      };
      return {
        close:() => connection.close(),
        async peek(ordinal):Promise<Uint8Array> {
          requireEntry(ordinal);const operation = await beginEntry();
          try {
            await operation.send('peek',{ordinal});const message=await operation.next();
            if(message.type==='entry_error') throw new StudioError(422,reason(payload(message).reasonCode));
            if(message.type!=='prefix' || payload(message).ordinal!==ordinal) throw new StudioError(422,'worker_protocol_error');
            return Buffer.from(String(payload(message).base64),'base64');
          } finally { await operation.finish(); }
        },
        async *read(ordinal):AsyncIterable<Uint8Array> {
          const entry = requireEntry(ordinal);
          const operation = await beginEntry();
          try {
            await operation.send('read',{ordinal,maxBytes:entry.kind==='manifest'?1_048_576:67_108_864});
            let begun=false;
            for(;;) {
              const message=await operation.next();
              if(message.type==='entry_error') throw new StudioError(422,reason(payload(message).reasonCode));
              if(message.type==='entry_begin' && !begun && payload(message).ordinal===ordinal) begun=true;
              else if(message.type==='data' && begun) yield message.data;
              else if(message.type==='entry_end' && begun && payload(message).ordinal===ordinal) return;
              else throw new StudioError(422,'worker_protocol_error');
            }
          } finally { await operation.finish(); }
        },
      };
    },
  };
}
