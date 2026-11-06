import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import CropEditor from '../CropEditor';
import { screenToUpright } from '../geometry';
import { report } from './fixtures';
import type { ReviewApi } from '../types';
import ImageWorkspace from '../ImageWorkspace';
afterEach(cleanup);
describe('crop review corrections', () => {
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
