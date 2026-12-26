import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { usePrivateMedia } from '../usePrivateMedia';
import type { DerivedReferenceDTO } from '../../../shared/analysisDtos';
const ref: DerivedReferenceDTO = { id:'ref',entryId:'entry',purpose:'crop_review',generation:1,kind:'preview',bytes:10,mime:'image/webp',width:100,height:80,reviewRevision:null };
const session = { credential:'secret',login() {},logout() {}, refused: false, refuse() {} };
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
describe('private preview ownership', () => {
  it('logoutReleasesEveryPrivateBlob', async () => {
    const revoke = vi.fn(); vi.stubGlobal('fetch',vi.fn().mockResolvedValue(new Response(new Blob(['bytes'])))); URL.createObjectURL = vi.fn(() => 'blob:private'); URL.revokeObjectURL = revoke;
    const view = renderHook(({ credential }) => usePrivateMedia(ref,'crop_review',{...session,credential}),{initialProps:{credential:'secret' as string|null}});
    await waitFor(() => expect(view.result.current.url).toBe('blob:private'));
    view.rerender({credential:null}); expect(view.result.current.url).toBeNull(); await waitFor(() => expect(revoke).toHaveBeenCalledWith('blob:private'));
  });
  it('staleImageFetchCannotReappear', async () => {
    let resolve!: (value: Response) => void; const first = new Promise<Response>(done => { resolve = done; });
    vi.stubGlobal('fetch',vi.fn().mockReturnValueOnce(first).mockResolvedValue(new Response(new Blob(['new'])))); URL.createObjectURL = vi.fn(() => 'blob:new'); URL.revokeObjectURL = vi.fn();
    const view = renderHook(({id}) => usePrivateMedia({...ref,id},'crop_review',session),{initialProps:{id:'old'}}); view.rerender({id:'new'});
    await waitFor(() => expect(view.result.current.url).toBe('blob:new'));
    await act(async () => { resolve(new Response(new Blob(['old']))); await first; });
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1); expect(view.result.current.url).toBe('blob:new');
  });
});

import { render, screen, fireEvent } from '@testing-library/react';
import { report } from './fixtures';
import ImageWorkspace from '../ImageWorkspace';
import type { ReviewApi } from '../types';
const selected={entryId:'entry',status:'available' as const,purpose:'crop_review' as const,seq:1,submissionId:'s',projectId:'p',photographerId:'a',displayName:'Image',thumbnail:null,reviewState:'pending' as const,renderState:'none' as const,hasNewProposals:false};
const props={api:{} as ReviewApi,session,selected,purpose:selected.purpose,onRefresh:vi.fn()};
it('explains missing, failed and denied previews',()=>{
  const value={...report(),prepared:null,machine:null};
  const view=render(<ImageWorkspace {...props} report={value}/>);
  expect(screen.getByText(/Awaiting analysis/)).toBeTruthy();
  view.rerender(<ImageWorkspace {...props} selected={{...selected,attention:true}} report={value}/>);
  expect(screen.getByText(/Preparation failed/)).toBeTruthy();
  view.rerender(<ImageWorkspace {...props} report={{status:'denied',entryId:'entry',reasonCode:'purpose_not_authorized'}}/>);
  expect(screen.getByText(/not available for this review purpose/)).toBeTruthy();
});
it('reports a decode failure and disables advance at the last image',async()=>{
  vi.stubGlobal('fetch',vi.fn().mockResolvedValue(new Response(new Blob(['invalid']))));
  URL.createObjectURL=vi.fn(()=>'blob:invalid');URL.revokeObjectURL=vi.fn();
  render(<ImageWorkspace {...props} report={{...report(),media:[ref]}}/>);
  fireEvent.error(await screen.findByAltText('Normalized image preview'));
  expect(screen.getByText(/could not be decoded/)).toBeTruthy();
  expect(screen.getByRole<HTMLButtonElement>('button',{name:'Save and next'}).disabled).toBe(true);
});
