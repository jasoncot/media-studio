import type { Matrix3, Point, Rect } from './geometryTypes';

export type Purpose = 'crop_review' | 'exclusion_review';
export interface ImageWorkerCapacity {concurrency:number;activeImages:number}
export interface PilotGrantInput {
  submissionId: string; entryIds: string[] | null; purposes: Purpose[];
  evidenceRef: string; materialKind: 'synthetic' | 'authorized_pilot'; expiresAt: number | null;
}
export interface RevocationInput { expectedRevision: number; purposes: Purpose[]; entryIds: string[] | null }
export interface GrantReceipt { grantId: string; revision: number; replayed: boolean }
export interface GrantSummary {
  grantId:string; seq:number; submissionId:string; revision:number; evidenceRef:string;
  materialKind:PilotGrantInput['materialKind']; expiresAt:number|null; createdAt:number;
  status:'active'|'expired'|'ended'; totalEntryCount:number;
  scope:Array<{purpose:Purpose;entryCount:number}>;
}
export interface GrantPage { items:GrantSummary[]; nextAfter:number|null }
export interface InvalidationReceipt { id: string; grantId: string | null; cleanupPending: boolean; replayed: boolean }
export interface ReviewReceipt { revision: number; reviewId: string; renderState: 'pending'; replayed: boolean }
export interface RenderReceipt { jobId: string; revision: number; replayed: boolean }
export interface AnalysisRequest { submissionId: string; entryIds: string[] | null; purposes: Purpose[]; mode: 'automatic' | 'manual' }
export type AnalysisState = 'queued' | 'processing' | 'publishing' | 'waiting_capacity' | 'interrupted' | 'cancel_requested' | 'cancelled' | 'completed' | 'completed_with_issues' | 'withdrawn';
export interface AnalysisCounts { entries: number; prepared: number; proposed: number; incomplete: number; failed: number; pendingReviews: number }
export interface AnalysisJob {
  reasonCode?:string|null; outcomes?:AnalysisEntryOutcome[]; nextOutcomeAfter?:number|null;
  id: string; kind: 'analysis' | 'render' | 'evaluation'; request: AnalysisRequest; fingerprint: string;
  parentContinuationId: string | null; state: AnalysisState; activeAttemptId: string | null;
  elapsedMs: number; counts: AnalysisCounts; cleanupPending: boolean; createdAt: number; updatedAt: number;
}
export interface PreparedImage {
  id: string; entryId: string; sourceSha256: string; encodedWidth: number; encodedHeight: number;
  uprightWidth: number; uprightHeight: number; orientation: number; sourceToUpright: Matrix3;
  analysisWidth: number; analysisHeight: number; uprightToAnalysis: Matrix3;
  preprocessingId: string; previewId: string; thumbnailId: string;
}
export interface RegionProposal { id: string; runId: string; ordinal: number; box: Rect; score: number }
export interface MachineRun {
  id: string; entryId: string; preparedId: string; fingerprint: string;
  completeness: 'proposed' | 'incomplete'; reasonCodes: string[];
  faceRegions: RegionProposal[]; personRegions: RegionProposal[]; maskArtifactId: string | null;
}
export interface CropChange {
  regionId: string | null; proposalId: string | null; box: Rect | null;
  disposition: 'accepted' | 'excluded'; profileRef: string | null;
}
export interface CropReviewInput { expectedRevision: number; preparedId: string; basisRunId: string | null; changes: CropChange[] }
export type MaskOperation =
  | { kind: 'rectangle'; mode: 'exclude' | 'restore'; box: Rect }
  | { kind: 'polygon'; mode: 'exclude' | 'restore'; points: Point[] }
  | { kind: 'brush'; mode: 'exclude' | 'restore'; points: Point[]; radius: number };
