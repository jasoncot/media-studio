import type { AnalysisAvailability, AnalysisCapabilities, AnalysisCounts, AnalysisJob, AnalysisRequest, AnalysisState, ArtifactKind, CropReviewInput, DerivedCapacity, EntryAnalysisReport, EntryFilter, EntryPage, ExclusionReviewInput, GrantPage, GrantReceipt, ImageWorkerCapacity, InvalidationReceipt, MachineRun, MaskChunkReceipt, MaskDraftDTO, MaskDraftInput, MaskOperation, PilotGrantInput, PreparedImage, Purpose, RenderReceipt, ReviewReceipt, RevocationInput } from '../../shared/analysisDtos';
import type { Rect } from '../../shared/geometryTypes';
import type { RetainedInput } from '../originals/retainedInputs';

export interface Permit { entryId: string; purpose: Purpose; generation: number; grantId: string }
export interface PilotAuthorizations {
  list(submissionId:string,after?:number,limit?:number):GrantPage;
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
  budgetMs: number;
}
export interface ArtifactOwner { jobId: string; attemptId: string; entryId: string }
export interface ArtifactSpec { bytes: number; sha256: string; encoding: 'rgb8' | 'mask8' | 'webp' | 'png'; width: number; height: number; pixelsSha256: string | null }
export interface Artifact extends ArtifactSpec { id: string; owner: ArtifactOwner; kind: ArtifactKind; path: string }
export interface PinnedArtifact extends Artifact { pinId: string }
export interface ArtifactUse { artifactId: string; permit: Permit; preparedId: string | null; reviewId: string | null; reviewRevision: number | null }
export interface StagedGeneration { artifacts: Artifact[]; uses: ArtifactUse[]; cropArtifacts?: Array<{ cropId: string; artifactId: string }> }
export interface StagedPreparation { prepared: PreparedImage; generation: StagedGeneration; rgbArtifactId: string }
export interface RenderTarget { purpose: 'crop_review'; generation: number; reviewId: string; reviewRevision: number; cropId: string; box: Rect }
export interface DerivativeWorkers {
  prepare(attempt: AnalysisAttempt, source: RetainedInput, signal: AbortSignal): Promise<StagedPreparation>;
  render(attempt: AnalysisAttempt, prepared: PreparedImage, targets: RenderTarget[], signal: AbortSignal): Promise<StagedGeneration>;
  raster(attempt: AnalysisAttempt, prepared: PreparedImage, baseMask: Artifact | null, edits: MaskEditSnapshot, signal: AbortSignal): Promise<StagedGeneration>;
}
export interface AnalysisWorkers extends DerivativeWorkers {
  infer(attempt: AnalysisAttempt, prepared: PreparedImage, rgbArtifactId: string, signal: AbortSignal): Promise<VisionResult>;
}
export interface AnalysisCoordinator {
  wake(): void;
  cancel(jobId: string): Promise<void>;
  retry(jobId: string, key: string): Promise<AnalysisJob>;
  continue(jobId: string, key: string, currentRuntime?:boolean): Promise<AnalysisJob>;
  recover(options?: { deferWake: boolean }): Promise<void>;
  availability(): AnalysisAvailability;
  close(): Promise<void>;
}
export interface AnalysisCapacity extends ImageWorkerCapacity { workers: AnalysisCapabilities; derived: DerivedCapacity; availability: AnalysisAvailability; activeJobs: number; queuedJobs: number }
export interface AnalysisService {
  start(request: AnalysisRequest, key: string): Promise<AnalysisJob & { replayed: boolean }>;
  get(jobId: string): AnalysisJob | null;
  retry(jobId: string, key: string): Promise<AnalysisJob>;
  cancel(jobId: string, key: string): Promise<AnalysisJob>;
  continue(jobId: string, key: string, currentRuntime?:boolean): Promise<AnalysisJob>;
  requestRender(entryId: string, purpose: Purpose, reviewId: string, revision: number, key: string): Promise<RenderReceipt>;
  capacity(): Promise<AnalysisCapacity>;
}
export interface RegionReview {
  saveCrops(entryId: string, input: CropReviewInput, key: string): ReviewReceipt;
  saveExclusions(entryId: string, input: ExclusionReviewInput, key: string): ReviewReceipt;
  retryRender(entryId: string, purpose: Purpose, expectedRevision: number, key: string): Promise<RenderReceipt>;
}
export interface AnalysisReports {
  entries(filter: EntryFilter, after: number, limit: number): EntryPage;
  entry(entryId: string, purpose: Purpose): EntryAnalysisReport;
  job(jobId: string,after?:number,limit?:number): AnalysisJob | null;
}
export interface VisionResult { faceRegions: MachineRun['faceRegions']; personRegions: MachineRun['personRegions']; maskWorkArtifactId: string | null; completeness: 'proposed' | 'incomplete'; reasonCodes: string[] }
export interface MaskEditSnapshot { draftId: string; entryId: string; preparedId: string; basisRunId: string | null; baseReviewRevision: number; operations: MaskOperation[]; digest: string }
export interface MaskDrafts {
  create(entryId: string, input: MaskDraftInput, key: string): MaskDraftDTO;
  append(draftId: string, index: number, operations: unknown, key: string): MaskChunkReceipt;
  readForSave(draftId: string, entryId: string, expectedBaseRevision: number): MaskEditSnapshot;
  expire(): void;
}
export interface AnalysisIdentity { protocol: 2; domain: 'analysis'; studioId: string; jobId: string | null; attemptId: string | null; entryId: string | null; runId: string }
export type AnalysisControlType = 'hello' | 'init' | 'batch' | 'batch_end' | 'execute' | 'artifact_begin' | 'artifact_end' | 'regions' | 'result' | 'failure';
export interface AnalysisControl extends AnalysisIdentity { type: AnalysisControlType; payload: unknown }
export type AnalysisMessage = AnalysisControl | { type: 'data'; data: Buffer };
interface AnalysisInputBase { fingerprint: string; remainingMs: number }
export type AnalysisWorkerInput = AnalysisInputBase & (
  | { kind: 'probe'; runtime: 'node' | 'python'; probeInput?: 'none' | 'model' }
  | { kind: 'prepare'; sourcePinId: string; payload: Record<string, unknown> }
  | { kind: 'render'; sourcePinId: string; payload: Record<string, unknown> }
  | { kind: 'vision'; inputPinId: string; payload: Record<string, unknown> }
  | { kind: 'raster'; inputPinId: string | null; payload: Record<string, unknown> }
);
export interface AnalysisCheckpoint { workState?: 'queued' | 'processing' | 'prepared' | 'complete' | 'failed' | 'skipped'; checkpoint?: Record<string, unknown>; jobState?: AnalysisState; reasonCode?: string | null; counts?: AnalysisCounts; cleanupPending?: boolean }
export interface AnalysisSource { relativePath: string; bytes: number; sha256: string; artifactKind: ArtifactKind | 'source' }
export interface AnalysisJournal {
  start(request: AnalysisRequest, fingerprint: string, key: string, recognition?:boolean): AnalysisJob & { replayed: boolean };
  get(jobId: string): AnalysisJob | null;
  claimNext(jobId?:string): AnalysisAttempt | null;
  attempt(attemptId: string): AnalysisAttempt;
  isActiveAttempt(attemptId:string):boolean;
  checkpoint(attemptId: string, change: AnalysisCheckpoint): void;
  prepareWorker(attemptId: string | null, kind: AnalysisWorkerRun['kind']): AnalysisWorkerRun;
  waitForWorkerStop(signal:AbortSignal):Promise<void>;
  updateWorker(runId: string, change: { state?: AnalysisWorkerRun['state']; cgroupPath?: string | null }): void;
  getWorker(runId:string):AnalysisWorkerRun|null;
  workers(jobId?: string,activeOnly?:boolean): AnalysisWorkerRun[];
  validateInput(run: AnalysisWorkerRun, input: AnalysisWorkerInput): AnalysisSource | null;
  invalidate(entryId: string, purpose: Purpose, generation: number): void;
  recoverable(): AnalysisJob[];
}
export interface AnalysisWorkerExit { code: number | null; signal: NodeJS.Signals | null; reasonCode: string | null; confirmedStopped: boolean; diagnostic?: unknown }
export interface AnalysisWorkerSession {
  readonly clientPid: number;
  messages: AsyncIterable<AnalysisMessage>;
  send(message: AnalysisControl): Promise<void>;
  exited: Promise<AnalysisWorkerExit>;
  stop(): Promise<AnalysisWorkerExit>;
}
export interface AnalysisRunner {
  capabilities(): Promise<AnalysisCapabilities>;
  start(run: AnalysisWorkerRun, input: AnalysisWorkerInput): Promise<AnalysisWorkerSession>;
  stop(run: AnalysisWorkerRun): Promise<AnalysisWorkerExit>;
  recover(runs: readonly AnalysisWorkerRun[]): Promise<{ stoppedRunIds: string[]; blockedRunIds: string[] }>;
}
