import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import CropEditor from '../CropEditor';
import { screenToUpright } from '../geometry';
import { report } from './fixtures';
import type { ReviewApi } from '../types';
import ImageWorkspace from '../ImageWorkspace';
import { ReviewApiError } from '../api';
afterEach(cleanup);
describe('crop review corrections', () => {
  it('preserves a stale edit until explicit discard loads the latest review',async()=>{
    const value=report(),saveCrops=vi.fn().mockRejectedValueOnce(new ReviewApiError(409,'review_revision_conflict')).mockResolvedValue({revision:2}),api={saveCrops} as unknown as ReviewApi;
    const view=render(<CropEditor api={api} entryId="entry" report={value} onSaved={()=>{}}/>);
    fireEvent.change(screen.getByLabelText('x for crop 1'),{target:{value:'40'}});
    const latest={...value,review:{id:'review',revision:1,preparedId:'prepared',basisRunId:'run',createdAt:1,crops:[{id:'crop',proposalId:'proposal',box:{x:10,y:10,width:20,height:20},disposition:'accepted' as const,profileRef:null}]}};
    view.rerender(<CropEditor api={api} entryId="entry" report={latest} onSaved={()=>{}}/>);fireEvent.click(screen.getByRole('button',{name:'Save crop review'}));await screen.findByText(/changed elsewhere/);expect(screen.getByLabelText<HTMLInputElement>('x for crop 1').value).toBe('40');
    fireEvent.click(screen.getByRole('button',{name:'Discard local edits'}));expect(screen.getByLabelText<HTMLInputElement>('x for crop 1').value).toBe('10');fireEvent.change(screen.getByLabelText('x for crop 1'),{target:{value:'12'}});fireEvent.click(screen.getByRole('button',{name:'Save crop review'}));await waitFor(()=>expect(saveCrops).toHaveBeenCalledTimes(2));expect(saveCrops.mock.calls[1][1].expectedRevision).toBe(1);
  });
  it('keeps pointer and numeric edits in the same canonical crop draft', async () => {
    const saveCrops=vi.fn().mockResolvedValue({revision:1}),selection=vi.fn();
    render(<CropEditor api={{saveCrops} as unknown as ReviewApi} entryId="entry" report={report()} onActiveRegionChange={selection} onSaved={() => {}} />);
    await waitFor(()=>expect(selection).toHaveBeenCalled());fireEvent.change(screen.getByLabelText('Disposition'),{target:{value:'accepted'}});
    const target=selection.mock.calls.at(-1)![0] as {updateBox:(box:{x:number;y:number;width:number;height:number})=>void};
    act(()=>target.updateBox({x:40,y:30,width:20,height:20}));expect(screen.getByLabelText<HTMLInputElement>('x for crop 1').value).toBe('40');
    fireEvent.click(screen.getByRole('button',{name:'Save crop review'}));await waitFor(()=>expect(saveCrops).toHaveBeenCalled());expect(saveCrops.mock.calls[0][1].changes[0].box).toEqual({x:40,y:30,width:20,height:20});
  });
  it('newProposalsKeepSavedCorrections and adoption uses the new basis without inherited profile labels', async () => {
    const value = report(); value.review = { id:'review',revision:1,preparedId:'prepared',basisRunId:'run',createdAt:1,crops:[{id:'crop',proposalId:'proposal',box:{x:10,y:10,width:20,height:20},disposition:'accepted',profileRef:'profile'}] };
    value.newest = { prepared:{...value.prepared!,id:'new-prepared'},media:[],machine:{...value.machine!,id:'new-run',preparedId:'new-prepared'} };
    const saveCrops = vi.fn().mockResolvedValue({revision:2}); const api = {saveCrops} as unknown as ReviewApi;
    const selected = {entryId:'entry',status:'available' as const,purpose:'crop_review' as const,seq:1,submissionId:'submission',projectId:'project',photographerId:'photographer',displayName:'Fixture',thumbnail:null,reviewState:'reviewed' as const,renderState:'pending' as const,hasNewProposals:true};
    render(<ImageWorkspace api={api} session={{credential:null,login() {},logout() {}}} selected={selected} purpose="crop_review" report={value} onRefresh={() => {}} />);
    expect(screen.getByLabelText<HTMLInputElement>('x for crop 1').value).toBe('10');
    fireEvent.click(screen.getByRole('button',{name:'Review newer proposals'}));
    expect(screen.getByLabelText<HTMLInputElement>('Profile reference (assign explicitly)').value).toBe('');
    fireEvent.change(screen.getByLabelText('Disposition'),{target:{value:'accepted'}});
    fireEvent.click(screen.getByRole('button',{name:'Save crop review'}));
    await waitFor(() => expect(saveCrops).toHaveBeenCalled());
    expect(saveCrops.mock.calls[0][1]).toMatchObject({expectedRevision:1,preparedId:'new-prepared',basisRunId:'new-run',changes:[{regionId:null,profileRef:null}]});
  });
  it('zoomedMirroredCropSavesCanonicalCoordinates and preserves the original revision during polling', async () => {
    const value = report(); value.review = { id:'review',revision:1,preparedId:'prepared',basisRunId:'run',createdAt:1,crops:[{id:'crop',proposalId:'proposal',box:{x:10,y:10,width:20,height:20},disposition:'accepted',profileRef:'profile'}] };
    const saveCrops = vi.fn().mockResolvedValue({revision:2}); const api = {saveCrops} as unknown as ReviewApi;
    const view = render(<CropEditor api={api} entryId="entry" report={value} onSaved={() => {}} />);
    expect(screen.getByLabelText<HTMLInputElement>('x for crop 1').value).toBe('10');
    const point = screenToUpright([-2,0,200,0,2,0,0,0,1],{x:120,y:60}); expect(point).toEqual({x:40,y:30});
    fireEvent.change(screen.getByLabelText('x for crop 1'),{target:{value:String(point.x)}});
    view.rerender(<CropEditor api={api} entryId="entry" report={{...value,review:{...value.review,revision:2}}} onSaved={() => {}} />);
    fireEvent.click(screen.getByRole('button',{name:'Save crop review'}));
    await waitFor(() => expect(saveCrops).toHaveBeenCalled());
    expect(saveCrops.mock.calls[0][1]).toMatchObject({expectedRevision:1,preparedId:'prepared',basisRunId:'run',changes:[{regionId:'crop',box:{x:40,y:10,width:20,height:20},profileRef:'profile'}]});
  });
});
