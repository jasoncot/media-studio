import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import App from '../App';
import BatchManagement from '../batches/BatchManagement';
import { useSession } from '../useSession';
import { SessionProvider } from '../useSession';
import { report } from './fixtures';
afterEach(() => {
  vi.useRealTimers();
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const selected = {
  entryId: 'entry',
  status: 'available',
  purpose: 'crop_review',
  seq: 1,
  submissionId: 'submission',
  projectId: 'project',
  photographerId: 'photographer',
  displayName: 'Fixture',
  thumbnail: null,
  reviewState: 'pending',
  renderState: 'none',
  hasNewProposals: false
};
const json = (value: unknown): Response =>
  new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });
async function open(): Promise<void> {
  render(
    <SessionProvider>
      <App />
    </SessionProvider>
  );
  fireEvent.change(screen.getByLabelText('Operator credential'), { target: { value: 'fixture-only' } });
  fireEvent.click(screen.getByRole('button', { name: 'Open review workspace' }));
  fireEvent.click(await screen.findByRole('button', { name: /Fixture/ }));
  await screen.findByLabelText('x for crop 1');
}
describe('live review status', () => {
  it('opens pair review from the review workspace', async () => {
    vi.stubGlobal('fetch', vi.fn((path: string) => Promise.resolve(json(path.includes('/grouping/pairs/next') ? { pair: null } : { items: [], nextAfter: null }))));
    render(<SessionProvider><App/></SessionProvider>);
    fireEvent.change(screen.getByLabelText('Operator credential'), { target: { value: 'fixture-only' } });
    fireEvent.click(screen.getByRole('button', { name: 'Open review workspace' }));
    fireEvent.click(screen.getByRole('button', { name: 'Compare faces' }));
    expect(await screen.findByText(/No eligible confirmed face pairs/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Back to images' }));
    expect(screen.getByRole('heading', { name: 'Collection' })).toBeTruthy();
  });
  it('closes and resets pair permission when the submission filter changes', async () => {
    const first='10000000-0000-4000-8000-000000000001', second='20000000-0000-4000-8000-000000000002';
    vi.stubGlobal('fetch', vi.fn((path: string) => Promise.resolve(json(path.includes('/api/v1/batches?') ? {items:[{submissionId:first,name:'Batch A',project:{name:'P'},photographer:{name:'A'}},{submissionId:second,name:'Batch B',project:{name:'P'},photographer:{name:'B'}}],nextAfter:null} : path.includes('/grouping/pairs/next') ? {pair:null} : {items:[],nextAfter:null}))));
    render(<SessionProvider><App/></SessionProvider>);
    fireEvent.change(screen.getByLabelText('Operator credential'), {target:{value:'fixture-only'}});
    fireEvent.click(screen.getByRole('button',{name:'Open review workspace'}));
    fireEvent.click(screen.getByRole('button',{name:'Compare faces'}));
    fireEvent.change(await screen.findByLabelText('Submission'),{target:{value:first}});
    expect(await screen.findByText(/Record grouping permission for selected submission/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Grouping permission evidence'), {target:{value:'release A'}});
    fireEvent.click(screen.getByRole('button',{name:'Back to images'}));
    fireEvent.click(screen.getByRole('button',{name:'Compare faces'}));
    fireEvent.change(await screen.findByLabelText('Submission'),{target:{value:second}});
    expect(screen.getByLabelText<HTMLInputElement>('Grouping permission evidence').value).toBe('');
    expect(await screen.findByText(/Record grouping permission for selected submission/)).toBeTruthy();
  });
  it('polls a queued job until its failure outcome is visible', async () => {
    let jobReads = 0;
    const makeJob = (state: string) => ({
      id: 'job',
      state,
      counts: { entries: 1, failed: state === 'completed_with_issues' ? 1 : 0 },
      reasonCode: null,
      outcomes: [
        {
          entryId: 'entry',
          ordinal: 1,
          state: state === 'completed_with_issues' ? 'failed' : 'queued',
          prepared: true,
          completeness: null,
          reasonCodes: state === 'completed_with_issues' ? ['face_failed'] : []
        }
      ],
      nextOutcomeAfter: null
    });
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    vi.stubGlobal(
      'fetch',
      vi.fn((path: string) =>
        Promise.resolve().then(() => {
          if (path.includes('analysis/entries?')) return json({ items: [selected], nextAfter: null });
          if (path.includes('analysis/entries/entry')) return json(report());
          if (path.includes('submissions/submission/analysis')) return json({ job: makeJob('queued') });
          if (path.includes('analysis/jobs/job'))
            return json({ job: makeJob(++jobReads === 1 ? 'queued' : 'completed_with_issues') });
          return json({ items: [], nextAfter: null });
        })
      )
    );
    function Management() {
      const session = useSession();
      return session.credential ? (
        <BatchManagement submissionId="submission" />
      ) : (
        <button onClick={() => session.login('test')}>Login</button>
      );
    }
    render(
      <SessionProvider>
        <Management />
      </SessionProvider>
    );
    fireEvent.click(screen.getByText('Login'));
    await screen.findByRole('option', { name: 'Fixture' });
    fireEvent.change(screen.getByLabelText('Individual image'), { target: { value: 'entry' } });
    vi.useFakeTimers();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Start analysis' }));
      await Promise.resolve();
    });
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(screen.getByText(/completed_with_issues/)).toBeTruthy();
    expect(screen.getByText(/face_failed/)).toBeTruthy();
  });

  it('preserves a local crop through a transient report polling failure', async () => {
    let reads = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn((path: string) =>
        Promise.resolve().then(() => {
          if (path.includes('analysis/entries?')) return json({ items: [selected], nextAfter: null });
          if (path.includes('analysis/entries/entry')) {
            if (++reads > 1) throw new Error('temporary network failure');
            return json(report());
          }
          return json({ items: [], nextAfter: null });
        })
      )
    );
    await open();
    fireEvent.change(screen.getByLabelText('x for crop 1'), { target: { value: '17' } });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh proposals' }));
    await waitFor(() => expect(reads).toBe(2));
    expect(screen.getByLabelText<HTMLInputElement>('x for crop 1').value).toBe('17');
    expect(screen.getByText(/Could not refresh/)).toBeTruthy();
  });
});

it('defaults to ready, explains empty results and lets the operator browse all', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn((path: string) =>
      Promise.resolve(json({ items: path.includes('queue=all') ? [selected] : [], nextAfter: null }))
    )
  );
  render(
    <SessionProvider>
      <App />
    </SessionProvider>
  );
  fireEvent.change(screen.getByLabelText('Operator credential'), { target: { value: 'test' } });
  fireEvent.click(screen.getByText('Open review workspace'));
  expect(screen.getByLabelText<HTMLSelectElement>('Image status').value).toBe('ready');
  fireEvent.click(await screen.findByText('Show all images'));
  await screen.findByText('Fixture');
});
it('advances across pages and cancels thumbnail reads on a purpose change', async () => {
  const signals: AbortSignal[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((path: string, options: RequestInit) => {
      if (path.includes('/media/')) {
        signals.push(options.signal!);
        return new Promise(() => {});
      }
      if (path.includes('entries?')) {
        const second = path.includes('after=1');
        const item = second
          ? { ...selected, entryId: 'other', displayName: 'Other' }
          : { ...selected, thumbnail: { entryId: 'entry', purpose: 'crop_review', id: 'thumb' } };
        return Promise.resolve(
          json({ items: path.includes('exclusion_review') ? [] : [item], nextAfter: second ? null : 1 })
        );
      }
      return Promise.resolve(json(path.includes('entries/') ? report() : { items: [], nextAfter: null }));
    })
  );
  await open();
  fireEvent.click(screen.getByText('Next'));
  await screen.findByRole('heading', { name: 'Other' });
  fireEvent.click(screen.getByText('Previous'));
  await screen.findByRole('heading', { name: 'Fixture' });
  fireEvent.change(screen.getByLabelText('Purpose'), { target: { value: 'exclusion_review' } });
  await waitFor(() => expect(signals.at(-1)?.aborted).toBe(true));
  expect(screen.queryByText('Fixture')).toBeNull();
});
it('keeps the next entry reachable after saving the current ready image', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn((path: string) =>
      Promise.resolve(
        json(
          path.includes('entries?')
            ? { items: [selected, { ...selected, entryId: 'second', displayName: 'Second', seq: 2 }], nextAfter: null }
            : path.includes('crop-review')
              ? { revision: 1 }
              : path.includes('entries/')
                ? report()
                : { items: [], nextAfter: null }
        )
      )
    )
  );
  await open();
  fireEvent.change(screen.getByLabelText('x for crop 1'), { target: { value: '19' } });
  fireEvent.click(screen.getByText('Save crop review'));
  await waitFor(() => expect(screen.queryByRole('button', { name: /Fixture/ })).toBeNull());
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Next' }).disabled).toBe(false);
});
it('drops stale private rows on authorization denial', async () => {
  let revoked = false;
  vi.stubGlobal(
    'fetch',
    vi.fn((path: string) =>
      Promise.resolve(
        json(
          path.includes('entries?')
            ? { items: revoked ? [] : [selected], nextAfter: null }
            : path.includes('entries/')
              ? revoked
                ? { entryId: 'entry', status: 'denied', reasonCode: 'purpose_not_authorized' }
                : report()
              : { items: [], nextAfter: null }
        )
      )
    )
  );
  await open();
  revoked = true;
  fireEvent.click(screen.getByText('Refresh proposals'));
  await screen.findByText(/not available for this review purpose/);
  await waitFor(() => expect(screen.queryByText('Fixture')).toBeNull());
});
it('shows the basename for nested files and preserves the full accessible path', async () => {
  const displayName = 'folder/subfolder/portrait.jpg';
  vi.stubGlobal(
    'fetch',
    vi.fn((path: string) => Promise.resolve(json(path.includes('entries?') ? { items: [{ ...selected, displayName }], nextAfter: null } : report())))
  );
  render(
    <SessionProvider>
      <App />
    </SessionProvider>
  );
  fireEvent.change(screen.getByLabelText('Operator credential'), { target: { value: 'test' } });
  fireEvent.click(screen.getByText('Open review workspace'));
  const row = await screen.findByRole('button', { name: /folder\/subfolder\/portrait.jpg/ });
  expect(row.title).toBe(displayName);
  expect(row.querySelector('.filename')?.textContent).toBe('portrait.jpg');
});

