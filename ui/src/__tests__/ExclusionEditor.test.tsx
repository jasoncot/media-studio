import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import ExclusionEditor from '../ExclusionEditor';
import { report } from './fixtures';
import type { ReviewApi } from '../types';
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
describe('exclusion draft saving', () => {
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
