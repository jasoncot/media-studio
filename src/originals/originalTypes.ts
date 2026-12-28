import type { ImportCounts, ImportEntry, TechnicalMetadata, DeclarationResolution } from '../imports/importTypes';
import type { RetainedInput, SourceOwner } from './retainedInputs';
export interface Candidate {
  id:string;entryId:string;jobId:string;attemptId:string;path:string;kind:'image'|'manifest';expectedBytes:number;bytes:number;crc32:number;sha256:string;
  metadata:TechnicalMetadata|null;state:'writing'|'staged'|'validated'|'promoting'|'object'|'deleting';
}
export interface PublicationResult { state:'completed'|'completed_with_issues';counts:ImportCounts;declarations:DeclarationResolution;completedAt:number }
export interface OriginalCapacity {limitBytes:number;reservedBytes:number;blobBytes:number;chargedBytes:number;freeBudgetBytes:number}
export interface OriginalStore {
  reconcileAnalysisPins(jobId:string,attemptId?:string):Promise<void>;
  withRetainedInput<T>(entryId:string,owner:SourceOwner,work:(source:RetainedInput)=>Promise<T>):Promise<T>;
  reserve(jobId:string,bytes:number):Promise<void>;
  stage(jobId:string,attemptId:string,entry:ImportEntry,source:AsyncIterable<Uint8Array>,signal:AbortSignal):Promise<Candidate>;
  validateCandidate(id:string,metadata:TechnicalMetadata|null,kind:'image'|'manifest'):Promise<void>;
  getCandidate(entryId:string):Promise<Candidate|null>;
  readCandidate(id:string,signal:AbortSignal):AsyncIterable<Uint8Array>;
  discardCandidate(id:string):Promise<void>;
  publish(jobId:string,attemptId:string,result:PublicationResult):Promise<void>;
  withdraw(jobId:string):Promise<void>;
  cleanup(jobId:string):Promise<void>;
  recover():Promise<void>;
  capacity():OriginalCapacity;
  close():Promise<void>;
}
export interface OriginalFiles {
  candidatePath(jobId:string,entryId:string):string;objectPath(hash:string):string;
  write(jobId:string,entryId:string,source:AsyncIterable<Uint8Array>,maxBytes:number,signal:AbortSignal):Promise<{bytes:number;crc32:number;sha256:string}>;
  hash(path:string):Promise<{bytes:number;sha256:string}>;
  read(path:string,signal:AbortSignal):AsyncIterable<Uint8Array>;
  promote(jobId:string,entryId:string,hash:string):Promise<void>;
  removeCandidate(jobId:string,entryId:string):Promise<void>;
  removeObject(hash:string):Promise<void>;
  removeJob(jobId:string):Promise<void>;
  exists(path:string):Promise<boolean>;
  freeBytes():Promise<bigint>;
  scan():Promise<{candidates:Array<{jobId:string;entryId:string}>;objects:string[]}>;
}
