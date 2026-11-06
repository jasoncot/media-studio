import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import { SessionProvider, useSession } from '../useSession';
import { createReviewApi } from '../api';
afterEach(() => { cleanup(); vi.restoreAllMocks(); });
describe('private session', () => {
  it('keeps retry keys in headers and credentials out of media paths and draft bodies', async () => {
    const fetcher = vi.fn().mockImplementation(() => Promise.resolve(new Response('{}',{headers:{'Content-Type':'application/json'}}))); vi.stubGlobal('fetch',fetcher);
    try { const api=createReviewApi(() => 'private-secret'); const operations=[{kind:'rectangle' as const,mode:'exclude' as const,box:{x:0,y:0,width:1,height:1}}]; await api.appendDraft('draft',0,operations,'stable-key'); await api.appendDraft('draft',0,operations,'stable-key');
      expect(fetcher.mock.calls[0][0]).not.toContain('private-secret'); expect(fetcher.mock.calls[0][1]).toMatchObject({headers:{Authorization:'Bearer private-secret','Idempotency-Key':'stable-key'},body:JSON.stringify({operations})}); expect(fetcher.mock.calls[1][1]).toEqual(fetcher.mock.calls[0][1]);
    } finally { vi.unstubAllGlobals(); }
  });
  it('keeps the credential in memory and clears it on logout and remount', () => {
    const write = vi.spyOn(Storage.prototype, 'setItem');
    const view = renderHook(useSession, { wrapper: SessionProvider });
    act(() => view.result.current.login('private-secret'));
    expect(view.result.current.credential).toBe('private-secret'); expect(write).not.toHaveBeenCalled(); expect(document.cookie).toBe('');
    act(() => view.result.current.logout()); expect(view.result.current.credential).toBeNull(); view.unmount();
    expect(renderHook(useSession, { wrapper: SessionProvider }).result.current.credential).toBeNull();
  });
});
