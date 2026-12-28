import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import Shell from '../Shell';
import { SessionProvider } from '../useSession';
import StatusPage from '../status/StatusPage';

const json = (value: unknown, status = 200): Response => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
const stage = { available: true, reasonCode: null };
function stubCapacity(importWorkers: { available: boolean; reasonCode: string | null },pool?:{concurrency:number;activeImages:number}): void {
  vi.stubGlobal('fetch', vi.fn((path: string) => Promise.resolve().then(() => {
    if (path === '/healthz') return json({ status: 'ok' });
    if (path === '/api/v1/intake/capacity') return json({ limitBytes: 10_000_000_000, reservedBytes: 1_500_000_000, availableBytes: 8_500_000_000, activeUploadId: null });
    if (path === '/api/v1/import-capacity') return json({ workers: { ...importWorkers, importerId: 'unavailable' }, activeImports: 0, queuedImports: 0 });
    if (path === '/api/v1/analysis/capacity') return json({ workers: { fingerprint: 'f', stages: { prepare: stage, face: stage, person: stage, segment: stage, render: stage } }, activeJobs: 0, queuedJobs: 0,...pool });
    return json({ items: [], nextAfter: null });
  })));
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); window.location.hash = ''; });
function login(): void {
  render(<SessionProvider><Shell /></SessionProvider>);
  fireEvent.change(screen.getByLabelText('Operator credential'), { target: { value: 'fixture-only' } });
  fireEvent.click(screen.getByRole('button', { name: 'Open review workspace' }));
}

describe('status page', () => {
  it('reads occupied image slots from the capacity endpoint',async()=>{
    stubCapacity({available:true,reasonCode:null},{concurrency:4,activeImages:2});window.location.hash='#/status';login();
    expect(await screen.findByText('2 of 4 image workers')).toBeTruthy();
  });
  it('shows occupied image slots when capacity metadata is available',()=>{
    render(<StatusPage status={{healthy:true,intake:null,imports:null,analysis:null,imageWorkers:{active:2,limit:4}}} onRefresh={()=>{}}/>);
    expect(screen.getByText('2 of 4 image workers')).toBeTruthy();
  });
  it('accepts older status responses without image slot metadata',()=>{
    render(<StatusPage status={{healthy:true,intake:null,imports:null,analysis:null}} onRefresh={()=>{}}/>);
    expect(screen.queryByText(/of .*image workers/)).toBeNull();
  });
  it('shows each stage', async () => {
    stubCapacity({ available: false, reasonCode: 'worker_isolation_unavailable' });
    window.location.hash = '#/status';
    login();
    expect(await screen.findByText("The import sandbox can't start on this host")).toBeTruthy();
    expect(within(screen.getByRole('list', { name: 'Analysis stages' })).getAllByRole('listitem')).toHaveLength(5);
    expect(screen.getByText('8.5 GB free of 10 GB')).toBeTruthy();
    const badge = screen.getByRole('link', { name: /Status ●/ });
    expect(badge.textContent).toContain('needs attention');
    expect(badge.className).toContain('attention');
  });
  it('reads ready when every stage is available', async () => {
    stubCapacity({ available: true, reasonCode: null });
    login();
    await waitFor(() => expect(screen.getByRole('link', { name: /Status ●/ }).textContent).toContain('ready'));
  });
  it('logs out when the credential is refused', async () => {
    vi.stubGlobal('fetch', vi.fn((path: string) => Promise.resolve(path === '/healthz' ? json({ status: 'ok' }) : json({ error: 'authentication_required' }, 401))));
    login();
    expect(await screen.findByLabelText('Operator credential')).toBeTruthy();
  });
});
