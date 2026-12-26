import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { extname } from 'node:path';
import { StudioError } from '../errors';
import { ENTRY_TIMEOUT_MS } from './importTypes';
import type { ImportAttempt,ImportEntry,ImportJournal,TechnicalMetadata } from './importTypes';
import type { Candidate } from '../originals/originalTypes';
import type { WorkerRunner } from '../workers/workerTypes';
import { checkImageBounds,inspectImageEnvelope } from './imageEnvelope';
export type ImageValidation={ok:true;metadata:TechnicalMetadata}|{ok:false;reasonCode:string};
export interface ImageValidator {validate(attempt:ImportAttempt,entry:ImportEntry,candidate:Candidate,signal:AbortSignal):Promise<ImageValidation>}
function result(value:unknown):ImageValidation{
  const invalid=():never=>{throw new StudioError(422,'worker_protocol_error');};
  if(!value||typeof value!=='object'||Array.isArray(value))return invalid();const r=value as Record<string,unknown>;
  if(r.ok===false){if(Object.keys(r).length!==2||typeof r.reasonCode!=='string'||!/^image_[a-z_]{1,50}$/.test(r.reasonCode))return invalid();return{ok:false,reasonCode:r.reasonCode};}
  if(r.ok!==true||Object.keys(r).length!==2||!r.metadata||typeof r.metadata!=='object'||Array.isArray(r.metadata))return invalid();
  const m=r.metadata as Record<string,unknown>;const keys=['format','width','height','orientation','channels','bitsPerSample','colourSpace','hasAlpha','hasIccProfile'];
  if(Object.keys(m).length!==keys.length||Object.keys(m).some(k=>!keys.includes(k))||!['jpeg','png','webp'].includes(String(m.format))||checkImageBounds(1,Number(m.width),Number(m.height))||typeof m.width!=='number'||typeof m.height!=='number'||!Number.isInteger(m.channels)||Number(m.channels)<1||Number(m.channels)>4||!Number.isInteger(m.bitsPerSample)||Number(m.bitsPerSample)<1||Number(m.bitsPerSample)>128||!(m.orientation===null||Number.isInteger(m.orientation)&&Number(m.orientation)>=1&&Number(m.orientation)<=8)||typeof m.colourSpace!=='string'||m.colourSpace.length>32||typeof m.hasAlpha!=='boolean'||typeof m.hasIccProfile!=='boolean')return invalid();
  return{ok:true,metadata:m as unknown as TechnicalMetadata};
}
export function createImageValidator(deps:{runner:WorkerRunner;journal:ImportJournal}):ImageValidator{
  return{async validate(attempt,entry,candidate,signal):Promise<ImageValidation>{
    signal.throwIfAborted();const sizeError=checkImageBounds(candidate.bytes);if(sizeError)return{ok:false,reasonCode:sizeError};
    if(candidate.jobId!==attempt.jobId||entry.jobId!==attempt.jobId||candidate.entryId!==entry.id)throw new StudioError(409,'import_entry_conflict');
    const file=await open(candidate.path,constants.O_RDONLY|constants.O_NOFOLLOW);let prefix:Buffer;
    try{if((await file.stat()).size!==candidate.bytes)throw new StudioError(507,'media_storage_corrupt');prefix=Buffer.alloc(Math.min(512,candidate.bytes));await file.read(prefix,0,prefix.length,0);}finally{await file.close();}
    const envelope=inspectImageEnvelope(prefix,extname(entry.displayPath??entry.header?.name??''));if(!envelope.ok)return envelope;
    const run=deps.journal.prepareWorker(attempt.id,'decode',entry.id);const timeout=AbortSignal.timeout(ENTRY_TIMEOUT_MS);const combined=AbortSignal.any([signal,timeout]);
    const session=await deps.runner.start(run,{kind:'decode',inputPath:candidate.path,importerId:attempt.importerId,remainingMs:ENTRY_TIMEOUT_MS});
    const abort=():void=>{void session.stop().catch(()=>undefined);};combined.addEventListener('abort',abort,{once:true});
    let decoded:ImageValidation|undefined;let failure:unknown;let stopped=false;
    try{
      if(combined.aborted)abort();
      for await(const message of session.messages){
        if(message.type==='hello')continue;
        if(message.type==='failure')throw new StudioError(507,'image_storage_unavailable');
        if(message.type!=='decode_result'||decoded)throw new StudioError(422,'worker_protocol_error');decoded=result(message.payload);
      }
    }catch(error){failure=error;}
    finally{combined.removeEventListener('abort',abort);stopped=(await session.stop()).confirmedStopped;}
    if(!stopped)throw new StudioError(503,'worker_stop_unconfirmed');
    signal.throwIfAborted();if(timeout.aborted)return{ok:false,reasonCode:'image_time_limit'};
    if(failure)throw failure instanceof Error?failure:new Error('image_validation_failed');
    const current=deps.journal.get(attempt.jobId);if(current?.activeAttemptId!==attempt.id||['cancel_requested','cancelled','withdrawn'].includes(current.state))throw new StudioError(409,'import_attempt_conflict');
    if(decoded?.ok&&decoded.metadata.format!==envelope.format)throw new StudioError(422,'worker_protocol_error');
    return decoded??{ok:false,reasonCode:'image_worker_failed'};
  }};
}
