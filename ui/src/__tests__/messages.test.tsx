import { describe, expect, it } from 'vitest';
import { describeError, describeReason } from '../messages';
import { ReviewApiError } from '../request';

const REQUIRED = ['worker_isolation_unavailable', 'analysis_isolation_unavailable', 'studio_upload_active', 'upload_busy', 'submission_not_eligible', 'analysis_queue_full', 'analysis_budget_exhausted', 'analysis_already_continued', 'analysis_nothing_to_continue', 'analysis_version_mismatch', 'idempotency_conflict', 'sha256_mismatch', 'archive_in_use', 'invalid_origin', 'authentication_required'];
describe('plain-language messages', () => {
  it('describes isolation failures with the README pointer', () => {
    expect(describeReason('worker_isolation_unavailable').text).toBe("The import sandbox can't start on this host");
    expect(describeReason('worker_isolation_unavailable').action).toContain('Linux hosts that restrict user namespaces');
    expect(describeReason('analysis_isolation_unavailable').text).toBe("The analysis sandbox can't start on this host");
    expect(describeReason('analysis_isolation_unavailable').action).toContain('Linux hosts that restrict user namespaces');
  });
  it('has a sentence for every code the wizard can meet', () => {
    for (const code of REQUIRED) expect(describeReason(code).text, code).not.toMatch(/^Something went wrong/);
  });
  it('explains every code an operator can cause or act on', () => {
    // Whole-ZIP rejections (src/imports/importCoordinator.ts fatalArchives), transient import failures, skipped files,
    // manifest problems, and request errors the wizard's own steps can meet.
    const OPERATOR = ['invalid_zip_structure', 'unsafe_archive_path', 'archive_path_collision', 'archive_special_entry', 'archive_encrypted', 'nested_archive', 'archive_expansion_limit',
      'archive_entry_limit', 'archive_multipart', 'archive_compression_unsupported', 'archive_name_limit', 'ambiguous_archive_name', 'archive_source_changed',
      'worker_interrupted', 'worker_exit', 'archive_storage_unavailable', 'image_storage_unavailable', 'media_in_use', 'import_time_limit', 'importer_version_mismatch', 'import_budget_exhausted', 'import_not_retryable', 'import_busy',
      'image_pixel_limit', 'image_byte_limit', 'image_worker_failed', 'image_container_invalid', 'image_dimensions_invalid', 'image_validation_failed', 'entry_crc_mismatch', 'entry_size_mismatch',
      'manifest_byte_limit', 'manifest_csv_invalid', 'manifest_utf8_invalid', 'manifest_schema_invalid', 'manifest_row_invalid', 'manifest_row_limit', 'manifest_record_limit', 'manifest_role_invalid',
      'manifest_sha256_invalid', 'manifest_sha256_mismatch', 'manifest_target_missing', 'manifest_target_unavailable', 'manifest_folder_conflict', 'manifest_unavailable',
      'media_withdrawn', 'invalid_display_name', 'invalid_declared_bytes', 'upload_not_writable', 'upload_state_conflict', 'upload_offset_conflict', 'import_state_conflict',
      'archive_not_verified', 'archive_inventory_changed', 'archive_reader_busy', 'analysis_not_retryable', 'analysis_busy', 'photographer_not_found', 'project_not_found',
      'media_storage_corrupt', 'internal_error'];
    for (const code of OPERATOR) expect(describeReason(code).text, code).not.toMatch(/^Something went wrong/);
    expect(describeReason('archive_encrypted')).toEqual({ text: 'The ZIP is password-protected', action: 'Create the ZIP again without a password, then start a new batch with it' });
    expect(describeReason('image_pixel_limit').text).toBe('The image is larger than 64 megapixels');
  });
  it('gives advice that frees the upload slot', () => {
    expect(describeReason('studio_upload_active').action).toBe('Finish or cancel that upload first');
  });
  it('falls back for unknown and malformed codes', () => {
    expect(describeReason('brand_new_code')).toEqual({ text: 'Something went wrong (brand_new_code)', action: 'Retry' });
    expect(describeReason('weird code!').text).toContain('request_failed');
    expect(describeReason('x'.repeat(65)).text).toContain('request_failed');
    expect(describeError(new ReviewApiError(409, 'studio_upload_active'))).toEqual(describeReason('studio_upload_active'));
    expect(describeError(new TypeError('Failed to fetch'))).toEqual({ text: "Couldn't reach the studio server", action: 'Check the connection, then Retry' });
    expect(describeError('nonsense').text).toContain('request_failed');
  });
});
