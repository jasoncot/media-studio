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
  it('requires an explicit current-build continuation after the old runtime no longer matches',async()=>{
    let restarted=false;
    const calls=serve([
      ['GET',`/api/v1/batches/${BATCH_ID}`,()=>json({batch:restarted?batch({upload:verified,import:{},purposes:PURPOSES as never,
        analysis:{jobId:'child',state:'queued',counts:analysisJob('queued',null,0).counts}}):stopped(0)})],
      ['GET',/^\/api\/v1\/analysis\/jobs\/job\?/,()=>json({job:analysisJob('interrupted','analysis_budget_exhausted',0)})],
      ['GET',/^\/api\/v1\/analysis\/jobs\/child\?/,()=>json({job:analysisJob('queued',null,0,'child')})],
      ['POST','/api/v1/analysis/jobs/job/continue',()=>json({error:'analysis_version_mismatch'},409)],
      ['POST','/api/v1/analysis/jobs/job/restart-remaining',()=>{restarted=true;return json({job:analysisJob('queued',null,0,'child')},202);}]
    ]);
    open();
    const normal=await screen.findByRole<HTMLButtonElement>('button',{name:'Continue analysis'});
    await waitFor(()=>expect(normal.disabled).toBe(false));fireEvent.click(normal);
    const current=await screen.findByRole('button',{name:'Continue remaining with current build'});
    expect(posts(calls,'/api/v1/analysis/jobs/job/restart-remaining')).toHaveLength(0);
    fireEvent.click(current);
    await waitFor(()=>expect(posts(calls,'/api/v1/analysis/jobs/job/restart-remaining')).toHaveLength(1));
    expect(posts(calls,'/api/v1/analysis/jobs/job/restart-remaining')[0].key).not.toBe(posts(calls,'/api/v1/analysis/jobs/job/continue')[0].key);
  });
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
  it('offers manual continue when an automatic continue fails', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const calls = serve([['GET', `/api/v1/batches/${BATCH_ID}`, () => json({ batch: stopped(2) })], ['GET', /^\/api\/v1\/analysis\/jobs\/job\?/, () => json({ job: analysisJob('interrupted', 'analysis_budget_exhausted', 2) })],
      ['POST', '/api/v1/analysis/jobs/job/continue', (_call, index) => index === 0 ? json({ error: 'analysis_queue_full' }, 409) : json({ job: analysisJob('queued', null, 0, 'child') }, 202)]]);
    open();
    await screen.findByText(/Continuing automatically · run 1/);
    await tick();
    expect(await screen.findByText(/Too many analysis runs are waiting/)).toBeTruthy();
    expect(screen.queryByText(/Continuing automatically/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Continue analysis' }));
    await waitFor(() => expect(posts(calls, '/api/v1/analysis/jobs/job/continue')).toHaveLength(2));
  });
  it('keeps continuing in a background tab, checking less often', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const calls = serve([['GET', `/api/v1/batches/${BATCH_ID}`, () => json({ batch: stopped(2) })], ['GET', /^\/api\/v1\/analysis\/jobs\/job\?/, () => json({ job: analysisJob('interrupted', 'analysis_budget_exhausted', 2) })],
      ['POST', '/api/v1/analysis/jobs/job/continue', () => json({ job: analysisJob('queued', null, 0, 'child') }, 202)]]);
    open();
    await screen.findByText(/Continuing automatically · run 1/);
    await tick(); await tick();
    expect(posts(calls, '/api/v1/analysis/jobs/job/continue')).toHaveLength(0);
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    await waitFor(() => expect(posts(calls, '/api/v1/analysis/jobs/job/continue')).toHaveLength(1));
  });
  it('clears a lost-connection message once the studio answers again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    serve([['GET', `/api/v1/batches/${BATCH_ID}`, () => json({ batch: batch({ upload: verified, import: {}, purposes: PURPOSES as never, analysis: {} }) })],
      ['GET', /^\/api\/v1\/analysis\/jobs\/job\?/, (_call, index) => index === 1 ? new TypeError('Failed to fetch') : json({ job: analysisJob('processing', null, 5) })]]);
    open();
    await screen.findByText(/Analysing 0 of 212 images/);
    await tick();
    expect(await screen.findByText(/Couldn't reach the studio server/)).toBeTruthy();
    await tick();
    await waitFor(() => expect(screen.queryByText(/Couldn't reach the studio server/)).toBeNull());
  });
  it('counts the whole batch across continued runs', async () => {
    const run = { ...analysisJob('processing', null, 3, 'child'), parentContinuationId: 'job', counts: { entries: 92, prepared: 10, proposed: 3, incomplete: 0, failed: 0, pendingReviews: 0 } };
    serve([['GET', `/api/v1/batches/${BATCH_ID}`, () => json({ batch: batch({ upload: verified, import: {}, purposes: PURPOSES as never, analysis: { jobId: 'child', counts: run.counts, parentContinuationId: 'job', totals: { entries: 212, proposed: 123, incomplete: 0, failed: 4 } } }) })],
      ['GET', /^\/api\/v1\/analysis\/jobs\/child\?/, () => json({ job: run })]]);
    open();
    expect(await screen.findByText(/Analysing 127 of 212 images · 4 failed/)).toBeTruthy();
  });
  it('lists the images that need a look, by file name, across runs', async () => {
    const outcome = (entryId: string, ordinal: number, state: string, completeness: 'proposed' | 'incomplete' | null, reasonCodes: string[]) => ({ entryId, ordinal, state, prepared: true, completeness, reasonCodes });
    const child = { ...analysisJob('completed', null, 1, 'child'), parentContinuationId: 'job', outcomes: [outcome('e2', 1, 'failed', null, ['image_decode_failed'])], nextOutcomeAfter: null };
    const parent = { ...analysisJob('interrupted', 'analysis_budget_exhausted', 2), outcomes: [outcome('e1', 1, 'complete', 'proposed', []), outcome('e3', 2, 'complete', 'incomplete', ['person_detector_unavailable'])], nextOutcomeAfter: null };
    serve([['GET', `/api/v1/batches/${BATCH_ID}`, () => json({ batch: batch({ upload: verified, import: {}, purposes: PURPOSES as never, analysis: { jobId: 'child', state: 'completed', parentContinuationId: 'job' } }) })],
      ['GET', /^\/api\/v1\/analysis\/jobs\/child\?/, () => json({ job: child })], ['GET', /^\/api\/v1\/analysis\/jobs\/job\?/, () => json({ job: parent })],
      ['GET', /^\/api\/v1\/imports\/imp\/entries\?/, () => json({ items: ['a', 'b', 'c'].map((letter, index) => ({ id: `e${index + 1}`, ordinal: index + 1, displayPath: `shoot/${letter}.jpg`, kind: 'image', outcome: 'imported', reasonCode: null })), nextAfter: null })]]);
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Show image outcomes' }));
    const list = await screen.findByRole('region', { name: 'Image outcomes' });
    await waitFor(() => expect(list.textContent).toContain('shoot/b.jpg'));
    expect(list.textContent).toContain("Failed · The image couldn't be read");
    expect(list.textContent).toContain('shoot/c.jpg');
    expect(list.textContent).toContain('Incomplete · person detector unavailable');
    expect(list.textContent).not.toContain('shoot/a.jpg');
    expect(list.textContent).toContain('1 image finished with proposals');
  });
  it('follows the new run after another tab continued it', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let continued = false;
    const calls = serve([['GET', `/api/v1/batches/${BATCH_ID}`, () => json({ batch: continued ? batch({ upload: verified, import: {}, purposes: PURPOSES as never, analysis: { jobId: 'child', state: 'processing', parentContinuationId: 'job' } }) : stopped(2) })],
      ['GET', /^\/api\/v1\/analysis\/jobs\/job\?/, () => json({ job: analysisJob('interrupted', 'analysis_budget_exhausted', 2) })],
      ['GET', /^\/api\/v1\/analysis\/jobs\/child\?/, () => json({ job: { ...analysisJob('processing', null, 0, 'child'), parentContinuationId: 'job' } })],
      ['POST', '/api/v1/analysis/jobs/job/continue', () => { continued = true; return json({ error: 'analysis_already_continued' }, 409); }]]);
    open();
    await screen.findByText(/Continuing automatically · run 1/);
    await tick();
    await waitFor(() => expect(calls.some(call => call.path.startsWith('/api/v1/analysis/jobs/child?'))).toBe(true));
    expect(await screen.findByRole('button', { name: 'Cancel analysis' })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
  it('opens review when the analysis is done', async () => {
    serve([['GET', `/api/v1/batches/${BATCH_ID}`, () => json({ batch: batch({ upload: verified, import: {}, purposes: PURPOSES as never, analysis: { state: 'completed' } }) })], ['GET', /^\/api\/v1\/analysis\/jobs\/job\?/, () => json({ job: analysisJob('completed', null, 212) })]]);
    open();
    expect((await screen.findByRole('link', { name: 'Open in review' })).getAttribute('href')).toBe(`#/review?submission=${BATCH_ID}`);
  });
});
it('links to a partially prepared batch while analysis is paused',async()=>{
  serve([['GET','/api/v1/batches/'+BATCH_ID,()=>json({batch:stopped(120)})],
    ['GET',/analysis\/jobs\/job/,()=>json({job:analysisJob('interrupted','analysis_budget_exhausted',120)})]]);
  open();
  expect((await screen.findByRole('link',{name:'Review available images'})).getAttribute('href')).toBe('#/review?submission='+BATCH_ID);
});
