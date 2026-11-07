import {afterEach,describe,expect,it,vi} from 'vitest';
import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import RunPanel from '../RunPanel';
import type {ReviewApi} from '../types';
afterEach(cleanup);
describe('existing purpose authorizations',()=>{
  it('loads and explicitly selects existing scoped grants after reload',async()=>{
    const grants=vi.fn((submissionId:string)=>Promise.resolve({items:submissionId==='submission-A'?[{grantId:'grant-A',seq:1,submissionId,revision:2,evidenceRef:'fixture',materialKind:'synthetic',expiresAt:null,createdAt:1,status:'active',totalEntryCount:2,scope:[{purpose:'crop_review',entryCount:2},{purpose:'exclusion_review',entryCount:1}]}]:[],nextAfter:null}));
    const revoke=vi.fn().mockResolvedValue({}),api={grants,revoke} as unknown as ReviewApi;
    const selected={entryId:'entry',status:'available' as const,purpose:'crop_review' as const,seq:1,submissionId:'submission-A',projectId:'project',photographerId:'photographer',displayName:'Fixture',thumbnail:null,reviewState:'pending' as const,renderState:'none' as const,hasNewProposals:false};
    const props={api,purposes:['crop_review' as const],onStarted(){}};
    const view=render(<RunPanel {...props} selected={selected}/>);
    await screen.findByRole('option',{name:/grant-A/});fireEvent.change(screen.getByLabelText('Existing authorization'),{target:{value:'grant-A'}});
    expect(screen.getByText(/Submission: submission-A/)).toBeTruthy();expect(screen.getByText(/crop_review: 2 entries/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button',{name:'Revoke selected purposes'}));await waitFor(()=>expect(revoke).toHaveBeenCalled());expect(revoke.mock.calls[0].slice(0,2)).toEqual(['grant-A',{expectedRevision:2,purposes:['crop_review'],entryIds:null}]);
    view.rerender(<RunPanel {...props} selected={{...selected,submissionId:'submission-B'}}/>);expect(screen.getByRole<HTMLButtonElement>('button',{name:'Revoke selected purposes'}).disabled).toBe(true);
  });
});
