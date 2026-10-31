export const INTAKE_QUOTA_BYTES = 10_737_418_240;
export const UPLOAD_LIFETIME_MS = 604_800_000;
export const PATCH_BYTES = 4_194_304;
export const FREE_HEADROOM_BYTES = 1_073_741_824;

export type UploadState = 'allocating' | 'uploading' | 'verifying' | 'bytes_verified' | 'rejected' | 'failed' | 'deleting' | 'cancelled' | 'expired' | 'retired';
export type DeleteReason = 'cancelled' | 'expired' | 'retired';
export interface UploadStatus {
  id: string;
  submissionId: string;
  state: UploadState;
  declaredBytes: number;
  committedBytes: number;
  createdAt: number;
  expiresAt: number;
  actualSha256: string | null;
  failureCode: string | null;
  uploadPath: string;
}
export interface UploadRecord extends Omit<UploadStatus, 'uploadPath'> { deleteReason: DeleteReason | null; declaredSha256: string | null }
export type UploadChange = Partial<Pick<UploadRecord, 'state' | 'committedBytes' | 'actualSha256' | 'failureCode' | 'deleteReason'>>;
export interface IntakeCapacity { limitBytes: number; reservedBytes: number; availableBytes: number; activeUploadId: string | null }
export interface UploadJournal {
  reserve(submissionId: string, quotaBytes: number): { record: UploadRecord; replayed: boolean };
  get(id: string): UploadRecord | null;
  getForSubmission(id: string): UploadRecord | null;
  list(): UploadRecord[];
  capacity(limitBytes: number): IntakeCapacity;
  transition(id: string, expected: readonly UploadState[], change: UploadChange): UploadRecord;
}
import type { Readable } from 'node:stream';

export interface IntakeFiles {
  create(id: string): Promise<void>;
  size(id: string): Promise<number | null>;
  listIds(): Promise<string[]>;
  freeBytes(): Promise<bigint>;
  appendAndSync(id: string, offset: number, source: Readable, maxBytes: number, signal: AbortSignal): Promise<number>;
  truncateAndSync(id: string, offset: number): Promise<void>;
  sha256(id: string, signal: AbortSignal): Promise<string>;
  removeAndSync(id: string): Promise<void>;
}
export type WithUploadGuard = <T>(id: string, work: () => Promise<T>) => Promise<T>;
export interface StudioIntake {
  ensureUpload(submissionId: string): Promise<{ upload: UploadStatus; replayed: boolean }>;
  getUpload(submissionId: string): UploadStatus | null;
  getResumableUpload(uploadId: string): UploadStatus;
  getCapacity(): IntakeCapacity;
  append(uploadId: string, offset: number, source: Readable, signal: AbortSignal): Promise<number>;
  cancel(submissionId: string): Promise<void>;
  expire(): Promise<void>;
  retire(submissionId: string): Promise<void>;
  close(): Promise<void>;
}
export interface UploadVerifier { wake(): void; close(): Promise<void> }
