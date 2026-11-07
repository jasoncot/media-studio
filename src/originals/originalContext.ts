import type { StudioDatabase } from '../storage/storageTypes';
import type { ImportSummary } from '../imports/importTypes';
import type { OriginalFiles } from './originalTypes';
import type { createOriginalJournal } from './originalJournal';
export interface OriginalContext {
  activeSourcePins:Set<string>;
  db:StudioDatabase;files:OriginalFiles;journal:ReturnType<typeof createOriginalJournal>;now:()=>number;
  withBlob<T>(hash:string,work:()=>T|Promise<T>):Promise<T>;
  requireJob(id:string):ImportSummary;
  requireAttempt(jobId:string,attemptId:string):void;
  assertWorkersStopped(jobId:string):void;
}