it('ignores an old Save and next completion after switching purposes', async () => {
  let finish!: (value: Response) => void;
  const write = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  const requests: string[] = [];
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  vi.stubGlobal(
    'fetch',
    vi.fn((path: string) => {
      requests.push(path);
      if (path.endsWith('crop-review')) return write;
    if (path.includes('/media/')) return Promise.resolve(new Response(new Blob(['preview'])));
      if (path.includes('entries?'))
        return Promise.resolve(
          json(path.includes('exclusion_review') ? { items: [], nextAfter: null } : { items: [selected], nextAfter: 1 })
        );
      return Promise.resolve(json({...report(),media:[{id:'preview',entryId:'entry',purpose:'crop_review',kind:'preview'}]}));
    })
  );
  URL.createObjectURL = vi.fn(()=>'blob:preview');URL.revokeObjectURL = vi.fn();
  await open();
  await screen.findByAltText('Normalized image preview');
  fireEvent.change(screen.getByLabelText('x for crop 1'), { target: { value: '19' } });
  fireEvent.click(screen.getByText('Confirm & next'));
  await screen.findByText('Saving…');
  fireEvent.change(screen.getByLabelText('Purpose'), { target: { value: 'exclusion_review' } });
  await screen.findByText('Show all images');
  await act(async () => {
    finish(json({ revision: 1 }));
    await write;
  });
  expect(requests.some((path) => path.includes('after=1'))).toBe(false);
  expect(screen.queryByText('Fixture')).toBeNull();
});

