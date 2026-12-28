import { MAX_ARCHIVE_ENTRIES } from '../../shared/archiveLimits';
import { ReviewApiError } from './request';

// One table for every code the wizard can meet (US-100 §5): a sentence and, where there is one, a next step.
export interface Message { text: string; action: string | null }
const REZIP = 'Create the ZIP again from the photo folder, then start a new batch with it';
const SPLIT = 'Split the photos into smaller ZIPs, one batch each';
const MANIFEST = 'Fix manifest.csv and start a new batch, or import without the manifest option';
const ISOLATION_HELP = 'See the studio README section "Linux hosts that restrict user namespaces (Ubuntu 23.10 and later)".';
const MESSAGES: Record<string, Message> = {
  worker_isolation_unavailable: { text: "The import sandbox can't start on this host", action: ISOLATION_HELP },
  analysis_isolation_unavailable: { text: "The analysis sandbox can't start on this host", action: ISOLATION_HELP },
  import_recovery_pending: { text: 'Imports are waiting for recovery to finish', action: 'Check Studio status, then Retry' },
  analysis_recovery_pending: { text: 'Analysis is waiting for recovery to finish', action: 'Check Studio status, then Retry' },
  analysis_stage_unknown: { text: "The server didn't report this stage", action: 'Restart the studio, then check again' },
  model_missing: { text: 'An analysis model is missing from the runtime', action: 'Rebuild or reinstall the analysis runtime' },
  // A paused upload still holds the slot, so pausing it is not advice.
  studio_upload_active: { text: 'Another batch is still uploading', action: 'Finish or cancel that upload first' },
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
  analysis_version_mismatch: { text: 'The analysis runtime changed since this run started', action: 'Continue unfinished analysis with the current build' },
  process_interrupted: { text: 'The studio restarted while this run was working', action: 'Retry' },
  purpose_grant_overlap: { text: 'These images are already authorized for this purpose', action: null },
  invalid_pilot_evidence: { text: 'The permission record is missing or too long', action: 'Enter where the permission is recorded (up to 512 characters)' },
  idempotency_conflict: { text: 'This step was already sent with different details', action: 'Reload the page and start the step again' },
  invalid_origin: { text: "The server doesn't accept this address", action: 'Add this host name to STUDIO_MEDIA_ALLOWED_HOSTS, or open the studio on its own machine' },
  // Whole-ZIP rejections: the import can't use this ZIP at all, so the fix is a new ZIP.
  invalid_zip_structure: { text: "The file isn't a valid ZIP, or it's damaged", action: REZIP },
  unsafe_archive_path: { text: 'The ZIP contains a file path that points outside the ZIP', action: REZIP },
  archive_path_collision: { text: 'Two files in the ZIP would have the same name', action: 'Rename one of them, then create the ZIP again and start a new batch with it' },
  archive_special_entry: { text: 'The ZIP contains links or other special files', action: 'Create the ZIP from ordinary files only, then start a new batch with it' },
  archive_encrypted: { text: 'The ZIP is password-protected', action: 'Create the ZIP again without a password, then start a new batch with it' },
  nested_archive: { text: 'The ZIP contains another ZIP or archive', action: 'Unpack the inner archive, then create one ZIP of the photos and start a new batch with it' },
  archive_expansion_limit: { text: 'The ZIP unpacks to more than 8.6 GB', action: SPLIT },
  archive_entry_limit: { text: `The ZIP holds more than ${MAX_ARCHIVE_ENTRIES.toLocaleString('en-US')} files and folders`, action: SPLIT },
  archive_multipart: { text: 'The ZIP is split into several parts', action: 'Create a single-part ZIP, then start a new batch with it' },
  archive_compression_unsupported: { text: "The ZIP uses a compression method the studio can't read", action: 'Create the ZIP again with standard compression, then start a new batch with it' },
  archive_name_limit: { text: 'A file name in the ZIP is too long', action: 'Shorten the long names, then create the ZIP again and start a new batch with it' },
  ambiguous_archive_name: { text: "A file name in the ZIP can't be read reliably", action: 'Rename files with unusual characters, then create the ZIP again and start a new batch with it' },
  archive_source_changed: { text: 'The uploaded ZIP changed while it was being imported', action: 'Start a new batch with the ZIP' },
  archive_inventory_changed: { text: "The ZIP's contents changed between checks", action: 'Start a new batch with the ZIP' },
  // The import stopped for a reason on the studio's side; retrying usually works.
  worker_interrupted: { text: 'The import worker stopped unexpectedly', action: 'Retry import' },
  worker_exit: { text: 'The import worker exited unexpectedly', action: 'Retry import' },
  archive_storage_unavailable: { text: "The studio couldn't read the uploaded ZIP from storage", action: 'Check the data volume, then Retry import' },
  image_storage_unavailable: { text: "The studio couldn't store the imported photos", action: 'Check the data volume, then Retry import' },
  media_in_use: { text: 'These photos are still in use by analysis', action: 'Wait a moment, then Retry' },
  import_busy: { text: 'The import is busy with another request', action: 'Wait a moment, then Retry' },
  import_time_limit: { text: 'The previous time limit paused this import. Retry to resume from saved progress', action: 'Retry import' },
  import_budget_exhausted: { text: 'The server still uses the old import time limit', action: 'Update Studio, then retry this import' },
  entry_time_limit: { text: 'Reading this file from the ZIP took too long', action: null },
  importer_version_mismatch: { text: 'The importer version has changed', action: 'Restore the original importer to resume this batch' },
  import_not_retryable: { text: "This import can't be retried now", action: 'Reload the page to see where it is' },
  import_state_conflict: { text: 'The import changed on the server', action: 'Reload the page to see where it is' },
  archive_not_verified: { text: "The upload hasn't been verified yet", action: 'Wait for verification to finish, then Import' },
  archive_reader_busy: { text: 'The ZIP reader is busy', action: 'Wait a moment, then Retry' },
  // manifest.csv problems: fix the file, or untick the manifest option.
  manifest_byte_limit: { text: 'manifest.csv is over its 1 MiB size limit', action: MANIFEST },
  manifest_csv_invalid: { text: "manifest.csv isn't valid CSV", action: MANIFEST },
  manifest_utf8_invalid: { text: "manifest.csv isn't saved as UTF-8 text", action: MANIFEST },
  manifest_schema_invalid: { text: 'manifest.csv is missing a required column (path, profile_ref, permission_ref)', action: MANIFEST },
  manifest_row_invalid: { text: 'A row in manifest.csv is invalid', action: MANIFEST },
  manifest_row_limit: { text: `manifest.csv has more than ${MAX_ARCHIVE_ENTRIES.toLocaleString('en-US')} rows`, action: MANIFEST },
  manifest_record_limit: { text: 'A row in manifest.csv is longer than 4,096 bytes', action: MANIFEST },
  manifest_role_invalid: { text: 'manifest.csv gives an unknown asset role', action: MANIFEST },
  manifest_sha256_invalid: { text: "A checksum in manifest.csv isn't 64 hexadecimal characters", action: MANIFEST },
  manifest_sha256_mismatch: { text: "A photo doesn't match the checksum manifest.csv gives for it", action: MANIFEST },
  manifest_target_missing: { text: "manifest.csv names a file that isn't in the ZIP", action: MANIFEST },
  manifest_target_unavailable: { text: "manifest.csv names a file that wasn't imported as an image", action: MANIFEST },
  manifest_folder_conflict: { text: 'manifest.csv gives a photo and its folder conflicting details', action: MANIFEST },
  manifest_unavailable: { text: "manifest.csv couldn't be read from the ZIP", action: 'Check the ZIP includes manifest.csv, or import without the manifest option' },
  // Requests the wizard's own steps can be refused.
  media_withdrawn: { text: "This batch's photos were withdrawn", action: 'Start a new batch to add them again' },
  invalid_display_name: { text: 'That name is empty or too long', action: 'Use a name of up to 128 characters' },
  invalid_declared_bytes: { text: 'The ZIP is empty or larger than 1 GB', action: 'Choose a ZIP of up to 1 GB' },
  upload_not_writable: { text: "This upload isn't accepting more data", action: 'Reload the page to see where it is' },
  upload_state_conflict: { text: 'The upload changed on the server', action: 'Reload the page to see where it is' },
  upload_offset_conflict: { text: "The server's upload position moved", action: 'Retry' },
  analysis_not_retryable: { text: "This run can't be retried", action: "Reload the page, and use Continue analysis if it's offered" },
  analysis_busy: { text: 'Analysis is busy restarting', action: 'Retry in a moment' },
  photographer_not_found: { text: 'That photographer no longer exists', action: 'Choose another photographer' },
  project_not_found: { text: 'That project no longer exists', action: 'Choose another project' },
  media_storage_corrupt: { text: 'Stored photo data failed its integrity check', action: 'Check the data volume, then Retry' },
  internal_error: { text: 'The studio hit an internal error', action: 'Retry; if it keeps happening, check the studio logs' },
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
  image_pixel_limit: { text: 'The image is larger than 64 megapixels', action: null },
  image_byte_limit: { text: 'The image file is over the 67 MB limit', action: null },
  image_worker_failed: { text: 'The image checker stopped while reading this file', action: null },
  image_container_invalid: { text: 'The image file is damaged or incomplete', action: null },
  image_dimensions_invalid: { text: 'The image reports an invalid size', action: null },
  image_validation_failed: { text: "The image couldn't be checked", action: null },
  entry_crc_mismatch: { text: 'The file is damaged inside the ZIP', action: null },
  entry_size_mismatch: { text: "The file's size in the ZIP doesn't match its contents", action: null },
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

// The table's message for a code, or null when there is none (no fallback).
export function knownReason(code: string): Message | null { return CODE.test(code) ? MESSAGES[code] ?? null : null; }

export function describeError(error: unknown): Message {
  if (error instanceof ReviewApiError) return describeReason(error.code);
  if (error instanceof TypeError) return { text: "Couldn't reach the studio server", action: 'Check the connection, then Retry' };
  return describeReason('request_failed');
}
