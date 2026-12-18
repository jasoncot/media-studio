import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import BatchesPage from '../batches/BatchesPage';
import { createStudioApi } from '../studioApi';
import { batch, BATCH_ID, OTHER_ID, verified } from './batchFixtures';

const json = (value: unknown): Response => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
describe('batches page', () => {
  it('lists batches newest first with their action', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(json({ items: [batch({ submissionId: OTHER_ID, seq: 2, name: 'Spring set', upload: { committedBytes: 640_000_000 } }), batch({ upload: verified, import: {}, analysis: { state: 'completed' } })], nextAfter: null }))));
    render(<BatchesPage api={createStudioApi(() => 'secret')} />);
    const rows = await screen.findAllByRole('listitem');
    expect(rows[0].textContent).toContain('Rooftop · Jane');
    expect(rows[0].textContent).toContain('Spring set');
    expect(rows[0].textContent).toContain('Uploaded 640 MB of 1 GB');
    expect(screen.getByRole('link', { name: 'Resume upload' }).getAttribute('href')).toBe(`#/batches/${OTHER_ID}`);
    expect(screen.getByRole('link', { name: 'Open in review' }).getAttribute('href')).toBe(`#/batches/${BATCH_ID}`);
    expect(screen.getByRole('link', { name: '+ New batch' }).getAttribute('href')).toBe('#/batches/new');
  });
  it('loads more', async () => {
    const fetcher = vi.fn((path: string) => Promise.resolve(json(path.includes('after=5') ? { items: [batch({ submissionId: OTHER_ID, name: 'Older set' })], nextAfter: null } : { items: [batch()], nextAfter: 5 })));
    vi.stubGlobal('fetch', fetcher);
    render(<BatchesPage api={createStudioApi(() => 'secret')} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }));
    expect(await screen.findByText('Older set')).toBeTruthy();
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  });
});
