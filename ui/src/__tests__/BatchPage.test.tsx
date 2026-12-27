import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import Shell from '../Shell';
import { SessionProvider } from '../useSession';
import { batch, BATCH_ID, json, OTHER_ID, PHOTOGRAPHER_ID, posts, PROJECT_ID, serve, verified } from './batchFixtures';
import type { Handler } from './batchFixtures';

const tus = (offset: number, length: number): Handler[] => [
  ['HEAD', '/api/v1/uploads/u1', () => new Response(null, { status: 200, headers: { 'Upload-Offset': String(offset), 'Upload-Length': String(length) } })],
  ['PATCH', '/api/v1/uploads/u1', () => new Response(null, { status: 204, headers: { 'Upload-Offset': String(length) } })],
];
const allocated = (): Response => json({ upload: { uploadPath: '/api/v1/uploads/u1', committedBytes: 0, state: 'allocating' }, replayed: false }, 201);
const registered = (): Response => json({ submission: { id: BATCH_ID }, replayed: false }, 201);
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); window.location.hash = ''; });

function login(hash: string): void {
  window.location.hash = hash;
  render(<SessionProvider><Shell /></SessionProvider>);
  fireEvent.change(screen.getByLabelText('Operator credential'), { target: { value: 'fixture-only' } });
  fireEvent.click(screen.getByRole('button', { name: 'Open review workspace' }));
}
async function fillNewBatch(file: File): Promise<void> {
  login('#/batches/new');
  await screen.findByRole('option', { name: 'Jane' }); await screen.findByRole('option', { name: 'Rooftop' });
  fireEvent.change(screen.getByLabelText('Photographer'), { target: { value: PHOTOGRAPHER_ID } });
  fireEvent.change(screen.getByLabelText('Project'), { target: { value: PROJECT_ID } });
  fireEvent.change(screen.getByLabelText('ZIP file'), { target: { files: [file] } });
}
const zip = (size: number, name = 'spring set.zip'): File => new File([new Uint8Array(size)], name, { lastModified: 1 });

