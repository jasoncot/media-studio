import {afterEach,expect,it,vi} from 'vitest';
import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import GroupCorrections from '../GroupCorrections';
import type {GroupingFaceDTO} from '../../../shared/analysisDtos';
import type {Session} from '../types';
const face:GroupingFaceDTO={embeddingId:'face',entryId:'entry',groupId:'source',groupRevision:3,membershipRevision:2,
  profileRef:null,reviewed:true,box:{x:0,y:0,width:1,height:1},uprightWidth:10,uprightHeight:10,preview:null,suggestion:null};
afterEach(()=>{cleanup();vi.unstubAllGlobals();});
it('loads all group pages and merges by name with both group revisions',async()=>{
  const changed=vi.fn();
  const fetcher=vi.fn().mockImplementation((url:string,init:RequestInit)=>{
    const body=init.method==='POST'?{}:url.includes('after=8')?{items:[{id:'target',seq:9,profileRef:'model-a',revision:5,faces:4}],nextAfter:null}:
      {items:[{id:'earlier',seq:8,profileRef:null,revision:0,faces:1}],nextAfter:8};
    return Promise.resolve(new Response(JSON.stringify(body),{status:200}));
  });
  vi.stubGlobal('fetch',fetcher);
  render(<GroupCorrections face={face} session={{credential:'operator'} as Session} models={[{ref:'model-a',name:'Alex'}]} onChanged={changed}/>);
  fireEvent.click(screen.getByRole('button',{name:'Group corrections'}));
  await screen.findByRole('option',{name:'Alex · 4 faces'});
  fireEvent.change(screen.getByLabelText('Merge with existing group'),{target:{value:'target'}});
  fireEvent.click(screen.getByRole('button',{name:'Merge groups'}));
  await waitFor(()=>expect(changed).toHaveBeenCalledOnce());
  const call=fetcher.mock.calls.find(call=>String(call[0]).endsWith('/source/merge'))!;
  expect(JSON.parse((call[1] as {body:string}).body) as unknown).toEqual({targetGroupId:'target',expectedRevision:3,targetRevision:5});
});
it.each([false,true])('splits one face with its exact membership revision (automatic=%s)',async automatic=>{
  const fetcher=vi.fn().mockImplementation(()=>Promise.resolve(new Response(JSON.stringify({items:[],nextAfter:null}),{status:200})));
  vi.stubGlobal('fetch',fetcher);
  render(<GroupCorrections face={{...face,automatic}} session={{credential:'operator'} as Session} models={[]} onChanged={()=>undefined}/>);
  fireEvent.click(screen.getByRole('button',{name:'Group corrections'}));
  const split=screen.getByRole<HTMLButtonElement>('button',{name:'Move this face to a separate group'});
  await waitFor(()=>expect(split.disabled).toBe(false));fireEvent.click(split);
  await waitFor(()=>expect(fetcher.mock.calls.some(call=>String(call[0]).endsWith('/source/split'))).toBe(true));
  const call=fetcher.mock.calls.find(call=>String(call[0]).endsWith('/source/split'))!;
  expect(JSON.parse((call[1] as {body:string}).body) as unknown).toEqual({expectedRevision:3,faces:[{embeddingId:'face',expectedRevision:2}]});
});