it('removes an exclusion from Reviewed when its decision changes back to draft', async () => {
  const value = {
    ...report(),
    purpose: 'exclusion_review',
    machine: null,
    review: { revision: 1, operations: [], decision: 'reviewed', acknowledgeFullImage: true }
  };
  vi.stubGlobal(
    'fetch',
    vi.fn((path: string) =>
      Promise.resolve(
        json(
          path.includes('entries?')
            ? { items: [{ ...selected, purpose: 'exclusion_review', reviewState: 'reviewed' }], nextAfter: null }
            : path.endsWith('/mask-drafts')
              ? { id: 'draft' }
              : path.endsWith('/exclusion-review')
                ? { revision: 2 }
                : value
        )
      )
    )
  );
  render(
    <SessionProvider>
      <App />
    </SessionProvider>
  );
  fireEvent.change(screen.getByLabelText('Operator credential'), { target: { value: 'test' } });
  fireEvent.click(screen.getByText('Open review workspace'));
  fireEvent.change(screen.getByLabelText('Purpose'), { target: { value: 'exclusion_review' } });
  fireEvent.change(screen.getByLabelText('Image status'), { target: { value: 'reviewed' } });
  fireEvent.click(await screen.findByRole('button', { name: /Fixture/ }));
  fireEvent.change(await screen.findByLabelText('Decision'), { target: { value: 'draft' } });
  fireEvent.click(screen.getByText('Save exclusion review'));
  await waitFor(() => expect(screen.queryByRole('button', { name: /Fixture/ })).toBeNull());
});