describe('batch page', () => {
  it('refuses a ZIP over the limit before registering', async () => {
    const calls = serve([]);
    const big = new File([], 'huge.zip'); Object.defineProperty(big, 'size', { value: 1_000_000_001 });
    await fillNewBatch(big);
    expect(screen.getByText('This ZIP is 1,000,000,001 bytes; the limit is 1,000,000,000 bytes (1 GB).')).toBeTruthy();
    const start = screen.getByRole('button', { name: 'Start upload' });
    expect((start as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(start);
    expect(posts(calls, '/api/v1/submissions')).toHaveLength(0);
  });
  it('registers once despite a double click', async () => {
    const calls = serve([['POST', '/api/v1/submissions', registered], ['PUT', `/api/v1/submissions/${BATCH_ID}/upload`, allocated], ...tus(0, 10),
      ['GET', `/api/v1/batches/${BATCH_ID}`, () => json({ batch: batch({ declaredBytes: 10, upload: { state: 'verifying', committedBytes: 10 } }) })]]);
    await fillNewBatch(zip(10));
    expect(screen.getByLabelText<HTMLInputElement>('Batch name').value).toBe('spring set');
    const start = screen.getByRole('button', { name: 'Start upload' });
    fireEvent.click(start); fireEvent.click(start);
    await waitFor(() => expect(calls.some(call => call.method === 'PATCH')).toBe(true));
    const registrations = posts(calls, '/api/v1/submissions');
    expect(registrations).toHaveLength(1);
    expect(registrations[0].body).toEqual({ projectId: PROJECT_ID, photographerId: PHOTOGRAPHER_ID, name: 'spring set', declaredBytes: 10 });
    expect(registrations[0].key).toMatch(/^[0-9a-f-]{36}$/);
    expect(window.location.hash).toBe(`#/batches/${BATCH_ID}`);
    expect(await screen.findByText('Verifying upload')).toBeTruthy();
    expect(screen.getByText(/checksum for the uploaded ZIP/)).toBeTruthy();
  });
  it('starts fresh when New batch is opened after registering', async () => {
    serve([['POST', '/api/v1/submissions', registered], ['PUT', `/api/v1/submissions/${BATCH_ID}/upload`, allocated], ...tus(0, 10),
      ['GET', `/api/v1/batches/${BATCH_ID}`, () => json({ batch: batch({ declaredBytes: 10, upload: { state: 'verifying', committedBytes: 10 } }) })]]);
    await fillNewBatch(zip(10));
    fireEvent.click(screen.getByRole('button', { name: 'Start upload' }));
    expect(await screen.findByText('Verifying upload')).toBeTruthy();
    expect(screen.getByText(/checksum for the uploaded ZIP/)).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Rooftop set');
    window.location.hash = '#/batches/new';
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('New batch'));
    expect(screen.getByRole('button', { name: 'Start upload' })).toBeTruthy();
  });
  it('reuses the registration key when retrying', async () => {
    const calls = serve([['POST', '/api/v1/submissions', (_call, index) => index === 0 ? new TypeError('Failed to fetch') : registered()], ['PUT', `/api/v1/submissions/${BATCH_ID}/upload`, allocated], ...tus(0, 10)]);
    await fillNewBatch(zip(10));
    fireEvent.click(screen.getByRole('button', { name: 'Start upload' }));
    expect(await screen.findByText("Couldn't reach the studio server")).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Start upload' }));
    await waitFor(() => expect(posts(calls, '/api/v1/submissions')).toHaveLength(2));
    const [first, second] = posts(calls, '/api/v1/submissions');
    expect(second.key).toBe(first.key);
  });
  it('refuses a different-size file when resuming', async () => {
    const calls = serve([['GET', `/api/v1/batches/${BATCH_ID}`, () => json({ batch: batch({ declaredBytes: 100, upload: { state: 'uploading', committedBytes: 40 } }) })]]);
    login(`#/batches/${BATCH_ID}`);
    fireEvent.change(await screen.findByLabelText('Choose the same ZIP to continue'), { target: { files: [zip(99)] } });
    expect(await screen.findByText('This file is 99 bytes but the batch expects 100 bytes.')).toBeTruthy();
    expect(calls.filter(call => ['HEAD', 'PATCH', 'PUT'].includes(call.method))).toHaveLength(0);
  });
  it('names the active upload', async () => {
    serve([['POST', '/api/v1/submissions', registered], ['PUT', `/api/v1/submissions/${BATCH_ID}/upload`, () => json({ error: 'studio_upload_active' }, 409)],
      ['GET', /^\/api\/v1\/batches\?/, () => json({ items: [batch({ submissionId: OTHER_ID, name: 'Spring set', upload: { state: 'uploading', committedBytes: 5 } }), batch({ declaredBytes: 10 })], nextAfter: null })],
      ['GET', `/api/v1/batches/${BATCH_ID}`, () => json({ batch: batch({ declaredBytes: 10 }) })]]);
    await fillNewBatch(zip(10));
    fireEvent.click(screen.getByRole('button', { name: 'Start upload' }));
    expect(await screen.findByText(/Another batch is still uploading: Spring set/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open Spring set' }).getAttribute('href')).toBe(`#/batches/${OTHER_ID}`);
    // A paused upload still holds the slot, so pausing it is not advice.
    expect(screen.getByText(/Finish or cancel that upload first/)).toBeTruthy();
  });
  it('cancels once the piece in flight has landed', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    let land: (response: Response) => void = () => undefined; let landed = false;
    const calls = serve([['POST', '/api/v1/submissions', registered], ['PUT', `/api/v1/submissions/${BATCH_ID}/upload`, allocated],
      ['HEAD', '/api/v1/uploads/u1', () => new Response(null, { status: 200, headers: { 'Upload-Offset': '0', 'Upload-Length': '10' } })],
      ['PATCH', '/api/v1/uploads/u1', () => new Promise<Response>(resolve => { land = response => { landed = true; resolve(response); }; })],
      // Like the studio: the piece in flight holds the upload, so a DELETE that overtakes it is refused.
      ['DELETE', `/api/v1/submissions/${BATCH_ID}/upload`, () => landed ? new Response(null, { status: 204 }) : json({ error: 'upload_busy' }, 409)],
      ['GET', `/api/v1/batches/${BATCH_ID}`, () => json({ batch: batch({ declaredBytes: 10, upload: { state: 'uploading', committedBytes: 0 } }) })]]);
    await fillNewBatch(zip(10));
    fireEvent.click(screen.getByRole('button', { name: 'Start upload' }));
    await waitFor(() => expect(calls.some(call => call.method === 'PATCH')).toBe(true));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    land(new Response(null, { status: 204, headers: { 'Upload-Offset': '4' } }));
    await waitFor(() => expect(calls.filter(call => call.method === 'DELETE')).toHaveLength(1));
    await waitFor(() => expect(screen.queryByText(/still handling the last piece/)).toBeNull());
    expect(screen.queryByRole('alert')).toBeNull();
  });
  it('says the credential was refused when it stops working mid-upload', async () => {
    serve([['POST', '/api/v1/submissions', registered], ['PUT', `/api/v1/submissions/${BATCH_ID}/upload`, allocated],
      ['HEAD', '/api/v1/uploads/u1', () => new Response(null, { status: 200, headers: { 'Upload-Offset': '0', 'Upload-Length': '10' } })],
      ['PATCH', '/api/v1/uploads/u1', () => json({ error: 'authentication_required' }, 401)],
      ['GET', `/api/v1/batches/${BATCH_ID}`, () => json({ batch: batch({ declaredBytes: 10, upload: { state: 'uploading', committedBytes: 0 } }) })]]);
    await fillNewBatch(zip(10));
    fireEvent.click(screen.getByRole('button', { name: 'Start upload' }));
    expect(await screen.findByText("The studio didn't accept that credential. Check it and try again.")).toBeTruthy();
    expect(screen.getByLabelText('Operator credential')).toBeTruthy();
  });
  it.each([
    ['queued', /waiting for an import slot/i],
    ['hashing', /matches the ZIP you uploaded/i],
    ['inventory', /counts files and folders/i],
    ['waiting_capacity', /enough storage space/i],
    ['streaming', /reads one entry at a time/i],
    ['validating', /format and dimensions/i],
    ['publishing', /saves the originals/i],
    ['cancel_requested', /stops the import workers/i],
  ] as const)('explains what Studio does during %s even before counts arrive', async (state, explanation) => {
    serve([['GET', `/api/v1/batches/${BATCH_ID}`, () => json({ batch: batch({ upload: verified, import: { state } }) })]]);
    login(`#/batches/${BATCH_ID}`);
    expect(await screen.findByText(explanation)).toBeTruthy();
  });
  it('retries the same timed-out import and refreshes progress', async () => {
    let resumed = false;
    const calls = serve([
      ['GET', `/api/v1/batches/${BATCH_ID}`, () => json({ batch: batch({ upload: verified, import: {
        state: resumed ? 'validating' : 'interrupted', reportRevision: 21, progress: { total:32616, discovered:32616, checked:resumed ? 5024 : 5023, validated:5020, ignored:2, rejected:resumed ? 2 : 1 }, reasonCode: resumed ? null : 'import_time_limit',
      } }) })],
      ['POST', '/api/v1/imports/imp/retry', () => { resumed = true; return json({}, 202); }],
    ]);
    login(`#/batches/${BATCH_ID}`);
    const button = await screen.findByRole('button', { name: 'Retry import' });
    expect(screen.getByText('5,023 of 32,616 entries checked')).toBeTruthy();
    expect(screen.getByRole('progressbar', { name:'Import progress' }).getAttribute('value')).toBe('5023');
    expect(screen.getByText('5,020 validated · 2 skipped · 1 rejected')).toBeTruthy();
    expect(screen.queryByText(/Something went wrong|Start a new batch/)).toBeNull();
    fireEvent.click(button);
    expect(await screen.findByText('Validating files')).toBeTruthy();
    expect(screen.getByText(/decode every pixel/)).toBeTruthy();
    expect(screen.getByText(/Face and person detection/)).toBeTruthy();
    fireEvent.click(screen.getByText('What do the counts mean?'));
    expect(screen.getByText(/folders and unrelated files/)).toBeTruthy();
    expect(screen.getByText(/extension.*format/)).toBeTruthy();
    const [request] = posts(calls, '/api/v1/imports/imp/retry');
    expect(request.body).toEqual({});
    expect(request.key).toMatch(/^[0-9a-f-]{36}$/);
    expect(screen.getByText('5,024 of 32,616 entries checked')).toBeTruthy();
  });
  it('keeps Retry for ordinary interruptions', async () => {
    const calls = serve([
      ['GET', `/api/v1/batches/${BATCH_ID}`, () => json({ batch: batch({ upload: verified, import: { state:'interrupted', reasonCode:'worker_interrupted' } }) })],
      ['POST', '/api/v1/imports/imp/retry', () => json({})],
    ]);
    login(`#/batches/${BATCH_ID}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Retry import' }));
    await waitFor(() => expect(posts(calls, '/api/v1/imports/imp/retry')).toHaveLength(1));
  });
  it('imports without a manifest by default', async () => {
    const calls = serve([['GET', `/api/v1/batches/${BATCH_ID}`, () => json({ batch: batch({ upload: verified }) })],
      ['POST', `/api/v1/submissions/${BATCH_ID}/import`, () => json({ import: { id: 'imp' }, replayed: false }, 202)]]);
    login(`#/batches/${BATCH_ID}`);
    const manifest = await screen.findByLabelText<HTMLInputElement>('This ZIP includes a manifest.csv');
    expect(manifest.checked).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Import' }));
    await waitFor(() => expect(posts(calls, `/api/v1/submissions/${BATCH_ID}/import`)).toHaveLength(1));
    const [request] = posts(calls, `/api/v1/submissions/${BATCH_ID}/import`);
    expect(request.body).toEqual({ settings: { manifestPath: null, defaults: { profileRef: null, permissionRef: null }, folders: [] } });
    expect(request.key).toMatch(/^[0-9a-f-]{36}$/);
  });
  it('acknowledges an import with issues', async () => {
    const calls = serve([['GET', `/api/v1/batches/${BATCH_ID}`, () => json({ batch: batch({ upload: verified, import: { state: 'completed_with_issues', acknowledgementPending: true, reportRevision: 3, importedImages: 211, rejected: 1 } }) })],
      ['GET', /^\/api\/v1\/imports\/imp\/entries\?/, () => json({ items: [{ id: 'e1', ordinal: 4, displayPath: 'broken.jpg', kind: 'image', outcome: 'rejected', reasonCode: 'decode_failed' }, { id: 'e2', ordinal: 5, displayPath: 'fine.jpg', kind: 'image', outcome: 'imported', reasonCode: null }], nextAfter: null })],
      ['POST', '/api/v1/imports/imp/acknowledgements', () => json({ acknowledgedAt: 2 })]]);
    login(`#/batches/${BATCH_ID}`);
    expect(await screen.findByText(/broken\.jpg/)).toBeTruthy();
    expect(screen.queryByText(/fine\.jpg/)).toBeNull();
    expect(screen.getByText('Acknowledging starts the 48-hour countdown for deleting the uploaded ZIP; your imported photos stay.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Acknowledge' }));
    await waitFor(() => expect(posts(calls, '/api/v1/imports/imp/acknowledgements')).toHaveLength(1));
    expect(posts(calls, '/api/v1/imports/imp/acknowledgements')[0].body).toEqual({ expectedReportRevision: 3 });
  });
});

it('registers a batch over LAN HTTP without crypto.randomUUID', async () => {
  vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) });
  const calls = serve([['POST', '/api/v1/submissions', registered]]);
  await fillNewBatch(zip(10));
  fireEvent.click(screen.getByRole('button', { name: 'Start upload' }));
  await waitFor(() => expect(posts(calls, '/api/v1/submissions')[0]?.key)
    .toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/));
});

