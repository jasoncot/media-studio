import {afterEach,expect,it,vi} from 'vitest';
import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import RecognitionBackfill from '../RecognitionBackfill';
import type {Session} from '../types';
afterEach(()=>{cleanup();vi.unstubAllGlobals();});
it('starts archive extraction without identifiers and exposes persisted progress and stop',async()=>{
  const status={enabled:false,state:'stopped',checked:0,pass:0,embedded:12,needsReview:2,reasonCode:null,runtime:{available:true,reasonCode:null},jobId:null};
  const fetcher=vi.fn().mockImplementation((url:string,init:RequestInit)=>{
    if(init.method==='POST')Object.assign(status,url.endsWith('/stop')?{enabled:false,state:'stopped'}:{enabled:true,state:'queued',pass:1});
    return Promise.resolve(new Response(JSON.stringify(status),{status:200}));
  });vi.stubGlobal('fetch',fetcher);
  render(<RecognitionBackfill session={{credential:'operator'} as Session}/>);
  const start=await screen.findByRole<HTMLButtonElement>('button',{name:'Process analyzed images'});
  await waitFor(()=>expect(start.disabled).toBe(false));fireEvent.click(start);
  fireEvent.click(await screen.findByRole('button',{name:'Stop recognition pass'}));
  await waitFor(()=>expect(screen.queryByRole('button',{name:'Stop recognition pass'})).toBeNull());
  const posts=fetcher.mock.calls.filter(call=>(call[1] as RequestInit).method==='POST');
  expect(posts).toHaveLength(2);
  expect(JSON.parse((posts[0][1] as RequestInit).body as string)).toEqual({});
  expect(screen.getByText('12 faces extracted · 2 need face review')).toBeTruthy();
});
it('explains when the installed build lacks the recognition runtime',async()=>{
  vi.stubGlobal('fetch',()=>Promise.resolve(new Response(JSON.stringify({enabled:false,state:'stopped',checked:0,pass:0,embedded:0,needsReview:0,
    reasonCode:null,runtime:{available:false,reasonCode:'recognition_model_unavailable'},jobId:null}),{status:200})));
  render(<RecognitionBackfill session={{credential:'operator'} as Session}/>);
  expect((await screen.findByRole<HTMLButtonElement>('button',{name:'Process analyzed images'})).disabled).toBe(true);
  await screen.findByText('This build needs the optional recognition runtime before this pass can start.');
});
