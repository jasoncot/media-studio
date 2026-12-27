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

it('dismisses one false face, preserves the dismissal through saving, and restores it on request',async()=>{
  vi.stubGlobal('fetch',vi.fn(() => Promise.resolve(new Response(new Blob(['preview'])))));
  URL.createObjectURL = vi.fn(()=>'blob:faces');
  URL.revokeObjectURL = vi.fn();
  const value = report();
  const first = value.machine!.faceRegions[0];
  if (!('cropBox' in first)) throw new Error('Expected a crop proposal');
  value.media = [ref];
  value.machine!.faceRegions.push({...first,id:'other-face',ordinal:1,box:{...first.box,x:60}});
  const saveCrops = vi.fn().mockResolvedValue({revision:1});
  const onRefresh = vi.fn();
  const workspace = {...props,api:{saveCrops} as unknown as ReviewApi,onRefresh};
  const view = render(<ImageWorkspace {...workspace} report={value}/>);
  const overlay = await screen.findByRole('img',{name:'Machine proposed regions'});
  const faces = () => Array.from(overlay.querySelectorAll('rect:not(.active-crop)'),rect=>rect.getAttribute('x'));
  expect(faces()).toEqual(['20','60']);

  fireEvent.click(screen.getByRole('button',{name:'Dismiss face 1'}));
  expect(faces()).toEqual(['60']);
  expect(overlay.querySelector('.active-crop')).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'Discard local edits'}));
  expect(faces()).toEqual(['20','60']);

  fireEvent.click(screen.getByRole('button',{name:'Dismiss face 1'}));
  fireEvent.click(screen.getByRole('button',{name:'Save crop review'}));
  await waitFor(()=>expect(onRefresh).toHaveBeenCalledTimes(1));
  expect(saveCrops.mock.calls[0][1].changes).toEqual([{regionId:null,proposalId:first.id,box:null,disposition:'excluded',profileRef:null}]);
  expect(faces()).toEqual(['60']);

  const review = {id:'review',revision:1,preparedId:'prepared',basisRunId:'run',createdAt:1,
    crops:[{id:'dismissed',proposalId:first.id,box:null,disposition:'excluded' as const,profileRef:null}]};
  view.unmount();
  render(<ImageWorkspace {...workspace} report={{...value,review}}/>);
  const reopened = await screen.findByRole('img',{name:'Machine proposed regions'});
  expect(reopened.querySelectorAll('rect')).toHaveLength(1);
  fireEvent.click(screen.getByRole('button',{name:'Restore face 1'}));
  expect(reopened.querySelectorAll('rect:not(.active-crop)')).toHaveLength(2);
  fireEvent.click(screen.getByRole('button',{name:'Save crop review'}));
  await waitFor(()=>expect(onRefresh).toHaveBeenCalledTimes(2));
  expect(saveCrops.mock.calls[1][1]).toMatchObject({expectedRevision:1,changes:[
    {regionId:'dismissed',proposalId:first.id,box:first.cropBox,disposition:'excluded',profileRef:null}
  ]});
});

it('keeps a dismissed newer proposal hidden while loading its saved review',async()=>{
  vi.stubGlobal('fetch',vi.fn(() => Promise.resolve(new Response(new Blob(['preview'])))));
  URL.createObjectURL = vi.fn(()=>'blob:faces');
  URL.revokeObjectURL = vi.fn();
  const value = report();
  const prepared = value.prepared!;
  const machine = value.machine!;
  if ('personRegions' in machine) throw new Error('Expected crop proposals');
  value.media = [ref];
  const initialReview = {id:'review',revision:1,preparedId:'prepared',basisRunId:'run',createdAt:1,crops:[]};
  value.review = initialReview;
  const newer = {...machine,id:'new-run',faceRegions:machine.faceRegions.map(face=>({...face,id:'new-face',runId:'new-run'}))};
  value.newest = {prepared,media:[ref],machine:newer};
  const saveCrops = vi.fn().mockResolvedValue({revision:2});
  const onRefresh = vi.fn();
  const workspace = {...props,api:{saveCrops} as unknown as ReviewApi,onRefresh};
  const view = render(<ImageWorkspace {...workspace} report={value}/>);
  const overlay = await screen.findByRole('img',{name:'Machine proposed regions'});
  fireEvent.click(screen.getByRole('button',{name:'Review newer proposals'}));
  fireEvent.click(screen.getByRole('button',{name:'Dismiss face 1'}));
  fireEvent.click(screen.getByRole('button',{name:'Save crop review'}));
  await waitFor(()=>expect(onRefresh).toHaveBeenCalled());
  expect(overlay.querySelectorAll('rect')).toHaveLength(0);
  expect(saveCrops.mock.calls[0][1]).toMatchObject({expectedRevision:1,basisRunId:'new-run'});

  view.rerender(<ImageWorkspace {...workspace} report={{...value,newest:null,machine:newer,review:{
    ...initialReview,id:'new-review',revision:2,basisRunId:'new-run',
    crops:[{id:'dismissed',proposalId:'new-face',box:null,disposition:'excluded',profileRef:null}]
  }}}/>);
  expect(overlay.querySelectorAll('rect')).toHaveLength(0);
  expect(screen.getByRole<HTMLButtonElement>('button',{name:'Restore face 1'}).matches(':disabled')).toBe(false);
});
