import type { ArtifactKind, GrantReceipt, InvalidationReceipt, MachineRun, MaskChunkReceipt, MaskDraftDTO, MaskDraftInput, MaskOperation, PilotGrantInput, PreparedImage, Purpose, RevocationInput } from '../../shared/analysisDtos';

export interface Permit { entryId: string; purpose: Purpose; generation: number; grantId: string }
export interface PilotAuthorizations {
  grant(input: PilotGrantInput, key: string): GrantReceipt;
  requirePermit(entryId: string, purpose: Purpose): Permit;
  assertCurrent(permit: Permit): void;
  revoke(grantId: string, input: RevocationInput, key: string): InvalidationReceipt;
  expire(): InvalidationReceipt[];
}
export interface AnalysisAttempt {
  id: string; jobId: string; workItemId: string; entryId: string; number: number; fingerprint: string;
  permits: Permit[]; remainingImageMs: number; remainingJobMs: number;
}
export interface AnalysisWorkerRun {
  id: string; jobId: string | null; attemptId: string | null; entryId: string | null; studioId: string;
  kind: 'prepare' | 'vision' | 'render' | 'raster' | 'probe'; unitName: string; cgroupPath: string | null;
  state: 'prepared' | 'running' | 'stopped';
}
export interface ArtifactOwner { jobId: string; attemptId: string; entryId: string }
export interface ArtifactSpec { bytes: number; sha256: string; encoding: 'rgb8' | 'mask8' | 'webp' | 'png'; width: number; height: number; pixelsSha256: string | null }
export interface Artifact extends ArtifactSpec { id: string; owner: ArtifactOwner; kind: ArtifactKind; path: string }
export interface ArtifactUse { artifactId: string; permit: Permit; preparedId: string | null; reviewId: string | null; reviewRevision: number | null }
export interface StagedGeneration { artifacts: Artifact[]; uses: ArtifactUse[] }
export interface StagedPreparation { prepared: PreparedImage; generation: StagedGeneration; rgbArtifactId: string }
export interface VisionResult { faceRegions: MachineRun['faceRegions']; personRegions: MachineRun['personRegions']; maskWorkArtifactId: string | null; completeness: 'proposed' | 'incomplete'; reasonCodes: string[] }
export interface MaskEditSnapshot { draftId: string; entryId: string; preparedId: string; basisRunId: string | null; baseReviewRevision: number; operations: MaskOperation[]; digest: string }
export interface MaskDrafts {
  create(entryId: string, input: MaskDraftInput, key: string): MaskDraftDTO;
  append(draftId: string, index: number, operations: unknown, key: string): MaskChunkReceipt;
  readForSave(draftId: string, entryId: string, expectedBaseRevision: number): MaskEditSnapshot;
  expire(): void;
}
