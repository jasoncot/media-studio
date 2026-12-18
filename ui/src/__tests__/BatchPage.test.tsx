import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import Shell from '../Shell';
import { SessionProvider } from '../useSession';
import { batch, BATCH_ID, OTHER_ID, PHOTOGRAPHER_ID, PROJECT_ID, verified } from './batchFixtures';

interface Call { method: string; path: string; key: string | undefined; body: unknown }
type Handler = [method: string, path: string | RegExp, reply: (call: Call, index: number) => Response | Error];
const json = (value: unknown, status = 200, headers: Record<string, string> = {}): Response => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json', ...headers } });
function serve(handlers: Handler[]): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', vi.fn((path: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET', headers = (init.headers ?? {}) as Record<string, string>;
    const call: Call = { method, path, key: headers['Idempotency-Key'], body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body };
    calls.push(call);
    const lists: Record<string, unknown> = { '/api/v1/photographers': { items: [{ id: PHOTOGRAPHER_ID, name: 'Jane', createdAt: 1 }], nextAfter: null }, '/api/v1/projects': { items: [{ id: PROJECT_ID, name: 'Rooftop', createdAt: 1 }], nextAfter: null } };
    for (const [verb, pattern, reply] of handlers) {
      if (verb !== method || !(typeof pattern === 'string' ? path === pattern : pattern.test(path))) continue;
      const result = reply(call, calls.filter(other => other.method === verb && (typeof pattern === 'string' ? other.path === pattern : pattern.test(other.path))).length - 1);
      return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
    }
    const list = Object.entries(lists).find(([prefix]) => path.startsWith(prefix + '?'));
    return Promise.resolve(json(list ? list[1] : { items: [], nextAfter: null }));
  }));
  return calls;
}
const tus = (offset: number, length: number): Handler[] => [
  ['HEAD', '/api/v1/uploads/u1', () => new Response(null, { status: 200, headers: { 'Upload-Offset': String(offset), 'Upload-Length': String(length) } })],
  ['PATCH', '/api/v1/uploads/u1', () => new Response(null, { status: 204, headers: { 'Upload-Offset': String(length) } })],
];
const allocated = (): Response => json({ upload: { uploadPath: '/api/v1/uploads/u1', committedBytes: 0, state: 'allocating' }, replayed: false }, 201);
const registered = (): Response => json({ submission: { id: BATCH_ID }, replayed: false }, 201);
const posts = (calls: Call[], path: string): Call[] => calls.filter(call => call.method === 'POST' && call.path === path);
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
  });
  it('starts fresh when New batch is opened after registering', async () => {
    serve([['POST', '/api/v1/submissions', registered], ['PUT', `/api/v1/submissions/${BATCH_ID}/upload`, allocated], ...tus(0, 10),
      ['GET', `/api/v1/batches/${BATCH_ID}`, () => json({ batch: batch({ declaredBytes: 10, upload: { state: 'verifying', committedBytes: 10 } }) })]]);
    await fillNewBatch(zip(10));
    fireEvent.click(screen.getByRole('button', { name: 'Start upload' }));
    expect(await screen.findByText('Verifying upload')).toBeTruthy();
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
