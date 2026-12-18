import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import Shell from '../Shell';
import { SessionProvider } from '../useSession';

const id = '10000000-0000-4000-8000-000000000001';
const json = (value: unknown): Response => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });
beforeEach(() => { vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(json({ items: [], nextAfter: null })))); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); window.location.hash = ''; });
function login(): void {
  render(<SessionProvider><Shell /></SessionProvider>);
  fireEvent.change(screen.getByLabelText('Operator credential'), { target: { value: 'fixture-only' } });
  fireEvent.click(screen.getByRole('button', { name: 'Open review workspace' }));
}

describe('studio shell', () => {
  it('shows the login screen first', () => {
    render(<SessionProvider><Shell /></SessionProvider>);
    expect(screen.getByLabelText('Operator credential')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Batches' })).toBeNull();
  });
  it('says when the credential is refused', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify({ error: 'authentication_required' }), { status: 401, headers: { 'Content-Type': 'application/json' } }))));
    login();
    expect(await screen.findByText("The studio didn't accept that credential. Check it and try again.")).toBeTruthy();
    expect(screen.getByLabelText('Operator credential')).toBeTruthy();
  });
  it('says nothing about the credential after Log out', () => {
    login();
    fireEvent.click(screen.getByRole('button', { name: 'Log out' }));
    expect(screen.getByLabelText('Operator credential')).toBeTruthy();
    expect(screen.queryByText(/didn't accept that credential/)).toBeNull();
  });
  it('lands on Batches after login', () => {
    login();
    expect(screen.getByRole('link', { name: 'Batches' }).getAttribute('aria-current')).toBe('page');
    expect(screen.getByRole('link', { name: 'Review' }).getAttribute('aria-current')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Start analysis' })).toBeNull();
  });
  it('opens review prefilled from the hash', async () => {
    window.location.hash = `#/review?submission=${id}`;
    login();
    await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>('Submission ID').value).toBe(id));
    expect(screen.getByRole('link', { name: 'Review' }).getAttribute('aria-current')).toBe('page');
    expect(screen.getAllByRole('button', { name: 'Log out' })).toHaveLength(1);
  });
  it('follows hash changes', async () => {
    login();
    window.location.hash = '#/status';
    await waitFor(() => expect(screen.getByRole('link', { name: 'Status' }).getAttribute('aria-current')).toBe('page'));
  });
  it('logs out', () => {
    login();
    fireEvent.click(screen.getByRole('button', { name: 'Log out' }));
    expect(screen.getByLabelText('Operator credential')).toBeTruthy();
  });
});
