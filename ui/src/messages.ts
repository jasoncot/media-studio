import { ReviewApiError } from './request';

// One table for every code the wizard can meet (US-100 §5): a sentence and, where there is one, a next step.
export interface Message { text: string; action: string | null }
const ISOLATION_HELP = 'See the studio README section "Linux hosts that restrict user namespaces (Ubuntu 23.10 and later)".';
const MESSAGES: Record<string, Message> = {
  worker_isolation_unavailable: { text: "The import sandbox can't start on this host", action: ISOLATION_HELP },
  analysis_isolation_unavailable: { text: "The analysis sandbox can't start on this host", action: ISOLATION_HELP },
  analysis_stage_unknown: { text: "The server didn't report this stage", action: 'Restart the studio, then check again' },
  model_missing: { text: 'An analysis model is missing from the runtime', action: 'Rebuild or reinstall the analysis runtime' },
  studio_upload_active: { text: 'Another batch is still uploading', action: 'Finish, pause or cancel that upload first' },
  upload_busy: { text: 'The server is still handling the last piece of this upload', action: 'Wait a moment, then Retry' },
  upload_gone: { text: 'This upload was cancelled or expired', action: 'Start a new batch' },
  intake_quota_exceeded: { text: 'There is not enough upload space for a file this size', action: 'Free space on the Status page or use a smaller ZIP' },
  intake_storage_unavailable: { text: "The studio's upload storage is unavailable", action: 'Check the data volume, then Retry' },
  upload_length_mismatch: { text: "The chosen file is a different size from this batch's upload", action: 'Choose the original ZIP for this batch' },
  invalid_upload_offset: { text: 'The server reported an unexpected upload position', action: 'Retry' },
  sha256_mismatch: { text: "The uploaded file doesn't match the checksum given for it", action: 'Start a new batch with the correct file' },
  archive_in_use: { text: 'This ZIP is still in use by an import', action: 'Wait for the import to finish' },
  submission_not_eligible: { text: "This batch can't be analysed yet", action: 'Finish the import first' },
  submission_not_found: { text: "This batch doesn't exist on the server", action: 'Go back to Batches' },
  import_queue_full: { text: 'Too many imports are waiting', action: 'Wait for one to finish, then Retry' },
  analysis_queue_full: { text: 'Too many analysis runs are waiting', action: 'Wait for one to finish, then Retry' },
  analysis_budget_exhausted: { text: 'This run used its hour of processing time', action: 'Continue analysis to process the remaining images' },
  analysis_already_continued: { text: 'This run has already been continued', action: null },
  analysis_nothing_to_continue: { text: 'Every image in this run is already finished', action: null },
  analysis_not_continuable: { text: "This run can't be continued", action: 'Start a new analysis' },
  analysis_version_mismatch: { text: 'The analysis runtime changed since this run started', action: 'Start a new analysis' },
  process_interrupted: { text: 'The studio restarted while this run was working', action: 'Retry' },
  purpose_grant_overlap: { text: 'These images are already authorized for this purpose', action: null },
  invalid_pilot_evidence: { text: 'The permission record is missing or too long', action: 'Enter where the permission is recorded (up to 512 characters)' },
  idempotency_conflict: { text: 'This step was already sent with different details', action: 'Reload the page and start the step again' },
  invalid_origin: { text: "The server doesn't accept this address", action: 'Add this host name to STUDIO_MEDIA_ALLOWED_HOSTS, or open the studio on its own machine' },
  // Import entry outcomes: why a file in the ZIP was skipped.
  unsupported_file: { text: 'Not a supported image type', action: null },
  os_sidecar: { text: 'System file added by the computer, skipped', action: null },
  directory: { text: 'Folder', action: null },
  image_decode_failed: { text: "The image couldn't be read", action: null },
  image_unsupported_format: { text: 'Image format not supported', action: null },
  image_animation_unsupported: { text: 'Animated images are not supported', action: null },
  image_extension_mismatch: { text: "The file's extension doesn't match its contents", action: null },
  image_time_limit: { text: 'The image took too long to process', action: null },
  entry_decompression_failed: { text: "The file couldn't be unpacked from the ZIP", action: null },
  entry_unreadable: { text: "The file couldn't be read from the ZIP", action: null },
  invalid_archive_entry: { text: 'The ZIP entry is invalid', action: null },
  operator_cancelled: { text: 'Cancelled', action: null },
  authentication_required: { text: 'The operator credential was refused', action: 'Log in again' },
  service_closing: { text: 'The studio is shutting down', action: 'Wait for it to restart, then Retry' },
  service_not_ready: { text: 'The studio is still starting', action: 'Retry in a moment' },
};
// Digits are allowed: sha256_mismatch is a real code.
const CODE = /^[a-z0-9_]{1,64}$/;

export function describeReason(code: string | null): Message {
  if (code === null) return { text: 'Not available right now', action: 'Retry' };
  const safe = CODE.test(code) ? code : 'request_failed';
  return MESSAGES[safe] ?? { text: `Something went wrong (${safe})`, action: 'Retry' };
}

export function describeError(error: unknown): Message {
  if (error instanceof ReviewApiError) return describeReason(error.code);
  if (error instanceof TypeError) return { text: "Couldn't reach the studio server", action: 'Check the connection, then Retry' };
  return describeReason('request_failed');
}