it('refreshes a mixed queue and reconciles all loaded pages after an earlier image becomes ready', async () => {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  let changed = false;
  const row = (seq: number) => ({ ...selected, entryId: String(seq), seq, displayName: 'Image ' + seq });
  vi.stubGlobal(
    'fetch',
    vi.fn((path: string) => {
      if (!path.includes('entries?')) return Promise.resolve(json(report()));
    const after = Number(new URL(path, 'http://localhost').searchParams.get('after'));
      return Promise.resolve(
        json(
          after === 0
            ? { items: [row(changed ? 1 : 2)], nextAfter: changed ? 1 : 2 }
            : after === 1
              ? { items: [row(2)], nextAfter: null }
              : { items: [row(3)], nextAfter: null }
        )
      );
    })
  );
  vi.useFakeTimers();
  render(
    <SessionProvider>
      <App />
    </SessionProvider>
  );
  fireEvent.change(screen.getByLabelText('Operator credential'), { target: { value: 'test' } });
  fireEvent.click(screen.getByText('Open review workspace'));
  await act(() => vi.advanceTimersByTimeAsync(10));
  await act(async () => {
    fireEvent.click(screen.getByText('Load more images'));
    await Promise.resolve();
  });
  expect(screen.getByText('Image 3')).toBeTruthy();
  changed = true;
  await act(() => vi.advanceTimersByTimeAsync(31000));
  expect(screen.queryByText('Image 3')).toBeNull();
  expect(screen.getByText('Image 1')).toBeTruthy();
  expect(screen.getByRole('button',{name:/Image 2/})).toBeTruthy();
});

it('opens the ready photo and confirms the kept face before browsing it for assignment', async () => {
  const value = report();
  value.media = [{id:'preview',entryId:'entry',purpose:'crop_review',kind:'preview',generation:1,bytes:1,mime:'image/webp',width:100,height:80,reviewRevision:null}];
  URL.createObjectURL = vi.fn(()=>'blob:preview');URL.revokeObjectURL = vi.fn();
  let confirmed = false;
  const fetcher = vi.fn((path: string, init?: RequestInit) => {
    if (path.includes('/media/') && !path.includes('references')) return Promise.resolve(new Response(new Blob(['preview'])));
    if (path.includes('media/references')) return Promise.resolve(json({items:[{ref:'model-a',name:'Model A'}],nextAfter:null}));
    if (path.includes('entries?')) {
      const matching = path.includes('queue=unassigned') === confirmed;
      return Promise.resolve(json({items:matching?[selected]:[],nextAfter:null,matching:matching?1:0}));
    }
    if (path.endsWith('crop-review') && init?.method === 'PUT') {
      confirmed = true;
      return Promise.resolve(json({revision:1}));
    }
    return Promise.resolve(json(confirmed ? {...value,review:{id:'saved',revision:1,preparedId:'prepared',basisRunId:'run',crops:[
      {id:'crop',proposalId:'proposal',disposition:'accepted',box:{x:17,y:17,width:26,height:26},profileRef:null}
    ]}} : value));
  });
  vi.stubGlobal('fetch',fetcher);
  render(<SessionProvider><App/></SessionProvider>);
  fireEvent.change(screen.getByLabelText('Operator credential'),{target:{value:'test'}});
  fireEvent.click(screen.getByText('Open review workspace'));
  await screen.findByAltText('Normalized image preview');
  fireEvent.click(screen.getByRole('button',{name:'Confirm & finish'}));
  await waitFor(()=>expect(confirmed).toBe(true));
  const write = fetcher.mock.calls.find(([path,init])=>path.endsWith('crop-review') && init?.method==='PUT');
  const writeBody = write?.[1]?.body;
  if (typeof writeBody !== 'string') throw new Error('Missing crop review request');
  expect(JSON.parse(writeBody).changes).toEqual([
    {regionId:null,proposalId:'proposal',box:{x:17,y:17,width:26,height:26},disposition:'accepted',profileRef:null}
  ]);
  fireEvent.click(screen.getByRole('button',{name:'Assign models'}));
  const picker = await screen.findByLabelText('Model for face 1');
  await screen.findByRole('option',{name:'Model A'});
  fireEvent.change(picker,{target:{value:'model-a'}});
  fireEvent.click(screen.getByRole('button',{name:'Save assignments'}));
  await waitFor(()=>expect(fetcher.mock.calls.filter(([path,init])=>path.endsWith('crop-review') && init?.method==='PUT')).toHaveLength(2));
  const assignment = fetcher.mock.calls.filter(([path])=>path.endsWith('crop-review')).at(-1);
  const assignmentBody = assignment?.[1]?.body;
  if (typeof assignmentBody !== 'string') throw new Error('Missing crop review request');
  expect(JSON.parse(assignmentBody)).toMatchObject({expectedRevision:1,changes:[
    {regionId:'crop',proposalId:'proposal',box:{x:17,y:17,width:26,height:26},disposition:'accepted',profileRef:'model-a'}
  ]});
});
