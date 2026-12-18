import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { AnalysisJob } from '../../../shared/analysisDtos';
import BatchPage from '../batches/BatchPage';
import { createStudioApi } from '../studioApi';
import { SessionProvider } from '../useSession';
import { batch, BATCH_ID, json, posts, serve, verified } from './batchFixtures';

const PURPOSES = ['crop_review', 'exclusion_review'];
const authorizeStage = (purposes: string[] = []) => batch({ upload: verified, import: {}, purposes: purposes as never });
const analysisJob = (state: AnalysisJob['state'], reasonCode: string | null, done: number, id = 'job'): AnalysisJob => ({
  id, kind: 'analysis', request: { submissionId: BATCH_ID, entryIds: null, purposes: ['crop_review', 'exclusion_review'], mode: 'automatic' }, fingerprint: 'f',
  parentContinuationId: null, state, activeAttemptId: null, elapsedMs: 3_600_000, reasonCode, cleanupPending: false, createdAt: 1, updatedAt: 2,
  counts: { entries: 212, prepared: 120, proposed: done, incomplete: 0, failed: 0, pendingReviews: 0 },
});
const stopped = (done: number) => batch({ upload: verified, import: {}, purposes: PURPOSES as never, analysis: { jobId: 'job', state: 'interrupted', reasonCode: 'analysis_budget_exhausted', counts: analysisJob('interrupted', null, done).counts } });
function open(): void {
  render(<SessionProvider><BatchPage api={createStudioApi(() => 'secret')} submissionId={BATCH_ID} onReplaceRoute={() => undefined} onUnauthorized={() => undefined} /></SessionProvider>);
}
const tick = (): Promise<void> => act(async () => { await vi.advanceTimersByTimeAsync(3000); });
beforeEach(() => { vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible'); });
afterEach(() => { vi.useRealTimers(); cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('authorize and analyse', () => {
  it('authorizes then analyses the whole batch', async () => {
    const calls = serve([['GET', `/api/v1/batches/${BATCH_ID}`, () => json({ batch: authorizeStage() })],
      ['POST', '/api/v1/analysis/grants', () => json({ grantId: 'g', revision: 1, replayed: false }, 201)],
      ['POST', `/api/v1/submissions/${BATCH_ID}/analysis`, () => json({ job: analysisJob('queued', null, 0) }, 202)]]);
    open();
    expect((await screen.findByLabelText<HTMLInputElement>('Face crops (for grouping by model)')).checked).toBe(true);
    expect(screen.getByLabelText<HTMLInputElement>('People masked out (for grouping by location)').checked).toBe(true);
    expect(screen.getByText("where the models' permission for these photos is recorded, for example 'Release forms, binder 3'")).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Permission record'), { target: { value: 'Release forms, binder 3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Authorize & analyse' }));
    await waitFor(() => expect(posts(calls, `/api/v1/submissions/${BATCH_ID}/analysis`)).toHaveLength(1));
    const [grant] = posts(calls, '/api/v1/analysis/grants');
    expect(grant.body).toEqual({ submissionId: BATCH_ID, entryIds: null, purposes: PURPOSES, evidenceRef: 'Release forms, binder 3', materialKind: 'authorized_pilot', expiresAt: null });
    expect(posts(calls, `/api/v1/submissions/${BATCH_ID}/analysis`)[0].body).toEqual({ entryIds: null, purposes: PURPOSES, mode: 'automatic' });
    expect(calls.findIndex(call => call.path === '/api/v1/analysis/grants')).toBeLessThan(calls.findIndex(call => call.path.endsWith('/analysis')));
  });
  it('requires a purpose and a permission record', async () => {
    serve([['GET', `/api/v1/batches/${BATCH_ID}`, () => json({ batch: authorizeStage() })]]);
    open();
    const button = await screen.findByRole<HTMLButtonElement>('button', { name: 'Authorize & analyse' });
    expect(button.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Permission record'), { target: { value: 'Release forms, binder 3' } });
    expect(button.disabled).toBe(false);
    fireEvent.click(screen.getByLabelText('Face crops (for grouping by model)'));
    fireEvent.click(screen.getByLabelText('People masked out (for grouping by location)'));
    expect(button.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText('Face crops (for grouping by model)'));
    fireEvent.change(screen.getByLabelText('Permission record'), { target: { value: '   ' } });
    expect(button.disabled).toBe(true);
  });
  it('shows an analysis failure under Analyse and retries with the same key', async () => {
    let granted = false;
    const calls = serve([['GET', `/api/v1/batches/${BATCH_ID}`, () => json({ batch: authorizeStage(granted ? PURPOSES : []) })],
      ['POST', '/api/v1/analysis/grants', () => { granted = true; return json({ grantId: 'g', revision: 1, replayed: false }, 201); }],
      ['POST', `/api/v1/submissions/${BATCH_ID}/analysis`, (_call, index) => index === 0 ? json({ error: 'analysis_queue_full' }, 409) : json({ job: analysisJob('queued', null, 0) }, 202)]]);
    open();
    fireEvent.change(await screen.findByLabelText('Permission record'), { target: { value: 'Release forms, binder 3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Authorize & analyse' }));
    const analyse = await screen.findByRole('region', { name: 'Analyse' });
    await waitFor(() => expect(analyse.textContent).toContain('Too many analysis runs are waiting'));
    expect(screen.getByRole('region', { name: 'Authorize' }).textContent).not.toContain('Too many analysis runs');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(posts(calls, `/api/v1/submissions/${BATCH_ID}/analysis`)).toHaveLength(2));
    const [first, second] = posts(calls, `/api/v1/submissions/${BATCH_ID}/analysis`);
    expect(second.key).toBe(first.key);
    expect(posts(calls, '/api/v1/analysis/grants')).toHaveLength(1);
  });
  it('continues automatically once per job', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const calls = serve([['GET', `/api/v1/batches/${BATCH_ID}`, () => json({ batch: stopped(2) })], ['GET', /^\/api\/v1\/analysis\/jobs\/job\?/, () => json({ job: analysisJob('interrupted', 'analysis_budget_exhausted', 2) })],
      ['POST', '/api/v1/analysis/jobs/job/continue', () => json({ job: analysisJob('queued', null, 0, 'child') }, 202)]]);
    open();
    await screen.findByText(/Continuing automatically · run 1/);
    await tick(); await tick();
    expect(posts(calls, '/api/v1/analysis/jobs/job/continue')).toHaveLength(1);
    expect(screen.getByText(/Continuing automatically · run 1/)).toBeTruthy();
  });
  it('stops continuing when asked', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const calls = serve([['GET', `/api/v1/batches/${BATCH_ID}`, () => json({ batch: stopped(2) })], ['GET', /^\/api\/v1\/analysis\/jobs\/job\?/, () => json({ job: analysisJob('interrupted', 'analysis_budget_exhausted', 2) })]]);
    open();
    await screen.findByText(/Continuing automatically · run 1/);
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    await tick(); await tick();
    expect(posts(calls, '/api/v1/analysis/jobs/job/continue')).toHaveLength(0);
    expect(screen.getByRole('button', { name: 'Continue analysis' })).toBeTruthy();
  });
  it('treats an already-continued job as success', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const calls = serve([['GET', `/api/v1/batches/${BATCH_ID}`, () => json({ batch: stopped(2) })], ['GET', /^\/api\/v1\/analysis\/jobs\/job\?/, () => json({ job: analysisJob('interrupted', 'analysis_budget_exhausted', 2) })],
      ['POST', '/api/v1/analysis/jobs/job/continue', () => json({ error: 'analysis_already_continued' }, 409)]]);
    open();
    await screen.findByText(/Continuing automatically · run 1/);
    const reads = (): number => calls.filter(call => call.method === 'GET' && call.path === `/api/v1/batches/${BATCH_ID}`).length;
    const before = reads();
    await tick();
    await waitFor(() => expect(posts(calls, '/api/v1/analysis/jobs/job/continue')).toHaveLength(1));
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    expect(screen.queryByRole('alert')).toBeNull();
  });
  it('offers manual continue after a run that finished nothing', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const calls = serve([['GET', `/api/v1/batches/${BATCH_ID}`, () => json({ batch: stopped(0) })], ['GET', /^\/api\/v1\/analysis\/jobs\/job\?/, () => json({ job: analysisJob('interrupted', 'analysis_budget_exhausted', 0) })]]);
    open();
    expect(await screen.findByText("The last run finished no images, so it won't continue by itself.")).toBeTruthy();
    await tick(); await tick();
    expect(posts(calls, '/api/v1/analysis/jobs/job/continue')).toHaveLength(0);
    expect(screen.getByRole('button', { name: 'Continue analysis' })).toBeTruthy();
    expect(screen.queryByText(/Continuing automatically/)).toBeNull();
  });
  it('opens review when the analysis is done', async () => {
    serve([['GET', `/api/v1/batches/${BATCH_ID}`, () => json({ batch: batch({ upload: verified, import: {}, purposes: PURPOSES as never, analysis: { state: 'completed' } }) })], ['GET', /^\/api\/v1\/analysis\/jobs\/job\?/, () => json({ job: analysisJob('completed', null, 212) })]]);
    open();
    expect((await screen.findByRole('link', { name: 'Open in review' })).getAttribute('href')).toBe(`#/review?submission=${BATCH_ID}`);
  });
});
