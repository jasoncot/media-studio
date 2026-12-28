import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import CropEditor from '../CropEditor';
import { screenToUpright } from '../geometry';
import { report } from './fixtures';
import type { CropReviewInput } from '../../../shared/analysisDtos';
import type { ReviewApi } from '../types';
import ImageWorkspace from '../ImageWorkspace';
import { ReviewApiError } from '../api';
afterEach(cleanup);
describe('crop review corrections', () => {
  it('lets a grouped face without a saved crop receive a model assignment',async()=>{
    const value=report();value.autoConfirmed=true;value.groupIdentities=[{regionId:'proposal',runId:'run',preparedId:'prepared',groupId:'group',profileRef:null,source:'automatic'}];
    const saveCrops=vi.fn().mockResolvedValue({revision:1});
    const api={saveCrops,models:()=>Promise.resolve({items:[{ref:'model-a',name:'Model A'}],nextAfter:null})} as unknown as ReviewApi;
    render(<CropEditor api={api} mode="assign" entryId="entry" report={value} onSaved={()=>{}}/>);
    const choice=await screen.findByLabelText('Model for face 1');
    await screen.findByRole('option',{name:'Model A'});
    fireEvent.change(choice,{target:{value:'model-a'}});
    fireEvent.click(screen.getByRole('button',{name:'Save assignments'}));
    await waitFor(()=>expect(saveCrops).toHaveBeenCalled());
    expect(saveCrops.mock.calls[0][1].changes[0]).toMatchObject({regionId:null,proposalId:'proposal',disposition:'accepted',profileRef:'model-a'});
  });
  it('discarding a pinned draft loads the newer saved review even if preparation is unchanged',()=>{
    const value=report();value.review={id:'r1',revision:1,preparedId:'prepared',basisRunId:'run',createdAt:1,crops:[{id:'crop',proposalId:'proposal',box:{x:10,y:10,width:20,height:20},disposition:'accepted',profileRef:null}]};
    const selected={entryId:'entry',status:'available' as const,purpose:'crop_review' as const,seq:1,submissionId:'submission',projectId:'project',photographerId:'photographer',displayName:'Fixture',thumbnail:null,reviewState:'reviewed' as const,renderState:'ready' as const,hasNewProposals:false};
    const props={api:{} as ReviewApi,session:{credential:null,login(){},logout() {}, refused: false, refuse() {}},selected,purpose:'crop_review' as const,onRefresh(){}};
    const view=render(<ImageWorkspace {...props} report={value}/>);fireEvent.change(screen.getByLabelText('x for crop 1'),{target:{value:'40'}});
    view.rerender(<ImageWorkspace {...props} report={{...value,review:{...value.review,id:'r2',revision:2,crops:[{...value.review.crops[0],box:{x:12,y:10,width:20,height:20}}]}}}/>);
    fireEvent.click(screen.getByRole('button',{name:'Discard local edits'}));expect(screen.getByLabelText<HTMLInputElement>('x for crop 1').value).toBe('12');
  });

  it('distinguishes incomplete inference from a successful empty proposal set',()=>{
    const value=report();value.machine={...value.machine!,completeness:'incomplete',reasonCodes:['face_failed'],faceRegions:[]};
    const selected={entryId:'entry',status:'available' as const,purpose:'crop_review' as const,seq:1,submissionId:'submission',projectId:'project',photographerId:'photographer',displayName:'Fixture',thumbnail:null,reviewState:'pending' as const,renderState:'pending' as const,hasNewProposals:false};
    render(<ImageWorkspace api={{} as ReviewApi} session={{credential:null,login(){},logout() {}, refused: false, refuse() {}}} selected={selected} purpose="crop_review" report={value} onRefresh={()=>{}}/>);
    expect(screen.getByText(/Automatic proposals incomplete/)).toBeTruthy();expect(screen.getByText(/face_failed/)).toBeTruthy();expect(screen.getByRole('button',{name:'Add manual crop'})).toBeTruthy();
  });

  it('keeps the whole dirty crop basis when background reprocessing changes preparation',async()=>{
    const value=report(),saveCrops=vi.fn().mockResolvedValue({revision:1}),api={saveCrops} as unknown as ReviewApi;
    const selected={entryId:'entry',status:'available' as const,purpose:'crop_review' as const,seq:1,submissionId:'submission',projectId:'project',photographerId:'photographer',displayName:'Fixture',thumbnail:null,reviewState:'pending' as const,renderState:'pending' as const,hasNewProposals:false};
    const props={api,session:{credential:null,login(){},logout() {}, refused: false, refuse() {}},selected,purpose:'crop_review' as const,onRefresh(){}};
    const view=render(<ImageWorkspace {...props} report={value}/>);fireEvent.click(screen.getByRole('button',{name:'Add manual crop'}));fireEvent.change(screen.getByLabelText('x for crop 2'),{target:{value:'17'}});
    view.rerender(<ImageWorkspace {...props} report={{...value,prepared:{...value.prepared!,id:'p2'},machine:{...value.machine!,id:'run2',preparedId:'p2'}}}/>);
    expect(screen.getByLabelText<HTMLInputElement>('x for crop 2').value).toBe('17');fireEvent.click(screen.getByRole('button',{name:'Save crop review'}));await waitFor(()=>expect(saveCrops).toHaveBeenCalled());expect(saveCrops.mock.calls[0][1]).toMatchObject({preparedId:'prepared',basisRunId:'run'});
  });

  it.each(['later_failure','lost_first_response'] as const)('resumes a multi-request save with its original request keys: %s',async mode=>{
    const saveCrops=vi.fn(),onSavedNext=vi.fn();
    if(mode==='later_failure')saveCrops.mockResolvedValueOnce({revision:1}).mockRejectedValueOnce(new Error('network')).mockResolvedValueOnce({revision:2});
    else saveCrops.mockRejectedValueOnce(new Error('lost response')).mockResolvedValueOnce({revision:1}).mockResolvedValueOnce({revision:2});
    render(<CropEditor api={{saveCrops} as unknown as ReviewApi} entryId="entry" report={report()} onSavedNext={onSavedNext} onSaved={()=>{}}/>);
    for(let index=0;index<33;index++)fireEvent.click(screen.getByRole('button',{name:'Add manual crop'}));
    fireEvent.click(screen.getByRole('button',{name:'Save and next'}));await screen.findByText(/Could not save crop review/);expect(onSavedNext).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button',{name:'Save and next'}));await waitFor(()=>expect(saveCrops).toHaveBeenCalledTimes(3));
    await waitFor(()=>expect(onSavedNext).toHaveBeenCalledTimes(1));
    const expected=mode==='later_failure'?[0,1,1]:[0,0,1];expect(saveCrops.mock.calls.map(call=>(call[1] as CropReviewInput).expectedRevision)).toEqual(expected);
    const pair=mode==='later_failure'?[1,2]:[0,1];expect(saveCrops.mock.calls[pair[0]][1]).toEqual(saveCrops.mock.calls[pair[1]][1]);
    expect(saveCrops.mock.calls[pair[0]][3]).toEqual(saveCrops.mock.calls[pair[1]][3]);expect(saveCrops.mock.calls[pair[0]][3]).toEqual(expect.any(String));
    expect(saveCrops.mock.calls[2][1].changes).toHaveLength(1);
  });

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
    render(<ImageWorkspace api={api} session={{credential:null,login() {},logout() {}, refused: false, refuse() {}}} selected={selected} purpose="crop_review" report={value} onRefresh={() => {}} />);
    expect(screen.getByLabelText<HTMLInputElement>('x for crop 1').value).toBe('10');
    fireEvent.click(screen.getByRole('button',{name:'Review newer proposals'}));
    expect(screen.getByLabelText<HTMLInputElement>('Model for crop 1').value).toBe('');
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

it('saves a no-face decision and stays on the photo until the write succeeds', async () => {
  const value = report();
  const machine = value.machine;
  if (!machine || 'personRegions' in machine) throw new Error('missing crop proposals');
  value.machine = {...machine,completeness:'incomplete',reasonCodes:['face_failed'],faceRegions:[]};
  const saveCrops = vi.fn().mockRejectedValueOnce(new Error('connection lost')).mockResolvedValueOnce({revision:1});
  const onSavedNext = vi.fn();
  render(<CropEditor api={{saveCrops} as unknown as ReviewApi} mode="confirm" previewUrl="blob:preview" hasNext
    entryId="entry" report={value} onSaved={vi.fn()} onSavedNext={onSavedNext}/>);
  fireEvent.click(screen.getByRole('button',{name:'No faces & next'}));
  await screen.findByText(/Could not save crop review/);
  expect(onSavedNext).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:'Retry confirmation'}));
  await waitFor(()=>expect(onSavedNext).toHaveBeenCalledTimes(1));
  expect(saveCrops.mock.calls[0][1]).toMatchObject({expectedRevision:0,changes:[]});
  expect(saveCrops.mock.calls[0][3]).toBe(saveCrops.mock.calls[1][3]);
});

