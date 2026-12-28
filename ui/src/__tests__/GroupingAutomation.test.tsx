import {afterEach,expect,it,vi} from 'vitest';
import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import GroupingAutomation from '../GroupingAutomation';
import type {Session} from '../types';
const session={credential:'operator'} as Session;
const policy={id:'policy',revision:0,active:false,current:true,report:{passed:true,
  counts:{samples:1000,matched:900,falseAssociations:0},bounds:{falseAssociation:.004,missedMatch:.01,manualReview:.1}}};
afterEach(()=>{cleanup();vi.unstubAllGlobals();});
it('requires operator validation evidence before approving a measured policy',async()=>{
  const fetcher=vi.fn().mockImplementation(()=>Promise.resolve(new Response(JSON.stringify({items:[policy]}),{status:200})));
  vi.stubGlobal('fetch',fetcher);
  render(<GroupingAutomation session={session} onChanged={()=>undefined}/>);
  const enable=await screen.findByRole<HTMLButtonElement>('button',{name:'Enable validated policy'});
  expect(enable.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText('Validation evidence'),{target:{value:'Reviewed holdout archive sample'}});
  expect(enable.disabled).toBe(true);
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(enable);
  await waitFor(()=>expect(fetcher.mock.calls.some(call=>String(call[0]).endsWith('/policy/approve'))).toBe(true));
  const call=fetcher.mock.calls.find(call=>String(call[0]).endsWith('/policy/approve'))!;
  expect(JSON.parse((call[1] as {body:string}).body) as unknown).toEqual({expectedRevision:0,evidence:'Reviewed holdout archive sample'});
});
it('starts one persistent background run and reports the progress saved by the server',async()=>{
  const changed=vi.fn();let started=false;
  const job={id:'job',pass:1,state:'complete',counts:{matched:100,review:100,newGroups:0,unchanged:0},reasonCode:null};
  const fetcher=vi.fn().mockImplementation((url:string,init:RequestInit)=>{
    if(init.method==='POST')started=true;
    return Promise.resolve(new Response(JSON.stringify(url.endsWith('/jobs')?{job:started?job:null}:{items:[{...policy,active:true}]}),{status:200}));
  });
  vi.stubGlobal('fetch',fetcher);
  render(<GroupingAutomation session={session} onChanged={changed}/>);
  const run=screen.getByRole<HTMLButtonElement>('button',{name:'Apply automatic matches to extracted faces'});
  await waitFor(()=>expect(run.disabled).toBe(false));fireEvent.click(run);
  await screen.findByText('Pass 1 · 200 faces processed — finished.');
  await waitFor(()=>expect(changed).toHaveBeenCalledOnce());
  expect(fetcher.mock.calls.filter(call=>String(call[0]).endsWith('/jobs')&&(call[1] as RequestInit).method==='POST')).toHaveLength(1);
});
