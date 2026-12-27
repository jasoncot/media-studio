import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import PairReview from '../PairReview';
import type { ReviewApi, Session } from '../types';
import type { GroupingPairCandidate } from '../../../shared/analysisDtos';

vi.mock('../usePrivateMedia', () => ({ usePrivateMedia: () => ({ url:'blob:synthetic-face', state:'ready', error:null }) }));
afterEach(cleanup);
it('records a same-person answer without asking for model names', async () => {
  const ref = { id:'media', entryId:'entry', purpose:'crop_review' as const, generation:1, kind:'preview' as const, bytes:100, mime:'image/webp' as const, width:100, height:100, reviewRevision:null };
  const face = { entryId:'entry', regionId:'face-a', reviewId:'review', cropId:'crop-a', grantId:'grant', preview:ref };
  const candidate: GroupingPairCandidate = { first:face, second:{...face,regionId:'face-b',cropId:'crop-b'} };
  const nextGroupingPair = vi.fn().mockResolvedValueOnce({pair:candidate}).mockResolvedValueOnce({pair:null});
  const recordGroupingPair = vi.fn().mockResolvedValue({id:'answer'});
  render(<PairReview api={{batches:vi.fn().mockResolvedValue({items:[],nextAfter:null}),nextGroupingPair,recordGroupingPair} as unknown as ReviewApi}
    session={{credential:null,refused:false,login(){},logout(){},refuse(){}} as Session} onClose={vi.fn()}/>);
  const images = await screen.findAllByRole('img',{name:'Face to compare'});
  expect(screen.getByRole<HTMLButtonElement>('button',{name:'Same person'}).disabled).toBe(true);
  fireEvent.load(images[0]);
  expect(screen.getByRole<HTMLButtonElement>('button',{name:'Same person'}).disabled).toBe(true);
  fireEvent.load(images[1]);
  fireEvent.click(screen.getByRole('button',{name:'Same person'}));
  await waitFor(()=>expect(recordGroupingPair).toHaveBeenCalledWith(
    {entryId:'entry',regionId:'face-a',reviewId:'review',cropId:'crop-a',grantId:'grant'},
    {entryId:'entry',regionId:'face-b',reviewId:'review',cropId:'crop-b',grantId:'grant'},'same',expect.any(String)
  ));
  expect(screen.queryByText(/Model name/)).toBeNull();
});

it('requires an all-visible permission attestation before granting a submission', async () => {
  const grantGroupingSubmission = vi.fn().mockResolvedValue({granted:2});
  render(<PairReview api={{batches:vi.fn().mockResolvedValue({items:[],nextAfter:null}),nextGroupingPair:vi.fn().mockResolvedValue({pair:null}),grantGroupingSubmission} as unknown as ReviewApi}
    session={{credential:null,refused:false,login(){},logout(){},refuse(){}} as Session} submissionId="submission" onClose={vi.fn()}/>);
  await screen.findByText(/No eligible confirmed face pairs/);
  fireEvent.change(screen.getByLabelText('Grouping permission evidence'),{target:{value:'participant releases'}});
  expect(screen.getByRole<HTMLButtonElement>('button',{name:'Record grouping permission'}).disabled).toBe(true);
  fireEvent.click(screen.getByRole('checkbox',{name:/every visible person/}));
  fireEvent.click(screen.getByRole('button',{name:'Record grouping permission'}));
  await waitFor(()=>expect(grantGroupingSubmission).toHaveBeenCalledWith('submission','participant releases',expect.any(String)));
});

it('keeps permission recording available while face pairs are being reviewed', async () => {
  const ref = { id:'media', entryId:'entry', purpose:'crop_review' as const, generation:1, kind:'preview' as const, bytes:100, mime:'image/webp' as const, width:100, height:100, reviewRevision:null };
  const face = { entryId:'entry', regionId:'face-a', reviewId:'review', cropId:'crop-a', grantId:'grant', preview:ref };
  render(<PairReview api={{batches:vi.fn().mockResolvedValue({items:[],nextAfter:null}),nextGroupingPair:vi.fn().mockResolvedValue({pair:{first:face,second:{...face,regionId:'face-b',cropId:'crop-b'}}})} as unknown as ReviewApi}
    session={{credential:null,refused:false,login(){},logout(){},refuse(){}} as Session} submissionId="submission" onClose={vi.fn()}/>);
  await screen.findByRole('button',{name:'Same person'});
  expect(screen.getByLabelText('Grouping permission evidence')).toBeTruthy();
});

it('can search again after a sample has no available pair', async () => {
  const ref = { id:'media', entryId:'entry', purpose:'crop_review' as const, generation:1, kind:'preview' as const, bytes:100, mime:'image/webp' as const, width:100, height:100, reviewRevision:null };
  const face = { entryId:'entry', regionId:'face-a', reviewId:'review', cropId:'crop-a', grantId:'grant', preview:ref };
  const nextGroupingPair = vi.fn().mockResolvedValueOnce({pair:null}).mockResolvedValueOnce({pair:{first:face,second:{...face,regionId:'face-b',cropId:'crop-b'}}});
  render(<PairReview api={{batches:vi.fn().mockResolvedValue({items:[],nextAfter:null}),nextGroupingPair} as unknown as ReviewApi}
    session={{credential:null,refused:false,login(){},logout(){},refuse(){}} as Session} onClose={vi.fn()}/>);
  fireEvent.click(await screen.findByRole('button',{name:'Find another pair'}));
  await screen.findByRole('button',{name:'Same person'});
  expect(nextGroupingPair).toHaveBeenCalledTimes(2);
});

it('holds pair answers while a submission permission request is in flight', async () => {
  const ref = { id:'media', entryId:'entry', purpose:'crop_review' as const, generation:1, kind:'crop_preview' as const, bytes:100, mime:'image/webp' as const, width:100, height:100, reviewRevision:1 };
  const face = { entryId:'entry', regionId:'face-a', reviewId:'review', cropId:'crop-a', grantId:'grant', preview:ref };
  let finish!: (value:{granted:number}) => void;
  const grantGroupingSubmission = vi.fn().mockReturnValue(new Promise<{granted:number}>(resolve => { finish = resolve; }));
  const recordGroupingPair = vi.fn();
  render(<PairReview api={{batches:vi.fn().mockResolvedValue({items:[],nextAfter:null}),nextGroupingPair:vi.fn().mockResolvedValue({pair:{first:face,second:{...face,regionId:'face-b',cropId:'crop-b'}}}),grantGroupingSubmission,recordGroupingPair} as unknown as ReviewApi}
    session={{credential:null,refused:false,login(){},logout(){},refuse(){}} as Session} submissionId="submission" onClose={vi.fn()}/>);
  for (const image of await screen.findAllByRole('img',{name:'Face to compare'})) fireEvent.load(image);
  fireEvent.change(screen.getByLabelText('Grouping permission evidence'),{target:{value:'release'}});
  fireEvent.click(screen.getByRole('checkbox',{name:/every visible person/}));
  fireEvent.click(screen.getByRole('button',{name:'Record grouping permission'}));
  expect(screen.getByRole<HTMLButtonElement>('button',{name:'Same person'}).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button',{name:'Same person'}));
  expect(recordGroupingPair).not.toHaveBeenCalled();
  finish({granted:2});
  await screen.findByText(/Grouping permission recorded for 2 images/);
});