it.each(['register', 'allocate'])('leaving during %s prevents any later upload', async phase => {
  let release!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { release = resolve; });
  const calls = serve([
    ['POST', '/api/v1/submissions', () => phase === 'register' ? pending : registered()],
    ['PUT', `/api/v1/submissions/${BATCH_ID}/upload`, () => phase === 'allocate' ? pending : allocated()],
    ...tus(0, 10),
  ]);
  await fillNewBatch(zip(10));
  fireEvent.click(screen.getByRole('button', { name: 'Start upload' }));
  await waitFor(() => expect(calls.some(call => call.method === (phase === 'register' ? 'POST' : 'PUT'))).toBe(true));
  cleanup();
  const previousHash = window.location.hash;
  release(phase === 'register' ? registered() : allocated());
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(window.location.hash).toBe(previousHash);
  expect(calls.filter(call => ['HEAD', 'PATCH'].includes(call.method))).toEqual([]);
});

it('keeps authorization and single-image analysis in batch controls',async()=>{
  const value=batch({upload:verified,import:{},analysis:{state:'completed'}});
  serve([['GET','/api/v1/batches/'+BATCH_ID,()=>json({batch:value})]]);
  login('#/batches/'+BATCH_ID);
  fireEvent.click(await screen.findByText('Manage access and individual images'));
  expect(await screen.findByText('Existing authorizations')).toBeTruthy();
  expect(screen.getByRole<HTMLButtonElement>('button',{name:'Start analysis'}).disabled).toBe(true);
});

