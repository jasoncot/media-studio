import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import ImageWorkspace from '../ImageWorkspace';
import ExclusionEditor from '../ExclusionEditor';
import { report } from './fixtures';
import type { ReviewApi } from '../types';
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
describe('exclusion draft saving', () => {
  it('renders saved operations over an automatic base so undo removes their draft pixels',()=>{
    const value=report();value.purpose='exclusion_review';value.review={id:'review',revision:1,preparedId:'prepared',basisRunId:'run',createdAt:1,operations:[{kind:'rectangle',mode:'exclude',box:{x:10,y:10,width:20,height:20}}],decision:'draft',acknowledgeFullImage:false,digest:'digest'};
    const view=render(<ExclusionEditor api={{} as ReviewApi} entryId="entry" report={value} maskUrl="blob:automatic" onSaved={()=>{}}/>);
    const draft=view.container.querySelector('mask');expect(draft).not.toBeNull();expect(draft?.querySelector('image')?.getAttribute('href')).toBe('blob:automatic');expect(draft?.querySelectorAll('[data-mask-operation]')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button',{name:'Undo last edit'}));expect(draft?.querySelectorAll('[data-mask-operation]')).toHaveLength(0);
  });

  it('keeps unsaved exclusions and their basis after background reprocessing',async()=>{
    const value=report();value.purpose='exclusion_review';const createDraft=vi.fn().mockResolvedValue({id:'draft'}),appendDraft=vi.fn().mockResolvedValue({}),saveExclusions=vi.fn().mockResolvedValue({revision:1});
    const api={createDraft,appendDraft,saveExclusions} as unknown as ReviewApi,selected={entryId:'entry',status:'available' as const,purpose:'exclusion_review' as const,seq:1,submissionId:'submission',projectId:'project',photographerId:'photographer',displayName:'Fixture',thumbnail:null,reviewState:'pending' as const,renderState:'pending' as const,hasNewProposals:false};
    const props={api,session:{credential:null,login(){},logout() {}, refused: false, refuse() {}},selected,purpose:'exclusion_review' as const,onRefresh(){}};
    const view=render(<ImageWorkspace {...props} report={value}/>);fireEvent.click(screen.getByRole('button',{name:'Add rectangle'}));
    view.rerender(<ImageWorkspace {...props} report={{...value,prepared:{...value.prepared!,id:'p2'},machine:{...value.machine!,id:'run2',preparedId:'p2'}}}/>);
    expect(screen.getByText(/Edits: 1/)).toBeTruthy();fireEvent.click(screen.getByRole('button',{name:'Save exclusion review'}));await waitFor(()=>expect(createDraft).toHaveBeenCalled());expect(createDraft.mock.calls[0][1]).toMatchObject({preparedId:'prepared',basisRunId:'run'});
  });

  it('reports a bounded brush stroke instead of silently dropping later points', () => {
    vi.stubGlobal('PointerEvent',MouseEvent);
    Object.defineProperty(SVGElement.prototype,'getScreenCTM',{configurable:true,value:()=>({a:1,b:0,c:0,d:1,e:0,f:0})});
    Object.defineProperty(SVGElement.prototype,'setPointerCapture',{configurable:true,value:()=>{}});
    const value=report();value.purpose='exclusion_review';
    render(<ExclusionEditor api={{} as ReviewApi} entryId="entry" report={value} onSaved={()=>{}} />);
    fireEvent.change(screen.getByLabelText('Tool'),{target:{value:'brush'}});
    const surface=screen.getByRole('application');fireEvent.pointerDown(surface,{clientX:1,clientY:1});
    for(let index=0;index<130;index++)fireEvent.pointerMove(surface,{clientX:2+index,clientY:2});
    fireEvent.pointerUp(surface);
    expect(screen.getByRole('status').textContent).toContain('128-point limit');
  });

  it('draws rectangles, polygons and round brushes in upright coordinates and undoes the last operation', async () => {
    vi.stubGlobal('PointerEvent',MouseEvent);
    Object.defineProperty(SVGElement.prototype,'getScreenCTM',{configurable:true,value:() => ({a:2,b:0,c:0,d:2,e:0,f:0})});
    Object.defineProperty(SVGElement.prototype,'setPointerCapture',{configurable:true,value:() => {}});
    const value=report(); value.purpose='exclusion_review'; const appendDraft=vi.fn().mockResolvedValue({}); const saveExclusions=vi.fn().mockResolvedValue({revision:1});
    render(<ExclusionEditor api={{createDraft:vi.fn().mockResolvedValue({id:'draft'}),appendDraft,saveExclusions} as unknown as ReviewApi} entryId="entry" report={value} onSaved={() => {}} />);
    const surface=screen.getByRole('application');
    fireEvent.pointerDown(surface,{clientX:20,clientY:20}); fireEvent.pointerMove(surface,{clientX:60,clientY:60}); fireEvent.pointerUp(surface);
    fireEvent.change(screen.getByLabelText('Mode'),{target:{value:'restore'}}); fireEvent.change(screen.getByLabelText('Tool'),{target:{value:'polygon'}});
    for(const [clientX,clientY] of [[2,2],[40,2],[2,40]]) fireEvent.pointerDown(surface,{clientX,clientY});
    fireEvent.click(screen.getByRole('button',{name:'Finish polygon'}));
    fireEvent.change(screen.getByLabelText('Tool'),{target:{value:'brush'}}); fireEvent.pointerDown(surface,{clientX:20,clientY:20}); fireEvent.pointerMove(surface,{clientX:40,clientY:40}); fireEvent.pointerUp(surface);
    expect(surface.querySelectorAll('polyline')).toHaveLength(1); fireEvent.click(screen.getByRole('button',{name:'Undo last edit'})); expect(surface.querySelectorAll('polyline')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button',{name:'Save exclusion review'})); await waitFor(() => expect(saveExclusions).toHaveBeenCalled());
    expect(appendDraft.mock.calls[0][2]).toEqual([{kind:'rectangle',mode:'exclude',box:{x:10,y:10,width:20,height:20}},{kind:'polygon',mode:'restore',points:[{x:1,y:1},{x:20,y:1},{x:1,y:20}]}]);
  });
  it('retries the same chunk key without duplicating edits and requires full-image acknowledgement', async () => {
    const value = report(); value.purpose='exclusion_review'; value.review={id:'review',revision:1,preparedId:'prepared',basisRunId:'run',createdAt:1,operations:[{kind:'rectangle',mode:'restore',box:{x:0,y:0,width:20,height:20}}],decision:'draft',acknowledgeFullImage:false,digest:'digest'};
    const appendDraft = vi.fn().mockRejectedValueOnce(new Error('network')).mockResolvedValue({}); const saveExclusions = vi.fn().mockResolvedValue({revision:2});
    const api = {createDraft:vi.fn().mockResolvedValue({id:'draft'}),appendDraft,saveExclusions} as unknown as ReviewApi;
    render(<ExclusionEditor api={api} entryId="entry" report={value} onSaved={() => {}} />);
    fireEvent.change(screen.getByLabelText('Decision'),{target:{value:'reviewed'}});
    expect(screen.getByRole<HTMLButtonElement>('button',{name:'Save exclusion review'}).disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox')); fireEvent.click(screen.getByRole('button',{name:'Save exclusion review'}));
    await waitFor(() => expect(saveExclusions).toHaveBeenCalled());
    expect(appendDraft).toHaveBeenCalledTimes(2); expect(appendDraft.mock.calls[0]).toEqual(appendDraft.mock.calls[1]);
    expect(saveExclusions.mock.calls[0][1]).toMatchObject({expectedRevision:1,decision:'reviewed',acknowledgeFullImage:true});
  });
});
it('requires full image acknowledgement before saving and advancing a reviewed mask',()=>{
  render(<ExclusionEditor api={{} as ReviewApi} entryId="entry" report={{...report(),purpose:'exclusion_review'}} onSaved={vi.fn()} onSavedNext={vi.fn()}/>);
  fireEvent.change(screen.getByLabelText('Decision'),{target:{value:'reviewed'}});
  const next=screen.getByRole<HTMLButtonElement>('button',{name:'Save and next'});
  expect(next.disabled).toBe(true);
  fireEvent.click(screen.getByLabelText(/I reviewed the full image/));
  expect(next.disabled).toBe(false);
});

it('locks mask controls while the submitted decision is being saved',async()=>{
  const api={createDraft:()=>new Promise(()=>{})} as unknown as ReviewApi;
  render(<ExclusionEditor api={api} entryId="entry" report={{...report(),purpose:'exclusion_review'}} onSaved={vi.fn()} onSavedNext={vi.fn()}/>);
  fireEvent.change(screen.getByLabelText('Decision'),{target:{value:'reviewed'}});
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByText('Save and next'));
  await screen.findByText('Saving…');
  for(const control of [screen.getByLabelText('Decision'),screen.getByRole('checkbox'),screen.getByText('Add rectangle'),screen.getByLabelText('Tool')]){
    expect(control.matches(':disabled')).toBe(true);
  }
  expect(screen.getByRole('application').getAttribute('aria-disabled')).toBe('true');
});
