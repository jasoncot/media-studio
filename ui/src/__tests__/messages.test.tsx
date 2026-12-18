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
  it('falls back for unknown and malformed codes', () => {
    expect(describeReason('brand_new_code')).toEqual({ text: 'Something went wrong (brand_new_code)', action: 'Retry' });
    expect(describeReason('weird code!').text).toContain('request_failed');
    expect(describeReason('x'.repeat(65)).text).toContain('request_failed');
    expect(describeError(new ReviewApiError(409, 'studio_upload_active'))).toEqual(describeReason('studio_upload_active'));
    expect(describeError(new TypeError('Failed to fetch'))).toEqual({ text: "Couldn't reach the studio server", action: 'Check the connection, then Retry' });
    expect(describeError('nonsense').text).toContain('request_failed');
  });
});
