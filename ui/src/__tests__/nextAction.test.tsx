import { describe, expect, it } from 'vitest';
import { actionLabel, stageLine, stageOf } from '../batches/nextAction';
import { batch, verified } from './batchFixtures';

describe('next action', () => {
  it('names the current import phase alongside the count', () => {
    const progress = { discovered:10, total:10, checked:4, validated:2, ignored:1, rejected:1 };
    expect(stageLine(batch({ upload: verified, import: { state:'validating', progress } }))).toBe('Validating files · 4 of 10 checked');
  });
  it('counts analysis progress over the whole batch', () => {
    const value = batch({ upload: verified, import: {}, analysis: { state: 'processing', counts: { entries: 92, prepared: 10, proposed: 3, incomplete: 0, failed: 0, pendingReviews: 0 }, totals: { entries: 212, proposed: 120, incomplete: 2, failed: 1 } } });
    expect(stageLine(value)).toBe('Analysing 123 of 212');
    const paused = batch({ upload: verified, import: {}, analysis: { state: 'interrupted', reasonCode: 'analysis_budget_exhausted', counts: { entries: 92, prepared: 10, proposed: 3, incomplete: 0, failed: 0, pendingReviews: 0 }, totals: { entries: 212, proposed: 120, incomplete: 2, failed: 1 } } });
    expect(stageLine(paused)).toBe('Analysis paused after its hour · 123 of 212 done');
  });
  it('maps every stage to the spec\'s action', () => {
    const rows: Array<[ReturnType<typeof batch>, string, string | null]> = [
      [batch(), 'upload', 'Upload ZIP'],
      [batch({ upload: { state: 'allocating', committedBytes: 0 } }), 'upload', 'Upload ZIP'],
      [batch({ upload: { state: 'uploading', committedBytes: 640_000_000 } }), 'upload', 'Resume upload'],
      [batch({ upload: { state: 'verifying', committedBytes: 1_000_000_000 } }), 'verifying', null],
      [batch({ upload: { state: 'rejected', failureCode: 'sha256_mismatch' } }), 'upload_failed', 'Start a new batch with this ZIP'],
      [batch({ upload: { state: 'expired' } }), 'upload_failed', 'Start a new batch with this ZIP'],
      [batch({ upload: verified }), 'import', 'Import'],
      [batch({ upload: verified, import: { state: 'streaming' } }), 'importing', 'View progress'],
      [batch({ upload: verified, import: { state: 'interrupted', reasonCode: 'process_interrupted' } }), 'importing', 'View progress'],
      [batch({ upload: verified, import: { state: 'completed_with_issues', acknowledgementPending: true } }), 'import_issues', 'Review issues'],
      [batch({ upload: { state: 'retired' }, import: { state: 'completed_with_issues', acknowledgementPending: false } }), 'authorize', 'Authorize & analyse'],
      [batch({ upload: verified, import: {} }), 'authorize', 'Authorize & analyse'],
      [batch({ upload: verified, import: {}, analysis: { state: 'processing' } }), 'analysing', 'View progress'],
      [batch({ upload: verified, import: {}, analysis: { state: 'interrupted', reasonCode: 'analysis_budget_exhausted' } }), 'continue', 'Continue analysis'],
      [batch({ upload: verified, import: {}, analysis: { state: 'interrupted', reasonCode: 'process_interrupted' } }), 'retry', 'Retry'],
      [batch({ upload: verified, import: {}, analysis: { state: 'completed' } }), 'ready', 'Open in review'],
      [batch({ upload: verified, import: {}, analysis: { state: 'cancelled' } }), 'authorize', 'Authorize & analyse'],
      [batch({ withdrawn: true, upload: { state: 'retired' }, import: { state: 'withdrawn' } }), 'withdrawn', null],
    ];
    for (const [value, stage, label] of rows) {
      expect(stageOf(value), JSON.stringify([value.upload, value.import, value.analysis])).toBe(stage);
      expect(actionLabel(stageOf(value), value)).toBe(label);
    }
    expect(actionLabel('register', batch())).toBe('Upload ZIP');
  });
});
