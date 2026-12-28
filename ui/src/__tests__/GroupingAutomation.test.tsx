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
it('continues through all matching batches and reports progress without asking the user to restart',async()=>{
  const changed=vi.fn();let batches=0;
  const fetcher=vi.fn().mockImplementation((url:string)=>Promise.resolve(new Response(JSON.stringify(url.endsWith('/run')?
    {matched:50,review:50,newGroups:0,unchanged:0,nextAfter:++batches===1?321:null}:{items:[{...policy,active:true}]}),{status:200})));
  vi.stubGlobal('fetch',fetcher);
  render(<GroupingAutomation session={session} onChanged={changed}/>);
  const run=screen.getByRole<HTMLButtonElement>('button',{name:'Apply automatic matches to extracted faces'});
  await waitFor(()=>expect(run.disabled).toBe(false));fireEvent.click(run);
  await screen.findByText('200 faces processed — finished.');
  expect(changed).toHaveBeenCalledOnce();
  const calls=fetcher.mock.calls.filter(call=>String(call[0]).endsWith('/run'));
  expect(calls.map(call=>(JSON.parse((call[1] as {body:string}).body) as {after:number}).after)).toEqual([0,321]);
});
