export const INTAKE_QUOTA_BYTES = 10_737_418_240;
export const UPLOAD_LIFETIME_MS = 604_800_000;
export const PATCH_BYTES = 4_194_304;
export const FREE_HEADROOM_BYTES = 1_073_741_824;

export type UploadState = 'allocating' | 'uploading' | 'verifying' | 'bytes_verified' | 'rejected' | 'failed' | 'deleting' | 'cancelled' | 'expired';
export type DeleteReason = 'cancelled' | 'expired';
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
export interface UploadRecord extends Omit<UploadStatus, 'uploadPath'> { deleteReason: DeleteReason | null }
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
