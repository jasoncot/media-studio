import type { AnalysisJob, AnalysisRequest, CropReviewInput, DerivedReferenceDTO, EntryAnalysisReport, EntryFilter, EntryPage, ExclusionReviewInput, MaskDraftInput, MaskOperation, Purpose, ReviewReceipt } from '../../shared/analysisDtos';
import type { GrantPage, GrantReceipt, PilotGrantInput } from '../../shared/analysisDtos';
import type { RevocationInput, InvalidationReceipt } from '../../shared/analysisDtos';
import type { Rect } from '../../shared/geometryTypes';
import type { GroupingPairCandidate, GroupingPairDecision } from '../../shared/analysisDtos';
import type { BatchPage } from '../../shared/batchDtos';
import type { NamedRecordPage } from '../../shared/batchDtos';

export type CropReviewMode = 'confirm' | 'assign';

export interface CropWorkspaceSelection { box: Rect; updateBox: (box: Rect) => void }

export interface ReviewApi {
  batches(signal?: AbortSignal, after?: number): Promise<BatchPage>;
  projects(signal?: AbortSignal, after?: number): Promise<NamedRecordPage>;
  photographers(signal?: AbortSignal, after?: number): Promise<NamedRecordPage>;
  nextGroupingPair(signal?: AbortSignal): Promise<{ pair: GroupingPairCandidate | null }>;
  recordGroupingPair(first: Pick<GroupingPairCandidate['first'],'entryId'|'regionId'|'reviewId'|'cropId'|'grantId'>, second: Pick<GroupingPairCandidate['second'],'entryId'|'regionId'|'reviewId'|'cropId'|'grantId'>, decision: GroupingPairDecision, key: string): Promise<{id:string;replayed:boolean}>;
  grantGroupingSubmission(submissionId: string, evidenceRef: string, key: string): Promise<{granted:number;replayed:boolean}>;
  models(signal?: AbortSignal, after?: number): Promise<{items: Array<{ref: string; name: string | null}>; nextAfter: number | null}>;
  grants(submissionId:string,signal?:AbortSignal,after?:number):Promise<GrantPage>;
  grant(input: PilotGrantInput, signal?: AbortSignal): Promise<GrantReceipt>;
  revoke(grantId: string, input: RevocationInput, signal?: AbortSignal): Promise<InvalidationReceipt>;
  entries(filter: EntryFilter, signal?: AbortSignal, after?: number): Promise<EntryPage>;
  entry(entryId: string, purpose: Purpose, signal?: AbortSignal): Promise<EntryAnalysisReport>;
  start(request: AnalysisRequest, signal?: AbortSignal): Promise<AnalysisJob>;
  job(jobId: string, signal?: AbortSignal, after?:number): Promise<AnalysisJob>;
  saveCrops(entryId: string, input: CropReviewInput, signal?: AbortSignal, key?: string): Promise<ReviewReceipt>;
  createDraft(entryId: string, input: MaskDraftInput, signal?: AbortSignal): Promise<{ id: string }>;
  appendDraft(draftId: string, index: number, operations: MaskOperation[], key: string, signal?: AbortSignal): Promise<unknown>;
  saveExclusions(entryId: string, input: ExclusionReviewInput, signal?: AbortSignal): Promise<ReviewReceipt>;
  retryRender(entryId: string, purpose: Purpose, expectedRevision: number, signal?: AbortSignal): Promise<unknown>;
  reference(kind: 'profile' | 'permission', ref: string, evidenceRef: string, signal?: AbortSignal): Promise<unknown>;
}

// refuse() is logout because the studio rejected the credential (401/403); the login screen then says so.
export interface Session { credential: string | null; refused: boolean; login(credential: string): void; logout(): void; refuse(): void }
export interface PrivateMediaState { url: string | null; state: 'idle' | 'loading' | 'ready' | 'denied' | 'error'; error: string | null }
export type MediaRef = DerivedReferenceDTO;
