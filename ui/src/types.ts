import type { AnalysisJob, AnalysisRequest, CropReviewInput, DerivedReferenceDTO, EntryAnalysisReport, EntryFilter, EntryPage, ExclusionReviewInput, MaskDraftInput, MaskOperation, Purpose, ReviewReceipt } from '../../shared/analysisDtos';
import type { GrantPage, GrantReceipt, PilotGrantInput } from '../../shared/analysisDtos';
import type { RevocationInput, InvalidationReceipt } from '../../shared/analysisDtos';
import type { Rect } from '../../shared/geometryTypes';

export type CropReviewMode = 'confirm' | 'assign';

export interface CropWorkspaceSelection { box: Rect; updateBox: (box: Rect) => void }

export interface ReviewApi {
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