it.each(['paused','interrupted','cancelled','mixed'])('shows scoped progress and only resumes an eligible batch (%s)',async mode=>{
  const value=batch({upload:verified,import:{},analysis:{state:mode==='cancelled'?'cancelled':'interrupted',reasonCode:mode==='paused'?'analysis_budget_exhausted':null}});
  const calls=serve([
    ['GET','/api/v1/batches/'+BATCH_ID,()=>json({batch:value})],
    ['GET',/analysis\/entries\?/,()=>json({items:[],nextAfter:null,progress:{prepared:478,total:15369}})],
    ['POST','/api/v1/analysis/jobs/job/continue',()=>json({job:{id:'new'}})]
  ]);
  login('#/review'+(mode==='mixed'?'':'?submission='+BATCH_ID));
  await screen.findByText(/478 of 15,369 prepared/);
  expect(screen.queryByText('Start analysis')).toBeNull();
  expect(posts(calls,'/api/v1/analysis/jobs/job/continue')).toHaveLength(0);
  if(mode==='paused'){
    fireEvent.click(await screen.findByRole('button',{name:'Resume'}));
    await waitFor(()=>expect(posts(calls,'/api/v1/analysis/jobs/job/continue')).toHaveLength(1));
  }else expect(screen.queryByRole('button',{name:'Resume'})).toBeNull();
});
it('refreshes ready rows while preserving the selected viewer during active processing',async()=>{
  vi.spyOn(document,'visibilityState','get').mockReturnValue('visible');
  const value=batch({upload:verified,import:{},analysis:{state:'processing'}});
  const row={entryId:'first',displayName:'First',seq:1,status:'available',purpose:'crop_review',reviewState:'pending',renderState:'none',thumbnail:null};
  const {report}=await import('./fixtures');
  serve([['GET','/api/v1/batches/'+BATCH_ID,()=>json({batch:value})],
    ['GET',/analysis\/entries\?/,(_,i)=>json({items:i?[row,{...row,entryId:'second',seq:2,displayName:'Second'}]:[row],progress:{prepared:i+1,total:2},nextAfter:null})],
    ['GET',/entries\/first/,()=>json({...report(),entryId:'first'})]]);
  vi.useFakeTimers();
  try {
    login('#/review?submission='+BATCH_ID);
    await act(()=>vi.advanceTimersByTimeAsync(50));
    expect(screen.getByRole('heading',{name:'First'})).toBeTruthy();
    await act(()=>vi.advanceTimersByTimeAsync(6500));
    expect(screen.getByRole('heading',{name:'First'})).toBeTruthy();
    expect(screen.getByText('Second')).toBeTruthy();
  }finally{vi.useRealTimers();}
});
