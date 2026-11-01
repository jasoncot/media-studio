import type { EntryClaims,ManifestResult } from '../declarations/declarationTypes';
import type { ImportEntry,ImportSummary,TechnicalMetadata } from '../imports/importTypes';
export interface ReviewInput{expectedRevision:number;disposition:'accepted'|'excluded';profileRefs:string[];permissionRef:string|null;assetRole:'source'|'scene_baseline';sceneRef:string|null}
export interface ReviewRecord{entryId:string;revision:number;status:'accepted'|'excluded';profileRefs:string[];permissionRef:string|null;assetRole:'source'|'scene_baseline';sceneRef:string|null;createdAt:number}
export interface ReviewResult{review:ReviewRecord;reportRevision:number;replayed:boolean}
export interface AcknowledgementResult{importId:string;acknowledgedAt:number;retireAt:number;reportRevision:number;replayed:boolean}
export interface EntryReport{id:string;jobId:string;ordinal:number;displayPath:string|null;kind:ImportEntry['kind'];outcome:string;reasonCode:string|null;published:boolean;bytes:number;sha256:string|null;metadata:TechnicalMetadata|null;claims:EntryClaims|null;review:ReviewRecord|{entryId:string;revision:0;status:'pending'|'conflict'};document:Pick<ManifestResult,'documentErrors'|'rowErrors'>|null;rawNameSha256:string|null}
export interface EntryReportPage{items:EntryReport[];nextAfter:number|null}
export interface ImportReports{summary(jobId:string):ImportSummary|null;entries(jobId:string,after:number,limit:number):EntryReportPage}
export interface ReviewService{review(entryId:string,input:ReviewInput,key:string):ReviewResult;acknowledge(jobId:string,expectedReportRevision:number,key:string):AcknowledgementResult}
