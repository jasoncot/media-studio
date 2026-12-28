import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import GroupReview from '../GroupReview';
import type { ReviewApi, Session } from '../types';
import type { GroupingFaceDTO } from '../../../shared/analysisDtos';

vi.mock('../usePrivateMedia',()=>({usePrivateMedia:()=>({url:'blob:synthetic',state:'ready',error:null})}));
afterEach(()=>{cleanup();vi.unstubAllGlobals();});
const face:GroupingFaceDTO={embeddingId:'face',entryId:'entry',groupId:'group',profileRef:null,reviewed:false,
  membershipRevision:0,groupRevision:0,box:{x:1,y:1,width:5,height:5},uprightWidth:10,uprightHeight:10,preview:null,
  suggestion:{id:'suggestion',groupId:'other-group',profileRef:'model-a',score:.99,
    reference:{box:{x:1,y:1,width:5,height:5},uprightWidth:10,uprightHeight:10,preview:null}}};
const api={models:vi.fn().mockResolvedValue({items:[{ref:'model-a',name:'Alex'}],nextAfter:null})} as unknown as ReviewApi;
const session={credential:'operator',refused:false,login(){},logout(){},refuse(){}} as Session;

it('requires both previews to load and retries a failed membership decision with the same key',async()=>{
  let fail=true;
  const fetcher=vi.fn().mockImplementation((_url:string,init:RequestInit)=>{
    if(init.method==='POST'&&fail){fail=false;return Promise.resolve(new Response('{}',{status:503}));}
    return Promise.resolve(new Response(JSON.stringify(init.method==='POST'?{revision:1}:{items:[face],nextAfter:null,automationEnabled:false}),{status:200}));
  });
  vi.stubGlobal('fetch',fetcher);
  const view=render(<GroupReview api={api} session={session} onClose={()=>undefined}/>);
  const accept=await screen.findByRole<HTMLButtonElement>('button',{name:'Same person — join group'});
  expect(accept.disabled).toBe(true);
  const previews=view.container.querySelectorAll('image');
  fireEvent.load(previews[0]);expect(accept.disabled).toBe(true);
  fireEvent.load(previews[1]);await waitFor(()=>expect(accept.disabled).toBe(false));fireEvent.click(accept);
  fireEvent.click(await screen.findByRole('button',{name:'Retry decision'}));
  await waitFor(()=>expect(fetcher.mock.calls.filter(call=>(call[1] as RequestInit).method==='POST')).toHaveLength(2));
  const calls=fetcher.mock.calls.filter(call=>(call[1] as RequestInit).method==='POST');
  expect((calls[0][1] as RequestInit).body).toBe(JSON.stringify({expectedRevision:0,proposalId:'suggestion',decision:'accept'}));
  expect((calls[0][1] as RequestInit).headers).toEqual((calls[1][1] as RequestInit).headers);
});

it('lets operators select an existing model by name for a group',async()=>{
  const fetcher=vi.fn().mockResolvedValue(new Response(JSON.stringify({items:[face],nextAfter:null,automationEnabled:false}),{status:200}));
  // Return a fresh response for every request.
  fetcher.mockImplementation(()=>Promise.resolve(new Response(JSON.stringify({items:[face],nextAfter:null,automationEnabled:false}),{status:200})));
  vi.stubGlobal('fetch',fetcher);
  const view=render(<GroupReview api={api} session={session} onClose={()=>undefined}/>);
  await screen.findByRole('option',{name:'Alex'});
  fireEvent.load(view.container.querySelector('image')!);
  fireEvent.change(screen.getByLabelText('Group model'),{target:{value:'model-a'}});
  const assign=screen.getByRole<HTMLButtonElement>('button',{name:'Assign model to group'});
  await waitFor(()=>expect(assign.disabled).toBe(false));fireEvent.click(assign);
  await waitFor(()=>expect(fetcher.mock.calls.some(call=>call[0]==='/api/v1/analysis/grouping/groups/group/label')).toBe(true));
});
it('remounts previews after refresh so their readiness can be established again',async()=>{
  vi.stubGlobal('fetch',vi.fn().mockImplementation(()=>Promise.resolve(new Response(JSON.stringify({items:[face],nextAfter:null,automationEnabled:false}),{status:200}))));
  const view=render(<GroupReview api={api} session={session} onClose={()=>undefined}/>);
  await screen.findByRole('button',{name:'Same person — join group'});
  const first=view.container.querySelector('image');
  fireEvent.click(screen.getByRole('button',{name:'Refresh groups'}));
  await waitFor(()=>expect(view.container.querySelector('image')).not.toBe(first));
});
it('keeps correction controls available for provisional automatic matches',async()=>{
  vi.stubGlobal('fetch',vi.fn().mockImplementation(()=>Promise.resolve(new Response(JSON.stringify({items:[{...face,automatic:true,profileRef:'model-a'}],nextAfter:null,automationEnabled:true}),{status:200}))));
  render(<GroupReview api={api} session={session} onClose={()=>undefined}/>);
  await screen.findByText('Automatic match — awaiting confirmation');
  expect(screen.getByRole('button',{name:'Undo group match'})).toBeTruthy();
  expect(screen.getByRole('button',{name:'Same person — join group'})).toBeTruthy();
  expect(screen.getByRole('button',{name:'Different people'})).toBeTruthy();
});

it('requires seed confirmation before an automatic member can name its group',async()=>{
  vi.stubGlobal('fetch',()=>Promise.resolve(new Response(JSON.stringify({items:[{...face,automatic:true,canLabel:false}],nextAfter:null,automationEnabled:true}),{status:200})));
  const view=render(<GroupReview api={api} session={session} onClose={()=>undefined}/>);
  await screen.findByRole('option',{name:'Alex'});fireEvent.load(view.container.querySelector('image')!);
  fireEvent.change(screen.getByLabelText('Group model'),{target:{value:'model-a'}});
  expect(screen.getByRole<HTMLButtonElement>('button',{name:'Assign model to group'}).disabled).toBe(true);
});