it('lets an auto-confirmed zero-face image advance without writing a crop review', () => {
  const value = report();
  const machine = value.machine;
  if (!machine || 'personRegions' in machine) throw new Error('missing crop proposals');
  value.machine = { ...machine, faceRegions: [] };
  value.autoConfirmed = true;
  const saveCrops = vi.fn(), onSkip = vi.fn();
  render(<CropEditor api={{ saveCrops } as unknown as ReviewApi} mode="confirm" previewUrl="blob:preview" hasNext
    entryId="entry" report={value} onSaved={vi.fn()} onSkip={onSkip}/>);
  expect(screen.getByText(/auto-confirmed and remains available/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'No faces & next' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Next image' }));
  expect(onSkip).toHaveBeenCalledOnce();
  expect(saveCrops).not.toHaveBeenCalled();
});

it('shows detector confidence and flags an original box clipped by the frame', () => {
  const value = report();
  const machine = value.machine;
  if (!machine || 'personRegions' in machine) throw new Error('missing crop proposals');
  value.machine = { ...machine, faceRegions: [{ ...machine.faceRegions[0], score: 0.62, box: { x: 0, y: 20, width: 20, height: 20 } }] };
  render(<CropEditor api={{} as ReviewApi} mode="confirm" entryId="entry" report={value} onSaved={vi.fn()}/>);
  expect(screen.getByText(/Detector confidence: 62% · Original box touches image edge/)).toBeTruthy();
  expect(screen.getByText(/does not measure how closely the original box fits/)).toBeTruthy();
});
