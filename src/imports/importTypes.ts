export const ORIGINAL_QUOTA_BYTES = 85_899_345_920;
export const ARCHIVE_WORKER_MS = 3_600_000;
export const ENTRY_TIMEOUT_MS = 30_000;
export const RETENTION_MS = 172_800_000;
export const TERMINAL_IMPORT_STATES = ['completed', 'completed_with_issues', 'rejected', 'cancelled', 'withdrawn'] as const;
export type ImportState = 'queued' | 'hashing' | 'inventory' | 'waiting_capacity' | 'streaming' | 'validating' | 'publishing' | 'interrupted' | 'cancel_requested' | typeof TERMINAL_IMPORT_STATES[number];
export type WorkerKind = 'inventory' | 'archive' | 'decode' | 'probe';
export interface ImportSettings {
  manifestPath: string | null;
  defaults: { profileRef: string | null; permissionRef: string | null };
  folders: Array<{ path: string; profileRef: string | null; permissionRef: string | null }>;
}
export interface ImportCounts {
  entries: number; importedImages: number; retainedManifests: number; rejected: number; ignored: number;
  notProcessed: number; unresolvedDeclarations: number; pendingReviews: number; originalBytes: number;
}
export function emptyImportCounts(): ImportCounts {
  return { entries: 0, importedImages: 0, retainedManifests: 0, rejected: 0, ignored: 0, notProcessed: 0, unresolvedDeclarations: 0, pendingReviews: 0, originalBytes: 0 };
}
export interface ImportSummary {
  id: string; uploadId: string; submissionId: string; settings: ImportSettings; state: ImportState; importerId: string;
  activeAttemptId: string | null; createdAt: number; updatedAt: number; inventoryComplete: boolean;
  reportRevision: number; counts: ImportCounts; elapsedMs: number; retryCount: number; cleanupPending: boolean;
  acknowledgedAt: number | null; retireAt: number | null; reasonCode: string | null;
}
export interface ImportAttempt { id: string; jobId: string; number: number; importerId: string; startedAt: number; elapsedBeforeMs: number }
export interface WorkerRun {
  id: string; jobId: string | null; attemptId: string | null; studioId: string; kind: WorkerKind; entryId: string | null;
  unitName: string; cgroupPath: string | null; state: 'prepared' | 'running' | 'stopped';
}
export type WorkerRunChange = Partial<Pick<WorkerRun, 'cgroupPath' | 'state'>>;
export interface EntryHeader {
  ordinal: number; name: string; rawName: string; flags: number; method: number; crc32: number;
  compressedBytes: number; uncompressedBytes: number; externalAttributes: number; versionMadeBy: number;
  localHeaderOffset: number; dataStart: number; dataEnd: number; directory: boolean; special: boolean;
}
export interface TechnicalMetadata {
  format: 'jpeg' | 'png' | 'webp'; width: number; height: number; orientation: number | null;
  channels: number; bitsPerSample: number; colourSpace: string; hasAlpha: boolean; hasIccProfile: boolean;
}
export interface ImportEntry {
  id: string; jobId: string; ordinal: number; header: EntryHeader | null; displayPath: string | null; pathKey: string | null;
  candidateId: string | null; rawNameSha256: string | null; payload: 'pending' | 'validated' | 'not_validated' | 'rejected';
  validation: 'pending' | 'valid' | 'rejected'; outcome: 'not_processed' | 'staged' | 'imported' | 'rejected' | 'ignored';
  reasonCode: string | null; kind: 'image' | 'manifest' | 'other' | 'directory';
}
export type EntryChange = Partial<Omit<ImportEntry, 'id' | 'jobId' | 'ordinal'>>;
export type ImportChange = Partial<Pick<ImportSummary, 'state' | 'activeAttemptId' | 'inventoryComplete' | 'counts' | 'elapsedMs' | 'retryCount' | 'cleanupPending' | 'acknowledgedAt' | 'retireAt' | 'reasonCode'>>;
export interface DeclarationResolution { unresolvedEntries: number; issueCodes: string[] }
export interface DeclarationResolver { resolve(jobId: string): Promise<DeclarationResolution> }
export interface ImportJournal {
  get(id: string): ImportSummary | null;
  getForSubmission(id: string): ImportSummary | null;
  entry(jobId: string, ordinal: number): ImportEntry | null;
  entries(jobId: string): ImportEntry[];
  start(uploadId: string, settings: ImportSettings, key: string, importerId: string): { job: ImportSummary; replayed: boolean };
  claimNext(importerId: string): ImportAttempt | null;
  transition(jobId: string, attemptId: string | null, expected: readonly ImportState[], change: ImportChange): ImportSummary;
  checkpointEntry(jobId: string, attemptId: string, ordinal: number, change: EntryChange): ImportEntry;
  prepareWorker(attemptId: string | null, kind: WorkerKind, entryId: string | null): WorkerRun;
  updateWorker(runId: string, change: WorkerRunChange): void;
  getWorker(runId: string): WorkerRun | null;
  listWorkers(jobId?: string): WorkerRun[];
  releaseArchiveLease(jobId: string): void;
  listRecoverable(): ImportSummary[];
}
