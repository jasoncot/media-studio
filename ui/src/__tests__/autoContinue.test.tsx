import { describe, expect, it } from 'vitest';
import type { AnalysisJob } from '../../../shared/analysisDtos';
import { shouldAutoContinue } from '../batches/autoContinue';

const job = (state: AnalysisJob['state'], reasonCode: string | null, proposed: number): AnalysisJob => ({
  id: 'job', kind: 'analysis', request: { submissionId: 's', entryIds: null, purposes: ['crop_review'], mode: 'automatic' }, fingerprint: 'f',
  parentContinuationId: null, state, activeAttemptId: null, elapsedMs: 3_600_000, reasonCode, cleanupPending: false, createdAt: 1, updatedAt: 2,
  counts: { entries: 10, prepared: 3, proposed, incomplete: 0, failed: 0, pendingReviews: 0 },
});
describe('automatic continuation', () => {
  it('continues only budget-exhausted runs that made progress', () => {
    expect(shouldAutoContinue(job('interrupted', 'analysis_budget_exhausted', 1), true)).toBe(true);
    expect(shouldAutoContinue({ ...job('interrupted', 'analysis_budget_exhausted', 0), counts: { entries: 10, prepared: 3, proposed: 0, incomplete: 0, failed: 2, pendingReviews: 0 } }, true)).toBe(true);
    expect(shouldAutoContinue(job('interrupted', 'analysis_budget_exhausted', 1), false)).toBe(false);
    expect(shouldAutoContinue(job('interrupted', 'process_interrupted', 1), true)).toBe(false);
    expect(shouldAutoContinue(job('interrupted', 'analysis_budget_exhausted', 0), true)).toBe(false);
    expect(shouldAutoContinue(job('completed', null, 1), true)).toBe(false);
  });
});