export interface ExclusionReviewInput {
  expectedRevision: number; preparedId: string; basisRunId: string | null; draftId: string;
  decision: 'draft' | 'needs_review' | 'reviewed'; acknowledgeFullImage: boolean;
}
export interface MaskDraftInput { preparedId: string; basisRunId: string | null; baseReviewRevision: number }
export interface MaskDraftDTO extends MaskDraftInput { id: string; entryId: string; expiresAt: number; replayed: boolean }
export interface MaskChunkReceipt { draftId: string; index: number; digest: string; replayed: boolean }
export type ArtifactKind = 'rgb' | 'mask_work' | 'preview' | 'thumbnail' | 'auto_mask' | 'effective_mask' | 'crop_preview';
export interface DerivedReferenceDTO {
  id: string; entryId: string; purpose: Purpose; generation: number;
  kind: Exclude<ArtifactKind, 'rgb' | 'mask_work'>; bytes: number; mime: 'image/webp' | 'image/png';
  width: number; height: number; reviewRevision: number | null;
}
export interface EntryFilter { queue?: 'ready' | 'all' | 'awaiting' | 'reviewed' | 'attention' | 'confirmed' | 'unassigned'; search?: string; submissionId?: string; projectId?: string; photographerId?: string; profileRef?: string; reviewState?: 'pending' | 'reviewed'; purpose?: Purpose }
export interface Capability { available: boolean; reasonCode: string | null }
export interface AnalysisCapabilities { fingerprint: string; stages: Record<'prepare' | 'face' | 'person' | 'segment' | 'render', Capability>;recognition?:Capability }
export interface AnalysisAvailability { ready: boolean; reasonCode: string | null }
export interface DerivedCapacity { limitBytes: number; reservedBytes: number; committedBytes: number; chargedBytes: number; freeBudgetBytes: number }
export type PreparedGeometry = Omit<PreparedImage, 'sourceSha256' | 'previewId' | 'thumbnailId'>;
export interface CropProposal extends RegionProposal { cropBox: Rect; profileRef: null }
export interface CropReviewDTO { id: string; revision: number; preparedId: string; basisRunId: string | null; createdAt: number; crops: Array<Omit<CropChange, 'regionId'> & { id: string }> }
export interface ExclusionReviewDTO { id: string; revision: number; preparedId: string; basisRunId: string | null; createdAt: number; operations: MaskOperation[]; decision: 'draft' | 'needs_review' | 'reviewed'; acknowledgeFullImage: boolean; digest: string }
export interface CropMachineDTO { id: string; preparedId: string; fingerprint: string; completeness: 'proposed' | 'incomplete'; reasonCodes: string[]; faceRegions: CropProposal[] }
export interface ExclusionMachineDTO { id: string; preparedId: string; fingerprint: string; completeness: 'proposed' | 'incomplete'; reasonCodes: string[]; faceRegions: RegionProposal[]; personRegions: RegionProposal[]; automaticMask: DerivedReferenceDTO | null }
export interface RenderStatusDTO { state: 'none' | 'pending' | 'queued' | 'ready' | 'failed'; reviewId: string | null; revision: number | null; outputs: Array<{ cropId: string | null; media: DerivedReferenceDTO }> }
export interface AnalysisWorkspaceDTO { prepared: PreparedGeometry | null; media: DerivedReferenceDTO[]; machine: CropMachineDTO | ExclusionMachineDTO | null }
export interface AvailableEntryAnalysis extends AnalysisWorkspaceDTO {
  groupIdentities?:GroupedFaceIdentity[];
  entryId: string; status: 'available'; purpose: Purpose; review: CropReviewDTO | ExclusionReviewDTO | null;
  newest: AnalysisWorkspaceDTO | null; render: RenderStatusDTO; reviewedMaskReady: boolean; autoConfirmed: boolean;
  /** Latest 100 purpose-scoped summaries; the complete immutable history remains stored. */
  history: Array<{ id: string; revision: number; preparedId: string; basisRunId: string | null; createdAt: number }>;
}
export interface GroupedFaceIdentity {
  regionId:string;runId:string;preparedId:string;groupId:string;profileRef:string|null;source:'reviewed'|'automatic';
}
export interface DeniedEntryAnalysis { entryId: string; status: 'denied'; reasonCode: string }
export type EntryAnalysisReport = AvailableEntryAnalysis | DeniedEntryAnalysis;
export interface EntryListItem { attention?: boolean; hasPreview?: boolean; autoConfirmed?: boolean; entryId: string; status: 'available'; purpose: Purpose; seq: number; submissionId: string; projectId: string; photographerId: string; displayName: string; thumbnail: DerivedReferenceDTO | null; reviewState: 'pending' | 'reviewed'; renderState: RenderStatusDTO['state']; hasNewProposals: boolean }
export interface EntryPage { matching?: number; progress?: {prepared:number;total:number}; items: Array<EntryListItem | DeniedEntryAnalysis>; nextAfter: number | null }

export interface GroupingPairFace { entryId: string; regionId: string; reviewId: string; cropId: string; grantId: string; preview: DerivedReferenceDTO }
export interface GroupingPairCandidate { first: GroupingPairFace; second: GroupingPairFace }
export type GroupingPairDecision = 'same' | 'different' | 'unsure';

export interface GroupingFacePreview {box:Rect;uprightWidth:number;uprightHeight:number;preview:DerivedReferenceDTO|null}
export interface GroupingFaceDTO {
  canLabel?:boolean;
  embeddingId:string;entryId:string;groupId:string;profileRef:string|null;reviewed:boolean;
  automatic?:boolean;
  membershipRevision:number;groupRevision:number;box:Rect;uprightWidth:number;uprightHeight:number;preview:DerivedReferenceDTO|null;
  suggestion:{id:string;groupId:string;profileRef:string|null;score:number;reference:GroupingFacePreview}|null;
}
export interface GroupingFacePage {items:GroupingFaceDTO[];nextAfter:number|null;automationEnabled:boolean}
export interface GroupingPolicyDTO {
  id:string;modelDigest:string;revision:number;active:boolean;current:boolean;
  report:{passed:boolean;counts:{samples:number;matched:number;falseAssociations:number};
    bounds:{falseAssociation:number;missedMatch:number;manualReview:number}};
}
export interface FaceGroupSummary {id:string;profileRef:string|null;revision:number;faces:number;seq:number}
export interface FaceGroupPage {items:FaceGroupSummary[];nextAfter:number|null}
export interface GroupingMatchJobDTO {
  id:string;modelDigest:string;state:'queued'|'running'|'complete'|'failed'|'cancelled';pass:number;
  counts:{matched:number;review:number;newGroups:number;unchanged:number};reasonCode:string|null;
}
export interface RecognitionBackfillDTO {
  enabled:boolean;state:'stopped'|'idle'|'queued'|'running'|'paused';
  checked:number;pass:number;embedded:number;needsReview:number;reasonCode:string|null;
  runtime:{available:boolean;reasonCode:string|null};jobId:string|null;
}

export interface AnalysisEntryOutcome { entryId:string; ordinal:number; state:string; prepared:boolean; completeness:'proposed'|'incomplete'|null; reasonCodes:string[] }
